// Branch continuity and delivery from the checked-out branch (BR-1, DP-012). DevPilot never creates, switches, renames or
// deletes a branch by itself, never pushes to a route's target, and commits or pushes on a protected branch only after a
// typed approval. Task worktrees need a typed approval too. Every test makes its own repository and bare remote.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { drive, git, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { createContext } from '../src/lib/context.mjs';
import { advance, setRun } from '../src/lib/engine.mjs';
import { initProject, replan } from '../src/lib/bootstrap.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { simulatedPeople } from '../src/providers/simulated.mjs';
import { readJson } from '../src/lib/util.mjs';

const refs = (root) => git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags').split('\n').filter(Boolean).sort();
const worktrees = (root) => git(root, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
const remoteHeads = (root) => git(root, 'ls-remote', '--heads', 'origin').split('\n').filter(Boolean).map((l) => l.split('\t')[1]).sort();
const remoteSha = (root, branch) => (git(root, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0] || null);
const prs = (ctx) => Object.values(ctx.state.prs);
const pending = (ctx, kind) => Object.values(ctx.state.approvals).filter((a) => a.status === 'pending' && a.kind === kind);
const typed = (ctx, id) => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-prompt', text: `approve ${id}` }));
const dialog = (ctx, id) => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-question', text: `${id} → Approve` }));
const delivery = (routes, more = {}) => ({ delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes }, ...more });
/** A project with a remote and a clock the test moves on. */
function setup(t, settings, project = {}) {
  let time = Date.now(); const p = makeProject(t, { remote: true, settings, now: () => time, ...project });
  return { ...p, people: simulatedPeople(p.ctx.config.delivery, { git: p.ctx.git, root: p.root }), later: (s = 3600) => { time += s * 1000; } };
}
/** Check out a branch the user made, before the work starts, as a developer does. */
const onBranch = (ctx, root, name) => { git(root, 'checkout', '-q', '-b', name); }; // DevPilot notices the branch by itself
/** Builders that write their task's files where the engine tells them, and note that folder. */
const noting = (dirs) => ({ builder: async (a) => { dirs.push(a.dir); const { defaults } = await import('./helpers.mjs'); return defaults.builder(a); } });

test('no branch and no worktree is made by init, start, the work, resume, planning again or a restart', async (t) => {
  const root = tempDir(t); git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid'); git(root, 'config', 'core.autocrlf', 'false');
  write(root, 'package.json', '{"name":"sample","type":"module","private":true}\n'); write(root, 'src/base.mjs', 'export const base = 1;\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Existing project');
  const before = refs(root);
  initProject(root, { name: 'Sample', settings: { capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 } } });
  assert.deepEqual(refs(root), before, 'init'); assert.equal(worktrees(root), 1);
  const ctx = createContext(root); start(ctx, [task('T1'), task('T2')]);
  assert.deepEqual(refs(root), before, 'start');
  const dirs = []; let most = 1;
  await drive(ctx, noting(dirs), { onRound: () => { most = Math.max(most, worktrees(root)); } });
  assert.ok(dirs.length >= 2 && dirs.every((x) => x === root), `every builder worked in the project folder: ${dirs.join(', ')}`);
  assert.equal(most, 1, 'no worktree existed at any time'); assert.deepEqual(refs(root), before, 'the work');
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.equal(git(root, 'branch', '--show-current'), 'main');
  setRun(ctx, 'paused', 'by the user'); setRun(ctx, 'running'); await advance(ctx); assert.deepEqual(refs(root), before, 'resume');
  ctx.store.transact((d, emit) => replan(d, emit, ctx.config, { from: 'plan' })); await advance(ctx); assert.deepEqual(refs(root), before, 'planning again');
  const again = createContext(root, { session: 'session-2' }); await advance(again, { takeover: true }); assert.deepEqual(refs(root), before, 'a restart');
  assert.equal(worktrees(root), 1);
});

