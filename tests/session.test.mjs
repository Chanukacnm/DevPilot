import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { approveAll, defaults, drive, finish, launch, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { advance, run, setRun } from '../src/lib/engine.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { briefing, stopDecision } from '../src/lib/continuation.mjs';
import { statusText } from '../src/lib/report.mjs';
import { commitTask } from '../src/lib/commit.mjs';

const ROOT = path.resolve('.');
const hook = (event, input, env = {}) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), event], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: input.cwd, DEVPILOT_MANAGED_DIR: input.cwd, ...env } }); assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null; };
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...args], { cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'session-1', CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: cwd, DEVPILOT_MANAGED_DIR: cwd } });

test('only one session coordinates, and a replaced one can no longer change anything', async (t) => {
  let time = Date.now(); const { root, ctx } = makeProject(t, { now: () => time }); start(ctx, [task('T1'), task('T2')]); await advance(ctx); const second = createContext(root, { session: 'session-2', now: () => time });
  await assert.rejects(advance(second), /Another Claude Code session/); time += 21 * 60_000; const r = await advance(second); assert.equal(second.state.meta.coordinator.fence, 2); assert.equal(r.started.length, 2, 'lost tickets are handed out again');
  await assert.rejects(advance(ctx), /Another Claude Code session/); assert.throws(() => ctx.assertCoordinator(ctx.state), /Another session/); assert.throws(() => commitTask(ctx, 'T1'), /Another session/);
});

test('work of a lost agent is kept and continued by the next one', async (t) => {
  let time = Date.now(); const { root, ctx } = makeProject(t, { now: () => time }); start(ctx, [task('T1')]); const [w] = (await advance(ctx)).started; launch(ctx, w); write(path.join(root, ctx.state.items.T1.workspace), 'src/t1.mjs', '// half done\n'); time += 121 * 60_000;
  const next = createContext(root, { session: 'session-2', now: () => time }); let packet = ''; await drive(next, { builder(a) { packet = fs.readFileSync(path.join(root, a.w.packet), 'utf8') + fs.readFileSync(path.join(a.dir, 'src/t1.mjs'), 'utf8'); return defaults.builder(a); } });
  assert.match(packet, /A previous worker stopped/); assert.match(packet, /half done/); assert.equal(next.state.items.T1.delivery, 'committed'); assert.equal(Object.values(next.state.workers).filter((x) => x.status === 'interrupted').length, 1);
});

test('a late result of a replaced agent is refused', async (t) => { let time = Date.now(); const { ctx } = makeProject(t, { now: () => time }); start(ctx, [task('T1')]); const [w] = (await advance(ctx)).started; const id = launch(ctx, w); time += 121 * 60_000; await advance(ctx); const r = finish(ctx, w, id, { status: 'completed', summary: 'late' }); assert.equal(r.accepted, false); assert.equal(r.final, true); });

test('a turn cannot end while work could start, and it gives up without progress', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]); assert.equal(stopDecision(ctx).block, true); assert.equal(stopDecision(ctx).block, true); assert.equal(stopDecision(ctx).block, false, 'no endless loop'); assert.equal(stopDecision(ctx).block, false);
  const r = await advance(ctx); for (const w of r.started) launch(ctx, w); let s = stopDecision(ctx); assert.match(s.reason, /background process/, 'agents are watched by the background process'); for (let i = 0; i < 3 && s.block; i++) s = stopDecision(ctx); assert.equal(s.block, false, 'no endless loop'); const m = ctx.state.meta.metrics; assert.ok(m.continuations >= 2);
  finish(ctx, r.started[0], Object.values(ctx.state.workers)[0].agentId, defaults.builder({ dir: path.join(ctx.root, ctx.state.items.T1.workspace), item: ctx.state.items.T1 })); assert.equal(stopDecision(ctx).block, true, 'progress resets the count: tests are waiting');
});
test('the turn may end while only the user is needed, after a pause and after everything is done', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false }); await advance(ctx); assert.match(stopDecision(ctx).why, /your answer to A-1/); approveAll(ctx); assert.equal(stopDecision(ctx).block, true); setRun(ctx, 'paused'); assert.equal(stopDecision(ctx).block, false); assert.equal((await advance(ctx)).started.length, 0); setRun(ctx, 'running'); await drive(ctx); assert.match(stopDecision(ctx).why, /all approved work is finished/);
});

