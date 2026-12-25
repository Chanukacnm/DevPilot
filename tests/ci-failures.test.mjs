import test from 'node:test';
import assert from 'node:assert/strict';
import { drive, makeProject, start, task } from './helpers.mjs';
import { createSimulated, simulatedPeople } from '../src/providers/simulated.mjs';
import { deliverOnce } from '../src/lib/delivery.mjs';
import { createContext } from '../src/lib/context.mjs';
import { ciHeld, ciView, classifyCiFailure, failingTest, followChecks, openCiFailures, recordCheckRuns } from '../src/lib/ci-failures.mjs';
import { readinessRecord } from '../src/lib/readiness.mjs';
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { createProvider } from '../src/providers/index.mjs';

const settings = { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, ci: { infraRechecks: 3, recheckMinutes: 10 } };
function setup(t) {
  let time = Date.now(); const p = makeProject(t, { remote: true, branch: 'feature', settings, now: () => time }); const c = { git: p.ctx.git, root: p.root };
  return { ...p, clock: () => time, people: simulatedPeople(p.ctx.config.delivery, c), host: createSimulated(p.ctx.config.delivery, c), later: (s = 3600) => { time += s * 1000; } };
}
const head = async (host) => (await host.getPullRequest('1')).headSha;
// Records of earlier versions lived in meta.ci.failures; they now have their own collection.
const failures = (ctx) => Object.values({ ...ctx.state.meta.ci?.failures, ...ctx.state.ciFailures });
const record = (ctx, sha, runs, required = null, key = 'k') => ctx.store.transact((d, emit) => recordCheckRuns(ctx, d, emit, { route: 'main', key, sha, runs, required }));
const journalSize = (ctx) => fs.statSync(ctx.store.journalFile).size;
const SHA1 = 'a'.repeat(40); const SHA2 = 'b'.repeat(40);

test('failed, cancelled and timed-out jobs are classified as code defects or infrastructure', () => {
  const infra = [
    { conclusion: 'failure', text: 'The job was not acquired by Runner of type hosted even after multiple attempts' },
    { conclusion: 'cancelled', text: 'The runner has received a shutdown signal. This can happen when the runner service is stopped' },
    { conclusion: 'cancelled', text: '' },
    { conclusion: 'failure', text: 'npm ERR! network request failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org' },
    { conclusion: 'failure', text: 'The hosted runner lost communication with the server.' },
    { conclusion: 'timed_out', text: 'The runner has received a shutdown signal.' },
  ];
  for (const x of infra) assert.equal(classifyCiFailure(x).class, 'infrastructure', JSON.stringify(x));
  for (const x of infra) assert.equal(classifyCiFailure(x).permanent, false, JSON.stringify(x));
  const code = [
    { conclusion: 'failure', text: 'not ok 3 - adds two numbers\n  expected 4, received 5' },
    { conclusion: 'failure', text: 'src/a.ts(3,1): error TS2322: Type string is not assignable to type number' },
    { conclusion: 'timed_out', text: 'Waiting for the test run to finish' },
  ];
  for (const x of code) assert.equal(classifyCiFailure(x).class, 'code', JSON.stringify(x));
  for (const x of [{ conclusion: 'startup_failure' }, { conclusion: 'failure', text: 'Resource not accessible by integration' }, { conclusion: 'action_required' }, { conclusion: 'failure', text: 'The job was not started because your account is locked due to a billing issue' }]) {
    const c = classifyCiFailure(x); assert.equal(c.class, 'infrastructure', JSON.stringify(x)); assert.equal(c.permanent, true, JSON.stringify(x));
  }
  assert.equal(failingTest('ok 1 - a\nnot ok 2 - sums the totals\n'), 'sums the totals');
  assert.equal(failingTest('=== RUN TestSum\n--- FAIL: TestSum (0.00s)'), 'TestSum');
  assert.equal(failingTest('FAILED tests/test_sum.py::test_total - AssertionError'), 'tests/test_sum.py::test_total');
  assert.equal(failingTest('Error: Process completed with exit code 1.'), null);
});

