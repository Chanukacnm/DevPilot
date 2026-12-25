// Parallel work on one working tree, the default (BR-1, decision D2). Builders use the project's own working tree; tasks
// whose files overlap, or whose files are not known exactly, run one after the other; each commit holds only its task's
// files; no worktree of the user's repository is made, not even for the checks of the combined result.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { defaults, drive, git, launch, makeProject, start, task, write } from './helpers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { workerLost } from '../src/lib/workers.mjs';
import { checkCombined } from '../src/lib/delivery.mjs';

const filesOf = (root, sha) => git(root, 'show', '--name-only', '--format=', sha).split('\n').filter(Boolean).sort();
const worktrees = (root) => git(root, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
const builders = (r) => r.started.filter((w) => w.role === 'builder').map((w) => w.item).sort();

test('two builders on separate files work in the project folder at once, and each commit holds only its own files', async (t) => {
  const { root, ctx } = makeProject(t);
  // The user's own work in progress: a changed tracked file, a new file and a staged file. None of it belongs to a task.
  write(root, 'src/base.mjs', 'export const base = 1; // edited by the user\n'); write(root, 'notes.txt', 'mine\n'); write(root, 'staged.txt', 'staged by the user\n'); git(root, 'add', 'staged.txt');
  start(ctx, [task('T1'), task('T2')]);
  const first = await advance(ctx); assert.deepEqual(builders(first), ['T1', 'T2'], 'both start at once');
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].workspace, '', `${id} works in the project folder`);
  const dirs = []; await drive(ctx, { builder: (a) => { dirs.push(a.dir); return defaults.builder(a); } });
  assert.ok(dirs.every((x) => x === root)); assert.equal(worktrees(root), 1);
  for (const id of ['T1', 'T2']) {
    const it = ctx.state.items[id]; assert.equal(it.delivery, 'committed', JSON.stringify(Object.values(ctx.state.blockers).map((b) => b.title)));
    assert.deepEqual(filesOf(root, it.commit), [`src/${id.toLowerCase()}.mjs`, `tests/${id.toLowerCase()}.test.mjs`], `${id}'s commit holds only its files`);
  }
  // The helper trims the output, so the first line loses its leading space.
  const status = git(root, 'status', '--porcelain'); assert.match(status, /^ ?M src\/base\.mjs$/m); assert.match(status, /^\?\? notes\.txt$/m); assert.match(status, /^A  staged\.txt$/m, 'what the user staged stays staged and uncommitted');
});

test('tasks that change the same file run one after the other', async (t) => {
  const { root, ctx } = makeProject(t); const shared = (id) => task(id, { files: ['src/shared.mjs', `tests/${id.toLowerCase()}.test.mjs`] });
  start(ctx, [shared('T1'), shared('T2')]);
  const first = await advance(ctx); assert.deepEqual(builders(first), ['T1']); assert.equal(ctx.state.items.T2.waitingOn?.with, 'T1');
  const order = []; await drive(ctx, { builder: (a) => { order.push([a.item.id, ctx.state.items.T1.delivery]); write(a.dir, 'src/shared.mjs', `export const by = '${a.item.id}';\n`); const n = a.item.id.toLowerCase(); write(a.dir, `tests/${n}.test.mjs`, `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { by } from '../src/shared.mjs';\ntest('${n}', () => assert.equal(typeof by, 'string'));\n`); return { status: 'completed', summary: 'done' }; } });
  assert.deepEqual(order, [['T1', 'none'], ['T2', 'committed']], 'T2 started only after T1 was committed'); assert.equal(ctx.state.items.T2.delivery, 'committed');
  assert.ok(git(root, 'rev-list', '--count', `${ctx.state.items.T1.commit}..${ctx.state.items.T2.commit}`) === '1', 'T2 is committed on top of T1');
});

// A plan task always names its files (the plan is refused otherwise), so the uncertain ones are those with wide patterns.
for (const [name, files] of [['with a pattern that matches anything', ['**']], ['with a pattern of any folder', ['**/*.mjs']]]) {
  test(`a task ${name} runs alone in the project folder`, async (t) => {
    const { ctx } = makeProject(t); start(ctx, [task('T1', { files, priority: 'urgent' }), task('T2')]);
    const first = await advance(ctx); assert.deepEqual(builders(first), ['T1'], 'nothing starts beside it');
    assert.match(JSON.stringify(first.skipped), /runs alone/);
    await drive(ctx, { builder: (a) => defaults.builder(a) }); assert.equal(ctx.state.items.T2.delivery, 'committed'); assert.equal(ctx.state.items.T1.delivery, 'committed');
  });
}

