// WS-A2 T9 (BR-1a, DP-016b): continuing DevPilot's work on an existing branch that does not hold its commits, by the
// user's typed adoption, without creating or switching any branch; and no checks while a commit is blocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { drive, git, start, task, tempDir, write } from './helpers.mjs';
import { createContext } from '../src/lib/context.mjs';
import { initProject } from '../src/lib/bootstrap.mjs';
import { openBlockers, resolveBlocker } from '../src/lib/blockers.mjs';
import { Git } from '../src/lib/git.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { reconcile } from '../src/lib/engine.mjs';
import { doctor } from '../src/lib/doctor.mjs';
import { overview, statusText } from '../src/lib/report.mjs';
import * as policy from '../src/lib/branch-policy.mjs';

// Added by T9; looked up when used, so that the tests run (and fail) on the code before it.
const requestAdoption = (...a) => policy.requestAdoption(...a);
const ROOT = path.resolve('.');
const cli = (root, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: '' } });

/** main and feature/existing have diverged; DevPilot is set up on main, with a route to main. */
function setup(t, settings = {}) {
  const root = tempDir(t); git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid'); git(root, 'config', 'core.autocrlf', 'false');
  write(root, 'package.json', '{"name":"sample","type":"module","private":true}\n'); write(root, 'src/base.mjs', 'export const base = 1;\n');
  write(root, 'tests/base.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { base } from '../src/base.mjs';\ntest('base', () => assert.equal(base, 1));\n");
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Existing project');
  git(root, 'checkout', '-q', '-b', 'feature/existing'); write(root, 'src/feature.mjs', 'export const feature = 1;\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Feature work before DevPilot');
  git(root, 'checkout', '-q', 'main'); write(root, 'src/hotfix.mjs', 'export const hotfix = 1;\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Hotfix on main');
  const origin = tempDir(t, 'devpilot-origin-'); git(origin, 'init', '-q', '--bare', '-b', 'main'); git(root, 'remote', 'add', 'origin', origin); git(root, 'push', '-q', 'origin', '--all');
  initProject(root, { name: 'Sample', settings: { concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 }, capabilities: { enabled: false }, delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, ...settings } });
  return { root, ctx: createContext(root, { session: 'session-1' }) };
}
const events = (ctx, type) => ctx.store.readJournal().entries.filter((e) => e.type === type);
const typed = (ctx, id, answer = 'approved') => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, answer, { source: 'user-prompt', text: `${answer === 'approved' ? 'approve' : 'reject'} ${id}` }));
const adopt = (ctx) => ctx.store.transact((d, emit) => requestAdoption(ctx, d, emit));
const tested = (ctx, id) => events(ctx, 'task.tested').filter((e) => e.item === id).length;

/** Scenario A: T1 verified on main, then the user checks out the diverged feature branch. */
async function verifiedThenSwitched(t, settings) {
  const p = setup(t, settings); start(p.ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]);
  await drive(p.ctx, {}, { rounds: 1 }); git(p.root, 'switch', '-q', 'feature/existing'); await drive(p.ctx);
  return p;
}

