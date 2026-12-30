// T8: file ownership in the shared folder. A task keeps its files until its commit exists, also once it is verified; other
// tasks' agents cannot write them, their results cannot take them, and their checks do not run against them.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { approveAll, defaults, drive, finish, git, launch, makeProject, read, start, task, write } from './helpers.mjs';
import * as workers from '../src/lib/workers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { effective } from '../src/lib/lifecycle.mjs';
import { closeCheckCopy, openCheckCopy } from '../src/lib/workspace.mjs';

const ROOT = path.resolve('.');
const hook = (event, input) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), event], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: input.cwd, DEVPILOT_MANAGED_DIR: input.cwd } }); assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null; };
const decision = (out) => out?.hookSpecificOutput?.permissionDecision ?? 'allowed';

/** Two tasks whose builders run at the same time in the shared folder, with the agent IDs Claude Code reported. */
async function twoRunning(t, extra = []) {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2'), ...extra]);
  const ids = {}; for (const w of (await advance(ctx)).started) ids[w.item] = { id: launch(ctx, w), agent: `devpilot:${w.agent}` };
  const write = (from, file, tool = 'Write') => hook('pre-tool', { cwd: root, session_id: 'session-1', ...(from ? { agent_id: ids[from].id, agent_type: ids[from].agent } : {}), tool_name: tool, tool_input: { file_path: path.join(root, file), content: 'x', old_string: 'a', new_string: 'b' } });
  return { root, ctx, ids, write };
}

test("T8: an agent's Edit or Write of a file another task holds is refused when it is made, naming that task", async (t) => {
  const { write } = await twoRunning(t);
  for (const tool of ['Write', 'Edit', 'MultiEdit']) {
    const out = write('T1', 'src/t2.mjs', tool); assert.equal(decision(out), 'deny', tool);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /src\/t2\.mjs belongs to T2/);
  }
  assert.equal(decision(write('T2', 'tests/t1.test.mjs')), 'deny');
});

test("T8: the refusal leaves the agent's own files, files nobody holds and the user's own session alone", async (t) => {
  const { write } = await twoRunning(t, [task('T3', { dependsOn: ['T1'] })]);
  assert.equal(decision(write('T1', 'src/t1.mjs')), 'allowed', 'its own file');
  assert.equal(decision(write('T1', 'README.md')), 'allowed', 'a file nobody holds');
  assert.equal(decision(write('T1', 'src/t3.mjs')), 'allowed', 'a task that has not started holds nothing yet');
  assert.equal(decision(write(null, 'src/t2.mjs')), 'allowed', "the user's own session");
});

test('T8: a verified task that is not committed keeps its files against the writes of other agents', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { commits: { auto: false } } }); start(ctx, [task('T1'), task('T2')]);
  // T2's builder keeps running while T1 is built, reviewed and verified.
  await drive(ctx, { builder: (a) => (a.item.id === 'T2' ? null : defaults.builder(a)) }, { until: (c) => c.state.items.T1.verification === 'verified' });
  assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(ctx.state.items.T1.delivery, 'none');
  const w2 = Object.values(ctx.state.workers).find((w) => w.item === 'T2' && w.status === 'running');
  const out = hook('pre-tool', { cwd: root, session_id: 'session-1', agent_id: w2.agentId, agent_type: `devpilot:${w2.agent}`, tool_name: 'Write', tool_input: { file_path: path.join(root, 'src/t1.mjs'), content: 'x' } });
  assert.equal(decision(out), 'deny'); assert.match(out.hookSpecificOutput.permissionDecisionReason, /belongs to T1/);
});

const finding = (extra = {}) => ({ severity: 'high', title: 'Wrong value', file: 'src/t1.mjs', line: 1, requirement: 'AC-1', expected: 'good', actual: 'bad', evidence: 'src/t1.mjs:1', ...extra });

test('T8: a named shared configuration file joins with its reason, every check runs again, and the next review names it', async (t) => {
  const { root, ctx } = makeProject(t, { files: { 'tsconfig.json': '{}\n' } }); start(ctx, [task('T1')]); const packets = {};
  await drive(ctx, {
    reviewer(a) { packets[a.w.cycle] = read(root, a.w.packet); const r = defaults.reviewer(a); if (a.w.cycle === 1) { r.verdict = 'changes_requested'; r.findings = [finding()]; } return r; },
    fixer(a) {
      write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1'; // corrected\n"); write(a.dir, 'tsconfig.json', '{ "compilerOptions": { "strict": true } }\n');
      const r = defaults.fixer(a); r.fixes = r.fixes.map((x) => ({ ...x, explanation: 'The strict flag is needed for the corrected check', files: ['src/t1.mjs', 'tsconfig.json'] })); return r;
    },
  });
  assert.equal(ctx.state.items.T1.delivery, 'committed');
  assert.match(packets[2], /## Files outside the plan[\s\S]*tsconfig\.json \(new since the last review[^)]*\): The strict flag is needed/);
  assert.match(packets[2], /Checks run again because of it/);
  assert.ok(Object.values(ctx.state.evidence).some((e) => e.item === 'T1' && /shared file changed: tsconfig\.json/.test(e.reason ?? '')), 'every check ran again');
});

test('T8: the journal records every file that joined a task and why, also beyond five', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); const extra = Array.from({ length: 7 }, (_, i) => `lib/part${i + 1}.mjs`);
  await drive(ctx, { builder(a) { const r = defaults.builder(a); for (const f of extra) write(a.dir, f, `export const v = ${f.length};\n`); return { ...r, summary: 'Split the helpers into parts', files: extra }; } });
  const added = ctx.store.readJournal().entries.filter((e) => e.type === 'task.files-added' && e.item === 'T1');
  assert.equal(added.length, 1); assert.deepEqual([...added[0].files].sort(), extra);
  assert.equal(added[0].reasons['lib/part7.mjs'], 'Split the helpers into parts'); assert.ok(added[0].worker && added[0].snapshot);
  assert.equal(ctx.state.items.T1.joined.length, 7);
});