test('a code failure on an open pull request is deduplicated across runs, becomes one corrective task and survives a restart', async (t) => {
  const { root, ctx, people, host, later, clock } = setup(t); start(ctx, [task('T1')]); await drive(ctx);
  const sha = await head(host); assert.ok(sha);
  people.checkRuns(sha, [{ id: 'run-1', name: 'unit', conclusion: 'failure', text: 'not ok 1 - sums the totals' }, { id: 'run-1b', name: 'lint', conclusion: 'success' }]);
  later(); await deliverOnce(ctx);
  let f = failures(ctx); assert.equal(f.length, 1, JSON.stringify(f)); assert.equal(f[0].class, 'code'); assert.equal(f[0].test, 'sums the totals'); assert.deepEqual(f[0].items, ['T1']);
  assert.equal(f[0].task, 'CI-1'); assert.equal(ctx.state.items['CI-1'].kind, 'task'); assert.equal(ctx.state.items['CI-1'].impl, 'proposed', 'the corrective task goes through the normal flow');
  assert.ok(Object.values(ctx.state.approvals).some((a) => a.kind === 'scope' && a.status === 'pending'), 'the changed scope needs the user\'s approval');
  assert.match(ctx.state.items['CI-1'].description, /Do not skip, disable or loosen the check/);
  // A second run of the same job on the same commit fails the same way: the same record, no second task.
  people.checkRuns(sha, [{ id: 'run-2', name: 'unit', conclusion: 'failure', text: 'not ok 1 - sums the totals' }]);
  later(); await deliverOnce(ctx);
  f = failures(ctx); assert.equal(f.length, 1); assert.equal(f[0].occurrences.length, 2); assert.ok(!ctx.state.items['CI-2'], 'no second corrective task');
  // A restart: a new context reads the same state. The same runs are not counted again.
  const again = createContext(root, { session: 'session-1', now: clock });
  later(); await deliverOnce(again);
  f = failures(again); assert.equal(f.length, 1); assert.equal(f[0].occurrences.length, 2, 'a run already seen is not counted twice after a restart'); assert.equal(f[0].task, 'CI-1');
  assert.equal(ciView(again.state).open, 1);
  // DevPilot only read: the pull request is still open and not approved by it.
  const pr = people.list()[0]; assert.equal(pr.state, 'open'); assert.equal(pr.review, 'pending');
  // The job passes on a later run: the record closes.
  people.checkRuns(sha, [{ id: 'run-3', name: 'unit', conclusion: 'success' }]);
  later(); await deliverOnce(again);
  assert.equal(failures(again)[0].status, 'resolved'); assert.equal(openCiFailures(again.state).length, 0);
});

test('the same failure on a later commit escalates at once, for code and infrastructure alike', (t) => {
  const { ctx } = setup(t);
  record(ctx, SHA1, [{ id: '1', name: 'unit', status: 'completed', conclusion: 'failure', text: 'not ok 1 - totals' }]);
  record(ctx, SHA2, [{ id: '2', name: 'unit', status: 'completed', conclusion: 'failure', text: 'not ok 1 - totals' }]);
  let f = failures(ctx); assert.equal(f.length, 1, 'one record across commits'); assert.equal(f[0].status, 'escalated'); assert.match(f[0].escalation, /later commit/);
  assert.equal(new Set(f[0].occurrences.map((o) => o.sha)).size, 2);
  assert.equal(ctx.state.blockers[f[0].blocker].status, 'open');
  record(ctx, SHA1, [{ id: '3', name: 'e2e', status: 'completed', conclusion: 'cancelled', text: 'The runner has received a shutdown signal.' }]);
  record(ctx, SHA2, [{ id: '4', name: 'e2e', status: 'completed', conclusion: 'cancelled', text: 'The runner has received a shutdown signal.' }]);
  f = failures(ctx).find((x) => x.job === 'e2e'); assert.equal(f.class, 'infrastructure'); assert.equal(f.status, 'escalated');
  record(ctx, SHA1, [{ id: '5', name: 'build', status: 'completed', conclusion: 'startup_failure', text: '' }]);
  f = failures(ctx).find((x) => x.job === 'build'); assert.equal(f.permanent, true); assert.equal(f.status, 'escalated', 'a permanent failure escalates at once');
});

