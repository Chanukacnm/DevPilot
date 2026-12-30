// Progress, status and reports. Every figure is counted from the project state. Nothing is estimated and nothing is
// hidden: blocked tasks stay in the total, and deferred tasks are always listed separately.
import { approvalCheck } from './approvals.mjs';
import { ancestors, leaves } from './plan.mjs';
import { heldBy, phases, rows } from './lifecycle.mjs';
import { UNCHECKED, findingsOf, isBlocking, reviewsNeeded } from './review.mjs';
import { ACTIVE, capacity } from './workers.mjs';
import { blockerView, decisionViews, gateView, openBlockers } from './blockers.mjs';
import { coverage } from './registry.mjs';
import { evidenceLinks } from './testing.mjs';
import { isCapability, projectWork } from './spaces.mjs';
import { clip, nowIso } from './util.mjs';
import { hostId, processStart, sameStart } from './context.mjs';
import { designOverview } from './artifacts.mjs';
import { requestedModel } from './config.mjs';
import { READINESS_LEVELS, phaseProgress, phaseText, readinessRecord, readinessText } from './readiness.mjs';
import { ciText, ciView } from './ci-failures.mjs';
import { classText, flakyChecks } from './test-reliability.mjs';
import { isUnresolved, lineOf, reviewStatus, stageFindings, stageFindingsText, stageFindingsView } from './stage-findings.mjs';
import { branchText, branchView } from './branch-policy.mjs';
import { configApproval, configFor } from './delivery-config.mjs';

