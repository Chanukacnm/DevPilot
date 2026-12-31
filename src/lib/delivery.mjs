// Delivery: turns verified local commits into pull requests, one open pull request for each route.
//
// An open pull request is frozen. Work that is finished later waits in the queue, and development never waits for a
// review. With the user's typed approval of the delivery configuration (delivery-config.mjs), verified work that passes the
// same gates and checks as an amend is added to the open pull request instead, without an approval each. Approval is not a merge: commits leave the queue only when their content is found in the target branch. Git
// and the provider are asked each time. The saved state says what was intended, so an interrupted step is completed
// instead of repeated.
//
// A pull request comes from the branch that is checked out. DevPilot creates no branch for it, never pushes to a route's
// target, never force-pushes, and pushes a protected branch only after the user's typed approval (branch-policy.mjs).
import { clip, fail, nowIso } from './util.mjs';
import { gitLock } from './commit.mjs';
import { dependencyMap } from './plan.mjs';
import { move } from './lifecycle.mjs';
import { scopeApproval } from './approvals.mjs';
import { deliveryRestriction, restrictionText } from './activation.mjs';
import { addBlocker, openBlockers, resolveBlocker } from './blockers.mjs';
import { runChecks, selectChecks } from './testing.mjs';
import { findSecrets } from './util.mjs';
import { scanText } from './identity.mjs';
import { closeCheckCopy, openCheckCopy, snapshotAuthor } from './workspace.mjs';
import { askBranchApproval, branchAllowed, guardOf } from './branch-policy.mjs';
import { rangeCommits, recordCommits } from './commit.mjs';
import { acceptedRisks, deliveryGate } from './security.mjs';
import { ciHeld, closeCiFailures, followChecks, openCiFailures } from './ci-failures.mjs';
import { configApproval, configFor, remoteIdOf } from './delivery-config.mjs';
import { migrationDeliveryGate } from './migrations.mjs';
import { contractGate } from './api-changes.mjs';
import { stageFindingsGate } from './stage-findings.mjs';

export const deliveryEnabled = (ctx, d) => ctx.config.mode !== 'advisory' && ctx.config.delivery.authorized && ctx.config.delivery.provider !== 'none' && ctx.config.delivery.routes.length > 0 && scopeApproval(ctx, d).current.length > 0;
// Only content bound to reviewed content is delivered: a task's exact commit, or commits that passed their own checks and
// review after the user asked to include them (T11-a). An approval alone (the older `accepted`) never is.
const DELIVERABLE = new Set(['verified', 'included']);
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
  const removed = following(ctx) && removedOpen(ctx, d).find((p) => ignoreTime || !p.checkedAt || Date.parse(p.checkedAt) + ctx.config.delivery.pollSeconds * 1000 <= ctx.now());
  if (removed) return { route: removed.route, why: 'pull request of a removed route' };
  if (!deliveryEnabled(ctx, d) || d.meta.branch?.hold || deliveryRestriction(d)) return null;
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

/**
 * Run the checks for the combined result in a check copy (workspace.mjs), so uncommitted files cannot influence them. The
 * copy is not a worktree and has no branch.
 */
export async function checkCombined(ctx, { base, head, purpose = 'delivery', scope = 'delivery' }) {
  const dir = openCheckCopy(ctx, head);
  const clean = () => closeCheckCopy(ctx, dir);
  try {
    const selection = selectChecks(ctx, { dir, changed: ctx.git.changedBetween(base, head), scope, tree: ctx.git.tree(head) });
    const results = await runChecks(ctx, { dir, selection, purpose, commit: head, clean: true });
    return { results, failed: results.filter((r) => !['PASSED', 'VALID_REUSED'].includes(r.status)), executed: results.filter((r) => r.status !== 'VALID_REUSED').length, reused: results.filter((r) => r.status === 'VALID_REUSED').length, failedRerun: results.filter((r) => r.afterFailure && ['PASSED', 'FAILED', 'FLAKY'].includes(r.status)).length };
  } finally { clean(); }
}

/** How one commit of a pull request was verified, or that it was not (VAL-28). */
function commitLine(d, c) {
  if (c.item && c.status === 'verified') return `${c.item}: made by DevPilot with exactly its reviewed content`;
  if (c.label === 'clean-merge') return `merge "${c.subject}": adds nothing beyond its parents`;
  if (c.status === 'included') return `"${c.subject}": not made by DevPilot; its checks and an independent review passed after you asked to include it${c.evaluation ? ` (${c.evaluation})` : ''}`;
  return `"${c.subject ?? ''}": not verified by DevPilot`;
}
function describe(ctx, d, commits, checks) {
  const items = commits.map((s) => d.commits[s]).filter((c) => c?.item).map((c) => d.items[c.item]).filter(Boolean);
  const other = commits.map((s) => d.commits[s]).filter((c) => c && !c.item);
  const title = items.length === 1 ? `${items[0].id}: ${items[0].title}` : items.length ? `${items[0].title} and ${items.length - 1} more` : other[0]?.subject ?? 'Verified changes';
  const body = [`## What changes\n\n${items.map((i) => `- **${i.id}** ${i.title}${i.objective ? `. ${clip(i.objective, 200)}` : ''}`).join('\n') || '- See the commits'}`,
    // VAL-28: which commits were verified and how, and which were not. A claim about findings covers only the tasks named here.
    // What reviewers check the change against: each task's requirements and acceptance criteria.
    items.length ? `## Requirements and acceptance criteria\n\n${items.map((i) => [`- **${i.id}**`, ...(i.requirements ?? []).map((r) => `  - ${r}${d.instructions?.[r]?.text ? `: ${clip(d.instructions[r].text, 200)}` : ''}`), ...(i.acceptance ?? []).map((a) => `  - ${a.id}: ${clip(a.text, 200)}${a.result ? ` (${a.result === 'MET' ? 'met' : String(a.result).toLowerCase()})` : ''}`)].join('\n')).join('\n')}` : '',
    `## Commits\n\n${commits.map((s) => d.commits[s]).filter(Boolean).map((c) => `- ${c.sha.slice(0, 10)} ${commitLine(d, c)}`).join('\n')}`,
    `## Checks\n\n${items.length ? `- The tasks in this pull request (${items.map((i) => i.id).join(', ')}) each passed ${ctx.config.review.minReviews === 1 ? 'at least one independent review' : `up to ${Math.max(0, ...items.map((i) => i.cycle))} independent review cycles`}, and all of their blocking findings are fixed` : '- No DevPilot task is in this pull request'}\n- Combined result: ${checks ? `${checks.results.length} checks pass (${checks.executed} run for this pull request${checks.failedRerun ? `, ${checks.failedRerun} of them after a failure` : ''}, ${checks.reused} with a result that is still valid)` : 'no checks are configured'}`,
    `## Limitations\n\n${limitationsOf(d, items, commits).map((x) => `- ${x}`).join('\n') || '- None recorded for the tasks in this pull request'}`,
    items.some((i) => i.activation === 'gated') ? `## Before production\n\n${items.filter((i) => i.activation === 'gated').map((i) => `- ${i.id} needs approval before it is used in production`).join('\n')}` : '',
    // Risks the user accepted are named, so the reviewers of the pull request see them too. The gate may have applied an
    // acceptance after `d` was read, so the saved state is read again.
    ...[acceptedRisks(ctx.state, ctx.now())].map((risks) => (risks.length ? `## Accepted security risks\n\n${risks.map((r) => `- ${r.id} [${r.severity}] ${clip(r.title, 160)}. Accepted by the user in ${r.approval} until ${r.until.slice(0, 10)}: ${clip(r.reason, 200)}`).join('\n')}` : ''))].filter(Boolean).join('\n\n');
  return { title: clip(title, 200), body };
}

