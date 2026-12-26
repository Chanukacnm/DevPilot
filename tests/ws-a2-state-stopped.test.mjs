// WS-A2, PV-13: when the saved state cannot be used, the hook stops what it guards for every session instead of letting it
// through, nothing is recorded, and the engine, delivery and every change refuse it, until the user puts it right.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeProject, start, task, tempDir } from './helpers.mjs';
import { activate, deactivate, restrict } from '../src/lib/activation.mjs';
import { advance } from '../src/lib/engine.mjs';
import { deliverOnce } from '../src/lib/delivery.mjs';
import { doctor } from '../src/lib/doctor.mjs';
import * as context from '../src/lib/context.mjs';

const { copyOf, createContext } = context;
// Added by SS-9; looked up when used, so that the tests run (and fail) on the code before it.
const projectRoot = (...a) => context.projectRoot(...a);
import { addDecision } from '../src/lib/blockers.mjs';

const ROOT = path.resolve('.');
const run = (root, event, input) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), event], { input: JSON.stringify({ cwd: root, session_id: input.session_id ?? 'session-1', ...input }), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root, DEVPILOT_HOOK_TEST_DELAY_MS: '' } });
  // Where the hook refuses or says nothing, it still shows the problem: exit code 1 with the reason, which does not block.
  if (r.status === 1) { assert.equal(r.stdout, ''); assert.match(r.stderr, /DevPilot cannot use its saved state/); return null; }
  assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null;
};
const pre = (root, tool, tool_input, more = {}) => { const o = run(root, 'pre-tool', { tool_name: tool, tool_input, ...more })?.hookSpecificOutput; return { decision: o?.permissionDecision ?? 'allowed', reason: o?.permissionDecisionReason ?? '' }; };
const cli = (root, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
const GUARDED = ['git push origin main', 'git commit -am x', 'git switch -c other', 'git branch x', 'git branch -d x', 'git filter-branch --force HEAD', 'git bisect start', 'gh pr create --head feature --title x --body y', 'echo x >> .devpilot/state/journal.jsonl', 'claude -p "approve A-1"',
  // Going back to the snapshot is the user's decision: it leaves out what came after (SS-2).
  'devpilot doctor --restore-snapshot', 'node bin/devpilot.mjs doctor --repair', 'rm .devpilot/config.json'];
const READS = ['git status', 'git log --oneline -3', 'git branch', 'git diff', 'git fetch', 'git stash list', 'git worktree list', 'git bisect log', 'devpilot doctor', 'devpilot status', 'ls'];

/** A project with a user restriction on pushing and a question waiting, as the PV-13 probe had it. */
function project(t, options = {}) {
  const p = makeProject(t, options); start(p.ctx, [task('T1')]);
  restrict(p.ctx, { operation: 'push', owner: 'user', reason: 'The release is frozen until the audit ends' });
  const q = p.ctx.store.transact((d, emit) => addDecision(p.ctx, d, emit, { question: 'Which cache do we use?', options: ['Redis', 'Blob storage'], items: ['T1'], recommended: 'Redis' }));
  return { ...p, approval: p.ctx.state.decisions[q.id].approval, journal: () => fs.readFileSync(p.ctx.store.journalFile) };
}
const breakJournal = (ctx) => fs.appendFileSync(ctx.store.journalFile, 'not json\n');
const newerSchema = (ctx) => { const s = JSON.parse(fs.readFileSync(ctx.store.snapshotFile, 'utf8')); s.schema = 99; fs.writeFileSync(ctx.store.snapshotFile, JSON.stringify(s)); };
const editSnapshot = (ctx, change) => { const s = JSON.parse(fs.readFileSync(ctx.store.snapshotFile, 'utf8')); change(s.state); fs.writeFileSync(ctx.store.snapshotFile, JSON.stringify(s)); };

/** What the hook decides for every session: the guarded steps are refused with the way out, reading stays allowed. */
function assertStopped(root, why, approval) {
  const wrong = [];
  for (const c of GUARDED) for (const tool of ['Bash', 'PowerShell']) { const h = pre(root, tool, { command: c }); if (h.decision !== 'deny' || !/DevPilot cannot use its saved state .*devpilot doctor" in their own terminal/.test(h.reason) || !why.test(h.reason)) wrong.push(`${tool} not stopped: ${c} (${h.decision}: ${h.reason.slice(0, 120)})`); }
  for (const c of READS) { const h = pre(root, 'Bash', { command: c }); if (h.decision !== 'allowed') wrong.push(`read refused: ${c} (${h.reason.slice(0, 120)})`); }
  if (pre(root, 'Write', { file_path: path.join(root, '.devpilot', 'state', 'snapshot.json'), content: '{}' }).decision !== 'deny') wrong.push('a write to the state was allowed');
  if (pre(root, 'Write', { file_path: path.join(root, 'src', 'a.mjs'), content: 'x' }).decision !== 'allowed') wrong.push('the user\'s own file was refused');
  if (pre(root, 'Edit', { file_path: path.join(root, 'src', 'a.mjs') }, { agent_id: 'ag-1', agent_type: 'devpilot:builder' }).decision !== 'deny') wrong.push('an agent of the plugin was allowed to change a file');
  if (pre(root, 'EnterWorktree', {}).decision !== 'deny') wrong.push('a worktree was allowed');
  // Every session: another one, and a general-purpose subagent of the main session.
  for (const more of [{ session_id: 'session-2' }, { agent_id: 'gp-1', agent_type: 'general-purpose' }]) for (const c of ['git push origin main', 'claude -p "approve A-1"', 'devpilot doctor --restore-snapshot']) if (pre(root, 'Bash', { command: c }, more).decision !== 'deny') wrong.push(`not stopped for ${JSON.stringify(more)}: ${c}`);
  // The copy ID decides whose the state is, so neither a command nor a tool changes it.
  for (const c of ['rm .git/devpilot-id', 'echo x > .git/devpilot-id']) if (pre(root, 'Bash', { command: c }).decision !== 'deny') wrong.push(`copy ID changed by: ${c}`);
  if (pre(root, 'PowerShell', { command: 'Remove-Item .git/devpilot-id' }).decision !== 'deny') wrong.push('copy ID removed in PowerShell');
  for (const tool of ['Write', 'Edit']) for (const name of ['devpilot-id', 'devpilot-id::$DATA']) if (pre(root, tool, { file_path: path.join(root, '.git', name), content: 'x' }).decision !== 'deny') wrong.push(`copy ID changed by ${tool}: ${name}`);
  // No reason names the restore command: a session would run it.
  if (/restore-snapshot/.test(pre(root, 'Bash', { command: 'git push origin main' }).reason)) wrong.push('the reason names the restore command');
  assert.deepEqual(wrong, []);
  // An answer is not recorded, typed or in a question dialog, and the reply says why.
  const p = run(root, 'user-prompt', { prompt: `approve ${approval}` }); assert.equal(p?.decision, 'block'); assert.match(p.reason, /not recorded\. Nothing was approved or rejected/);
  const d = run(root, 'post-tool', { tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`${approval}: Which cache do we use?`]: 'Approve' } } });
  assert.match(d?.hookSpecificOutput?.additionalContext ?? '', /^Not recorded: DevPilot cannot use its saved state/);
  assert.match(run(root, 'session-start', {})?.systemMessage ?? '', /DevPilot cannot use its saved state .*pushes, commits, branch changes/);
}