const pct = (a, b) => (b ? Math.floor((a / b) * 1000) / 10 : 0); // rounded down, so 100 % always means all of it
const ago = (ctx, iso) => { const m = Math.max(0, Math.round((ctx.now() - Date.parse(iso)) / 60_000)); return m < 1 ? 'now' : m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.round(m / 1440)} days`; };

export function runnerAlive(ctx, d) {
  const r = d.meta.runner; if (!r || (r.fence !== undefined && r.fence !== d.meta.coordinator?.fence)) return false;
  // Its process decides where it can be seen: a runner blocked in a long Git call misses heartbeats but is not dead. The
  // limit there covers records without a start time. Elsewhere the heartbeat decides.
  const here = r.host === hostId(); if (ctx.now() - Date.parse(r.at) > (here ? 3_600_000 : 180_000)) return false; if (r.host && !here) return true;
  try { process.kill(r.pid, 0); } catch (e) { return e.code === 'EPERM'; }
  // A number that runs, but a process that started at another time: the runner crashed and another program got its number.
  // A recent heartbeat already shows the runner itself, and reading a start time takes a while on Windows.
  if (!r.start || ctx.now() - Date.parse(r.at) < 180_000) return true;
  return sameStart(processStart(r.pid), r.start);
}

/**
 * Where each approved task is, and the milestones it reached. Leaves only, so a parent and its children are never both
 * counted. Deferred tasks are outside the total; deferred and on-hold tasks never count as done.
 *   Current state, each task in exactly one of: planned (waiting for dependencies or approval), ready, running (being
 *   built or fixed by a worker with recent activity), stalled (its worker shows no recent activity; it is not projected
 *   as running, and the worker stays in the history), inReview, testing, blocked, onHold, failed, implemented. These add
 *   up to total.
 *   Milestones, counted among those: implemented (implementation complete = verified, the same as verified), accepted (user
 *   acceptance gates cleared by the user; null when no task has an acceptance gate, because there is nothing to count),
 *   committed, prPending (in an open pull request), merged, deploymentVerified (tasks active in production; null while no
 *   task is, because nothing in the state proves a deployment otherwise).
 */
function states(ctx, d, scope, done) {
  const now = ctx.now(); const live = Object.values(d.workers).filter((w) => ACTIVE.has(w.status) && w.item);
  const quiet = (w) => w.status === 'running' && (now - Date.parse(w.lastSeen)) / 60_000 > ctx.config.concurrency.staleMinutes;
  const stalled = new Set(live.filter(quiet).map((w) => w.item)); for (const w of live) if (!quiet(w)) stalled.delete(w.item);
  const isDone = new Set(done.map((r) => r.item.id));
  const out = { planned: 0, ready: 0, running: 0, stalled: 0, inReview: 0, testing: 0, blocked: 0, onHold: 0, failed: 0, implemented: 0 };
  for (const r of scope) {
    const { key, group } = r.e; const hold = heldBy(d, r.item)?.kind;
    const k = isDone.has(r.item.id) ? 'implemented' : hold === 'on_hold' || key === 'on_hold' ? 'onHold' : group === 'blocked' ? 'blocked' : group === 'failed' ? 'failed' : group === 'waiting' ? 'planned' : group === 'ready' ? 'ready'
      : group === 'active' ? (stalled.has(r.item.id) ? 'stalled' : key === 'review' ? 'inReview' : key === 'testing' ? 'testing' : 'running') : 'onHold'; // a verified task the user put on hold
    out[k] += 1;
  }
  const uat = (it) => ancestors(d.items, it).flatMap((n) => (n.gates ?? []).filter((g) => g.kind === 'uat'));
  const withUat = scope.filter((r) => uat(r.item).length);
  const deployed = scope.filter((r) => r.item.activation === 'active').length;
  return {
    ...out,
    accepted: withUat.length ? withUat.filter((r) => isDone.has(r.item.id) && uat(r.item).every((g) => g.status === 'cleared')).length : null,
    committed: scope.filter((r) => r.item.delivery !== 'none').length, prPending: scope.filter((r) => r.item.delivery === 'pr_open').length, merged: scope.filter((r) => r.item.delivery === 'merged').length,
    deploymentVerified: deployed || null,
  };
}

/**
 * Tasks added, removed or changed since the user approved the scope, from the scope the approval recorded. A micro-task
 * that breaks down an approved task is not new scope. Removed: approved tasks that no longer exist or were deferred later.
 * null when no scope was approved yet.
 */
function scopeChanges(d, all) {
  const a = Object.values(d.approvals).filter((x) => x.kind === 'scope' && x.status === 'approved' && x.items?.scope).at(-1);
  if (!a) return null;
  const base = a.items.scope; const deferred = (r) => r.e.group === 'deferred' || heldBy(d, r.item)?.kind === 'deferred';
  const added = all.filter((r) => !deferred(r) && !(r.item.id in base) && !(r.item.kind === 'micro' && ancestors(d.items, r.item).some((n) => n.id in base))).map((r) => r.item.id);
  const later = new Set(all.filter((r) => deferred(r) && r.item.id in base && base[r.item.id] !== r.item.scope).map((r) => r.item.id));
  const removed = [...Object.keys(base).filter((id) => !d.items[id]), ...later];
  const changed = all.filter((r) => !deferred(r) && r.item.id in base && base[r.item.id] !== r.item.scope).map((r) => r.item.id);
  return { since: a.closedAt ?? null, approval: a.id, added: added.length, removed: removed.length, changed: changed.length, ids: { added, removed, changed } };
}

export function progress(ctx, d = ctx.state) {
  const approved = approvalCheck(ctx, d); const all = rows(d, { approved }).filter((r) => !isCapability(r.item));
  // A verified task that was deferred later is deferred too: it is outside the total and never counts as done.
  const scope = all.filter((r) => r.e.group !== 'deferred' && heldBy(d, r.item)?.kind !== 'deferred'); const in_ = (g) => scope.filter((r) => r.e.group === g);
  // A verified task the user put on hold is not done until the hold ends. It counts as blocked, like other held tasks.
  const held = [...in_('verified')].filter((r) => heldBy(d, r.item)?.kind === 'on_hold');
  const done = [...in_('completed'), ...in_('verified').filter((r) => !held.includes(r))];
  const sc = scopeChanges(d, all);
  const deliver = ctx.config.delivery.authorized && ctx.config.delivery.provider !== 'none';
  const crit = scope.flatMap((r) => r.item.acceptance ?? []);
  return {
    total: scope.length, verified: done.length, completed: in_('completed').length, percent: pct(done.length, scope.length),
    active: in_('active').length, fixing: scope.filter((r) => r.e.key === 'fixing').length, testing: scope.filter((r) => r.e.key === 'testing').length, ready: in_('ready').length, waiting: in_('waiting').length, blocked: in_('blocked').length + held.length, failed: in_('failed').length, deferred: all.length - scope.length,
    committed: scope.filter((r) => r.item.delivery !== 'none').length,
    verifiedCommits: Object.values(d.commits).filter((c) => c.status === 'verified' && !isCapability(d.items[c.item])).length,
    delivery: deliver ? { delivered: in_('completed').length, queued: scope.filter((r) => ['committed', 'queued', 'held'].includes(r.item.delivery)).length, inReview: scope.filter((r) => r.item.delivery === 'pr_open').length, percent: pct(in_('completed').length, scope.length) } : null,
    acceptance: { met: crit.filter((a) => a.result === 'MET').length, total: crit.length },
    gatedForProduction: scope.filter((r) => ['gated'].includes(r.item.activation)).map((r) => r.item.id),
    states: states(ctx, d, scope, done), ...(sc ? { scopeChanges: sc } : {}),
    // All work verified, committed and delivered as configured, nothing blocked, no new plan in the making. Gates for production are listed above.
    finished: scope.length > 0 && done.length === scope.length && scope.every((r) => r.item.delivery !== 'none' || r.item.commitAnswer?.status === 'rejected') && (!deliver || in_('completed').length === scope.length)
      && !openBlockers(d).length && Object.values(d.stages).every((s) => ['done', 'skipped'].includes(s.status)),
    rows: all,
  };
}

// A result is no longer valid when the content it was taken for changed: replaced by a newer result, or files changed while it ran.
const STALE = new Set(['INVALIDATED', 'REQUIRES_RETEST']);
const stateOf = (e) => e.state ?? (e.validity && e.validity !== 'valid' ? 'INVALIDATED' : e.status); // results saved before states existed
/** Test evidence that no longer counts, and the checks that have to run again because of a change. */
export function evidenceState(d) {
  const newest = new Map(); for (const e of Object.values(d.evidence)) if (!newest.has(e.unit) || newest.get(e.unit).n < e.n) newest.set(e.unit, e);
  const latest = [...newest.values()];
  return {
    invalidated: Object.values(d.evidence).filter((e) => STALE.has(stateOf(e))).length,
    // Tested before and waiting to be tested again: after a fix, a change after review or a conflict with newer commits.
    retest: leaves(d.items).filter((i) => i.verification === 'testing' && (i.testing || i.cycle > 0) && !heldBy(d, i) && !isCapability(i)).map((i) => i.id),
    rerun: latest.filter((e) => stateOf(e) === 'REQUIRES_RETEST').map((e) => e.unit),
    failing: latest.filter((e) => stateOf(e) === 'FAILED').map((e) => e.unit),
  };
}

/**
 * Whether the approved work could be released, as conditions that each hold or not. Kept apart from progress: a task
 * can be verified while a blocker or a failing check still stands in the way of a release.
 */
export function releaseReadiness(ctx, d = ctx.state, p = progress(ctx, d), t = evidenceState(d)) {
  const high = Object.values(d.findings).filter((f) => ['OPEN', 'REOPENED', 'FIXED', 'DISPUTED'].includes(f.status) && ['critical', 'high'].includes(f.severity) && !isCapability(d.items[f.item]));
  // Flaky on its current content: different results in separate runs. It never counts as passing.
  const flaky = flakyChecks(d).map((f) => f.unit);
  const blockers = openBlockers(d).length; const delivered = p.delivery ? p.delivery.delivered : p.committed;
  const conditions = [
    { id: 'verified', met: p.total > 0 && p.verified === p.total, text: `${p.verified} of ${p.total} approved tasks verified` },
    { id: 'blockers', met: !blockers, text: `${blockers} open blocker(s)` },
    { id: 'checks', met: !t.failing.length && !flaky.length, text: `${t.failing.length} failing check(s)${t.failing.length ? `: ${t.failing.slice(0, 5).join(', ')}` : ''}${flaky.length ? `, ${flaky.length} flaky check(s): ${flaky.slice(0, 5).join(', ')}` : ''}` },
    { id: 'findings', met: !high.length, text: `${high.length} open high or critical finding(s)` },
    { id: 'delivery', met: p.total > 0 && delivered === p.total, text: `${delivered} of ${p.total} approved tasks ${p.delivery ? 'merged' : 'committed'}` },
  ];
  return { ready: conditions.every((c) => c.met), met: conditions.filter((c) => c.met).length, of: conditions.length, conditions };
}

/** The kept wake-up records that still wait, oldest first. */
export const openWakeups = (d) => Object.values(d.wakeups ?? {}).filter((r) => r.status === 'waiting').sort((a, b) => (a.since < b.since ? -1 : 1));

export function metrics(ctx, d = ctx.state) {
  const t = d.meta.testTotals ?? { executed: 0, reused: 0, avoided: 0, ms: 0 }; const reviews = Object.values(d.reviews); const f = Object.values(d.findings); const m = d.meta.metrics ?? {};
  const by = (k) => reviews.filter((r) => r.mode === k).length;
  return {
    reviews: { total: reviews.length, full: by('full'), changeOnly: by('delta') + by('expanded'), confirmations: by('confirm'), contextBytes: reviews.reduce((s, r) => s + (r.packetBytes ?? 0), 0) },
    findings: { total: f.length, open: f.filter((x) => ['OPEN', 'REOPENED', 'FIXED', 'DISPUTED'].includes(x.status)).length, verified: f.filter((x) => x.status === 'VERIFIED').length, superseded: f.filter((x) => x.status === 'SUPERSEDED').length },
    tests: t, continuations: m.continuations ?? 0, manualContinues: m.manualContinues ?? 0, idleSeconds: Math.round((m.idleMs ?? 0) / 1000), workers: Object.values(d.workers).filter((w) => w.status === 'finished').length, interrupted: Object.values(d.workers).filter((w) => w.status === 'interrupted').length,
    tokens: 'not available: Claude Code does not report token use to plugins',
  };
}

// ---- measured performance ------------------------------------------------------------------------------------------------
// Every figure comes from times the state recorded when things happened: workers reserved, started and ended, checks run,
// commits made, pull requests opened and merged, blockers and CI failures opened and closed. A figure without records is
// null and says so; nothing is estimated. The figures are counts and durations only (no file names or content), are worked
// out on this computer when asked, and are never sent anywhere. reliability.metrics set to false turns them off.

const ms = (iso) => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? t : null; };
/** count, total, median and longest of a list of durations in milliseconds, or null without any. */
export function durationStats(list) {
  const v = list.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b); if (!v.length) return null;
  const mid = v.length >> 1; return { count: v.length, totalMs: v.reduce((a, b) => a + b, 0), medianMs: v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2), maxMs: v.at(-1) };
}
const span = (a, b) => { const x = ms(a); const y = ms(b); return x !== null && y !== null && y >= x ? y - x : null; };

/** Busy time of the workers, the time they span, how many ran at once at most, and the share of the limit they used on average. */
function utilization(spans, limit) {
  if (!spans.length) return null;
  const from = Math.min(...spans.map((s) => s[0])); const to = Math.max(...spans.map((s) => s[1])); const length = to - from; const busy = spans.reduce((n, s) => n + s[1] - s[0], 0);
  const edges = spans.flatMap(([a, b]) => [[a, 1], [b, -1]]).sort((x, y) => x[0] - y[0] || x[1] - y[1]); let now = 0; let peak = 0; for (const [, d] of edges) { now += d; peak = Math.max(peak, now); }
  return { workers: spans.length, busyMs: busy, windowMs: length, peak, limit, averageActive: length ? Math.round((busy / length) * 100) / 100 : null, percent: length && limit ? pct(busy, length * limit) : null };
}

export function performanceMetrics(ctx, d = ctx.state) {
  if (ctx.config.reliability?.metrics === false) return { enabled: false };
  const now = ctx.now(); const workers = Object.values(d.workers ?? {});
  const end = (w) => (ACTIVE.has(w.status) ? now : ms(w.endedAt) ?? ms(w.lastSeen));
  const spans = workers.filter((w) => ms(w.startedAt) !== null && end(w) !== null && end(w) >= ms(w.startedAt)).map((w) => [ms(w.startedAt), end(w), w]);
  const byRole = (role) => durationStats(spans.filter((s) => s[2].role === role && !ACTIVE.has(s[2].status)).map((s) => s[1] - s[0]));
  const ev = Object.values(d.evidence ?? {}); const prs = Object.values(d.prs ?? {}); const commits = Object.values(d.commits ?? {}).filter((c) => c.item);
  const prOf = (sha) => prs.filter((p) => (p.commits ?? []).includes(sha)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
  // A failed check counts as recovered at the next passing run of the same check.
  const recovered = []; const units = new Map(); for (const e of ev.filter((x) => ['PASSED', 'FAILED', 'FLAKY'].includes(x.status)).sort((a, b) => a.n - b.n)) { const f = units.get(e.unit); if (e.status === 'PASSED' && f) { recovered.push(span(f.endedAt, e.endedAt)); units.delete(e.unit); } else if (e.status !== 'PASSED' && !f) units.set(e.unit, e); }
  const t = d.meta.testTotals ?? { executed: 0, reused: 0, avoided: 0 }; const confirm = Object.values(d.reviews ?? {}).filter((r) => r.mode === 'confirm').length;
  const shared = Object.values(d.ciFailures ?? {}).filter((f) => f.task); const ciShared = shared.length - new Set(shared.map((f) => f.task)).size;
  const reported = workers.map((w) => w.model?.reported).filter((x) => typeof x === 'string'); const tokens = workers.map((w) => w.tokens).filter((x) => Number.isFinite(x) && x >= 0);
  return {
    enabled: true, at: nowIso(now),
    utilization: utilization(spans.map(([a, b]) => [a, b]), ctx.config.concurrency.maxWorkers),
    durations: { builders: byRole('builder'), reviews: byRole('reviewer'), fixes: byRole('fixer'), tests: durationStats(ev.map((e) => e.durationMs)) },
    queueWait: durationStats(workers.map((w) => span(w.createdAt, w.startedAt))),
    deliveryWait: { toPullRequest: durationStats(commits.map((c) => span(c.at, prOf(c.sha)?.createdAt))), toMerge: durationStats(prs.filter((p) => p.state === 'merged').map((p) => span(p.createdAt, p.mergedAt))) },
    duplicateWorkAvoided: { reusedResults: t.reused ?? 0, checksNotNeeded: t.avoided ?? 0, confirmationReviews: confirm, sharedCorrectiveTasks: ciShared },
    recovery: { blockers: durationStats(Object.values(d.blockers ?? {}).filter((b) => b.status === 'resolved').map((b) => span(b.at, b.closedAt))), ciFailures: durationStats(Object.values(d.ciFailures ?? {}).filter((f) => f.status === 'resolved').map((f) => span(f.firstSeen, f.resolvedAt))), checks: durationStats(recovered) },
    retries: { runs: ev.filter((e) => e.attempts?.length > 1).length, passedOnRetry: ev.filter((e) => e.outcome === 'passed-on-retry').length },
    models: reported.length ? Object.fromEntries([...new Set(reported)].map((m) => [m, reported.filter((x) => x === m).length])) : null,
    tokens: tokens.length ? { workers: tokens.length, total: tokens.reduce((a, b) => a + b, 0) } : null,
  };
}

const dur = (x) => { if (x === null || x === undefined) return 'n/a'; const s = Math.round(x / 1000); return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`; };
const statText = (x) => (x ? `${x.count}, median ${dur(x.medianMs)}, longest ${dur(x.maxMs)}` : 'none recorded');
/** The measured figures as lines of text. Only what was recorded; "none recorded" where nothing was. */
export function performanceText(m) {
  if (!m.enabled) return 'Performance metrics are turned off (reliability.metrics).';
  const u = m.utilization;
  return [
    `Worker utilization: ${u ? `${dur(u.busyMs)} of work by ${u.workers} worker(s) over ${dur(u.windowMs)}, ${u.averageActive ?? 'n/a'} active on average and ${u.peak} at most${u.percent !== null ? `; ${u.percent} % of the limit of ${u.limit}` : ''}` : 'no worker with a recorded start'}`,
    `Durations: builders ${statText(m.durations.builders)}; reviews ${statText(m.durations.reviews)}; fixes ${statText(m.durations.fixes)}; check runs ${statText(m.durations.tests)}`,
    `Queue wait (reserved to started): ${statText(m.queueWait)}`,
    `Delivery wait: commit to pull request ${statText(m.deliveryWait.toPullRequest)}; pull request to merge ${statText(m.deliveryWait.toMerge)}`,
    `Duplicate work avoided: ${m.duplicateWorkAvoided.reusedResults} result(s) reused, ${m.duplicateWorkAvoided.checksNotNeeded} unaffected check(s) not run, ${m.duplicateWorkAvoided.confirmationReviews} confirmation review(s), ${m.duplicateWorkAvoided.sharedCorrectiveTasks} shared CI corrective task(s)`,
    `Recovery time: blockers ${statText(m.recovery.blockers)}; CI failures ${statText(m.recovery.ciFailures)}; failed checks until they passed ${statText(m.recovery.checks)}`,
    `Retries: ${m.retries.runs} run(s) needed another attempt, ${m.retries.passedOnRetry} passed on a retry`,
    `Models reported by Claude Code: ${m.models ? Object.entries(m.models).map(([k, v]) => `${k} (${v})`).join(', ') : 'none reported'}. Tokens: ${m.tokens ? `${m.tokens.total} reported for ${m.tokens.workers} worker(s)` : 'not reported by the runtime'}`,
  ].join('\n');
}