test('a builder that changes a file of another running task gets a finding, and the file is not committed with its task', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]); let once = true;
  await drive(ctx, { builder: (a) => { const r = defaults.builder(a); if (a.item.id === 'T1' && once) { once = false; write(a.dir, 'src/t2.mjs', "export const t2 = () => 'changed by T1';\n"); return { ...r, files: ['src/t2.mjs'] }; } return r; } }, { rounds: 3 });
  const f = Object.values(ctx.state.findings).find((x) => x.item === 'T1' && /belong to another task/.test(x.title)); assert.ok(f, JSON.stringify(Object.values(ctx.state.findings).map((x) => x.title)));
  assert.ok(!(ctx.state.items.T1.files ?? []).includes('src/t2.mjs'), 'the file does not join T1');
  if (ctx.state.items.T1.commit) assert.ok(!filesOf(root, ctx.state.items.T1.commit).includes('src/t2.mjs'));
});

test('a task whose agent stopped goes on from its files in the working tree, and nothing is reset', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  const r = await advance(ctx); const w = r.started.find((x) => x.item === 'T1'); const id = launch(ctx, w);
  write(root, 'src/t1.mjs', "export const t1 = () => 'half';\n"); workerLost(ctx, id, 'the session ended');
  const it = ctx.state.items.T1; assert.equal(it.impl, 'interrupted'); assert.ok(it.base, 'the base is kept'); assert.equal(it.workspace, '');
  let seen = null; await drive(ctx, { builder: (a) => { seen = fs.readFileSync(path.join(a.dir, 'src/t1.mjs'), 'utf8'); return defaults.builder(a); } });
  assert.match(seen, /half/, 'the next builder found the earlier work'); assert.equal(ctx.state.items.T1.delivery, 'committed');
  assert.deepEqual(filesOf(root, ctx.state.items.T1.commit), ['src/t1.mjs', 'tests/t1.test.mjs']);
});

test('a reviewer reads only its task\'s change, although other tasks\' files are in the working tree', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]); const read = {};
  await drive(ctx, { reviewer: (a) => { const s = a.d.snapshots[a.w.snapshot]; (read[a.item.id] ??= new Set()); for (const f of s.files) read[a.item.id].add(f); return defaults.reviewer(a); } });
  assert.deepEqual([...read.T1].sort(), ['src/t1.mjs', 'tests/t1.test.mjs']); assert.deepEqual([...read.T2].sort(), ['src/t2.mjs', 'tests/t2.test.mjs']);
});

test('a commit refuses files the task may not change', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { commits: { auto: false } } }); start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(ctx.state.items.T1.verification, 'verified');
  // Recorded content that names a file outside the task's list, as a damaged or edited state would.
  write(root, 'src/other.mjs', 'export const other = 1;\n');
  ctx.store.transact((d) => { const s = d.snapshots[d.items.T1.snapshot]; s.files = [...s.files, 'src/other.mjs']; });
  const { commitTask } = await import('../src/lib/commit.mjs'); const head = git(root, 'rev-parse', 'HEAD');
  ctx.store.transact((d) => { d.items.T1.commitAnswer = { status: 'approved', snapshot: d.items.T1.snapshot }; });
  assert.throws(() => commitTask(ctx, 'T1'), /may not change|outside/i); assert.equal(git(root, 'rev-parse', 'HEAD'), head, 'nothing was committed');
});

test('the checks of the combined result run in a copy that is not a worktree of the repository and has no branch', async (t) => {
  const { root, ctx } = makeProject(t, { files: { 'tests/where.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport { execFileSync } from 'node:child_process';\ntest('where', () => { assert.ok(fs.statSync('.git').isDirectory(), 'its own repository'); assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD']).toString().trim(), 'HEAD', 'a detached HEAD, no branch'); });\n" } });
  const head = git(root, 'rev-parse', 'HEAD'); const before = git(root, 'for-each-ref', '--format=%(refname)');
  let r; try { r = await checkCombined(ctx, { base: `${head}~0`, head }); } catch (e) { r = { error: e.message }; }
  assert.equal(r.error, undefined); assert.deepEqual(r.failed.map((f) => f.unit), [], JSON.stringify(r.results)); assert.ok(r.results.some((x) => x.unit === 'tests/where.test.mjs'));
  assert.equal(worktrees(root), 1); assert.equal(git(root, 'for-each-ref', '--format=%(refname)'), before, 'no ref of the repository changed');
  assert.deepEqual(fs.readdirSync(path.join(root, '.devpilot')).filter((x) => x === 'checks').flatMap((x) => fs.readdirSync(path.join(root, '.devpilot', x))), [], 'the copy is removed afterwards');
});
