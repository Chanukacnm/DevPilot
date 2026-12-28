// WS-A2, T2-a and T2: an approval counts only for the subject it was asked for (DP-027).
import test from 'node:test';
import assert from 'node:assert/strict';
import { approveAll, drive, makeProject, start, task } from './helpers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { acceptPlan } from '../src/lib/bootstrap.mjs';
import { addDecision, clearGate, requestGate } from '../src/lib/blockers.mjs';
import { closedText, reaskApproval, requestApproval as requestApprovalOf, resolveApproval, withdrawApproval } from '../src/lib/approvals.mjs';
import { overview, statusText } from '../src/lib/report.mjs';
import { decisionsDocument } from '../src/lib/documents.mjs';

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
  assert.match(d.approvals[stale.id].problem ?? '', /T1-G1 stays open: .*as it was before/, 'the stale approval records why it cleared nothing');
});

// Each claim has a test of its own, so that each is shown to fail on the code before the fix.
const twoGates = (t) => { const p = makeProject(t); start(p.ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'A queue exists' }, { kind: 'external', title: 'The partner enables the API' }] })]); return p; };
test('T2-a: a pending approval clears no gate', async (t) => {
  const { ctx } = twoGates(t);
  const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1'));
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G1', { approval: a.id, evidence: 'pending' })), /T1-G1 stays open: .* is pending, not approved/);
  assert.equal(ctx.state.items.T1.gates[0].status, 'open');
});
test('T2-a: the approval of one gate does not clear another gate', async (t) => {
  const { ctx } = twoGates(t);
  const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1')); typed(ctx, a.id);
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G2', { approval: a.id, evidence: `Approved by the user in ${a.id}` })), /T1-G2 stays open: .* was not asked for T1-G2/);
  assert.equal(ctx.state.items.T1.gates[1].status, 'open');
});
test('T2-a: an approval that does not exist clears no gate', async (t) => {
  const { ctx } = twoGates(t);
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G2', { approval: 'A-999', evidence: 'made up' })), /T1-G2 stays open: there is no approval A-999/);
  assert.equal(ctx.state.items.T1.gates[1].status, 'open');
});
test('T2-a: an empty approval ID counts as none, so evidence still clears a gate that is not user-only', async (t) => {
  const { ctx } = twoGates(t);
  ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G2', { approval: '', evidence: 'The partner confirmed by e-mail on 26 Dec' }));
  assert.equal(ctx.state.items.T1.gates[1].status, 'cleared');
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

// ---- T2: approval subjects, revision, withdraw and reask, contradictions (DP-027) ------------------------------------
const ask = (ctx, fields) => ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { question: 'Which cache do we use?', options: ['Redis', 'Blob storage'], items: ['T1'], ...fields }));
const answerOf = (ctx, id, note = '') => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-prompt', text: `approve ${id} ${note}`.trim(), note }));

test('T2: a pending question asked again with a corrected recommendation is a new version, and its old request is superseded', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const q1 = ask(ctx, { recommended: 'Redis', context: 'Reads are frequent' }); const first = q1.approval;
  const q2 = ask(ctx, { recommended: 'Blob storage', context: 'Reads are frequent, and Redis is not available in the region' });
  const d = ctx.state; assert.equal(q2.id, q1.id, 'the same decision'); assert.equal(d.decisions[q1.id].version, 2);
  assert.equal(d.approvals[first].status, 'superseded'); assert.equal(d.approvals[first].supersededBy, d.decisions[q1.id].approval);
  const now = d.approvals[d.decisions[q1.id].approval]; assert.equal(now.replaces, first); assert.deepEqual(now.subject, { kind: 'decision', id: q1.id, version: 2 });
  assert.ok(now.details.some((x) => /Redis is not available in the region/.test(x)), 'the new request shows the new context');
  assert.deepEqual(d.decisions[q1.id].history[0].changed.sort(), ['context', 'recommended']);
  // The same question asked again unchanged, or with fewer fields, is not a correction.
  ask(ctx, { recommended: 'Blob storage' }); ask(ctx, {}); assert.equal(ctx.state.decisions[q1.id].version, 2);
});

