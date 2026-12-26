// Review responsibilities, the blocker taxonomy and progress states.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeProject, start, drive, defaults, task, write } from './helpers.mjs';
import { RESPONSIBILITIES, findingsOf, responsibilityOf, reviewsOf } from '../src/lib/review.mjs';
import { addBlocker, blockerClass, blockerView, classifyFailure, openBlockers } from '../src/lib/blockers.mjs';
import { overview, progress } from '../src/lib/report.mjs';
import { applyPlan } from '../src/lib/plan.mjs';

const finding = (extra = {}) => ({ severity: 'high', category: 'correctness', title: 'The name is wrong', file: 'src/t1.mjs', line: 1, requirement: '', expected: 'the name', actual: 'something else', evidence: 'src/t1.mjs:1', correction: 'Return the name', tests: [], ...extra });
const responsibilities = (ctx, id = 'T1') => reviewsOf(ctx.state, ctx.state.items[id]).map((r) => r.responsibility);

test('each of five review cycles carries its own responsibility, R1 to R5, stated on the review record', async (t) => {
  const { ctx } = makeProject(t, { settings: { review: { minReviews: 5 } } }) /* the five standard cycles */; start(ctx, [task('T1')]);
  await drive(ctx);
  assert.deepEqual(responsibilities(ctx), ['R1', 'R2', 'R3', 'R4', 'R5']);
  for (const r of reviewsOf(ctx.state, ctx.state.items.T1)) assert.ok(r.focus.startsWith(`${r.responsibility} ${RESPONSIBILITIES[r.responsibility]}`), r.focus);
});

test('with three review cycles the sequence is R1, R3, R5: security is never dropped, and nothing is lost', async (t) => {
  // R2 is merged into the first cycle and R4 into the security cycle, so every responsibility still has a cycle.
  assert.deepEqual([1, 2, 3].map((c) => responsibilityOf(c, 3).covers), [['R1', 'R2'], ['R3', 'R4'], ['R5']]);
  assert.deepEqual([1, 2, 3, 4].map((c) => responsibilityOf(c, 4).responsibility), ['R1', 'R3', 'R4', 'R5']);
  assert.equal(responsibilityOf(4, 3).responsibility, 'R5', 'an extra cycle before an escalation repeats the final responsibility');
  assert.deepEqual(responsibilityOf(1, 1).covers, ['R1', 'R2', 'R3', 'R4', 'R5']);
  const { ctx } = makeProject(t, { settings: { review: { cycles: 3 } } }); start(ctx, [task('T1')]);
  await drive(ctx);
  assert.deepEqual(responsibilities(ctx), ['R1', 'R3', 'R5']);
  assert.deepEqual(reviewsOf(ctx.state, ctx.state.items.T1).map((r) => r.covers), [['R1', 'R2'], ['R3', 'R4'], ['R5']]);
});

test('a review after a fix keeps its changed-file scope, states its responsibility, and each finding keeps the one that raised it', async (t) => {
  const { ctx } = makeProject(t, { settings: { review: { minReviews: 5 } } }) /* the five standard cycles */; start(ctx, [task('T1')]);
  let n = 0;
  await drive(ctx, {
    reviewer(a) { const r = defaults.reviewer(a); if (a.w.cycle === 1) { r.verdict = 'changes_requested'; r.findings = [finding()]; } return r; },
    fixer(a) { write(a.dir, 'src/t1.mjs', `export const t1 = () => 't1'; // fix ${++n}\n`); return defaults.fixer(a); },
  });
  const reviews = reviewsOf(ctx.state, ctx.state.items.T1); const second = reviews[1];
  assert.equal(second.mode, 'delta'); assert.deepEqual(second.files, ['src/t1.mjs'], 'only what changed since the last review');
  assert.equal(second.responsibility, 'R2'); assert.match(second.focus, /^R2 architecture and code quality/);
  const [f] = findingsOf(ctx.state, ctx.state.items.T1);
  assert.equal(f.responsibility, 'R1'); assert.equal(f.status, 'VERIFIED');
  assert.deepEqual(reviews.map((r) => r.responsibility), ['R1', 'R2', 'R3', 'R4', 'R5']);
});

