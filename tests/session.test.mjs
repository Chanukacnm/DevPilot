import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { approveAll, defaults, drive, finish, launch, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { advance, run, runnerNeeded, setRun, wakeConditions } from '../src/lib/engine.mjs';
import { START_CACHE_MS, claimCoordinator, createContext, hostId, processStart, releaseCoordinator, sameStart } from '../src/lib/context.mjs';
import { capacity, touchWorker } from '../src/lib/workers.mjs';
import { replan } from '../src/lib/bootstrap.mjs';
import { nowIso } from '../src/lib/util.mjs';
import { briefing, stopDecision, waitingFor } from '../src/lib/continuation.mjs';
import { runnerAlive, statusText } from '../src/lib/report.mjs';
import { commitTask } from '../src/lib/commit.mjs';
import { activate } from '../src/lib/activation.mjs';
import { requestIsolation } from '../src/lib/branch-policy.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';

/** Separate working copies, as the user approves them in a typed answer (BR-1). These tests are about agents in their own copies. */
function withCopies(t) {
  const p = makeProject(t, { settings: { workspace: { strategy: 'worktree' }, branch: { allowWorktrees: true } } });
  p.ctx.store.transact((d, emit) => { const a = requestIsolation(p.ctx, d, emit); resolveApproval(p.ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }); });
  return p;
}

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
  const r = await advance(ctx); for (const w of r.started) launch(ctx, w); assert.equal(r.runner, true);
  // The runner just asked for counts as starting: no second request, from the stop hook or from "devpilot next" (DP-005).
  assert.match(stopDecision(ctx).reason, /do not start another/, 'one reminder'); assert.equal(stopDecision(ctx).block, false, 'the runner was just asked for'); assert.equal((await advance(ctx)).runner, false); assert.match(waitingFor(ctx), /just started/);
  ctx.store.transact((d) => { d.meta.runnerAsked = { at: new Date(Date.now() - 3 * 60_000).toISOString() }; });
  let s = stopDecision(ctx); assert.match(s.reason, /background process/, 'without a record after two minutes, it is asked for again'); for (let i = 0; i < 3 && s.block; i++) s = stopDecision(ctx); assert.equal(s.block, false, 'no endless loop'); const m = ctx.state.meta.metrics; assert.ok(m.continuations >= 2);
  finish(ctx, r.started[0], Object.values(ctx.state.workers)[0].agentId, defaults.builder({ dir: path.join(ctx.root, ctx.state.items.T1.workspace), item: ctx.state.items.T1 })); assert.equal(stopDecision(ctx).block, true, 'progress resets the count: tests are waiting');
});
test('the turn may end while only the user is needed, after a pause and after everything is done', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false }); await advance(ctx); assert.match(stopDecision(ctx).why, /your answer to A-1/); approveAll(ctx); assert.equal(stopDecision(ctx).block, true); setRun(ctx, 'paused'); assert.equal(stopDecision(ctx).block, false); assert.equal((await advance(ctx)).started.length, 0); setRun(ctx, 'running'); await drive(ctx); assert.match(stopDecision(ctx).why, /all approved work is finished/);
});

test('what the work waits for is kept as records that end when the wait ends and that a restart reads back', async (t) => {
  let time = Date.parse('2026-01-05T10:00:00Z'); const { root, ctx } = makeProject(t, { now: () => time, branch: 'feature' }); start(ctx, [task('T1')], { approve: false }); await advance(ctx); stopDecision(ctx); // off main: one approval to wait for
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
  const { root, ctx } = withCopies(t); start(ctx, [task('T1'), task('T2')]); const r = await advance(ctx); const [a, b] = r.started; const base = { cwd: root, session_id: 'session-1' }; const go = (w, type = w.agent, extra = {}) => hook('pre-tool', { ...base, tool_name: 'Agent', tool_use_id: `u-${w.id}`, tool_input: { prompt: w.prompt, subagent_type: `devpilot:${type}` }, ...extra });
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

// A process that stays alive until the test ends, standing in for a Claude Code session or a background process.
const living = (t) => { const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); t.after(() => c.kill()); return c; };
const keepEnv = (t, name) => { const old = process.env[name]; t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; }); };
// Runs the background process until it ends by itself, or stops it and says so. It looks again only when the journal
// grows, so the journal is made to grow while it runs.
const ends = (ctx, ms = 30_000) => {
  const stop = new AbortController(); const r = run(ctx, { sleep: () => new Promise((ok) => setTimeout(ok, 20)), signal: stop.signal });
  const poke = setInterval(() => ctx.store.transact((d) => { d.meta.poke = (d.meta.poke ?? 0) + 1; }), 300); let timer;
  return Promise.race([r, new Promise((ok) => { timer = setTimeout(() => { stop.abort(); ok('still running'); }, ms); })]).finally(() => { clearTimeout(timer); clearInterval(poke); });
};

