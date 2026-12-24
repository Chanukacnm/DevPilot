// Delivery: turns verified local commits into pull requests, one open pull request for each route.
//
// An open pull request is frozen. Work that is finished later waits in the queue, and development never waits for a
// review. Approval is not a merge: commits leave the queue only when their content is found in the target branch. Git
// and the provider are asked each time. The saved state says what was intended, so an interrupted step is completed
// instead of repeated.
import fs from 'node:fs';
import path from 'node:path';
import { clip, fail, nowIso } from './util.mjs';
import { gitLock } from './commit.mjs';
import { dependencyMap } from './plan.mjs';
import { move } from './lifecycle.mjs';
import { scopeApproval } from './approvals.mjs';
import { restricted } from './activation.mjs';
import { addBlocker, openBlockers } from './blockers.mjs';
import { runChecks, selectChecks } from './testing.mjs';
import { findSecrets } from './util.mjs';
import { scanText } from './identity.mjs';
import { linkShared, unlinkShared } from './workspace.mjs';
import { registerForeign } from './commit.mjs';
import { acceptedRisks, deliveryGate } from './security.mjs';
import { ciHeld, closeCiFailures, followChecks } from './ci-failures.mjs';
import { migrationDeliveryGate } from './migrations.mjs';
import { contractGate } from './api-changes.mjs';

export const deliveryEnabled = (ctx, d) => ctx.config.mode !== 'advisory' && ctx.config.delivery.authorized && ctx.config.delivery.provider !== 'none' && ctx.config.delivery.routes.length > 0 && scopeApproval(ctx, d).current.length > 0;
const DELIVERABLE = new Set(['verified', 'accepted']);
const routeState = (d, id) => (d.routes[id] ??= { id, active: null, seq: 0, failures: 0, nextTry: null, error: null, hold: null });
const commitsInOrder = (d) => Object.values(d.commits).sort((a, b) => a.n - b.n);
const on = (c, route) => c.routes?.[route]?.status ?? 'waiting';

/** A route whose source is another route's target passes merged work on. It never pushes. */
const upstreamOf = (ctx, r) => (r.source ? ctx.config.delivery.routes.filter((x) => x.id !== r.id && x.target === r.source) : []);
function queueOf(ctx, d, r) {
  const up = upstreamOf(ctx, r); const held = ciHeld(d);
  // A change that a failing required CI check names waits; the other changes go on.
  return commitsInOrder(d).filter((c) => DELIVERABLE.has(c.status) && on(c, r.id) === 'waiting' && !held.has(c.item) && (!up.length || up.some((u) => on(c, u.id) === 'merged')));
}

/** Which route has something to do. ignoreTime also counts work that is waiting for its next attempt or check. */
export function deliveryDue(ctx, d, { ignoreTime = false } = {}) {
  if (!deliveryEnabled(ctx, d) || d.meta.branch?.hold || restricted(d, 'pull-requests')) return null;
  for (const r of ctx.config.delivery.routes) {
    const s = d.routes[r.id]; if (s?.hold) continue;
    const ready = ignoreTime || !s?.nextTry || Date.parse(s.nextTry) <= ctx.now();
    if (!ready) continue;
    if (s?.active) return { route: r.id, why: 'pull request' };
    if (r.waitsFor.some((w) => d.routes[w]?.active)) continue;
    const q = queueOf(ctx, d, r);
    if (q.length && !(s?.stuck && s.stuck === queueMark(q))) return { route: r.id, why: 'queue' };
  }
  return null;
}
const queueMark = (q) => q.map((c) => c.sha.slice(0, 12)).join(',');

const message = (ctx, sha) => ctx.git.text(['show', '-s', '--format=%B', sha]);
const author = (ctx, sha) => { const [n, e, t] = ctx.git.text(['show', '-s', '--format=%an%x1f%ae%x1f%aI', sha]).split('\x1f'); return { GIT_AUTHOR_NAME: n, GIT_AUTHOR_EMAIL: e, GIT_AUTHOR_DATE: t }; };