test('the security cycle of a high-risk task uses the security reviewer; a task about concurrency gets the performance reviewer', async (t) => {
  const { ctx } = makeProject(t, { settings: { review: { minReviews: 5 } } }) /* the five standard cycles */; start(ctx, [task('T1', { risk: 'high' }), task('T2', { title: 'Handle concurrent updates of an order' }), task('T3')]);
  const seen = {};
  await drive(ctx, { reviewer(a) { (seen[a.item.id] ??= {})[a.w.cycle] = a.w.agent; return defaults.reviewer(a); } });
  assert.equal(seen.T1[1], 'code-reviewer'); assert.equal(seen.T1[3], 'security-reviewer', JSON.stringify(seen.T1));
  assert.equal(seen.T2[4], 'performance-reviewer', JSON.stringify(seen.T2)); assert.notEqual(seen.T2[3], 'security-reviewer');
  assert.ok(!Object.values(seen.T3).some((a) => ['security-reviewer', 'performance-reviewer'].includes(a)), JSON.stringify(seen.T3));
  const r3 = reviewsOf(ctx.state, ctx.state.items.T1).find((r) => r.cycle === 3); assert.equal(r3.responsibility, 'R3');
});

test('blocker kinds of earlier versions map to the classes when read, and old records get the new fields', async (t) => {
  assert.equal(blockerClass({ kind: 'technical' }), 'technical');
  assert.equal(blockerClass({ kind: 'decision' }), 'approval');
  assert.equal(blockerClass({ kind: 'security' }), 'security');
  assert.equal(blockerClass({ kind: 'external', source: 'gate' }), 'approval');
  assert.equal(blockerClass({ kind: 'external', source: 'workspace' }), 'environment');
  assert.equal(blockerClass({ kind: 'external', source: 'delivery' }), 'external');
  assert.equal(blockerClass({ kind: 'something new' }), 'technical');
  assert.equal(blockerClass({ kind: 'technical', class: 'resource' }), 'resource');
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  // A record as an earlier version wrote it: plain options, no class, cause, choices or risk level.
  const old = { id: 'B-9', item: 'T1', kind: 'decision', title: 'Which database?', evidence: '', source: 'coordinator', options: ['PostgreSQL', 'SQLite'], recommended: 'PostgreSQL', findings: [], codes: [], affects: [], status: 'open', at: new Date(ctx.now()).toISOString(), history: [] };
  const v = blockerView(ctx, old);
  assert.equal(v.class, 'approval'); assert.equal(v.rootCause, 'Which database?'); assert.equal(v.owner, 'user'); assert.equal(v.risk, 'low');
  assert.deepEqual(v.choices, [{ option: 'PostgreSQL', pros: [], cons: [] }, { option: 'SQLite', pros: [], cons: [] }]); assert.deepEqual(v.options, ['PostgreSQL', 'SQLite']);
});

test('a blocker records the tasks that wait for it and the tasks that can go on without it', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] }), task('T3', { dependsOn: ['T2'] }), task('T4')]);
  const b = ctx.store.transact((d, emit) => addBlocker(ctx, d, emit, { item: 'T1', kind: 'external', title: 'The payment sandbox refuses every call', evidence: 'HTTP 503 from the sandbox', options: ['Wait for the provider', { option: 'Use a recorded response', pros: ['Work goes on'], cons: 'Not the real service' }], recommended: 'Wait for the provider', owner: 'external:the payment provider' }));
  assert.equal(b.class, 'external'); assert.deepEqual(b.affected, ['T1', 'T2', 'T3']); assert.deepEqual(b.alternatives, ['T4']); assert.deepEqual(b.affects, ['T2', 'T3'], 'the earlier field keeps its meaning');
  assert.deepEqual(b.options, ['Wait for the provider', 'Use a recorded response'], 'the terminal and the dashboard keep plain texts');
  assert.deepEqual(b.choices[1], { option: 'Use a recorded response', pros: ['Work goes on'], cons: ['Not the real service'] });
  assert.equal(b.owner, 'external:the payment provider'); assert.equal(b.risk, 'medium'); assert.equal(b.rootCause, b.title);
  const shown = overview(ctx).blockers.find((x) => x.id === b.id);
  for (const k of ['class', 'rootCause', 'evidence', 'choices', 'recommended', 'owner', 'affected', 'alternatives', 'risk']) assert.ok(k in shown, k);
  assert.deepEqual(shown.alternatives, ['T4']);
});

test('failure messages are classified where it is obvious', () => {
  const cases = {
    'spawn pnpm ENOENT': 'environment', 'bash: docker: command not found': 'environment', "'make' is not recognized as an internal or external command": 'environment',
    'Request failed with status code 401': 'authentication', '403 Forbidden': 'authentication', 'Permission denied (publickey).': 'authentication',
    'connect ECONNREFUSED 127.0.0.1:5432': 'external', 'HTTP 503 Service Unavailable': 'external', 'The request timed out': 'external',
    'EMFILE: too many open files': 'resource', 'ENOSPC: no space left on device': 'resource', 'JavaScript heap out of memory': 'resource',
    'expected 2 but got 3': null, 'The page loads in 500 ms': null, '': null,
  };
  for (const [text, cls] of Object.entries(cases)) assert.equal(classifyFailure(text), cls, text);
});

