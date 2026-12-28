// Fixes from the independent reviews of R1 that do not belong to one feature's test file: the report's evidence links in
// the shared working tree, task files whose names hold pattern characters, the Git layer's limit on moving HEAD, and one
// branch refusal per pass for all held tasks. Every test makes its own repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { defaults, drive, git, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { matchesAny } from '../src/lib/util.mjs';
import { Git } from '../src/lib/git.mjs';

test('in the shared working tree the report still names the criteria and findings a check was evidence for', async (t) => {
  const { finalReport } = await import('../src/lib/report.mjs');
  const { ctx } = makeProject(t); start(ctx, [task('T1', { acceptance: ['returns its name', 'is tested'] })]);
  await drive(ctx, {
    builder(a) { const r = defaults.builder(a); write(a.dir, 'src/t1.mjs', "export const t1 = () => 'wrong';\n"); return r; },
    fixer(a) { write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1';\n"); return defaults.fixer(a); },
  });
  const d = ctx.state; const f = Object.values(d.findings).find((x) => x.key === 'test:tests/t1.test.mjs'); assert.ok(f);
  const newest = Object.values(d.evidence).filter((e) => e.unit === 'tests/t1.test.mjs').sort((a, b) => a.n - b.n).at(-1);
  // The task's checks ran on exactly the content of its commit (T8, ext2 ii), so the branch check reuses that run.
  assert.equal(newest.item, 'T1', 'the branch check reused the run on the committed content');
  assert.match(finalReport(ctx), new RegExp(`tests/t1\\.test\\.mjs: passed[^\\n]*for T1 AC-1, AC-2, findings ${f.id}`));
});

test('a task file whose name holds pattern characters counts as the task\'s own', () => {
  assert.equal(matchesAny('src/pages/{mdx.slug}.js', ['src/pages/{mdx.slug}.js']), true);
  assert.equal(matchesAny('./src/a.js', ['src/a.js']), true);
  assert.equal(matchesAny('src/pages/[id].js', ['src/pages/[id].js']), true);
  assert.equal(matchesAny('src/pages/other.js', ['src/pages/{mdx.slug}.js']), false, 'and names no other file');
  assert.equal(matchesAny('src/x.js', ['src/*.js']), true, 'patterns work as before');
});

test('Git moves HEAD or resets the index only in a copy of its own, never in the project when that copy lost its .git', (t) => {
  const root = tempDir(t); git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid');
  write(root, 'a.txt', 'one\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'one'); const first = git(root, 'rev-parse', 'HEAD');
  write(root, 'a.txt', 'two\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'two'); const second = git(root, 'rev-parse', 'HEAD');
  write(root, 'b.txt', 'staged\n'); git(root, 'add', 'b.txt');
  const project = new Git(root);
  // A task folder whose .git file is gone: Git would look upwards and act on the project.
  const lost = path.join(root, '.devpilot', 'worktrees', 'T1'); fs.mkdirSync(lost, { recursive: true });
  const task = project.at(lost);
  assert.throws(() => task.run(['update-ref', '--no-deref', 'HEAD', first]), (e) => e.code === 'GIT_POLICY');
  assert.throws(() => task.run(['read-tree', first]), (e) => e.code === 'GIT_POLICY');
  assert.throws(() => task.run(['read-tree', '-u', '--reset', first]), (e) => e.code === 'GIT_POLICY');
  assert.throws(() => project.run(['update-ref', '--no-deref', 'HEAD', first]), (e) => e.code === 'GIT_POLICY', 'nor in the project itself');
  assert.throws(() => project.at(root).run(['read-tree', first]), (e) => e.code === 'GIT_POLICY', 'nor through a copy object that points at the project');
  assert.equal(git(root, 'rev-parse', 'HEAD'), second); assert.equal(git(root, 'branch', '--show-current'), 'main'); assert.match(git(root, 'diff', '--cached', '--name-only'), /b\.txt/, 'what the user staged is kept');
  // A copy of its own may: a separate repository made for checks.
  const own = path.join(root, '.devpilot', 'checks', 'c1'); fs.mkdirSync(own, { recursive: true }); const copy = project.at(own); copy.run(['init', '--quiet']);
  copy.run(['fetch', '--quiet', root, 'main']); copy.run(['update-ref', '--no-deref', 'HEAD', second]); copy.run(['read-tree', '-u', '--reset', second]);
  assert.equal(fs.readFileSync(path.join(own, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'two\n'); // a system's autocrlf may add CR
  // A private index file is not the user's: snapshots keep working in the project.
  const env = { GIT_INDEX_FILE: path.join(root, '.git', 'devpilot-test-index') }; project.run(['read-tree', first], { env });
});

test('verified tasks held by a protected branch are refused once per pass, not once for every task', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2'), task('T3')], { approve: false });
  const { resolveApproval } = await import('../src/lib/approvals.mjs');
  ctx.store.transact((d, emit) => { for (const a of Object.values(d.approvals)) if (a.status === 'pending' && a.kind !== 'protected-branch') resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }); });
  await drive(ctx);
  for (const id of ['T1', 'T2', 'T3']) { assert.equal(ctx.state.items[id].verification, 'verified'); assert.equal(ctx.state.items[id].delivery, 'none'); }
  const { commitVerified } = await import('../src/lib/engine.mjs');
  const before = ctx.store.readJournal().entries.length; const made = commitVerified(ctx);
  assert.deepEqual(made, []);
  const branchBlockers = Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.source === 'commit');
  assert.ok(branchBlockers.length <= 1, `one refusal for the branch, not one per task: ${branchBlockers.map((b) => `${b.item} ${b.title}`).join(' | ')}`);
  assert.equal(Object.values(ctx.state.approvals).filter((a) => a.kind === 'protected-branch' && a.status === 'pending').length, 1, 'one request');
  void before;
});

test('the target of one route is not delivered from for another route, and no push of it is asked for', async (t) => {
  const settings = { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'rel', target: 'main' }, { id: 'qa', target: 'develop' }] } };
  const { root, ctx } = makeProject(t, { remote: true, settings, branch: 'develop' });
  start(ctx, [task('T1')]); await drive(ctx);
  assert.notEqual(ctx.state.items.T1.delivery, 'none', 'committed on the checked-out branch after its typed approval');
  assert.equal(git(root, 'ls-remote', '--heads', 'origin', 'refs/heads/develop'), '', 'develop is never pushed');
  assert.equal(Object.values(ctx.state.prs).length, 0);
  assert.equal(Object.values(ctx.state.approvals).filter((a) => a.kind === 'protected-branch' && a.items?.action === 'push').length, 0, 'no push approval is asked: it could allow nothing');
  assert.ok(Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /target of route/.test(b.title)), JSON.stringify(Object.values(ctx.state.blockers).map((b) => b.title)));
});