/** What applies to the tasks of a pull request and is not done: findings left open as accepted risk, files left out, commits not verified. */
function limitationsOf(d, items, commits) {
  const ids = new Set(items.map((i) => i.id));
  return [
    ...Object.values(d.findings ?? {}).filter((f) => ids.has(f.item) && f.status === 'ACCEPTED_RISK').map((f) => `${f.item}: finding ${f.id} [${f.severity}] is left open as an accepted risk${f.acceptedIn ? `, approved in ${f.acceptedIn}` : ''}: ${clip(f.title, 160)}`),
    ...items.filter((i) => i.leftOut?.length).map((i) => `${i.id}: ${i.leftOut.slice(0, 5).join(', ')} changed while it ran, not by its agent, and ${i.leftOut.length === 1 ? 'is' : 'are'} not in this change`),
    ...commits.map((s) => d.commits[s]).filter((c) => c && !c.item && c.status !== 'included').map((c) => `${c.sha.slice(0, 10)} "${clip(c.subject ?? '', 80)}" is not verified by DevPilot`),
  ];
}

function setItems(d, shas, to, note, now) {
  for (const s of shas) {
    const it = d.items[d.commits[s]?.item ?? d.commits[s]?.evaluation]; if (!it || it.delivery === to || it.commit !== s) continue; // an older commit of a reopened task does not decide its state
    const path_ = { committed: ['queued', 'pr_open', 'merged'], queued: ['pr_open', 'merged'], held: ['queued', 'pr_open', 'merged'], pr_open: ['merged'], none: [] }[it.delivery] ?? [];
    if (to === 'queued' && ['pr_open', 'committed', 'held'].includes(it.delivery)) { move(it, 'delivery', 'queued', note, now); continue; }
    for (const step of path_) { move(it, 'delivery', step, note, now); if (step === to) break; }
  }
}

/** Do the next step on every route that is due. `changed` is true when something moved on. */
export async function deliverOnce(ctx, { provider = null, log = () => {} } = {}) {
  let changed = false; const out = []; let shared = provider;
  const providerOf = async () => (shared ??= await (await import('../providers/index.mjs')).createProvider(ctx.config.delivery, { git: ctx.git, root: ctx.root }));
  if (following(ctx) && removedOpen(ctx, ctx.state).length) {
    try { if (await followRemoved(ctx, await providerOf())) changed = true; } catch (e) {
      if (e.name !== 'DevPilotError' && e.code !== 'PROVIDER') throw e;
      if (['FENCED', 'NOT_COORDINATOR'].includes(e.code)) throw e;
      log(`removed routes: ${e.message}`); // the records stay as they are: a failed request proves nothing
    }
  }
  for (const route of ctx.config.delivery.routes) {
    const d = ctx.state; const s = d.routes[route.id];
    if (!deliveryEnabled(ctx, d) || s?.hold || (s?.nextTry && Date.parse(s.nextTry) > ctx.now())) continue;
    try {
      const p = await providerOf();
      const r = s?.active ? await follow(ctx, p, route, s.active) : await open(ctx, p, route);
      if (r?.changed) { changed = true; log(`${route.id}: ${r.what}`); }
      out.push({ route: route.id, ...r });
      ctx.store.transact((x) => { const t = routeState(x, route.id); t.failures = 0; t.error = null; t.waiting = !r?.changed && /^waiting/.test(r?.what ?? '') ? clip(r.what, 400) : null; if (!r?.changed) t.nextTry = nowIso(ctx.now() + ctx.config.delivery.pollSeconds * 1000); else t.nextTry = null; });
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
    if (s.failures > ctx.config.delivery.retries || LASTING.has(e.kind) || ['NO_PROVIDER', 'NO_TARGET', 'IDENTITY', 'SECRETS', 'SOURCE_IS_TARGET', 'SOURCE_NOT_ACTIVE', 'DETACHED_HEAD', 'BRANCH_POLICY'].includes(e.code)) {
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
    for (const p of Object.values(d.prs)) if (p.route === id && p.describeFailed) delete p.describeFailed; // a refused description update is tried again too (AD-5)
    emit('delivery.retry', { summary: `${id}: delivery is tried again` });
  });
}

function record(ctx, key, pr, extra = {}) {
  return ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d); const rec = d.prs[key]; const before = `${rec.state}/${rec.review}/${rec.checks}`;
    Object.assign(rec, { id: pr.id, url: pr.url, state: pr.state, review: pr.review, checks: pr.checks, mergeable: pr.mergeable, draft: pr.draft, mergeCommit: pr.mergeCommit, mergedAt: pr.mergedAt, seenHead: pr.headSha, checkedAt: nowIso(ctx.now()), ...(pr.adopted ? { adopted: true } : {}), ...extra });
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
  const limit = deliveryRestriction(ctx.state); if (limit) fail('RESTRICTED', `No pull request is made while ${restrictionText(limit)} is in force.`);
  // An open pull request from the branch is taken over. One that is merged already is ours only with exactly our head: a
  // merged pull request of earlier work from the same branch, or one the service lists without its head, is never taken.
  const mine = async () => (await provider.findPullRequests({ source: rec.branch, target: rec.target, state: 'all' })).filter((p) => p.state === 'open' || (p.state === 'merged' && !!rec.head && p.headSha === rec.head)).sort((a, b) => Number(b.id) - Number(a.id))[0] ?? null;
  // One that is open with another title was made by someone else: DevPilot does not write over its description.
  const found = await mine(); if (found) return found.state === 'open' && found.title !== rec.title ? { ...found, adopted: true } : found;
  safeDescription(ctx, rec);
  try { return await provider.createPullRequest({ source: rec.branch, target: rec.target, title: rec.title, body: rec.body, draft: ctx.config.delivery.draft }); } catch (e) {
    if (!['uncertain', 'conflict'].includes(e.kind)) throw e;
    const again = await mine(); if (again) return again; // the request arrived, only the answer was lost
    throw e;
  }
}

function push(ctx, sha, branch) {
  const limit = deliveryRestriction(ctx.state); if (limit) fail('RESTRICTED', `Nothing is pushed while ${restrictionText(limit)} is in force.`);
  // The last guard before anything leaves: never a route's target, and a protected branch only with the typed approval.
  if (ctx.config.delivery.routes.some((r) => r.target === branch)) fail('BRANCH_POLICY', `DevPilot does not push to "${branch}": it is the target of pull requests.`);
  if (guardOf(ctx.config, branch) && !branchAllowed(ctx.state, 'push', branch, ctx.config.delivery.remote)) fail('BRANCH_POLICY', `Pushing "${branch}" needs your typed approval. To ask for it: devpilot branch allow-protected push`);
  ctx.assertCoordinator(ctx.state); const { remote } = ctx.config.delivery; const there = ctx.git.remoteHead(remote, branch);
  if (!there.ok) fail('PUSH_FAILED', `Could not reach ${remote}: ${clip(there.error, 300)}`);
  if (there.sha === sha) return;
  const r = ctx.git.run(['push', '--quiet', '--no-follow-tags', remote, `${sha}:refs/heads/${branch}`], { ok: true, timeout: 300_000 });
  if (r.code === 0) return;
  const now = ctx.git.remoteHead(remote, branch); if (now.ok && now.sha === sha) return;
  fail('PUSH_FAILED', `Pushing ${branch} was refused: ${clip(r.err, 400)}`);
}

