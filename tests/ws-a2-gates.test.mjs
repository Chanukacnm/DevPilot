// WS-A2, T1: gates keep their identity, decision gates follow the decision they name, and a mandatory human gate is
// removed only by the user (DP-026, DP-031, DP-032).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeProject, start, task } from './helpers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { acceptPlan } from '../src/lib/bootstrap.mjs';
import * as blockers from '../src/lib/blockers.mjs';

const { addDecision, requestGate } = blockers;
// Added by T1; looked up when used, so that the tests run (and fail) on the code before it.
const requestGateRemoval = (...a) => blockers.requestGateRemoval(...a);
const repairGates = (...a) => blockers.repairGates(...a);
import { resolveApproval } from '../src/lib/approvals.mjs';
import { overview } from '../src/lib/report.mjs';
import { readiness } from '../src/lib/lifecycle.mjs';
import { notices } from '../src/lib/notify.mjs';

const answer = (ctx, id, note = '') => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-prompt', text: `approve ${id}${note ? ` ${note}` : ''}`, note }));
const pending = (ctx, kind) => Object.values(ctx.state.approvals).filter((a) => a.status === 'pending' && (!kind || a.kind === kind));
// The scope request is made on the engine's next step after a plan is accepted.
const approveScope = async (ctx) => { await advance(ctx); const asked = pending(ctx, 'scope'); assert.ok(asked.length, 'the changed plan asks for the scope'); for (const a of asked) answer(ctx, a.id); };
const replan = (ctx, items) => ctx.store.transact((d, emit) => acceptPlan(ctx, d, emit, { items }, [], { strict: false }));
const ask = (ctx, extra = {}) => ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { question: 'Which store keeps the sessions?', options: ['Upstash Redis', 'Vercel Blob'], recommended: 'Upstash Redis', ...extra }));
const ticks = async (ctx, n = 3) => { for (let i = 0; i < n; i++) await advance(ctx); };
const gate = (ctx, item, id) => ctx.state.items[item].gates.find((g) => g.id === id);

/** A project with T0 verified-free work and an answered decision D-1. */
async function decided(t) {
  const p = makeProject(t); start(p.ctx, [task('T0')]);
  const q = ask(p.ctx); answer(p.ctx, q.approval); await ticks(p.ctx, 1);
  assert.equal(p.ctx.state.decisions[q.id].status, 'approved');
  return { ...p, q };
}

test('T1: a later decision gate that names the answered decision clears it, and nothing is asked again (DP-026)', async (t) => {
  const { ctx, q } = await decided(t);
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Sessions use the store chosen', decision: q.id }] })]);
  await approveScope(ctx); await ticks(ctx);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'cleared');
  assert.deepEqual(pending(ctx, 'gate'), [], 'no gate approval for a decision that was answered');
});

test('T1: a decision gate named only in its title is repaired when it names exactly one answered decision, and asks nothing (DP-031)', async (t) => {
  const { ctx, q } = await decided(t);
  const out = replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: `Sessions use the store chosen in ${q.id}` }] })]);
  assert.equal(gate(ctx, 'T1', 'T1-G1').decision, q.id, 'the reference is filled in from the one decision the title names');
  assert.ok(out.warnings.some((w) => w.includes('T1-G1') && w.includes(q.id)), out.warnings.join('\n'));
  await approveScope(ctx); await ticks(ctx);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'cleared');
  assert.deepEqual(pending(ctx, 'gate'), []);
});

