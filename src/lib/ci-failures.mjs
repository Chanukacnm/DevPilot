// CI failure recovery, inside the delivery engine. While a pull request is open, delivery reads the provider's check
// results for its head commit. Each failed, cancelled or timed-out job becomes one failure record, kept in the state, so
// a failure that comes back in another run or on another commit of the same pull request is the same record and
// survives a restart.
//
//   code defect      a corrective task is added to the plan. It needs the user's scope approval like any new task, then
//                    goes through the same reviews and tests. The same failure on a later commit escalates at once.
//                    Under the user's typed approval of the delivery configuration, a corrective task that changes only
//                    files of the pull request's tasks is covered by it; a change to any other file asks for the scope.
//   infrastructure   (a runner that was never acquired or was cancelled, a network or service error) is checked again a
//                    bounded number of times, then escalated as a blocker. A permanent one, or one that comes back on a
//                    later commit, escalates at once.
//
// A failing required check holds the changes it affects, and only those: delivery leaves them in the queue and their
// "CI verified" state does not advance. A record is resolved only when a run of the same job passes for the same pull
// request, on the failing commit or one first seen after it. When the pull request is merged or closed first, the record
// is closed with that reason and is never counted as fixed. DevPilot never merges, approves, re-runs a job with checks
// skipped or changes a workflow to hide a failure: it only reads.
//
// The records are a collection of their own, `ciFailures`, so that a change to one record writes only that record to the
// journal. meta.ci keeps the small rest: the numbering, the required checks of each target and the order of the commits.
import { applyPlan } from './plan.mjs';
import { fixCovered, requestScopeApproval, scopeApproval } from './approvals.mjs';
import { addBlocker, openBlockers, resolveBlocker } from './blockers.mjs';
import { isVerified } from './lifecycle.mjs';
import { clip, hashOf, nowIso, uniq } from './util.mjs';
import { CLASS_TITLES, classifyFailure } from './test-reliability.mjs';

/** Conclusions that are a failure. GitHub check runs, plus "error" and "failure" of commit statuses. */
export const FAILED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required', 'stale', 'error']);
const PASSED = new Set(['success', 'neutral', 'skipped']);
const INFRA = [
  /not acquired by runner/i, /runner\b.{0,80}\b(?:lost communication|shutdown signal|was (?:cancell?ed|terminated|deprovisioned)|has stopped|went offline)/i, /lost communication with the server/i,
  /hosted runner encountered an error/i, /the operation was cancell?ed/i, /no space left on device/i, /\b(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|ECONNREFUSED)\b/, /could not resolve host/i,
  /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)\b/i, /rate limit (?:exceeded|reached)|toomanyrequests|429 Too Many Requests/i, /exit code 143\b/i, /\bagent\b.{0,40}\b(?:lost|went offline|did not respond)/i,
];
const PERMANENT = [/workflow is not valid|invalid workflow file/i, /resource not accessible by integration/i, /spending limit|billing|payment (?:is )?required/i, /account is (?:locked|suspended)/i, /no hosted parallelism has been purchased/i];
const KEPT = 200; const OCCURRENCES = 20; const HEADS = 50; const HOUR = 3_600_000;
/** Statuses of a record that is no longer open: resolved by a passing run, or closed with its pull request. */
const DONE = new Set(['resolved', 'closed']);
const FINAL_PR = new Set(['closed', 'merged']);

/**
 * Code defect or infrastructure, with the reason. The text is what the provider showed for the job: its title, summary
 * and annotations. Cancelled and timed-out jobs are told apart by that text: a cancelled job without a code failure
 * is infrastructure; a job that ran past its time limit without a runner problem is treated as code (a hang or a slow test).
 */
export function classifyCiFailure({ conclusion = 'failure', text = '' } = {}) {
  const c = ciClass({ conclusion, text }); return { ...c, failure: failureOf(conclusion, text, c) };
}
/**
 * The failure class of the job in the taxonomy that test runs use too: application or test defect, configuration, environment,
 * dependency, resource, concurrency, external service, authentication, runtime limit, or unknown when its text names no cause.
 */