test('an infrastructure failure is re-checked a bounded number of times, then escalated as a blocker', (t) => {
  const { ctx, later } = setup(t);
  const run = [{ id: 'r1', name: 'e2e', status: 'completed', conclusion: 'failure', text: 'The job was not acquired by Runner of type hosted even after multiple attempts' }];
  record(ctx, SHA1, run); let f = failures(ctx)[0];
  assert.equal(f.class, 'infrastructure'); assert.equal(f.status, 'rechecking'); assert.equal(f.rechecks, 0); assert.ok(!f.task, 'infrastructure gets no code task');
  later(60); record(ctx, SHA1, run); assert.equal(failures(ctx)[0].rechecks, 0, 'a read before recheckMinutes does not count');
  for (let i = 1; i <= 2; i++) { later(600); record(ctx, SHA1, i === 2 ? [{ ...run[0], id: 'r2' }] : run); f = failures(ctx)[0]; assert.equal(f.rechecks, i); assert.equal(f.status, 'rechecking'); }
  assert.equal(Object.values(ctx.state.blockers).filter((b) => b.status === 'open').length, 0, 'no blocker while re-checks remain');
  later(600); record(ctx, SHA1, run); f = failures(ctx)[0];
  assert.equal(f.rechecks, 3); assert.equal(f.status, 'escalated'); const b = ctx.state.blockers[f.blocker];
  assert.equal(b.status, 'open'); assert.equal(b.kind, 'external'); assert.match(b.title, /after 3 re-checks/); assert.match(b.recommended, /does not re-run or skip/);
  later(600); record(ctx, SHA1, run); assert.equal(failures(ctx)[0].rechecks, 3, 'no more re-checks after the escalation');
  assert.equal(Object.values(ctx.state.blockers).filter((x) => x.source === 'ci').length, 1, 'one blocker');
});

test('a failing required check holds back "CI verified" for the changes it affects, not the others', async (t) => {
  const { ctx, people, host, later } = setup(t); start(ctx, [task('T1')]); await drive(ctx);
  const sha = await head(host); people.requireChecks(['unit']); people.checks('1', 'passed');
  people.checkRuns(sha, [{ id: 'u1', name: 'unit', conclusion: 'success' }, { id: 'd1', name: 'docs', conclusion: 'failure', text: 'not ok 1 - links' }]);
  later(); await deliverOnce(ctx);
  // Pull request data counts only from a live provider. The stored facts are the same; only the provider name differs.
  const live = Object.create(ctx, { config: { value: { ...ctx.config, delivery: { ...ctx.config.delivery, provider: 'github' } } } });
  const state = (c) => readinessRecord(c, c.state, { rows: null }).states.find((s) => s.id === 'ci-verified');
  const docs = failures(ctx).find((f) => f.job === 'docs'); assert.equal(docs.required, false, 'not a required check');
  assert.equal(ciHeld(ctx.state).size, 0, 'a failing check that is not required holds nothing');
  assert.doesNotMatch(state(live).reason ?? '', /required CI check failing/);
  people.checkRuns(sha, [{ id: 'u2', name: 'unit', conclusion: 'failure', text: 'not ok 4 - rounds the totals' }]);
  later(); await deliverOnce(ctx);
  const unit = failures(ctx).find((f) => f.job === 'unit'); assert.equal(unit.required, true); assert.deepEqual([...ciHeld(ctx.state)], ['T1']);
  assert.equal(ctx.state.prs[Object.keys(ctx.state.prs)[0]].checks, 'passed', 'the summary still says passed');
  const s = state(live); assert.equal(s.status, 'not-reached'); assert.match(s.reason, /required CI check failing: unit \(CIF-\d+, task\) for T1/);
  assert.equal(people.list()[0].state, 'open', 'nothing was merged');
});