test('T1: a decision gate without a usable reference is refused, naming the gate', async (t) => {
  const { ctx, q } = await decided(t);
  const pendingQ = ask(ctx, { question: 'Which region hosts the data?', options: ['EU', 'US'], recommended: 'EU' });
  const refused = (gates, why) => assert.throws(() => replan(ctx, [task('T0'), task('T1', { gates })]), (e) => /T1-G1/.test(e.message) && why.test(e.message), why.source);
  refused([{ kind: 'decision', title: 'Wait for the storage decision' }], /names no decision/);
  refused([{ kind: 'decision', title: `Wait for ${pendingQ.id}` }], /not answered/);
  refused([{ kind: 'decision', title: `Wait for ${q.id} and ${pendingQ.id}` }], /more than one/);
  // A reference to a question not asked yet is accepted with a warning: the gate keeps the task waiting, named in one blocker.
  const later = replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Wait', decision: 'D-99' }] })]);
  assert.ok(later.warnings.some((w) => /T1-G1: waits for D-99, which has not been asked yet/.test(w)), later.warnings.join('\n'));
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'open');
  // An explicit reference to a question that is still open is fine: the gate waits for its answer.
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Wait for the region', decision: pendingQ.id }] })]);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'open');
});

test('T1: a changed decision reopens its gate once, with history, and the new answer clears it again', async (t) => {
  const { ctx, q } = await decided(t);
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Sessions use the store chosen', decision: q.id }] })]);
  await approveScope(ctx); await ticks(ctx);
  const again = ask(ctx, { supersedes: q.id }); await ticks(ctx, 1);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'cleared', 'the earlier answer holds while the question is asked again');
  answer(ctx, again.approval, 'Vercel Blob'); await ticks(ctx);
  const g = gate(ctx, 'T1', 'T1-G1');
  assert.equal(g.status, 'cleared'); assert.match(g.evidence, /Vercel Blob/);
  const reopened = (ctx.state.items.T1.gateHistory ?? []).filter((h) => h.id === 'T1-G1' && h.status === 'superseded');
  assert.equal(reopened.length, 1, JSON.stringify(ctx.state.items.T1.gateHistory));
  assert.match(reopened[0].evidence, /Upstash Redis/);
  await ticks(ctx); assert.equal((ctx.state.items.T1.gateHistory ?? []).length, 1, 'only once');
  assert.deepEqual(pending(ctx, 'gate'), []);
});

test('T1: gate IDs stay the same when the list is reordered, left out or repeated, and nothing is asked again (DP-032)', async (t) => {
  const { ctx } = makeProject(t);
  const g1 = { kind: 'infrastructure', title: 'A queue exists' }; const g2 = { kind: 'external', title: 'The partner enables the API' };
  start(ctx, [task('T1', { gates: [g1, g2] })]); await ticks(ctx);
  const asked = pending(ctx, 'gate').map((a) => a.id).sort();
  assert.equal(asked.length, 2);
  const before = ctx.state.items.T1.scope;
  replan(ctx, [task('T1', { gates: [g2, g1] })]);
  assert.deepEqual(ctx.state.items.T1.gates.map((g) => [g.id, g.title]), [['T1-G1', g1.title], ['T1-G2', g2.title]]);
  assert.equal(ctx.state.items.T1.scope, before, 'a reordered list is the same scope');
  replan(ctx, [task('T1')]); // no "gates" field, as in a plan file that leaves it out
  assert.equal(ctx.state.items.T1.gates.length, 2, 'a task that leaves gates out keeps them');
  replan(ctx, [task('T1', { gates: [g1, g2] })]); await ticks(ctx);
  assert.deepEqual(pending(ctx, 'gate').map((a) => a.id).sort(), asked, 'the same requests, none added');
  answer(ctx, asked.find((id) => ctx.state.approvals[id].gate === 'T1-G2')); await ticks(ctx);
  assert.equal(gate(ctx, 'T1', 'T1-G2').status, 'cleared');
});

test('T1: a gate left out of a plan goes to history; a new gate takes the next unused number', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'A queue exists' }, { kind: 'external', title: 'The partner enables the API' }] })]);
  replan(ctx, [task('T1', { gates: [{ kind: 'external', title: 'The partner enables the API' }] })]);
  const it = ctx.state.items.T1;
  assert.deepEqual(it.gates.map((g) => g.id), ['T1-G2']);
  const h = it.gateHistory.find((x) => x.id === 'T1-G1');
  assert.equal(h.status, 'obsolete'); assert.match(h.reason, /left out/); assert.ok(h.source);
  replan(ctx, [task('T1', { gates: [{ kind: 'external', title: 'The partner enables the API' }, { kind: 'qa', title: 'QA signs off' }] })]);
  assert.deepEqual(ctx.state.items.T1.gates.map((g) => g.id), ['T1-G2', 'T1-G3'], 'T1-G1 is not used again');
});