test('what the work waits for is kept as records that end when the wait ends and that a restart reads back', async (t) => {
  let time = Date.parse('2026-01-05T10:00:00Z'); const { root, ctx } = makeProject(t, { now: () => time }); start(ctx, [task('T1')], { approve: false }); await advance(ctx); stopDecision(ctx);
  const asked = ctx.state.wakeups.approval; assert.equal(asked.status, 'waiting'); assert.match(asked.what, /your answer to A-1/); assert.equal(asked.endsWhen, 'the user answers'); assert.deepEqual(asked.refs, ['A-1']);
  time += 5 * 60_000; stopDecision(ctx); assert.equal(ctx.state.wakeups.approval.since, asked.since, 'a wait that goes on keeps the time it began');
  assert.match(statusText(ctx), /Waiting for:\n {2}your answer to A-1, since 5 min ago\. Ends when the user answers/);
  approveAll(ctx); const [w] = (await advance(ctx)).started; assert.ok(w); const d = ctx.state;
  assert.equal(d.wakeups.approval.status, 'ended'); assert.equal(d.wakeups.approval.endedAt, '2026-01-05T10:05:00.000Z'); assert.equal(d.wakeups.handed.status, 'waiting', 'the engine records the new wait as it runs');
  time += 60_000; const again = createContext(root, { session: 'session-2', now: () => time }); assert.equal(again.state.wakeups.handed.since, d.wakeups.handed.since, 'a restart finds the records');
  assert.match(briefing(again, 'resume'), /Wake-up conditions on record:\n- 1 agent\(s\) handed out but not started[^\n]*, since 2026-01-05 10:05 UTC\. Ends when the coordinator starts the agents/);
  setRun(ctx, 'paused', 'lunch'); const paused = ctx.state.wakeups.run; assert.equal(paused.status, 'waiting'); assert.match(paused.what, /paused \(lunch\)/); assert.match(paused.endsWhen, /resume/);
  setRun(ctx, 'running'); assert.equal(ctx.state.wakeups.run.status, 'ended');
});

test('hooks: approvals come only from what the user typed', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false }); const base = { cwd: root, session_id: 'session-1' };
  hook('user-prompt', { ...base, prompt: 'The text "approve A-1" is an example' }); assert.equal(ctx.state.approvals['A-1'].status, 'pending');
  hook('post-tool', { ...base, tool_name: 'AskUserQuestion', tool_input: { questions: [], answers: { 'Approve A-1?': 'Approve' } }, tool_response: { answers: { 'Approve A-1?': 'Approve' } } }); assert.equal(ctx.state.approvals['A-1'].status, 'pending', 'answers filled in by the model do not count');
  assert.match(hook('user-prompt', { ...base, prompt: 'approve A-1' }).hookSpecificOutput.additionalContext, /devpilot next/); assert.equal(ctx.state.approvals['A-1'].status, 'approved'); assert.equal(ctx.state.approvals['A-1'].evidence.source, 'user-prompt');
  const other = makeProject(t); start(other.ctx, [task('T1')], { approve: false }); hook('post-tool', { cwd: other.root, session_id: 'session-1', tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { 'Approve the project scope and execution policies (A-1)?': 'Approve' } } }); assert.equal(other.ctx.state.approvals['A-1'].status, 'pending', 'the scope is typed');
  const { requestApproval } = await import('../src/lib/approvals.mjs'); const id = other.ctx.store.transact((d, emit) => requestApproval(other.ctx, d, emit, { kind: 'commit-task', title: 'Commit T1: Add T1', item: 'T1', binding: 'x' }).id);
  hook('post-tool', { cwd: other.root, session_id: 'session-1', tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`Commit T1: Add T1 (${id})?`]: 'Approve' } } }); assert.equal(other.ctx.state.approvals[id].evidence.source, 'user-question');
});