test('the GitHub provider reports the check runs of a commit with the text of failed ones, from a local fake server', async (t) => {
  const sha = 'c'.repeat(40); const seen = [];
  const answers = {
    [`/repos/demo-owner/demo-repo/commits/${sha}/check-runs`]: { total_count: 3, check_runs: [
      { id: 11, name: 'unit', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/demo-owner/demo-repo/runs/11', output: { title: '1 failing', summary: 'not ok 2 - sums the totals' } },
      { id: 12, name: 'e2e', status: 'completed', conclusion: 'cancelled', output: { title: null, summary: null } },
      { id: 13, name: 'lint', status: 'completed', conclusion: 'success', output: {} },
    ] },
    '/repos/demo-owner/demo-repo/check-runs/11/annotations': [{ path: 'tests/sum.test.mjs', title: 'sums the totals', message: 'expected 4' }],
    '/repos/demo-owner/demo-repo/check-runs/12/annotations': [{ message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }],
    [`/repos/demo-owner/demo-repo/commits/${sha}/status`]: { state: 'failure', total_count: 1, statuses: [{ id: 5, context: 'deploy-preview', state: 'error', description: 'Service Unavailable' }] },
  };
  const server = http.createServer((req, res) => { const p = new URL(req.url, 'http://127.0.0.1').pathname; seen.push([req.method, p]); const body = answers[p]; res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify(body ?? { message: 'Not Found' })); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); }); t.after(() => { server.closeAllConnections(); server.close(); });
  const token = ['gh', 'p_', randomBytes(20).toString('hex')].join('');
  const provider = await createProvider({ provider: 'github', remote: 'origin', github: { repository: 'demo-owner/demo-repo' } }, { env: { GITHUB_TOKEN: token }, baseUrl: `http://127.0.0.1:${server.address().port}`, sleep: async () => {} });
  const runs = await provider.getCheckRuns(sha);
  assert.deepEqual(runs.map((r) => [r.name, r.conclusion]), [['unit', 'failure'], ['e2e', 'cancelled'], ['lint', 'success'], ['deploy-preview', 'error']]);
  assert.match(runs[0].text, /not ok 2 - sums the totals/); assert.match(runs[0].text, /tests\/sum\.test\.mjs: sums the totals: expected 4/);
  assert.equal(classifyCiFailure(runs[1]).class, 'infrastructure'); assert.equal(classifyCiFailure(runs[0]).class, 'code'); assert.equal(classifyCiFailure(runs[3]).class, 'infrastructure');
  assert.ok(seen.every(([m]) => m === 'GET'), 'only reads'); assert.ok(!seen.some(([, p]) => p.includes('/annotations') && p.includes('/13/')), 'no annotations are read for a passing run');
  assert.equal(await provider.getCheckRuns('d'.repeat(40)), null, 'hidden or unknown is null, not an empty list');
  // Runs already recorded are not read again: their annotations are not downloaded a second time.
  const notes = () => seen.filter(([, p]) => p.endsWith('/annotations')).length; const before = notes();
  const again = await provider.getCheckRuns(sha, { known: new Set(['11', '12']) });
  assert.equal(notes(), before, 'no annotations are downloaded for runs already recorded');
  assert.deepEqual(again.map((r) => r.id).slice(0, 2), ['11', '12']); assert.match(again[0].text, /not ok 2 - sums the totals/, 'the summary is still there');
});

