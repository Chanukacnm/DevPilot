import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { approveAll, defaults, drive, finish, git, launch, makeProject, read, start, task, write } from './helpers.mjs';
import { notices } from '../src/lib/notify.mjs';
import { advance, run } from '../src/lib/engine.mjs';
import { agentStarted, completeWorker, launchDecision } from '../src/lib/workers.mjs';
import { clearGate, openBlockers, requestGate, resolveBlocker } from '../src/lib/blockers.mjs';
import { acceptPlan } from '../src/lib/bootstrap.mjs';
import { progress, releaseReadiness } from '../src/lib/report.mjs';
import { findingsOf, reviewsOf } from '../src/lib/review.mjs';
import { requestIsolation } from '../src/lib/branch-policy.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';

/**
 * Separate working copies, as the user approves them in a typed answer (BR-1). The project folder is the default; these
 * tests are about what only separate copies do: results bound to the whole content, and merging copies that conflict.
 */
function withCopies(t, opts = {}) {
  const p = makeProject(t, { ...opts, settings: { ...opts.settings, workspace: { strategy: 'worktree' }, branch: { allowWorktrees: true } } });
  p.ctx.store.transact((d, emit) => { const a = requestIsolation(p.ctx, d, emit); resolveApproval(p.ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }); });
  return p;
}

test('a task goes from plan to verified commit through five reviews', async (t) => {
  const { root, ctx } = makeProject(t, FIVE);
  start(ctx, [task('T1')]);
  await drive(ctx);
  const d = ctx.state; const i = d.items.T1;
  assert.equal(i.verification, 'verified', JSON.stringify(Object.values(d.blockers), null, 1));
  assert.equal(i.cycle, 5); assert.equal(i.delivery, 'committed');
  assert.deepEqual(reviewsOf(d, i).map((r) => r.mode), ['full', 'confirm', 'confirm', 'confirm', 'confirm']);
  assert.match(git(root, 'log', '-1', '--format=%B'), /T1: Add T1[\s\S]*DevPilot-Task: T1/);
  assert.equal(read(root, 'src/t1.mjs').includes("'t1'"), true);
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(progress(ctx).percent, 100);
  assert.equal(progress(ctx).verifiedCommits, 1); assert.deepEqual(releaseReadiness(ctx).conditions.filter((c) => !c.met), [], 'verified, committed, nothing open: ready for a release');
  assert.equal(new Set(reviewsOf(d, i).map((r) => r.agentId)).size, 5);
});

/** These tests follow the five standard reviews a project could set before the adaptive default of one (review.minReviews). */
const FIVE = { settings: { review: { minReviews: 5 } } };
const finding = (extra = {}) => ({ severity: 'high', title: 'Wrong value', file: 'src/t1.mjs', line: 1, requirement: 'AC-1', expected: 'good', actual: 'bad', evidence: 'src/t1.mjs:1', ...extra });
const bug = { name: 'finds one bug in review 1', reviewer(a) { const r = defaults.reviewer(a); if (a.item.id === 'T1' && a.w.cycle === 1) { r.verdict = 'changes_requested'; r.acceptance[0].result = 'PARTIAL'; r.findings = [finding()]; } return r; } };

