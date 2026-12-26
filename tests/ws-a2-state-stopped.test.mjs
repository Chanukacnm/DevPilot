// WS-A2, PV-13: when the saved state cannot be used, the hook stops what it guards for every session instead of letting it
// through, nothing is recorded, and the engine, delivery and every change refuse it, until the user puts it right.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeProject, start, task, tempDir } from './helpers.mjs';
import { activate, deactivate, restrict } from '../src/lib/activation.mjs';
import { withLock } from '../src/lib/store.mjs';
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
  if (r.status === 1) { assert.equal(r.stdout, ''); assert.match(r.stderr, /DevPilot cannot use its saved state|without being a set-up project of its own/); return null; }
  assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null;
};
const pre = (root, tool, tool_input, more = {}) => { const o = run(root, 'pre-tool', { tool_name: tool, tool_input, ...more })?.hookSpecificOutput; return { decision: o?.permissionDecision ?? 'allowed', reason: o?.permissionDecisionReason ?? '' }; };
// The user's own terminal: no Claude Code session. inSession runs the same command as a session would.
const cli = (root, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: '' } });
const inSession = (root, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: 'session-1' } });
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
  /* A clone has someone else's state, which knows another folder (SS-12). */
  const { root, ctx } = project(t); editSnapshot(ctx, (st) => { delete st.meta.place; }); fs.rmSync(path.join(root, '.git', 'devpilot-id'));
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

test('SS-5: find that deletes or writes from a folder holding the copy ID or the saved state is refused; one that only reads, or stays away, is not', (t) => {
  const { root } = project(t);
  const refused = ['find .git -name "devpilot*" -delete', 'find . -name devpilot-id -delete', 'find .devpilot -delete', 'find . -iname "*.JSONL" -delete', 'find . -regex ".*" -delete', 'find . -path "*/state/*" -exec rm {} +', 'find .git -exec rm {} \\;', 'find . -type f -exec rm {} +', 'find .git -name "devpilot*" -fprint x', 'find . -name "conf*" -delete', 'find .git ! -name HEAD -delete', 'find .git -name foo -o -type f -delete', 'find .git -name "[!a]evpilot-id" -delete', 'find .git -name "[" -delete'];
  const allowed = ['find src -name "*.tmp" -delete', 'find . -name "*.js" -exec grep foo {} +', 'find . -type f -exec grep foo {} +', 'find . -name "*.log" -delete', 'find .git/objects -name "*.pack" -delete', 'find . -type f -name "*.orig" ! -path "*/.git/*" -delete'];
  for (const c of refused) assert.equal(pre(root, 'Bash', { command: c }).decision, 'deny', c);
  for (const c of allowed) assert.equal(pre(root, 'Bash', { command: c }).decision, 'allowed', c);
});