/** The title and description leave this machine too: they pass the same checks as the content, before each create and update (AD-3). */
function safeDescription(ctx, text) {
  const all = `${text?.title ?? ''}\n${text?.body ?? ''}`;
  if (findSecrets(all).length) fail('SECRETS', 'The pull request description contains what looks like a secret, so nothing was sent.');
  if (scanText(ctx, all)) fail('IDENTITY', 'The pull request description contains a name from the protected terms list, so nothing was sent.');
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
  // Pushing, or making a pull request, waits while either is restricted: also an interrupted delivery whose branch is pushed already (DP-028).
  const limit = deliveryRestriction(d); if (limit) return { changed: false, what: `waiting: ${restrictionText(limit)} is in force` };
  // An earlier run may have stopped between saving its intention and creating the pull request.
  const unfinished = Object.values(d.prs).find((p) => p.route === route.id && p.state === 'creating');
  if (unfinished) {
    // The security policy may have changed since the intention was saved, so the resumed delivery passes the same gate.
    if (!deliveryGate(ctx, route).ok) return { changed: false, what: 'held by the security policy' };
    if (!migrationDeliveryGate(ctx, route, { base: unfinished.base, head: unfinished.head }).ok) return { changed: false, what: 'held by migration governance' };
    if (!contractGate(ctx, route).ok) return { changed: false, what: 'held by an unapproved breaking API change' };
    if (!stageFindingsGate(ctx, route).ok) return { changed: false, what: 'held by open blocking review findings of planning stages' }; // DP-019
    // Every commit the interrupted delivery would send is cleared for delivery or already in the target. An intention saved by
    // an earlier version may hold commits that are now waiting for their checks and review (IR-1).
    const uncleared = () => {
      const t = ctx.git.resolve(`refs/devpilot/fetched/${unfinished.target}`) ?? ctx.git.resolve(`refs/remotes/${ctx.config.delivery.remote}/${unfinished.target}`) ?? (unfinished.base ? ctx.git.resolve(unfinished.base) : null);
      if (!unfinished.head || !ctx.git.resolve(unfinished.head)) return [String(unfinished.head ?? 'the saved commit')];
      return ctx.git.lines(['rev-list', '--reverse', unfinished.head, ...(t ? [`^${t}`] : [])]).filter((x) => !DELIVERABLE.has(d.commits[x]?.status));
    };
    const holdUnfinished = (bad) => {
      const c = d.commits[bad[0]]; const why = `commit ${bad[0].slice(0, 10)} of the interrupted delivery ${unfinished.key} is ${c ? `${c.status}${c.label ? ` (${c.label})` : ''}` : 'not recorded'}, so it is not cleared for delivery`;
      ctx.store.transact((x, emit) => emit('delivery.unfinished-held', { key: `unfinished-held:${unfinished.key}:${bad[0]}`, summary: `No pull request is opened for ${unfinished.key}: ${why}. It goes on by itself once that commit is cleared` }));
      return { changed: false, what: `waiting: ${why}` };
    };
    // Before anything leaves this computer: the same remote, the same branch, the exact commit that was approved.
    if (unfinished.pushes) {
      const { remote } = ctx.config.delivery; const url = ctx.git.run(['remote', 'get-url', remote], { ok: true });
      if (url.code !== 0) fail('PROVIDER', `The remote "${remote}" is not set up, so the interrupted delivery of ${unfinished.key} waits.`);
      if (unfinished.remoteId && unfinished.remoteId !== remoteIdOf(url.out)) fail('REMOTE_CHANGED', `The interrupted delivery of ${unfinished.key} was saved for another address of "${remote}". Nothing is pushed. Check the remote, then run: devpilot delivery retry ${route.id}`);
    }
    if (unfinished.pushes && unfinished.branch !== ctx.git.branch()) {
      // An intention saved by an earlier version names a branch DevPilot made (devpilot/<route>/<n>). If that branch never
      // reached the remote, nothing was pushed: the intention is dropped and delivery starts again from the checked-out
      // branch, so no branch named by DevPilot is created now (BR-1). Only Git's own answer "no such branch" (exit code 2)
      // counts as absent; an error of the network or of access is never taken for it.
      const seen = ctx.git.run(['ls-remote', '--exit-code', '--heads', ctx.config.delivery.remote, `refs/heads/${unfinished.branch}`], { ok: true });
      if (seen.code === 2) {
        // The branch may be gone because its pull request was merged and the branch deleted while this run was stopped.
        const made = (await provider.findPullRequests({ source: unfinished.branch, target: unfinished.target, state: 'all' })).sort((a, b) => Number(b.id) - Number(a.id))[0] ?? null;
        if (made) { record(ctx, unfinished.key, made); return { changed: true, what: `pull request ${made.url || made.id}, found for the interrupted delivery` }; }
        ctx.store.transact((x, emit) => { delete x.prs[unfinished.key]; emit('delivery.dropped', { summary: `An interrupted delivery from ${unfinished.branch}, saved by an earlier version, was dropped before anything was pushed. Delivery starts again from the checked-out branch` }); });
        return open(ctx, provider, route);
      }
      if (seen.code !== 0 || !seen.out.trim()) fail('PROVIDER', `The remote could not be asked whether ${unfinished.branch} exists, so the interrupted delivery waits: ${(seen.err || `exit code ${seen.code}`).split('\n')[0]}`);
      const there = seen.out.trim().split(/\s+/)[0];
      if (there !== unfinished.head) fail('REMOTE_CHANGED', `${unfinished.branch} on the remote is at ${there.slice(0, 10)}, not at ${String(unfinished.head).slice(0, 10)}, the commit the interrupted delivery was approved for. No pull request is opened. Check the branch, then run: devpilot delivery retry ${route.id}`);
      const bad = uncleared(); if (bad.length) return holdUnfinished(bad);
    } else if (unfinished.pushes) {
      if (!ctx.git.isAncestor(unfinished.head, ctx.git.head())) fail('REMOTE_CHANGED', `${unfinished.branch} no longer contains ${String(unfinished.head).slice(0, 10)}, the commit the interrupted delivery was approved for. Nothing is pushed. Check the branch, then run: devpilot delivery retry ${route.id}`);
      const bad = uncleared();
      if (bad.length) {
        // Nothing of it was pushed while the remote branch is not at its commit: the intention is dropped, and delivery starts
        // again from the queue, which stops at the commit that is not cleared. Pushed already: it is held, with the reason.
        const seen = ctx.git.run(['ls-remote', '--exit-code', '--heads', ctx.config.delivery.remote, `refs/heads/${unfinished.branch}`], { ok: true });
        if (seen.code !== 0 && seen.code !== 2) fail('PROVIDER', `The remote could not be asked whether ${unfinished.branch} was pushed, so the interrupted delivery waits: ${(seen.err || `exit code ${seen.code}`).split('\n')[0]}`);
        // Pushed, or perhaps pushed: the remote branch is at its commit, past it, or at a commit this computer does not have.
        const there = seen.code === 0 ? seen.out.trim().split(/\s+/)[0] : null;
        if (there && (there === unfinished.head || !ctx.git.resolve(there) || ctx.git.isAncestor(unfinished.head, there))) return holdUnfinished(bad);
        ctx.store.transact((x, emit) => { delete x.prs[unfinished.key]; emit('delivery.dropped', { summary: `An interrupted delivery of ${unfinished.branch}, saved by an earlier version, was dropped: the remote branch does not hold its commit, so nothing of it was pushed, and commit ${bad[0].slice(0, 10)} in it is not cleared for delivery` }); });
        return open(ctx, provider, route);
      }
      push(ctx, unfinished.head, unfinished.branch);
    } else { const bad = uncleared(); if (bad.length) return holdUnfinished(bad); }
    const pr = await ensurePr(ctx, provider, unfinished); record(ctx, unfinished.key, pr); return { changed: true, what: `pull request ${pr.url || pr.id}` };
  }
  if (route.waitsFor.some((w) => d.routes[w]?.active)) return { changed: false, what: 'waiting for another route' };
  const queue = queueOf(ctx, d, route); if (!queue.length) return { changed: false, what: 'nothing to deliver' };
  if (!ctx.git.validBranch(route.target)) fail('BAD_BRANCH', `"${route.target}" is not a usable branch name.`);
  const relay = upstreamOf(ctx, route).length > 0; const branch = relay ? route.source : sourceBranch(ctx, route); const pushes = !relay;
  // Routes deliver from the same checked-out branch. Pushing it for one route would add commits to another route's open pull
  // request that nobody approved there, so a route waits while another one has a pull request open from that branch.
  const sharing = pushes && sharedOpen(d, route.id, branch);
  if (sharing && removedRoute(ctx, sharing)) {
    const title = `Pull request ${sharing.id ?? sharing.key} of the removed route ${sharing.route} is still open from ${branch}. Pushing ${branch} for route ${route.id} would add commits to it that nobody approved there, so nothing is pushed`;
    ctx.store.transact((x, emit) => { if (openBlockers(x).some((b) => b.removedPr === sharing.key)) return; const b = addBlocker(ctx, x, emit, { kind: 'external', title, source: 'delivery', recommended: `Merge or close pull request ${sharing.url || sharing.id || sharing.key} on the service. Delivery for route ${route.id} goes on by itself after that` }); b.route = route.id; b.removedPr = sharing.key; });
    return { changed: false, what: `waiting: ${title}. Merge or close it on the service; delivery goes on by itself after that` };
  }
  if (sharing) return { changed: false, what: `waiting: pull request ${sharing.id ?? sharing.key} of route ${sharing.route} is open from ${branch}, and pushing for this route would change it too${d.routes[sharing.route]?.hold ? `. Route ${sharing.route} is on hold; to go on with it: devpilot delivery retry ${sharing.route}` : ''}` };
  if (pushes && guardOf(ctx.config, branch) && !branchAllowed(d, 'push', branch, ctx.config.delivery.remote)) {
    const a = ctx.store.transact((x, emit) => askBranchApproval(ctx, x, emit, 'push', branch));
    return { changed: false, what: `waiting for the typed approval to push the protected branch ${branch}${a ? ` (${a.id}, ${a.status})` : ''}` };
  }
  const target = fetchBranch(ctx, route.target);
  let plan;
  if (relay) {
    const tip = fetchBranch(ctx, route.source); const base = ctx.git.mergeBase(target, tip) ?? target;
    if (containsContent(ctx.git, base, tip, target)) plan = { tip, taken: [], present: queue.map((c) => c.sha), held: [] }; else plan = { tip, taken: queue.map((c) => c.sha), present: [], held: [] };
  } else {
    // Both strategies push the checked-out branch itself, up to the last commit that may go. Nothing is rebuilt.
    plan = withConflicts(ctx, frozen(ctx, route, queue, target), target, route);
  }
  if (plan.present.length) delivered(ctx, route, plan.present, 'already in the target branch');
  if (plan.held.some((h) => h.conflict)) ctx.store.transact((x, emit) => { for (const h of plan.held.filter((y) => y.conflict)) { const b = addBlocker(ctx, x, emit, { item: x.commits[h.sha].item, kind: 'technical', title: `${x.commits[h.sha].item ?? h.sha.slice(0, 10)} is not delivered yet: ${h.why}`, source: 'delivery', recommended: `Bring the newest ${route.target} into the working branch, then run: devpilot delivery retry ${route.id}` }); b.route = route.id; } });
  if (!plan.taken.length) { ctx.store.transact((x) => { routeState(x, route.id).stuck = plan.held.length ? queueMark(queueOf(ctx, x, route)) : null; }); return { changed: plan.present.length > 0, what: plan.held.length ? 'the waiting commits cannot be delivered yet' : 'already delivered' }; }
  // The security policy: unresolved findings, required scans and policy violations hold delivery (see security.mjs).
  if (!deliveryGate(ctx, route).ok) return { changed: false, what: 'held by the security policy' };
  // Destructive migrations and changes to migration history wait for the user's typed approval (see migrations.mjs).
  if (!migrationDeliveryGate(ctx, route, { base: target, head: plan.tip }).ok) return { changed: false, what: 'held by migration governance' };
  // A breaking change to the approved API contract waits for the user's typed approval of exactly that change.
  if (!contractGate(ctx, route).ok) return { changed: false, what: 'held by an unapproved breaking API change' };
  if (!stageFindingsGate(ctx, route).ok) return { changed: false, what: 'held by open blocking review findings of planning stages' }; // DP-019
  // Safety checks on exactly what leaves this machine.
  if (!relay) safeToPush(ctx, target, plan);
  // The checks run on what the pull request would produce: the branch merged into the target. That commit stays local.
  const combined = plan.merged ?? plan.tip; const tree = ctx.git.tree(combined);
  if (s.failedTree === tree) return { changed: false, what: 'the combined checks failed on this content' };
  const checks = ctx.config.tests.units.length || ctx.config.tests.discover.length ? await checkCombined(ctx, { base: target, head: combined }) : null;
  if (checks?.failed.length) {
    ctx.store.transact((x, emit) => { const t = routeState(x, route.id); t.failedTree = tree; t.stuck = queueMark(queueOf(ctx, x, route)); const b = addBlocker(ctx, x, emit, { kind: 'technical', title: `The combined change for ${route.target} fails: ${checks.failed.map((f) => f.unit).slice(0, 5).join(', ')}`, evidence: checks.failed.map((f) => `${f.unit}: .devpilot/evidence/${f.evidence}.log`).join('\n'), source: 'delivery', recommended: 'Add a task that corrects it. Delivery continues when that task is verified' }); b.route = route.id; });
    return { changed: false, what: 'combined checks failed' };
  }
  const text = describe(ctx, d, plan.taken, checks); safeDescription(ctx, text);
  const key = ctx.store.transact((x, emit) => {
    ctx.assertCoordinator(x); const t = routeState(x, route.id); if (t.active) return null;
    t.seq += 1; while (x.prs[`${route.id}-${t.seq}`]) t.seq += 1;
    t.stuck = null; const id = `${route.id}-${t.seq}`;
    x.prs[id] = { key: id, route: route.id, branch, target: route.target, base: target, head: plan.tip, commits: plan.taken, items: plan.taken.map((c) => x.commits[c]?.item).filter(Boolean), pushes, ...(pushes ? { remoteId: remoteIdOf(ctx.git.try(['remote', 'get-url', ctx.config.delivery.remote]) ?? '') } : {}), ...text, state: 'creating', review: 'none', checks: 'none', tests: checks ? { executed: checks.executed, reused: checks.reused, ...(checks.failedRerun ? { failedRerun: checks.failedRerun } : {}) } : null, createdAt: nowIso(ctx.now()) };
    emit('delivery.prepared', { summary: `${plan.taken.length} verified commit(s) are ready for ${route.target}` });
    return id;
  });
  if (!key) return { changed: false, what: 'another process is delivering' };
  const rec = ctx.state.prs[key];
  if (pushes) push(ctx, rec.head, rec.branch);
  const pr = await ensurePr(ctx, provider, rec); record(ctx, key, pr);
  return { changed: true, what: `pull request ${pr.url || pr.id}` };
}