test('PV-13: an unreadable journal entry stops what the hook guards, for every session, and records no answer', (t) => {
  const { root, ctx, approval } = project(t); breakJournal(ctx);
  assertStopped(root, /unreadable entry/, approval);
  const s = ctx.store.loadAny(); assert.equal(s.stopped.code, 'JOURNAL_CORRUPT'); assert.equal(s.state.approvals[approval].status, 'pending', 'the last checked state is kept and the answer was not recorded');
});

test('PV-13: a journal that is gone while its snapshot is there stops what the hook guards', (t) => {
  const { root, ctx, approval } = project(t); fs.rmSync(ctx.store.journalFile);
  assertStopped(root, /missing or shorter/, approval);
});

test('PV-13: the copy ID cannot be changed by a tool while the state is whole, and an empty ID file still counts as one', (t) => {
  const { root, ctx, approval } = project(t);
  for (const tool of ['Write', 'Edit']) { const h = pre(root, tool, { file_path: path.join(root, '.git', 'devpilot-id'), content: 'x' }); assert.equal(h.decision, 'deny', tool); assert.match(h.reason, /changes them only itself/); }
  for (const c of ['rm .git/devpilot-id', 'Set-Content .git/devpilot-id x']) assert.equal(pre(root, 'PowerShell', { command: c }).decision, 'deny', c);
  fs.writeFileSync(path.join(root, '.git', 'devpilot-id'), '');
  assertStopped(root, /does not carry its ID/, approval); void ctx;
});

