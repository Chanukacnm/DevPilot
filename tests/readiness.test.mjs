// Deployment readiness: each state advances only on recorded evidence, and progress by phase counts each task once.
// Provider data is written into the state as delivery records it; nothing here reaches a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { drive, makeProject, start, task } from './helpers.mjs';
import { checkDeployment, phaseProgress, readinessRecord, readinessText, requestDeploymentApproval } from '../src/lib/readiness.mjs';
import { requestApproval, resolveApproval } from '../src/lib/approvals.mjs';
import { finalReport, overview } from '../src/lib/report.mjs';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const status = (rec) => Object.fromEntries(rec.states.map((s) => [s.id, s.status]));
const release = (ready) => ({ ready, met: ready ? 5 : 4, of: 5, conditions: ready ? [] : [{ id: 'blockers', met: false, text: '1 open blocker(s)' }] });
const fake = (provider, readiness = {}) => ({ config: { delivery: { provider, authorized: true }, readiness }, now: () => Date.now() });

/** One task with what a real provider reported for its pull request. */
function state({ delivery = 'pr_open', checks = 'pending', review = 'pending', prState = 'open', evidence = true } = {}) {
  const item = { id: 'T1', impl: 'implemented', verification: 'verified', delivery, gates: [], history: [] };
  return {
    items: { T1: item }, approvals: {}, meta: {}, findings: {}, blockers: {},
    evidence: evidence ? { 'E-1': { id: 'E-1', n: 1, unit: 'tests/t1.test.mjs', status: 'PASSED', state: 'PASSED', purpose: 'task' }, 'E-2': { id: 'E-2', n: 2, unit: 'tests/t1.test.mjs', status: 'PASSED', state: 'PASSED', purpose: 'delivery' } } : {},
    prs: { 'main-1': { key: 'main-1', id: '7', route: 'main', target: 'main', items: ['T1'], state: prState, checks, review, createdAt: '2026-12-01T10:00:00.000Z', checkedAt: '2026-12-01T11:00:00.000Z', ...(prState === 'merged' ? { mergedAt: '2026-12-02T10:00:00.000Z', confirmedIn: SHA } : {}) } },
  };
}
const rowsOf = (d) => Object.values(d.items).map((item) => ({ item, e: { group: item.delivery === 'merged' ? 'completed' : 'verified', key: item.delivery } }));
const record = (ctx, d, ready = true) => readinessRecord(ctx, d, { rows: rowsOf(d), release: release(ready) });

test('nothing is reached without evidence, and provider states stay unknown without a real provider', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const before = overview(ctx).readiness;
  assert.equal(before.current, null); assert.equal(before.scope.tasks, 1);
  for (const s of before.states) assert.notEqual(s.status, 'reached', `${s.id} without evidence`);
  assert.match(before.states.find((s) => s.id === 'locally-verified').reason, /no passing test run is recorded/);
  await drive(ctx);
  const after = overview(ctx).readiness; const st = status(after);
  assert.equal(st['locally-implemented'], 'reached'); assert.equal(st['locally-verified'], 'reached');
  assert.match(after.states.find((s) => s.id === 'locally-verified').evidence.join(' '), /latest recorded run passed: .*\(E-\d+\)/);
  for (const id of ['ci-verified', 'pr-approved', 'merged']) { assert.equal(st[id], 'unknown', id); assert.match(after.states.find((s) => s.id === id).reason, /no pull request provider is configured/); }
  for (const id of ['release-prepared', 'deployment-ready', 'deployment-authorized', 'deployed', 'deployment-verified']) assert.notEqual(st[id], 'reached', id);
  assert.match(after.states.find((s) => s.id === 'release-prepared').reason, /merge is not confirmed from pull request data/);
  assert.match(after.states.find((s) => s.id === 'deployed').reason, /never inferred: configure readiness\.deployedCommand/);
  // The report and the status data carry the same record.
  const report = finalReport(ctx); assert.match(report, /## Deployment readiness/); assert.match(report, /\[x\] Locally verified/); assert.match(report, /\[\?\] CI verified \(unknown\)/); assert.match(report, /Progress by phase/);
});