test('T8: files move only with "devpilot files reassign", only while their task has no running agent, and the move is recorded', async (t) => {
  const { root, ctx } = makeProject(t); const shared = 'src/shared.mjs';
  start(ctx, [task('T1', { files: ['src/t1.mjs', 'tests/t1.test.mjs', shared] }), task('T2')]);
  const live = (await advance(ctx)).started.map((w) => ({ w, id: launch(ctx, w) })); const one = live.find((x) => x.w.item === 'T1');
  const move = () => ctx.store.transact((d, emit) => workers.reassignFiles(ctx, d, emit, { files: [shared], from: 'T1', to: 'T2', reason: 'T2 builds the shared helper' }));
  assert.throws(move, /working on T1 now/);
  assert.throws(() => ctx.store.transact((d, emit) => workers.reassignFiles(ctx, d, emit, { files: [shared], from: 'T1', to: 'T2' })), /Say why/);
  write(root, shared, 'export const shared = 1;\n'); finish(ctx, one.w, one.id, defaults.builder({ dir: root, item: ctx.state.items.T1 }));
  assert.ok(ctx.state.snapshots[ctx.state.items.T1.snapshot].files.includes(shared));
  const r = move(); assert.equal(r.again, true);
  assert.ok(!ctx.state.items.T1.files.includes(shared)); assert.ok(ctx.state.items.T2.files.includes(shared));
  assert.ok(!ctx.state.snapshots[ctx.state.items.T1.snapshot].files.includes(shared), 'T1 is checked again without it');
  const e = ctx.store.readJournal().entries.find((x) => x.type === 'task.files-reassigned');
  assert.deepEqual([e.from, e.to, e.files, e.reason], ['T1', 'T2', [shared], 'T2 builds the shared helper']);
  const two = live.find((x) => x.w.item === 'T2'); finish(ctx, two.w, two.id, defaults.builder({ dir: root, item: ctx.state.items.T2 }));
  await drive(ctx);
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
  const filesOf = (id) => git(root, 'show', '--name-only', '--format=', ctx.state.items[id].commit).split('\n');
  assert.ok(filesOf('T2').includes(shared), 'the moved file is committed with its new task'); assert.ok(!filesOf('T1').includes(shared));
});

// DP-037a: T2's check imports T1's file while T1's agent has only half written it.
const t2Uses = (extra = '') => (dir) => {
  write(dir, 'src/t2.mjs', "export const t2 = () => 't2';\n");
  write(dir, 'tests/t2.test.mjs', `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { t1${extra} } from '../src/t1.mjs';\nimport { t2 } from '../src/t2.mjs';\ntest('t2', () => { assert.equal(t2(), 't2'); assert.equal(typeof t1${extra}, 'function'); });\n`);
  return { status: 'completed', summary: 'T2 done' };
};
async function halfWritten(t, extra = '') {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]);
  const live = (await advance(ctx)).started.map((w) => ({ w, id: launch(ctx, w) })); const one = live.find((x) => x.w.item === 'T1'); const two = live.find((x) => x.w.item === 'T2');
  write(root, 'src/t1.mjs', 'export const t1 = ( => \n'); // T1's agent is in the middle of its edit
  finish(ctx, two.w, two.id, t2Uses(extra)(root)); await drive(ctx, {}, { rounds: 3 });
  return { root, ctx, one };
}
const findingsOf = (ctx, id) => Object.values(ctx.state.findings).filter((f) => f.item === id);
const testFindings = (ctx, id) => Object.values(ctx.state.findings).filter((f) => f.item === id && f.source === 'test');

test("DP-037a: a check that fails on another task's half-written file is no finding; the task waits and is committed after it", async (t) => {
  const { root, ctx, one } = await halfWritten(t);
  assert.deepEqual(testFindings(ctx, 'T2'), []); assert.deepEqual(ctx.state.items.T2.checkWait?.tasks, ['T1']); assert.equal(ctx.state.items.T2.verification, 'testing');
  finish(ctx, one.w, one.id, defaults.builder({ dir: root, item: ctx.state.items.T1 })); await drive(ctx);
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
  assert.deepEqual(testFindings(ctx, 'T2'), []); assert.equal(ctx.state.items.T2.checkWait, undefined);
  git(root, 'merge-base', '--is-ancestor', ctx.state.items.T1.commit, ctx.state.items.T2.commit);
});

test('DP-037a: a check that still fails after the other task is committed becomes the waiting task\'s finding', async (t) => {
  const { root, ctx, one } = await halfWritten(t, 'Extra');
  assert.deepEqual(testFindings(ctx, 'T2'), []);
  finish(ctx, one.w, one.id, defaults.builder({ dir: root, item: ctx.state.items.T1 }));
  await drive(ctx, {}, { until: (c) => testFindings(c, 'T2').length > 0 });
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.equal(testFindings(ctx, 'T2').length, 1); assert.notEqual(ctx.state.items.T2.verification, 'verified');
});

test('DP-037a: two tasks whose checks each need the other\'s uncommitted file get one blocker each, and neither is verified', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]);
  const failing = (a) => { const r = defaults.builder(a); const me = a.item.id.toLowerCase(); const other = me === 't1' ? 't2' : 't1';
    write(a.dir, `tests/${me}.test.mjs`, `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${other} } from '../src/${other}.mjs';\ntest('${me}', () => assert.equal(${other}(), '${other}'));\n`); return r; };
  await drive(ctx, { builder: failing }, { rounds: 4 });
  for (const id of ['T1', 'T2']) {
    const mine = Object.values(ctx.state.blockers).filter((b) => b.item === id && b.source === 'mutual-wait' && b.status === 'open');
    assert.equal(mine.length, 1, id); assert.notEqual(ctx.state.items[id].verification, 'verified'); assert.deepEqual(testFindings(ctx, id), []);
  }
  // Run together with the other task's files the checks pass, so the tasks need each other: no finding (FO-4).
  assert.ok(Object.values(ctx.state.evidence).some((e) => e.purpose === 'together' && e.status === 'PASSED'));
});