test('T2: answering the superseded request records nothing, and a bare approve of the current one records the current recommendation', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const first = ask(ctx, { recommended: 'Redis' }).approval; const q = ask(ctx, { recommended: 'Blob storage' });
  const r = answerOf(ctx, first); assert.equal(r.changed, false); assert.equal(closedText(r.approval), `${first} was superseded by ${q.approval}, so nothing was recorded for it. Answer ${q.approval} instead`);
  assert.equal(ctx.state.decisions[q.id].status, 'pending'); assert.equal(ctx.state.approvals[first].lateAnswers.length, 1);
  answerOf(ctx, ctx.state.decisions[q.id].approval); assert.equal(ctx.state.decisions[q.id].answer, 'Blob storage');
});

test('T2: a renamed gate leaves no orphan request: its pending request is superseded on the next step', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Vercel Blob cache' }] })]);
  const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1')); assert.equal(a.gate, 'T1-G1'); assert.equal(a.subject.id, 'T1-G1');
  replan(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Upstash Redis' }] })]); await advance(ctx);
  const old = ctx.state.approvals[a.id]; assert.equal(old.status, 'superseded'); assert.match(old.history.at(-1).note, /T1-G1 changed after/);
  assert.deepEqual(gateRequests(ctx.state, 'T1-G1').filter((x) => x.status === 'pending'), []);
  // Asked again, the request is about the gate as it is now, by its ID.
  const b = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1')); assert.equal(b.title, 'Provision Upstash Redis');
  typed(ctx, b.id); await advance(ctx); assert.equal(ctx.state.items.T1.gates[0].status, 'cleared');
});

test('T2: withdraw and reask keep the history; neither applies to an answered request, and a question is not withdrawn', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'A queue exists' }] })]);
  const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1'));
  const b = ctx.store.transact((d, emit) => reaskApproval(ctx, d, emit, a.id));
  assert.equal(ctx.state.approvals[a.id].status, 'superseded'); assert.equal(ctx.state.approvals[a.id].supersededBy, b.id); assert.equal(b.replaces, a.id); assert.equal(b.binding, a.binding); assert.equal(b.history[0].action, 'asked again');
  assert.throws(() => ctx.store.transact((d, emit) => withdrawApproval(ctx, d, emit, b.id, {})), /Say why/);
  ctx.store.transact((d, emit) => withdrawApproval(ctx, d, emit, b.id, { reason: 'The queue is not needed any more' }));
  const w = ctx.state.approvals[b.id]; assert.equal(w.status, 'withdrawn'); assert.deepEqual(w.history.map((h) => h.action), ['asked again', 'withdrawn']);
  assert.equal(typed(ctx, b.id).changed, false, 'a withdrawn request is not answered'); assert.equal(ctx.state.items.T1.gates[0].status, 'open');
  assert.throws(() => ctx.store.transact((d, emit) => reaskApproval(ctx, d, emit, b.id)), /NOT_PENDING|withdrawn/);
  const q = ask(ctx, { recommended: 'Redis' });
  assert.throws(() => ctx.store.transact((d, emit) => withdrawApproval(ctx, d, emit, q.approval, { reason: 'x' })), /asks a question/);
});

test('T2: a pending request that names an option the answer did not choose is flagged in every view', async (t) => {
  const { ctx, root } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Redis for the cache' }, { kind: 'infrastructure', title: 'Provision Blob storage for the cache' }] })]);
  const redis = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1')); const blob = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G2'));
  const q = ask(ctx, { recommended: 'Blob storage' }); answerOf(ctx, q.approval); await advance(ctx);
  assert.deepEqual(ctx.state.approvals[redis.id].contradicts && { option: ctx.state.approvals[redis.id].contradicts.option, answer: ctx.state.approvals[redis.id].contradicts.answer }, { option: 'Redis', answer: 'Blob storage' });
  assert.equal(ctx.state.approvals[blob.id].contradicts, undefined, 'the request that matches the answer is not flagged');
  const o = overview(ctx); assert.equal(o.approvals.find((a) => a.id === redis.id).contradicts.option, 'Redis');
  assert.match(statusText(ctx), new RegExp(`Provision Redis for the cache\\. Answer: approve ${redis.id}\\n\\s+Note: it names "Redis", but ${q.approval} was answered: Blob storage`));
});