test('T9 (a, j): after a typed adoption T1 is committed on the feature branch and T2 follows; main is untouched', async (t) => {
  const { root, ctx } = await verifiedThenSwitched(t);
  assert.equal(ctx.state.items.T1.delivery, 'none');
  const wrong = openBlockers(ctx.state).find((b) => b.code === 'WRONG_BRANCH' || b.code === 'BRANCH_DIVERGED');
  assert.ok(wrong, 'a branch blocker is open'); assert.match(wrong.title, /devpilot branch adopt/); assert.doesNotMatch(wrong.title, /Switch back/i);
  const checks = await doctor(createContext(root)); assert.match(checks.find((c) => c.name === 'Branch').text, /devpilot branch adopt/);
  const mainBefore = git(root, 'rev-parse', 'main'); const refsBefore = git(root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags'); const worktrees = () => git(root, 'worktree', 'list', '--porcelain').split('\n').filter((l) => !l.startsWith('HEAD ')).join('\n'); const worktreesBefore = worktrees();
  const before = { approvals: Object.values(ctx.state.approvals).map((a) => [a.id, a.status]), findings: Object.keys(ctx.state.findings).length, evidence: Object.keys(ctx.state.evidence ?? {}).length };
  const a = adopt(ctx); assert.equal(a.kind, 'branch-adoption'); assert.equal(a.status, 'pending');
  assert.equal(ctx.state.meta.branch.name, 'main', 'nothing changes before the answer');
  typed(ctx, a.id); reconcile(ctx);
  assert.equal(ctx.state.meta.branch.name, 'feature/existing'); assert.equal(events(ctx, 'branch.adopted').length, 1);
  assert.equal(openBlockers(ctx.state).filter((b) => b.code === 'WRONG_BRANCH' || b.code === 'BRANCH_DIVERGED').length, 0);
  // Earlier answers, findings and evidence are kept as they were.
  for (const [id, status] of before.approvals) assert.equal(ctx.state.approvals[id].status, status, id);
  assert.equal(Object.keys(ctx.state.findings).length, before.findings); assert.equal(Object.keys(ctx.state.evidence ?? {}).length, before.evidence);
  // The feature branch's own commit waits for its own decision.
  const theirs = Object.values(ctx.state.commits).filter((c) => !c.item); assert.equal(theirs.length, 1); assert.equal(theirs[0].status, 'unexpected');
  await drive(ctx);
  for (const x of Object.values(ctx.state.approvals)) if (x.status === 'pending' && x.kind === 'commit') typed(ctx, x.id);
  await drive(ctx);
  assert.equal(git(root, 'branch', '--show-current'), 'feature/existing');
  assert.notEqual(ctx.state.items.T1.delivery, 'none'); assert.ok(git(root, 'merge-base', '--is-ancestor', ctx.state.items.T1.commit, 'feature/existing') === '');
  assert.notEqual(ctx.state.items.T2.verification, 'none', 'the dependent task went on');
  assert.equal(git(root, 'rev-parse', 'main'), mainBefore, 'main is untouched');
  assert.equal(worktrees(), worktreesBefore, 'no worktree was made or removed');
  const refsAfter = git(root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags');
  assert.deepEqual(refsAfter.split('\n').filter((l) => !l.startsWith('refs/heads/feature/existing ')), refsBefore.split('\n').filter((l) => !l.startsWith('refs/heads/feature/existing ')), 'no branch or tag was made, moved or removed besides the commits on the adopted branch');
  assert.match(cli(root, 'status').stdout, /Adopted from "main" in A-\d+/);
});

test('T9 with 0.2.3: a branch blocker that 0.2.3 saved, which says to switch back, is replaced by one that names the adoption; the adoption then continues the work', async (t) => {
  const { root, ctx } = await verifiedThenSwitched(t);
  // The state as 0.2.3 left it: its branch blocker has no code and says to switch back, and nothing of the diverged notice exists.
  const old = 'Work started on "main", but the project is now on "feature/existing". Switch back to continue.';
  ctx.store.transact((d) => {
    for (const b of Object.values(d.blockers)) if (b.status === 'open' && (b.code === 'WRONG_BRANCH' || b.code === 'BRANCH_DIVERGED')) { b.status = 'resolved'; b.resolution = 'not in 0.2.3'; }
    const at = new Date(ctx.now()).toISOString(); // the fields as 0.2.3 saved them
    d.blockers['B-90'] = { id: 'B-90', item: 'T1', kind: 'technical', title: old, evidence: '', source: 'commit', options: [], recommended: '', findings: [], decision: null, codes: [], affects: ['T2'], status: 'open', at, history: [{ at, event: 'opened' }], risks: ['1 other task(s) wait while it is open: T2'], owner: 'coordinator' };
    delete d.meta.branch.diverged; delete d.meta.branch.adoptions;
  });
  const before = { approvals: Object.values(ctx.state.approvals).map((a) => [a.id, a.status]), findings: Object.values(ctx.state.findings).map((f) => [f.id, f.status]) };
  // Before the first pass the views already say what works on the checked-out branch, not to switch back; the saved record is unchanged.
  const shown = overview(ctx).blockers.find((b) => b.id === 'B-90');
  assert.match(shown.title, /^Work started on "main", but the project is now on "feature\/existing"\. To continue on "feature\/existing", run "devpilot branch adopt"/);
  assert.equal(shown.recommended, 'devpilot branch adopt'); assert.doesNotMatch(statusText(ctx), /Switch back/i);
  assert.equal(ctx.state.blockers['B-90'].title, old);
  reconcile(ctx);
  const legacy = ctx.state.blockers['B-90']; assert.notEqual(legacy.status, 'open', 'the blocker of 0.2.3 is closed');
  assert.match(legacy.resolution, /devpilot branch adopt/);
  const now = openBlockers(ctx.state); assert.ok(now.some((b) => b.code === 'BRANCH_DIVERGED' && /devpilot branch adopt/.test(b.title)), JSON.stringify(now.map((b) => b.title)));
  assert.ok(!now.some((b) => /Switch back/i.test(b.title)), 'no open blocker says to switch back');
  const a = adopt(ctx); typed(ctx, a.id); reconcile(ctx);
  assert.equal(ctx.state.meta.branch.name, 'feature/existing'); assert.equal(openBlockers(ctx.state).filter((b) => b.source === 'branch' || /Work started on/.test(b.title)).length, 0);
  await drive(ctx); for (const x of Object.values(ctx.state.approvals)) if (x.status === 'pending' && x.kind === 'commit') typed(ctx, x.id); await drive(ctx);
  assert.equal(git(root, 'merge-base', '--is-ancestor', ctx.state.items.T1.commit, 'feature/existing'), '');
  assert.notEqual(ctx.state.items.T2.verification, 'none', 'the dependent task went on');
  for (const [id, status] of before.approvals) assert.equal(ctx.state.approvals[id].status, status, id);
  for (const [id, status] of before.findings) assert.equal(ctx.state.findings[id].status, status, id);
});

test('T9 with 0.2.3: with no branch checked out, the blocker that 0.2.3 saved stays, since no notice would replace it', async (t) => {
  const { root, ctx } = await verifiedThenSwitched(t, { commits: { auto: false } });
  const old = 'Work started on "main", but the project is now on "feature/existing". Switch back to continue.';
  ctx.store.transact((d) => {
    for (const b of Object.values(d.blockers)) if (b.status === 'open' && (b.code === 'WRONG_BRANCH' || b.code === 'BRANCH_DIVERGED')) { b.status = 'resolved'; b.resolution = 'not in 0.2.3'; }
    const at = new Date(ctx.now()).toISOString();
    d.blockers['B-90'] = { id: 'B-90', item: 'T1', kind: 'technical', title: old, evidence: '', source: 'commit', options: [], recommended: '', findings: [], decision: null, codes: [], affects: ['T2'], status: 'open', at, history: [{ at, event: 'opened' }], risks: [], owner: 'coordinator' };
    delete d.meta.branch.diverged;
  });
  git(root, 'checkout', '-q', '--detach'); reconcile(ctx); reconcile(ctx);
  assert.equal(ctx.state.blockers['B-90'].status, 'open', 'verified work waits, and a blocker still says so');
  assert.equal(overview(ctx).blockers.find((b) => b.id === 'B-90').title, old, 'with no branch checked out it is shown as saved');
  git(root, 'switch', '-q', 'feature/existing'); reconcile(ctx);
  assert.notEqual(ctx.state.blockers['B-90'].status, 'open'); assert.ok(openBlockers(ctx.state).some((b) => b.code === 'BRANCH_DIVERGED'));
});

test('T9 with 0.2.3: on a branch that holds every DevPilot commit, the blocker that 0.2.3 saved is shown as work that continues by itself, and the next pass continues', async (t) => {
  const { root, ctx } = await verifiedThenSwitched(t);
  git(root, 'switch', '-q', '-c', 'mine', 'main');
  const old = 'Work started on "main", but the project is now on "mine". Switch back to continue.';
  ctx.store.transact((d) => {
    for (const b of Object.values(d.blockers)) if (b.status === 'open' && (b.code === 'WRONG_BRANCH' || b.code === 'BRANCH_DIVERGED')) { b.status = 'resolved'; b.resolution = 'not in 0.2.3'; }
    const at = new Date(ctx.now()).toISOString();
    d.blockers['B-90'] = { id: 'B-90', item: 'T1', kind: 'technical', title: old, evidence: '', source: 'commit', options: [], recommended: '', findings: [], decision: null, codes: [], affects: ['T2'], status: 'open', at, history: [{ at, event: 'opened' }], risks: [], owner: 'coordinator' };
    delete d.meta.branch.diverged;
  });
  const shown = overview(ctx).blockers.find((b) => b.id === 'B-90');
  assert.match(shown.title, /"mine" holds the last commit DevPilot saw on "main", so work continues on "mine" by itself/);
  assert.doesNotMatch(shown.title, /branch adopt|Switch back/i); assert.equal(shown.recommended, '');
  reconcile(ctx);
  assert.equal(ctx.state.meta.branch.name, 'mine'); assert.notEqual(ctx.state.blockers['B-90'].status, 'open');
});

test('T9: before the next pass, status, doctor and an old blocker say the same: work continues by itself on a branch that holds it, and an own branch is advised on a pull request target', async (t) => {
  const { root, ctx } = await verifiedThenSwitched(t); const old = (to) => `Work started on "main", but the project is now on "${to}". Switch back to continue.`;
  const views = async () => ({ status: statusText(ctx), doctor: (await doctor(createContext(root))).find((c) => c.name === 'Branch') });
  // A new branch at the commit DevPilot saw last: the next pass goes on there, so nothing asks for an adoption.
  git(root, 'switch', '-q', '-c', 'mine', 'main'); let v = await views();
  assert.match(v.status, /"mine" holds the last commit DevPilot saw on "main", so work continues on "mine" by itself/); assert.doesNotMatch(v.status, /^Work belongs|verified work waits/m);
  assert.match(v.doctor.text, /work continues on "mine" by itself/); assert.notEqual(v.doctor.ok, false, 'not a problem'); assert.doesNotMatch(v.doctor.text, /branch adopt/);
  reconcile(ctx); assert.equal(ctx.state.meta.branch.name, 'mine', 'and the pass does that'); v = await views(); assert.equal(v.doctor, undefined);
  // Back on main, the pull request target, which holds everything too. The setup allowed commits there, so the next pass goes on without a question, and all three say that.
  git(root, 'switch', '-q', 'main');
  ctx.store.transact((d) => { d.blockers['B-91'] = { id: 'B-91', item: 'T1', kind: 'technical', title: old('main').replace('Work started on "main"', 'Work started on "mine"'), evidence: '', source: 'commit', options: [], recommended: '', findings: [], decision: null, codes: [], affects: [], status: 'open', at: new Date(ctx.now()).toISOString(), history: [], risks: [], owner: 'coordinator' }; });
  const three = async () => { const x = await views(); return [x.status, x.doctor.text, overview(ctx).blockers.find((b) => b.id === 'B-91').title]; };
  assert.equal(policy.commitAllowed(ctx.state, 'main'), true);
  for (const x of await three()) { assert.match(x, /work continues on "main" by itself.*You allowed commits there.*check out your own branch/); assert.doesNotMatch(x, /need your typed approval|branch adopt/); }
  // Without that approval the advice is to use an own branch.
  ctx.store.transact((d) => { for (const [id, x] of Object.entries(d.approvals)) if (x.kind === 'protected-branch') delete d.approvals[id]; });
  for (const x of await three()) { assert.match(x, /"main" is the target of pull requests.*Check out your own branch/); assert.match(x, /commits there need your typed approval/); assert.doesNotMatch(x, /by itself|branch adopt|does not continue/); }
  // The same while a merge is in progress there, because an adoption of a target is always refused.
  const mergeHead = path.join(root, '.git', 'MERGE_HEAD'); fs.writeFileSync(mergeHead, `${git(root, 'rev-parse', 'feature/existing')}\n`);
  assert.doesNotMatch((await views()).status, /branch adopt/); fs.rmSync(mergeHead);
  reconcile(ctx); assert.equal(ctx.state.meta.branch.name, 'main', 'the pass goes on there, and a commit then needs the approval');
  // A protected branch that is no target: work continues, and the approval it needs is named.
  git(root, 'switch', '-q', '-c', 'develop'); v = await views();
  for (const x of [v.status, v.doctor.text]) assert.match(x, /work continues on "develop" by itself.*protected, so commits there need your typed approval/);
  // A branch without DevPilot's work still needs the adoption.
  git(root, 'switch', '-q', 'feature/existing'); v = await views();
  assert.match(v.status, /Work belongs to "main", not to "feature\/existing": verified work waits.*devpilot branch adopt/); assert.equal(v.doctor.ok, false);
});

test('T9 (b, c): only a typed answer adopts, and a HEAD that moved since the request supersedes it', async (t) => {
  const { root, ctx } = await verifiedThenSwitched(t);
  const a = adopt(ctx);
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'dialog', text: 'approve' })), /typ/i);
  write(root, 'src/other.mjs', 'export const other = 1;\n'); git(root, 'add', 'src/other.mjs'); git(root, 'commit', '-q', '-m', 'Moved on after the request');
  typed(ctx, a.id); reconcile(ctx);
  assert.equal(ctx.state.meta.branch.name, 'main', 'not adopted'); assert.equal(ctx.state.approvals[a.id].status, 'superseded');
  assert.equal(events(ctx, 'branch.adopted').length, 0); assert.equal(events(ctx, 'branch.adoption-refused').length, 1);
  // Asked again, it is bound to the new HEAD and applies.
  const again = adopt(ctx); assert.notEqual(again.id, a.id); typed(ctx, again.id); reconcile(ctx);
  assert.equal(ctx.state.meta.branch.name, 'feature/existing');
});