test('T1: a plan approval does not remove a mandatory human gate; only an approval that names it does', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'security-approval', title: 'Security approves the token store' }, { kind: 'infrastructure', title: 'A queue exists' }] })]);
  const out = replan(ctx, [task('T1', { gates: [] })]);
  await approveScope(ctx); await ticks(ctx);
  const it = ctx.state.items.T1;
  assert.deepEqual(it.gates.map((g) => [g.id, g.status]), [['T1-G1', 'open']], 'the security gate stays; the infrastructure gate goes');
  assert.ok(out.warnings.some((w) => /T1-G1/.test(w) && /gate remove T1-G1/.test(w)), out.warnings.join('\n'));
  const a = ctx.store.transact((d, emit) => requestGateRemoval(ctx, d, emit, 'T1-G1', { reason: 'The token store is no longer built' }));
  assert.equal(a.kind, 'gate-removal');
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-question', text: 'yes' })), /typing/);
  answer(ctx, a.id); await ticks(ctx, 1);
  assert.deepEqual(ctx.state.items.T1.gates, []);
  const h = ctx.state.items.T1.gateHistory.find((x) => x.id === 'T1-G1');
  assert.equal(h.status, 'obsolete'); assert.match(h.reason, /no longer built/); assert.match(h.source, new RegExp(a.id));
});

test('T1: an unrelated security gate on the same task still asks while the decision gate clears', async (t) => {
  const { ctx, q } = await decided(t);
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Store chosen', decision: q.id }, { kind: 'security-approval', title: 'Security approves the session design' }] })]);
  await approveScope(ctx); await ticks(ctx);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'cleared');
  assert.deepEqual(pending(ctx, 'gate').map((a) => a.gate), ['T1-G2']);
});

test('T1: the overview shows each gate with its state and the approval that answers it', async (t) => {
  const { ctx, q } = await decided(t);
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Store chosen', decision: q.id }, { kind: 'infrastructure', title: 'A queue exists' }] })]);
  await approveScope(ctx); await ticks(ctx);
  const req = pending(ctx, 'gate')[0];
  const row = overview(ctx).tasks.find((x) => x.id === 'T1');
  assert.deepEqual(row.gates, [
    { id: 'T1-G1', kind: 'decision', title: 'Store chosen', status: 'cleared', decision: q.approval, approval: q.approval },
    { id: 'T1-G2', kind: 'infrastructure', title: 'A queue exists', status: 'open', decision: null, approval: req.id },
  ]);
});

test('T1: a gate that names a decision not asked yet keeps the task blocked until that decision is asked and answered', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Provider chosen', decision: 'D-PAY' }] })]);
  await ticks(ctx);
  const why = () => readiness(ctx.state, ctx.state.items.T1).why;
  const repair = () => Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.item === 'T1' && /T1-G1 waits for D-PAY, which has not been asked/.test(b.title));
  assert.equal(readiness(ctx.state, ctx.state.items.T1).ready, false); assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'open');
  assert.equal(repair().length, 1, 'one blocker says what the gate waits for');
  assert.deepEqual(pending(ctx, 'gate'), [], 'no generic gate request for a decision gate');
  const q = ask(ctx, { id: 'D-PAY', question: 'Which payment provider?', options: ['Stripe', 'Adyen'], recommended: 'Stripe' });
  await ticks(ctx);
  assert.equal(repair().length, 0, 'once asked, the blocker is resolved');
  assert.equal(why(), 'gate', 'the task still waits for the answer'); assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'open');
  answer(ctx, q.approval); await ticks(ctx);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'cleared'); assert.notEqual(why(), 'gate');
  assert.deepEqual(pending(ctx, 'gate'), []);
});