/**
 * Another route's pull request that is being created or is open from this branch, or null. A route removed from the
 * settings counts too: its pull request still receives whatever is pushed to the branch. followRemoved asks the provider
 * about those, so the wait ends when the user merges or closes it.
 */
const sharedOpen = (d, routeId, branch) => Object.values(d.prs).find((p) => p.route !== routeId && p.branch === branch && ['creating', 'open'].includes(p.state)) ?? null;
const removedRoute = (ctx, rec) => !ctx.config.delivery.routes.some((r) => r.id === rec.route);
const removedOpen = (ctx, d) => Object.values(d.prs).filter((p) => removedRoute(ctx, p) && ['creating', 'open'].includes(p.state));
// Following only reads from the provider, so it goes on without routes and without a current scope approval.
const following = (ctx) => ctx.config.mode !== 'advisory' && ctx.config.delivery.authorized && ctx.config.delivery.provider !== 'none';

/**
 * Pull requests of routes that are no longer in the settings are still followed: one that was merged or closed on the
 * service is recorded so, and nothing waits for it any longer. A record of a pull request that was never opened is closed.
 * Only an answer of the provider counts. When it cannot be asked, the record stays as it is, and so does any wait for it.
 */
async function followRemoved(ctx, provider) {
  let changed = false;
  for (const rec of removedOpen(ctx, ctx.state)) {
    if (rec.checkedAt && Date.parse(rec.checkedAt) + ctx.config.delivery.pollSeconds * 1000 > ctx.now()) continue;
    const found = await provider.findPullRequests({ source: rec.branch, target: rec.target, state: 'all' });
    const pr = rec.id != null ? found.find((x) => String(x.id) === String(rec.id)) ?? null
      : found.filter((x) => x.state === 'open' && (!x.headSha || !rec.head || x.headSha === rec.head)).sort((a, b) => Number(b.id) - Number(a.id))[0] ?? null;
    // Not listed: no proof that it is closed, so it is kept, and asked about again after the usual wait.
    if (rec.id != null && !pr) { ctx.store.transact((d) => { if (d.prs[rec.key]) d.prs[rec.key].checkedAt = nowIso(ctx.now()); }); continue; }
    const state = !pr ? 'closed' : pr.state === 'merged' ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
    const moved = ctx.store.transact((d, emit) => {
      ctx.assertCoordinator(d); const r = d.prs[rec.key]; if (!r || !['creating', 'open'].includes(r.state)) return false;
      const was = r.state; Object.assign(r, { checkedAt: nowIso(ctx.now()) });
      if (pr) Object.assign(r, { id: pr.id, url: pr.url, review: pr.review ?? r.review, seenHead: pr.headSha ?? r.seenHead });
      if (state === 'open') { r.state = 'open'; return was !== 'open'; }
      Object.assign(r, { state, ...(state === 'merged' ? { mergedAt: pr.mergedAt ?? nowIso(ctx.now()), mergeCommit: pr.mergeCommit ?? null } : { closedAt: nowIso(ctx.now()) }), ...(pr ? {} : { note: 'Never opened: its route was removed from the settings first' }) });
      for (const b of openBlockers(d)) if (b.source === 'delivery' && b.removedPr === r.key) { Object.assign(b, { status: 'resolved', resolution: `Pull request ${r.id ?? r.key} was ${state}`, closedAt: nowIso(ctx.now()) }); emit('blocker.resolved', { summary: `${b.id} resolved` }); }
      emit(`pr.${state}`, { key: `${state}:${r.key}`, summary: `Pull request ${r.id ?? r.key} of the removed route ${r.route} is ${state}${pr ? '' : ' (it was never opened)'}` });
      return true;
    });
    changed ||= moved;
  }
  return changed;
}