test('T9 (d, e, f, h): a target branch, an incompatible history, a pull request being created and a detached HEAD are refused', async (t) => {
  // (d) Work belongs to the feature branch, and main, the target, is checked out.
  { const { root, ctx } = await verifiedThenSwitched(t); const a = adopt(ctx); typed(ctx, a.id); reconcile(ctx); git(root, 'switch', '-q', 'main'); assert.throws(() => adopt(ctx), (e) => e.code === 'ADOPT_TARGET'); }
  // (e) A commit DevPilot made on main and has not delivered is not in the feature branch.
  { const { root, ctx } = setup(t, { delivery: { provider: 'none', authorized: false, routes: [] } }); start(ctx, [task('T1')]);
    ctx.store.transact((d, emit) => policy.askBranchApproval(ctx, d, emit, 'commit', 'main')); for (const x of Object.values(ctx.state.approvals)) if (x.status === 'pending' && x.kind === 'protected-branch') typed(ctx, x.id);
    await drive(ctx); assert.ok(ctx.state.items.T1.commit, 'T1 is committed on main');
    git(root, 'switch', '-q', 'feature/existing'); assert.throws(() => adopt(ctx), (e) => e.code === 'ADOPT_HISTORY' && /incompatible/.test(e.message));
    reconcile(ctx); const div = openBlockers(ctx.state).find((b) => b.code === 'BRANCH_DIVERGED'); assert.match(div.title, /Merge "main" into "feature\/existing" yourself/); assert.doesNotMatch(div.title, /devpilot branch adopt/); }
  // (f) A pull request record in state "creating".
  { const { ctx } = await verifiedThenSwitched(t); const a = adopt(ctx); ctx.store.transact((d) => { d.prs['main:x'] = { key: 'main:x', state: 'creating' }; }); typed(ctx, a.id); reconcile(ctx);
    assert.equal(ctx.state.meta.branch.name, 'main'); assert.match(ctx.state.approvals[a.id].problem, /being created/); }
  // (h) A detached HEAD, and a state without the ID of this copy.
  { const { root, ctx } = await verifiedThenSwitched(t); git(root, 'switch', '-q', '--detach', 'HEAD'); assert.throws(() => adopt(ctx), (e) => e.code === 'ADOPT_DETACHED');
    git(root, 'switch', '-q', 'feature/existing'); ctx.store.transact((d) => { delete d.meta.copy; }); assert.throws(() => adopt(ctx), (e) => ['ADOPT_COPY', 'COPY_CHANGED'].includes(e.code)); /* the saved state refuses first (PV-13) */ }
});