function fetchBranch(ctx, branch) {
  return gitLock(ctx, () => {
    // FETCH_HEAD is shared with every other fetch in this repository, for example by an editor. A reference of its own is not.
    const mine = `refs/devpilot/fetched/${branch}`;
    const r = ctx.git.run(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', ctx.config.delivery.remote, `+refs/heads/${branch}:${mine}`], { ok: true, timeout: 180_000, allow: [`+refs/heads/${branch}:${mine}`] });
    if (r.code !== 0) fail(/couldn't find remote ref/i.test(r.err) ? 'NO_TARGET' : 'FETCH_FAILED', /couldn't find remote ref/i.test(r.err) ? `The branch "${branch}" does not exist on ${ctx.config.delivery.remote}.` : `Could not read "${branch}" from ${ctx.config.delivery.remote}: ${clip(r.err, 300)}`);
    return ctx.git.resolve(mine);
  });
}

/** Is everything `head` adds to `base` already part of `tip`? Works for merge, squash and rebase merges alike. */
export function containsContent(git, base, head, tip) {
  const m = git.mergeTrees(base, tip, head);
  return m.clean && m.tree === git.tree(tip);
}

/**
 * Build the delivery commits on top of the target, one by one. A commit that does not apply cleanly stays in the queue,
 * together with the tasks that depend on it, and the rest go ahead.
 */
export function compose(ctx, d, queue, target, route = null) {
  const deps = dependencyMap(d.items); let tip = target; const taken = []; const present = []; const held = [];
  // Work that came back with a closed pull request, or was left out, is missing in the target. What builds on it has to wait too.
  const heldItems = new Set(Object.values(d.commits).filter((c) => c.item && (on(c, route) === 'returned' || c.status === 'excluded')).map((c) => c.item));
  for (const c of queue) {
    if (taken.length >= ctx.config.delivery.maxCommitsPerPr) break;
    if (c.item && (heldItems.has(c.item) || (deps.get(c.item) ?? []).some((x) => heldItems.has(x)))) { held.push({ sha: c.sha, why: 'it depends on a task that is held back' }); heldItems.add(c.item); continue; }
    const parent = ctx.git.resolve(`${c.sha}^1`); const m = ctx.git.mergeTrees(parent, tip, c.sha);
    if (!m.clean) { held.push({ sha: c.sha, why: `it conflicts with the target in ${m.conflicts.slice(0, 5).join(', ')}`, conflict: true }); if (c.item) heldItems.add(c.item); continue; }
    // Nothing new: either the target has it already, or the commits before it in this pull request bring the same content.
    if (m.tree === ctx.git.tree(tip)) { (tip === target || containsContent(ctx.git, parent, c.sha, target) ? present : taken).push(c.sha); continue; }
    tip = parent === tip ? c.sha : ctx.git.commitTree(m.tree, [tip], message(ctx, c.sha), author(ctx, c.sha));
    taken.push(c.sha);
  }
  return { tip, taken, present, held };
}

/** Run the checks for the combined result in a temporary working copy, so uncommitted files cannot influence them. */
export async function checkCombined(ctx, { base, head, purpose = 'delivery', scope = 'delivery' }) {
  const dir = path.join(ctx.root, '.devpilot', 'worktrees', `_delivery-${head.slice(0, 10)}`);
  const clean = () => { if (!fs.existsSync(dir)) return; if (fs.existsSync(path.join(dir, '.git'))) unlinkShared(ctx, dir); ctx.git.run(['worktree', 'remove', '--force', dir], { allow: ['--force'], ok: true }); };
  clean(); ctx.git.run(['worktree', 'prune']);
  ctx.git.run(['worktree', 'add', '--detach', '--quiet', dir, head]);
  try {
    linkShared(ctx, dir);
    const selection = selectChecks(ctx, { dir, changed: ctx.git.changedBetween(base, head), scope, tree: ctx.git.tree(head) });
    const results = await runChecks(ctx, { dir, selection, purpose, commit: head });
    return { results, failed: results.filter((r) => !['PASSED', 'VALID_REUSED'].includes(r.status)), executed: results.filter((r) => r.status !== 'VALID_REUSED').length, reused: results.filter((r) => r.status === 'VALID_REUSED').length };
  } finally { clean(); }
}

function describe(ctx, d, commits, checks) {
  const items = commits.map((s) => d.commits[s]).filter((c) => c?.item).map((c) => d.items[c.item]).filter(Boolean);
  const other = commits.map((s) => d.commits[s]).filter((c) => c && !c.item);
  const title = items.length === 1 ? `${items[0].id}: ${items[0].title}` : items.length ? `${items[0].title} and ${items.length - 1} more` : other[0]?.subject ?? 'Verified changes';
  const body = [`## What changes\n\n${items.map((i) => `- **${i.id}** ${i.title}${i.objective ? `. ${clip(i.objective, 200)}` : ''}`).join('\n') || '- See the commits'}`,
    other.length ? `## Included at your request\n\n${other.map((c) => `- ${c.sha.slice(0, 10)} ${c.subject}. Not reviewed by DevPilot`).join('\n')}` : '',
    `## Checks\n\n- Each task passed ${ctx.config.review.cycles === 1 ? 'one independent review' : `up to ${Math.max(0, ...items.map((i) => i.cycle))} independent review cycles`}, and all blocking findings are fixed\n- Combined result: ${checks ? `${checks.results.length} checks pass (${checks.executed} run for this pull request, ${checks.reused} with a result that is still valid)` : 'no checks are configured'}`,
    items.some((i) => i.activation === 'gated') ? `## Before production\n\n${items.filter((i) => i.activation === 'gated').map((i) => `- ${i.id} needs approval before it is used in production`).join('\n')}` : '',
    // Risks the user accepted are named, so the reviewers of the pull request see them too. The gate may have applied an
    // acceptance after `d` was read, so the saved state is read again.
    ...[acceptedRisks(ctx.state, ctx.now())].map((risks) => (risks.length ? `## Accepted security risks\n\n${risks.map((r) => `- ${r.id} [${r.severity}] ${clip(r.title, 160)}. Accepted by the user in ${r.approval} until ${r.until.slice(0, 10)}: ${clip(r.reason, 200)}`).join('\n')}` : ''))].filter(Boolean).join('\n\n');
  return { title: clip(title, 200), body };
}

function setItems(d, shas, to, note, now) {
  for (const s of shas) {
    const it = d.items[d.commits[s]?.item]; if (!it || it.delivery === to || it.commit !== s) continue; // an older commit of a reopened task does not decide its state
    const path_ = { committed: ['queued', 'pr_open', 'merged'], queued: ['pr_open', 'merged'], held: ['queued', 'pr_open', 'merged'], pr_open: ['merged'], none: [] }[it.delivery] ?? [];
    if (to === 'queued' && ['pr_open', 'committed', 'held'].includes(it.delivery)) { move(it, 'delivery', 'queued', note, now); continue; }
    for (const step of path_) { move(it, 'delivery', step, note, now); if (step === to) break; }
  }
}

/** Do the next step on every route that is due. `changed` is true when something moved on. */
export async function deliverOnce(ctx, { provider = null, log = () => {} } = {}) {
  let changed = false; const out = [];
  for (const route of ctx.config.delivery.routes) {
    const d = ctx.state; const s = d.routes[route.id];
    if (!deliveryEnabled(ctx, d) || s?.hold || (s?.nextTry && Date.parse(s.nextTry) > ctx.now())) continue;
    try {
      const p = provider ?? await (await import('../providers/index.mjs')).createProvider(ctx.config.delivery, { git: ctx.git, root: ctx.root });
      const r = s?.active ? await follow(ctx, p, route, s.active) : await open(ctx, p, route);
      if (r?.changed) { changed = true; log(`${route.id}: ${r.what}`); }
      out.push({ route: route.id, ...r });
      ctx.store.transact((x) => { const t = routeState(x, route.id); t.failures = 0; t.error = null; if (!r?.changed) t.nextTry = nowIso(ctx.now() + ctx.config.delivery.pollSeconds * 1000); else t.nextTry = null; });
    } catch (e) {
      if (e.name !== 'DevPilotError' && e.code !== 'PROVIDER') throw e;
      if (['FENCED', 'NOT_COORDINATOR'].includes(e.code)) throw e;
      failed(ctx, route, e); log(`${route.id}: ${e.message}`); out.push({ route: route.id, error: e.message });
    }
  }
  return { changed, routes: out };
}

const LASTING = new Set(['auth', 'forbidden', 'not_found', 'validation']);
function failed(ctx, route, e) {
  ctx.store.transact((d, emit) => {
    const s = routeState(d, route.id); s.failures += 1; s.error = clip(e.message, 500);
    const wait = e.retryAfterMs ?? Math.min(3_600_000, ctx.config.delivery.backoffSeconds * 1000 * 2 ** Math.min(10, s.failures - 1));
    s.nextTry = nowIso(ctx.now() + wait);
    if (s.failures > ctx.config.delivery.retries || LASTING.has(e.kind) || ['NO_PROVIDER', 'NO_TARGET', 'IDENTITY', 'SECRETS'].includes(e.code)) {
      const b = addBlocker(ctx, d, emit, { kind: 'external', title: `Delivery to ${route.target}: ${clip(e.message, 300)}`, source: 'delivery', recommended: { auth: 'Set a valid access token, then run: devpilot delivery retry', forbidden: 'Give the token permission to create pull requests, then run: devpilot delivery retry' }[e.kind] ?? 'Correct the cause, then run: devpilot delivery retry' });
      b.route = route.id; s.hold = { reason: b.title, blocker: b.id, at: nowIso(ctx.now()) };
    }
    emit('delivery.failed', { summary: `${route.id}: ${s.error}` });
  });
}

/** Try again after a delivery problem was corrected, or after a closed pull request should be sent again. */
export function retryRoute(ctx, id) {
  return ctx.store.transact((d, emit) => {
    if (!ctx.config.delivery.routes.some((r) => r.id === id)) fail('UNKNOWN_ROUTE', `There is no route ${id}.`);
    const s = routeState(d, id); Object.assign(s, { failures: 0, nextTry: null, error: null, hold: null, stuck: null, failedTree: null }); if (d.meta.branch) d.meta.branch.hold = null;
    for (const b of openBlockers(d)) if (b.source === 'delivery' && (!b.route || b.route === id)) { Object.assign(b, { status: 'resolved', resolution: 'Retried', closedAt: nowIso(ctx.now()) }); emit('blocker.resolved', { summary: `${b.id} resolved` }); }
    for (const c of Object.values(d.commits)) if (c.routes?.[id]?.status === 'returned') { c.routes[id].status = 'waiting'; setItems(d, [c.sha], 'queued', 'sent again', ctx.now()); }
    emit('delivery.retry', { summary: `${id}: delivery is tried again` });
  });
}

function record(ctx, key, pr, extra = {}) {
  return ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d); const rec = d.prs[key]; const before = `${rec.state}/${rec.review}/${rec.checks}`;
    Object.assign(rec, { id: pr.id, url: pr.url, state: pr.state, review: pr.review, checks: pr.checks, mergeable: pr.mergeable, draft: pr.draft, mergeCommit: pr.mergeCommit, mergedAt: pr.mergedAt, seenHead: pr.headSha, checkedAt: nowIso(ctx.now()), ...extra });
    const s = routeState(d, rec.route); s.active = key;
    for (const c of rec.commits) if (d.commits[c]) (d.commits[c].routes ??= {})[rec.route] = { status: 'pr_open', pr: key };
    if (first(ctx, rec.route)) setItems(d, rec.commits, 'pr_open', pr.url || key, ctx.now());
    if (before.startsWith('creating') && emit('pr.created', { key: `pr:${key}`, summary: `Pull request ${pr.url || pr.id} is open: ${rec.title}` })) return true;
    if (before !== `${pr.state}/${pr.review}/${pr.checks}` && pr.state === 'open') { emit('pr.updated', { summary: `Pull request ${pr.id}: review ${pr.review}, checks ${pr.checks}` }); return true; }
    return false;
  });
}
const first = (ctx, routeId) => ctx.config.delivery.routes.find((r) => !upstreamOf(ctx, r).length)?.id === routeId || !upstreamOf(ctx, ctx.config.delivery.routes.find((r) => r.id === routeId)).length;