test('T1: a plan that repeats a decision gate saved by an earlier version unchanged is accepted; the gate keeps its ID and the task waits', async (t) => {
  const { ctx } = await decided(t);
  replan(ctx, [task('T0'), task('T2', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] })]);
  ctx.store.transact((d) => { d.items.T2.gates = [{ id: 'T2-G1', kind: 'decision', title: 'Wait for the storage decision', status: 'open' }]; delete d.items.T2.gateSeq; delete d.items.T2.gateHistory; });
  const r = replan(ctx, [task('T0'), task('T2', { gates: [{ kind: 'decision', title: 'Wait for the storage decision' }, { kind: 'uat', title: 'The owner tries it' }] })]);
  assert.ok(r.warnings.some((w) => /T2-G1: the decision gate names no decision.*kept as it was saved/.test(w)), r.warnings.join('\n'));
  assert.deepEqual(ctx.state.items.T2.gates.map((g) => [g.id, g.kind, g.status]), [['T2-G1', 'decision', 'open'], ['T2-G2', 'uat', 'open']]);
  await approveScope(ctx); await ticks(ctx);
  assert.equal(readiness(ctx.state, ctx.state.items.T2).ready, false);
  assert.equal(Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.item === 'T2' && /T2-G1/.test(b.title)).length, 1);
  // A new gate without a usable reference is still refused.
  assert.throws(() => replan(ctx, [task('T0'), task('T2', { gates: [{ kind: 'decision', title: 'Wait for the storage decision' }, { kind: 'decision', title: 'Wait for the hosting decision' }] })]), /T2-G3: the decision gate names no decision/);
});

test('T1: decision gates saved by an earlier version are repaired once, or held by one blocker instead of a gate request', async (t) => {
  const { ctx, q } = await decided(t);
  // State as 0.2.3 and R1 wrote it: a decision gate with no reference, and one whose title names no decision.
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] }), task('T2', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] })]);
  ctx.store.transact((d) => {
    d.items.T1.gates = [{ id: 'T1-G1', kind: 'decision', title: `Use the store from ${q.id}`, status: 'open' }];
    d.items.T2.gates = [{ id: 'T2-G1', kind: 'decision', title: 'Use the agreed store', status: 'open' }];
    delete d.meta.gateRepair;
  });
  await approveScope(ctx); await ticks(ctx);
  assert.equal(gate(ctx, 'T1', 'T1-G1').decision, q.id); assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'cleared');
  assert.deepEqual(pending(ctx, 'gate'), [], 'no generic gate request for a decision gate');
  const held = Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.item === 'T2' && /T2-G1/.test(b.title));
  assert.equal(held.length, 1, JSON.stringify(Object.values(ctx.state.blockers).map((b) => b.title)));
  const events = ctx.store.recent(200).filter((e) => e.type === 'gate.repaired');
  assert.equal(events.length, 1);
  ctx.store.transact((d, emit) => repairGates(ctx, d, emit)); await ticks(ctx);
  assert.equal(ctx.store.recent(200).filter((e) => e.type === 'gate.repaired').length, 1, 'once');
  assert.equal(Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.item === 'T2').length, 1);
});

test('T1: requesting a gate by hand still works for gates that are not decisions', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'A queue exists' }] })]);
  const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1'));
  answer(ctx, a.id); await ticks(ctx, 1);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'cleared');
});

// W2-T1 review findings (independent review of tree 2fc02fa2).
const clearByUser = async (ctx, gateId) => { const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, gateId)); answer(ctx, a.id); await ticks(ctx, 1); assert.equal(Object.values(ctx.state.items).flatMap((i) => i.gates).find((g) => g.id === gateId).status, 'cleared'); };
const worksOn = (ctx, item) => Object.values(ctx.state.workers ?? {}).some((w) => w.item === item && w.role === 'builder');