test('a pull request closed without a merge never counts for CI verified or PR approved', () => {
  const gh = fake('github');
  // The task's open pull request fails its checks; an older attempt, closed unmerged but created later, had passed.
  const d = state({ checks: 'failed', review: 'pending' });
  d.prs['main-2'] = { ...d.prs['main-1'], key: 'main-2', id: '8', state: 'closed', checks: 'passed', review: 'approved', createdAt: '2026-12-01T12:00:00.000Z' };
  const rec = record(gh, d); const st = status(rec);
  assert.equal(st['ci-verified'], 'not-reached', 'the open pull request decides, not the closed one'); assert.match(rec.states.find((s) => s.id === 'ci-verified').evidence.join(' '), /#7 checks failed/);
  assert.equal(st['pr-approved'], 'not-reached');
  // Only a closed, unmerged pull request: the task is not in a pull request at all.
  const only = state({ checks: 'passed', review: 'approved', prState: 'closed' }); const r2 = record(gh, only);
  assert.equal(status(r2)['ci-verified'], 'not-reached'); assert.match(r2.states.find((s) => s.id === 'ci-verified').reason, /not in a pull request: T1/);
  assert.equal(status(r2)['pr-approved'], 'not-reached');
  // A merged pull request still counts.
  assert.equal(status(record(gh, state({ delivery: 'merged', prState: 'merged', checks: 'passed', review: 'approved' })))['ci-verified'], 'reached');
});

test('CI, review and merge advance only on what a real provider reported', () => {
  const sim = state({ checks: 'passed', review: 'approved' });
  assert.match(record(fake('simulated'), sim).states.find((s) => s.id === 'ci-verified').reason, /simulated provider is not a real service/);
  assert.equal(status(record(fake('simulated'), sim))['ci-verified'], 'unknown');
  const gh = fake('github');
  assert.equal(status(record(gh, state()))['ci-verified'], 'not-reached', 'pending checks');
  assert.equal(status(record(gh, state({ checks: 'none' })))['ci-verified'], 'not-reached', 'no checks reported is no CI');
  assert.equal(status(record(gh, state({ checks: 'unknown' })))['ci-verified'], 'unknown', 'checks that could not be read');
  const passed = record(gh, state({ checks: 'passed' })); assert.equal(status(passed)['ci-verified'], 'reached'); assert.match(passed.states.find((s) => s.id === 'ci-verified').evidence[0], /#7 checks passed, read from github/);
  assert.equal(status(passed)['pr-approved'], 'not-reached'); assert.equal(passed.current, 'ci-verified');
  // Without a pull request for a task, nothing about CI is claimed.
  const lone = state({ checks: 'passed' }); lone.prs = {}; assert.match(record(gh, lone).states.find((s) => s.id === 'ci-verified').reason, /not in a pull request: T1/);
  // Merged, release prepared and deployment ready, with the commit the provider's merge was confirmed in.
  const merged = record(gh, state({ delivery: 'merged', prState: 'merged', checks: 'passed', review: 'approved' }));
  assert.deepEqual(merged.target, { commit: SHA, branch: 'main', pr: '#7' }); assert.equal(merged.current, 'deployment-ready');
  assert.equal(status(record(gh, state({ delivery: 'merged', prState: 'merged', checks: 'passed', review: 'approved' }), false))['release-prepared'], 'not-reached');
});

test('a deployment is authorized only by an approval the user typed, for exactly the merged commit', () => {
  const ctx = fake('github'); const d = state({ delivery: 'merged', prState: 'merged', checks: 'passed', review: 'approved' }); const emit = () => true;
  const notReady = state({ checks: 'passed' }); assert.throws(() => requestDeploymentApproval(ctx, notReady, emit, record(ctx, notReady)), /Deployment is not ready/);
  const a = requestDeploymentApproval(ctx, d, emit, record(ctx, d)); assert.equal(a.kind, 'deployment'); assert.equal(a.items.commit, SHA);
  // An agent, or a dialog an agent put together, cannot answer it.
  for (const source of ['agent', 'user-question', 'hook']) assert.throws(() => resolveApproval(ctx, d, emit, a.id, 'approved', { source, text: `approve ${a.id}` }), /typing "approve A-\d+"|Only the user/);
  assert.equal(d.approvals[a.id].status, 'pending');
  // A record that claims an approval without the user's typed words is not counted either.
  d.approvals[a.id] = { ...a, status: 'approved', evidence: { source: 'agent' }, closedAt: '2026-12-03T10:00:00.000Z' };
  let rec = record(ctx, d); assert.equal(status(rec)['deployment-authorized'], 'not-reached'); assert.match(rec.states.find((s) => s.id === 'deployment-authorized').reason, /not counted: it was not typed by the user/);
  d.approvals[a.id] = { ...a }; resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` });
  rec = record(ctx, d); assert.equal(status(rec)['deployment-authorized'], 'reached'); assert.equal(rec.current, 'deployment-authorized');
  // A newer merge needs a new authorization.
  d.prs['main-1'].confirmedIn = 'ffff0000ffff0000ffff0000ffff0000ffff0000'; rec = record(ctx, d);
  assert.equal(status(rec)['deployment-authorized'], 'not-reached'); assert.match(rec.states.find((s) => s.id === 'deployment-authorized').reason, /authorized a1b2c3d4e5f6, not the commit/);
  // Another kind of approval never counts as one.
  const other = requestApproval(ctx, d, emit, { kind: 'gate', title: 'Deploy?', binding: 'x' }); resolveApproval(ctx, d, emit, other.id, 'approved', { source: 'user-question', text: 'yes' });
  assert.equal(status(record(ctx, d))['deployment-authorized'], 'not-reached');
});

test('"deployed" and "deployment verified" come only from the configured commands, and only for the authorized commit', async (t) => {
  const show = "console.log('version ' + (process.env.SHOW_COMMIT === '1' ? process.env.DEVPILOT_EXPECTED_COMMIT.slice(0, 9) : 'unknown'))";
  const p = makeProject(t, { settings: { readiness: { deployedCommand: ['node', '-e', show], verifyCommand: ['node', '-e', 'process.exit(Number(process.env.SMOKE_EXIT ?? 0))'], timeoutSeconds: 60 } } });
  // The project as if its pull requests came from GitHub: only the provider name is read here, nothing is called.
  const ctx = Object.create(p.ctx, { config: { value: { ...p.ctx.config, delivery: { ...p.ctx.config.delivery, provider: 'github', authorized: true } } } });
  const d = state({ delivery: 'merged', prState: 'merged', checks: 'passed', review: 'approved' }); const emit = () => true;
  const a = requestDeploymentApproval(ctx, d, emit, record(ctx, d)); resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` });
  const withRecords = () => ({ ...d, meta: ctx.state.meta });
  await assert.rejects(checkDeployment(ctx, 'verified', record(ctx, withRecords())), /No deployment of a1b2c3d4e5f6 is recorded/);
  // Exit 0 is not enough: the output has to name the commit.
  delete process.env.SHOW_COMMIT; t.after(() => { delete process.env.SHOW_COMMIT; delete process.env.SMOKE_EXIT; });
  const first = await checkDeployment(ctx, 'deployed', record(ctx, withRecords())); assert.equal(first.ok, false); assert.match(first.why, /does not name the commit/);
  assert.equal(status(record(ctx, withRecords())).deployed, 'not-reached');
  process.env.SHOW_COMMIT = '1';
  const second = await checkDeployment(ctx, 'deployed', record(ctx, withRecords())); assert.equal(second.ok, true, second.why); assert.equal(second.commit, SHA);
  let rec = record(ctx, withRecords()); assert.equal(status(rec).deployed, 'reached'); assert.equal(status(rec)['deployment-verified'], 'not-reached');
  process.env.SMOKE_EXIT = '3'; const bad = await checkDeployment(ctx, 'verified', rec); assert.equal(bad.ok, false);
  assert.equal(status(record(ctx, withRecords()))['deployment-verified'], 'not-reached');
  process.env.SMOKE_EXIT = '0'; const good = await checkDeployment(ctx, 'verified', rec); assert.equal(good.ok, true, good.why);
  rec = record(ctx, withRecords()); assert.equal(rec.current, 'deployment-verified'); assert.match(readinessText(rec), /\[x\] Deployment verified: R-\d+: node -e/);
  // Without a command nothing is ever recorded.
  const none = fake('github'); await assert.rejects(checkDeployment({ ...none, root: ctx.root, store: ctx.store, state: ctx.state }, 'deployed', rec), /readiness\.deployedCommand is not set/);
});