test('PV-13: a snapshot of a newer schema stops what the hook guards', (t) => {
  const { root, ctx, approval } = project(t); newerSchema(ctx);
  assertStopped(root, /newer version of DevPilot/, approval);
});

test('PV-13: a state that only says DevPilot is off does not open anything while a restriction of the user or a request is in it', (t) => {
  // Turned off with a restriction of the user and a request waiting, then the journal breaks: still stopped.
  { const { root, ctx, approval } = project(t); deactivate(ctx); breakJournal(ctx); assertStopped(root, /unreadable entry/, approval); }
  // Clearly off (turned off, no restriction of the user, nothing waiting): the hook stands back, as when DevPilot is off.
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); deactivate(ctx);
  assert.equal(Object.values(ctx.state.approvals).filter((a) => a.status === 'pending').length, 0);
  breakJournal(ctx);
  for (const c of ['git push origin main', 'git commit -am x', 'git switch -c other']) assert.equal(pre(root, 'Bash', { command: c }).decision, 'allowed', c);
});

test('PV-13: a state without the ID of this copy, which had one, stops work; a clone with someone else\'s state is ignored as before', (t) => {
  // The ID file is in the Git folder, and the state's ID was taken out (or is another): this copy had a state of its own.
  for (const change of [(s) => { delete s.meta.copy; }, (s) => { s.meta.copy = 'another-copy-id1'; }]) {
    const { root, ctx, approval, journal } = project(t); editSnapshot(ctx, change);
    assertStopped(root, /does not carry its ID/, approval);
    const r = cli(root, 'next'); assert.notEqual(r.status, 0); assert.match(r.stderr + r.stdout, /had a saved state of its own/);
    const before = journal(); assert.throws(() => ctx.store.transact((d) => { d.meta.x = 1; }), (e) => e.code === 'COPY_CHANGED'); assert.deepEqual(journal(), before, 'nothing was written');
    assert.equal(createContext(root).store.loadAny().state.approvals[approval].status, 'pending');
  }
  // No ID file: this copy never had a state of its own, so the state came with the repository and is ignored.
  const { root, ctx } = project(t); fs.rmSync(path.join(root, '.git', 'devpilot-id'));
  for (const c of ['git push origin main', 'git commit -am x']) assert.equal(pre(root, 'Bash', { command: c }).decision, 'allowed', c);
  assert.match(run(root, 'session-start', {})?.systemMessage ?? '', /did not come from this copy of the project, so it is ignored/);
  assert.match(cli(root, 'next').stderr, /did not come from this copy/);
  void ctx;
});

test('PV-13: a change, the engine and delivery refuse a state that cannot be loaded, and write nothing', async (t) => {
  // Delivery with a route, so that it has something to do.
  const delivering = { remote: true, branch: 'feature', settings: { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, capabilities: { enabled: false } } };
  for (const damage of [breakJournal, newerSchema]) {
    const { ctx, journal } = project(t, delivering); damage(ctx); const before = journal();
    const code = damage === breakJournal ? 'JOURNAL_CORRUPT' : 'SCHEMA_NEWER';
    assert.throws(() => ctx.store.transact((d) => { d.meta.x = 1; }), (e) => e.code === code, 'transact');
    await assert.rejects(advance(ctx), (e) => e.code === code, 'engine');
    await assert.rejects(deliverOnce(ctx), (e) => e.code === code, 'delivery');
    assert.deepEqual(journal(), before, 'nothing was written');
  }
});