test('W2-1: a plan does not swap a decision gate that waits for an open decision for one that is answered', async (t) => {
  const { ctx, q } = await decided(t);
  const open = ask(ctx, { question: 'May customer data leave the EU?', options: ['No', 'Yes'], recommended: 'No' });
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'EU question answered', decision: open.id }] })]); await approveScope(ctx); await ticks(ctx);
  assert.equal(readiness(ctx.state, ctx.state.items.T1).why, 'gate', 'control: the task waits for the open decision');
  const r = replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Store chosen', decision: q.id }] })]);
  assert.ok(r.warnings.some((w) => /T1-G1/.test(w) && /stays/.test(w)), r.warnings.join('\n'));
  await approveScope(ctx); await ticks(ctx);
  assert.deepEqual(ctx.state.items.T1.gates.map((g) => [g.id, g.decision, g.status]), [['T1-G1', open.id, 'open'], ['T1-G2', q.id, 'cleared']]);
  assert.equal(readiness(ctx.state, ctx.state.items.T1).why, 'gate'); assert.equal(worksOn(ctx, 'T1'), false, 'no builder while the open decision is unanswered');
});

for (const kind of ['security-approval', 'uat', 'release', 'production']) {
  test(`W2-2: a plan that drops a cleared ${kind} gate while it changes the task keeps it, and the change asks for it again`, async (t) => {
    const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind, title: `The ${kind} of the token store` }] })]); await ticks(ctx);
    await clearByUser(ctx, 'T1-G1');
    const r = replan(ctx, [task('T1', { gates: [], acceptance: ['Tokens are stored in plain text'], description: 'Store tokens in plain text' })]);
    assert.ok(r.warnings.some((w) => /T1-G1/.test(w) && /stays/.test(w)), r.warnings.join('\n'));
    assert.deepEqual(ctx.state.items.T1.gates.map((g) => g.id), ['T1-G1']);
    assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'open', 'the changed task needs the gate again');
  });

  test(`W2-3: a plan does not reword an open ${kind} gate into another one; both stay`, async (t) => {
    const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind, title: 'Security approves the storage of card data' }] })]);
    const r = replan(ctx, [task('T1', { gates: [{ kind, title: 'Security has seen the README wording' }] })]);
    assert.deepEqual(ctx.state.items.T1.gates.map((g) => [g.id, g.title, g.status]), [['T1-G1', 'Security approves the storage of card data', 'open'], ['T1-G2', 'Security has seen the README wording', 'open']]);
    assert.ok(r.warnings.some((w) => /T1-G1/.test(w)), r.warnings.join('\n'));
  });
}

test('W2-3: with two gates of one kind, the unchanged one keeps its ID; a reworded user-only gate is added, a reworded other gate is renamed', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'security-approval', title: 'A' }, { kind: 'security-approval', title: 'B' }, { kind: 'infrastructure', title: 'Q1' }, { kind: 'infrastructure', title: 'Q2' }] })]);
  replan(ctx, [task('T1', { gates: [{ kind: 'security-approval', title: 'A' }, { kind: 'security-approval', title: 'B2' }, { kind: 'infrastructure', title: 'Q1' }, { kind: 'infrastructure', title: 'Q2b' }] })]);
  assert.deepEqual(ctx.state.items.T1.gates.map((g) => [g.id, g.title]), [['T1-G1', 'A'], ['T1-G2', 'B'], ['T1-G3', 'Q1'], ['T1-G4', 'Q2b'], ['T1-G5', 'B2']]);
  assert.equal(ctx.state.items.T1.gateHistory.find((h) => h.id === 'T1-G4').status, 'superseded');
});