test('a finding is fixed, tested again and checked in a review of the change only', async (t) => {
  const { ctx } = makeProject(t, FIVE); const packets = {};
  start(ctx, [task('T1')]);
  await drive(ctx, {
    reviewer(a) { packets[a.w.cycle] = read(ctx.root, a.w.packet); return bug.reviewer(a); },
    fixer(a) { write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1'; // corrected\n"); return defaults.fixer(a); },
  });
  const d = ctx.state; const r = reviewsOf(d, d.items.T1);
  assert.deepEqual(r.map((x) => x.mode), ['full', 'delta', 'confirm', 'confirm', 'confirm']);
  assert.deepEqual(r[1].files, ['src/t1.mjs']); assert.deepEqual(r[1].verified, ['F-1']);
  assert.equal(d.findings['F-1'].status, 'VERIFIED'); assert.equal(d.items.T1.delivery, 'committed');
  assert.match(packets[2], /Check only the change since the last review/); assert.match(packets[1], /## Change to review/); assert.doesNotMatch(packets[3], /## Change to review/, 'a confirmation reads no diff');
});

test('a "fix" that changes nothing does not count, and the user is asked after three attempts', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]);
  await drive(ctx, { reviewer: bug.reviewer, fixer: (a) => defaults.fixer(a) });
  const d = ctx.state; assert.equal(d.findings['F-1'].attempts, 3); assert.equal(d.findings['F-1'].status, 'OPEN');
  assert.equal(d.items.T1.hold.kind, 'blocked'); assert.notEqual(d.items.T1.verification, 'verified');
  assert.equal(d.items.T2.delivery, 'committed', 'other work goes on');
  // Guidance releases it and the attempts start again.
  ctx.store.transact((x, emit) => resolveBlocker(ctx, x, emit, d.items.T1.hold.blocker, { resolution: 'Use the constant' }));
  let seen = ''; await drive(ctx, { fixer(a) { seen = read(ctx.root, a.w.packet); write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1'; // done\n"); return defaults.fixer(a); } });
  assert.match(seen, /Use the constant/); assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('findings that stay open after the extra cycles never lead to a verified task', async (t) => {
  const { ctx } = makeProject(t, { settings: { review: { minReviews: 5, extraCycles: 1, attemptsPerFinding: 10 }, capabilities: { enabled: false } } }); start(ctx, [task('T1')]); let n = 0;
  await drive(ctx, {
    reviewer(a) { const r = defaults.reviewer(a); r.verdict = 'changes_requested'; r.findings = [finding({ title: `Problem ${a.w.cycle}` })]; return r; },
    fixer(a) { write(a.dir, 'src/t1.mjs', `export const t1 = () => 't1'; // ${n++}\n`); return defaults.fixer(a); },
  });
  const i = ctx.state.items.T1; assert.equal(i.cycle, 6); assert.equal(i.hold.kind, 'blocked'); assert.equal(i.delivery, 'none');
});

test('a failing test becomes a finding, and the passing test closes it', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  await drive(ctx, {
    builder(a) { const r = defaults.builder(a); write(a.dir, 'src/t1.mjs', "export const t1 = () => 'wrong';\n"); return r; },
    fixer(a) { write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1';\n"); return defaults.fixer(a); },
  });
  const d = ctx.state; const f = Object.values(d.findings)[0]; assert.equal(f.source, 'test'); assert.equal(f.status, 'VERIFIED'); assert.equal(d.items.T1.delivery, 'committed');
  assert.ok(Object.values(d.evidence).some((e) => e.status === 'FAILED') && Object.values(d.evidence).some((e) => e.status === 'PASSED'));
});

test('clean review cycles reuse test evidence instead of running tests again', async (t) => {
  const { ctx } = withCopies(t); start(ctx, [task('T1')]); await drive(ctx);
  const d = ctx.state; assert.equal(Object.values(d.evidence).filter((e) => e.item === 'T1').length, 1, 'one test file was affected and it ran once'); assert.equal(d.items.T1.testing.avoided, 1, 'the unrelated base test was not run');
  assert.deepEqual(Object.values(d.evidence).filter((e) => e.item !== 'T1').map((e) => e.purpose), ['branch'], 'at the end only the check that was left out runs once on the branch: the task result is reused for the same content');
});

test('independent tasks run at once, and tasks that share files do not', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2'), task('T3', { files: ['src/t1.mjs', 'src/t3.mjs', 'tests/t3.test.mjs'] }), task('T4', { dependsOn: ['T2'] })]);
  const first = await advance(ctx); assert.deepEqual(first.started.map((w) => w.item).sort(), ['T1', 'T2']);
  assert.match(first.skipped.find((s) => s.item === 'T3').why, /same files/); assert.equal(first.skipped.some((s) => s.item === 'T4'), false);
  const again = await advance(ctx); assert.deepEqual(again.started.map((w) => w.id), first.started.map((w) => w.id), 'unused tickets are repeated, not duplicated');
  for (const w of first.started) { const id = launch(ctx, w); finish(ctx, w, id, defaults.builder({ dir: path.join(ctx.root, ctx.state.items[w.item].workspace), item: ctx.state.items[w.item] })); }
  await drive(ctx, { builder(a) { if (a.item.id !== 'T3') return defaults.builder(a); const r = defaults.builder(a); return r; } });
  for (const id of ['T1', 'T2', 'T3', 'T4']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
});

test('the worker limit counts every agent, including ones started outside the plan', async (t) => {
  const { ctx } = makeProject(t, { settings: { concurrency: { maxWorkers: 3, reviewers: 1 }, capabilities: { enabled: false } } }); start(ctx, ['T1', 'T2', 'T3', 'T4', 'T5'].map((x) => task(x)));
  agentStarted(ctx, { agentId: 'outside', agentType: 'Explore' });
  const r = await advance(ctx); assert.equal(r.started.length, 2); assert.equal(r.capacity.active, 3); assert.equal(r.capacity.free, 0);
  assert.equal(launchDecision(ctx, { prompt: 'look around', agentType: 'Explore' }).allow, false);
});

test('a conflict with a newer commit goes to a fixer and is reviewed again', async (t) => {
  const { root, ctx } = withCopies(t, { files: { 'src/shared.mjs': 'export const list = [\n];\n' } });
  const both = (id) => task(id, { files: [`src/${id.toLowerCase()}.mjs`, `tests/${id.toLowerCase()}.test.mjs`] });
  start(ctx, [both('T1'), both('T2')]); let fixed = '';
  await drive(ctx, {
    builder(a) { const r = defaults.builder(a); write(a.dir, 'src/shared.mjs', `export const list = [\n  '${a.item.id}',\n];\n`); return r; },
    fixer(a) { const file = read(a.dir, 'src/shared.mjs'); if (file.includes('<<<<<<<')) { fixed = file; write(a.dir, 'src/shared.mjs', "export const list = [\n  'T1',\n  'T2',\n];\n"); } return defaults.fixer(a); },
  });
  const d = ctx.state; assert.ok(fixed || Object.values(d.findings).some((f) => f.category === 'scope'), JSON.stringify(Object.values(d.findings)));
  assert.deepEqual(['T1', 'T2'].map((x) => d.items[x].delivery), ['committed', 'committed'], JSON.stringify(Object.values(d.blockers)));
  assert.match(read(root, 'src/shared.mjs'), /'T1',\n {2}'T2'/); assert.equal(read(root, 'src/shared.mjs').includes('<<<<'), false);
});

test('reviews by the author, by hand or with gaps are refused', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const [b] = (await advance(ctx)).started; const author = launch(ctx, b); const item = () => ctx.state.items.T1;
  finish(ctx, b, author, defaults.builder({ dir: path.join(ctx.root, item().workspace), item: item() }));
  await run(ctx, { watch: false }); const [w] = (await advance(ctx)).started; assert.equal(w.role, 'reviewer'); launch(ctx, w); const ok = defaults.reviewer({ d: ctx.state, item: item(), w });
  assert.match(completeWorker(ctx, w.id, { ticket: w.id, ...ok }, { runtime: false }).reason, /cannot be entered by hand/);
  assert.match(finish(ctx, w, ctx.state.workers[w.id].agentId, { ...ok, acceptance: [] }).reason, /every acceptance criterion/);
  assert.match(finish(ctx, w, ctx.state.workers[w.id].agentId, { ...ok, verdict: 'changes_requested' }).reason, /without a finding/);
  ctx.store.transact((d) => { d.workers[w.id].agentId = author; }); assert.match(finish(ctx, w, author, ok).reason, /cannot review it/);
  assert.equal(item().cycle, 0);
});

test('content that changes after the last review is tested and reviewed again', async (t) => {
  const { ctx } = makeProject(t, FIVE); start(ctx, [task('T1')]); let touched = false;
  await drive(ctx, { reviewer(a) { const r = defaults.reviewer(a); if (a.w.cycle === 5) { touched = true; setImmediate(() => {}); fs.appendFileSync(path.join(a.dir, 'src/t1.mjs'), '// late change\n'); } return r; } });
  const i = ctx.state.items.T1; assert.ok(touched); assert.equal(i.cycle, 6); assert.equal(i.delivery, 'committed'); assert.equal(reviewsOf(ctx.state, i).at(-1).mode, 'delta'); assert.match(read(ctx.root, 'src/t1.mjs'), /late change/);
  const runs = Object.values(ctx.state.evidence).filter((e) => e.item === 'T1').sort((a, b) => a.n - b.n); assert.equal(runs[0].state, 'INVALIDATED', 'the result for the older content no longer counts'); assert.equal(runs.at(-1).state, 'PASSED');
});

test('a secret in the change stops the task before it is committed', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); const key = ['AK', 'IA', 'ABCDEFGHIJ', 'KLMNOP'].join('');
  await drive(ctx, { builder(a) { const r = defaults.builder(a); fs.appendFileSync(path.join(a.dir, 'src/t1.mjs'), `// ${key}\n`); return r; } });
  const d = ctx.state; assert.equal(d.items.T1.delivery, 'none'); assert.match(Object.values(d.blockers)[0].evidence, /secret/i); assert.equal(JSON.stringify(d.blockers).includes(key), false);
});

test('uncommitted work and staged files of the user are left alone', async (t) => {
  const { root, ctx } = makeProject(t); write(root, 'notes.txt', 'mine'); write(root, 'src/base.mjs', 'export const base = 1; // mine\n'); git(root, 'add', 'notes.txt');
  start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.match(git(root, 'status', '--porcelain'), /A {2}notes\.txt/); assert.match(read(root, 'src/base.mjs'), /mine/);
  assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['src/t1.mjs', 'tests/t1.test.mjs']);
});

