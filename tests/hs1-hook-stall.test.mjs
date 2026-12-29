// HS-1: once, in CI on macOS with Node.js 24, a hook run for a long command gave no answer for 20 seconds. Claude Code waits
// 15 seconds for a PreToolUse hook and then lets the step go ahead unchecked. The hook now answers by itself while it waits
// for its input or for the watchdog's child, and can write time marks that show where a run waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { makeProject, start, task } from './helpers.mjs';

const ROOT = path.resolve('.');
const HOOK = path.join(ROOT, 'hooks/hook.mjs');
const decision = (out) => out?.hookSpecificOutput?.permissionDecision ?? 'allowed';
const baseEnv = (root) => ({ ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root, DEVPILOT_HOOK_CHILD: '', DEVPILOT_HOOK_TEST_DELAY_MS: '', DEVPILOT_HOOK_TEST_HOLD_MS: '', DEVPILOT_HOOK_TEST_STALL_MS: '', DEVPILOT_HOOK_TRACE: '' });

/** Starts the hook and writes only the start of its input, which then never ends, as a stalled pipe would look. Bounded by guardMs. */
function stalledInput(cwd, env, guardMs) {
  return new Promise((resolve) => {
    const t0 = Date.now(); const child = spawn(process.execPath, [HOOK, 'pre-tool'], { cwd, env, windowsHide: true });
    let stdout = ''; let stderr = ''; child.stdout.on('data', (b) => { stdout += b; }); child.stderr.on('data', (b) => { stderr += b; });
    const guard = setTimeout(() => { child.kill('SIGKILL'); }, guardMs);
    child.on('exit', (code, signal) => { clearTimeout(guard); child.stdin.destroy(); resolve({ ms: Date.now() - t0, code, signal, stdout, stderr }); });
    child.stdin.on('error', () => {}); child.stdin.write('{"cwd":');
  });
}

test('HS-1: a hook whose input never ends refuses the step by itself in a DevPilot project, before Claude Code\'s 15 seconds', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  // The limit for tests can only be made shorter: asked for 60 seconds, the hook still answers at its own 12 seconds.
  const real = await stalledInput(root, { ...baseEnv(root), DEVPILOT_HOOK_TEST_STALL_MS: '60000' }, 20_000);
  assert.equal(real.signal, null, `the hook ended by itself (took ${real.ms} ms)`);
  assert.equal(decision(real.stdout ? JSON.parse(real.stdout) : null), 'deny', `refused (took ${real.ms} ms, output ${JSON.stringify(real.stdout)})`);
  assert.match(JSON.parse(real.stdout).hookSpecificOutput.permissionDecisionReason, /could not be checked in time/);
  assert.ok(real.ms >= 11_000 && real.ms < 14_000, `answered at about 12 seconds (took ${real.ms} ms)`);
  const short = await stalledInput(root, { ...baseEnv(root), DEVPILOT_HOOK_TEST_STALL_MS: '1500' }, 10_000);
  assert.equal(short.signal, null, `the hook ended by itself (took ${short.ms} ms)`);
  assert.equal(decision(short.stdout ? JSON.parse(short.stdout) : null), 'deny'); assert.ok(short.ms < 6_000, `${short.ms} ms`);
});

test('HS-1: in a folder that does not use DevPilot, a hook whose input never ends stops without a word', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-none-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = await stalledInput(dir, { ...baseEnv(dir), DEVPILOT_HOOK_TEST_STALL_MS: '1500' }, 10_000);
  assert.equal(r.signal, null, `the hook ended by itself (took ${r.ms} ms)`); assert.equal(r.code, 0); assert.equal(r.stdout, ''); assert.ok(r.ms < 6_000, `${r.ms} ms`);
});

test('HS-1: the watchdog answers at 8 seconds and the hook ends, even while a process the stopped check started holds its pipes open', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [HOOK, 'pre-tool'], { input: JSON.stringify({ cwd: root, session_id: 'session-1', tool_name: 'Bash', tool_input: { command: `echo ${'x'.repeat(20000)}` } }), encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', env: { ...baseEnv(root), DEVPILOT_HOOK_TEST_DELAY_MS: '20000', DEVPILOT_HOOK_TEST_HOLD_MS: '15000' } });
  const ms = Date.now() - t0;
  assert.equal(r.signal, null, `the hook ended by itself (took ${ms} ms)`);
  assert.equal(decision(r.stdout ? JSON.parse(r.stdout) : null), 'deny'); assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /could not be checked in time/);
  assert.ok(ms < 11_000, `${ms} ms`);
});

test('HS-1: with DEVPILOT_HOOK_TRACE set, a hook run writes where its time went, in its own process and in the watchdog\'s child', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const call = (command, extra) => spawnSync(process.execPath, [HOOK, 'pre-tool'], { input: JSON.stringify({ cwd: root, session_id: 'session-1', tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', env: { ...baseEnv(root), ...extra } });
  const r = call(`echo ${'x'.repeat(20000)}`, { DEVPILOT_HOOK_TRACE: '1' });
  assert.equal(decision(r.stdout ? JSON.parse(r.stdout) : null), 'allowed', r.stderr);
  const marks = [...r.stderr.matchAll(/^devpilot-trace (hook|child) (\S+) (\d+)$/gm)].map((m) => `${m[1]} ${m[2]}`);
  // The child's marks reach stderr through this process, so only the order within each process is fixed.
  assert.deepEqual(marks.filter((m) => m.startsWith('hook ')), ['hook start', 'hook input', 'hook root', 'hook watch-start', 'hook watch-answered', 'hook done'], r.stderr);
  assert.deepEqual(marks.filter((m) => m.startsWith('child ')), ['child start', 'child input', 'child root', 'child done'], r.stderr);
  // Without it the hook writes nothing of the kind.
  assert.doesNotMatch(call(`echo ${'x'.repeat(20000)}`, {}).stderr, /devpilot-trace/);
});