function failureOf(conclusion, text, c) {
  const f = classifyFailure({ output: text, timedOut: conclusion === 'timed_out' && c.class === 'code' });
  if (f.class !== 'unknown') return f.class;
  return c.class === 'infrastructure' ? (conclusion === 'action_required' || conclusion === 'startup_failure' ? 'configuration' : 'environment') : 'unknown';
}
function ciClass({ conclusion, text }) {
  const t = String(text ?? '');
  if (conclusion === 'action_required') return { class: 'infrastructure', permanent: true, reason: 'the run waits for someone on the host to allow it' };
  if (conclusion === 'startup_failure' || PERMANENT.some((re) => re.test(t))) return { class: 'infrastructure', permanent: true, reason: conclusion === 'startup_failure' ? 'the job could not start' : `the job cannot run as configured: ${clip(PERMANENT.find((re) => re.test(t)).exec(t)[0], 80)}` };
  // Access that was refused is not fixed by a change to the code: somebody with access has to act.
  const access = classifyFailure({ output: t }); if (access.class === 'authentication') return { class: 'infrastructure', permanent: true, reason: access.reason };
  const infra = INFRA.find((re) => re.test(t));
  if (infra) return { class: 'infrastructure', permanent: false, reason: `the log names a runner or service problem: ${clip(infra.exec(t)[0], 80)}` };
  if (['cancelled', 'stale', 'error'].includes(conclusion)) return { class: 'infrastructure', permanent: false, reason: `the job was ${conclusion === 'error' ? 'stopped by an error of the service' : conclusion} without a code failure in its log` };
  if (conclusion === 'timed_out') return { class: 'code', permanent: false, reason: 'the job ran past its time limit without a runner problem in its log, which points to a hang or a slow test' };
  return { class: 'code', permanent: false, reason: 'the job failed while running the project\'s commands' };
}

/** The failing test a job names, if its text shows one in a usual form. */
export function failingTest(text) {
  const t = String(text ?? '');
  for (const re of [/^not ok \d+ - (.+)$/m, /^\s*(?:✖|×|✕)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?$/m, /^FAILED ([^\s]+::[^\s]+)/m, /^\s*●\s+(.+?)\s*$/m, /^--- FAIL: (\S+)/m, /^FAIL:? (\S+\.(?:test|spec)\.\w+)/m]) { const m = re.exec(t); if (m) return clip(m[1].trim(), 200); }
  return null;
}

/**
 * The CI bookkeeping of a draft, inside a transaction. Records that an earlier version kept in meta.ci.failures move to
 * the ciFailures collection here, once: the objects themselves move, so a change made afterwards lands in the collection.
 */
export function ciState(d) {
  const box = (d.meta.ci ??= { seq: 0, policy: {} }); box.policy ??= {}; box.heads ??= {}; d.ciFailures ??= {};
  if (box.failures) { for (const [id, f] of Object.entries(box.failures)) d.ciFailures[id] ??= f; delete box.failures; }
  return box;
}
/** Every record, also from a state that was not migrated yet (read only). */
const failures = (d) => { const own = d.ciFailures ?? {}; return [...Object.values(d.meta?.ci?.failures ?? {}).filter((f) => !own[f.id]), ...Object.values(own)]; };
const isOpen = (f) => !DONE.has(f.status);
export const openCiFailures = (d) => failures(d).filter(isOpen);
/** Tasks that a failing required check holds back: delivery leaves them in the queue, readiness does not advance them. */
export function ciHeld(d) { return new Set(openCiFailures(d).filter((f) => f.required).flatMap((f) => f.items ?? [])); }

const signature = (job, test) => hashOf({ job: String(job).trim().toLowerCase(), test: String(test ?? '').trim().toLowerCase() }).slice(0, 16);