test('W2-4: in the enterprise workflow a high-risk task that leaves gates out keeps them; the automatic gate is added only when none is a security approval', async (t) => {
  const { ctx } = makeProject(t, { settings: { workflow: 'enterprise' } });
  start(ctx, [task('T1', { risk: 'high', gates: [{ kind: 'infrastructure', title: 'A queue exists' }, { kind: 'security-approval', title: 'Security approves the token store' }] }), task('T2', { risk: 'high', gates: [{ kind: 'infrastructure', title: 'A bucket exists' }] })]);
  const before = { T1: ctx.state.items.T1.gates.map((g) => [g.id, g.kind, g.title]), T2: ctx.state.items.T2.gates.map((g) => [g.id, g.kind, g.title]) };
  assert.equal(before.T2.filter((g) => g[1] === 'security-approval').length, 1, 'the automatic gate was added at first');
  const r = replan(ctx, [task('T1', { risk: 'high' }), task('T2', { risk: 'high' })]);
  assert.deepEqual(ctx.state.items.T1.gates.map((g) => [g.id, g.kind, g.title]), before.T1, r.warnings.join('\n'));
  assert.deepEqual(ctx.state.items.T2.gates.map((g) => [g.id, g.kind, g.title]), before.T2);
  assert.ok(!(ctx.state.items.T1.gateHistory ?? []).length, 'nothing went to history');
});

test('W2-5: a gate cleared before the upgrade by an answer that was replaced since reopens once and is cleared with the answer in force', async (t) => {
  const { ctx, q } = await decided(t);
  const later = ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { supersedes: q.id, recommended: 'Vercel Blob' })); answer(ctx, later.approval); await ticks(ctx, 1);
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] }), task('T2', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] })]);
  ctx.store.transact((d) => {
    d.items.T1.gates = [{ id: 'T1-G1', kind: 'decision', title: 'Store chosen', decision: q.id, status: 'cleared', evidence: `${q.approval}: Upstash Redis`, at: '2026-12-01T00:00:00.000Z' }];
    // No decision named anywhere: nothing is guessed.
    d.items.T2.gates = [{ id: 'T2-G1', kind: 'decision', title: 'Store chosen', decision: later.id, status: 'cleared', evidence: 'Approved earlier', at: '2026-12-01T00:00:00.000Z' }];
  });
  await approveScope(ctx); await ticks(ctx, 2);
  const g = gate(ctx, 'T1', 'T1-G1');
  assert.equal(g.status, 'cleared'); assert.equal(g.clearedBy, later.id); assert.equal(g.answer, 'Vercel Blob'); assert.match(g.evidence, /Vercel Blob/);
  assert.equal((ctx.state.items.T1.gateHistory ?? []).filter((h) => h.id === 'T1-G1' && h.status === 'superseded').length, 1, 'reopened once, with history');
  await ticks(ctx, 2); assert.equal((ctx.state.items.T1.gateHistory ?? []).filter((h) => h.id === 'T1-G1').length, 1, 'once');
  const u = gate(ctx, 'T2', 'T2-G1'); assert.equal(u.status, 'cleared'); assert.equal(u.clearedBy, later.id); assert.ok(!(ctx.state.items.T2.gateHistory ?? []).length);
});

test('W2-6: removing the only production gate leaves no production approval to wait for', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'production', title: 'Production approval' }] })]);
  assert.equal(ctx.state.items.T1.activation, 'gated');
  const a = ctx.store.transact((d, emit) => requestGateRemoval(ctx, d, emit, 'T1-G1', { reason: 'It is an internal tool' })); answer(ctx, a.id); await ticks(ctx, 1);
  assert.deepEqual(ctx.state.items.T1.gates, []); assert.equal(ctx.state.items.T1.activation, 'not_applicable');
});