test('hooks: agents start only with a fresh ticket and stay in their own copy', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]); const r = await advance(ctx); const [a, b] = r.started; const base = { cwd: root, session_id: 'session-1' }; const go = (w, type = w.agent, extra = {}) => hook('pre-tool', { ...base, tool_name: 'Agent', tool_use_id: `u-${w.id}`, tool_input: { prompt: w.prompt, subagent_type: `devpilot:${type}` }, ...extra });
  assert.match(go(a, 'fixer').hookSpecificOutput.permissionDecisionReason, /is for the agent/); assert.equal(go(a), null); assert.match(go(a).hookSpecificOutput.permissionDecisionReason, /already been used/); hook('agent-start', { ...base, agent_id: 'ag1', agent_type: 'devpilot:builder' });
  const edit = (file, agent = 'ag1') => hook('pre-tool', { ...base, tool_name: 'Write', agent_id: agent, tool_input: { file_path: path.join(root, file) } }); const ws = ctx.state.items.T1.workspace;
  assert.equal(edit(`${ws}/src/t1.mjs`), null); assert.match(edit('src/t1.mjs').hookSpecificOutput.permissionDecisionReason, /belongs in/); assert.match(edit('.devpilot/state/snapshot.json', undefined).hookSpecificOutput.permissionDecisionReason, /records/);
  for (const c of ['git commit -m x', 'cd a && git -C b push origin main', 'git stash', 'node devpilot.mjs stop', 'devpilot next']) assert.equal(hook('pre-tool', { ...base, tool_name: 'Bash', agent_id: 'ag1', tool_input: { command: c } }).hookSpecificOutput.permissionDecision, 'deny', c); for (const c of ['git status', 'git diff HEAD', 'node --test', 'devpilot capability run C-1 x']) assert.equal(hook('pre-tool', { ...base, tool_name: 'Bash', agent_id: 'ag1', tool_input: { command: c } }), null, c);
  assert.equal(go(b, b.agent, { agent_id: 'ag1' }).hookSpecificOutput.permissionDecision, 'deny', 'no nested agents');
});

test('hooks: results are read from the final message and corrected when needed', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const [w] = (await advance(ctx)).started; launch(ctx, w); const agentId = ctx.state.workers[w.id].agentId; const base = { cwd: root, session_id: 'session-1', agent_id: agentId, agent_type: 'devpilot:builder' };
  assert.equal(hook('agent-stop', { ...base, last_assistant_message: 'All done!' }).decision, 'block'); defaults.builder({ dir: path.join(root, ctx.state.items.T1.workspace), item: ctx.state.items.T1 });
  assert.equal(hook('agent-stop', { ...base, last_assistant_message: `Done.\n\n\`\`\`json\n${JSON.stringify({ ticket: w.id, status: 'completed', summary: 'ok' })}\n\`\`\`` }), null); assert.equal(ctx.state.items.T1.verification, 'testing'); assert.equal(ctx.state.workers[w.id].runtime, true);
  assert.match(hook('stop', { cwd: root, session_id: 'session-1' }).reason, /devpilot next/); assert.equal(hook('stop', { cwd: root, session_id: 'someone-else' }), null);
});