test('the shared folder strategy works without extra working copies', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { workspace: { strategy: 'shared' }, capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2 } } }); start(ctx, [task('T1'), task('T2')]);
  await drive(ctx); assert.deepEqual(['T1', 'T2'].map((x) => ctx.state.items[x].delivery), ['committed', 'committed'], JSON.stringify(Object.values(ctx.state.blockers)));
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1); assert.equal(git(root, 'branch', '--list').split('\n').length, 1);
});

test('a change in scope after approval needs a new approval', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]);
  ctx.store.transact((d, emit) => acceptPlan(ctx, d, emit, { items: [task('T2', { dependsOn: ['T1'], acceptance: ['Something else'] })] }, [], { strict: false }));
  await drive(ctx); const d = ctx.state; assert.equal(d.items.T1.delivery, 'committed'); assert.equal(d.items.T2.impl, 'proposed'); assert.ok(Object.values(d.approvals).some((a) => a.status === 'pending' && a.kind === 'scope'));
  approveAll(ctx); await drive(ctx); assert.equal(ctx.state.items.T2.delivery, 'committed');
});

test('gates and decisions hold only the tasks that need them', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'security-approval', title: 'Security approves the login design' }] }), task('T2')]);
  await drive(ctx); assert.equal(ctx.state.items.T2.delivery, 'committed'); assert.equal(ctx.state.items.T1.impl, 'proposed');
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G1', { evidence: 'looks fine' })), /only be cleared by the user/);
  ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1')); approveAll(ctx); await drive(ctx); assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('a focused review that leaves a criterion out does not create work, and the final one must answer', async (t) => {
  const { ctx } = makeProject(t, FIVE); start(ctx, [task('T1', { acceptance: ['works', 'is described'] })]); let refused = 0;
  await drive(ctx, { reviewer(a) { const r = defaults.reviewer(a); if (a.w.cycle > 1) r.acceptance[1] = { id: 'AC-2', result: 'NOT_VERIFIED', evidence: 'outside the focus' }; if (a.w.cycle === 5) { refused++; r.acceptance[1].result = 'MET'; } return r; }, fixer() { throw new Error('nothing to fix'); } });
  const d = ctx.state; assert.equal(Object.keys(d.findings).length, 0); assert.equal(refused, 1); assert.equal(d.items.T1.delivery, 'committed'); assert.equal(d.items.T1.acceptance[1].cycle, 5);
  const other = makeProject(t, FIVE); start(other.ctx, [task('T1')]); await drive(other.ctx, { reviewer(a) { const r = defaults.reviewer(a); if (a.w.cycle === 5) r.acceptance[0] = { id: 'AC-1', result: 'NOT_VERIFIED', evidence: 'could not check' }; return r; }, fixer: () => null }, { rounds: 8 }); assert.equal(other.ctx.state.findings['F-1'].requirement, 'AC-1'); assert.notEqual(other.ctx.state.items.T1.verification, 'verified');
});