test('T9 (g): an approved adoption is applied exactly once, also when the pass that applies it is repeated', async (t) => {
  const { ctx } = await verifiedThenSwitched(t);
  const a = adopt(ctx); typed(ctx, a.id); reconcile(ctx); reconcile(ctx); reconcile(ctx);
  assert.equal(events(ctx, 'branch.adopted').length, 1); assert.equal(ctx.state.meta.branch.adoptions.length, 1); assert.ok(ctx.state.approvals[a.id].applied);
});

test('T9 (i): a diverged branch checked out before the work starts is told once, before the first builder starts', async (t) => {
  const { root, ctx } = setup(t); start(ctx, [task('T1')]); git(root, 'switch', '-q', 'feature/existing');
  await drive(ctx, {}, { rounds: 1 });
  const all = ctx.store.readJournal().entries; const notice = all.findIndex((e) => e.type === 'branch.diverged'); const builder = all.findIndex((e) => e.type === 'worker.reserved');
  assert.ok(notice >= 0, 'the notice is raised'); assert.ok(builder === -1 || notice < builder, 'before the first builder');
  assert.equal(openBlockers(ctx.state).filter((b) => b.code === 'BRANCH_DIVERGED').length, 1);
  await drive(ctx, {}, { rounds: 2 }); assert.equal(events(ctx, 'branch.diverged').length, 1, 'told once');
  git(root, 'switch', '-q', 'main'); reconcile(ctx); assert.equal(openBlockers(ctx.state).filter((b) => b.code === 'BRANCH_DIVERGED').length, 0, 'closed when the working branch is back');
});