test('DP-037a: a task waiting for one that is put on hold gets one blocker naming how to move the files, and it closes when that task continues', async (t) => {
  const { ctx } = await halfWritten(t);
  ctx.store.transact((d) => { d.items.T1.hold = { kind: 'on_hold', reason: 'Paused by the user', at: new Date().toISOString() }; });
  await advance(ctx);
  const held = () => Object.values(ctx.state.blockers).filter((b) => b.item === 'T2' && b.source === 'owner-held');
  assert.equal(held().length, 1); assert.equal(held()[0].status, 'open'); assert.ok(held()[0].options.some((o) => /devpilot files reassign/.test(o)));
  await advance(ctx); assert.equal(held().length, 1, 'only one');
  ctx.store.transact((d) => { d.items.T1.hold = null; }); await advance(ctx);
  assert.equal(held()[0].status, 'resolved');
});

test("DP-037b: a task that passes only with another task's uncommitted change to a tracked file is committed after it", async (t) => {
  const { root, ctx } = makeProject(t, { files: { 'src/util.mjs': 'export const a = 1;\n' } }); let held = false;
  start(ctx, [task('T1', { files: ['src/util.mjs', 'tests/t1.test.mjs'] }), task('T2')]);
  await drive(ctx, {
    builder(a) {
      if (a.item.id === 'T1') { write(a.dir, 'src/util.mjs', 'export const a = 1;\nexport const b = 2;\n'); write(a.dir, 'tests/t1.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { b } from '../src/util.mjs';\ntest('t1', () => assert.equal(b, 2));\n"); return { status: 'completed', summary: 'T1 done' }; }
      write(a.dir, 'src/t2.mjs', "import { b } from './util.mjs';\nexport const t2 = () => b;\n"); write(a.dir, 'tests/t2.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { t2 } from '../src/t2.mjs';\ntest('t2', () => assert.equal(t2(), 2));\n");
      return { status: 'completed', summary: 'T2 done' };
    },
    // T1 needs one correction, so T2 is verified first.
    reviewer(a) { const r = defaults.reviewer(a); if (a.item.id === 'T1' && !held) { held = true; r.verdict = 'changes_requested'; r.findings = [finding({ file: 'src/util.mjs', title: 'Name b better' })]; } return r; },
    fixer(a) { write(a.dir, 'src/util.mjs', 'export const a = 1;\nexport const b = 2; // the second value\n'); return defaults.fixer(a); },
  });
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
  git(root, 'merge-base', '--is-ancestor', ctx.state.items.T1.commit, ctx.state.items.T2.commit);
  assert.match(git(root, 'show', `${ctx.state.items.T2.commit}:src/util.mjs`), /export const b/);
});

test('ext2 (i): a verified task that is not committed keeps its files: no other task starts on them, and no other result takes them', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { commits: { auto: false } } });
  start(ctx, [task('T1'), task('T2'), task('T3', { files: ['src/t1.mjs', 'tests/t3.test.mjs'] })]);
  await drive(ctx, { builder: (a) => (a.item.id === 'T2' ? null : defaults.builder(a)) }, { until: (c) => c.state.items.T1.verification === 'verified' });
  // T2 opened after T1's last agent ended, as when T2 is restarted later: no agent of T1 is busy while T2 runs.
  ctx.store.transact((d) => { d.items.T2.opened = new Date(Date.now() + 1000).toISOString(); });
  assert.equal(ctx.state.items.T1.delivery, 'none'); assert.ok(['proposed', 'ready'].includes(ctx.state.items.T3.impl), 'T3 has not started: it waits for the files T1 holds');
  const w2 = Object.values(ctx.state.workers).find((w) => w.item === 'T2' && w.status === 'running');
  write(root, 'src/t1.mjs', "export const t1 = () => 'changed by T2';\n"); // a shell write, which the hook does not see beforehand
  finish(ctx, w2, w2.agentId, { ...defaults.builder({ dir: root, item: ctx.state.items.T2 }), files: ['src/t1.mjs'] });
  assert.ok(!ctx.state.snapshots[ctx.state.items.T2.snapshot].files.includes('src/t1.mjs'), "T1's file is not taken into T2");
  assert.ok(Object.values(ctx.state.findings).some((f) => f.item === 'T2' && f.key === 'theirs:src/t1.mjs' && f.status === 'OPEN'));
  assert.ok(!(ctx.state.items.T2.joined ?? []).some((j) => j.file === 'src/t1.mjs'));
});

// DP-037c: T1's agent puts a line into src/t2.mjs, which T2 holds, after T2's builder finished.
const MARK = '// added by T1';
async function strayInto(t, { named = true, undo = false } = {}) {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]);
  const live = (await advance(ctx)).started.map((w) => ({ w, id: launch(ctx, w) })); const one = live.find((x) => x.w.item === 'T1'); const two = live.find((x) => x.w.item === 'T2');
  finish(ctx, two.w, two.id, defaults.builder({ dir: root, item: ctx.state.items.T2 }));
  const r = defaults.builder({ dir: root, item: ctx.state.items.T1 }); write(root, 'src/t2.mjs', `export const t2 = () => 't2';\n${MARK}\n`);
  if (!named) ctx.store.transact((d) => { d.items.T1.edited = ['src/t2.mjs']; }); // as the hook records a shell command of T1's agent
  finish(ctx, one.w, one.id, named ? { ...r, files: ['src/t2.mjs'] } : r);
  await drive(ctx, { fixer(a) { if (undo && a.item.id === 'T1') write(a.dir, 'src/t2.mjs', "export const t2 = () => 't2';\n"); return defaults.fixer(a); } });
  return { root, ctx };
}
const strayFinding = (ctx) => Object.values(ctx.state.findings).find((f) => f.item === 'T1' && f.key === 'theirs:src/t2.mjs');

for (const named of [true, false]) {
  test(`DP-037c (${named ? 'named' : 'shell edit'}): another task's edit in a file is never committed with the task that holds the file`, async (t) => {
    const { root, ctx } = await strayInto(t, { named });
    assert.ok(strayFinding(ctx), 'the editing task gets a finding');
    const t2 = ctx.state.items.T2; if (t2.commit) assert.doesNotMatch(git(root, 'show', `${t2.commit}:src/t2.mjs`), new RegExp(MARK));
    assert.equal(t2.delivery, 'none', 'T2 waits while the edit is in its file');
  });
}

