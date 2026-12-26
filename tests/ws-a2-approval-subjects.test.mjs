// WS-A2, T2-a and T2: an approval counts only for the subject it was asked for (DP-027).
import test from 'node:test';
import assert from 'node:assert/strict';
import { approveAll, drive, makeProject, start, task } from './helpers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { acceptPlan } from '../src/lib/bootstrap.mjs';
import { clearGate, requestGate } from '../src/lib/blockers.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';

const typed = (ctx, id) => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-prompt', text: `approve ${id}` }));
const gateRequests = (d, gate) => Object.values(d.approvals).filter((a) => a.kind === 'gate' && a.gate === gate);
const replan = (ctx, items) => ctx.store.transact((d, emit) => acceptPlan(ctx, d, emit, { items }, [], { strict: false }));

test('T2-a: the stale request of a renamed infrastructure gate clears nothing and records why (addendum-7 q2)', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Vercel Blob cache' }] })]);
  await drive(ctx, {}, { rounds: 6 });
  const stale = gateRequests(ctx.state, 'T1-G1').find((a) => a.status === 'pending');
  assert.ok(stale, 'the gate was asked about');
  replan(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Upstash Redis' }] })]);
  typed(ctx, stale.id); await advance(ctx);
  const d = ctx.state; const g = d.items.T1.gates[0];
  assert.equal(g.title, 'Provision Upstash Redis');
  assert.equal(g.status, 'open', 'an approval of "Provision Vercel Blob cache" does not clear "Provision Upstash Redis"');
  assert.match(d.approvals[stale.id].problem ?? '', /T1-G1/, 'the stale approval records why it cleared nothing');
});

test('T2-a: an approval clears only the gate it was asked for, and only once it is approved', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'A queue exists' }, { kind: 'external', title: 'The partner enables the API' }] })]);
  const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1'));
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G1', { approval: a.id, evidence: 'pending' })), /T1-G1/, 'a pending approval clears nothing');
  typed(ctx, a.id);
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G2', { approval: a.id, evidence: `Approved by the user in ${a.id}` })), /T1-G2/, 'the approval of T1-G1 does not clear T1-G2');
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G2', { approval: 'A-999', evidence: 'made up' })), /T1-G2/, 'an approval that does not exist clears nothing');
  assert.equal(ctx.state.items.T1.gates[1].status, 'open');
});

test('T2-a: a matching approval still clears an infrastructure gate, and evidence alone still clears it without one', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'A queue exists' }, { kind: 'live-integration', title: 'Runs against staging' }] })]);
  await drive(ctx, {}, { rounds: 6 });
  approveAll(ctx); await advance(ctx);
  assert.equal(ctx.state.items.T1.gates[0].status, 'cleared', JSON.stringify(gateRequests(ctx.state, 'T1-G1')));
  ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G2', { evidence: 'staging run 42 passed' }));
  assert.equal(ctx.state.items.T1.gates[1].status, 'cleared');
});

test('T2-a: a security gate still needs the user, also with a stale approval', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'security-approval', title: 'Security approves the token store' }] })]);
  const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1'));
  replan(ctx, [task('T1', { gates: [{ kind: 'security-approval', title: 'Security approves the key vault' }] })]);
  typed(ctx, a.id);
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G1', { evidence: 'looks fine' })), /only be cleared by the user/);
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G1', { approval: a.id, evidence: `Approved by the user in ${a.id}` })), /T1-G1/);
  assert.equal(ctx.state.items.T1.gates[0].status, 'open');
});