test('an independent reviewer settles a finding that the fixer calls wrong, once', async (t) => {
  const claim = (a) => { const r = defaults.reviewer(a); if (a.w.cycle === 1) { r.verdict = 'changes_requested'; r.findings = [{ severity: 'high', title: 'It returns the wrong name', expected: 't1', actual: 'T1', evidence: 'reading the code' }]; } return r; };
  const dispute = ({ d, item }) => ({ status: 'completed', summary: 'Nothing is wrong', fixes: findingsOf(d, item).filter((f) => ['OPEN', 'REOPENED'].includes(f.status)).map((f) => ({ finding: f.id, result: 'not_fixed', explanation: 'The test shows it returns t1' })) });
  const answer = (result) => (a) => { const r = claim(a); r.verified = findingsOf(a.d, a.item).filter((f) => f.status === 'DISPUTED').map((f) => ({ finding: f.id, result, evidence: 'ran it' })); return r; };
  const one = makeProject(t, FIVE); start(one.ctx, [task('T1')]); let packet = ''; let fixers = 0; await drive(one.ctx, { reviewer(a) { if (a.w.cycle === 2) packet = read(one.root, a.w.packet); return answer('withdrawn')(a); }, fixer: (a) => { fixers++; return dispute(a); } });
  const d = one.ctx.state; assert.equal(fixers, 1); assert.match(packet, /Disputed findings[\s\S]*The test shows it returns t1/); assert.equal(d.findings['F-1'].status, 'WITHDRAWN'); assert.equal(d.items.T1.delivery, 'committed'); assert.equal(d.items.T1.cycle, 5);
  const two = makeProject(t, FIVE); start(two.ctx, [task('T1')]); await drive(two.ctx, { reviewer: answer('reopened'), fixer: dispute }); const f = two.ctx.state.findings['F-1']; assert.equal(f.status, 'REOPENED'); assert.equal(f.attempts, 3); assert.equal(two.ctx.state.items.T1.hold.kind, 'blocked', 'after that the user is asked');
  const three = makeProject(t, FIVE); start(three.ctx, [task('T1')]); await assert.rejects(drive(three.ctx, { reviewer(a) { const r = claim(a); if (a.w.cycle === 2) r.verified = [{ finding: 'F-1', result: 'withdrawn', evidence: 'x' }]; return r; }, fixer: (a) => { write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1'; // checked\n"); return defaults.fixer(a); } }), /Only a disputed finding can be withdrawn/);
});

test('in the shared folder a file joins the task only when its agent names it', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { workspace: { strategy: 'shared' }, capabilities: { enabled: false } } }); start(ctx, [task('T1')]);
  await drive(ctx, { builder(a) { const r = defaults.builder(a); write(a.dir, 'notes/user.txt', 'mine'); write(a.dir, 'src/extra.mjs', 'export const x = 1;\n'); return { ...r, files: ['src/extra.mjs'] }; } });
  assert.equal(ctx.state.items.T1.delivery, 'committed', JSON.stringify(Object.values(ctx.state.blockers)));
  assert.deepEqual(git(root, 'show', '--name-only', '--format=', ctx.state.items.T1.commit).split('\n').sort(), ['src/extra.mjs', 'src/t1.mjs', 'tests/t1.test.mjs']); assert.match(git(root, 'status', '--porcelain'), /notes\//);
});

test('a commit by the user counts for a task only when it is exactly the reviewed change', async (t) => {
  for (const extra of [true, false]) {
    const { root, ctx } = makeProject(t, { settings: { commits: { auto: false } } }); start(ctx, [task('T1')]); await drive(ctx);
    const ask = () => Object.values(ctx.state.approvals).find((x) => x.kind === 'commit-task'); assert.equal(ask()?.status, 'pending'); const snap = ctx.state.snapshots[ctx.state.items.T1.snapshot];
    git(root, 'checkout', snap.commit, '--', ...snap.files); if (extra) write(root, 'other.txt', 'x'); git(root, 'add', ...snap.files, ...(extra ? ['other.txt'] : [])); git(root, 'commit', '-q', '-m', 'mine');
    await advance(ctx);
    // With another file in it, the commit is not T1's; but all of T1 is in it, so nothing of T1 is left to commit. The user's
    // commit changes files of a task not committed yet, so it is held, and its blocker says why.
    if (extra) { const head = git(root, 'rev-parse', 'HEAD'); assert.equal(ctx.state.items.T1.delivery, 'none'); assert.deepEqual(ctx.state.items.T1.contentIn?.commits, [head]); assert.equal(ask().status, 'superseded'); assert.match(ask().history.at(-1).note, /nothing is left to commit/);
      assert.equal(ctx.state.commits[head].status, 'held'); assert.ok(openBlockers(ctx.state).some((x) => x.source === 'commit-held' && x.commit === head), 'the held commit has its blocker'); } else { assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.equal(ctx.state.items.T1.commit, git(root, 'rev-parse', 'HEAD')); assert.equal(ask().status, 'superseded');
      await advance(ctx); const sha = ctx.state.items.T1.commit; assert.ok(!Object.values(ctx.state.approvals).some((x) => x.kind === 'commit' && x.decision === sha && x.status === 'pending'), 'the adopted commit is not asked about again'); assert.equal(ctx.state.commits[sha].status, 'verified'); assert.equal(ctx.state.items.T1.workspace, '', 'its working copy is removed'); assert.ok(!fs.existsSync(path.join(root, '.devpilot', 'worktrees', 'T1'))); }
  }
});

test('without pull requests every check runs once on the committed branch, and a failure there is reported', async (t) => {
  const env = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nconst { file } = JSON.parse(fs.readFileSync('tests/data.json', 'utf8'));\ntest('mode', () => assert.equal(fs.readFileSync(file, 'utf8'), 'on'));\n";
  const { root, ctx } = makeProject(t, { files: { 'tests/env.test.mjs': env, 'tests/data.json': '{ "file": "src/mode.txt" }', 'src/mode.txt': 'on' } }); start(ctx, [task('T1')]);
  await drive(ctx, { builder(a) { const r = defaults.builder(a); write(a.dir, 'src/mode.txt', 'off'); return { ...r, files: ['src/mode.txt'] }; } });
  assert.equal(ctx.state.items.T1.delivery, 'committed', 'the analysis does not see this use, so the task check passes');
  assert.equal(ctx.state.meta.wholeChecked?.head, git(root, 'rev-parse', 'HEAD')); assert.ok(ctx.state.meta.wholeChecked.failed.some((u) => /env/.test(u)), JSON.stringify(ctx.state.meta.wholeChecked));
  const open = () => openBlockers(ctx.state).filter((b) => b.source === 'whole'); assert.equal(open().length, 1);
  await run(ctx, { watch: false, sleep: async () => {} }); assert.equal(open().length, 1, 'asked once');
});

test('the user can accept the remaining risk of a review finding, never of a failing check', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); let once = true;
  await drive(ctx, { reviewer(a) { const r = defaults.reviewer(a); if (once) { once = false; r.verdict = 'changes_requested'; r.findings = [{ severity: 'high', title: 'The name could be clearer', file: 'src/t1.mjs', expected: 'A clear name', actual: 'A short name', correction: 'Rename it', evidence: 'src/t1.mjs:1' }]; } return r; } }, { rounds: 30 });
  const f = Object.values(ctx.state.findings)[0]; assert.ok(['OPEN', 'REOPENED'].includes(f.status), f.status); assert.ok(openBlockers(ctx.state).some((b) => b.findings.includes(f.id)), 'a fix that changes nothing ends in a question to the user');
  const { askToAcceptRisk } = await import('../src/lib/review.mjs');
  assert.throws(() => ctx.store.transact((d, emit) => askToAcceptRisk(ctx, d, emit, f.id, '')), /--reason/);
  const a = ctx.store.transact((d, emit) => askToAcceptRisk(ctx, d, emit, f.id, 'Naming is agreed in a later task'));
  ctx.store.transact((d, emit) => { d.findings['F-99'] = { ...d.findings[f.id], id: 'F-99', source: 'test', history: [] }; }); assert.throws(() => ctx.store.transact((d, emit) => askToAcceptRisk(ctx, d, emit, 'F-99', 'x')), /has to be corrected/); ctx.store.transact((d) => { delete d.findings['F-99']; });
  approveAll(ctx); await drive(ctx);
  assert.equal(ctx.state.findings[f.id].status, 'ACCEPTED_RISK'); assert.equal(ctx.state.findings[f.id].acceptedIn, a.id); assert.equal(ctx.state.items.T1.verification, 'verified', JSON.stringify(Object.values(ctx.state.blockers)));
});