/** Find or create the pull request for a branch that was already pushed. Never creates a second one. */
async function ensurePr(ctx, provider, rec) {
  const mine = async () => (await provider.findPullRequests({ source: rec.branch, target: rec.target, state: 'all' })).filter((p) => p.state !== 'closed' && (!p.headSha || !rec.head || p.headSha === rec.head || p.state === 'open')).sort((a, b) => Number(b.id) - Number(a.id))[0] ?? null;
  const found = await mine(); if (found) return found;
  try { return await provider.createPullRequest({ source: rec.branch, target: rec.target, title: rec.title, body: rec.body, draft: ctx.config.delivery.draft }); } catch (e) {
    if (!['uncertain', 'conflict'].includes(e.kind)) throw e;
    const again = await mine(); if (again) return again; // the request arrived, only the answer was lost
    throw e;
  }
}

function push(ctx, sha, branch) {
  if (restricted(ctx.state, 'push')) fail('RESTRICTED', 'Pushing is not possible at the moment.');
  ctx.assertCoordinator(ctx.state); const { remote } = ctx.config.delivery; const there = ctx.git.remoteHead(remote, branch);
  if (!there.ok) fail('PUSH_FAILED', `Could not reach ${remote}: ${clip(there.error, 300)}`);
  if (there.sha === sha) return;
  const r = ctx.git.run(['push', '--quiet', '--no-follow-tags', remote, `${sha}:refs/heads/${branch}`], { ok: true, timeout: 300_000 });
  if (r.code === 0) return;
  const now = ctx.git.remoteHead(remote, branch); if (now.ok && now.sha === sha) return;
  fail('PUSH_FAILED', `Pushing ${branch} was refused: ${clip(r.err, 400)}`);
}