test('the pull request comes from the checked-out branch, and no devpilot/<route>/<n> branch is made', async (t) => {
  const { root, ctx } = setup(t, delivery([{ id: 'main', target: 'main' }]));
  onBranch(ctx, root, 'feature'); start(ctx, [task('T1')]); await drive(ctx);
  const [pr] = prs(ctx); assert.ok(pr, JSON.stringify(Object.values(ctx.state.blockers).map((b) => b.title)));
  assert.equal(pr.branch, 'feature', 'the head of the pull request is the active branch'); assert.equal(pr.target, 'main');
  assert.deepEqual(remoteHeads(root), ['refs/heads/feature', 'refs/heads/main']); assert.equal(remoteSha(root, 'feature'), pr.head);
  assert.equal(git(root, 'branch', '--show-current'), 'feature'); assert.deepEqual(git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort(), ['feature', 'main']);
});

for (const route of [{ id: 'dev', target: 'main', strategy: 'frozen-source' }, { id: 'dev', target: 'main' }]) {
  test(`a push from main for a route to main is refused, and main on the remote does not move (${route.strategy ?? 'default strategy'})`, async (t) => {
    const { root, ctx } = setup(t, delivery([route]));
    const was = remoteSha(root, 'main'); start(ctx, [task('T1')]); await drive(ctx);
    assert.equal(ctx.state.items.T1.delivery, 'committed', 'the work itself is committed locally, as approved');
    assert.equal(remoteSha(root, 'main'), was, 'nothing was pushed to main'); assert.deepEqual(remoteHeads(root), ['refs/heads/main'], 'and no other branch was made');
    assert.equal(prs(ctx).length, 0);
    const b = Object.values(ctx.state.blockers).find((x) => x.status === 'open' && x.source === 'delivery'); assert.ok(b, 'a blocker says why');
    assert.match(b.title, /own branch|source branch/i); assert.match(b.title, /devpilot delivery retry/);
  });
}

test('a protected branch is pushed only after a typed approval, never through a dialog', async (t) => {
  const { root, ctx, later } = setup(t, delivery([{ id: 'rel', target: 'main' }]));
  onBranch(ctx, root, 'develop'); start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.equal(remoteSha(root, 'develop'), null, 'not pushed yet'); assert.equal(prs(ctx).length, 0);
  const [ask] = pending(ctx, 'protected-branch'); assert.ok(ask, JSON.stringify(Object.values(ctx.state.approvals).map((a) => [a.kind, a.status, a.title])));
  assert.equal(ask.items.action, 'push'); assert.equal(ask.items.branch, 'develop'); assert.match(`${ask.title} ${ask.details.join(' ')}`, /protected/i);
  assert.throws(() => dialog(ctx, ask.id), /typing/);
  assert.deepEqual(remoteHeads(root), ['refs/heads/main']);
  typed(ctx, ask.id); later(); await drive(ctx);
  const [pr] = prs(ctx); assert.ok(pr); assert.equal(pr.branch, 'develop'); assert.equal(remoteSha(root, 'develop'), pr.head); assert.deepEqual(remoteHeads(root), ['refs/heads/develop', 'refs/heads/main']);
});