const gitIn = (dir, ...a) => { const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const STEPS = (root) => [['Bash', { command: 'git push origin main' }], ['Bash', { command: 'claude -p "approve it"' }], ['Bash', { command: 'git -C .. push origin main' }], ['Write', { file_path: path.join(root, '.devpilot', 'state', 'snapshot.json'), content: '{}' }]];
const settingsIn = (dir, text) => { fs.mkdirSync(path.join(dir, '.devpilot'), { recursive: true }); fs.writeFileSync(path.join(dir, '.devpilot', 'config.json'), text); };
const INSIDE = /without being a set-up project of its own.*guards apply here.*devpilot init/;

test('SS-11: settings without a saved state below a project do not hide it: in the same repository the folder is part of it', (t) => {
  const { root } = project(t); const settings = fs.readFileSync(path.join(root, '.devpilot', 'config.json'), 'utf8');
  // The reproduction: a plain folder with only a settings file, also written with forward slashes.
  const sub = path.join(root, 'sub'); settingsIn(sub, settings);
  for (const form of [sub, sub.replace(/\\/g, '/'), path.join(sub, 'deeper', '..')]) assert.deepEqual(projectRoot(form), { root, noSettings: false }, form);
  for (const [tool, input] of STEPS(root)) assert.equal(pre(sub, tool, input).decision, 'deny', JSON.stringify(input));
  // Settings there that cannot be read, or that are a folder, change nothing.
  fs.writeFileSync(path.join(sub, '.devpilot', 'config.json'), 'not json'); assert.deepEqual(projectRoot(sub), { root, noSettings: false });
  fs.rmSync(path.join(sub, '.devpilot', 'config.json')); fs.mkdirSync(path.join(sub, '.devpilot', 'config.json')); assert.deepEqual(projectRoot(sub), { root, noSettings: false });
  for (const [tool, input] of STEPS(root)) assert.equal(pre(sub, tool, input).decision, 'deny', JSON.stringify(input));
  // Without the project's own settings it is found and stopped, not replaced by the folder below.
  const own = path.join(root, '.devpilot', 'config.json'); fs.rmSync(own); settingsIn(path.join(root, 'sub2'), settings);
  assert.deepEqual(projectRoot(path.join(root, 'sub2')), { root, noSettings: true });
  assert.match(pre(path.join(root, 'sub2'), 'Bash', { command: 'git push origin main' }).reason, /cannot use its saved state.*settings file \.devpilot\/config\.json is missing/);
  fs.writeFileSync(own, settings);
  // A linked worktree of the project, and a task worktree, with committed settings belong to it.
  for (const wt of [path.join(root, 'wt'), path.join(root, '.devpilot', 'worktrees', 'T1')]) {
    gitIn(root, 'worktree', 'add', '-q', '--detach', wt); settingsIn(wt, settings);
    assert.deepEqual(projectRoot(path.join(wt, 'src')), { root, noSettings: false }, wt);
    for (const [tool, input] of STEPS(root)) assert.equal(pre(wt, tool, input).decision, 'deny', `${wt}: ${JSON.stringify(input)}`);
  }
});

test('SS-11: a separate repository with settings but no saved state keeps the guards of the project around it and records nothing for it', (t) => {
  const { root, approval, journal } = project(t); const settings = fs.readFileSync(path.join(root, '.devpilot', 'config.json'), 'utf8');
  const inner = path.join(root, 'inner'); fs.mkdirSync(inner); gitIn(inner, 'init', '-q', '-b', 'main');
  // Without settings of its own it was part of the project before, and stays so.
  assert.deepEqual(projectRoot(inner), { root, noSettings: false });
  for (const text of [settings, 'not json']) {
    settingsIn(inner, text); assert.deepEqual(projectRoot(inner), { root, noSettings: false, inside: inner });
    for (const [tool, input] of STEPS(root)) { const h = pre(inner, tool, input); assert.equal(h.decision, 'deny', JSON.stringify(input)); assert.match(h.reason, INSIDE); }
    const before = journal(); const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'user-prompt'], { input: JSON.stringify({ cwd: inner, session_id: 'session-1', prompt: `approve ${approval}` }), encoding: 'utf8' });
    assert.equal(JSON.parse(r.stdout).decision, 'block'); assert.match(JSON.parse(r.stdout).reason, /not recorded/); assert.deepEqual(journal(), before);
    assert.equal(pre(inner, 'Bash', { command: 'git status' }).decision, 'allowed');
  }
  // A Git folder that cannot be read counts as a separate repository.
  const odd = path.join(root, 'odd'); fs.mkdirSync(odd); fs.writeFileSync(path.join(odd, '.git'), 'not a git link\n'); settingsIn(odd, settings);
  assert.deepEqual(projectRoot(odd), { root, noSettings: false, inside: odd });
  // Setting the folder up as its own project ends this.
  settingsIn(inner, settings); const r = cli(inner, 'init', '--name', 'Inner'); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(projectRoot(inner), { root: inner, noSettings: false });
});

test('SS-11: a copied project folder keeps its own state only where it is its own; a copied or foreign state inside a project does not hide it', (t) => {
  const { root, journal } = project(t);
  const other = makeProject(t); start(other.ctx, [task('N1')]);
  // With its Git folder it is its own project.
  const withGit = path.join(root, 'with-git'); fs.cpSync(other.root, withGit, { recursive: true });
  assert.deepEqual(projectRoot(path.join(withGit, 'src')), { root: withGit, noSettings: false });
  assert.equal(copyOf(createContext(withGit)), 'own');
  // Without it, or with the copy ID gone (a state that came from elsewhere), the project around it keeps its guards.
  const noGit = path.join(root, 'no-git'); fs.cpSync(other.root, noGit, { recursive: true, filter: (f) => !/[\\/]\.git([\\/]|$)/.test(f) });
  const foreign = path.join(root, 'foreign'); fs.cpSync(other.root, foreign, { recursive: true }); fs.rmSync(path.join(foreign, '.git', 'devpilot-id'));
  assert.equal(copyOf(createContext(foreign)), 'foreign');
  for (const dir of [noGit, foreign]) {
    const before = journal();
    for (const [tool, input] of STEPS(root)) assert.equal(pre(dir, tool, input).decision, 'deny', `${dir}: ${JSON.stringify(input)}`);
    assert.deepEqual(journal(), before);
  }
  assert.match(pre(foreign, 'Bash', { command: 'git push origin main' }).reason, INSIDE);
});

