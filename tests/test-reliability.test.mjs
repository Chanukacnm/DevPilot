// Failure classes, bounded retries, flaky checks, measured metrics and the separate verification levels of the report.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeProject } from './helpers.mjs';
import { FAILURE_CLASSES, TRANSIENT, classifyFailure, flakyChecks, flakyEvidence, mayRetry, retrySettings, runOutcome } from '../src/lib/test-reliability.mjs';
import { execute, executeWithRetries, runChecks, selectChecks, validEvidence } from '../src/lib/testing.mjs';
import { classifyCiFailure } from '../src/lib/ci-failures.mjs';
import { evidenceState, finalReport, performanceMetrics, performanceText, releaseReadiness, verificationLevels } from '../src/lib/report.mjs';
import { readinessRecord, readinessText } from '../src/lib/readiness.mjs';
import { normaliseConfig } from '../src/lib/config.mjs';
import { createContext } from '../src/lib/context.mjs';

// A check that does what its plan says on each run: pass, net (a service error), assert (a failed assertion) or hang.
const PROBE = `import fs from 'node:fs';
const [file, plan] = process.argv.slice(2); const steps = plan.split(',');
const n = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0; fs.writeFileSync(file, String(n + 1));
const step = steps[Math.min(n, steps.length - 1)];
if (step === 'pass') { console.log('ok'); process.exit(0); }
if (step === 'net') { console.error('Error: read ECONNRESET'); process.exit(1); }
if (step === 'assert') { console.error('AssertionError [ERR_ASSERTION]: 1 == 2'); process.exit(1); }
if (step === 'hang') setTimeout(() => {}, 60000);
`;

function probeProject(t, plan, reliability = {}, unit = {}) {
  const { root, ctx } = makeProject(t, { files: { 'probe.mjs': PROBE }, settings: { tests: { units: [] }, reliability: { retryDelaySeconds: 0, ...reliability } } });
  const counter = path.join(root, '.devpilot', 'probe-count');
  const raw = JSON.parse(fs.readFileSync(path.join(root, '.devpilot', 'config.json'), 'utf8'));
  raw.tests = { units: [{ id: 'probe', command: ['node', 'probe.mjs', counter, plan], ...unit }] }; fs.writeFileSync(path.join(root, '.devpilot', 'config.json'), JSON.stringify(raw));
  const fresh = createContext(root, { session: 'session-1' });
  const run = async (opts = {}) => (await runChecks(fresh, { dir: root, selection: selectChecks(fresh, { dir: root, changed: [], named: ['probe'] }), ...opts }))[0];
  return { root, ctx: fresh, counter, run, runs: () => Number(fs.readFileSync(counter, 'utf8')) };
}
const newest = (ctx) => Object.values(ctx.state.evidence).sort((a, b) => b.n - a.n)[0];