function escalate(ctx, d, emit, f, why) {
  if (f.blocker && openBlockers(d).some((b) => b.id === f.blocker)) return;
  const last = f.occurrences.at(-1);
  const b = addBlocker(ctx, d, emit, {
    item: f.items?.[0] ?? null,
    kind: f.class === 'code' ? 'technical' : 'external', source: 'ci', title: clip(`CI job "${f.job}"${f.test ? ` (${f.test})` : ''} ${why}`, 400),
    evidence: clip(`${f.id}: ${f.conclusion} on ${String(last?.sha ?? '').slice(0, 12)}${last?.url ? ` (${last.url})` : ''}. ${f.reason}. ${f.text ?? ''}`, 1500),
    recommended: f.class === 'code' ? `Look at the job log and the corrective task${f.task ? ` ${f.task}` : ''}. DevPilot does not re-run or skip the check` : 'Check the runners or the service, then re-run the job on the host. DevPilot does not re-run or skip the check',
  });
  Object.assign(b, { route: f.route, pr: f.pr, ci: f.id }); Object.assign(f, { status: 'escalated', blocker: b.id, escalatedAt: nowIso(ctx.now()), escalation: why });
}

/**
 * A corrective task for a code defect. It is new scope, so the user's scope approval is asked for again. When another
 * pull request fails the same job and test and its corrective task is not verified yet, that task is shared instead.
 */
function correctiveTask(ctx, d, emit, f) {
  const shared = failures(d).find((x) => x !== f && x.signature === f.signature && x.task && d.items[x.task] && !isVerified(d.items[x.task]) && d.items[x.task].cancelled !== true)?.task;
  if (shared) { f.task = shared; f.status = 'task'; emit('ci.task', { item: shared, summary: `${f.id}: the CI job "${f.job}" fails the same way as on another pull request; ${shared} corrects both` }); return; }
  const items = (f.items ?? []).map((id) => d.items[id]).filter(Boolean); const box = ciState(d);
  let n = (box.tasks ?? 0) + 1; while (d.items[`CI-${n}`]) n += 1; box.tasks = n; const id = `CI-${n}`; const last = f.occurrences.at(-1);
  applyPlan(d, { items: [{
    // The record's ID keeps the title apart from a corrective task of an earlier failure of the same job.
    id, kind: 'task', title: clip(`Make the CI job "${f.job}" pass${f.test ? `: ${clip(f.test, 150)}` : ''} (${f.id})`, 200), role: 'builder', risk: 'normal', priority: 'high', workstream: items[0]?.workstream ?? 'default',
    objective: clip(`The CI job "${f.job}" fails for ${items.map((i) => i.id).join(', ') || 'the open pull request'} on ${String(last.sha).slice(0, 12)}.`, 2000),
    description: clip(`Failure ${f.id}, ${f.conclusion}${last.url ? `, ${last.url}` : ''}. Why it looks like a code defect: ${f.reason}.\n\nWhat the provider showed:\n${f.text || '(no text)'}\n\nCorrect the code or the test. Do not skip, disable or loosen the check and do not change the workflow to hide the failure.`, 8000),
    files: (uniq(items.flatMap((i) => i.files ?? [])).slice(0, 50).length ? uniq(items.flatMap((i) => i.files ?? [])).slice(0, 50) : ['**/*']), tests: uniq(items.flatMap((i) => i.tests ?? [])).slice(0, 50),
    acceptance: [`The CI job "${f.job}" passes${f.test ? `, including ${f.test}` : ''}`, 'The cause is corrected in the code or the test; no check is skipped or loosened'],
  }] }, { now: ctx.now(), source: `ci ${f.id}` });
  // The scope as DevPilot made it: only that is covered by the delivery configuration (approvals.mjs fixCovered).
  f.task = id; f.status = 'task'; d.items[id].ciFix = { failure: f.id, pr: f.pr, route: f.route, scope: d.items[id].scope };
  if (fixCovered(ctx, d, d.items[id])) { emit('ci.task', { item: id, summary: `${id} added to correct the failing CI job "${f.job}" (${f.id}). It changes only files of the pull request's tasks, so the approved delivery configuration covers it` }); return; }
  emit('ci.task', { item: id, summary: `${id} added to correct the failing CI job "${f.job}" (${f.id}). It waits for your approval of the changed scope` });
  if (ctx.config.mode !== 'advisory') requestScopeApproval(ctx, d, emit);
}