test('T2: the CLI, the overview and DECISIONS.md show the text of the current decision version', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  ask(ctx, { recommended: 'Redis', context: 'First context' }); const q = ask(ctx, { recommended: 'Blob storage', context: 'Second context' });
  const o = overview(ctx); const req = o.approvals.find((a) => a.id === q.approval);
  assert.ok(req.details.includes('Second context')); assert.ok(!o.approvals.some((a) => a.details.includes('First context')), 'no request with the old text is pending');
  const view = o.decisions.find((x) => x.alias === q.id); assert.equal(view.id, ctx.state.decisions[q.id].approval, 'the decision is shown by its current request'); assert.equal(view.recommended, 'Blob storage');
  const doc = decisionsDocument(ctx.state, 'Test'); assert.match(doc, /Blob storage/); assert.doesNotMatch(doc, /Recommended: Redis\b/);
});

// ---- First review of T2 (TS-1 to TS-7) -------------------------------------------------------------------------------
const pendingOf = (d, kind) => Object.values(d.approvals).filter((a) => a.status === 'pending' && a.kind === kind);

test('TS-1: with new options, a recommendation and consequences that no longer fit are dropped, and a bare approve then records nothing', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  ask(ctx, { recommended: 'Redis', reason: 'It is fast', consequences: ['costs more', 'slower'] });
  const q = ask(ctx, { options: ['Memcached', 'Blob storage'] }); const z = ctx.state.decisions[q.id]; const req = ctx.state.approvals[z.approval];
  assert.equal(z.recommended, ''); assert.deepEqual(z.consequences, [{ option: 'Memcached', consequence: '' }, { option: 'Blob storage', consequence: 'slower' }]);
  assert.ok(!req.details.some((x) => /Redis/.test(x)), `the request names no option that is not offered: ${req.details.join(' / ')}`);
  assert.ok(req.details.includes('Options: Memcached | Blob storage'));
  assert.throws(() => answerOf(ctx, z.approval), (e) => e.code === 'NEEDS_CHOICE' && /approve A-\d+ <Memcached \| Blob storage>/.test(e.message));
  assert.equal(ctx.state.decisions[q.id].status, 'pending', 'nothing was recorded');
  answerOf(ctx, z.approval, 'Memcached'); assert.equal(ctx.state.decisions[q.id].answer, 'Memcached');
  // A recommendation that is still offered stays.
  const { ctx: c2 } = makeProject(t); start(c2, [task('T1')]);
  ask(c2, { recommended: 'Blob storage' }); const q2 = ask(c2, { options: ['Memcached', 'Blob storage'] }); assert.equal(c2.state.decisions[q2.id].recommended, 'Blob storage');
});

test('TS-2: a pending replacement question asked again with corrections is revised, comparing only what the caller gave', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const q = ask(ctx, { recommended: 'Redis' }); answerOf(ctx, q.approval); const ref = ctx.state.decisions[q.id].approval;
  const r1 = ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { supersedes: ref, recommended: 'Blob storage', context: 'one' }));
  const r2 = ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { supersedes: ref, recommended: 'Redis', context: 'two, corrected' }));
  const now = ctx.state.decisions[r2.id]; assert.equal(r2.id, r1.id, 'the same replacement');
  assert.equal(now.recommended, 'Redis'); assert.equal(now.context, 'two, corrected'); assert.equal(now.version, 2);
  assert.ok(ctx.state.approvals[now.approval].details.includes('two, corrected'));
  // Asked again with nothing new, it stays as it is.
  ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { supersedes: ref })); assert.equal(ctx.state.decisions[r2.id].version, 2);
});

test('TS-4: a withdrawn gate request is not asked again by itself; scope and unexpected-commit requests cannot be withdrawn', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Redis for the cache' }] })]);
  await advance(ctx); const [g] = pendingOf(ctx.state, 'gate'); assert.ok(g, 'the gate was asked about');
  ctx.store.transact((d, emit) => withdrawApproval(ctx, d, emit, g.id, { reason: 'Not now' }));
  await advance(ctx); await advance(ctx);
  assert.deepEqual(pendingOf(ctx.state, 'gate'), [], 'not asked again by itself while the gate is the same');
  const again = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1')); assert.equal(again.status, 'pending', 'devpilot gate request asks again');
  const { ctx: c2 } = makeProject(t); start(c2, [task('T1')], { approve: false });
  const [scope] = pendingOf(c2.state, 'scope'); assert.ok(scope);
  assert.throws(() => c2.store.transact((d, emit) => withdrawApproval(c2, d, emit, scope.id, { reason: 'x' })), (e) => e.code === 'NOT_WITHDRAWABLE' && /asked again/.test(e.message));
  const commit = c2.store.transact((d, emit) => requestApprovalOf(c2, d, emit, { kind: 'commit', title: 'Include commit aaaa', decision: 'a'.repeat(40), binding: 'a'.repeat(40) }));
  assert.throws(() => c2.store.transact((d, emit) => withdrawApproval(c2, d, emit, commit.id, { reason: 'x' })), (e) => e.code === 'NOT_WITHDRAWABLE' && /leaves the commit out of delivery/.test(e.message));
});