/**
 * The branch a route delivers from: the checked-out branch. It may not be the route's target, since a pull request needs
 * a branch of its own and DevPilot does not create one, and a configured source has to be the checked-out branch.
 */
function sourceBranch(ctx, route) {
  const active = ctx.git.branch();
  if (!active) fail('DETACHED_HEAD', `No branch is checked out, so there is nothing to open a pull request from for ${route.target}. Check out your own branch, then run: devpilot delivery retry ${route.id}`);
  if (route.source && route.source !== active) fail('SOURCE_NOT_ACTIVE', `Route ${route.id} delivers from "${route.source}", but "${active}" is checked out. DevPilot does not switch branches. Check out "${route.source}" or clear the route's source, then run: devpilot delivery retry ${route.id}`);
  const targetOf = ctx.config.delivery.routes.find((r) => r.id !== route.id && r.target === active);
  if (targetOf) fail('SOURCE_IS_TARGET', `"${active}" is checked out, and it is the target of route ${targetOf.id}. DevPilot never pushes the target of a pull request, so nothing is delivered from it. Create and check out your own branch, then run: devpilot delivery retry ${route.id}`);
  if (active === route.target) fail('SOURCE_IS_TARGET', `"${active}" is checked out, and it is the target of route ${route.id}. A pull request needs a source branch of its own, and DevPilot does not create branches or push to ${route.target}. Create and check out your own branch (the commits come along), then run: devpilot delivery retry ${route.id}`);
  return active;
}

/** A branch that would not merge cleanly into the target is not pushed: the user decides how to combine them. */
function withConflicts(ctx, plan, target, route) {
  if (!plan.taken.length) return plan;
  const base = ctx.git.mergeBase(target, plan.tip); if (!base) return plan; // unrelated histories: the provider says what it makes of them
  const m = ctx.git.mergeTrees(base, target, plan.tip);
  if (m.clean) return base === target ? plan : { ...plan, merged: ctx.git.commitTree(m.tree, [target, plan.tip], `Combined result of ${route.id} for its checks\n`, snapshotAuthor) };
  return { ...plan, tip: null, taken: [], held: [{ sha: plan.taken[0], why: `the branch conflicts with ${route.target} in ${m.conflicts.slice(0, 5).join(', ')}`, conflict: true }] };
}