test('DP-037c: the task waits while the edit is in its file, and is committed with exactly its own content once the edit is undone', async (t) => {
  const { root, ctx } = await strayInto(t, { undo: true });
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
  assert.doesNotMatch(git(root, 'show', `${ctx.state.items.T2.commit}:src/t2.mjs`), new RegExp(MARK));
  assert.equal(strayFinding(ctx).status, 'VERIFIED', 'closed by the engine, not escalated');
  assert.ok(!Object.values(ctx.state.blockers).some((b) => b.item === 'T1' && b.status === 'open'));
});

test('DP-037c: when the editing task stops with its edit still in place, the waiting task gets one blocker instead of waiting for ever', async (t) => {
  const { ctx } = await strayInto(t);
  const mine = Object.values(ctx.state.blockers).filter((b) => b.item === 'T2' && b.source === 'foreign-edit');
  assert.equal(mine.length, 1); assert.equal(mine[0].status, 'open'); assert.match(mine[0].title, /src\/t2\.mjs of T2 holds an edit by T1/);
  assert.deepEqual(mine[0].findings, [strayFinding(ctx).id]);
});

test("ext2 (iv): a file of the task that the user commits while it runs stays in the task, named with its commit, and is reviewed with it", async (t) => {
  const { root, ctx } = makeProject(t, { files: { 'package.json': '{ "name": "sample" }\n' } }); start(ctx, [task('T1', { files: ['src/t1.mjs', 'tests/t1.test.mjs', 'package.json'] })]); let packet = '';
  await drive(ctx, {
    builder(a) { const r = defaults.builder(a); write(root, 'package.json', '{ "name": "sample", "type": "module" }\n'); git(root, 'add', 'package.json'); git(root, 'commit', '-q', '-m', 'Set the module type'); return r; },
    reviewer(a) { packet ||= read(root, a.w.packet); return defaults.reviewer(a); },
  });
  const sha = git(root, 'log', '-1', '--format=%H', '--', 'package.json'); const snap = ctx.state.snapshots[Object.values(ctx.state.snapshots).find((s) => s.item === 'T1').id];
  assert.ok(snap.files.includes('package.json')); assert.deepEqual(snap.elsewhere, [{ file: 'package.json', commits: [sha] }]);
  assert.match(packet, /## Already in commits DevPilot has not verified for this task[\s\S]*package\.json: [0-9a-f]{10}/);
});

// T11-a: a commit of the user with exactly the reviewed content is the task's commit (exact adoption, which also closes FO-9).
test('ext2 (iv): a verified task whose whole content the user committed counts as committed by that commit, and is neither committed again nor blocked', async (t) => {
  const { root, ctx } = makeProject(t, { settings: { commits: { auto: false } } }); start(ctx, [task('T1')]);
  await drive(ctx, {}, { until: (c) => c.state.items.T1.verification === 'verified' });
  git(root, 'add', 'src/t1.mjs', 'tests/t1.test.mjs'); git(root, 'commit', '-q', '-m', 'Commit the work myself');
  ctx.store.transact((d) => { d.items.T1.commitAnswer = { status: 'approved', snapshot: d.items.T1.snapshot }; }); // committing would be allowed
  await advance(ctx); await advance(ctx);
  const i = ctx.state.items.T1; const mine = git(root, 'rev-parse', 'HEAD');
  assert.equal(i.delivery, 'committed'); assert.equal(i.commit, mine); assert.equal(ctx.state.commits[mine].label, 'exact'); assert.equal(effective(ctx.state, i).label, 'Committed');
  assert.equal(git(root, 'log', '-1', '--format=%s'), 'Commit the work myself', 'not committed again');
  assert.ok(!Object.values(ctx.state.blockers).some((b) => b.item === 'T1' && /git commit failed|stopped moving/.test(b.title)));
});

test('ext2 (iii): a file the result names as changed but the content does not hold leaves the task unverified, with a blocker naming it', async (t) => {
  const { ctx } = makeProject(t, { files: { 'docs/usage.md': '# Usage\n' } }); start(ctx, [task('T1', { files: ['src/t1.mjs', 'tests/t1.test.mjs', 'docs/usage.md'] })]);
  await drive(ctx, { builder: (a) => ({ ...defaults.builder(a), files: ['src/t1.mjs', 'tests/t1.test.mjs', 'docs/usage.md'] }) });
  const b = Object.values(ctx.state.blockers).find((x) => x.item === 'T1' && x.source === 'missing-change');
  assert.ok(b); assert.equal(b.status, 'open'); assert.match(b.title, /docs\/usage\.md/); assert.deepEqual(b.files, ['docs/usage.md']);
  assert.notEqual(ctx.state.items.T1.verification, 'verified'); assert.equal(ctx.state.items.T1.delivery, 'none');
});

test('ext2 (iii) after (iv): a named file of the task that the user committed is not reported missing', async (t) => {
  const { root, ctx } = makeProject(t, { files: { 'docs/usage.md': '# Usage\n' } }); start(ctx, [task('T1', { files: ['src/t1.mjs', 'tests/t1.test.mjs', 'docs/usage.md'] })]);
  await drive(ctx, { builder(a) { const r = defaults.builder(a); write(root, 'docs/usage.md', '# Usage\n\nCall t1.\n'); git(root, 'add', 'docs/usage.md'); git(root, 'commit', '-q', '-m', 'Document t1'); return { ...r, files: ['docs/usage.md'] }; } });
  assert.ok(!Object.values(ctx.state.blockers).some((x) => x.item === 'T1' && x.source === 'missing-change')); assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('T8: state saved by an earlier version, without the new fields, goes on and is committed', async (t) => {
  const { ctx } = makeProject(t, { files: { 'tsconfig.json': '{}\n' } }); start(ctx, [task('T1'), task('T2')]);
  // T1 joins tsconfig.json; the run stops before the reviews.
  await drive(ctx, { builder(a) { const r = defaults.builder(a); if (a.item.id !== 'T1') return r; write(a.dir, 'tsconfig.json', '{ "compilerOptions": {} }\n'); return { ...r, files: ['tsconfig.json'] }; } }, { rounds: 1 });
  assert.ok(ctx.state.items.T1.joined?.length, 'the new fields exist before they are removed');
  ctx.store.transact((d) => { for (const i of Object.values(d.items)) { delete i.joined; delete i.checkWait; delete i.gave; delete i.contentIn; } for (const s of Object.values(d.snapshots)) delete s.elsewhere; for (const f of Object.values(d.findings)) { delete f.owner; delete f.ref; } });
  await drive(ctx);
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
});

// ---- ext2 (ii): a task's checks run on exactly the content it is committed with: HEAD and its own files ----
const testOf = (body, imports) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\n${imports}\ntest('check', () => { ${body} });\n`;

test("ext2 (ii): another task's half-finished edit of a committed file does not change a task's checks", async (t) => {
  const { root, ctx } = makeProject(t, { files: { 'src/util.mjs': 'export const a = 1;\n' } }); start(ctx, [task('T1', { files: ['src/util.mjs', 'tests/t1.test.mjs'] }), task('T2')]);
  const live = (await advance(ctx)).started.map((w) => ({ w, id: launch(ctx, w) })); const two = live.find((x) => x.w.item === 'T2');
  write(root, 'src/util.mjs', 'export const a = ( => \n'); // T1's agent is in the middle of its edit
  write(root, 'src/t2.mjs', "import { a } from './util.mjs';\nexport const t2 = () => a;\n"); write(root, 'tests/t2.test.mjs', testOf('assert.equal(t2(), 1);', "import { t2 } from '../src/t2.mjs';"));
  finish(ctx, two.w, two.id, { status: 'completed', summary: 'T2 done' }); await drive(ctx);
  assert.equal(ctx.state.items.T2.delivery, 'committed'); assert.equal(ctx.state.items.T2.checkWait, undefined); assert.deepEqual(testFindings(ctx, 'T2'), []);
  assert.ok(Object.values(ctx.state.workers).some((w) => w.item === 'T1' && w.status === 'running'), 'T1 still works on its file');
});

test('ext2 (ii): task checks run in a check copy outside the working folder, bound to its tree, and the copy is removed afterwards', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  await drive(ctx, { builder(a) { const r = defaults.builder(a); write(a.dir, 'tests/t1.test.mjs', testOf("console.log(`ran in ${process.cwd()}`); assert.equal(t1(), 't1');", "import { t1 } from '../src/t1.mjs';")); return r; } });
  assert.equal(ctx.state.items.T1.delivery, 'committed');
  const runs = Object.values(ctx.state.evidence).filter((e) => e.item === 'T1' && e.unit === 'tests/t1.test.mjs'); assert.ok(runs.length);
  for (const e of runs) { assert.match(read(root, e.log), /ran in .*[\\/]+\.devpilot[\\/]+checks[\\/]+/); assert.match(e.tree ?? '', /^[0-9a-f]{40,64}$/); }
  assert.deepEqual(fs.existsSync(path.join(root, '.devpilot/checks')) ? fs.readdirSync(path.join(root, '.devpilot/checks')) : [], []);
});

test('ext2 (ii): installed packages are linked into the check copy', async (t) => {
  const { root, ctx } = makeProject(t, { files: { '.gitignore': 'node_modules/\n' } }); write(root, 'node_modules/dep/package.json', '{ "name": "dep", "type": "module", "main": "index.js" }\n'); write(root, 'node_modules/dep/index.js', 'export const dep = 7;\n');
  start(ctx, [task('T1')]);
  await drive(ctx, { builder(a) { const r = defaults.builder(a); write(a.dir, 'tests/t1.test.mjs', testOf("assert.equal(t1(), 't1'); assert.equal(dep, 7);", "import { t1 } from '../src/t1.mjs';\nimport { dep } from 'dep';")); return r; } });
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.deepEqual(testFindings(ctx, 'T1'), []);
});

// ---- FO-1: a task that breaks an existing test another task is editing is never verified ----
async function breaksBase(t, { verifiedFirst = false } = {}) {
  const files = { 'src/base.mjs': 'export const base = 1;\n', 'tests/base.test.mjs': testOf('assert.equal(base, 1);', "import { base } from '../src/base.mjs';") };
  const { root, ctx } = makeProject(t, { files, ...(verifiedFirst ? { settings: { commits: { auto: false } } } : {}) });
  start(ctx, [task('T1', { files: ['tests/base.test.mjs'], tests: ['tests/base.test.mjs'] }), task('T2', { files: ['src/base.mjs', 'src/t2.mjs', 'tests/t2.test.mjs'] })]);
  const t1 = (a) => { fs.appendFileSync(path.join(a.dir, 'tests/base.test.mjs'), '// a comment from T1\n'); return { status: 'completed', summary: 'T1 done' }; };
  const t2 = (a) => { write(a.dir, 'src/base.mjs', 'export const base = 2;\n'); write(a.dir, 'src/t2.mjs', "export const t2 = () => 't2';\n"); write(a.dir, 'tests/t2.test.mjs', testOf("assert.equal(t2(), 't2');", "import { t2 } from '../src/t2.mjs';")); return { status: 'completed', summary: 'T2 done' }; };
  if (verifiedFirst) await drive(ctx, { builder: (a) => (a.item.id === 'T1' ? t1(a) : t2(a)) });
  else {
    const live = (await advance(ctx)).started.map((w) => ({ w, id: launch(ctx, w) })); const two = live.find((x) => x.w.item === 'T2');
    t1({ dir: root }); finish(ctx, two.w, two.id, t2({ dir: root })); await drive(ctx); // T1's agent is still running
  }
  return ctx;
}
test('FO-1: a task that breaks a committed test is not verified while another task edits that test', async (t) => {
  const ctx = await breaksBase(t); assert.notEqual(ctx.state.items.T2.verification, 'verified'); assert.equal(ctx.state.items.T2.delivery, 'none');
});
test('FO-1: the same when the task editing the test is verified but not committed', async (t) => {
  const ctx = await breaksBase(t, { verifiedFirst: true }); assert.equal(ctx.state.items.T1.verification, 'verified'); assert.notEqual(ctx.state.items.T2.verification, 'verified');
});
test("FO-1: another task's new test that fails does not hold a task back", async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]);
  const live = (await advance(ctx)).started.map((w) => ({ w, id: launch(ctx, w) })); const two = live.find((x) => x.w.item === 'T2');
  write(ctx.root, 'tests/t1.test.mjs', testOf('assert.equal(1, 2);', '')); // T1's new test, failing while T1 works
  finish(ctx, two.w, two.id, defaults.builder({ dir: ctx.root, item: ctx.state.items.T2 })); await drive(ctx);
  assert.equal(ctx.state.items.T2.delivery, 'committed'); assert.deepEqual(testFindings(ctx, 'T2'), []);
});

// ---- FO-2: a verified task whose content the user committed counts as done ----
test('FO-2: when the user commits exactly a task\'s files during its review, that commit is the task\'s, no blocker is made, and the next task starts', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); let once = false;
  await drive(ctx, { reviewer(a) { if (a.item.id === 'T1' && !once) { once = true; git(root, 'add', 'src/t1.mjs', 'tests/t1.test.mjs'); git(root, 'commit', '-q', '-m', 'My own commit of the work'); } return defaults.reviewer(a); } });
  const mine = git(root, 'log', '--format=%H', '--grep=^My own commit of the work$'); assert.equal(ctx.state.items.T1.commit, mine); assert.equal(effective(ctx.state, ctx.state.items.T1).label, 'Committed');
  assert.deepEqual(Object.values(ctx.state.blockers).filter((b) => b.item === 'T1').map((b) => b.title), []);
  assert.equal(ctx.state.items.T2.delivery, 'committed');
});
test('FO-2: content only partly in the user\'s commit is not counted as done', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); let once = false;
  await drive(ctx, { reviewer(a) { if (a.item.id === 'T1' && !once) { once = true; git(root, 'add', 'src/t1.mjs'); git(root, 'commit', '-q', '-m', 'Part of the work'); } return defaults.reviewer(a); } });
  assert.equal(ctx.state.items.T1.contentIn, undefined); assert.equal(ctx.state.items.T1.delivery, 'committed', 'the rest is committed by DevPilot');
});

// ---- FO-3: with one suite command, the task with the bug is fixed and the other is committed ----
// FO-3 and FO-4: under one suite command each task is checked on its own content. A task's own bug gets its fixer, a task
// without one is committed, and two tasks with a bug each do not wait for each other: the check that fails for both runs once
// with both tasks' files, fails there too, and is the task's own finding.
for (const bugs of [['T1'], ['T1', 'T2']]) {
  test(`FO-${bugs.length === 1 ? '3' : '4'}: one suite command, a bug in ${bugs.join(' and ')}: one fixer for each task with a bug, both committed, no mutual wait`, async (t) => {
    const suite = "for (const n of ['t1', 't2']) {\n  let m; try { m = await import(`./src/${n}.mjs`); } catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND') continue; throw e; }\n  if (m[n]() !== n) { console.error(`${n} is wrong`); process.exit(1); }\n}\n";
    const { ctx } = makeProject(t, { files: { 'suite.mjs': suite }, settings: { tests: { units: [{ id: 'suite', command: ['node', 'suite.mjs'] }], discover: [] } } });
    start(ctx, [task('T1', { files: ['src/t1.mjs'], tests: [] }), task('T2', { files: ['src/t2.mjs'], tests: [] })]); const fixers = { T1: 0, T2: 0 };
    await drive(ctx, {
      builder(a) { const n = a.item.id.toLowerCase(); write(a.dir, `src/${n}.mjs`, `export const ${n} = () => '${bugs.includes(a.item.id) ? 'bug' : n}';\n`); return { status: 'completed', summary: `${a.item.id} done` }; },
      fixer(a) { fixers[a.item.id]++; const n = a.item.id.toLowerCase(); write(a.dir, `src/${n}.mjs`, `export const ${n} = () => '${n}';\n`); return defaults.fixer(a); },
    });
    for (const id of ['T1', 'T2']) { assert.equal(ctx.state.items[id].delivery, 'committed', id); assert.equal(fixers[id], bugs.includes(id) ? 1 : 0, id); if (!bugs.includes(id)) assert.deepEqual(testFindings(ctx, id), []); }
    assert.ok(!Object.values(ctx.state.blockers).some((b) => b.source === 'mutual-wait'));
    if (bugs.length === 2) assert.ok(Object.values(ctx.state.evidence).some((e) => e.purpose === 'together' && e.status === 'FAILED'));
  });
}

test("check copies: a copy of another live process is kept, also when its own ID is all digits; a dead process's copy and this process's unused one are removed", (t) => {
  const { root, ctx } = makeProject(t); const top = path.join(root, '.devpilot/checks');
  const live = path.join(top, `abcdef1234-${process.ppid}-1234`), unused = path.join(top, `abcdef1234-${process.pid}-5678`), old = path.join(top, 'abcdef1234-999999-1234'), older = path.join(top, 'abcdef1234-999998');
  for (const d of [live, unused, old, older]) fs.mkdirSync(d, { recursive: true });
  const dir = openCheckCopy(ctx, ctx.git.head()); closeCheckCopy(ctx, dir);
  assert.ok(fs.existsSync(live)); for (const d of [unused, old, older]) assert.ok(!fs.existsSync(d), d);
});

// FO-5: on Windows a process a check left running keeps its copy busy. That never stops the engine or hides the result.
test('FO-5: a check copy that cannot be deleted does not stop the work; it is removed by a later clean-up', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  const rm = fs.rmSync; let busy = true; let refused = 0;
  fs.rmSync = function (p, ...rest) { if (busy && /[\\/]\.devpilot[\\/]checks[\\/]/.test(String(p))) { refused++; throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${p}'`), { code: 'EBUSY' }); } return rm.call(this, p, ...rest); };
  t.after(() => { fs.rmSync = rm; });
  await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.ok(refused > 0, 'a deletion was refused');
  const top = path.join(root, '.devpilot/checks'); assert.ok(fs.readdirSync(top).length > 0, 'the busy copies are still there');
  busy = false; closeCheckCopy(ctx, openCheckCopy(ctx, ctx.git.head()));
  assert.deepEqual(fs.readdirSync(top), []);
});