test('TS-5: a contradiction note goes when the decision is replaced by an answer that matches, and a request asked again keeps it', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Redis for the cache' }] })]);
  const g = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1'));
  const q = ask(ctx, { recommended: 'Blob storage' }); answerOf(ctx, q.approval); await advance(ctx);
  assert.equal(ctx.state.approvals[g.id].contradicts?.option, 'Redis');
  // Asked again, the request still contradicts the answer, counted from when it was first asked.
  const g2 = ctx.store.transact((d, emit) => reaskApproval(ctx, d, emit, g.id)); await advance(ctx);
  assert.equal(ctx.state.approvals[g2.id].contradicts?.option, 'Redis');
  const r = ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { supersedes: ctx.state.decisions[q.id].approval, recommended: 'Redis' }));
  answerOf(ctx, ctx.state.decisions[r.id].approval); await advance(ctx);
  assert.equal(ctx.state.decisions[r.id].answer, 'Redis'); assert.equal(ctx.state.approvals[g2.id].contradicts, undefined, 'the request now matches the answer');
});

test('TS-6: a gate request is closed when the gate is cleared another way', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Redis for the cache' }] })]);
  const g = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1'));
  ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G1', { evidence: 'terraform output shows it' })); await advance(ctx);
  assert.equal(ctx.state.items.T1.gates[0].status, 'cleared'); assert.equal(ctx.state.approvals[g.id].status, 'superseded');
  assert.match(ctx.state.approvals[g.id].history.at(-1).note, /cleared another way/);
});

test('TS-7: a revised question says what changed since the request it replaces', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const first = ask(ctx, { recommended: 'Redis', authority: 'Legal' }).approval; const q = ask(ctx, { recommended: 'Redis', authority: 'user' });
  const z = ctx.state.decisions[q.id]; assert.equal(z.authority, 'user'); assert.equal(z.version, 2);
  assert.ok(ctx.state.approvals[z.approval].details.includes(`Changed since ${first}: who may decide`), ctx.state.approvals[z.approval].details.join(' / '));
});

test('TS-8: an answer in a question dialog to a superseded request, or one that names no option, is reported as not recorded', async (t) => {
  const { spawnSync } = await import('node:child_process'); const path = await import('node:path');
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  const hook = (answers) => { const r = spawnSync(process.execPath, [path.resolve('hooks/hook.mjs'), 'post-tool'], { input: JSON.stringify({ cwd: root, session_id: ctx.session, tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers } }), encoding: 'utf8', timeout: 60_000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } }); assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? '' : ''; };
  const first = ask(ctx, { recommended: 'Redis' }).approval; const q = ask(ctx, { options: ['Memcached', 'Blob storage'] }); const now = ctx.state.decisions[q.id].approval;
  const said = hook({ [`${first}: Which cache do we use?`]: 'Approve', [`${now}: Which cache do we use?`]: 'Approve' });
  assert.match(said, new RegExp(`not ${first} was superseded by ${now}`)); assert.match(said, new RegExp(`not ${now}: ${now} has no recommended answer`));
  assert.equal(ctx.store.read().decisions[q.id].status, 'pending');
});

// ---- Second review of T2 (TS-9 to TS-12) -----------------------------------------------------------------------------
test('TS-9: a corrected recommendation does not keep the reason given for the old one', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  ask(ctx, { recommended: 'Redis', reason: 'Redis is the fastest' }); const q = ask(ctx, { recommended: 'Blob storage' });
  const z = ctx.state.decisions[q.id]; assert.equal(z.reason, ''); const req = ctx.state.approvals[z.approval];
  assert.ok(req.details.includes('Recommended: Blob storage'), req.details.join(' / ')); assert.ok(!req.details.some((x) => /fastest/.test(x)));
  const r = ask(ctx, { recommended: 'Redis', reason: 'It is in the region now' }); assert.equal(ctx.state.decisions[r.id].reason, 'It is in the region now');
});