/**
 * How a route delivers now (VF-3). A new pull request is opened by itself whenever delivery is on; the typed approval of the
 * delivery configuration (delivery-config.mjs) adds that later verified commits go into the open one without an approval each.
 * A route that passes merged work on from another route's target pushes nothing of the checked-out branch.
 */
function autoOf(ctx, d, route) {
  // What cannot be read is not guessed: the route then shows no such line.
  let branch; try { branch = ctx.git.branch() || null; } catch { return { auto: null, kind: null, how: null }; }
  let a = null; let earlier = null;
  try { a = configApproval(ctx, d, route); earlier = a ? null : configFor(ctx, d, route, branch); } catch { a = null; earlier = null; }
  const routes = ctx.config.delivery.routes; const remote = ctx.config.delivery.remote;
  const relay = !!route.source && routes.some((x) => x.id !== route.id && x.target === route.source);
  if (relay) return { auto: null, kind: 'relay', how: `passes work merged into "${route.source}" on to "${route.target}"` };
  // The same refusals as when a pull request would be opened (delivery.mjs sourceBranch): said before an attempt, not after.
  if (!branch) return { auto: null, kind: 'none', how: 'nothing is delivered: no branch is checked out' };
  if (route.source && route.source !== branch) return { auto: null, kind: 'other-branch', how: `delivers only from "${route.source}", and "${branch}" is checked out` };
  const targetOf = routes.find((x) => x.target === branch);
  if (targetOf) return { auto: null, kind: 'none', how: `nothing is delivered from "${branch}": it is the target of route ${targetOf.id}, and DevPilot never pushes a target. Check out your own branch` };
  if (a) return { auto: { source: a.items.source, target: a.items.target, remote: a.items.remote, approval: a.id }, kind: 'auto', how: `automatic: verified commits of "${a.items.source}" go to "${a.items.target}" on ${a.items.remote}, into a new pull request or the open one (approved in ${a.id})` };
  let url = null; try { url = ctx.git.try(['remote', 'get-url', remote]); } catch { url = null; }
  if (!url) return { auto: null, kind: 'none', how: `nothing is delivered: the remote "${remote}" has no address` };
  const why = earlier ? 'the approved delivery configuration no longer matches this repository\'s remote' : 'no approved delivery configuration covers the checked-out branch';
  return { auto: null, kind: 'manual', how: `to "${route.target}": a new pull request is opened by itself, but later verified commits go into an open one only with "devpilot delivery amend", because ${why}. To add them by themselves: devpilot delivery setup` };
}
/** Everything a screen shows, from one read of the state. The terminal, the dashboard and the reports all use it. */
export function overview(ctx, d = ctx.state) {
  const p = progress(ctx, d); const cap = capacity(ctx, d); const now = ctx.now(); const c = d.meta.coordinator;
  const workers = Object.values(d.workers).filter((w) => ACTIVE.has(w.status)).map((w) => {
    const quiet = (now - Date.parse(w.lastSeen)) / 60_000;
    return { id: w.id, agent: w.agent, role: w.role, item: w.item ?? w.stage, title: d.items[w.item]?.title ?? d.stages[w.stage]?.title ?? '', model: requestedModel(w.model), modelTier: w.model?.tier ?? null, modelReason: w.model?.reason ?? null, modelReported: w.model?.reported ?? null, cycle: w.cycle, status: w.status === 'reserved' ? 'starting' : quiet > ctx.config.concurrency.staleMinutes ? 'no recent activity' : 'running', elapsed: ago(ctx, w.startedAt ?? w.createdAt), lastSeen: w.lastSeen };
  });
  const tasks = p.rows.map(({ item, e }) => {
    const f = findingsOf(d, item);
    return { id: item.id, title: item.title, status: e.label, key: e.key, group: e.group, detail: e.detail ?? '', workstream: item.workstream, cycle: item.cycle, cycles: reviewsNeeded(ctx, d, item), rounds: ctx.config.review.maxRounds, worker: workers.find((w) => w.item === item.id)?.id ?? null, commit: item.commit?.slice(0, 10) ?? null, updated: item.history.at(-1)?.at ?? item.createdAt,
      findings: { open: f.filter((x) => ['OPEN', 'REOPENED'].includes(x.status) && isBlocking(ctx, x)).length, fixed: f.filter((x) => UNCHECKED.has(x.status)).length, verified: f.filter((x) => x.status === 'VERIFIED').length }, testing: item.testing ? { run: item.testing.executed, reused: item.testing.reused, avoided: item.testing.avoided } : null, gates: (item.gates ?? []).map((g) => gateView(d, g)) };
  });
  const prs = Object.values(d.prs).map((x) => ({ key: x.key, route: x.route, id: x.id, url: x.url, title: x.title, source: x.branch, target: x.target, state: x.state, review: x.review, checks: x.checks, items: x.items, at: x.createdAt }));
  // A design request names the versions it asks about, so a view offers its answer only next to exactly those versions.
  const pending = Object.values(d.approvals).filter((a) => a.status === 'pending').map(({ id, title, details, kind, items, replaces, contradicts, subject }) => ({ id, title, details, kind, ...(replaces ? { replaces } : {}), ...(contradicts ? { contradicts } : {}), ...(subject ? { subject } : {}), ...(kind === 'design' ? { items: { gate: items?.gate ?? null, artifacts: { ...(items?.artifacts ?? {}) } } } : {}) }));
  const caps = Object.values(d.capabilities ?? {}); const tests = evidenceState(d); const cp = d.meta.checkpoint;
  return {
    project: ctx.config.project.name, objective: d.meta.objective || clip(String(d.meta.idea ?? '').split('\n')[0], 300) || null,
    checkpoint: cp ? { at: cp.at, what: cp.what ?? 'saved', head: cp.head ?? null } : null, waits: openWakeups(d).map(({ id, what, since, endsWhen }) => ({ id, what, since, endsWhen })),
    tests, release: releaseReadiness(ctx, d, p, tests), mode: ctx.config.mode, workflow: ctx.config.workflow, modelPolicy: ctx.config.models.policy, run: d.meta.run?.state ?? 'running', reason: d.meta.run?.reason ?? '', team: d.meta.team?.notShared ? { notShared: d.meta.team.notShared } : null, activation: d.meta.activation ? { status: d.meta.activation.status, phase: d.meta.activation.phase ?? null, mode: d.meta.activation.mode, notes: d.meta.activation.notes ?? [], restrictions: d.meta.activation.restrictions ?? [] } : { status: 'INACTIVE', mode: null, notes: [], restrictions: [] },
    coordinator: !c ? 'none' : c.released ? 'ended' : Date.parse(c.expires) > now ? 'active' : 'expired', coordinatorSeen: c?.renewedAt ?? null, runner: runnerAlive(ctx, d),
    progress: { ...p, rows: undefined }, capacity: cap, workers, tasks,
    stages: Object.values(d.stages).sort((a, b) => a.order - b.order).map((s) => ({ id: s.id, title: s.title, status: s.status, attempts: s.attempts, ...(s.reviews ? { review: reviewStatus(ctx, d, s) } : {}) })),
    stageFindings: stageFindingsView(ctx, d),
    branch: branchView(ctx, d), // the checked-out branch and the pull request targets, shown apart (BR-1)
    blockers: openBlockers(d).map((b) => blockerView(ctx, b, d)).map(({ id, item, title, kind, options, recommended, affects, at, risks, owner, stale, touchedAt, class: cls, rootCause, evidence, choices, affected, alternatives, risk }) => ({ id, item, title, kind, options, recommended, affects, at, risks, owner, stale, touchedAt, class: cls, rootCause, evidence: clip(evidence ?? '', 500), choices, affected, alternatives, risk })),
    approvals: pending, decisions: decisionViews(d).map(({ id, alias, aliases, state, question, status, recommended, answer, approval, risks, consequences, authority, approvalEvidence, affected, supersedes, supersededBy, provenance }) => ({ id, alias, aliases, state, question, status, recommended, answer, approval, risks, consequences, authority, approvalEvidence, affected, supersedes, supersededBy, provenance })),
    delivery: { enabled: !!p.delivery, routes: ctx.config.delivery.routes.map((r) => ({ id: r.id, target: r.target, hold: d.routes[r.id]?.hold?.reason ?? null, error: d.routes[r.id]?.error ?? null, waiting: d.routes[r.id]?.waiting ?? null, active: d.routes[r.id]?.active ?? null, ...(p.delivery ? autoOf(ctx, d, r) : { auto: null, kind: null, how: null }) })), prs, queued: tasks.filter((t) => ['committed', 'queued'].includes(t.key)).map((t) => t.id) },
    capabilities: { enabled: ctx.config.capabilities.enabled, list: caps.map(({ id, name, type, version, status, uses, worked, failed, reason, at, versions, saved }) => ({ id, name, type, version, status, uses, worked, failed, reason, at, versions: (versions ?? []).map((v) => ({ version: v.version, status: v.status, hash: v.hash?.slice(0, 10) })), saved: saved ?? null })), patterns: Object.values(d.patterns ?? {}).map(({ id, name, count, capability, status }) => ({ id, name, count, capability, status })) },
    design: designOverview(ctx, d),
    readiness: readinessRecord(ctx, d, { release: releaseReadiness(ctx, d, p, tests), rows: p.rows }), phases: phaseProgress(ctx, d, { rows: p.rows }), ci: ciView(d),
    metrics: metrics(ctx, d), performance: performanceMetrics(ctx, d), recent: ctx.store.recent(25).map(({ seq, ts, type, item, summary }) => ({ seq, ts, type, item, summary: summary ?? type })).reverse(), lastProgress: d.meta.lastProgress ?? null, at: new Date(now).toISOString(),
  };
}