/** The last look at what leaves this computer: every added line, the file names and the commit messages. */
function safeToPush(ctx, from, plan) {
  const added = ctx.git.added(from, plan.tip); const text = [...added.values()].join('\n');
  if (findSecrets(text).length) fail('SECRETS', 'The change contains what looks like a secret, so it was not pushed.');
  const messages = ctx.git.text(['log', '--format=%B', `${from}..${plan.tip}`]);
  if (scanText(ctx, `${[...added.keys()].join('\n')}\n${text}\n${messages}`)) fail('IDENTITY', 'The change contains a name from the protected terms list, so it was not pushed.');
}

async function open(ctx, provider, route) {
  const d = ctx.state; const s = d.routes[route.id] ?? {};
  // An earlier run may have stopped between saving its intention and creating the pull request.
  const unfinished = Object.values(d.prs).find((p) => p.route === route.id && p.state === 'creating');
  if (unfinished) {
    // The security policy may have changed since the intention was saved, so the resumed delivery passes the same gate.
    if (!deliveryGate(ctx, route).ok) return { changed: false, what: 'held by the security policy' };
    if (!migrationDeliveryGate(ctx, route, { base: unfinished.base, head: unfinished.head }).ok) return { changed: false, what: 'held by migration governance' };
    if (!contractGate(ctx, route).ok) return { changed: false, what: 'held by an unapproved breaking API change' };
    if (unfinished.pushes) push(ctx, unfinished.head, unfinished.branch);
    const pr = await ensurePr(ctx, provider, unfinished); record(ctx, unfinished.key, pr); return { changed: true, what: `pull request ${pr.url || pr.id}` };
  }
  if (route.waitsFor.some((w) => d.routes[w]?.active)) return { changed: false, what: 'waiting for another route' };
  const queue = queueOf(ctx, d, route); if (!queue.length) return { changed: false, what: 'nothing to deliver' };
  if (!ctx.git.validBranch(route.target)) fail('BAD_BRANCH', `"${route.target}" is not a usable branch name.`);
  const target = fetchBranch(ctx, route.target); const relay = upstreamOf(ctx, route).length > 0;
  let plan; let branch; let pushes = true;
  if (relay) {
    const tip = fetchBranch(ctx, route.source); const base = ctx.git.mergeBase(target, tip) ?? target;
    if (containsContent(ctx.git, base, tip, target)) plan = { tip, taken: [], present: queue.map((c) => c.sha), held: [] }; else plan = { tip, taken: queue.map((c) => c.sha), present: [], held: [] };
    branch = route.source; pushes = false;
  } else if (route.strategy === 'frozen-source') { plan = frozen(ctx, route, queue, target); branch = route.source || ctx.git.branch(); } else { plan = compose(ctx, d, queue, target, route.id); }
  if (plan.present.length) delivered(ctx, route, plan.present, 'already in the target branch');
  if (plan.held.some((h) => h.conflict)) ctx.store.transact((x, emit) => { for (const h of plan.held.filter((y) => y.conflict)) { const b = addBlocker(ctx, x, emit, { item: x.commits[h.sha].item, kind: 'technical', title: `${x.commits[h.sha].item ?? h.sha.slice(0, 10)} is not delivered yet: ${h.why}`, source: 'delivery', recommended: `Bring the newest ${route.target} into the working branch, then run: devpilot delivery retry ${route.id}` }); b.route = route.id; } });
  if (!plan.taken.length) { ctx.store.transact((x) => { routeState(x, route.id).stuck = plan.held.length ? queueMark(queueOf(ctx, x, route)) : null; }); return { changed: plan.present.length > 0, what: plan.held.length ? 'the waiting commits cannot be delivered yet' : 'already delivered' }; }
  // The security policy: unresolved findings, required scans and policy violations hold delivery (see security.mjs).
  if (!deliveryGate(ctx, route).ok) return { changed: false, what: 'held by the security policy' };
  // Destructive migrations and changes to migration history wait for the user's typed approval (see migrations.mjs).
  if (!migrationDeliveryGate(ctx, route, { base: target, head: plan.tip }).ok) return { changed: false, what: 'held by migration governance' };
  // A breaking change to the approved API contract waits for the user's typed approval of exactly that change.
  if (!contractGate(ctx, route).ok) return { changed: false, what: 'held by an unapproved breaking API change' };
  // Safety checks on exactly what leaves this machine.
  if (!relay) safeToPush(ctx, target, plan);
  const tree = ctx.git.tree(plan.tip);
  if (s.failedTree === tree) return { changed: false, what: 'the combined checks failed on this content' };
  const checks = ctx.config.tests.units.length || ctx.config.tests.discover.length ? await checkCombined(ctx, { base: target, head: plan.tip }) : null;
  if (checks?.failed.length) {
    ctx.store.transact((x, emit) => { const t = routeState(x, route.id); t.failedTree = tree; t.stuck = queueMark(queueOf(ctx, x, route)); const b = addBlocker(ctx, x, emit, { kind: 'technical', title: `The combined change for ${route.target} fails: ${checks.failed.map((f) => f.unit).slice(0, 5).join(', ')}`, evidence: checks.failed.map((f) => `${f.unit}: .devpilot/evidence/${f.evidence}.log`).join('\n'), source: 'delivery', recommended: 'Add a task that corrects it. Delivery continues when that task is verified' }); b.route = route.id; });
    return { changed: false, what: 'combined checks failed' };
  }
  const text = describe(ctx, d, plan.taken, checks);
  // The server is asked before the state is locked, so a slow network does not stop other work.
  let seq = (s.seq ?? 0) + 1; if (!branch) while (ctx.git.remoteHead(ctx.config.delivery.remote, `devpilot/${route.id}/${seq}`).sha) seq += 1;
  const key = ctx.store.transact((x, emit) => {
    ctx.assertCoordinator(x); const t = routeState(x, route.id); if (t.active) return null;
    t.seq = Math.max(t.seq + 1, seq); t.stuck = null; const name = branch ?? `devpilot/${route.id}/${t.seq}`; const id = `${route.id}-${t.seq}`;
    x.prs[id] = { key: id, route: route.id, branch: name, target: route.target, base: target, head: plan.tip, commits: plan.taken, items: plan.taken.map((c) => x.commits[c]?.item).filter(Boolean), pushes, ...text, state: 'creating', review: 'none', checks: 'none', tests: checks ? { executed: checks.executed, reused: checks.reused } : null, createdAt: nowIso(ctx.now()) };
    emit('delivery.prepared', { summary: `${plan.taken.length} verified commit(s) are ready for ${route.target}` });
    return id;
  });
  if (!key) return { changed: false, what: 'another process is delivering' };
  const rec = ctx.state.prs[key];
  if (pushes) push(ctx, rec.head, rec.branch);
  const pr = await ensurePr(ctx, provider, rec); record(ctx, key, pr);
  return { changed: true, what: `pull request ${pr.url || pr.id}` };
}