test('a passing run on another pull request, or on an older commit, does not close a failure', (t) => {
  const { ctx } = setup(t); const SHA3 = 'c'.repeat(40);
  ctx.store.transact((d) => { d.prs.A = { key: 'A', route: 'main', items: ['T1'], state: 'open' }; d.prs.B = { key: 'B', route: 'main', items: ['T2'], state: 'open' }; });
  const fail = (id) => [{ id, name: 'unit', status: 'completed', conclusion: 'failure', text: 'not ok 1 - totals' }];
  const pass = (id) => [{ id, name: 'unit', status: 'completed', conclusion: 'success' }];
  record(ctx, SHA1, pass('a0'), ['unit'], 'A'); record(ctx, SHA2, fail('a1'), ['unit'], 'A');
  assert.deepEqual([...ciHeld(ctx.state)], ['T1']);
  // Pull request B fails and then passes the job of the same name: its own record, which its own pass closes.
  record(ctx, SHA3, fail('b0'), ['unit'], 'B');
  const a = () => failures(ctx).find((f) => f.pr === 'A'); const b = () => failures(ctx).find((f) => f.pr === 'B');
  assert.notEqual(b().id, a().id, 'one record per pull request'); assert.notEqual(a().status, 'escalated', 'B failing is not A failing again');
  assert.equal(b().task, a().task, 'the same failing test shares one corrective task while it is open');
  record(ctx, SHA3, pass('b1'), ['unit'], 'B');
  assert.equal(b().status, 'resolved'); assert.notEqual(a().status, 'resolved', 'a pass on another pull request does not close A\'s failure');
  assert.deepEqual([...ciHeld(ctx.state)], ['T1'], 'and A stays held');
  record(ctx, SHA1, pass('a2'), ['unit'], 'A'); assert.notEqual(a().status, 'resolved', 'a pass on a commit from before the failing one does not close it');
  record(ctx, SHA2, pass('a3'), ['unit'], 'A');
  assert.equal(a().status, 'resolved'); assert.deepEqual(a().resolvedBy, { sha: SHA2, run: 'a3' }); assert.equal(ciHeld(ctx.state).size, 0);
});

test('the required checks are read again once the cached answer is more than an hour old', async (t) => {
  const { ctx, later } = setup(t); let calls = 0;
  const provider = { getCheckRuns: async () => [], getPolicies: async () => { calls += 1; return { known: true, requiredChecks: ['unit'] }; } };
  const read = () => followChecks(ctx, provider, { id: 'main', target: 'main' }, 'k', { headSha: SHA1 });
  await read(); assert.equal(calls, 1);
  later(30 * 60); await read(); assert.equal(calls, 1, 'within the hour the cached answer is used');
  later(31 * 60); await read(); assert.equal(calls, 2, 'a read more than an hour after the fetch asks the provider again');
  later(10 * 60); await read(); assert.equal(calls, 2);
  assert.deepEqual(ctx.state.meta.ci.policy.main.checks, ['unit']);
});

test('polls without a new run write nothing, and a new run writes only its own record', async (t) => {
  const { ctx, later } = setup(t);
  const runs = Array.from({ length: 150 }, (_, i) => ({ id: `r${i}`, name: `job-${i}`, status: 'completed', conclusion: 'cancelled', text: `The operation was canceled. ${'x'.repeat(2500)}` }));
  let current = runs; const provider = { getCheckRuns: async () => current, getPolicies: async () => ({ known: true, requiredChecks: [] }) };
  const read = () => followChecks(ctx, provider, { id: 'main', target: 'main' }, 'k', { headSha: SHA1 });
  await read(); assert.equal(openCiFailures(ctx.state).length, 150);
  const before = journalSize(ctx);
  for (let i = 0; i < 10; i++) { later(20); await read(); }
  assert.equal(journalSize(ctx) - before, 0, 'ten polls with no new run add nothing to the journal');
  const one = journalSize(ctx); current = [...runs.slice(1), { ...runs[0], id: 'r0-again' }];
  later(20); await read();
  const grew = journalSize(ctx) - one; assert.ok(grew > 0 && grew < 16_000, `a new run of one job wrote ${grew} bytes, with 150 open records`);
});