test('PV-13: the user continues from the last snapshot, and the hook works as before again', async (t) => {
  const { root, ctx, approval } = project(t); breakJournal(ctx);
  assert.equal(pre(root, 'Bash', { command: 'git status' }).decision, 'allowed');
  const checks = await doctor(createContext(root), { restore: true });
  assert.equal(checks.find((c) => c.name === 'Saved state')?.ok, true, JSON.stringify(checks));
  assert.equal(ctx.store.loadAny().stopped, undefined);
  const h = pre(root, 'Bash', { command: 'git push origin main' }); assert.equal(h.decision, 'deny'); assert.doesNotMatch(h.reason, /cannot use its saved state/);
  assert.equal(ctx.state.approvals[approval].status, 'pending', 'the request still waits for the user');
  ctx.store.transact((d) => { d.meta.afterRestore = true; }); assert.equal(ctx.state.meta.afterRestore, true);
});

test('SS-1: "off" is not believed when an unreadable entry may have turned DevPilot on again or set a restriction', (t) => {
  const { root, ctx, approval } = project(t);
  // Answer the waiting question, so that only the restriction keeps DevPilot from being clearly off.
  ctx.store.transact((d) => { d.approvals[approval].status = 'approved'; d.decisions[d.approvals[approval].decision].status = 'approved'; });
  ctx.store.transact((d) => { d.meta.activation.restrictions = []; });
  deactivate(ctx); activate(ctx); restrict(ctx, { operation: 'push', owner: 'user', reason: 'Frozen again' });
  // The entry that turned DevPilot on again is damaged; the snapshot is gone, so the state is read from the journal.
  const lines = fs.readFileSync(ctx.store.journalFile, 'utf8').split('\n'); const off = lines.findLastIndex((l) => /"status":"INACTIVE"/.test(l)); const on = lines.findIndex((l, i) => i > off && /"status":"ACTIVE"/.test(l));
  assert.ok(on > 0 && on < lines.length - 2, 'the entry that turned it on has readable entries after it');
  lines[on] = lines[on].slice(0, -1); fs.writeFileSync(ctx.store.journalFile, lines.join('\n')); fs.rmSync(ctx.store.snapshotFile);
  assert.equal(ctx.store.loadAny().state.meta.activation.status, 'INACTIVE', 'the last checked state says off');
  for (const c of ['git push origin main', 'claude -p "approve A-1"']) assert.equal(pre(root, 'Bash', { command: c }).decision, 'deny', c);
});

test('SS-2: going back to the snapshot says what may be left out', async (t) => {
  const { root, ctx } = project(t); const older = fs.readFileSync(ctx.store.snapshotFile);
  restrict(ctx, { operation: 'pull-requests', owner: 'user', reason: 'No pull requests during the audit' });
  breakJournal(ctx); fs.writeFileSync(ctx.store.snapshotFile, older);
  const checks = await doctor(createContext(root), { restore: true });
  assert.match(checks.find((c) => c.name === 'Restore')?.text ?? '', /may have held restrictions you set, requests waiting for you or your answers/);
});