/** For projects that allow no extra branches: push the working branch itself, only up to the last commit that may go. */
function frozen(ctx, route, queue, target) {
  const head = ctx.git.head(); const old = ctx.git.lines(['rev-list', '--reverse', '--topo-order', `${target}..${ctx.state.meta.branch?.baseline ?? target}`]).filter((x) => !ctx.state.commits[x]);
  // Commits from before DevPilot was started would be pushed along with the rest. That is for the user to decide.
  if (old.length) ctx.store.transact((x, emit) => registerForeign(ctx, x, emit, old));
  const d = ctx.state; const ok = new Set(queue.map((c) => c.sha)); let tip = null; const taken = [];
  for (const sha of ctx.git.lines(['rev-list', '--reverse', '--topo-order', `${target}..${head}`])) {
    const c = d.commits[sha];
    if (!c || on(c, route.id) === 'returned' || (!ok.has(sha) && !DELIVERABLE.has(c.status))) break;
    tip = sha; if (ok.has(sha)) { taken.push(sha); if (taken.length >= ctx.config.delivery.maxCommitsPerPr) break; }
  }
  const present = tip ? [] : queue.filter((c) => ctx.git.isAncestor(c.sha, target)).map((c) => c.sha);
  return { tip, taken, present, held: queue.filter((c) => !taken.includes(c.sha) && !present.includes(c.sha)).slice(0, 1).map((c) => ({ sha: c.sha, why: 'an earlier commit has not been cleared for delivery' })) };
}