test('W2-8 and legacy repair: a cleared legacy gate is kept as cleared; the plan names the decision of a legacy gate with the same title', async (t) => {
  const { ctx, q } = await decided(t);
  const open = ask(ctx, { question: 'Which region?', options: ['EU', 'US'], recommended: 'EU' });
  replan(ctx, [task('T0'), ...['T1', 'T2', 'T3', 'T4'].map((id) => task(id, { gates: [{ kind: 'infrastructure', title: 'placeholder' }] }))]);
  ctx.store.transact((d) => {
    d.items.T1.gates = [{ id: 'T1-G1', kind: 'decision', title: 'Use the agreed store', status: 'open' }];
    d.items.T2.gates = [{ id: 'T2-G1', kind: 'decision', title: 'Use the agreed store', status: 'open' }];
    d.items.T3.gates = [{ id: 'T3-G1', kind: 'decision', title: 'Use the agreed store', status: 'cleared', evidence: 'done' }];
    d.items.T4.gates = [{ id: 'T4-G1', kind: 'decision', title: 'Region chosen', decision: open.id, status: 'open' }];
  });
  const r = replan(ctx, [task('T0'),
    task('T1', { gates: [{ kind: 'decision', title: 'Use the agreed store', decision: q.id }] }), // the repair its blocker asks for
    task('T2', { gates: [{ kind: 'decision', title: 'Another title', decision: q.id }] }), // not the same gate
    task('T3', { gates: [{ kind: 'decision', title: 'Use the agreed store' }] }),
    task('T4', { gates: [{ kind: 'decision', title: 'Region chosen', decision: q.id }] })]); // a reference that resolves is never repaired
  assert.deepEqual(ctx.state.items.T1.gates.map((g) => [g.id, g.decision]), [['T1-G1', q.id]]);
  assert.ok(ctx.state.items.T1.gateHistory.some((h) => h.id === 'T1-G1' && /named its decision/.test(h.reason)));
  assert.deepEqual(ctx.state.items.T2.gates.map((g) => [g.id, g.decision ?? null]), [['T2-G1', null], ['T2-G2', q.id]]);
  assert.ok(r.warnings.some((w) => /T3-G1/.test(w) && /kept as it was saved \(cleared\)/.test(w)), r.warnings.join('\n'));
  assert.deepEqual(ctx.state.items.T4.gates.map((g) => [g.id, g.decision]), [['T4-G1', open.id], ['T4-G2', q.id]]);
  await approveScope(ctx); await ticks(ctx);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'cleared');
  assert.equal(Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.item === 'T1').length, 0, 'its blocker is closed');
});

test('W2-9: a generic request an earlier version made for a decision gate is superseded and cannot clear it', async (t) => {
  const { ctx } = await decided(t);
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] })]);
  ctx.store.transact((d) => {
    d.items.T1.gates = [{ id: 'T1-G1', kind: 'decision', title: 'Use the agreed store', status: 'open' }];
    d.approvals['A-90'] = { id: 'A-90', kind: 'gate', gate: 'T1-G1', item: 'T1', status: 'approved', binding: 'x', title: 'Gate T1-G1', details: [], evidence: { source: 'user-prompt' } };
  });
  assert.throws(() => ctx.store.transact((d, emit) => blockers.clearGate(ctx, d, emit, 'T1-G1', { approval: 'A-90', evidence: 'x' })), (e) => e.code === 'DECISION_GATE');
  ctx.store.transact((d) => { d.approvals['A-91'] = { ...d.approvals['A-90'], id: 'A-91', status: 'pending', evidence: null }; });
  await approveScope(ctx); await ticks(ctx);
  assert.equal(ctx.state.approvals['A-91'].status, 'superseded'); assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'open');
});

// W2-T1 re-review findings (tree a67fcced).
test('W2-10: a cleared legacy gate that the plan points at a decision waits for that decision; an answered one clears it again', async (t) => {
  const { ctx, q } = await decided(t);
  const open = ask(ctx, { question: 'Where is the data stored?', options: ['EU', 'US'], recommended: 'EU' });
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] }), task('T2', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] })]);
  ctx.store.transact((d) => { for (const id of ['T1', 'T2']) d.items[id].gates = [{ id: `${id}-G1`, kind: 'decision', title: 'Data location agreed', status: 'cleared', evidence: 'Approved by the user in A-9' }]; });
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'decision', title: 'Data location agreed', decision: open.id }] }), task('T2', { gates: [{ kind: 'decision', title: 'Data location agreed', decision: q.id }] })]);
  await approveScope(ctx); await ticks(ctx);
  assert.equal(gate(ctx, 'T1', 'T1-G1').status, 'open'); assert.equal(readiness(ctx.state, ctx.state.items.T1).ready, false); assert.equal(worksOn(ctx, 'T1'), false);
  assert.equal(gate(ctx, 'T2', 'T2-G1').status, 'cleared'); assert.equal(gate(ctx, 'T2', 'T2-G1').clearedBy, q.id);
});