test('in the shared folder nothing the change needs is left out silently, and nothing of the user is taken', async (t) => {
  const shared = { workspace: { strategy: 'shared' }, capabilities: { enabled: false } };
  // A tracked file the agent edited but did not name becomes a finding; naming it in the fix takes it into the commit.
  // (The hook records the agent's edits; here the scripted agent records its own.)
  let p = makeProject(t, { settings: shared, files: { 'docs/usage.md': '# Usage\n' } }); start(p.ctx, [task('T1')]); const edited = (ctx, f) => ctx.store.transact((d) => { d.items.T1.edited = [f]; });
  await drive(p.ctx, { builder(a) { const r = defaults.builder(a); fs.appendFileSync(path.join(a.dir, 'docs/usage.md'), 'T1 is new.\n'); edited(p.ctx, 'docs/usage.md'); return r; }, fixer(a) { return { status: 'completed', summary: 'Named it', fixes: findingsOf(a.d, a.item).filter((f) => ['OPEN', 'REOPENED'].includes(f.status)).map((f) => ({ finding: f.id, result: 'fixed', files: f.file ? [f.file] : [], explanation: 'It is part of the change' })) }; } });
  assert.ok(Object.values(p.ctx.state.findings).some((f) => f.key === 'unnamed:docs/usage.md'), 'reported'); assert.equal(p.ctx.state.items.T1.delivery, 'committed', JSON.stringify(Object.values(p.ctx.state.blockers)));
  assert.ok(git(p.root, 'show', '--name-only', '--format=', p.ctx.state.items.T1.commit).split('\n').includes('docs/usage.md')); assert.equal(p.ctx.state.items.T1.files.length, new Set(p.ctx.state.items.T1.files).size);
  // A file the agent did not edit is probably the user's: it is left out, and the user is told.
  p = makeProject(t, { settings: shared, files: { 'docs/usage.md': '# Usage\n' } }); start(p.ctx, [task('T1')]);
  await drive(p.ctx, { builder(a) { const r = defaults.builder(a); fs.appendFileSync(path.join(a.dir, 'docs/usage.md'), 'USER: unfinished\n'); return r; } });
  assert.equal(p.ctx.state.items.T1.delivery, 'committed'); assert.ok(!Object.values(p.ctx.state.findings).some((f) => /usage/.test(f.key ?? '')));
  assert.ok(!git(p.root, 'show', '--name-only', '--format=', p.ctx.state.items.T1.commit).split('\n').includes('docs/usage.md')); assert.deepEqual(p.ctx.state.items.T1.leftOut, ['docs/usage.md']);
  assert.ok(notices(p.ctx).some((n) => /leaves out docs\/usage\.md/.test(n.text))); assert.match(read(p.root, 'docs/usage.md'), /USER: unfinished/);
  // A named file that holds the user's draft is not committed with it, and a copy of the draft is kept.
  p = makeProject(t, { settings: shared }); write(p.root, 'README.md', '# Readme\nmy private draft\n'); start(p.ctx, [task('T1')]); let undone = false;
  await drive(p.ctx, { builder(a) { const r = defaults.builder(a); fs.appendFileSync(path.join(a.dir, 'README.md'), '- T1 added\n'); return { ...r, files: ['README.md'] }; }, fixer(a) { write(a.dir, 'README.md', '# Readme\nmy private draft\n'); undone = true; return defaults.fixer(a); } });
  assert.ok(undone); assert.ok(!git(p.root, 'log', '--name-only', '--format=').split('\n').includes('README.md') || !git(p.root, 'show', 'HEAD:README.md').includes('draft'), 'the draft is not committed'); assert.match(read(p.root, 'README.md'), /my private draft/); assert.match(read(p.root, '.devpilot/drafts/T1/README.md'), /my private draft/);
  // Untracked files of the user that the code reads by folder are not the task's problem.
  p = makeProject(t, { settings: shared }); write(p.root, 'data/my-notes.txt', 'mine'); start(p.ctx, [task('T1')]);
  await drive(p.ctx, { builder(a) { const r = defaults.builder(a); write(a.dir, 'src/t1.mjs', "import path from 'node:path';\nexport const t1 = () => 't1';\nexport const where = path.join(process.cwd(), 'data');\n"); return r; } });
  assert.equal(p.ctx.state.items.T1.delivery, 'committed', JSON.stringify(Object.values(p.ctx.state.findings).map((f) => f.title)));
});

test('in the shared folder a file of the user that the change imports is asked about, then committed by the user', async (t) => {
  const p = makeProject(t, { settings: { workspace: { strategy: 'shared' }, capabilities: { enabled: false } } }); write(p.root, 'src/helper.mjs', 'export const h = 1;\n'); start(p.ctx, [task('T1')]);
  const builder = (a) => { const r = defaults.builder(a); write(a.dir, 'src/t1.mjs', "import { h } from './helper.mjs';\nexport const t1 = () => 't1' + (h - 1 ? '' : '');\n"); return r; };
  await drive(p.ctx, { builder });
  const b = openBlockers(p.ctx.state).find((x) => x.source === 'outside'); assert.ok(b, JSON.stringify(Object.values(p.ctx.state.findings).map((f) => f.title))); assert.deepEqual(b.files, ['src/helper.mjs']);
  assert.equal(p.ctx.state.items.T1.delivery, 'none', 'nothing is committed without the file'); assert.ok(!Object.values(p.ctx.state.findings).some((f) => f.key === 'outside:src/helper.mjs'), 'not a task for the agent');
  git(p.root, 'add', 'src/helper.mjs'); git(p.root, 'commit', '-qm', 'helper');
  await drive(p.ctx, { builder }); assert.equal(p.ctx.state.items.T1.delivery, 'committed', JSON.stringify(openBlockers(p.ctx.state).map((x) => x.title))); assert.equal(p.ctx.state.blockers[b.id].status, 'resolved');
});