/**
 * A corrective task the delivery configuration covered, which now changes a file outside its pull request's tasks (or whose
 * pull request ended), needs the scope approval like any new task. It is asked once, inside a store transaction.
 */
export function askForFixes(ctx, d, emit) {
  if (ctx.config.mode === 'advisory') return;
  const fixes = Object.values(d.items).filter((i) => i.ciFix && !isVerified(i) && i.cancelled !== true && i.hold?.kind !== 'deferred'); if (!fixes.length) return;
  const { current } = scopeApproval(ctx, d); const routes = new Map();
  const open = fixes.filter((i) => !current.some((a) => a.items.scope[i.id] === i.scope) && !fixCovered(ctx, d, i, routes)); if (!open.length) return;
  if (Object.values(d.approvals).some((a) => a.kind === 'scope' && ['pending', 'rejected'].includes(a.status) && open.every((i) => a.items?.scope?.[i.id] === i.scope))) return;
  requestScopeApproval(ctx, d, emit);
}

/**
 * Close the open records of a pull request that was merged or closed, inside a store transaction. They are not fixed:
 * no run passed. The record keeps why it closed, and its hold and its blocker end with it. Returns how many closed.
 */
export function closeCiFailures(ctx, d, emit, key, why) {
  ciState(d); const at = nowIso(ctx.now()); const closed = [];
  for (const f of openCiFailures(d)) {
    if (f.pr !== key) continue;
    Object.assign(f, { status: 'closed', closedAt: at, closedReason: clip(why, 300) }); closed.push(f.id);
    if (f.blocker && openBlockers(d).some((b) => b.id === f.blocker)) resolveBlocker(ctx, d, emit, f.blocker, { resolution: `${f.id} closed without a passing run: ${why}`, by: 'ci' });
  }
  if (closed.length) emit('ci.closed', { summary: `${closed.length} CI failure record(s) of ${key} closed without a passing run: ${why}${closed.length <= 5 ? ` (${closed.join(', ')})` : ''}` });
  return closed.length;
}

/** The commits of a pull request in the order they were first read. A commit read again keeps its first place. */
function headsOf(box, key, sha) {
  const h = (box.heads[key] ??= []);
  if (!h.includes(sha)) { h.push(sha); if (h.length > HEADS) h.splice(0, h.length - HEADS); }
  return h;
}

/**
 * Record the check runs of one commit of an open pull request, inside a store transaction. `runs` are what the provider
 * reported: { id, name, status, conclusion, text, url }. `required` names the required checks, or is null when they are
 * not known: then every check counts as required. Returns the IDs of the failures seen in this read.
 * Nothing is changed when nothing new was reported, so a poll without a new run writes nothing to the journal.
 */