test('a session whose agents work or whose process runs keeps the project, however long it is quiet', async (t) => {
  let time = Date.now(); const { root, ctx } = makeProject(t, { now: () => time }); keepEnv(t, 'CLAUDE_PID'); start(ctx, [task('T1')]); const [w] = (await advance(ctx)).started; const agent = launch(ctx, w);
  const second = createContext(root, { session: 'session-2', now: () => time });
  // Without a process number: the agent's steps renew the lease.
  for (let m = 0; m < 25; m++) { time += 60_000; touchWorker(ctx, agent); }
  await assert.rejects(advance(second), /Another Claude Code session/); assert.equal(ctx.state.workers[w.id].status, 'running');
  // With one: the lease holds while the process runs, with no activity at all.
  process.env.CLAUDE_PID = String(living(t).pid); claimCoordinator(ctx); time += 120 * 60_000; process.env.CLAUDE_PID = String(process.pid);
  await assert.rejects(advance(second), /Another Claude Code session/); assert.equal(ctx.state.workers[w.id].status, 'running', 'its agent is not interrupted');
  assert.equal(claimCoordinator(second, { takeover: true }).session, 'session-2', 'only the user takes over');
});

test('a project that was only set up does not push the session on, and its first "devpilot next" starts it', async (t) => {
  const { ctx } = makeProject(t); activate(ctx, { env: { CLAUDE_CONFIG_DIR: path.join(ctx.root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(ctx.root, '.no-managed') } }); claimCoordinator(ctx);
  assert.equal(ctx.state.meta.run.state, 'ready');
  for (let i = 0; i < 3; i++) assert.equal(stopDecision(ctx).block, false, 'no automatic continuation after /devpilot:init');
  assert.match(wakeConditions(ctx, ctx.state).map((c) => c.endsWhen).join(' '), /\/devpilot:start or \/devpilot:execute/);
  await advance(ctx); assert.equal(ctx.state.meta.run.state, 'running');
});

test('a process number that another program got after a crash does not keep the project', async (t) => {
  const { root, ctx } = makeProject(t); keepEnv(t, 'CLAUDE_PID'); start(ctx, [task('T1')]); const other = living(t);
  process.env.CLAUDE_PID = String(other.pid); const mine = createContext(root, { session: 'session-9' }); claimCoordinator(mine, { takeover: true });
  const c = mine.state.meta.coordinator; assert.equal(c.pid, other.pid); assert.ok(c.start, 'the start time of the process is kept');
  delete process.env.CLAUDE_PID; const second = createContext(root, { session: 'session-2' });
  assert.throws(() => claimCoordinator(second), /Another Claude Code session/, 'its process still runs');
  // The same session goes on in a new process: the lease follows it, with the new start time (independent review R6-1).
  // The kept start time is first set to one that no running process has. Two processes started in the same second can
  // have the same start time (macOS counts whole seconds), so comparing the two processes would not show that it was read again.
  const next = living(t); mine.store.transact((d) => { d.meta.coordinator.start = processStart(other.pid) - 60_000; });
  process.env.CLAUDE_PID = String(next.pid); claimCoordinator(mine); delete process.env.CLAUDE_PID;
  assert.equal(mine.state.meta.coordinator.pid, next.pid); assert.equal(mine.state.meta.coordinator.start, processStart(next.pid), 'the start time of the new process, read again');
  assert.throws(() => claimCoordinator(createContext(root, { session: 'session-2' })), /Another Claude Code session/, 'the resumed session keeps the project');
  mine.store.transact((d) => { d.meta.coordinator.start -= 60_000; });
  assert.equal(claimCoordinator(createContext(root, { session: 'session-2' })).session, 'session-2', 'a crashed session loses the project at once');
});

test('a session that goes on in a new process with the number of its crashed one keeps the project, with the new start time', (t) => {
  const { root, ctx } = makeProject(t); keepEnv(t, 'CLAUDE_PID'); start(ctx, [task('T1')]); const proc = living(t);
  process.env.CLAUDE_PID = String(proc.pid); const mine = createContext(root, { session: 'session-9' }); claimCoordinator(mine, { takeover: true });
  // Its crashed process had the same number and started a minute earlier: the number was given out again.
  mine.store.transact((d) => { d.meta.coordinator.start = processStart(proc.pid) - 60_000; });
  claimCoordinator(mine); delete process.env.CLAUDE_PID;
  assert.equal(mine.state.meta.coordinator.start, processStart(proc.pid), 'the start time of the process that runs now');
  assert.throws(() => claimCoordinator(createContext(root, { session: 'session-2' })), /Another Claude Code session/, 'a coordinator whose process runs keeps the project');
  mine.store.transact((d) => { delete d.meta.coordinator.start; }); process.env.CLAUDE_PID = String(proc.pid); claimCoordinator(mine); delete process.env.CLAUDE_PID;
  assert.equal(mine.state.meta.coordinator.start, processStart(proc.pid), 'a lease saved before start times were kept gets one');
});

test('other processes of the session renew the lease without writing back the process they were started from', async (t) => {
  const { root, ctx } = makeProject(t); keepEnv(t, 'CLAUDE_PID'); start(ctx, [task('T1')]); const crashed = living(t); const now = living(t);
  process.env.CLAUDE_PID = String(now.pid); const mine = createContext(root, { session: 'session-9' }); claimCoordinator(mine, { takeover: true });
  mine.store.transact((d) => { d.meta.coordinator.expires = nowIso(Date.now() + 1000); }); const before = { ...mine.state.meta.coordinator }; assert.ok(before.start, 'the start time of the process was read');
  // The background process was started from the Claude Code process that crashed, so it still carries that number.
  process.env.CLAUDE_PID = String(crashed.pid); const runner = createContext(root, { session: 'session-9' });
  // Its heartbeat, commits, test results and deliveries all check the lease in the same way.
  runner.store.transact((d) => runner.assertCoordinator(d)); delete process.env.CLAUDE_PID;
  const c = mine.state.meta.coordinator; assert.equal(c.pid, before.pid); assert.equal(c.start, before.start, 'the process of the session that runs now stays');
  assert.ok(Date.parse(c.expires) > Date.parse(before.expires), 'the lease is renewed');
  assert.throws(() => claimCoordinator(createContext(root, { session: 'session-2' })), /Another Claude Code session/, 'the living coordinator keeps the project');
  // The background process itself, started from the crashed process: one pass checks the lease at its start and with its steps.
  process.env.CLAUDE_PID = String(crashed.pid); await run(createContext(root, { session: 'session-9' }), { watch: false, sleep: async () => {} }); delete process.env.CLAUDE_PID;
  assert.equal(mine.state.meta.coordinator.pid, before.pid, 'a pass of the background process'); assert.equal(mine.state.meta.coordinator.start, before.start);
  assert.throws(() => claimCoordinator(createContext(root, { session: 'session-2' })), /Another Claude Code session/, 'the living coordinator still keeps the project');
});

test('a new session whose process got the number of a crashed coordinator does not inherit its session', (t) => {
  const { root, ctx } = makeProject(t); keepEnv(t, 'CLAUDE_PID'); start(ctx, [task('T1')]); const proc = living(t);
  process.env.CLAUDE_PID = String(proc.pid); const old = createContext(root, { session: 'session-9' }); claimCoordinator(old, { takeover: true });
  const fence = old.state.meta.coordinator.fence;
  old.store.transact((d) => { d.meta.coordinator.start = processStart(proc.pid) - 60_000; }); // it crashed, and its number went to a new program
  const c = claimCoordinator(createContext(root, { session: 'session-3' })); delete process.env.CLAUDE_PID;
  assert.equal(c.session, 'session-3'); assert.equal(c.fence, fence + 1, 'a new coordinator number, so work of the crashed session is refused');
  assert.ok(!(c.earlier ?? []).includes('session-9'), 'the crashed session is not continued as its own'); assert.equal(c.previous, 'session-9');
  assert.equal(c.start, processStart(proc.pid));
});

test('start times of one process read in different ways count as the same, and unknown ones do not end a lease', () => {
  assert.equal(sameStart(1_797_677_652_000, 1_797_677_652_000), true, 'equal start times, also two processes started in the same second on macOS');
  assert.equal(sameStart(1_797_677_652_000, 1_797_677_653_990), true, 'whole seconds against milliseconds');
  assert.equal(sameStart(1_797_677_652_000, 1_797_677_712_000), false, 'a process started a minute later is another one');
  assert.equal(sameStart(null, 1_797_677_652_000), true, 'a start time that cannot be read does not end a lease');
  assert.equal(sameStart(1_797_677_652_000, undefined), true, 'a lease saved before start times were kept');
});

test('a background process whose process lives is not replaced, also when its heartbeat is late, and one that was replaced ends', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); launch(ctx, (await advance(ctx)).started[0]); const other = living(t);
  const record = (age) => ctx.store.transact((d) => { d.meta.runner = { pid: other.pid, host: hostId(), id: 'other', fence: d.meta.coordinator.fence, at: nowIso(Date.now() - age), since: nowIso(Date.now() - age) }; });
  record(0); await assert.rejects(run(ctx, { watch: false }), /already running/);
  record(4 * 60_000); await assert.rejects(run(ctx, { watch: false }), /already running/, 'a long Git call holds up the heartbeat, not the process'); assert.equal(runnerNeeded(ctx), false);
  // Its number runs, but a program that started at another time has it: the runner crashed (independent review R6-4).
  record(0); ctx.store.transact((d) => { d.meta.runner.start = processStart(other.pid) - 60_000; }); assert.equal(runnerAlive(ctx, ctx.state), true, 'a recent heartbeat is enough');
  record(4 * 60_000); ctx.store.transact((d) => { d.meta.runner.start = processStart(other.pid) - 60_000; }); assert.equal(runnerAlive(ctx, ctx.state), false);
  ctx.store.transact((d) => { d.meta.runner.start = processStart(other.pid); }); assert.equal(runnerAlive(ctx, ctx.state), true);
  ctx.store.transact((d) => { d.meta.runner = null; }); const mine = ends(ctx); record(0);
  assert.equal(await mine, 'another background process took over'); assert.equal(ctx.state.meta.runner.id, 'other', 'the record of the new one is kept');
});