/** Which criteria and findings a result was evidence for. */
const linksText = (e) => { if (e.linkedFrom) return e.linkedFrom.map(linksText).join(''); const l = evidenceLinks(e); return `${l.acceptance.length ? `, for ${e.item ? `${e.item} ` : ''}${l.acceptance.join(', ')}` : ''}${l.findings.length ? `, findings ${l.findings.join(', ')}` : ''}`; };
/**
 * A run for the whole branch or a delivery belongs to no task, so it names no criteria. When a task ran the same check on
 * the same content (the same fingerprint), the newest such run of each task says what the result is evidence for.
 */
const withTaskLinks = (d, e) => {
  const l = evidenceLinks(e); if (e.item || l.acceptance.length || l.findings.length || !e.fingerprint) return e;
  const byTask = new Map(); for (const x of Object.values(d.evidence).sort((a, b) => (a.n ?? 0) - (b.n ?? 0))) if (x.item && x.unit === e.unit && x.fingerprint === e.fingerprint && (x.acceptance?.length || x.findings?.length)) byTask.set(x.item, x);
  return byTask.size ? { ...e, linkedFrom: [...byTask.values()] } : e;
};
const bar = (p) => { const n = Math.floor(p / 5); return `${'█'.repeat(n)}${'░'.repeat(20 - n)}`; };
export function statusText(ctx, { p = null, plain = false } = {}) {
  const o = overview(ctx); p ??= o.progress; const out = [];
  // The saved status document shows clock times, which stay true; the terminal shows how long ago.
  const when = (iso) => (plain ? `${String(iso).slice(0, 16).replace('T', ' ')} UTC` : ago(ctx, iso) === 'now' ? 'just now' : `${ago(ctx, iso)} ago`);
  out.push(`${o.project}: ${o.run}${o.reason ? ` (${o.reason})` : ''}`);
  if (o.workflow && o.workflow !== 'auto') out.push(`Workflow: ${o.workflow}${o.workflow === 'recovery' ? '. Nothing new starts until you resume' : ''}`);
  if (o.objective) out.push(`Objective: ${clip(o.objective, 200)}`);
  out.push(...branchText(o.branch));
  if (p.total) out.push(`${bar(p.percent)} ${p.percent} %  ${p.verified} of ${p.total} tasks verified`);
  else { const s = o.stages.find((x) => !['done', 'skipped'].includes(x.status)); out.push(s ? `Preparing: ${s.title}${s.status === 'running' ? ' (running)' : s.status === 'blocked' ? ' (blocked)' : ''}` : 'There is no plan yet'); }
  if (p.total) out.push(['active', 'ready', 'waiting', 'blocked', 'failed', 'deferred'].filter((k) => p[k]).map((k) => `${p[k]} ${k}`).join(', ') || 'Nothing open');
  if (p.total) out.push(`Being fixed ${p.fixing}, being tested ${p.testing}, verified commits ${p.verifiedCommits}`);
  if (p.delivery) out.push(`Delivered ${p.delivery.delivered}, in an open pull request ${p.delivery.inReview}, queued ${p.delivery.queued}`);
  if (o.delivery.enabled) for (const r of o.delivery.routes.filter((x) => x.how)) out.push(`Route ${r.id}: ${r.how}`);
  for (const r of o.delivery.routes.filter((x) => x.waiting && !x.active && !x.hold && !x.error)) out.push(`Route ${r.id} is ${r.waiting}`);
  if (p.total) { const r = o.release; out.push(`Release readiness: ${r.met} of ${r.of} conditions met${r.ready ? ', ready' : `. Not yet: ${r.conditions.filter((c) => !c.met).map((c) => c.text).join('; ')}`}`); }
  const t = o.tests; const regression = t.retest.length + t.rerun.length;
  if (o.metrics.tests.executed || t.invalidated || regression) out.push(`Checks: ${o.metrics.tests.executed} run, ${o.metrics.tests.reused} reused, ${t.invalidated} result(s) invalidated by changes, ${regression} regression check(s) pending${regression ? ` (${[...t.retest.map((x) => `re-test of ${x}`), ...t.rerun.map((x) => `${x} again`)].slice(0, 6).join(', ')})` : ''}`);
  out.push(`Workers: ${o.capacity.active} of ${o.capacity.limit}${o.workers.length ? `\n${o.workers.map((w) => `  ${w.id} ${w.agent}: ${w.item ?? 'other work'}${w.cycle ? `, review ${w.cycle}` : ''} (${w.status}, ${w.elapsed})${w.model ? `, model requested: ${w.model}${w.modelTier ? ` (${w.modelTier})` : ''}${w.modelReported ? `, reported: ${w.modelReported}` : ''}` : ''}`).join('\n')}` : ''}`);
  const open = o.delivery.prs.filter((x) => x.state === 'open'); if (open.length) out.push(`Pull requests${ctx.config.delivery.provider === 'simulated' ? ' (simulated on this computer, not a real service)' : ''}:\n${open.map((x) => `  ${x.url || x.id}: ${x.source} → ${x.target}, review ${x.review}, checks ${x.checks}`).join('\n')}`);
  if (o.blockers.length) out.push(`Blockers:\n${o.blockers.map((b) => `  ${b.id}${b.item ? ` (${b.item})` : ''}${b.stale ? ' STALE' : ''}: ${b.title}${b.recommended ? `\n     Recommended: ${b.recommended}` : ''}\n     Who has to act: ${b.owner}${b.risks.length ? `. Risks: ${b.risks.join('; ')}` : ''}`).join('\n')}`);
  out.push(stageFindingsText(o.stageFindings));
  if (o.approvals.length) out.push(`Waiting for you:\n${o.approvals.map((a) => `  ${a.title}. Answer: approve ${a.id}${a.replaces ? ` (replaces ${a.replaces})` : ''}${a.contradicts ? `\n     Note: it names "${a.contradicts.option}", but ${a.contradicts.decision} was answered: ${a.contradicts.answer}` : ''}`).join('\n')}`);
  if (o.waits.length) out.push(`Waiting for:\n${o.waits.map((w) => `  ${w.what}, since ${when(w.since)}. Ends when ${w.endsWhen}`).join('\n')}`);
  out.push(`Last checkpoint: ${o.checkpoint ? `${when(o.checkpoint.at)}, ${o.checkpoint.what}` : 'none yet'}`);
  const PHASES = { RELOADING_RUNTIME: 'Activation: a plugin was turned off and stops after /reload-plugins or a new session', DISABLE_FAILED: 'Activation: a plugin could not be turned off, see the note', ADMINISTRATIVE_BLOCKER: 'Activation: a plugin is kept on by your organization. Ask your administrator if it should be off here' };
  if (!plain && o.activation?.phase && PHASES[o.activation.phase]) out.push(PHASES[o.activation.phase]);
  // A restriction the user set is shown with its reason, also while DevPilot is off (it still holds then).
  const limits = o.activation.restrictions.map((r) => `Not available: ${r.operation} (${r.id ? `${r.id}, ` : ''}${r.owner === 'user' ? `set by the user: ${r.reason}` : r.evidence})`);
  if (!plain && ((o.activation.mode && !['STANDALONE', 'EXCLUSIVE'].includes(o.activation.mode)) || limits.length)) out.push([...limits, ...o.activation.notes.map((n) => n.text)].join('\n'));
  if (!plain && o.team?.notShared) out.push(o.team.notShared);
  return out.filter(Boolean).join('\n');
}