test('TS-10: a request asked only by a command can be withdrawn; one DevPilot asks for by itself cannot, and says so readably', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  for (const kind of ['deployment', 'policy-change', 'accept-security-risk', 'amend', 'accept-risk', 'extension', 'isolation', 'migration']) {
    const a = ctx.store.transact((d, emit) => requestApprovalOf(ctx, d, emit, { kind, title: `A ${kind} request`, binding: kind }));
    ctx.store.transact((d, emit) => withdrawApproval(ctx, d, emit, a.id, { reason: 'Not now' })); assert.equal(ctx.state.approvals[a.id].status, 'withdrawn', kind);
  }
  // TS-13: a breaking API change is asked by delivery (contractGate) too.
  for (const [kind, name] of [['plugin', 'turning DevPilot on'], ['task', 'a task'], ['commit-task', 'a task commit'], ['protected-branch', 'a commit or push on a protected branch'], ['breaking-api-change', 'a breaking API change']]) {
    const a = ctx.store.transact((d, emit) => requestApprovalOf(ctx, d, emit, { kind, title: `A ${kind} request`, binding: kind }));
    assert.throws(() => ctx.store.transact((d, emit) => withdrawApproval(ctx, d, emit, a.id, { reason: 'x' })), (e) => e.code === 'NOT_WITHDRAWABLE' && e.message.includes(`asks for ${name} by itself`), kind);
  }
});

test('TS-11: a courtesy word after approve is no answer: the recommendation is recorded, or the choice is asked for', (t) => {
  for (const word of ['please', 'ok', 'thanks!']) {
    const { ctx } = makeProject(t); start(ctx, [task('T1')]);
    const q = ask(ctx, { recommended: 'Redis' }); answerOf(ctx, q.approval, word); assert.equal(ctx.state.decisions[q.id].answer, 'Redis', word);
    const { ctx: c2 } = makeProject(t); start(c2, [task('T1')]);
    const q2 = ask(c2, {}); assert.throws(() => answerOf(c2, q2.approval, word), (e) => e.code === 'NEEDS_CHOICE', word);
  }
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const q = ask(ctx, { recommended: 'Redis' }); answerOf(ctx, q.approval, 'Blob storage'); assert.equal(ctx.state.decisions[q.id].answer, 'Blob storage');
});

test('TS-12: what the project waits for says that a gate request was withdrawn and how to ask again', async (t) => {
  const { waitingFor } = await import('../src/lib/continuation.mjs');
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'infrastructure', title: 'Provision Redis for the cache' }] })]);
  await advance(ctx); const [g] = pendingOf(ctx.state, 'gate');
  ctx.store.transact((d, emit) => withdrawApproval(ctx, d, emit, g.id, { reason: 'Not now' })); await advance(ctx);
  assert.match(waitingFor(ctx), /T1-G1 \(Provision Redis for the cache; its request was withdrawn, ask again: devpilot gate request T1-G1\)/);
});

test('TS-14: an answer that is an option of the question is that option, also when it is a courtesy word such as OK', async (t) => {
  const { spawnSync } = await import('node:child_process'); const path = await import('node:path');
  const okAsk = (ctx, recommended) => ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { question: 'Go ahead with the import?', options: ['OK', 'Cancel'], items: ['T1'], recommended }));
  for (const [recommended, note] of [['Cancel', 'OK'], ['Cancel', 'OK.'], ['', 'OK'], ['Cancel', 'ok']]) {
    const { ctx } = makeProject(t); start(ctx, [task('T1')]);
    const q = okAsk(ctx, recommended); answerOf(ctx, q.approval, note); assert.equal(ctx.state.decisions[q.id].answer, 'OK', `typed "${note}" with ${recommended || 'no'} recommendation`);
  }
  // The courtesy words still are no answer where they are not options (TS-11).
  { const { ctx } = makeProject(t); start(ctx, [task('T1')]); const q = okAsk(ctx, 'Cancel'); answerOf(ctx, q.approval, 'please'); assert.equal(ctx.state.decisions[q.id].answer, 'Cancel'); }
  // In a question dialog, through the hook.
  for (const recommended of ['Cancel', '']) {
    const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const q = okAsk(ctx, recommended); const id = ctx.state.decisions[q.id].approval;
    const r = spawnSync(process.execPath, [path.resolve('hooks/hook.mjs'), 'post-tool'], { input: JSON.stringify({ cwd: root, session_id: ctx.session, tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`${id}: Go ahead with the import?`]: 'Approve OK' } } }), encoding: 'utf8', timeout: 60_000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
    assert.equal(r.status, 0, r.stderr); assert.equal(ctx.store.read().decisions[q.id].answer, 'OK', `dialog with ${recommended || 'no'} recommendation`);
  }
  // An option is a clear answer even where it reads like a doubt.
  const { unclear } = await import('../src/lib/approvals.mjs');
  assert.equal(unclear({ kind: 'decision', id: 'A-9' }, 'Wait', ['Wait', 'Go now']), null); assert.match(unclear({ kind: 'decision', id: 'A-9' }, 'wait', []), /not clear/);
});