test('T9 (k), DP-016b: no checks run while the commit is blocked; one fresh run after adoption; a secret added meanwhile stops the commit', async (t) => {
  {
    const { root, ctx } = await verifiedThenSwitched(t); const runs = tested(ctx, 'T1');
    fs.appendFileSync(path.join(root, 'src/t1.mjs'), '// edited while the commit waits\n');
    await drive(ctx, {}, { rounds: 5 }); assert.equal(tested(ctx, 'T1'), runs, 'no checks while blocked');
    const a = adopt(ctx); typed(ctx, a.id); await drive(ctx);
    assert.equal(tested(ctx, 'T1'), runs + 1, 'exactly one fresh run'); assert.notEqual(ctx.state.items.T1.delivery, 'none');
  }
  {
    const { root, ctx } = await verifiedThenSwitched(t); const key = ['AK', 'IA', 'ABCDEFGHIJ', 'KLMNOP'].join('');
    fs.appendFileSync(path.join(root, 'src/t1.mjs'), `// ${key}\n`);
    const a = adopt(ctx); typed(ctx, a.id); await drive(ctx);
    assert.equal(ctx.state.items.T1.delivery, 'none', 'not committed'); assert.ok(openBlockers(ctx.state).some((b) => b.item === 'T1' && /secret/i.test(`${b.title} ${b.evidence}`)));
  }
});