test('fencing: work under an earlier coordinator number is refused, also when the same session claims again', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1'), task('T2')]); const [w1, w2] = (await advance(ctx)).started; assert.ok(w2); launch(ctx, w1);
  // A ticket issued under another number than the coordinator's own is not started.
  ctx.store.transact((d) => { d.workers[w2.id].fence = 0; }); assert.throws(() => launch(ctx, w2), /earlier coordinator/); ctx.store.transact((d) => { d.workers[w2.id].fence = d.meta.coordinator.fence; }); launch(ctx, w2);
  const old = createContext(root, { session: 'session-1' }); const runner = ends(old);
  // The session stops and claims again: a new number, while the process of the old one still runs.
  const again = createContext(root, { session: 'session-1' }); releaseCoordinator(again); assert.equal(claimCoordinator(again).fence, 2);
  await assert.rejects(advance(old), /earlier coordinator/, 'changes of the old process are refused');
  assert.equal(await runner, 'another session took over, or this one has ended');
});

test('a planning stage waits for a free worker like every other agent', async (t) => {
  const { ctx } = makeProject(t, { settings: { concurrency: { maxWorkers: 4, reviewers: 1, testRunners: 1, externalWorkers: 3 } } }); start(ctx, [task('T1')]);
  for (const w of (await advance(ctx)).started) launch(ctx, w); assert.equal(capacity(ctx, ctx.state).free, 0);
  ctx.store.transact((d, emit) => replan(d, emit, ctx.config, { idea: 'Also add a settings page', from: 'requirements' }));
  assert.deepEqual((await advance(ctx)).started, [], 'the one worker this project may use is busy');
});