/** Push the checked-out branch itself, only up to the last commit that may go. Commits before the first are the user's to clear. */
function frozen(ctx, route, queue, target) {
  const head = ctx.git.head(); const range = ctx.git.lines(['rev-list', '--reverse', '--topo-order', `${target}..${head}`]);
  const old = range.filter((x) => !ctx.state.commits[x]);
  // A commit recorded as in the target that this target does not hold was in another target, or in this one under another
  // name: it is asked about like any commit DevPilot did not make, before it goes here (IR-5).
  const stale = range.filter((x) => ctx.state.commits[x]?.status === 'in-target');
  // Every commit that would be pushed is recorded with what it is first: commits from before DevPilot started, and commits an
  // adoption left out because another route's target holds them. Without a record, delivery would stop at them unexplained.
  if (old.length || stale.length) {
    const rows = old.length ? rangeCommits(ctx, [`${target}..${head}`]) : null;
    ctx.store.transact((x, emit) => {
      if (old.length) recordCommits(ctx, x, emit, old, rows);
      for (const sha of stale) {
        if (x.commits[sha]?.status !== 'in-target') continue;
        Object.assign(x.commits[sha], { status: 'unexpected', asked: false });
        emit('commit.not-in-target', { key: `not-in-target:${route.id}:${sha}`, summary: `Commit ${sha.slice(0, 10)} is not in ${route.target}, so it is asked about before it is delivered there` });
      }
    });
  }
  const d = ctx.state; const ok = new Set(queue.map((c) => c.sha)); let tip = null; const taken = [];
  for (const sha of range) {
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
    if (pr.review === 'changes_requested') notes.push(['changes', `A reviewer asked for changes. Add a task for them. When it is verified, ${configApproval(ctx, ctx.state, route) ? 'it is added to the pull request by itself' : `run: devpilot delivery amend ${key}`}`]);
    if (pr.mergeable === false) notes.push(['conflict', `The pull request conflicts with ${route.target}. A person has to decide how to combine them`]);
    // One passing failure is only tried again; a lasting refusal, or a second failure in a row, is said, with when it is tried
    // again as things are now (AD-5). A failure for an older head is tried again in this pass: a notice already raised stays as
    // it is until that try has an answer, and none is raised for it.
    const df = rec.bodyPending && rec.describeFailed; const paused = deliveryRestriction(ctx.state); const current = df?.head === rec.head;
    const raised = rec.notified?.description?.text;
    if (df && !current && !paused && raised) notes.push(['description', raised]);
    else if (df && (df.lasting || df.count > 1) && (current || paused)) {
      const after = df.lasting && current ? ` when commits are added to it, or after: devpilot delivery retry ${route.id}` : '';
      const when = paused ? ` once ${restrictionText(paused)} is no longer in force${after ? `, and then${after}` : ''}` : after;
      notes.push(['description', `Its description could not be updated (${df.error}), so it may not name every task in it. The commits are pushed. DevPilot tries again${when}`]);
    }
    // Each failed job is classified and followed up in ci-failures.mjs. Only reading: nothing is merged, approved or re-run.
    const ci = await followChecks(ctx, provider, route, key, pr);
    if (pr.checks === 'failed' && !ci.read) notes.push(['checks', 'A required check of the pull request fails. Read its log, then add a task to correct it']);
    noticesOf(ctx, route, key, notes, pr.headSha ?? rec.head, pr.url);
    const amend = ctx.state.prs[key].amend; const limit = deliveryRestriction(ctx.state);
    if (amend?.length && limit) return { changed, what: `waiting to extend the pull request: ${restrictionText(limit)} is in force` };
    if (amend?.length) { await amendNow(ctx, key, amend); await describeAgain(ctx, provider, key); return { changed: true, what: 'the pull request was extended as approved' }; }
    const auto = await autoExtend(ctx, route, key, pr);
    await describeAgain(ctx, provider, key); // also a description an interrupted run did not write
    if (auto?.changed) return auto;
    noticeReady(ctx, route, key, pr);
    return auto ?? { changed, what: `review ${pr.review}, checks ${pr.checks}` };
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
  const head = rec.head; const ok = [merge, tip].filter(Boolean).some((x) => (x === tip || ctx.git.isAncestor(x, tip)) && containsContent(ctx.git, rec.base, head, x));
  if (!ok) {
    ctx.store.transact((d, emit) => { const b = addBlocker(ctx, d, emit, { kind: 'external', title: `Pull request ${pr.url || pr.id} is merged, but ${route.target} does not contain exactly the reviewed content`, source: 'delivery', evidence: `Expected ${head}, target ${tip}`, recommended: `Compare them. If the difference is intended: devpilot delivery accept ${key}` }); b.route = route.id; b.pr = key; const s = routeState(d, route.id); s.hold = { reason: b.title, blocker: b.id, at: nowIso(ctx.now()) }; Object.assign(d.prs[key], { mergedAt: pr.mergedAt, mergeCommit: pr.mergeCommit, mismatch: true }); });
    return { changed: true, what: 'merged with different content' };
  }
  finishMerge(ctx, route, key, pr, tip);
  return { changed: true, what: `merged into ${route.target}` };
}

/**
 * Each notice of an open pull request is raised once for each time its condition appears, with a blocker. When the service
 * no longer reports it, the blocker is resolved and the notice can be raised again; a failing check is raised again for a
 * new head. Before, a notice was raised once for the whole pull request until an amend.
 */
function noticesOf(ctx, route, key, notes, head, url) {
  const raised = ctx.state.prs[key].notified ?? {};
  // A description notice whose text no longer holds, after commits were added or a restriction began or ended, is replaced (AD-5).
  // One raised before its text was kept counts as changed.
  const changedText = (k, v) => k === 'description' && v?.text !== notes.find(([n]) => n === k)?.[1];
  const gone = Object.entries(raised).filter(([k, v]) => !notes.some(([n]) => n === k) || (k === 'checks' && v?.head && v.head !== head) || changedText(k, v));
  const fresh = notes.filter(([k]) => !raised[k] || gone.some(([g]) => g === k));
  if (!gone.length && !fresh.length) return;
  ctx.store.transact((d, emit) => {
    const r = d.prs[key]; r.notified ??= {};
    for (const [k, v] of gone) { const b = v?.blocker ? d.blockers[v.blocker] : null; if (b?.status === 'open') resolveBlocker(ctx, d, emit, b.id, { resolution: !notes.some(([n]) => n === k) ? 'The service no longer reports it' : k === 'checks' ? 'The pull request has a new head' : 'Replaced by a notice that says what holds now', by: 'delivery' }); delete r.notified[k]; }
    for (const [k, text] of fresh) { const b = addBlocker(ctx, d, emit, { kind: 'external', title: `${r.title}: ${text}`, source: 'delivery', evidence: url, recommended: text }); b.route = route.id; b.pr = key; r.notified[k] = { at: nowIso(ctx.now()), blocker: b.id, head, ...(k === 'description' ? { text } : {}) }; }
  });
}

/**
 * Once for each head: the open pull request's checks pass (or the target requires none) and nobody asked for changes, so it
 * is ready for a person to review and merge. DevPilot only says so; it never approves or merges.
 */
function noticeReady(ctx, route, key, pr) {
  const rec = ctx.state.prs[key]; const head = pr.headSha ?? rec.head;
  const known = ctx.state.meta?.ci?.policy?.[route.target]; const noneRequired = Array.isArray(known?.checks) && known.checks.length === 0;
  const green = pr.checks === 'passed' || (pr.checks === 'none' && noneRequired);
  if (!green || pr.review === 'changes_requested' || pr.mergeable === false || head !== rec.head || rec.amending || rec.ready?.head === head || openCiFailures(ctx.state).some((f) => f.pr === key)) return false;
  return ctx.store.transact((d, emit) => {
    const r = d.prs[key]; if (r.ready?.head === head) return false; r.ready = { head, at: nowIso(ctx.now()) };
    return emit('pr.ready', { key: `ready:${key}:${head}`, summary: `Pull request ${pr.url || pr.id} is ready for a person to review and merge: ${pr.checks === 'passed' ? 'its checks pass' : 'the target requires no check'} and no changes are requested. DevPilot does not approve or merge it` });
  });
}

/** Write the description of a pull request DevPilot made again, after commits were added to it. */
async function describeAgain(ctx, provider, key) {
  // A restriction on pull requests holds this change too; it is written once the restriction ends.
  const rec = ctx.state.prs[key]; if (!rec?.bodyPending || rec.state !== 'open' || deliveryRestriction(ctx.state)) return false;
  // A pull request someone else opened from the branch keeps its own description, and a service without the call keeps the first one.
  if (rec.adopted || typeof provider.updatePullRequest !== 'function') { ctx.store.transact((d) => { d.prs[key].bodyPending = null; }); return false; }
  // The commits are pushed by now. A service that refuses or fails the update does not hold delivery (AD-5): the pull
  // request says so with a notice, and the update is tried again, after a lasting refusal only once commits are added.
  const df = rec.describeFailed?.head === rec.head ? rec.describeFailed : null;
  if (df?.lasting || (df?.retryAt && Date.parse(df.retryAt) > ctx.now())) return false;
  const t = rec.tests; const text = describe(ctx, ctx.state, rec.commits, t ? { results: { length: t.count ?? t.executed + t.reused }, executed: t.executed, reused: t.reused, failedRerun: t.failedRerun ?? 0 } : null);
  safeDescription(ctx, text);
  try { await provider.updatePullRequest(rec.id, text); } catch (e) {
    if (e.code !== 'PROVIDER') throw e; // ProviderError of the real services, and the simulated one's
    ctx.store.transact((d, emit) => { d.prs[key].describeFailed = { head: rec.head, lasting: LASTING.has(e.kind), count: (df?.count ?? 0) + 1, error: clip(e.message, 300), at: nowIso(ctx.now()), ...(e.retryAfterMs ? { retryAt: nowIso(ctx.now() + e.retryAfterMs) } : {}) }; emit('pr.describe-failed', { key: `describe-failed:${key}:${rec.head}`, summary: `The description of pull request ${rec.id} could not be updated: ${clip(e.message, 300)}. Its commits are pushed, and delivery goes on` }); });
    return false;
  }
  ctx.store.transact((d, emit) => { delete d.prs[key].describeFailed; Object.assign(d.prs[key], { ...text, bodyPending: null }); emit('pr.described', { summary: `The description of pull request ${rec.id} names ${d.prs[key].items.join(', ')} now` }); });
  return true;
}

/**
 * With the user's typed approval of the delivery configuration of this route, the cleared commits that follow the head of
 * its open pull request on the checked-out branch are added to it. The same gates and checks run as for an amend, and
 * nothing is rewritten. Null when no such approval holds: the pull request stays frozen, as without it.
 */
async function autoExtend(ctx, route, key, pr) {
  const d = ctx.state; const rec = d.prs[key]; if (!rec.pushes) return null;
  const branch = ctx.git.branch();
  if (branch !== rec.branch) {
    // Another branch is checked out: nothing is pushed, and it is said, not left to look like a wait for a review.
    if (!configFor(ctx, d, route, rec.branch) || !queueOf(ctx, d, route).length) return null;
    const text = `"${branch ?? 'no branch'}" is checked out, not "${rec.branch}" of the open pull request ${rec.id ?? key}. Nothing is pushed or added to it. DevPilot does not switch branches: check out "${rec.branch}" to go on`;
    ctx.store.transact((x, emit) => emit('delivery.branch-mismatch', { key: `branch-mismatch:${key}:${branch}:${rec.head}`, summary: text }));
    return { changed: false, what: `waiting: ${text}` };
  }
  const approval = configApproval(ctx, d, route); if (!approval) return null;
  // The approval names a target and a repository: an open pull request to another target, or on another remote, is not
  // extended by itself (AD-1).
  if (rec.target !== route.target || (rec.remoteId && rec.remoteId !== approval.items.repo)) return { changed: false, what: `waiting: pull request ${rec.id ?? key} goes to "${rec.target}"${rec.remoteId && rec.remoteId !== approval.items.repo ? ' on another remote' : ''}, which the delivery configuration ${approval.id} does not name, so nothing is added to it by itself. Add to it with: devpilot delivery amend ${key}` };
  // Someone else pushed to the branch: nothing is pushed over it (the notice above says so).
  if (pr.headSha && pr.headSha !== rec.head && pr.headSha !== rec.amending?.tip) return { changed: false, what: `waiting: the branch of pull request ${rec.id ?? key} holds commits DevPilot did not push, so nothing is added to it` };
  const limit = deliveryRestriction(d); if (limit) return { changed: false, what: `waiting to add to the pull request: ${restrictionText(limit)} is in force` };
  // An earlier run pushed and stopped before it recorded the push. Its commits are on the server, so they are used.
  if (rec.amending && ctx.git.remoteHead(ctx.config.delivery.remote, rec.branch).sha === rec.amending.tip) { finishAmend(ctx, key, rec.amending, { by: rec.amending.by ?? approval.id }); return { changed: true, what: 'an interrupted addition to the pull request was completed' }; }
  const plan = nextCommits(ctx, d, rec, route);
  if (!plan.taken.length) return plan.why ? { changed: false, what: `waiting: ${plan.why}` } : null;
  // Checks that failed on exactly this content are not run again with every poll.
  const tree = ctx.git.tree(plan.tip); if (rec.autoFailed === tree) return { changed: false, what: 'waiting: the checks fail with the commits that would be added' };
  const items = [...new Set(plan.taken.map((c) => d.commits[c]?.item ?? c.slice(0, 10)))];
  try { await extendWith(ctx, key, plan, (code, text) => { throw Object.assign(new Error(text), { autoStop: code }); }, { by: approval.id }); } catch (e) {
    if (!e.autoStop) throw e;
    if (['SECRETS', 'IDENTITY'].includes(e.autoStop)) fail(e.autoStop, e.message); // the route is held, as before a new pull request
    if (e.autoStop === 'CHECKS_FAILED') ctx.store.transact((x, emit) => { x.prs[key].autoFailed = tree; const b = addBlocker(ctx, x, emit, { kind: 'technical', title: `${items.join(', ')} cannot be added to pull request ${rec.id ?? key}: ${e.message}`, source: 'delivery', recommended: 'Add a task that corrects it. It is added when that task is verified' }); Object.assign(b, { route: route.id, pr: key, autoChecks: key }); });
    return { changed: false, what: `waiting: ${e.message}` };
  }
  return { changed: true, what: `${items.join(', ')} added to the pull request, under the delivery configuration ${approval.id}` };
}

/** The cleared commits that follow the head of the pull request on its branch, in order, up to the first that is not cleared. */
function nextCommits(ctx, d, rec, route) {
  const none = { tip: rec.head, taken: [], present: [], held: [], why: null }; const queue = queueOf(ctx, d, route); if (!queue.length) return none;
  const head = ctx.git.head();
  if (!ctx.git.isAncestor(rec.head, head)) return { ...none, why: `${rec.branch} no longer contains the commits of the pull request, so nothing is added to it` };
  const ok = new Set(queue.map((c) => c.sha)); const room = ctx.config.delivery.maxCommitsPerPr - rec.commits.length; const taken = []; let tip = rec.head;
  const all = ctx.git.lines(['rev-list', '--reverse', '--topo-order', `${rec.head}..${head}`]);
  // Commits the target holds already, such as the target merged into the branch, need nothing of their own: they are passed
  // over, and only cleared commits are taken (AD-4).
  const refs = [`refs/devpilot/fetched/${rec.target}`, `refs/remotes/${ctx.config.delivery.remote}/${rec.target}`].map((r) => ctx.git.resolve(r)).filter(Boolean);
  const outside = refs.length ? new Set(ctx.git.lines(['rev-list', `${rec.head}..${head}`, '--not', ...refs])) : null;
  const range = outside ? all.filter((x) => outside.has(x)) : all;
  for (const sha of range) { if (!ok.has(sha) || taken.length >= room) break; taken.push(sha); tip = sha; }
  const stop = range[taken.length];
  return { tip, taken, present: [], held: [], why: !taken.length && stop && taken.length < room && range.some((x) => ok.has(x)) ? `commit ${stop.slice(0, 10)} on ${rec.branch} is not cleared for delivery, so nothing after it is added to the pull request` : null };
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
  const limit = deliveryRestriction(d); if (limit) fail('RESTRICTED', `The pull request is not extended while ${restrictionText(limit)} is in force.`);
  const add = addable(d, rec, items);
  // Problems are for the user to look at. Asking again with every check of the pull request would not change them.
  const stop = (code, text) => { ctx.store.transact((x) => { x.prs[key].amend = null; }); fail(code, text); };
  // A pull request from the checked-out branch grows by the commits that follow its head there. One from a branch an
  // earlier version made gets the commits rebuilt on top of it.
  const plan = rec.branch === ctx.git.branch() ? extend(ctx, d, rec, add) : compose(ctx, d, add, rec.head, rec.route); if (!plan.taken.length && !plan.held.length) stop('NOTHING_TO_ADD', 'Those tasks have no commit that can be added.');
  if (plan.held.length) stop('CONFLICT', `Cannot extend the pull request: ${plan.held[0].why}.`);
  await extendWith(ctx, key, plan, stop);
}
/**
 * The gates and checks before commits are added to an open pull request, then the push. The same for an amend the user
 * approved and for an addition under the delivery configuration (`by`); `stop` says what a problem does.
 */
async function extendWith(ctx, key, plan, stop, { by = null } = {}) {
  const d = ctx.state; const rec = d.prs[key];
  try { safeToPush(ctx, rec.head, plan); } catch (e) { stop(e.code, e.message); }
  const gate = deliveryGate(ctx, ctx.config.delivery.routes.find((r) => r.id === rec.route) ?? { id: rec.route, target: rec.target });
  if (!gate.ok) stop('SECURITY_POLICY', `The pull request was not extended, because the security policy holds delivery: ${gate.reasons.slice(0, 3).map((r) => r.text).join('; ')}. See: devpilot security`);
  const mig = migrationDeliveryGate(ctx, ctx.config.delivery.routes.find((r) => r.id === rec.route) ?? { id: rec.route, target: rec.target }, { base: rec.base, head: plan.tip });
  if (!mig.ok) stop('MIGRATION_GOVERNANCE', `The pull request was not extended, because migration governance holds delivery: ${mig.reasons.slice(0, 3).map((r) => r.text).join('; ')}. See: devpilot migrations check`);
  const api = contractGate(ctx, ctx.config.delivery.routes.find((r) => r.id === rec.route) ?? { id: rec.route, target: rec.target });
  if (!api.ok) stop('BREAKING_API_CHANGE', `The pull request was not extended: ${api.reasons[0].text}. ${api.reasons[0].remedy}`);
  const sf = stageFindingsGate(ctx, ctx.config.delivery.routes.find((r) => r.id === rec.route) ?? { id: rec.route, target: rec.target }); // DP-019
  if (!sf.ok) stop('STAGE_FINDINGS', `The pull request was not extended: ${sf.reasons[0].text}. ${sf.reasons[0].remedy}`);
  const other = sharedOpen(d, rec.route, rec.branch);
  if (other) stop('SHARED_BRANCH', `The pull request was not extended: pull request ${other.id ?? other.key} of route ${other.route} is also open from ${rec.branch}, and pushing would add these commits to it too. Wait until it is merged or closed.`);
  const checks = ctx.config.tests.units.length || ctx.config.tests.discover.length ? await checkCombined(ctx, { base: rec.base, head: plan.tip }) : null;
  if (checks?.failed.length) stop('CHECKS_FAILED', `The pull request was not extended, because these checks fail with the added tasks: ${checks.failed.map((f) => f.unit).slice(0, 5).join(', ')}. Correct them, then ask again.`);
  // The description that names the added tasks is written after the push: it is checked before anything is pushed.
  if (!rec.adopted) try { safeDescription(ctx, describe(ctx, d, [...rec.commits, ...plan.taken], checks)); } catch (e) { stop(e.code, e.message); }
  ctx.store.transact((x) => { x.prs[key].amending = { tip: plan.tip, taken: plan.taken, ...(by ? { by } : {}) }; });
  push(ctx, plan.tip, rec.branch);
  finishAmend(ctx, key, plan, { checks, by });
}
/** The approved commits, if they follow the head of the pull request on its branch with nothing else in between. */
function extend(ctx, d, rec, add) {
  const want = new Set(add.map((c) => c.sha)); const taken = []; let tip = rec.head; const held = []; const head = ctx.git.head();
  if (!ctx.git.isAncestor(rec.head, head)) return { tip, taken, present: [], held: [{ sha: rec.head, why: `${rec.branch} no longer contains the commits of the pull request` }] };
  for (const sha of ctx.git.lines(['rev-list', '--reverse', '--topo-order', `${rec.head}..${head}`])) {
    if (taken.length === want.size) break;
    if (!want.has(sha)) { held.push({ sha, why: `${d.commits[sha]?.item ?? sha.slice(0, 10)} comes before them on ${rec.branch} and was not part of the request` }); break; }
    taken.push(sha); tip = sha;
  }
  if (!held.length && taken.length < want.size) held.push({ sha: [...want].find((x) => !taken.includes(x)), why: `not all of their commits are on ${rec.branch}` });
  return { tip, taken, present: [], held };
}
function finishAmend(ctx, key, plan, { checks = undefined, by = null } = {}) {
  ctx.store.transact((x, emit) => {
    const r = x.prs[key]; r.amending = null; r.head = plan.tip; r.commits = [...r.commits, ...plan.taken]; r.items = [...new Set([...r.items, ...plan.taken.map((c) => x.commits[c].item).filter(Boolean)])]; r.amend = null;
    // The description names the added tasks too; follow() writes it to the service. The checks are those of the new head.
    r.bodyPending = true; if (checks !== undefined) r.tests = checks ? { executed: checks.executed, reused: checks.reused, count: checks.results.length, ...(checks.failedRerun ? { failedRerun: checks.failedRerun } : {}) } : null;
    for (const c of plan.taken) (x.commits[c].routes ??= {})[r.route] = { status: 'pr_open', pr: key }; setItems(x, plan.taken, 'pr_open', 'added to the open pull request', ctx.now());
    const added = [...new Set(plan.taken.map((c) => x.commits[c].item ?? c.slice(0, 10)))].join(', ');
    // Added under the delivery configuration: a reviewer's request or a failing check stays until the service no longer reports it.
    if (by) { r.autoFailed = null; for (const b of openBlockers(x)) if (b.autoChecks === key) resolveBlocker(ctx, x, emit, b.id, { resolution: 'The commits were added with passing checks', by: 'delivery' }); emit('pr.amended', { summary: `${added} added to pull request ${r.id} automatically, under the delivery configuration ${by}` }); return; }
    r.notified = {}; for (const b of openBlockers(x)) if (b.pr === key) Object.assign(b, { status: 'resolved', resolution: 'The requested changes were added', closedAt: nowIso(ctx.now()) }); emit('pr.amended', { summary: `${added} added to pull request ${r.id}, as approved` });
  });
}