test('Git variables inherited from the environment do not point DevPilot at another repository', (t) => {
  const repo = () => { const r = tempDir(t); git(r, 'init', '-q', '-b', 'main'); git(r, 'config', 'user.name', 'Sample Developer'); git(r, 'config', 'user.email', 'dev@example.invalid'); write(r, 'a.txt', `${r}\n`); git(r, 'add', '.'); git(r, 'commit', '-q', '-m', 'one'); return r; };
  const root = repo(); const other = repo(); const first = git(other, 'rev-parse', 'HEAD'); write(other, 'a.txt', 'two\n'); git(other, 'commit', '-qam', 'two'); const second = git(other, 'rev-parse', 'HEAD'); const mine = git(root, 'rev-parse', 'HEAD');
  const outside = tempDir(t); const names = { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, '.git', 'index') };
  const was = Object.fromEntries(Object.keys(names).map((k) => [k, process.env[k]])); Object.assign(process.env, names);
  let seen; let error;
  try { seen = new Git(root).text(['rev-parse', 'HEAD']); try { new Git(other).at(outside).run(['update-ref', '--no-deref', 'HEAD', first]); } catch (e) { error = e; } } finally { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  assert.equal(seen, mine, 'the folder says which repository is meant'); assert.equal(error?.code, 'GIT_POLICY', 'a folder that is no repository is refused');
  assert.equal(git(other, 'rev-parse', 'HEAD'), second); assert.equal(git(other, 'branch', '--show-current'), 'main', 'not detached');
});