test('the branch check does not blame a task for a check that failed before the work started', async (t) => {
  const old = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('old', () => assert.equal(1, 2));\n";
  const { ctx } = makeProject(t, { files: { 'tests/old.test.mjs': old } }); start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.deepEqual(ctx.state.meta.wholeChecked?.alreadyFailing, ['tests/old.test.mjs']); assert.deepEqual(ctx.state.meta.wholeChecked.commits, [ctx.state.items.T1.commit]); assert.equal(openBlockers(ctx.state).filter((b) => b.source === 'whole').length, 0);
  // A new failure in a file that already had one is the work's.
  const both = `${old}import fs from 'node:fs';\nconst { file } = JSON.parse(fs.readFileSync('tests/data.json', 'utf8'));\ntest('mode', () => assert.equal(fs.readFileSync(file, 'utf8'), 'on'));\n`;
  const p = makeProject(t, { files: { 'tests/old.test.mjs': both, 'tests/data.json': '{ "file": "src/mode.txt" }', 'src/mode.txt': 'on' } }); start(p.ctx, [task('T1')]);
  await drive(p.ctx, { builder(a) { const r = defaults.builder(a); write(a.dir, 'src/mode.txt', 'off'); return { ...r, files: ['src/mode.txt'] }; } });
  assert.equal(openBlockers(p.ctx.state).filter((b) => b.source === 'whole').length, 1, JSON.stringify(p.ctx.state.meta.wholeChecked));
});

test('a task stops waiting for another once the files it uses are committed', async (t) => {
  const p = makeProject(t); start(p.ctx, [task('T1'), task('T2')]); const { reconcile } = await import('../src/lib/engine.mjs');
  p.ctx.store.transact((d) => { d.items.T2.after = ['T1']; d.items.T2.afterFiles = ['src/shared.mjs']; });
  reconcile(p.ctx); assert.deepEqual(p.ctx.state.items.T2.after, ['T1'], 'still waits while the file is not committed');
  write(p.root, 'src/shared.mjs', 'export const s = 1;\n'); git(p.root, 'add', 'src/shared.mjs'); git(p.root, 'commit', '-qm', 'shared');
  reconcile(p.ctx); assert.deepEqual(p.ctx.state.items.T2.after, []);
});

test('sensitive areas include common spellings of authentication and schema files, also under a spec folder', async (t) => {
  const { ctx } = makeProject(t); const { sensitiveFiles } = await import('../src/lib/review.mjs');
  const files = ['src/auth-utils.ts', 'src/user_auth.py', 'src/AuthService.ts', 'src/authorisation.js', 'api/schemas/user.json', 'src/user.schema.ts', 'src/UserSchema.ts', 'api/spec/auth/login.ts'];
  assert.deepEqual(sensitiveFiles(ctx, [...files, 'src/author.ts', 'src/oauth-test.md', 'tests/auth/login.test.ts']), files);
});

test('a task about speed gets the performance reviewer in its concurrency cycle, other tasks the focused reviewer', async (t) => {
  const { ctx } = makeProject(t, FIVE); start(ctx, [task('T1', { title: 'Keep the search response time under 200 ms' }), task('T2')]); const seen = {};
  await drive(ctx, { reviewer(a) { (seen[a.item.id] ??= []).push(a.w.agent); return defaults.reviewer(a); } });
  assert.ok(seen.T1.includes('performance-reviewer'), seen.T1.join(', ')); assert.ok(!seen.T2.includes('performance-reviewer'), seen.T2.join(', '));
});

// T2 uses T1's new file; T1 does not use T2's. Tasks whose new files use each other wait for each other instead (T8, FO-10).
test('when a task that another one uses is refused at its commit, the other is not committed alone', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { workspace: { strategy: 'shared' } } }); start(ctx, [task('T1'), task('T2')]);
  const spec = (n) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${n} } from '../src/${n}.mjs';\ntest('${n}', () => assert.ok(${n}()));\n`;
  const mark = (id, ...files) => ctx.store.transact((d) => { d.items[id].edited = [...new Set([...(d.items[id].edited ?? []), ...files])]; });
  // The project's hook refuses every commit that holds T1's file.
  const hook = path.join(root, '.git', 'hooks', 'pre-commit'); fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nif git diff --cached --name-only | grep -q "src/t1.mjs"; then echo not now >&2; exit 1; fi\nexit 0\n', { mode: 0o755 });
  await drive(ctx, {
    builder(a) { const id = a.item.id; const n = id.toLowerCase();
      // T2's check reads its file without loading it, so it passes on T2's own content; T2's commit needs T1's.
      if (id === 'T1') { write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1';\n"); write(a.dir, 'tests/t1.test.mjs', spec('t1')); }
      else { write(a.dir, 'src/t2.mjs', "import { t1 } from './t1.mjs';\nexport const t2 = () => t1() + '2';\n"); write(a.dir, 'tests/t2.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\ntest('t2', () => assert.match(fs.readFileSync('src/t2.mjs', 'utf8'), /t2/));\n"); }
      mark(id, `src/${n}.mjs`, `tests/${n}.test.mjs`);
      return { status: 'completed', summary: `${id} done` }; },
  }, { rounds: 40 });
  assert.ok(openBlockers(ctx.state).some((b) => b.item === 'T1' && b.source === 'commit'), 'T1 was refused');
  assert.equal(ctx.state.items.T2.delivery, 'none', 'T2 waits for T1');
  assert.doesNotMatch(git(root, 'ls-tree', '--name-only', '-r', 'HEAD'), /src\/t[12]\.mjs/);
});

test('two tasks that use each other wait for each other, so a half that would break is not committed first', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { workspace: { strategy: 'shared' } } }); start(ctx, [task('T1'), task('T2')]);
  const spec = (n) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${n} } from '../src/${n}.mjs';\ntest('${n}', () => assert.ok(${n}()));\n`;
  const mark = (id, ...files) => ctx.store.transact((d) => { d.items[id].edited = [...new Set([...(d.items[id].edited ?? []), ...files])]; });
  await drive(ctx, {
    builder(a) { const id = a.item.id; const n = id.toLowerCase(); const o = id === 'T1' ? 't2' : 't1';
      write(a.dir, `src/${n}.mjs`, `import * as other from './${o}.mjs';\nexport const ${n} = () => '${n}';\nexport const both${id} = () => ${n}() + typeof other;\n`); write(a.dir, `tests/${n}.test.mjs`, spec(n)); mark(id, `src/${n}.mjs`, `tests/${n}.test.mjs`);
      return { status: 'completed', summary: `${id} done` }; },
    reviewer(a) { const r = defaults.reviewer(a); if (a.item.id === 'T2') { r.verdict = 'changes_requested'; r.findings = [{ severity: 'high', title: `T2 is wrong ${a.w.cycle}-${a.w.id}`, expected: 'x', actual: 'y', evidence: 'src/t2.mjs:1', file: 'src/t2.mjs' }]; } return r; },
  }, { rounds: 40 });
  assert.equal(ctx.state.items.T1.delivery, 'none', 'T1 waits for T2, which is never verified');
  assert.doesNotMatch(git(root, 'ls-tree', '--name-only', '-r', 'HEAD'), /src\/t1\.mjs/);
});