// FO-6: in a check copy another task's change to a tracked file is not there. When no check loads the file that needs it,
// the task is still committed after that task (DP-037b).
test("FO-6: a task whose file needs another task's change to a tracked file, and whose checks do not load that file, is committed after it", async (t) => {
  const { root, ctx } = makeProject(t, { files: { 'src/util.mjs': 'export const a = 1;\n' } });
  start(ctx, [task('T1', { files: ['src/util.mjs', 'tests/t1.test.mjs'] }), task('T2', { files: ['src/t2.mjs', 'tests/t2.test.mjs'], tests: ['tests/t2.test.mjs'] })]);
  const live = (await advance(ctx)).started.map((w) => ({ w, id: launch(ctx, w) })); const one = live.find((x) => x.w.item === 'T1'); const two = live.find((x) => x.w.item === 'T2');
  write(root, 'src/util.mjs', 'export const a = 1;\nexport const b = 2;\n'); // T1 is still adding b
  write(root, 'src/t2.mjs', "import { b } from './util.mjs';\nexport const t2 = () => b;\n");
  write(root, 'tests/t2.test.mjs', testOf("assert.ok(fs.existsSync(new URL('../src/t2.mjs', import.meta.url)));", "import fs from 'node:fs';"));
  finish(ctx, two.w, two.id, { status: 'completed', summary: 'T2 done' }); await drive(ctx);
  assert.notEqual(ctx.state.items.T2.delivery, 'committed', 'not before T1'); assert.deepEqual(ctx.state.items.T2.after, ['T1']);
  write(root, 'tests/t1.test.mjs', testOf('assert.equal(b, 2);', "import { b } from '../src/util.mjs';"));
  finish(ctx, one.w, one.id, { status: 'completed', summary: 'T1 done' }); await drive(ctx);
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
  git(root, 'merge-base', '--is-ancestor', ctx.state.items.T1.commit, ctx.state.items.T2.commit);
});