export function recordCheckRuns(ctx, d, emit, { route, key, sha, runs, required = null }) {
  const box = ciState(d); const now = ctx.now(); const pr = d.prs[key]; const items = uniq(pr?.items ?? []); const limits = ctx.config.ci ?? {};
  const maxRechecks = limits.infraRechecks ?? 3; const gap = (limits.recheckMinutes ?? 10) * 60_000; const seen = [];
  const heads = headsOf(box, key, sha); const place = heads.indexOf(sha);
  const mine = (f) => f.pr === key && (!f.route || !route || f.route === route);
  for (const run of runs ?? []) {
    if (!run?.name || run.status !== 'completed') continue;
    const conclusion = String(run.conclusion ?? '').toLowerCase(); const runId = String(run.id ?? `${run.name}@${sha}`);
    // A run of the job that passes closes the failures of this pull request that it follows: on the failing commit, or
    // on a commit first read after it. A pass on another pull request, or on an older commit, closes nothing.
    if (PASSED.has(conclusion)) {
      for (const f of openCiFailures(d)) {
        if (!mine(f) || f.job !== run.name || f.occurrences.some((o) => o.run === runId)) continue;
        if (place < Math.max(-1, ...f.occurrences.map((o) => heads.indexOf(o.sha)))) continue;
        Object.assign(f, { status: 'resolved', resolvedAt: nowIso(now), resolvedBy: { sha, run: runId } });
        if (f.blocker && openBlockers(d).some((b) => b.id === f.blocker)) resolveBlocker(ctx, d, emit, f.blocker, { resolution: `The CI job "${f.job}" passed on ${sha.slice(0, 12)}`, evidence: run.url ?? '', by: 'ci' });
        emit('ci.resolved', { summary: `${f.id}: the CI job "${f.job}" passes on ${sha.slice(0, 12)}` });
      }
      continue;
    }
    if (!FAILED_CONCLUSIONS.has(conclusion)) continue;
    // A run recorded before is found by its ID: a provider may leave out the text of a run it already reported.
    let f = failures(d).find((x) => mine(x) && x.occurrences.some((o) => o.run === runId));
    if (f && !isOpen(f)) continue;
    const text = clip(String(run.text ?? ''), 3000); const test = f ? f.test : failingTest(text); const sig = f ? f.signature : signature(run.name, test);
    f ??= openCiFailures(d).find((x) => mine(x) && x.signature === sig);
    if (!f) {
      const c = classifyCiFailure({ conclusion, text });
      box.seq = (box.seq ?? 0) + 1; f = { id: `CIF-${box.seq}`, signature: sig, job: run.name, test, class: c.class, failure: c.failure, permanent: c.permanent, reason: c.reason, conclusion, text, status: 'open', required: required ? required.includes(run.name) : true, items, route, pr: key, rechecks: 0, checkedAt: nowIso(now), firstSeen: nowIso(now), occurrences: [] };
      d.ciFailures[f.id] = f; emit('ci.failed', { summary: `${f.id}: CI job "${run.name}" ${conclusion} on ${sha.slice(0, 12)} (${c.class})` });
    }
    seen.push(f.id);
    const known = f.occurrences.some((o) => o.run === runId);
    const repeated = !known && f.occurrences.length > 0 && !f.occurrences.some((o) => o.sha === sha);
    if (!known) { f.occurrences = [...f.occurrences, { sha, run: runId, conclusion, url: run.url ?? null, at: nowIso(now), pr: key }].slice(-OCCURRENCES); Object.assign(f, { lastSeen: nowIso(now), conclusion, text, items: uniq([...(f.items ?? []), ...items]) }); if (required) f.required = f.required || required.includes(run.name); }
    if (f.status === 'escalated') continue;
    if (f.class === 'code') {
      if (repeated) escalate(ctx, d, emit, f, `fails again on a later commit${f.task ? ` after ${f.task} was added` : ''}`);
      else if (!f.task) correctiveTask(ctx, d, emit, f);
      continue;
    }
    if (f.permanent) { escalate(ctx, d, emit, f, `cannot run: ${f.reason}`); continue; }
    if (repeated) { escalate(ctx, d, emit, f, 'fails for an infrastructure reason again on a later commit'); continue; }
    // Transient: read again later. Each read at least recheckMinutes after the last one counts, up to the limit.
    f.status = 'rechecking';
    if (now - Date.parse(f.checkedAt) >= gap) { f.rechecks += 1; f.checkedAt = nowIso(now); }
    if (f.rechecks >= maxRechecks) escalate(ctx, d, emit, f, `still fails for an infrastructure reason after ${f.rechecks} re-checks`);
  }
  tidy(ctx, d, emit, box);
  return seen;
}

/**
 * Records of a pull request that is merged or closed are closed (a state from before that was done, or a pull request
 * that ended while nobody read it). Then only the newest KEPT records are kept; open ones always stay.
 */