test('after the branch approval is rejected, only the blocker with the newest state stays open', async (t) => {
  const { resolveApproval } = await import('../src/lib/approvals.mjs'); const { commitVerified } = await import('../src/lib/engine.mjs');
  const { ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false }); const answer = (a, how) => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, how, { source: 'user-prompt', text: `${how} ${a.id}` }));
  const of = (kind) => Object.values(ctx.state.approvals).find((a) => a.kind === kind); answer(of('scope'), 'approved'); await drive(ctx);
  const open = () => Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.source === 'commit').map((b) => b.title);
  assert.equal(open().length, 1); assert.match(open()[0], /typing: approve A-/);
  answer(of('protected-branch'), 'rejected'); commitVerified(ctx);
  assert.equal(open().length, 1, open().join(' | ')); assert.match(open()[0], /was rejected in A-/); assert.equal(ctx.state.items.T1.delivery, 'none', 'still not committed');
  commitVerified(ctx); assert.equal(open().length, 1, 'a further pass adds none');
});

test('the scope approval names the pull request targets and the coordination branch of a team', (t) => {
  const scope = (settings) => { const { ctx } = makeProject(t, { branch: 'feature', settings }); start(ctx, [task('T1')], { approve: false }); return Object.values(ctx.state.approvals).find((a) => a.kind === 'scope').details.join('\n'); };
  const team = scope({ team: { enabled: true, developer: 'ann' }, delivery: { provider: 'simulated', authorized: true, routes: [{ id: 'main', target: 'main' }] } });
  assert.match(team, /creates and updates the branch "devpilot\/coordination" on origin/); assert.match(team, /DevPilot never pushes them\): main/);
  assert.match(team, /It holds task claims and worker counts, no project files/);
  assert.doesNotMatch(team, /typed approval\): [^.]*\bmain\b[^.]*\. Pull request targets/, 'main is named once, as a target');
  const shared = scope({ team: { enabled: true, developer: 'ann', share: ['blockers', 'approvals', 'delivery'] }, delivery: { provider: 'simulated', authorized: true, routes: [{ id: 'main', target: 'main' }] } });
  assert.match(shared, /and also your open blockers, your approvals with who gave them, your pull request records \(titles and links, redacted\), no project files/);
  assert.doesNotMatch(scope({}), /Team coordination/);
});

test('a verified task put on hold and released while the branch approval is open is committed once the approval is typed', async (t) => {
  const { resolveApproval } = await import('../src/lib/approvals.mjs'); const { spawnSync } = await import('node:child_process');
  const { ctx, root } = makeProject(t); start(ctx, [task('T1')], { approve: false }); const answer = (a, how) => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, how, { source: 'user-prompt', text: `${how} ${a.id}` }));
  const of = (kind) => Object.values(ctx.state.approvals).find((a) => a.kind === kind); answer(of('scope'), 'approved'); await drive(ctx);
  assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(ctx.state.items.T1.delivery, 'none');
  const cli = (...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'devpilot.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed'), CLAUDE_PROJECT_DIR: '' } });
  for (const args of [['hold', 'T1'], ['hold', 'T1', '--release']]) { const r = cli(...args); assert.equal(r.status, 0, r.stdout + r.stderr); }
  answer(of('protected-branch'), 'approved'); await drive(ctx);
  assert.notEqual(ctx.state.items.T1.delivery, 'none', `committed after the typed approval: hold ${JSON.stringify(ctx.state.items.T1.hold)}`);
  assert.equal(Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.source === 'commit').length, 0);
});