function delivered(ctx, route, shas, note) {
  ctx.store.transact((d, emit) => {
    for (const c of shas) if (d.commits[c]) (d.commits[c].routes ??= {})[route.id] = { ...d.commits[c].routes?.[route.id], status: 'merged', at: nowIso(ctx.now()) };
    if (first(ctx, route.id)) setItems(d, shas, 'merged', note, ctx.now());
    emit('delivery.completed', { key: `delivered:${route.id}:${shas.join(',').slice(0, 400)}`, summary: `${shas.length} commit(s) are in ${route.target}` });
  });
}

async function follow(ctx, provider, route, key) {
  const rec = ctx.state.prs[key]; const pr = await provider.getPullRequest(rec.id);
  if (pr.state === 'open') {
    const changed = record(ctx, key, pr); const notes = [];
    if (pr.headSha && pr.headSha !== rec.head && pr.headSha !== rec.amending?.tip && rec.pushes) notes.push(['source', 'Someone pushed to the branch of the open pull request. DevPilot leaves it as it is and checks the content again after the merge']);
    if (pr.review === 'changes_requested') notes.push(['changes', 'A reviewer asked for changes. Add a task for them. When it is verified, run: devpilot delivery amend ' + key]);
    if (pr.mergeable === false) notes.push(['conflict', `The pull request conflicts with ${route.target}. A person has to decide how to combine them`]);
    // Each failed job is classified and followed up in ci-failures.mjs. Only reading: nothing is merged, approved or re-run.
    const ci = await followChecks(ctx, provider, route, key, pr);
    if (pr.checks === 'failed' && !ci.read) notes.push(['checks', 'A required check of the pull request fails. Read its log, then add a task to correct it']);
    if (notes.length) ctx.store.transact((d, emit) => { const r = d.prs[key]; for (const [k, text] of notes) if (!r.notified?.[k]) { (r.notified ??= {})[k] = nowIso(ctx.now()); const b = addBlocker(ctx, d, emit, { kind: 'external', title: `${rec.title}: ${text}`, source: 'delivery', evidence: pr.url, recommended: text }); b.route = route.id; b.pr = key; } });
    const amend = ctx.state.prs[key].amend; if (amend?.length) { await amendNow(ctx, key, amend); return { changed: true, what: 'the pull request was extended as approved' }; }
    return { changed, what: `review ${pr.review}, checks ${pr.checks}` };
  }
  if (pr.state === 'closed') {
    ctx.store.transact((d, emit) => {
      ctx.assertCoordinator(d); const r = d.prs[key]; Object.assign(r, { state: 'closed', review: pr.review, closedAt: nowIso(ctx.now()) }); const s = routeState(d, route.id); s.active = null;
      for (const c of r.commits) if (d.commits[c]) d.commits[c].routes[route.id].status = 'returned';
      for (const c of r.commits) { const it = d.items[d.commits[c]?.item]; if (it?.delivery === 'pr_open') move(it, 'delivery', 'held', 'the pull request was closed without a merge', ctx.now()); }
      // Its CI failures end with it, unfixed: their holds and blockers are released, and the reason is recorded.
      closeCiFailures(ctx, d, emit, key, 'the pull request was closed without a merge');
      if (emit('pr.closed', { key: `closed:${key}`, summary: `Pull request ${pr.id} was closed without a merge. Its commits were not delivered` })) { const b = addBlocker(ctx, d, emit, { kind: 'external', title: `Pull request ${pr.url || pr.id} was closed without a merge`, source: 'delivery', options: ['Send the same commits again', 'Leave them out'], recommended: `Find out why it was closed. To send the commits again: devpilot delivery retry ${route.id}` }); b.route = route.id; }
    });
    return { changed: true, what: 'closed without a merge' };
  }
  // Merged according to the provider. Confirm it in the repository before anything leaves the queue.
  const tip = fetchBranch(ctx, route.target); const merge = pr.mergeCommit && ctx.git.try(['cat-file', '-e', `${pr.mergeCommit}^{commit}`]) !== null ? pr.mergeCommit : null;
  const head = rec.pushes ? rec.head : rec.head; const ok = [merge, tip].filter(Boolean).some((x) => (x === tip || ctx.git.isAncestor(x, tip)) && containsContent(ctx.git, rec.base, head, x));
  if (!ok) {
    ctx.store.transact((d, emit) => { const b = addBlocker(ctx, d, emit, { kind: 'external', title: `Pull request ${pr.url || pr.id} is merged, but ${route.target} does not contain exactly the reviewed content`, source: 'delivery', evidence: `Expected ${head}, target ${tip}`, recommended: `Compare them. If the difference is intended: devpilot delivery accept ${key}` }); b.route = route.id; b.pr = key; const s = routeState(d, route.id); s.hold = { reason: b.title, blocker: b.id, at: nowIso(ctx.now()) }; Object.assign(d.prs[key], { mergedAt: pr.mergedAt, mergeCommit: pr.mergeCommit, mismatch: true }); });
    return { changed: true, what: 'merged with different content' };
  }
  finishMerge(ctx, route, key, pr, tip);
  return { changed: true, what: `merged into ${route.target}` };
}