/** Phases after the commit that a task still waits for: quality assurance, a live test, acceptance by people, release readiness, production. */
const laterPhases = (d) => leaves(d.items).flatMap((i) => { const w = phases(i).filter((p) => p.status === 'waiting').map((p) => p.phase); return w.length ? [`${i.id} waits for ${w.join(', ')}`] : []; });

/** One row per level: local, integration, remote delivery, human acceptance, production. Each keeps its own state. */
export function verificationLevels(rec) {
  return READINESS_LEVELS.map(([id, title, ids]) => {
    const list = id === 'acceptance' ? [rec.acceptance] : rec.states.filter((s) => ids.includes(s.id));
    const status = list.every((s) => s.status === 'not-required') ? 'not required' : list.every((s) => ['reached', 'not-required'].includes(s.status)) ? 'reached' : list.some((s) => s.status === 'not-reached') ? 'not reached' : 'unknown';
    const open = list.find((s) => !['reached', 'not-required'].includes(s.status));
    return { id, title, status, states: list.map((s) => `${s.title}: ${s.status}`), why: open ? `${open.title}: ${open.reason || open.status}` : '' };
  });
}
const cell = (x) => String(x ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
/** A check's latest result with its command, exit code, failure class and attempts: the evidence a reader can repeat. */
const resultLine = (e) => `${e.unit}: ${String(e.state === 'FLAKY' ? 'flaky' : e.status).toLowerCase()}${e.outcome === 'passed-on-retry' ? ' on a retry' : ''}${e.counts ? ` (${e.counts.passed} passed, ${e.counts.failed} failed)` : ''}, ${e.id}${linksText(e)}. Command \`${clip(e.command ?? '', 200)}\`, exit code ${e.exitCode ?? 'none'}${Number.isFinite(e.durationMs) ? `, ${Math.round(e.durationMs / 100) / 10} s` : ''}${e.attempts?.length > 1 ? `, ${e.attempts.length} attempts` : ''}${e.failure ? `. Failure class: ${classText(e.failure)}` : ''}`;

export function finalReport(ctx, d = ctx.state) {
  const p = progress(ctx, d); const m = metrics(ctx, d); const r = releaseReadiness(ctx, d, p); const rec = readinessRecord(ctx, d, { release: r, rows: p.rows }); const flaky = flakyChecks(d); const perf = performanceMetrics(ctx, d); const cov = coverage(d); const work = projectWork(leaves(d.items)); const ev = Object.values(d.evidence); const last = new Map(); for (const e of ev) last.set(e.unit, e);
  const L = (a) => (a.length ? a.map((x) => `- ${x}`).join('\n') : '- None');
  return `# ${ctx.config.project.name}: implementation report

${p.finished ? 'All approved work is verified.' : `${p.verified} of ${p.total} approved tasks are verified (${p.percent} %).`}${p.deferred ? ` ${p.deferred} deferred task(s) are not included.` : ''}

## Scope

| | Tasks |
|---|---|
| Approved | ${p.total} |
| Verified | ${p.verified} |
| In progress | ${p.active} |
| Ready or waiting | ${p.ready + p.waiting} |
| Blocked or failed | ${p.blocked + p.failed} |
| Deferred | ${p.deferred} |
${p.delivery ? `| Delivered (merged) | ${p.delivery.delivered} |\n| In an open pull request | ${p.delivery.inReview} |\n| Queued for delivery | ${p.delivery.queued} |\n` : ''}
Acceptance criteria met: ${p.acceptance.met} of ${p.acceptance.total}. Requirements verified: ${cov.rows.filter((x) => x.state === 'verified').length} of ${cov.rows.length}.

Release readiness: ${r.met} of ${r.of} conditions met${r.ready ? '' : ` (not yet: ${r.conditions.filter((c) => !c.met).map((c) => c.text).join('; ')})`}.

## Verification levels

Each level is reached only on its own evidence. Local results say nothing about the remote service, people or production.

| Level | State | Steps | Not yet |
|---|---|---|---|
${verificationLevels(rec).map((l) => `| ${l.title} | ${l.status} | ${cell(l.states.join('; '))} | ${cell(clip(l.why, 300))} |`).join('\n')}

## Tasks

| Task | State | Reviews | Findings | Commit |
|---|---|---|---|---|
${work.map((i) => `| ${i.id}: ${i.title.replace(/\|/g, '\\|')} | ${p.rows.find((r) => r.item.id === i.id)?.e.label} | ${i.cycle} | ${findingsOf(d, i).length} | ${i.commit?.slice(0, 10) ?? ''} |`).join('\n')}

## Reviews

${m.reviews.total} reviews: ${m.reviews.full} complete, ${m.reviews.changeOnly} limited to changes, ${m.reviews.confirmations} confirmations without changes. ${m.findings.total} findings, ${m.findings.verified} fixed and checked, ${m.findings.open} open${m.findings.superseded ? `, ${m.findings.superseded} replaced by later findings` : ''}.

## Tests

${m.tests.executed} checks were run, ${m.tests.reused} results were reused and ${m.tests.avoided} unaffected checks were not needed. Latest result for each check:

${L([...last.values()].map((e) => resultLine(withTaskLinks(d, e))))}
${flaky.length ? `\nFlaky checks (different results on the same content; they do not count as passing):\n\n${L(flaky.map((f) => `${f.unit}: ${f.passed ?? '?'} run(s) passed, ${f.failed ?? '?'} failed, ${f.evidence}${f.runs?.length ? ` (${f.runs.slice(-6).map((x) => `${x.id} ${String(x.result).toLowerCase()}`).join(', ')})` : ''}`))}\n` : ''}
## Still open

${L([...laterPhases(d), ...openBlockers(d).map((b) => blockerView(ctx, b)).map((b) => `${b.id}${b.stale ? ' (stale)' : ''}: ${b.title}. Who has to act: ${b.owner}${b.risks.length ? `. Risks: ${b.risks.join('; ')}` : ''}`), ...Object.values(d.findings).filter((f) => f.status === 'ACCEPTED_RISK').map((f) => `${f.id} (${f.item}) left open as accepted risk, approved in ${f.acceptedIn}: ${f.title}`), ...stageFindings(d).filter((f) => isUnresolved(f) || f.status === 'accepted').map((f) => (f.status === 'accepted' ? `${f.id} (${f.stageTitle || f.stage}) left open as accepted risk, approved in ${f.acceptedIn}: ${f.title}` : `Stage finding ${lineOf(f)}`)), ...cov.rows.filter((r) => r.state === 'uncovered').map((r) => `${r.id} has no task: ${d.meta.notPlanned?.[r.id] ?? r.text.slice(0, 160)}`), ...p.gatedForProduction.map((x) => `${x} needs approval before it is used in production`), ...work.flatMap((i) => (i.gates ?? []).filter((g) => g.status !== 'cleared' && ['qa'].includes(g.kind)).map((g) => `${i.id}: ${g.title}`))])}

## Deployment readiness

${readinessText(rec)}

${phaseText(phaseProgress(ctx, d, { rows: p.rows }))}

CI failures of pull requests:
${ciText(ciView(d))}

## How it ran

Automatic continuations: ${m.continuations}. Times you had to ask it to continue: ${m.manualContinues}. Workers finished: ${m.workers}, interrupted: ${m.interrupted}. Token use: ${m.tokens}.

${performanceText(perf)}

## Limitations

${L(['The VS Code extension installation is not recorded in the project state, so this report cannot confirm it', 'Visual checks and checks marked non-deterministic are left out of flaky detection', ...(perf.enabled ? [] : ['Performance metrics are turned off'])])}
`;
}