// ---- FO-10: waits of either kind that point at each other are never silent ----
const mutualBlockers = (ctx, id) => Object.values(ctx.state.blockers).filter((b) => b.item === id && b.source === 'mutual-wait' && b.status === 'open');
test("FO-10: a check that waits for a task committed only after it runs with that task's files; its own bug gets its fixer, and both are committed", async (t) => {
  const suite = "for (const n of ['t1', 't2']) {\n  let m; try { m = await import(`./src/${n}.mjs`); } catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND') continue; throw e; }\n  if (m[n]() !== n) { console.error(`${n} is wrong`); process.exit(1); }\n}\n";
  const { ctx } = makeProject(t, { files: { 'suite.mjs': suite }, settings: { tests: { units: [{ id: 'suite', command: ['node', 'suite.mjs'] }], discover: [] } } });
  start(ctx, [task('T1', { files: ['src/t1.mjs'], tests: [] }), task('T2', { files: ['src/t2.mjs'], tests: [] })]); const fixers = { T1: 0, T2: 0 };
  await drive(ctx, {
    builder(a) { if (a.item.id === 'T1') write(a.dir, 'src/t1.mjs', "export const t1 = () => 'bug';\n"); else write(a.dir, 'src/t2.mjs', "import { t1 } from './t1.mjs';\nexport const t2 = () => (typeof t1 === 'function' ? 't2' : 'x');\n"); return { status: 'completed', summary: `${a.item.id} done` }; },
    fixer(a) { fixers[a.item.id]++; if (a.item.id === 'T1') write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1';\n"); return defaults.fixer(a); },
  }, { rounds: 20 });
  assert.deepEqual(fixers, { T1: 1, T2: 0 });
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
  assert.ok(Object.values(ctx.state.evidence).some((e) => e.purpose === 'together' && e.item === 'T1' && e.status === 'FAILED'));
  git(ctx.root, 'merge-base', '--is-ancestor', ctx.state.items.T1.commit, ctx.state.items.T2.commit);
});

test('FO-10: when the run together passes, the tasks need each other: each gets one blocker that says how, and neither is committed', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]);
  await drive(ctx, { builder(a) {
    if (a.item.id === 'T1') { write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1';\n"); write(a.dir, 'tests/t1.test.mjs', testOf("assert.equal(t2(), 't2');", "import { t2 } from '../src/t2.mjs';")); }
    else { write(a.dir, 'src/t2.mjs', "import { t1 } from './t1.mjs';\nexport const t2 = () => (t1() === 't1' ? 't2' : 'x');\n"); write(a.dir, 'tests/t2.test.mjs', testOf("assert.ok(fs.readFileSync('src/t2.mjs', 'utf8').includes('t2'));", "import fs from 'node:fs';")); }
    return { status: 'completed', summary: `${a.item.id} done` };
  } }, { rounds: 20, until: (c) => ['T1', 'T2'].every((id) => mutualBlockers(c, id).length) });
  for (const id of ['T1', 'T2']) { assert.equal(mutualBlockers(ctx, id).length, 1, id); assert.equal(ctx.state.items[id].delivery, 'none', id); assert.deepEqual(testFindings(ctx, id), [], id); }
  assert.match(mutualBlockers(ctx, 'T1')[0].title, /T1's checks need the uncommitted files of T2.*T2 is committed only after T1/);
  assert.ok(Object.values(ctx.state.evidence).some((e) => e.purpose === 'together' && e.item === 'T1' && e.status === 'PASSED'));
});