export function finishMerge(ctx, route, key, pr = {}, tip = null) {
  const rec = ctx.state.prs[key];
  ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d); const r = d.prs[key]; Object.assign(r, { state: 'merged', review: pr.review ?? r.review, mergedAt: pr.mergedAt ?? r.mergedAt ?? nowIso(ctx.now()), mergeCommit: pr.mergeCommit ?? r.mergeCommit, confirmedIn: tip }); const s = routeState(d, route.id); Object.assign(s, { active: null, stuck: null, failedTree: null, nextTry: null, hold: null });
    for (const b of openBlockers(d)) if (b.source === 'delivery' && b.pr === key) Object.assign(b, { status: 'resolved', resolution: 'The pull request was merged', closedAt: nowIso(ctx.now()) });
    closeCiFailures(ctx, d, emit, key, 'the pull request was merged before this job passed');
    emit('pr.merged', { key: `merged:${key}`, summary: `Pull request ${r.id} was merged into ${route.target}` });
  });
  delivered(ctx, route, rec.commits, `merged in ${rec.url || rec.id}`);
}

const addable = (d, rec, items) => {
  const list = commitsInOrder(d).filter((c) => items.includes(c.item) && DELIVERABLE.has(c.status) && on(c, rec.route) === 'waiting'); const none = items.filter((i) => !list.some((c) => c.item === i));
  if (none.length) fail('NOTHING_TO_ADD', `${none.join(', ')} ${none.length === 1 ? 'has' : 'have'} no verified commit that is waiting, so nothing can be added.`);
  return list;
};
/** Refuse a request to extend a pull request before the user is asked about something that cannot be done. */
export function checkAmend(ctx, key, items) {
  const rec = ctx.state.prs[key]; if (rec?.state !== 'open') fail('NOT_OPEN', `Pull request ${key} is not open.`);
  addable(ctx.state, rec, items);
}