test('T9: a branch that holds every DevPilot commit still continues without an adoption (R1), and status says so', async (t) => {
  const { root, ctx } = setup(t); start(ctx, [task('T1')]); await drive(ctx, {}, { rounds: 1 });
  git(root, 'switch', '-q', '-c', 'feature/new'); await drive(ctx);
  assert.equal(ctx.state.meta.branch.name, 'feature/new'); assert.equal(events(ctx, 'branch.continued').length, 1);
  assert.equal(Object.values(ctx.state.approvals).filter((a) => a.kind === 'branch-adoption').length, 0);
  assert.match(cli(root, 'status').stdout, /Continued from "main"/);
});

test('T9: a commit of DevPilot\'s own that was interrupted before it was recorded is not taken for a foreign one by an adoption', async (t) => {
  const { root, ctx } = await verifiedThenSwitched(t);
  // As if T1's commit had been made on the feature branch and DevPilot stopped before recording it.
  git(root, 'add', '--', ...ctx.state.snapshots[ctx.state.items.T1.snapshot].files); git(root, 'commit', '-q', '-m', 'Add T1', '-m', 'DevPilot-Task: T1');
  const sha = git(root, 'rev-parse', 'HEAD');
  const a = adopt(ctx); typed(ctx, a.id); reconcile(ctx);
  // T11-a: lastSeen never moves past a commit without a record, so it is recorded as T1's commit: exactly its reviewed content.
  assert.equal(ctx.state.meta.branch.name, 'feature/existing'); assert.equal(ctx.state.commits[sha]?.item, 'T1', 'recorded as T1\'s commit, not as foreign'); assert.equal(ctx.state.commits[sha].status, 'verified'); assert.equal(ctx.state.items.T1.commit, sha);
  assert.equal(Object.values(ctx.state.approvals).filter((x) => x.kind === 'commit' && x.decision === sha).length, 0, 'no inclusion request for it');
});