test('progress per phase counts each task once; deferred, cancelled and on-hold tasks never count as done', () => {
  const done = (id, extra = {}) => ({ id, impl: 'implemented', verification: 'verified', delivery: 'merged', activation: 'not_applicable', gates: [], history: [], ...extra });
  const items = { T1: done('T1'), T2: done('T2', { hold: { kind: 'on_hold', reason: 'paused' } }), T3: done('T3'), T4: done('T4', { cancelled: true }), T5: { id: 'T5', impl: 'ready', verification: 'none', delivery: 'none', activation: 'not_applicable', gates: [{ kind: 'uat', title: 'UAT', status: 'open' }], history: [] } };
  const d = { items, approvals: {}, meta: {}, evidence: {}, prs: {} };
  const rows = [
    { item: items.T1, e: { group: 'completed' } }, { item: items.T1, e: { group: 'completed' } }, { item: items.T2, e: { group: 'blocked' } },
    { item: items.T3, e: { group: 'deferred' } }, { item: items.T4, e: { group: 'completed' } }, { item: items.T5, e: { group: 'ready' } },
  ];
  const p = phaseProgress(fake('none'), d, { rows }); const by = Object.fromEntries(p.phases.map((x) => [x.phase, x]));
  assert.equal(p.tasks, 3, 'T1 once, T2 on hold, T5; T3 deferred and T4 cancelled are outside'); assert.deepEqual(p.excluded, { deferred: 1, cancelled: 1 }); assert.equal(p.onHold, 1);
  assert.deepEqual([by.implementation.done, by.implementation.applies], [1, 3]); assert.deepEqual([by.delivery.done, by.delivery.applies], [1, 3]);
  assert.deepEqual([by['user acceptance'].done, by['user acceptance'].applies], [0, 1]); assert.equal(by.production.applies, 0);
  const rec = readinessRecord(fake('none'), d, { rows, release: release(true) });
  assert.equal(rec.scope.tasks, 3); assert.equal(status(rec)['locally-implemented'], 'not-reached'); assert.match(rec.states[0].reason, /on hold: T2/);
});