/** Extend an open pull request, only after the user approved exactly these tasks. Adds commits and never rewrites any. */
export async function amendNow(ctx, key, items) {
  const d = ctx.state; const rec = d.prs[key];
  // An earlier attempt may have pushed and stopped before it was recorded. Its commits are on the server, so they are used.
  if (rec.amending && (ctx.git.remoteHead(ctx.config.delivery.remote, rec.branch).sha === rec.amending.tip)) return finishAmend(ctx, key, rec.amending);
  const add = addable(d, rec, items);
  // Problems are for the user to look at. Asking again with every check of the pull request would not change them.
  const stop = (code, text) => { ctx.store.transact((x) => { x.prs[key].amend = null; }); fail(code, text); };
  const plan = compose(ctx, d, add, rec.head, rec.route); if (!plan.taken.length) stop('NOTHING_TO_ADD', 'Those tasks have no commit that can be added.');
  if (plan.held.length) stop('CONFLICT', `Cannot extend the pull request: ${plan.held[0].why}.`);
  try { safeToPush(ctx, rec.head, plan); } catch (e) { stop(e.code, e.message); }
  const gate = deliveryGate(ctx, ctx.config.delivery.routes.find((r) => r.id === rec.route) ?? { id: rec.route, target: rec.target });
  if (!gate.ok) stop('SECURITY_POLICY', `The pull request was not extended, because the security policy holds delivery: ${gate.reasons.slice(0, 3).map((r) => r.text).join('; ')}. See: devpilot security`);
  const mig = migrationDeliveryGate(ctx, ctx.config.delivery.routes.find((r) => r.id === rec.route) ?? { id: rec.route, target: rec.target }, { base: rec.base, head: plan.tip });
  if (!mig.ok) stop('MIGRATION_GOVERNANCE', `The pull request was not extended, because migration governance holds delivery: ${mig.reasons.slice(0, 3).map((r) => r.text).join('; ')}. See: devpilot migrations check`);
  const api = contractGate(ctx, ctx.config.delivery.routes.find((r) => r.id === rec.route) ?? { id: rec.route, target: rec.target });
  if (!api.ok) stop('BREAKING_API_CHANGE', `The pull request was not extended: ${api.reasons[0].text}. ${api.reasons[0].remedy}`);
  const checks = ctx.config.tests.units.length || ctx.config.tests.discover.length ? await checkCombined(ctx, { base: rec.base, head: plan.tip }) : null;
  if (checks?.failed.length) stop('CHECKS_FAILED', `The pull request was not extended, because these checks fail with the added tasks: ${checks.failed.map((f) => f.unit).slice(0, 5).join(', ')}. Correct them, then ask again.`);
  ctx.store.transact((x) => { x.prs[key].amending = { tip: plan.tip, taken: plan.taken }; });
  push(ctx, plan.tip, rec.branch);
  finishAmend(ctx, key, plan);
}
function finishAmend(ctx, key, plan) {
  ctx.store.transact((x, emit) => { const r = x.prs[key]; r.amending = null; r.head = plan.tip; r.commits = [...r.commits, ...plan.taken]; r.items = [...new Set([...r.items, ...plan.taken.map((c) => x.commits[c].item)])]; r.amend = null; r.notified = {}; for (const c of plan.taken) (x.commits[c].routes ??= {})[r.route] = { status: 'pr_open', pr: key }; setItems(x, plan.taken, 'pr_open', 'added to the open pull request', ctx.now()); for (const b of openBlockers(x)) if (b.pr === key) Object.assign(b, { status: 'resolved', resolution: 'The requested changes were added', closedAt: nowIso(ctx.now()) }); emit('pr.amended', { summary: `${[...new Set(plan.taken.map((c) => x.commits[c].item))].join(', ')} added to pull request ${r.id}, as approved` }); });
}