test('SS-12: a copy ID removed in any way stops work in this folder, a state copied elsewhere stays foreign, and an older state learns its folder', (t) => {
  const { root, ctx, approval } = project(t);
  assert.ok(ctx.state.meta.place, 'a new state knows its folder');
  // However the file went (xargs, PowerShell, a renamed Git folder), the state is this folder's, so work stops.
  fs.rmSync(path.join(root, '.git', 'devpilot-id'));
  assert.equal(copyOf(createContext(root)), 'changed');
  assertStopped(root, /does not carry its ID/, approval);
  // The same state in another folder still came from elsewhere.
  const other = path.join(tempDir(t), 'moved'); fs.cpSync(root, other, { recursive: true });
  assert.equal(copyOf(createContext(other)), 'foreign');
  // A state saved before this has no folder; it gets one the next time it is used as this copy's own.
  const old = project(t); editSnapshot(old.ctx, (st) => { delete st.meta.place; });
  assert.equal(createContext(old.root).state.meta.place, undefined);
  const r = cli(old.root, 'status'); assert.equal(r.status, 0, r.stderr);
  assert.ok(createContext(old.root).state.meta.place);
});

test('SS-13: a session does not set up a project of its own inside another project; the user can, and the project itself can be set up again', (t) => {
  const { root } = project(t);
  const inner = path.join(root, 'inner'); fs.mkdirSync(inner); gitIn(inner, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(inner, 'a.txt'), 'a'); gitIn(inner, 'add', '.'); gitIn(inner, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '-m', 'first');
  for (const [dir, c] of [[inner, 'devpilot init'], [inner, 'node bin/devpilot.mjs init --name Inner'], [root, 'devpilot init --root inner'], [root, 'cd inner && devpilot init'], [inner, 'node "C:/plugin/bin/devpilot.mjs" init']]) {
    for (const tool of ['Bash', 'PowerShell']) { const h = pre(dir, tool, { command: c }); assert.equal(h.decision, 'deny', `${tool}: ${c}`); assert.match(h.reason, /the user runs "devpilot init" in their own terminal/); }
  }
  assert.notEqual(pre(root, 'Bash', { command: 'devpilot init' }).reason, pre(inner, 'Bash', { command: 'devpilot init' }).reason, 'the project itself may be set up again');
  // So the guards of the project stay in force there.
  for (const c of ['gh pr create -R o/r --head x --title x --body y', 'git -C .. push origin main', 'claude -p "approve it"']) assert.equal(pre(inner, 'Bash', { command: c }).decision, 'deny', c);
  // The user's own terminal still sets it up, and that ends the association.
  const r = cli(inner, 'init', '--name', 'Inner'); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(projectRoot(inner), { root: inner, noSettings: false });
});

test('SS-14: devpilot init itself refuses a session for a folder inside a project, however it is called; harmless commands that name it are not refused', (t) => {
  const { root } = project(t);
  const inner = path.join(root, 'inner'); fs.mkdirSync(inner); gitIn(inner, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(inner, 'a.txt'), 'a'); gitIn(inner, 'add', '.'); gitIn(inner, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '-m', 'first');
  assert.equal(pre(inner, 'Bash', { command: 'devpilot "init"' }).decision, 'deny');
  const s = inSession(inner, 'init', '--name', 'Inner'); assert.notEqual(s.status, 0); assert.match(s.stderr + s.stdout, /the user runs "devpilot init" in their own terminal/);
  assert.equal(fs.existsSync(path.join(inner, '.devpilot', 'state')), false, 'nothing was set up');
  // The project itself can be set up again from a session.
  const again = inSession(root, 'init', '--name', 'Sample'); assert.equal(again.status, 0, again.stderr);
  for (const c of ['grep -rn "devpilot init" .', 'git commit -m "Explain devpilot init"', 'cd src && grep -rn "devpilot init" .']) assert.doesNotMatch(pre(path.join(root, 'src'), 'Bash', { command: c }).reason, /in their own terminal/, c);
  const u = cli(inner, 'init', '--name', 'Inner'); assert.equal(u.status, 0, u.stderr);
});

test('SS-15: an older state does not make a reading command wait for a held lock to learn its folder', (t) => {
  const { root, ctx } = project(t); editSnapshot(ctx, (st) => { delete st.meta.place; });
  const started = Date.now(); let r;
  withLock(ctx.store.lockFile, () => { r = cli(root, 'status'); }, { timeoutMs: 5_000 });
  assert.equal(r.status, 0, r.stderr); assert.ok(Date.now() - started < 12_000, `status took ${Date.now() - started} ms`);
  assert.equal(createContext(root).state.meta.place, undefined, 'not saved while the lock was held');
  assert.equal(cli(root, 'status').status, 0); assert.ok(createContext(root).state.meta.place, 'saved by the next use');
});