test('FO-10: three tasks whose waits form a cycle each get one blocker naming the other two', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2'), task('T3')]); const needs = { T1: 't2', T2: 't3' };
  await drive(ctx, { builder(a) {
    const n = a.item.id.toLowerCase();
    if (n === 't3') { write(a.dir, 'src/t3.mjs', "import { t1 } from './t1.mjs';\nexport const t3 = () => (t1() === 't1' ? 't3' : 'x');\n"); write(a.dir, 'tests/t3.test.mjs', testOf("assert.ok(fs.readFileSync('src/t3.mjs', 'utf8').includes('t3'));", "import fs from 'node:fs';")); }
    else { const o = needs[a.item.id]; write(a.dir, `src/${n}.mjs`, `export const ${n} = () => '${n}';\n`); write(a.dir, `tests/${n}.test.mjs`, testOf(`assert.equal(${o}(), '${o}');`, `import { ${o} } from '../src/${o}.mjs';`)); }
    return { status: 'completed', summary: `${a.item.id} done` };
  } }, { rounds: 25, until: (c) => ['T1', 'T2', 'T3'].every((id) => mutualBlockers(c, id).length) });
  for (const id of ['T1', 'T2', 'T3']) {
    const mine = mutualBlockers(ctx, id); assert.equal(mine.length, 1, id); assert.deepEqual(mine[0].tasks, ['T1', 'T2', 'T3'].filter((x) => x !== id), id);
    assert.equal(ctx.state.items[id].delivery, 'none', id); assert.deepEqual(testFindings(ctx, id), [], id);
  }
});