test('a blocker that no longer applies takes away only its own hold: another open blocker of the task keeps holding it', async (t) => {
  const { addBlocker } = await import('../src/lib/blockers.mjs'); const { reconcile } = await import('../src/lib/engine.mjs');
  const { ctx, root } = makeProject(t); start(ctx, [task('T1')]);
  write(root, 'notes.txt', 'draft\n');
  ctx.store.transact((d, emit) => { addBlocker(ctx, d, emit, { item: 'T1', kind: 'external', title: 'The test service is down', source: 'user' }); const a = addBlocker(ctx, d, emit, { item: 'T1', kind: 'technical', title: 'Uncommitted notes are in the way', source: 'engine' }); a.dirty = ['notes.txt']; });
  assert.equal(ctx.state.items.T1.hold?.blocker, Object.values(ctx.state.blockers).find((b) => b.dirty).id, 'the newer blocker holds the task');
  fs.rmSync(path.join(root, 'notes.txt')); reconcile(ctx);
  const open = Object.values(ctx.state.blockers).filter((b) => b.status === 'open');
  assert.equal(open.length, 1); assert.equal(ctx.state.items.T1.hold?.blocker, open[0].id, `still held by ${open[0].id}: ${JSON.stringify(ctx.state.items.T1.hold)}`);
});

test('a project check, and the test harness itself, act on their own repository even when GIT_DIR points at another one', async (t) => {
  const { execute } = await import('../src/lib/testing.mjs');
  const repo = (text) => { const r = tempDir(t); git(r, 'init', '-q', '-b', 'main'); git(r, 'config', 'user.name', 'Sample Developer'); git(r, 'config', 'user.email', 'dev@example.invalid'); write(r, 'a.txt', text); git(r, 'add', '.'); git(r, 'commit', '-q', '-m', 'one'); return r; };
  const root = repo('mine\n'); const other = repo('theirs\n'); const theirs = git(other, 'rev-parse', 'HEAD'); const mine = git(root, 'rev-parse', 'HEAD');
  const names = { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other };
  const was = Object.fromEntries(Object.keys(names).map((k) => [k, process.env[k]])); Object.assign(process.env, names);
  let seen; let check;
  try {
    seen = git(root, 'rev-parse', 'HEAD');
    check = await execute({ id: 'git-head', command: ['git', 'rev-parse', 'HEAD'], cwd: '.', timeoutSeconds: 60 }, root);
  } finally { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  assert.equal(seen, mine, 'the harness asked its own repository'); assert.notEqual(seen, theirs);
  assert.equal(check.output.trim(), mine, `the check saw its own repository: ${check.output}`);
});

test('the state check follows changes of folder in time proportional to the command, and a padded write to the state is still found', async (t) => {
  const { reachesState } = await import('../src/lib/guard.mjs');
  const root = tempDir(t); const write_ = 'd=.dev; echo tampered > ${d}pilot/state/snapshot.json';
  // The fastest of three, at an eighth and at the full size: linear work grows about 8 times, quadratic about 64 times.
  const time = (c) => { let best = Infinity; for (let r = 0; r < 3; r++) { const s = performance.now(); reachesState(c, root, root); best = Math.min(best, performance.now() - s); } return best; };
  const make = (n) => 'cd a; '.repeat(n) + 'echo done';
  const small = time(make(500)); const large = time(make(4000));
  assert.ok(large < 2000 && (large < 20 || large / Math.max(small, 0.5) < 24), `grows ${(large / Math.max(small, 0.5)).toFixed(1)} times for 8 times the input (${Math.round(large)} ms)`);
  const padded = `${'cd a; '.repeat(3000)}${'cd ..; '.repeat(3000)}${write_}`;
  const s = performance.now(); assert.equal(reachesState(padded, root, root), true, 'the padded write still counts as reaching the state'); assert.ok(performance.now() - s < 2000);
  assert.equal(reachesState(write_, root, root), true);
  assert.equal(reachesState(`${'cd a; '.repeat(100)}ls`, root, root), false, 'a command that only looks stays allowed');
  assert.equal(reachesState('cd src && npm test', root, root), false);
});