// Regression: a start time once read was used for as long as the process lived. A long-running process, such as the
// dashboard, kept the start time of a program that had ended, and could take a new program with its number for it.
test('the start time of another process is read again after a few seconds; this process keeps its own', async (t) => {
  // Each call is given the times its clock shows: when the cache is looked at (only if it holds the number), then when a
  // read has finished. Reads here take seconds, as a slow read on Windows can; an entry counts from the end of its read.
  const T = Date.now(); let calls = 0; const times = (...v) => { calls = 0; return { clock: () => v[Math.min(calls++, v.length - 1)] }; };
  const c = living(t); const first = processStart(c.pid, times(T + 6_000)); assert.ok(Number.isFinite(first), 'the start time of a running process can be read');
  const gone = new Promise((resolve) => c.once('exit', resolve)); c.kill(); await gone;
  assert.equal(processStart(c.pid, times(T + 6_000 + START_CACHE_MS - 1)), first, 'used again within the window after a slow read');
  assert.equal(calls, 1, 'and not read again');
  assert.equal(processStart(c.pid, times(T + 6_000 + START_CACHE_MS, T + 20_000)), null, 'read again after the window: the process has ended');
  assert.equal(calls, 2);
  assert.equal(processStart(c.pid, times(T + 20_000 + START_CACHE_MS - 1)), null); assert.equal(calls, 1, 'a start time that cannot be read is also kept for the window');
  const own = processStart(process.pid); assert.ok(Number.isFinite(own));
  assert.equal(processStart(process.pid, { clock: () => Date.now() + 365 * 86_400_000 }), own, 'the own start time is kept');
});