test("FO-12: tasks whose new files use each other, and whose checks pass alone, get no blocker, also while their commits wait for approval", async (t) => {
  // On a branch of its own: committing on the protected main would wait for a typed approval, which tests cannot give.
  const { root, ctx } = makeProject(t, { settings: { commits: { auto: false } } }); git(root, 'checkout', '-q', '-b', 'feature'); start(ctx, [task('T1'), task('T2')]);
  const asked = (c) => Object.values(c.state.approvals).filter((a) => a.status === 'pending' && a.kind === 'commit-task').length === 2;
  await drive(ctx, { builder(a) {
    const n = a.item.id.toLowerCase(); const o = n === 't1' ? 't2' : 't1';
    write(a.dir, `src/${n}.mjs`, `import * as other from './${o}.mjs';\nexport const ${n} = () => '${n}' + typeof other;\n`);
    write(a.dir, `tests/${n}.test.mjs`, testOf(`assert.match(fs.readFileSync('src/${n}.mjs', 'utf8'), /${n}/);`, "import fs from 'node:fs';"));
    return { status: 'completed', summary: `${a.item.id} done` };
  } }, { rounds: 20, until: asked });
  assert.ok(asked(ctx), 'both commits wait for approval'); assert.deepEqual(['T1', 'T2'].map((id) => mutualBlockers(ctx, id).length), [0, 0]);
  approveAll(ctx); await drive(ctx, {}, { rounds: 10 });
  for (const id of ['T1', 'T2']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
  assert.ok(!Object.values(ctx.state.blockers).some((b) => b.source === 'mutual-wait'), 'no wait blocker at any time');
});

// ---- FO-11: a failure together with another task's files is shared by the tasks whose own checks fail ----
for (const bug of ['T1', 'T2']) for (const first of ['T1', 'T2']) {
  test(`FO-11: two tasks that need each other, a bug in ${bug}, ${first} tested first: ${bug}'s fixer corrects it and the other task uses no attempts up`, async (t) => {
    const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]); const fixers = { T1: 0, T2: 0 }; const other = bug === 'T1' ? 'T2' : 'T1';
    const body = "assert.equal(t1(), 't1'); assert.equal(t2(), 't2');"; const imports = "import { t1 } from '../src/t1.mjs';\nimport { t2 } from '../src/t2.mjs';";
    const agents = { fixer(a) { fixers[a.item.id]++; if (a.item.id === bug) { const n = bug.toLowerCase(); write(a.dir, `src/${n}.mjs`, `export const ${n} = () => '${n}';\n`); } return defaults.fixer(a); } };
    // Both builders write their files; the other task's stay uncommitted while it still runs, until the first one waits for them.
    const live = (await advance(ctx)).started.map((w) => ({ w, id: launch(ctx, w) }));
    for (const id of ['T1', 'T2']) { const n = id.toLowerCase(); write(ctx.root, `src/${n}.mjs`, `export const ${n} = () => '${id === bug ? 'bug' : n}';\n`); write(ctx.root, `tests/${n}.test.mjs`, testOf(body, imports)); }
    const one = live.find((x) => x.w.item === first); const two = live.find((x) => x.w.item !== first);
    finish(ctx, one.w, one.id, { status: 'completed', summary: `${first} done` });
    await drive(ctx, agents, { rounds: 10, until: (c) => !!c.state.items[first].checkWait });
    assert.ok(ctx.state.items[first].checkWait, `${first} waits for the other task's files`);
    finish(ctx, two.w, two.id, { status: 'completed', summary: 'done' });
    await drive(ctx, agents, { rounds: 30, until: (c) => ['T1', 'T2'].every((id) => mutualBlockers(c, id).length) });
    assert.equal(read(ctx.root, `src/${bug.toLowerCase()}.mjs`), `export const ${bug.toLowerCase()} = () => '${bug.toLowerCase()}';\n`);
    assert.ok(fixers[bug] >= 1, 'the task with the bug is fixed'); assert.ok(fixers[other] <= 1, `${other} is not sent to its fixer again and again`);
    for (const id of ['T1', 'T2']) {
      assert.ok(!findingsOf(ctx, id).some((f) => f.attempts >= ctx.config.review.attemptsPerFinding), `${id}: no attempts used up`);
      assert.ok(!Object.values(ctx.state.blockers).some((b) => b.item === id && b.status === 'open' && b.source !== 'mutual-wait'), `${id}: no other blocker`);
      assert.equal(mutualBlockers(ctx, id).length, 1, `${id}: after the fix they need each other`);
    }
    assert.ok(Object.values(ctx.state.findings).some((f) => f.item === other && f.joint), `${other} shared the finding`);
  });
}