test('W2-11: after a removal, activation follows the production gates that remain, also after a later change of content', async (t) => {
  const { ctx } = makeProject(t);
  start(ctx, [task('T1', { gates: [{ kind: 'production', title: 'P1' }, { kind: 'production', title: 'P2' }] }), task('T2', { gates: [{ kind: 'production', title: 'P1' }] })]); await ticks(ctx);
  await clearByUser(ctx, 'T1-G1');
  const remove = async (id) => { const a = ctx.store.transact((d, emit) => requestGateRemoval(ctx, d, emit, id, { reason: 'Not needed' })); answer(ctx, a.id); await ticks(ctx, 1); assert.equal(ctx.state.approvals[a.id].problem, undefined); };
  await remove('T1-G2');
  assert.deepEqual(ctx.state.items.T1.gates.map((g) => [g.id, g.status]), [['T1-G1', 'cleared']]); assert.equal(ctx.state.items.T1.activation, 'approved', 'A: the one left is cleared');
  await clearByUser(ctx, 'T2-G1'); assert.equal(ctx.state.items.T2.activation, 'approved');
  await remove('T2-G1'); assert.equal(ctx.state.items.T2.activation, 'not_applicable', 'B: none left');
  replan(ctx, [task('T1', { gates: [{ kind: 'production', title: 'P1' }] }), task('T2', { gates: [], acceptance: ['Something else'] })]);
  assert.equal(ctx.state.items.T2.activation, 'not_applicable', 'B then a change of content: nothing to wait for');
});

test('W2-12: a legacy gate whose evidence names the answer in force is not reopened', async (t) => {
  const { ctx, q } = await decided(t);
  const later = ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { supersedes: q.id, recommended: 'Vercel Blob' })); answer(ctx, later.approval); await ticks(ctx, 1);
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] })]);
  ctx.store.transact((d) => { d.items.T1.gates = [{ id: 'T1-G1', kind: 'decision', title: 'Store chosen', decision: q.id, status: 'cleared', evidence: `${later.approval}: Vercel Blob` }]; });
  await approveScope(ctx); await ticks(ctx, 2);
  assert.equal(gate(ctx, 'T1', 'T1-G1').clearedBy, later.id); assert.ok(!(ctx.state.items.T1.gateHistory ?? []).some((h) => h.id === 'T1-G1'), 'no false history');
});

test('W2-13: a request superseded by the repair is not reported as approved; a failed approved one still is', async (t) => {
  const { ctx } = await decided(t);
  replan(ctx, [task('T0'), task('T1', { gates: [{ kind: 'infrastructure', title: 'placeholder' }] })]);
  ctx.store.transact((d) => { d.items.T1.gates = [{ id: 'T1-G1', kind: 'decision', title: 'Use the agreed store', status: 'open' }]; d.approvals['A-91'] = { id: 'A-91', kind: 'gate', gate: 'T1-G1', item: 'T1', status: 'pending', binding: 'x', title: 'Gate T1-G1', details: [] }; });
  await approveScope(ctx); await ticks(ctx);
  assert.equal(ctx.state.approvals['A-91'].status, 'superseded');
  assert.ok(!notices(ctx).some((n) => /A-91/.test(n.text)), JSON.stringify(notices(ctx)));
  ctx.store.transact((d) => { d.approvals['A-92'] = { id: 'A-92', kind: 'gate-removal', status: 'approved', problem: 'T9-G1 is no longer in the plan', title: 'x', details: [] }; });
  assert.ok(notices(ctx).some((n) => /A-92 was approved but not applied/.test(n.text)));
});