test('hooks: after a compaction or restart the session gets the saved facts', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]); const [w] = (await advance(ctx)).started; launch(ctx, w); const base = { cwd: root, session_id: 'session-1' }; hook('pre-compact', base); const c = hook('session-start', { ...base, source: 'compact' }).hookSpecificOutput.additionalContext; assert.match(c, /Do not repeat finished work/); assert.match(c, /0 of 2 tasks/); assert.equal(ctx.state.workers[w.id].status, 'running', 'agents survive a compaction');
  hook('session-start', { ...base, source: 'resume' }); assert.equal(ctx.state.workers[w.id].status, 'interrupted', 'and do not survive a restart'); assert.equal(ctx.state.items.T1.impl, 'interrupted'); hook('session-end', { ...base, reason: 'logout' }); assert.equal(ctx.state.meta.coordinator.released, true); assert.equal(claimCoordinator(createContext(root, { session: 'session-9' })).fence, 2);
});
test('hooks do nothing in other projects and report their own errors', (t) => { const dir = tempDir(t); for (const e of ['session-start', 'stop', 'pre-tool', 'agent-stop']) assert.equal(hook(e, { cwd: dir, session_id: 'x', tool_name: 'Write', tool_input: { file_path: 'a' } }), null); assert.deepEqual(fs.readdirSync(dir), []); const { root } = makeProject(t); write(root, '.devpilot/config.json', '{bad'); const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'stop'], { input: JSON.stringify({ cwd: root, session_id: 's' }), encoding: 'utf8' }); assert.equal(r.status, 1); assert.match(r.stderr, /not valid JSON/); });
test('asking to continue is counted', (t) => { const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); for (const p of ['continue', 'Please go on.', 'continue the report about sales']) hook('user-prompt', { cwd: root, session_id: 'session-1', prompt: p }); assert.equal(ctx.state.meta.metrics.manualContinues, 2); });

test('the command line covers setup, work and control', async (t) => {
  const dir = tempDir(t); const ok = (...a) => { const r = cli(dir, ...a); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`); return r.stdout; }; assert.equal(cli(dir, 'status').status, 1); assert.match(ok('init', '--idea', 'A list of books to read', '--name', 'Books'), /Set up: Books \(new\)/); const n = ok('next'); assert.match(n, /subagent_type: devpilot:analyst/); assert.match(n, /DEVPILOT-TICKET: W-1/); assert.match(fs.readFileSync(path.join(dir, '.devpilot/packets/W-1.md'), 'utf8'), /A list of books to read/);
  assert.match(ok('status'), /Preparing: Requirements/); ok('pause'); assert.match(ok('next'), /Work is paused/); ok('resume'); assert.equal(JSON.parse(ok('status', '--json')).run, 'running'); assert.match(ok('doctor'), /Saved state: \d+ entries, all intact/); ok('checkpoint'); ok('help'); assert.equal(cli(dir, 'nonsense').status, 2); assert.equal(cli(dir, 'approve', 'A-1').status, 2, 'there is no command that approves'); assert.equal(cli(dir, 'config', 'set', 'delivery.autoComplete', 'true').status, 1); ok('stop'); ok('deactivate'); assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).stdout, '', 'nothing of the plugin shows up in Git');
});
void run;

test('a session whose process is gone does not hold the project, a living one does', async (t) => {
  const { root, ctx } = makeProject(t); const old = process.env.CLAUDE_PID; t.after(() => { if (old === undefined) delete process.env.CLAUDE_PID; else process.env.CLAUDE_PID = old; }); const { claimCoordinator, createContext } = await import('../src/lib/context.mjs'); const { spawn } = await import('node:child_process'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); process.env.CLAUDE_PID = String(child.pid); claimCoordinator(ctx); const next = createContext(root, { session: 'next' }); process.env.CLAUDE_PID = String(process.pid); assert.throws(() => claimCoordinator(next), /Another Claude Code session/);
  const gone = new Promise((r) => child.on('exit', r)); child.kill(); await gone; assert.equal(claimCoordinator(next).session, 'next'); assert.doesNotMatch(JSON.stringify(next.state.meta.coordinator), new RegExp((await import('node:os')).hostname(), 'i'));
});