test('a check whose output names no test still tells a new failure from an old one', async (t) => {
  const lint = "import fs from 'node:fs';\nconst bad = fs.readdirSync('src').filter((f) => fs.readFileSync('src/' + f, 'utf8').includes('DRAFT'));\nfor (const f of bad) console.log('src/' + f + ': DRAFT is not allowed');\nprocess.exit(bad.length ? 1 : 0);\n";
  const { ctx } = makeProject(t, { files: { 'lint.mjs': lint, 'src/old.mjs': '// DRAFT from before\nexport const old = 1;\n' }, settings: { tests: { discover: [{ pattern: 'tests/**/*.test.mjs', command: ['node', '--test', '{file}'] }], units: [{ id: 'lint', command: ['node', 'lint.mjs'], scope: 'delivery' }] } } });
  start(ctx, [task('T1')]);
  await drive(ctx, { builder(a) { const r = defaults.builder(a); write(a.dir, 'src/t1.mjs', "// DRAFT: added by the task\nexport const t1 = () => 't1';\n"); return r; } });
  const whole = openBlockers(ctx.state).filter((b) => b.source === 'whole'); assert.equal(whole.length, 1, JSON.stringify(ctx.state.meta.wholeChecked)); assert.match(whole[0].title, /lint/);
});

test('when a hook of the project refuses a commit in the shared folder, what the user had staged is left as it was', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { workspace: { strategy: 'shared' } } }); start(ctx, [task('T1')]);
  write(root, 'notes.txt', 'mine\n'); git(root, 'add', 'notes.txt');
  const hook = path.join(root, '.git', 'hooks', 'pre-commit'); fs.mkdirSync(path.dirname(hook), { recursive: true }); fs.writeFileSync(hook, '#!/bin/sh\necho lint failed >&2\nexit 1\n', { mode: 0o755 });
  await drive(ctx, {}, { rounds: 12 });
  assert.equal(ctx.state.items.T1.delivery, 'none'); assert.deepEqual(git(root, 'diff', '--cached', '--name-only').split('\n').filter(Boolean), ['notes.txt']);
  fs.rmSync(hook); git(root, 'commit', '-qm', 'my note'); assert.equal(git(root, 'show', '--name-only', '--format=', 'HEAD'), 'notes.txt');
  await drive(ctx); assert.equal(ctx.state.items.T1.delivery, 'committed', JSON.stringify(openBlockers(ctx.state).map((b) => b.title)));
});

test('a fixer that is blocked is heard: its reason becomes a blocker and the finding is not called wrong', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  await drive(ctx, { ...bug, fixer: () => ({ status: 'blocked', summary: 'The test database is not reachable', blockers: ['The test database at the address in .env does not answer'] }) }, { rounds: 12 });
  const f = ctx.state.findings['F-1']; assert.equal(f.status, 'OPEN'); assert.ok(!f.disputed);
  const b = openBlockers(ctx.state).find((x) => x.item === 'T1'); assert.match(b?.title ?? '', /test database/); assert.equal(ctx.state.items.T1.delivery, 'none');
});

test('acceptance by people, a live test and release readiness are separate phases that never hold back the work', async (t) => {
  const { phases } = await import('../src/lib/lifecycle.mjs');
  const { ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'uat', title: 'The product owner tries the new page' }, { kind: 'live-integration', title: 'Runs against the staging service' }, { kind: 'release', title: 'Release notes are approved' }] })]);
  await drive(ctx); const i = ctx.state.items.T1; assert.equal(i.delivery, 'committed');
  const at = (p) => phases(ctx.state.items.T1).find((x) => x.phase === p).status;
  assert.deepEqual(['implementation', 'technical verification', 'live integration', 'user acceptance', 'release readiness', 'quality assurance', 'production'].map(at), ['done', 'done', 'waiting', 'waiting', 'waiting', 'not_applicable', 'not_applicable']);
  assert.throws(() => ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G1', { evidence: 'it looked fine' })), /only be cleared by the user/);
  ctx.store.transact((d, emit) => clearGate(ctx, d, emit, 'T1-G2', { evidence: 'staging run 42 passed' })); assert.equal(at('live integration'), 'done');
  ctx.store.transact((d, emit) => requestGate(ctx, d, emit, 'T1-G1')); approveAll(ctx); await advance(ctx); assert.equal(at('user acceptance'), 'done'); assert.equal(at('release readiness'), 'waiting');
  const { finalReport } = await import('../src/lib/report.mjs'); assert.match(finalReport(ctx), /T1 waits for release readiness/);
});