test('failure records of an earlier version, kept in meta.ci, still load and move to their own collection', (t) => {
  const { ctx } = setup(t); const at = new Date().toISOString();
  const old = { id: 'CIF-1', signature: 'old', job: 'unit', test: null, class: 'code', permanent: false, reason: 'r', conclusion: 'failure', text: '', status: 'task', required: true, items: ['T1'], route: 'main', pr: 'k', rechecks: 0, checkedAt: at, firstSeen: at, occurrences: [{ sha: SHA1, run: 'old-1', conclusion: 'failure', url: null, at, pr: 'k' }] };
  ctx.store.transact((d) => { d.meta.ci = { seq: 1, failures: { 'CIF-1': old }, policy: {} }; });
  assert.deepEqual([...ciHeld(ctx.state)], ['T1']); assert.equal(ciView(ctx.state).open, 1);
  record(ctx, SHA1, [{ id: 'new-1', name: 'lint', status: 'completed', conclusion: 'failure', text: 'not ok 1 - style' }]);
  assert.equal(ctx.state.meta.ci.failures, undefined, 'moved out of meta.ci'); assert.equal(ctx.state.ciFailures['CIF-1'].job, 'unit'); assert.equal(ctx.state.ciFailures['CIF-2'].job, 'lint', 'the numbering goes on');
  record(ctx, SHA1, [{ id: 'pass-1', name: 'unit', status: 'completed', conclusion: 'success' }]);
  assert.equal(ctx.state.ciFailures['CIF-1'].status, 'resolved');
});

for (const how of ['close', 'merge']) {
  test(`open CI failures close, without being marked fixed, when their pull request is ${how === 'close' ? 'closed' : 'merged'}`, async (t) => {
    const { ctx, people, host, later } = setup(t); start(ctx, [task('T1')]); await drive(ctx);
    const sha = await head(host); people.requireChecks(['build']);
    people.checkRuns(sha, [{ id: 'b1', name: 'build', conclusion: 'startup_failure' }]);
    later(); await deliverOnce(ctx);
    let f = failures(ctx)[0]; assert.equal(f.status, 'escalated'); const blocker = f.blocker;
    assert.equal(ctx.state.blockers[blocker].status, 'open'); assert.deepEqual([...ciHeld(ctx.state)], ['T1']);
    if (how === 'close') people.close('1'); else people.merge('1');
    later(); await deliverOnce(ctx);
    f = failures(ctx)[0]; assert.equal(f.status, 'closed'); assert.match(f.closedReason, how === 'close' ? /closed without a merge/ : /merged/);
    assert.equal(f.resolvedBy, undefined, 'never marked fixed without a passing run');
    assert.equal(ciHeld(ctx.state).size, 0, 'its hold is released'); assert.equal(ctx.state.blockers[blocker].status, 'resolved'); assert.match(ctx.state.blockers[blocker].resolution, /without a passing run/);
  });
}

test('records of closed pull requests are closed and pruned, and runs already recorded are passed to the provider as known', async (t) => {
  const { ctx } = setup(t); const at = new Date().toISOString();
  ctx.store.transact((d) => {
    d.prs.old = { key: 'old', route: 'main', items: ['T9'], state: 'closed' };
    d.meta.ci = { seq: 250, policy: {}, failures: Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`CIF-${i + 1}`, { id: `CIF-${i + 1}`, signature: `s${i}`, job: `job-${i}`, class: 'infrastructure', conclusion: 'cancelled', status: 'rechecking', required: true, items: ['T9'], route: 'main', pr: 'old', rechecks: 0, checkedAt: at, occurrences: [{ sha: SHA1, run: `old-${i}`, at, pr: 'old' }] }])) };
  });
  assert.ok(ciHeld(ctx.state).has('T9'));
  record(ctx, SHA2, []);
  const all = failures(ctx); assert.ok(all.length <= 200, `${all.length} records kept`);
  assert.equal(openCiFailures(ctx.state).length, 0); assert.equal(ciHeld(ctx.state).size, 0);
  assert.ok(all.every((f) => f.status === 'closed' && /closed without a merge/.test(f.closedReason)));
  let asked = null; const provider = { getCheckRuns: async (sha, opts) => { asked = opts?.known; return [{ id: 'k1', name: 'unit', status: 'completed', conclusion: 'failure', text: 'not ok 1 - a' }]; } };
  const read = () => followChecks(ctx, provider, { id: 'main', target: 'main' }, 'k', { headSha: SHA1 });
  await read(); assert.ok(asked instanceof Set && !asked.has('k1'));
  await read(); assert.ok(asked.has('k1'), 'the run recorded before is passed as known');
});