test('on a protected branch the scope approval warns and does not allow commits: a separate typed approval is asked with it', async (t) => {
  const { root, ctx } = makeProject(t); const head = git(root, 'rev-parse', 'HEAD');
  start(ctx, [task('T1')], { approve: false });
  const [scope] = pending(ctx, 'scope'); const [ask] = pending(ctx, 'protected-branch');
  assert.ok(ask, 'asked at the same time, as its own request'); assert.notEqual(ask.id, scope.id);
  assert.equal(ask.items.action, 'commit'); assert.equal(ask.items.branch, 'main'); assert.match(ask.details.join(' '), /Warning: "main" is a protected branch/);
  assert.equal(scope.items.commitsOn, undefined, 'the scope approval names no branch it would allow');
  assert.match(scope.details.join('\n'), new RegExp(`Warning: "main" is a protected branch\\. Approving the scope does not allow commits on it: .*is asked separately in ${ask.id}`));
  assert.throws(() => dialog(ctx, scope.id), /typing/); assert.throws(() => dialog(ctx, ask.id), /typing/);
  // The scope alone: the work is verified, and nothing is committed on main.
  typed(ctx, scope.id); await drive(ctx);
  assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(ctx.state.items.T1.delivery, 'none', 'not committed on the scope approval alone'); assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(pending(ctx, 'protected-branch').length, 1, 'the same request, not a second one');
  typed(ctx, ask.id); await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.notEqual(git(root, 'rev-parse', 'HEAD'), head); assert.equal(git(root, 'branch', '--show-current'), 'main');
});

test('a protected-branch commit approval is asked once, and stays after planning again and a restart', async (t) => {
  const { root, ctx } = makeProject(t); const head = git(root, 'rev-parse', 'HEAD');
  start(ctx, [task('T1')], { approve: false });
  // As a project whose request was lost: the commit approval is asked again at the first commit.
  const [scope] = pending(ctx, 'scope'); const [first] = pending(ctx, 'protected-branch');
  ctx.store.transact((d) => { d.approvals[first.id].status = 'superseded'; }); typed(ctx, scope.id);
  await drive(ctx);
  assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(ctx.state.items.T1.delivery, 'none', 'not committed without the approval'); assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  const [ask] = pending(ctx, 'protected-branch'); assert.ok(ask, 'asked at the first commit'); assert.equal(ask.items.action, 'commit'); assert.equal(ask.items.branch, 'main'); assert.match(ask.details.join(' '), /Warning: "main" is a protected branch/);
  assert.throws(() => dialog(ctx, ask.id), /typing/);
  typed(ctx, ask.id); await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.notEqual(git(root, 'rev-parse', 'HEAD'), head); assert.equal(git(root, 'branch', '--show-current'), 'main');
  const { branchView } = await import('../src/lib/branch-policy.mjs');
  ctx.store.transact((d, emit) => replan(d, emit, ctx.config, { from: 'plan' }));
  const again = createContext(root, { session: 'session-2' }); await advance(again, { takeover: true });
  const v = branchView(again, again.state); assert.equal(v.active, 'main'); assert.equal(v.guard, 'protected'); assert.equal(v.commits, 'allowed', 'the approval is kept'); assert.equal(pending(again, 'protected-branch').length, 0, 'and not asked again');
});