test('TS-15: an option and the answer are compared the same way: end punctuation on either side, and okay for ok', async (t) => {
  const { spawnSync } = await import('node:child_process'); const path = await import('node:path');
  const asked = (ctx, options, recommended) => ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { question: 'Go ahead with the import?', options, items: ['T1'], recommended }));
  for (const [options, recommended, note, want] of [[['OK!', 'Cancel'], 'Cancel', 'OK!', 'OK!'], [['OK!', 'Cancel'], 'Cancel', 'OK', 'OK!'], [['OK.', 'Cancel.'], 'Cancel.', 'OK', 'OK.'], [['OK', 'Cancel'], 'Cancel', 'okay', 'OK']]) {
    const { ctx } = makeProject(t); start(ctx, [task('T1')]); const q = asked(ctx, options, recommended); answerOf(ctx, q.approval, note);
    assert.equal(ctx.state.decisions[q.id].answer, want, `typed "${note}" for ${options.join(' | ')}`);
  }
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const q = asked(ctx, ['OK.', 'Cancel.'], 'Cancel.'); const id = ctx.state.decisions[q.id].approval;
  const r = spawnSync(process.execPath, [path.resolve('hooks/hook.mjs'), 'post-tool'], { input: JSON.stringify({ cwd: root, session_id: ctx.session, tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`${id}: Go ahead with the import?`]: 'Approve OK' } } }), encoding: 'utf8', timeout: 60_000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
  assert.equal(r.status, 0, r.stderr); assert.equal(ctx.store.read().decisions[q.id].answer, 'OK.', 'in the dialog');
});

test('TS-16: a reject that names an option records nothing and asks what is meant; a reject in own words is still an answer', async (t) => {
  const { spawnSync } = await import('node:child_process'); const path = await import('node:path');
  const okAsk = (ctx) => ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { question: 'Go ahead with the import?', options: ['OK', 'Cancel'], items: ['T1'], recommended: 'Cancel' }));
  const hook = (root, ctx, event, input) => spawnSync(process.execPath, [path.resolve('hooks/hook.mjs'), event], { input: JSON.stringify({ cwd: root, session_id: ctx.session, ...input }), encoding: 'utf8', timeout: 60_000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
  const said = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  const untouched = (ctx, q, id, why) => { const s = ctx.store.read(); assert.equal(s.approvals[id].status, 'pending', why); assert.equal(s.decisions[q.id].status, 'pending', why); assert.equal(s.decisions[q.id].answer ?? null, null, why); };
  // Typed, through the hook: "reject A-n OK", also with other case and end punctuation.
  for (const note of ['OK', 'ok.', 'Okay']) {
    const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const q = okAsk(ctx); const id = ctx.state.decisions[q.id].approval;
    const r = hook(root, ctx, 'user-prompt', { prompt: `reject ${id} ${note}` }); assert.equal(r.status, 0, r.stderr);
    untouched(ctx, q, id, `typed "reject ${id} ${note}"`); assert.match(said(r), new RegExp(`Not recorded: The answer to ${id} is not clear: it rejects and names the option "OK".*approve ${id} OK`));
  }
  // Through the engine, so a command line answer is refused the same way.
  { const { ctx } = makeProject(t); start(ctx, [task('T1')]); const q = okAsk(ctx); const id = ctx.state.decisions[q.id].approval;
    assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'rejected', { source: 'user-prompt', text: `reject ${id} Cancel`, note: 'Cancel' })), (e) => e.code === 'UNCLEAR_ANSWER'); untouched(ctx, q, id, 'reject naming Cancel'); }
  // In a question dialog.
  { const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const q = okAsk(ctx); const id = ctx.state.decisions[q.id].approval;
    const r = hook(root, ctx, 'post-tool', { tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`${id}: Go ahead with the import?`]: 'Reject OK' } } }); assert.equal(r.status, 0, r.stderr);
    untouched(ctx, q, id, 'dialog "Reject OK"'); assert.match(said(r), new RegExp(`not ${id}: The answer to ${id} is not clear`)); }
  // A reject in own words is an answer, typed and in the dialog; a bare reject, or one with a courtesy word, rejects.
  for (const [how, value, status, answer] of [['typed', 'use the old importer', 'approved', 'use the old importer'], ['dialog', 'Reject: use the old importer', 'approved', 'use the old importer'], ['typed', '', 'rejected', null], ['typed', 'please', 'rejected', null], ['dialog', 'Reject', 'rejected', null]]) {
    const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const q = okAsk(ctx); const id = ctx.state.decisions[q.id].approval;
    const r = how === 'typed' ? hook(root, ctx, 'user-prompt', { prompt: `reject ${id} ${value}`.trim() }) : hook(root, ctx, 'post-tool', { tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`${id}: Go ahead with the import?`]: value } } });
    assert.equal(r.status, 0, r.stderr); const s = ctx.store.read();
    assert.equal(s.approvals[id].status, 'rejected', `${how} "${value}"`); assert.equal(s.decisions[q.id].status, status, `${how} "${value}"`); assert.equal(s.decisions[q.id].answer, answer, `${how} "${value}"`);
  }
});