test('a permanent failure blocks the task at once; another kind of failure is retried before it blocks', async (t) => {
  let calls = 0;
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  await drive(ctx, { builder: () => { calls += 1; return { status: 'failed', summary: 'npm test could not run', blockers: ['bash: pnpm: command not found'] }; } }, { rounds: 10 });
  assert.equal(calls, 1, 'not retried');
  const [b] = openBlockers(ctx.state); assert.equal(b.class, 'environment'); assert.equal(b.owner, 'user'); assert.match(b.rootCause, /missing on this machine/);
  let again = 0;
  const p = makeProject(t); start(p.ctx, [task('T1')]);
  await drive(p.ctx, { builder: () => { again += 1; return { status: 'failed', summary: 'The new test still fails: expected 2, got 3' }; } }, { rounds: 10 });
  assert.equal(again, 3, 'retried until the third failure'); assert.equal(openBlockers(p.ctx.state)[0].class, 'technical');
});

test('progress distinguishes the states of the work, never counts deferred or held tasks as done, and keeps its earlier fields', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1'), task('T2'), task('T3', { deferred: true }), task('T4', { dependsOn: ['T5'] }), task('T5')]);
  ctx.store.transact((d) => { d.items.T2.hold = { kind: 'on_hold', reason: 'later', at: new Date(ctx.now()).toISOString() }; });
  await drive(ctx, { builder(a) { return a.item.id === 'T5' ? { status: 'blocked', summary: 'The registry refuses the token', blockers: ['HTTP 401 Unauthorized from the package registry'] } : defaults.builder(a); } });
  let p = progress(ctx); const s = p.states;
  for (const k of ['total', 'verified', 'percent', 'active', 'fixing', 'testing', 'ready', 'waiting', 'blocked', 'failed', 'deferred', 'committed', 'verifiedCommits', 'acceptance', 'finished']) assert.ok(k in p, k);
  assert.equal(p.total, 4); assert.equal(p.deferred, 1); assert.equal(p.verified, 1);
  assert.deepEqual({ implemented: s.implemented, onHold: s.onHold, planned: s.planned, blocked: s.blocked, running: s.running }, { implemented: 1, onHold: 1, planned: 1, blocked: 1, running: 0 });
  assert.equal(['planned', 'ready', 'running', 'stalled', 'inReview', 'testing', 'blocked', 'onHold', 'failed', 'implemented'].reduce((n, k) => n + s[k], 0), p.total, 'every task in exactly one state');
  assert.equal(s.committed, 1); assert.equal(s.merged, 0); assert.equal(s.prPending, 0);
  assert.equal(s.accepted, null, 'no acceptance gate, so nothing to count'); assert.equal(s.deploymentVerified, null, 'no evidence of a deployment');
  assert.equal(openBlockers(ctx.state).find((b) => b.item === 'T5').class, 'authentication');
  assert.deepEqual(p.scopeChanges, { since: p.scopeChanges.since, approval: p.scopeChanges.approval, added: 0, removed: 0, changed: 0, ids: { added: [], removed: [], changed: [] } });

  // Held after it was verified: not done while the hold lasts.
  ctx.store.transact((d) => { d.items.T1.hold = { kind: 'on_hold', reason: 'wait', at: new Date(ctx.now()).toISOString() }; });
  p = progress(ctx); assert.equal(p.verified, 0); assert.equal(p.states.onHold, 2); assert.equal(p.states.implemented, 0); assert.equal(p.blocked, 3);
  ctx.store.transact((d) => { d.items.T1.hold = null; });

  // A worker without recent activity is not projected as running, but it stays on record.
  const old = new Date(ctx.now() - 6 * 3_600_000).toISOString();
  ctx.store.transact((d) => { d.items.T4.dependsOn = []; d.items.T4.impl = 'in_progress'; d.workers['W-900'] = { id: 'W-900', role: 'builder', agent: 'builder', item: 'T4', status: 'running', createdAt: old, startedAt: old, lastSeen: old }; });
  p = progress(ctx); assert.equal(p.states.stalled, 1); assert.equal(p.states.running, 0);
  assert.equal(overview(ctx).workers.find((w) => w.id === 'W-900').status, 'no recent activity');
  ctx.store.transact((d) => { d.workers['W-900'].lastSeen = new Date(ctx.now()).toISOString(); });
  p = progress(ctx); assert.equal(p.states.running, 1); assert.equal(p.states.stalled, 0);

  // New work after the scope approval is counted as a scope change.
  ctx.store.transact((d) => { applyPlan(d, { items: [task('T6')] }); });
  p = progress(ctx); assert.equal(p.scopeChanges.added, 1); assert.deepEqual(p.scopeChanges.ids.added, ['T6']);
});