/** DevPilot set up on main, then the diverged feature branch checked out: no work has started (BA-1 to BA-6). */
function switched(t, settings) { const p = setup(t, settings); start(p.ctx, [task('T1')]); git(p.root, 'switch', '-q', 'feature/existing'); return p; }
const diverged = (ctx) => openBlockers(ctx.state).filter((b) => b.code === 'BRANCH_DIVERGED');
const filesOf = (root, sha) => [...new Set(git(root, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--root', '-z', sha).split('\0').filter(Boolean))];
const gitError = (t, when) => { const run = Git.prototype.run; t.mock.method(Git.prototype, 'run', function (args, opts) { if (when(args)) throw Object.assign(new Error('git log failed: simulated'), { name: 'DevPilotError', code: 'GIT_FAILED' }); return run.call(this, args, opts); }); };

test('T9 BA-1: the commits of an adopted branch, and new ones after it, are read with a fixed number of Git commands', (t) => {
  const measure = (n) => {
    const { root, ctx } = switched(t);
    for (let i = 0; i < n; i++) git(root, 'commit', '-q', '--allow-empty', '-m', `Own work ${i}`);
    write(root, 'src/extra.mjs', 'export const extra = 1;\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Own file');
    const a = adopt(ctx); typed(ctx, a.id);
    let m = t.mock.method(Git.prototype, 'run'); reconcile(ctx); const adopting = m.mock.callCount(); m.mock.restore();
    assert.equal(ctx.state.meta.branch.name, 'feature/existing');
    // The feature branch's first commit, the n empty ones and the one with a file: each recorded with the files diff-tree lists.
    const theirs = Object.values(ctx.state.commits).filter((c) => !c.item); assert.equal(theirs.length, n + 2);
    for (const c of theirs) assert.deepEqual(c.files, filesOf(root, c.sha), c.subject);
    for (let i = 0; i < n; i++) git(root, 'commit', '-q', '--allow-empty', '-m', `Later work ${i}`);
    m = t.mock.method(Git.prototype, 'run'); reconcile(ctx); const later = m.mock.callCount(); m.mock.restore();
    assert.equal(Object.values(ctx.state.commits).filter((c) => !c.item).length, 2 * n + 2);
    return { adopting, later };
  };
  const few = measure(2); const many = measure(40);
  assert.ok(many.adopting - few.adopting < 10, `adopting: ${few.adopting} Git commands for 4 commits, ${many.adopting} for 42`);
  assert.ok(many.later - few.later < 10, `noticing: ${few.later} Git commands for 2 new commits, ${many.later} for 40`);
});

test('T9 BA-2: a last seen commit that is gone still gives a range; without any, the request is refused; a Git error is the request\'s problem', (t) => {
  { const { ctx } = switched(t); ctx.store.transact((d) => { d.meta.branch.lastSeen = 'f'.repeat(40); });
    const a = adopt(ctx); assert.match(a.details.join('\n'), /no longer in the repository/);
    typed(ctx, a.id); reconcile(ctx); assert.equal(ctx.state.meta.branch.name, 'feature/existing');
    assert.deepEqual(Object.values(ctx.state.commits).filter((c) => !c.item).map((c) => c.subject), ['Feature work before DevPilot'], 'commits already in the target need no decision'); }
  { const { ctx } = switched(t, { delivery: { provider: 'simulated', authorized: true, routes: [{ id: 'release', target: 'release' }] } });
    ctx.store.transact((d) => { d.meta.branch.lastSeen = 'f'.repeat(40); d.meta.branch.baseline = 'e'.repeat(40); });
    assert.throws(() => adopt(ctx), (e) => e.code === 'ADOPT_UNKNOWN' && /cannot tell which commits/.test(e.message)); }
  { const { ctx } = switched(t); const a = adopt(ctx); typed(ctx, a.id);
    gitError(t, (args) => args[0] === 'log' && args.includes('--name-only')); reconcile(ctx); t.mock.restoreAll();
    assert.match(ctx.state.approvals[a.id].problem, /Git could not read the branch/); assert.equal(ctx.state.meta.branch.name, 'main');
    assert.equal(events(ctx, 'branch.adoption-refused').length, 1); reconcile(ctx);
    const again = adopt(ctx); assert.notEqual(again.id, a.id, 'asking again gives a new request'); typed(ctx, again.id); reconcile(ctx); assert.equal(ctx.state.meta.branch.name, 'feature/existing'); }
});

test('T9 BA-3, BA-6: the diverged blocker comes back on every visit, and not after the user resolved it until the branch moves', (t) => {
  const { root, ctx } = switched(t); reconcile(ctx); assert.equal(diverged(ctx).length, 1);
  git(root, 'switch', '-q', 'main'); reconcile(ctx); assert.equal(diverged(ctx).length, 0);
  git(root, 'switch', '-q', 'feature/existing'); reconcile(ctx); assert.equal(diverged(ctx).length, 1, 'the same branch at the same HEAD again');
  const b = diverged(ctx)[0]; ctx.store.transact((d, emit) => resolveBlocker(ctx, d, emit, b.id, { resolution: 'Known; I decide later', by: 'user' }));
  reconcile(ctx); reconcile(ctx); assert.equal(diverged(ctx).length, 0, 'not opened again for the same branch and HEAD');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'More feature work'); reconcile(ctx); assert.equal(diverged(ctx).length, 1, 'opened again once the branch moved');
});

test('T9 BA-4: the blocker names what works on the checked-out branch, and follows the branch', async (t) => {
  const { root, ctx } = switched(t); const a = adopt(ctx); typed(ctx, a.id); reconcile(ctx);
  git(root, 'switch', '-q', 'main'); reconcile(ctx);
  const onTarget = diverged(ctx); assert.equal(onTarget.length, 1); assert.match(onTarget[0].title, /"main" is the target of pull requests.*Check out your own branch/); assert.doesNotMatch(onTarget[0].title, /devpilot branch adopt/);
  const checks = await doctor(createContext(root)); const text = checks.find((c) => c.name === 'Branch').text; assert.match(text, /Check out your own branch/); assert.doesNotMatch(text, /devpilot branch adopt/);
  assert.doesNotMatch(cli(root, 'status').stdout, /devpilot branch adopt/);
  git(root, 'switch', '-q', '-c', 'other', 'main'); git(root, 'commit', '-q', '--allow-empty', '-m', 'Other work'); reconcile(ctx);
  const now = diverged(ctx); assert.equal(now.length, 1); assert.match(now[0].title, /^"other" is checked out/); assert.match(now[0].title, /devpilot branch adopt/);
  assert.equal(ctx.state.blockers[onTarget[0].id].status, 'resolved', 'the blocker for main was replaced');
});

test('T9 BA-5: the request names an unrelated history, the hold it clears and pull requests open on the service', async (t) => {
  { const { root, ctx } = switched(t);
    ctx.store.transact((d) => { d.meta.branch.hold = { reason: 'The branch history was changed outside DevPilot', at: '2026-12-26T00:00:00Z', head: 'x' }; });
    const { createProvider } = await import('../src/providers/index.mjs'); const p = await createProvider(ctx.config.delivery, { git: ctx.git, root });
    const pr = await p.createPullRequest({ source: 'feature/existing', target: 'main', title: 'Existing feature', body: '' });
    const r = cli(root, 'branch', 'adopt'); assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`already open on the service from "feature/existing": #${pr.id ?? pr.number} to "main"`)); assert.match(r.stdout, /The adoption clears this hold/); }
  { const { root, ctx } = switched(t); git(root, 'switch', '-q', '--orphan', 'lone'); write(root, 'lone.txt', 'alone\n'); git(root, 'add', 'lone.txt'); git(root, 'commit', '-q', '-m', 'Unrelated start');
    const a = adopt(ctx); assert.match(a.details.join('\n'), /"lone" shares no history with "main"/); assert.doesNotMatch(a.details.join('\n'), /has no commits DevPilot did not make/); }
});