test('TS-17: "Approve (Recommended)" in a question dialog records the recommended answer, not the text "(Recommended)"', async (t) => {
  const { spawnSync } = await import('node:child_process'); const path = await import('node:path');
  for (const [value, recommended, want, note] of [['Approve (Recommended)', 'Redis', 'Redis', ''], ['Approve (recommended) ', 'Blob storage', 'Blob storage', ''], ['Approve: Blob storage', 'Redis', 'Blob storage', 'Blob storage'], ['Approve Redis (Recommended)', 'Redis', 'Redis', 'Redis'], ['Approve Blob storage (recommended)', 'Blob storage', 'Blob storage', 'Blob storage']]) {
    const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const q = ask(ctx, { recommended }); const id = ctx.state.decisions[q.id].approval;
    const r = spawnSync(process.execPath, [path.resolve('hooks/hook.mjs'), 'post-tool'], { input: JSON.stringify({ cwd: root, session_id: ctx.session, tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`${id}: Which cache do we use?`]: value } } }), encoding: 'utf8', timeout: 60_000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
    assert.equal(r.status, 0, r.stderr); const s = ctx.store.read();
    assert.equal(s.approvals[id].status, 'approved', value); assert.equal(s.decisions[q.id].answer, want, value); assert.equal(s.approvals[id].note, note, value);
  }
});

test('TS-18: "(Recommended)" after an option in a question dialog is left out of the answer, for approve and for reject', async (t) => {
  const { spawnSync } = await import('node:child_process'); const path = await import('node:path');
  const okAsk = (ctx) => ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { question: 'Go ahead with the import?', options: ['OK', 'Cancel'], items: ['T1'], recommended: 'OK' }));
  const dialog = (root, ctx, id, value) => spawnSync(process.execPath, [path.resolve('hooks/hook.mjs'), 'post-tool'], { input: JSON.stringify({ cwd: root, session_id: ctx.session, tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`${id}: Go ahead with the import?`]: value } } }), encoding: 'utf8', timeout: 60_000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
  { const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const q = okAsk(ctx); const id = ctx.state.decisions[q.id].approval;
    const r = dialog(root, ctx, id, 'Approve OK (Recommended)'); assert.equal(r.status, 0, r.stderr); const s = ctx.store.read();
    assert.equal(s.approvals[id].status, 'approved'); assert.equal(s.decisions[q.id].answer, 'OK'); assert.equal(s.approvals[id].note, 'OK'); }
  // "Reject OK (Recommended)" names an option, so it is not clear and nothing is recorded (TS-16).
  { const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const q = okAsk(ctx); const id = ctx.state.decisions[q.id].approval;
    const r = dialog(root, ctx, id, 'Reject OK (Recommended)'); assert.equal(r.status, 0, r.stderr); const s = ctx.store.read();
    assert.equal(s.approvals[id].status, 'pending'); assert.equal(s.decisions[q.id].status, 'pending'); assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, new RegExp(`not ${id}: The answer to ${id} is not clear: it rejects and names the option "OK"`)); }
});