test('task worktrees are made only after a typed isolation approval, which is kept in the state and the configuration', async (t) => {
  const a = makeProject(t, { settings: { workspace: { strategy: 'worktree' } } });
  start(a.ctx, [task('T1'), task('T2')]); const dirs = []; let most = 1;
  await drive(a.ctx, noting(dirs), { onRound: () => { most = Math.max(most, worktrees(a.root)); } });
  assert.ok(dirs.length >= 2 && dirs.every((x) => x === a.root), 'without the approval the tasks run in the project folder'); assert.equal(most, 1);
  assert.equal(a.ctx.state.items.T2.delivery, 'committed');

  const { requestIsolation, branchView } = await import('../src/lib/branch-policy.mjs');
  const b = makeProject(t, { settings: { workspace: { strategy: 'worktree' } } });
  const ask = b.ctx.store.transact((d, emit) => requestIsolation(b.ctx, d, emit)); assert.equal(ask.kind, 'isolation');
  assert.throws(() => dialog(b.ctx, ask.id), /typing/); typed(b.ctx, ask.id);
  start(b.ctx, [task('T1')]); const seen = []; let max = 1;
  await drive(b.ctx, noting(seen), { onRound: () => { max = Math.max(max, worktrees(b.root)); } });
  assert.ok(seen.length && seen.every((x) => x === path.join(b.root, '.devpilot', 'worktrees', 'T1')), `approved: a working copy of its own: ${seen.join(', ')}`); assert.equal(max, 2);
  const config = readJson(path.join(b.root, '.devpilot', 'config.json')); assert.equal(config.branch.allowWorktrees, true); assert.equal(config.workspace.strategy, 'worktree');
  const v = branchView(createContext(b.root, { session: 'session-2' }), b.ctx.state); assert.equal(v.worktrees.allowed, true); assert.equal(v.worktrees.approval, ask.id);
  assert.deepEqual(git(b.root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n'), ['main'], 'a worktree on a detached commit, no branch');
});

test('a project of an earlier version keeps its task worktree, finishes the task in it, and is told once about the new default', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]);
  // As 0.2.3 left it: T1 assigned to a working copy of its own, with part of the work written there, then the session ended.
  const base = git(root, 'rev-parse', 'HEAD'); const rel = '.devpilot/worktrees/T1'; git(root, 'worktree', 'add', '--detach', '-q', rel, base);
  write(path.join(root, rel), 'src/t1.mjs', "export const t1 = () => 'draft';\n");
  ctx.store.transact((d) => { Object.assign(d.items.T1, { workspace: rel, base, opened: new Date().toISOString() }); d.items.T1.impl = 'interrupted'; });
  const dirs = {}; const agents = { builder: async (x) => { dirs[x.item.id] = x.dir; if (x.item.id === 'T1') assert.match(fs.readFileSync(path.join(x.dir, 'src/t1.mjs'), 'utf8'), /draft/, 'the earlier work is still there'); const { defaults } = await import('./helpers.mjs'); return defaults.builder(x); } };
  await drive(ctx, agents); await drive(ctx, agents);
  assert.equal(dirs.T1, path.join(root, rel), 'the task goes on in its existing working copy'); assert.equal(dirs.T2, root, 'a new task runs in the project folder');
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed');
  const told = ctx.store.readJournal().entries.filter((e) => e.type === 'branch.policy'); assert.equal(told.length, 1, 'told once'); assert.match(told[0].summary, /project folder/); assert.match(told[0].summary, /devpilot branch allow-worktrees/);
});

test('following the advice "check out your own branch" at the same commit continues the work there, with nothing patched by hand', async (t) => {
  const settings = { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] } };
  const { root, ctx } = makeProject(t, { remote: true, settings }); const head = git(root, 'rev-parse', 'HEAD');
  start(ctx, [task('T1')], { approve: false });
  // Everything but committing on main is approved: the verified task is held on the protected branch.
  ctx.store.transact((d, emit) => { for (const a of Object.values(d.approvals)) if (a.status === 'pending' && a.kind !== 'protected-branch') resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }); });
  await drive(ctx);
  assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(ctx.state.items.T1.delivery, 'none'); assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  git(root, 'checkout', '-q', '-b', 'mine'); // the user's own branch, at the same commit
  await drive(ctx);
  assert.equal(ctx.state.meta.branch.name, 'mine', 'the work continues on the branch the user checked out');
  assert.notEqual(ctx.state.items.T1.delivery, 'none', 'committed, and delivered from there'); assert.ok(ctx.state.items.T1.commit, 'it has its commit');
  assert.equal(git(root, 'branch', '--show-current'), 'mine'); assert.equal(git(root, 'rev-parse', 'main'), head, 'main is untouched');
  for (const pr of Object.values(ctx.state.prs)) assert.equal(pr.branch, 'mine', 'a pull request comes from the user\'s branch');
  assert.ok(!Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /Switch back|protected branch/.test(b.title)), 'no stale branch blocker stays open');
  assert.equal(ctx.store.readJournal().entries.filter((e) => e.type === 'branch.continued').length, 1);
});