test('each failure class is read from the time limit, the exit code, a signal or the output; anything else stays unknown', () => {
  const cases = [
    [{ output: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal' }, 'application-defect'],
    [{ output: 'not ok 1 - adds', counts: { passed: 3, failed: 1, skipped: 0 } }, 'application-defect'],
    [{ output: 'Error: "before each" hook for "adds": TypeError: db is undefined' }, 'test-defect'],
    [{ output: "E       fixture 'client' not found" }, 'test-defect'],
    [{ output: 'error: unknown option --frobnicate' }, 'configuration'],
    [{ output: 'Error: environment variable DATABASE_URL is not set' }, 'configuration'],
    [{ output: 'sh: 1: vitest: command not found' }, 'environment'],
    [{ exitCode: 127, output: '' }, 'environment'],
    [{ error: 'spawn nosuchtool ENOENT' }, 'environment'],
    [{ output: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad' imported from /p/src/a.mjs" }, 'dependency'],
    [{ output: "ModuleNotFoundError: No module named 'requests'" }, 'dependency'],
    [{ output: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory' }, 'resource'],
    [{ output: 'Error: ENOSPC: no space left on device, write' }, 'resource'],
    [{ output: 'Error: listen EADDRINUSE: address already in use :::3000' }, 'concurrency'],
    [{ output: 'SqliteError: database is locked' }, 'concurrency'],
    [{ output: 'FetchError: request to https://api.example.invalid failed, reason: getaddrinfo ENOTFOUND api.example.invalid' }, 'external-service'],
    [{ output: 'HTTP 503 Service Unavailable' }, 'external-service'],
    [{ output: 'HttpError: 401 Unauthorized: invalid token' }, 'authentication'],
    [{ timedOut: true, output: 'AssertionError: late' }, 'runtime-limit'],
    [{ exitCode: 124, output: '' }, 'runtime-limit'],
    [{ output: 'Error: Timeout of 2000ms exceeded. For async tests and hooks, ensure "done()" is called' }, 'runtime-limit'],
    [{ exitCode: 1, output: 'something went wrong' }, 'unknown'],
    [{ exitCode: null, signal: 'SIGKILL', output: '' }, 'unknown'],
  ];
  for (const [input, cls] of cases) { const f = classifyFailure(input); assert.equal(f.class, cls, JSON.stringify(input)); assert.ok(FAILURE_CLASSES.includes(f.class)); assert.equal(f.transient, TRANSIENT.has(cls) && !f.permanent, `a class that is retried is transient unless a permanent cause is named: ${JSON.stringify(input)}`); if (f.permanent) assert.ok(TRANSIENT.has(cls)); assert.ok(f.reason); }
  assert.match(classifyFailure({ exitCode: null, signal: 'SIGKILL' }).reason, /signal SIGKILL/);
  // A relative import that cannot be found is the project's own code, not a package: it is not called a dependency.
  assert.notEqual(classifyFailure({ output: "Error: Cannot find module './missing.mjs'" }).class, 'dependency');
  // Linear time on a large output that nearly matches many expressions.
  const big = `${'Cannot find module '.repeat(20_000)}${'a'.repeat(400_000)}${' timed out after '.repeat(20_000)}`; const started = Date.now();
  assert.equal(classifyFailure({ output: big, exitCode: 1 }).class, 'unknown'); assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

test('CI jobs get the same classes; refused access becomes a permanent infrastructure failure, not a code task', () => {
  assert.equal(classifyCiFailure({ conclusion: 'failure', text: 'AssertionError: expected 2 to equal 3' }).failure, 'application-defect');
  assert.equal(classifyCiFailure({ conclusion: 'timed_out', text: 'The job running on runner x has exceeded the maximum execution time' }).failure, 'runtime-limit');
  assert.equal(classifyCiFailure({ conclusion: 'failure', text: 'npm ERR! code ETARGET No matching version found for left-pad@99' }).failure, 'dependency');
  const auth = classifyCiFailure({ conclusion: 'failure', text: 'remote: HttpError: Bad credentials' });
  assert.equal(auth.class, 'infrastructure'); assert.equal(auth.permanent, true); assert.equal(auth.failure, 'authentication');
  assert.equal(classifyCiFailure({ conclusion: 'failure', text: 'Process completed with exit code 1.' }).failure, 'unknown');
  assert.equal(classifyCiFailure({ conclusion: 'cancelled', text: '' }).class, 'infrastructure');
});

test('retries: only transient classes, never past the limit, and never for a defect', () => {
  const s = retrySettings({ reliability: { retries: 2, retryOn: ['external-service', 'runtime-limit'] } });
  for (const cls of ['application-defect', 'test-defect', 'configuration', 'dependency', 'concurrency', 'authentication', 'flaky', 'unknown']) assert.equal(mayRetry({ class: cls }, 1, s), false, cls);
  assert.equal(mayRetry({ class: 'external-service' }, 1, s), true); assert.equal(mayRetry({ class: 'external-service' }, 2, s), true); assert.equal(mayRetry({ class: 'external-service' }, 3, s), false);
  assert.equal(mayRetry({ class: 'resource' }, 1, s), false, 'not in retryOn');
  assert.equal(mayRetry({ class: 'environment' }, 1, retrySettings({ reliability: { retries: 0 } })), false, '0 turns retries off');
  // A configuration cannot ask for a defect to be retried, and the defaults are bounded.
  assert.throws(() => normaliseConfig({ reliability: { retryOn: ['application-defect'] } }), /reliability/);
  assert.throws(() => normaliseConfig({ reliability: { retries: 6 } }), /reliability/);
  const c = normaliseConfig({}); assert.equal(c.reliability.retries, 1); assert.deepEqual(c.reliability.retryOn, ['environment', 'resource', 'external-service', 'runtime-limit']); assert.equal(c.reliability.metrics, true);
  assert.equal(runOutcome([{ status: 'FAILED', failure: { class: 'resource' } }, { status: 'PASSED' }]).outcome, 'passed-on-retry');
  assert.equal(runOutcome([{ status: 'PASSED' }]).outcome, 'passed');
});

test('a run that fails for a service is tried again up to the limit, with every attempt kept', async (t) => {
  const p = probeProject(t, 'net,net,net,pass', { retries: 2 });
  const r = await p.run(); const e = newest(p.ctx);
  assert.equal(r.status, 'FAILED'); assert.equal(p.runs(), 3, 'one run and two retries, no more');
  assert.equal(e.attempts.length, 3); assert.deepEqual(e.attempts.map((a) => a.failure.class), ['external-service', 'external-service', 'external-service']);
  assert.equal(e.failure.class, 'external-service'); assert.match(fs.readFileSync(path.join(p.root, e.log), 'utf8'), /\[attempt 3 of 3: failed, external-service\]/);
});

test('a failed assertion is never retried', async (t) => {
  const p = probeProject(t, 'assert,pass', { retries: 3 });
  const r = await p.run(); assert.equal(r.status, 'FAILED'); assert.equal(r.failure, 'application-defect'); assert.equal(p.runs(), 1); assert.equal(newest(p.ctx).attempts, undefined);
});

test('passed on a retry is recorded as such, is not a plain pass, and alone is not flaky', async (t) => {
  const p = probeProject(t, 'net,pass');
  const r = await p.run(); const e = newest(p.ctx);
  assert.equal(r.status, 'PASSED'); assert.equal(r.outcome, 'passed-on-retry'); assert.equal(e.outcome, 'passed-on-retry');
  assert.deepEqual(e.attempts.map((a) => a.status), ['FAILED', 'PASSED']); assert.match(e.note, /Passed on attempt 2, after 1 failed attempt\(s\): external service/);
  assert.deepEqual(p.ctx.state.meta.flaky ?? {}, {}); assert.deepEqual(flakyChecks(p.ctx.state), []);
  assert.match(finalReport(p.ctx), /probe: passed on a retry/);
});

test('different results on the same content in separate runs make a check flaky, and flaky never counts as passing', async (t) => {
  const p = probeProject(t, 'assert,pass');
  assert.equal((await p.run()).status, 'FAILED');
  const r = await p.run(); const e = newest(p.ctx);
  assert.equal(r.status, 'FLAKY'); assert.equal(e.result, 'PASSED', 'the raw result is kept'); assert.equal(e.failure.class, 'flaky'); assert.match(e.note, /does not count as passing/);
  const rec = Object.values(p.ctx.state.meta.flaky); assert.equal(rec.length, 1); assert.equal(rec[0].changes, 1); assert.deepEqual(rec[0].runs.map((x) => x.result), ['FAILED', 'PASSED']);
  assert.deepEqual(flakyChecks(p.ctx.state).map((f) => f.unit), ['probe']); assert.deepEqual(evidenceState(p.ctx.state).failing, [], 'flaky is listed apart from failing');
  const rr = releaseReadiness(p.ctx); assert.equal(rr.conditions.find((c) => c.id === 'checks').met, false); assert.match(rr.conditions.find((c) => c.id === 'checks').text, /1 flaky check\(s\): probe/);
  assert.match(finalReport(p.ctx), /Flaky checks \(different results on the same content/);
  // A flaky result is never reused, and an earlier pass of the same content is not reused past it.
  const s = selectChecks(p.ctx, { dir: p.root, changed: [], named: ['probe'] }).selected[0];
  assert.equal(validEvidence(p.ctx.state, s.unit, s.fingerprint).status, 'FLAKY'); assert.equal(s.action, 'run');
  assert.ok(p.ctx.store.recent(50).some((x) => x.type === 'test.flaky'));
});

test('a failure that a service explains is no flaky evidence, and the threshold is configurable', async (t) => {
  const p = probeProject(t, 'net,pass', { retries: 0 });
  assert.equal((await p.run()).status, 'FAILED'); assert.equal((await p.run()).status, 'PASSED');
  assert.deepEqual(p.ctx.state.meta.flaky ?? {}, {});
  const q = probeProject(t, 'assert,pass,assert', { flakyThreshold: 2 });
  assert.equal((await q.run()).status, 'FAILED'); assert.equal((await q.run()).status, 'PASSED', 'one change is below the threshold');
  assert.equal((await q.run({ force: true })).status, 'FLAKY', 'the second change reaches it');
  assert.equal(flakyEvidence(q.ctx.state.evidence, 'probe', newest(q.ctx).fingerprint, 2).changes, 2);
});

test('a check past its time limit is stopped and recorded as the runtime-limit class', async (t) => {
  const p = probeProject(t, 'hang', { retries: 0 }, { timeoutSeconds: 1 });
  const r = await p.run(); const e = newest(p.ctx);
  assert.equal(r.status, 'FAILED'); assert.equal(e.failure.class, 'runtime-limit'); assert.match(e.note, /Stopped after 1 seconds/);
  const direct = await execute({ id: 'x', command: ['node', '-e', 'setTimeout(()=>{}, 60000)'], cwd: '.', timeoutSeconds: 1 }, p.root);
  assert.equal(direct.timedOut, true); assert.equal(direct.failure.class, 'runtime-limit');
  const retried = await executeWithRetries({ id: 'y', command: ['node', '-e', 'setTimeout(()=>{}, 60000)'], cwd: '.', timeoutSeconds: 1 }, p.root, { settings: retrySettings({ reliability: { retries: 1, retryDelaySeconds: 0 } }) });
  assert.equal(retried.attempts.length, 2); assert.equal(retried.status, 'FAILED'); assert.equal(retried.outcome, 'failed-after-retry');
});

test('metrics are measured from a scripted journal of recorded events, and can be turned off', (t) => {
  let now = Date.parse('2026-12-01T10:00:00.000Z'); const at = (hm) => { now = Date.parse(`2026-12-01T${hm}:00.000Z`); return new Date(now).toISOString(); };
  const { root } = makeProject(t, { files: { 'probe.mjs': PROBE } });
  const ctx = createContext(root, { session: 'session-1', now: () => now });
  const step = (hm, fn) => { at(hm); ctx.store.transact((d, emit) => { fn(d, emit); }); };
  step('10:00', (d, emit) => { d.workers['W-1'] = { id: 'W-1', role: 'builder', agent: 'builder', status: 'reserved', createdAt: at('10:00'), lastSeen: at('10:00') }; emit('worker.reserved', { summary: 'W-1' }); });
  step('10:01', (d, emit) => { Object.assign(d.workers['W-1'], { status: 'running', startedAt: at('10:01'), model: { reported: 'claude-sonnet-x' } }); emit('worker.started', { summary: 'W-1' }); });
  step('10:05', (d, emit) => { d.workers['W-2'] = { id: 'W-2', role: 'reviewer', agent: 'code-reviewer', status: 'reserved', createdAt: at('10:05'), lastSeen: at('10:05') }; emit('worker.reserved', { summary: 'W-2' }); });
  step('10:07', (d, emit) => { Object.assign(d.workers['W-2'], { status: 'running', startedAt: at('10:07') }); emit('worker.started', { summary: 'W-2' }); });
  step('10:02', (d, emit) => { d.evidence['E-1'] = { id: 'E-1', n: 1, unit: 'u', status: 'FAILED', endedAt: at('10:02'), durationMs: 2000 }; emit('test.finished', { summary: 'u failed' }); });
  step('10:06', (d, emit) => { d.evidence['E-2'] = { id: 'E-2', n: 2, unit: 'u', status: 'PASSED', endedAt: at('10:06'), durationMs: 4000, outcome: 'passed-on-retry', attempts: [{}, {}] }; emit('test.finished', { summary: 'u passed' }); });
  step('10:11', (d, emit) => { Object.assign(d.workers['W-1'], { status: 'finished', endedAt: at('10:11') }); emit('worker.finished', { summary: 'W-1' }); });
  step('10:12', (d, emit) => { Object.assign(d.workers['W-2'], { status: 'finished', endedAt: at('10:12') }); emit('worker.finished', { summary: 'W-2' }); });
  step('10:13', (d, emit) => { d.commits.c1 = { sha: 'c1', item: 'T1', status: 'verified', at: at('10:13'), n: 1 }; d.meta.testTotals = { executed: 2, reused: 3, avoided: 2, ms: 6000 }; emit('commit.created', { summary: 'c1' }); });
  step('10:20', (d, emit) => { d.prs['main-1'] = { key: 'main-1', commits: ['c1'], state: 'open', createdAt: at('10:20') }; emit('pr.created', { summary: 'pr' }); });
  step('10:30', (d, emit) => { d.blockers['B-1'] = { id: 'B-1', status: 'open', at: at('10:30'), history: [] }; emit('blocker.opened', { summary: 'B-1' }); });
  step('10:40', (d, emit) => { d.ciFailures['CIF-1'] = { id: 'CIF-1', status: 'open', firstSeen: at('10:40'), occurrences: [] }; emit('ci.failed', { summary: 'CIF-1' }); });
  step('10:45', (d, emit) => { Object.assign(d.blockers['B-1'], { status: 'resolved', closedAt: at('10:45') }); emit('blocker.resolved', { summary: 'B-1' }); });
  step('10:50', (d, emit) => { Object.assign(d.ciFailures['CIF-1'], { status: 'resolved', resolvedAt: at('10:50') }); emit('ci.resolved', { summary: 'CIF-1' }); });
  step('11:20', (d, emit) => { Object.assign(d.prs['main-1'], { state: 'merged', mergedAt: at('11:20') }); emit('pr.merged', { summary: 'pr' }); });
  // Read back from the journal by a separate context, as a later session would.
  const later = createContext(root, { session: 'session-2', now: () => now });
  const m = performanceMetrics(later); const MIN = 60_000;
  assert.equal(m.enabled, true);
  assert.deepEqual({ ...m.utilization }, { workers: 2, busyMs: 15 * MIN, windowMs: 11 * MIN, peak: 2, limit: 4, averageActive: 1.36, percent: 34 });
  assert.deepEqual(m.queueWait, { count: 2, totalMs: 3 * MIN, medianMs: 1.5 * MIN, maxMs: 2 * MIN });
  assert.equal(m.durations.builders.totalMs, 10 * MIN); assert.equal(m.durations.reviews.totalMs, 5 * MIN); assert.equal(m.durations.fixes, null); assert.equal(m.durations.tests.totalMs, 6000);
  assert.equal(m.deliveryWait.toPullRequest.medianMs, 7 * MIN); assert.equal(m.deliveryWait.toMerge.medianMs, 60 * MIN);
  assert.equal(m.recovery.blockers.medianMs, 15 * MIN); assert.equal(m.recovery.ciFailures.medianMs, 10 * MIN); assert.equal(m.recovery.checks.medianMs, 4 * MIN);
  assert.deepEqual(m.duplicateWorkAvoided, { reusedResults: 3, checksNotNeeded: 2, confirmationReviews: 0, sharedCorrectiveTasks: 0 });
  assert.deepEqual(m.retries, { runs: 1, passedOnRetry: 1 });
  assert.deepEqual(m.models, { 'claude-sonnet-x': 1 }); assert.equal(m.tokens, null, 'tokens only when the runtime reported them');
  const text = performanceText(m); assert.match(text, /34 % of the limit of 4/); assert.match(text, /Tokens: not reported by the runtime/); assert.doesNotMatch(text, /NaN|undefined/);
  // Nothing recorded: no figures and no percentages.
  const { ctx: empty } = makeProject(t); const e = performanceMetrics(empty);
  assert.equal(e.utilization, null); assert.equal(e.queueWait, null); assert.equal(e.recovery.blockers, null); assert.match(performanceText(e), /no worker with a recorded start/); assert.doesNotMatch(performanceText(e), /%/);
  // Turned off.
  const { ctx: off } = makeProject(t, { settings: { reliability: { metrics: false } } });
  assert.deepEqual(performanceMetrics(off), { enabled: false }); assert.match(finalReport(off), /Performance metrics are turned off/);
});

test('the report and the readiness text keep local, integration, remote, human acceptance and production apart', (t) => {
  const { ctx } = makeProject(t);
  const rec = readinessRecord(ctx); const text = readinessText(rec);
  const order = ['Local verification:', 'Integration verification:', 'Remote delivery:', 'Human acceptance:', 'Production readiness:'].map((h) => text.indexOf(h));
  assert.ok(order.every((x) => x >= 0), text); assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(text, /\[-\] User acceptance \(not required\): no approved task has a user acceptance gate/);
  const levels = verificationLevels(rec); assert.deepEqual(levels.map((l) => l.id), ['local', 'integration', 'remote', 'acceptance', 'production']);
  assert.equal(levels.find((l) => l.id === 'acceptance').status, 'not required'); assert.equal(levels.find((l) => l.id === 'remote').status, 'unknown');
  const report = finalReport(ctx); assert.match(report, /## Verification levels/);
  for (const title of ['Local verification', 'Integration verification', 'Remote delivery', 'Human acceptance', 'Production readiness']) assert.match(report, new RegExp(`\\| ${title} \\|`));
  // An acceptance gate that people have not cleared keeps that level open, whatever the other levels say.
  const gated = { ...rec, acceptance: { title: 'User acceptance', status: 'not-reached', evidence: [], reason: 'waiting for people: T1: Acceptance by the product owner' } };
  assert.equal(verificationLevels(gated).find((l) => l.id === 'acceptance').status, 'not reached'); assert.match(readinessText(gated), /\[ \] User acceptance: waiting for people/);
});

test('the latest result of each check shows its command, exit code and failure class in the report', async (t) => {
  const p = probeProject(t, 'assert');
  await p.run(); const report = finalReport(p.ctx);
  assert.match(report, /probe: failed, E-\d+\. Command `node probe\.mjs .*assert`, exit code 1/); assert.match(report, /Failure class: application defect: an assertion failed/);
});

// Review of the testing policy: the total time of all attempts can be limited, and the record says when it stopped retries.
// A scripted attempt for executeWithRetries: it moves the fake monotonic clock by its duration and fails for a service.
function fakeRunner(clock, ms = 4000, failure = { class: 'external-service', transient: true, reason: 'a service failed' }) {
  let calls = 0;
  const run = async (unit, dir, extra, opts) => { calls += 1; clock.now += Math.min(ms, opts.limitMs ?? ms); return { status: 'FAILED', exitCode: 1, counts: null, note: null, startedAt: 'x', endedAt: 'x', durationMs: Math.min(ms, opts.limitMs ?? ms), output: '', failure, opts }; };
  return { run, calls: () => calls };
}
const UNIT = { id: 'u', command: ['node', '-v'], cwd: '.', timeoutSeconds: 30 };

test('the total time limit covers every attempt and wait: the first attempt is cut to fit, and the record says the budget ended it', async (t) => {
  const p = probeProject(t, 'hang', { retries: 3, totalTimeoutSeconds: 2 }, { timeoutSeconds: 30 });
  const r = await p.run(); const e = newest(p.ctx);
  assert.equal(r.status, 'FAILED'); assert.equal(p.runs(), 1, 'nothing is left of the budget for a retry');
  assert.equal(e.failure.class, 'runtime-limit');
  assert.match(e.note, /at the total time limit of 2 s for all attempts/); assert.match(e.note, /Not retried: the total time limit of 2 s for all attempts is used up/);
  assert.ok(e.elapsedMs < 2000 + 1500, `the first attempt was cut to the budget, not its own 30 s limit (${e.elapsedMs} ms)`);
  if (e.elapsedMs > 2000) assert.match(e.note, /ms after the total time limit/, 'running past the budget is never silent');
  assert.equal(retrySettings({ reliability: {} }).totalMs, null, 'without the setting each attempt keeps its own limit');
  const q = probeProject(t, 'net,net,pass', { retries: 3, totalTimeoutSeconds: 600 }, { timeoutSeconds: 30 });
  assert.equal((await q.run()).status, 'PASSED'); assert.equal(q.runs(), 3, 'within the budget the retries happen');
});

test('a retry starts only when the wait and an attempt as long as the last one still fit, measured on the monotonic clock', async () => {
  const clock = { now: 1000 }; const f = fakeRunner(clock, 4000);
  const settings = retrySettings({ reliability: { retries: 5, retryDelaySeconds: 2, totalTimeoutSeconds: 10 } });
  const r = await executeWithRetries(UNIT, '.', { settings, run: f.run, clock: () => clock.now, sleep: async (n) => { clock.now += n; } });
  assert.equal(f.calls(), 2, 'attempt 1 (4 s), wait (2 s), attempt 2 (4 s) fill the 10 s exactly; a third cannot start');
  assert.match(r.note, /Not retried: (?:the total time limit of 10 s for all attempts is used up|less of the total time limit)/);
  assert.equal(r.attempts[1].waitedMs, 2000, 'the wait is kept with the attempt it preceded');
  assert.equal(r.attempts[1].durationMs, 3800, 'the second attempt is cut so that stopping it (200 ms kept for that) still fits');
  assert.equal(r.elapsedMs, 9800); assert.equal(r.overBudgetMs, undefined);
  const first = await executeWithRetries(UNIT, '.', { settings: retrySettings({ reliability: { retries: 1, totalTimeoutSeconds: 3 } }), run: fakeRunner(clock, 60000).run, clock: () => clock.now, sleep: async (n) => { clock.now += n; } });
  assert.ok(first.durationMs < 3000, `the first attempt alone cannot use more than the budget (${first.durationMs} ms)`);
});

test('cancellation during the wait before a retry, and a lost claim, stop the retry and say why', async () => {
  const clock = { now: 0 }; let sleeps = 0;
  const f = fakeRunner(clock, 100);
  const settings = retrySettings({ reliability: { retries: 3, retryDelaySeconds: 5 } });
  const r = await executeWithRetries(UNIT, '.', { settings, run: f.run, clock: () => clock.now, sleep: async (n) => { sleeps += 1; clock.now += n; }, cancelled: () => (sleeps >= 2 ? 'the work was paused' : null) });
  assert.equal(f.calls(), 1); assert.match(r.note, /Not retried: the work was paused during the wait before attempt 2/);
  assert.ok(clock.now < 100 + 5000, 'the wait stopped early, it did not run to its end');
  const g = fakeRunner(clock, 100);
  const lost = await executeWithRetries(UNIT, '.', { settings, run: g.run, clock: () => clock.now, sleep: async (n) => { clock.now += n; }, owned: () => false });
  assert.equal(g.calls(), 1); assert.match(lost.note, /no longer holds the check/);
  const h = fakeRunner(clock, 100);
  const before = await executeWithRetries(UNIT, '.', { settings, run: h.run, clock: () => clock.now, sleep: async (n) => { clock.now += n; }, cancelled: () => 'DevPilot was turned off for this project' });
  assert.equal(h.calls(), 1); assert.match(before.note, /Not retried: DevPilot was turned off/);
});

test('a process stopped at its limit is ended with what it started, within the time given for stopping it', async (t) => {
  const { root } = makeProject(t, { files: {} });
  const code = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'inherit'}); setTimeout(()=>{},60000)";
  const r = await execute({ id: 'tree', command: ['node', '-e', code], cwd: '.', timeoutSeconds: 30 }, root, {}, { limitMs: 600, graceMs: 400, byBudget: 'the total time limit of 1 s for all attempts' });
  assert.equal(r.timedOut, true); assert.equal(r.budgetStopped, true); assert.equal(r.failure.class, 'runtime-limit');
  assert.match(r.note, /at the total time limit of 1 s/);
  assert.ok(r.durationMs < 600 + 400 + 2500, `stopping took ${r.durationMs} ms`);
});

test('permanent causes inside a retried class are never retried, and mixed evidence keeps every cause with its reasoning', () => {
  const s = retrySettings({ reliability: { retries: 3 } });
  for (const output of ['bash: jest: command not found', "Error: EACCES: permission denied, open '/srv/x'", 'Error: EPERM: operation not permitted', 'getaddrinfo ENOTFOUND db.example.invalid']) {
    const f = classifyFailure({ exitCode: 1, output });
    assert.equal(f.transient, false, output); assert.ok(f.permanent, output); assert.equal(mayRetry(f, 1, s), false, output);
  }
  assert.equal(mayRetry(classifyFailure({ exitCode: 127, output: '' }), 1, s), false, 'exit code 127: the program is missing');
  assert.equal(mayRetry(classifyFailure({ exitCode: 1, output: 'getaddrinfo EAI_AGAIN registry.example.invalid' }), 1, s), true, 'a temporary name lookup failure is retried');
  assert.equal(mayRetry(classifyFailure({ exitCode: 1, output: 'spawn EAGAIN' }), 1, s), true, 'a briefly busy machine is retried');
  const inside = classifyFailure({ exitCode: 1, output: 'expect(received).toBe(expected)\n\nExpected: 200\nReceived: 503 Service Unavailable' });
  assert.equal(inside.class, 'application-defect', 'a 503 the code returned is a defect, not an outage');
  assert.ok(inside.signals.some((x) => x.class === 'external-service' && x.counted === false && /part of a failed expectation/.test(x.reason)));
  const mixed = classifyFailure({ exitCode: 1, output: 'Error: connect ECONNREFUSED 127.0.0.1:5432\n    at TCPConnectWrap\n\n\n\n\nAssertionError: expected 1 to equal 2' });
  assert.equal(mixed.class, 'external-service'); assert.equal(mixed.mixed, true, 'a failed assertion beside a refused connection is marked mixed');
  assert.deepEqual(mixed.signals.map((x) => x.class), ['external-service', 'application-defect']);
});

// Review of the testing policy: refused access is told apart from a failed assertion that only mentions it.
test('a failed assertion that mentions 401 or 403 is a defect of the code, not refused access', () => {
  const failed = classifyFailure({ exitCode: 1, output: "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n+ actual - expected\n+ '401 Unauthorized'\n- '200 OK'" });
  assert.equal(failed.class, 'application-defect');
  assert.equal(classifyFailure({ exitCode: 1, output: 'expect(received).toBe(expected)\nExpected: 200\nReceived: 403 Forbidden' }).class, 'application-defect');
  assert.equal(classifyFailure({ exitCode: 128, output: "remote: Invalid username or token.\nfatal: Authentication failed for 'https://example.invalid/repo.git/'" }).class, 'authentication', 'a tool that was refused is still access');
  assert.equal(classifyFailure({ exitCode: 1, output: 'npm error code E401\nnpm error 401 Unauthorized - GET https://registry.example.invalid/pkg' }).class, 'authentication');
  assert.equal(classifyFailure({ exitCode: 1, output: "Error: EACCES: permission denied, open '/tmp/x'" }).class, 'environment', 'a file permission on this machine is the environment, not credentials');
  assert.equal(classifyFailure({ exitCode: 1, output: 'Error: environment variable API_URL is not set' }).class, 'configuration');
  assert.equal(classifyCiFailure({ conclusion: 'failure', text: 'AssertionError: expected 200, got 401 Unauthorized' }).permanent, false, 'a CI job whose assertion mentions 401 gets a fix task, not an escalation');
});