test('T9 BA-7: a commit whose subject or the user\'s log settings would hide it from the range is still recorded', (t) => {
  const { root, ctx } = switched(t);
  git(root, 'commit', '-q', '--allow-empty', '-m', 'Odd \x1f subject');
  // A signed commit while log.showSignature is set, where this machine can sign with an SSH key.
  const key = path.join(tempDir(t, 'devpilot-key-'), 'key'); const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { encoding: 'utf8', windowsHide: true });
  let signed = false;
  if (made.status === 0) {
    git(root, 'config', 'gpg.format', 'ssh'); git(root, 'config', 'user.signingkey', key.replace(/\\/g, '/'));
    signed = spawnSync('git', ['commit', '-q', '-S', '--allow-empty', '-m', 'Signed work'], { cwd: root, encoding: 'utf8', windowsHide: true }).status === 0;
  }
  git(root, 'config', 'log.showSignature', 'true');
  const a = adopt(ctx); typed(ctx, a.id); reconcile(ctx); assert.equal(ctx.state.meta.branch.name, 'feature/existing');
  const subjects = Object.values(ctx.state.commits).filter((c) => !c.item).map((c) => c.subject);
  assert.ok(subjects.includes('Odd \x1f subject'), subjects.join(' | '));
  if (signed) assert.ok(subjects.includes('Signed work'), subjects.join(' | ')); else t.diagnostic('no SSH signing here: the signed commit was not tried');
  // New commits after the adoption are read the same way.
  git(root, 'commit', '-q', '--allow-empty', '-m', 'Later \x1f odd'); reconcile(ctx);
  assert.ok(Object.values(ctx.state.commits).some((c) => c.subject === 'Later \x1f odd'));
});

test('T9 BA-8: a commit only on the local target, not yet pushed, is counted and recorded', (t) => {
  const { root, ctx } = switched(t);
  git(root, 'switch', '-q', 'main'); write(root, 'src/local.mjs', 'export const local = 1;\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Unpushed on main');
  git(root, 'switch', '-q', 'feature/existing'); git(root, 'merge', '-q', '--no-edit', 'main');
  const a = adopt(ctx); assert.match(a.details.join('\n'), /3 commit\(s\) on "feature\/existing" were not made by DevPilot/);
  typed(ctx, a.id); reconcile(ctx);
  assert.ok(Object.values(ctx.state.commits).some((c) => !c.item && c.subject === 'Unpushed on main'), 'the unpushed commit waits for a decision');
});

test('T9 BA-9: a pass on a diverged branch runs a fixed number of Git commands, however many commits DevPilot made', (t) => {
  const measure = (n) => {
    const { root, ctx } = setup(t); start(ctx, [task('T1')]);
    const shas = []; for (let i = 0; i < n; i++) { git(root, 'commit', '-q', '--allow-empty', '-m', `DevPilot work ${i}`); shas.push(git(root, 'rev-parse', 'HEAD')); }
    // Entered as DevPilot's own verified commits, not delivered, as a long task list would leave them.
    ctx.store.transact((d) => { shas.forEach((sha, i) => { d.commits[sha] = { sha, item: 'T1', files: [], subject: `DevPilot work ${i}`, status: 'verified', at: '2026-12-26T00:00:00Z', n: Object.keys(d.commits).length + 1 }; }); d.meta.branch.lastSeen = shas.at(-1); });
    git(root, 'switch', '-q', 'feature/existing'); reconcile(ctx); reconcile(ctx);
    const m = t.mock.method(Git.prototype, 'run'); reconcile(ctx); const calls = m.mock.callCount(); m.mock.restore();
    assert.equal(diverged(ctx).length, 1); assert.match(diverged(ctx)[0].title, /Merge "main" into "feature\/existing" yourself/);
    return calls;
  };
  const few = measure(2); const many = measure(22);
  assert.ok(many - few < 5, `one pass: ${few} Git commands with 2 commits of DevPilot's, ${many} with 22`);
});