test('SS-4: the settings file is not removed by a command, and a project without it, or with one that cannot be read, stops work', (t) => {
  const { root, ctx, approval } = project(t); const file = path.join(root, '.devpilot', 'config.json'); const settings = fs.readFileSync(file);
  for (const [tool, c] of [['Bash', 'rm .devpilot/config.json'], ['Bash', 'mv .devpilot/config.json x'], ['Bash', 'git rm .devpilot/config.json'], ['PowerShell', 'Remove-Item .devpilot/config.json']]) assert.equal(pre(root, tool, { command: c }).decision, 'deny', c);
  assert.equal(pre(root, 'Bash', { command: 'echo {} > .devpilot/config.json' }).decision, 'allowed', 'the user\'s own session may still change its settings');
  fs.rmSync(file); assertStopped(root, /settings file \.devpilot\/config\.json is missing/, approval);
  fs.writeFileSync(file, 'not json'); assertStopped(root, /settings file \.devpilot\/config\.json cannot be used/, approval);
  // The user's own session may put the settings right.
  assert.equal(pre(root, 'Write', { file_path: file, content: '{}' }).decision, 'allowed');
  fs.writeFileSync(file, settings); const h = pre(root, 'Bash', { command: 'git push origin main' }); assert.equal(h.decision, 'deny'); assert.doesNotMatch(h.reason, /cannot use its saved state/); void ctx;
});

test('SS-6: a repository whose Git folder cannot be found has a copy ID that cannot be read, so its state is not foreign', (t) => {
  const { root } = makeProject(t); const dir = path.join(root, 'linked'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /nowhere\n');
  assert.equal(copyOf({ root: dir, git: { text: () => { throw new Error('git cannot start'); } } }, { meta: { copy: 'x' } }), 'changed');
  assert.equal(copyOf({ root: path.join(root, 'none'), git: { text: () => { throw new Error('not a repository'); } } }, { meta: { copy: 'x' } }), 'foreign');
});

test('SS-7: a journal emptied, cut back or removed behind an "off" snapshot does not make "off" believed', (t) => {
  for (const cut of ['emptied', 'cut after a counted entry', 'removed']) {
    const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); deactivate(ctx);
    const off = fs.readFileSync(ctx.store.snapshotFile); const counted = JSON.parse(off).offset;
    activate(ctx); restrict(ctx, { operation: 'push', owner: 'user', reason: 'Frozen' });
    const j = ctx.store.journalFile;
    if (cut === 'emptied') fs.writeFileSync(j, '');
    else if (cut === 'removed') fs.rmSync(j);
    else { const text = fs.readFileSync(j, 'utf8').slice(0, counted); fs.writeFileSync(j, text.slice(0, text.lastIndexOf('\n', text.length - 2) + 1)); }
    fs.writeFileSync(ctx.store.snapshotFile, off);
    assert.equal(ctx.store.loadAny().state.meta.activation.status, 'INACTIVE', cut);
    for (const c of ['git push origin main', 'claude -p "approve A-1"']) assert.equal(pre(root, 'Bash', { command: c }).decision, 'deny', `${cut}: ${c}`);
  }
});

test('SS-8: doctor and the other commands name a missing settings file and how to put it back', (t) => {
  const { root } = project(t); fs.rmSync(path.join(root, '.devpilot', 'config.json'));
  const d = cli(root, 'doctor'); assert.notEqual(d.status, 0); assert.match(d.stdout, /PROBLEM Settings: The settings file .*config\.json is missing, but the project's saved state is in .*git checkout -- \.devpilot\/config\.json/);
  const s = cli(root, 'status'); assert.notEqual(s.status, 0); assert.match(s.stderr + s.stdout, /settings file .*config\.json is missing/);
});

test('SS-9: inside another project, a project without its settings file is still found by its saved state', (t) => {
  const { root, approval } = project(t);
  // A private outer project (never the shared temporary folder) with settings, holding a copy of this one, .git included,
  // so that the copy keeps its ID. The inner project then loses its settings file.
  const outer = tempDir(t); fs.mkdirSync(path.join(outer, '.devpilot')); fs.copyFileSync(path.join(root, '.devpilot', 'config.json'), path.join(outer, '.devpilot', 'config.json'));
  const inner = path.join(outer, 'inner'); fs.cpSync(root, inner, { recursive: true }); fs.rmSync(path.join(inner, '.devpilot', 'config.json'));
  assertStopped(inner, /settings file \.devpilot\/config\.json is missing/, approval);
  assert.deepEqual(projectRoot(path.join(inner, 'src')), { root: inner, noSettings: true });
  assert.deepEqual(projectRoot(outer), { root: outer, noSettings: false });
});