function tidy(ctx, d, emit, box) {
  for (const key of uniq(openCiFailures(d).map((f) => f.pr))) {
    const state = d.prs[key]?.state;
    if (FINAL_PR.has(state)) closeCiFailures(ctx, d, emit, key, state === 'merged' ? 'the pull request was merged before this job passed' : 'the pull request was closed without a merge');
  }
  for (const key of Object.keys(box.heads)) if (FINAL_PR.has(d.prs[key]?.state)) delete box.heads[key];
  const all = Object.values(d.ciFailures);
  if (all.length > KEPT) for (const f of all.filter((x) => !isOpen(x)).slice(0, all.length - KEPT)) delete d.ciFailures[f.id];
}

/** Read the check runs of an open pull request's head commit and record them. Providers that cannot list runs are skipped. */
export async function followChecks(ctx, provider, route, key, pr) {
  if (typeof provider?.getCheckRuns !== 'function') return { read: false };
  const sha = pr.headSha ?? ctx.state.prs[key]?.head; if (!sha) return { read: false };
  // Runs already recorded: a provider need not download their details again.
  const known = new Set(failures(ctx.state).filter((f) => f.pr === key).flatMap((f) => f.occurrences.map((o) => o.run)));
  let runs; try { runs = await provider.getCheckRuns(sha, { known }); } catch (e) { if (e.name !== 'DevPilotError' && e.code !== 'PROVIDER' && !e.kind) throw e; return { read: false, error: clip(e.message, 300) }; }
  if (!Array.isArray(runs)) return { read: false };
  // Which checks the target branch requires, read at most once an hour. The time is the time of the fetch, not of a read.
  const cached = ctx.state.meta?.ci?.policy?.[route.target]; let required = null; let fetched = false;
  if (cached && ctx.now() - Date.parse(cached.at) < HOUR) required = cached.checks ?? null;
  else if (typeof provider.getPolicies === 'function') { try { const p = await provider.getPolicies(route.target); required = p?.known ? p.requiredChecks ?? [] : null; fetched = true; } catch { required = null; } }
  const seen = ctx.store.transact((d, emit) => { const box = ciState(d); if (fetched) box.policy[route.target] = { checks: required, at: nowIso(ctx.now()) }; return recordCheckRuns(ctx, d, emit, { route: route.id, key, sha, runs, required }); });
  return { read: true, failures: seen };
}

/** For the dashboard, the report and the extension: the open failures first, then the newest resolved or closed ones. */
export function ciView(d) {
  const all = failures(d); const open = all.filter(isOpen); const done = all.filter((f) => !isOpen(f)).slice(-10);
  return { open: open.length, held: [...ciHeld(d)], failures: [...open, ...done].map(({ id, job, test, class: cls, failure, conclusion, status, required, items, rechecks, task, blocker, occurrences, reason, permanent, closedReason }) => ({ id, job, test, class: cls, failure: failure ?? null, conclusion, status, required, items: items ?? [], rechecks, task: task ?? null, blocker: blocker ?? null, runs: occurrences.length, commits: uniq(occurrences.map((o) => o.sha)).length, lastSha: occurrences.at(-1)?.sha ?? null, url: occurrences.at(-1)?.url ?? null, reason, permanent, closedReason: closedReason ?? null })) };
}

export const ciText = (v) => (v.failures.length ? v.failures.map((f) => `${f.id} [${f.status}] ${f.job}${f.test ? ` (${f.test})` : ''}: ${f.conclusion}, ${f.class}${f.failure ? ` (${CLASS_TITLES[f.failure] ?? f.failure})` : ''}${f.required ? ', required' : ''}; ${f.runs} run(s) on ${f.commits} commit(s)${f.task ? `; corrective task ${f.task}` : ''}${f.blocker ? `; blocker ${f.blocker}` : ''}${f.items.length ? `; affects ${f.items.join(', ')}` : ''}${f.closedReason ? `; closed: ${f.closedReason}` : ''}`).join('\n') : 'No CI failures recorded');