test('removing a protected branch from the settings makes the scope approval out of date, so the protection is not dropped quietly', async (t) => {
  const { spawnSync } = await import('node:child_process'); const { fileURLToPath } = await import('node:url'); const { scopeApproval } = await import('../src/lib/approvals.mjs');
  const { root, ctx } = makeProject(t, { settings: { branch: { protected: ['release/*'] } } });
  git(root, 'checkout', '-q', '-b', 'release/1'); const head = git(root, 'rev-parse', 'HEAD');
  start(ctx, [task('T1')], { approve: false });
  const [scope] = pending(ctx, 'scope'); assert.match(scope.details.join('\n'), /Protected branches .*release\/\*/);
  typed(ctx, scope.id); assert.equal(scopeApproval(ctx).current.length, 1);
  const cli = (...a) => spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs'), ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
  const r = cli('config', 'set', 'branch.protected', '[]'); assert.equal(r.status, 0, r.stderr);
  const now = createContext(root, { session: 'session-2' });
  assert.equal(scopeApproval(now).current.length, 0, 'the scope given with release/* protected no longer counts');
  await advance(now, { takeover: true }); await drive(now);
  assert.equal(now.state.items.T1.delivery, 'none', 'nothing is committed before a new scope approval'); assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.ok(pending(now, 'scope').length === 1, 'a new scope approval is asked');
});

test('a configuration without protected branches of its own keeps its fingerprint; the order of the list does not matter', async () => {
  const { normaliseConfig, policyFingerprint } = await import('../src/lib/config.mjs');
  const fp = (branch) => policyFingerprint(normaliseConfig(branch === undefined ? {} : { branch }));
  assert.equal(fp(undefined), fp({ protected: [] }), 'an empty list is the same as none, as a 0.2.3 configuration has');
  assert.equal(fp({ allowWorktrees: false }), fp(undefined), 'other branch settings are not part of it');
  assert.notEqual(fp({ protected: ['release/*'] }), fp(undefined));
  assert.equal(fp({ protected: ['release/*', 'qa'] }), fp({ protected: ['qa', 'release/*'] }));
});

test('a push approval counts only for the remote it names, and a pull request target is never offered for pushing', async (t) => {
  const { askBranchApproval, branchAllowed, branchView } = await import('../src/lib/branch-policy.mjs');
  const { root, ctx } = setup(t, delivery([{ id: 'rel', target: 'main' }]));
  onBranch(ctx, root, 'develop');
  const ask = ctx.store.transact((d, emit) => askBranchApproval(ctx, d, emit, 'push', 'develop'));
  assert.equal(ask.items.remote, 'origin'); assert.match(ask.title, /to origin/); typed(ctx, ask.id);
  assert.equal(branchAllowed(ctx.state, 'push', 'develop', 'origin'), true);
  assert.equal(branchAllowed(ctx.state, 'push', 'develop', 'upstream'), false, 'another remote needs its own approval');
  assert.equal(branchAllowed(ctx.state, 'push', 'develop'), false, 'and no remote at all is not a wildcard');
  ctx.config.delivery.remote = 'upstream'; assert.equal(branchView(ctx).pushes, 'needs approval');
  const again = ctx.store.transact((d, emit) => askBranchApproval(ctx, d, emit, 'push', 'develop')); assert.notEqual(again.id, ask.id); assert.equal(again.items.remote, 'upstream');
  ctx.config.delivery.remote = 'origin';
  git(root, 'checkout', '-q', 'main');
  assert.throws(() => ctx.store.transact((d, emit) => askBranchApproval(ctx, d, emit, 'push', 'main', { force: true })), (e) => e.code === 'BRANCH_POLICY' && /never pushed/.test(e.message));
  assert.equal(branchView(ctx).pushes, 'never pushed (pull request target)');
  assert.equal(Object.values(ctx.state.approvals).filter((a) => a.items?.branch === 'main' && a.items?.action === 'push').length, 0, 'nothing was asked');
});