test('a later review can replace a finding: it is superseded, names its replacement and counts nowhere as open', async (t) => {
  const { metrics, finalReport } = await import('../src/lib/report.mjs'); const { verificationProblems } = await import('../src/lib/review.mjs');
  const replace = (extra) => (a) => { const r = defaults.reviewer(a); if (a.w.cycle === 1) { r.verdict = 'changes_requested'; r.acceptance[0].result = 'PARTIAL'; r.findings = [finding({ severity: 'critical' })]; } if (a.w.cycle === 2) { r.verdict = 'changes_requested'; r.verified = r.verified.filter((v) => v.finding !== 'F-1'); r.findings = [finding({ title: 'The value comes from the wrong field', supersedes: ['F-1'], ...extra })]; } return r; };
  let n = 0; const fixer = (a) => { write(a.dir, 'src/t1.mjs', `export const t1 = () => 't1'; // fix ${++n}\n`); return defaults.fixer(a); };
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); let packet = '';
  await drive(ctx, { reviewer(a) { if (a.w.cycle === 2) packet = read(ctx.root, a.w.packet); return replace({})(a); }, fixer });
  const d = ctx.state; const old = d.findings['F-1']; const now = d.findings['F-2'];
  assert.equal(old.status, 'SUPERSEDED'); assert.equal(old.supersededBy, 'F-2'); assert.deepEqual(now.supersedes, ['F-1']); assert.equal(now.status, 'VERIFIED');
  assert.deepEqual(old.history.map((h) => h.status), ['OPEN', 'FIXED', 'SUPERSEDED']); assert.deepEqual(reviewsOf(d, d.items.T1)[1].superseded, ['F-1']);
  assert.match(packet, /"supersedes"/); assert.equal(d.items.T1.delivery, 'committed', JSON.stringify(Object.values(d.blockers)));
  const m = metrics(ctx); assert.equal(m.findings.superseded, 1); assert.equal(m.findings.open, 0); assert.equal(m.findings.verified, 1);
  assert.deepEqual(verificationProblems(ctx, d, d.items.T1).filter((p) => ['OPEN_FINDINGS', 'UNCHECKED_FIXES'].includes(p.code)), []);
  assert.ok(!notices(ctx).some((x) => x.key === 'finding:F-1'), 'a replaced finding is not told as open');
  assert.match(finalReport(ctx), /1 replaced by later findings/);
  // A replacement must be about a finding of the task that is still being worked on, and must block what the old one blocked.
  const bad = async (extra, why) => { const p = makeProject(t); start(p.ctx, [task('T1')]); await assert.rejects(drive(p.ctx, { reviewer: replace(extra), fixer }), why); };
  await bad({ supersedes: ['F-9'] }, /F-9 is not a finding of T1/);
  await bad({ severity: 'low' }, /must block it too/);
});

test('a high finding of a security review is told at once, even when its title does not say security', async (t) => {
  let n = 0; const fixer = (a) => { write(a.dir, 'src/t1.mjs', `export const t1 = () => 't1'; // fix ${++n}\n`); return defaults.fixer(a); };
  const told = {}; let packet = '', root = ''; const reviewer = (a) => { if (a.w.cycle === 1) packet = read(root, a.w.packet); const r = defaults.reviewer(a); if (a.w.cycle === 1 || a.w.cycle === 3) { r.verdict = 'changes_requested'; r.findings = [finding({ title: `Wrong value in cycle ${a.w.cycle}`, requirement: '' })]; } return r; };
  const p = makeProject(t, FIVE); const { ctx } = p; root = p.root; start(ctx, [task('T1')]);
  await drive(ctx, { reviewer, fixer }, { onRound: () => { for (const x of notices(ctx)) told[x.key] = x.text; } });
  const all = findingsOf(ctx.state, ctx.state.items.T1); const first = all.find((f) => f.cycle === 1); const sec = all.find((f) => f.cycle === 3);
  assert.ok(first && sec, JSON.stringify(all.map((f) => [f.id, f.cycle])));
  const r3 = reviewsOf(ctx.state, ctx.state.items.T1).find((r) => r.cycle === 3); assert.equal(r3.responsibility, 'R3'); assert.match(r3.focus, /^R3 security and data integrity/);
  assert.equal(sec.dimension, 'security'); assert.equal(first.dimension, undefined);
  assert.match(told[`finding:${sec.id}`] ?? '', /High security finding in T1: Wrong value in cycle 3/);
  assert.equal(told[`finding:${first.id}`], undefined, 'a high finding about something else waits for the status');
  assert.match(packet, /"category": "security \| correctness/);
});

test('each evidence record names the acceptance criteria and the findings it was for', async (t) => {
  const { finalReport } = await import('../src/lib/report.mjs');
  // In the project folder the full run on the branch repeats the check, and the report shows that newer record. Separate
  // working copies keep the task's record as the latest one, which is what this test reads.
  const { ctx } = withCopies(t); start(ctx, [task('T1', { acceptance: ['returns its name', 'is tested'] })]);
  await drive(ctx, {
    builder(a) { const r = defaults.builder(a); write(a.dir, 'src/t1.mjs', "export const t1 = () => 'wrong';\n"); return r; },
    fixer(a) { write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1';\n"); return defaults.fixer(a); },
  });
  const d = ctx.state; const f = Object.values(d.findings).find((x) => x.key === 'test:tests/t1.test.mjs'); assert.ok(f);
  const runs = Object.values(d.evidence).filter((e) => e.unit === 'tests/t1.test.mjs' && e.item === 'T1');
  const failed = runs.find((e) => e.status === 'FAILED'); const passed = runs.find((e) => e.status === 'PASSED');
  assert.deepEqual(failed.acceptance, ['AC-1', 'AC-2']); assert.deepEqual(failed.findings, [f.id], 'the failure is linked to the finding it opened');
  assert.ok(passed.findings.includes(f.id), 'the passing run is linked to the finding it closed');
  assert.match(finalReport(ctx), new RegExp(`for T1 AC-1, AC-2, findings ${f.id}`));
  // Records of earlier versions have neither field and still read.
  ctx.store.transact((x) => { for (const e of Object.values(x.evidence)) { delete e.acceptance; delete e.findings; } });
  assert.match(finalReport(ctx), /## Tests/);
});
