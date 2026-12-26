// PV-18 and W4-14: with no session holding the coordinating lock, an answer counts only in a session that has resumed the
// project; typed answers recorded in another session are named once to the coordinating session.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeProject, start, task } from './helpers.mjs';
import { claimCoordinator, createContext, releaseCoordinator } from '../src/lib/context.mjs';
import { requestApproval } from '../src/lib/approvals.mjs';

const ROOT = path.resolve('.');
const prompt = (root, text, session) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'user-prompt'], { input: JSON.stringify({ cwd: root, session_id: session, prompt: text }), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
  assert.equal(r.status, 0, r.stderr); const o = r.stdout ? JSON.parse(r.stdout) : {};
  return { blocked: o.decision === 'block', text: `${o.reason ?? ''}${o.hookSpecificOutput?.additionalContext ?? ''}` };
};
/** A project whose scope waits for the user's typed answer, coordinated by session-1. */
function waiting(t) {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const scope = Object.values(ctx.state.approvals).find((a) => a.kind === 'scope' && a.status === 'pending'); assert.ok(scope);
  return { root, ctx, scope, status: () => createContext(root).store.read().approvals[scope.id].status };
}

test('PV-18: after stop, a session that has not resumed records no answer and says how to give it; the session that coordinated still can', (t) => {
  const { root, ctx, scope, status } = waiting(t); releaseCoordinator(ctx, 'stopped by the user');
  const r = prompt(root, `approve ${scope.id}`, 'session-script');
  assert.equal(r.blocked, true); assert.match(r.text, /Not recorded: no session coordinates this project now/); assert.match(r.text, /Nothing was approved or rejected/); assert.match(r.text, new RegExp(`then type the answer again: approve ${scope.id}`));
  assert.equal(status(), 'pending');
  assert.equal(prompt(root, `approve ${scope.id}`, ctx.session).blocked, false); assert.equal(status(), 'approved', 'the session that coordinated last answers');
});

test('PV-18: a session that resumed the project answers; a lease that ran out counts as no holder', (t) => {
  const p = waiting(t); const scope = p.scope;
  /* The lease of session-1 ran out, and its process is gone. */
  p.ctx.store.transact((d) => { const c = d.meta.coordinator; c.expires = new Date(Date.now() - 3600_000).toISOString(); delete c.pid; delete c.start; });
  assert.equal(prompt(p.root, `approve ${scope.id}`, 'session-new').blocked, true);
  claimCoordinator(createContext(p.root, { session: 'session-new' }));
  assert.equal(prompt(p.root, `approve ${scope.id}`, 'session-new').blocked, false);
  assert.equal(createContext(p.root).store.read().approvals[scope.id].status, 'approved');
});

test('W4-14: a typed answer recorded in another session is named once to the coordinating session, with the way to stop', (t) => {
  const { root, ctx, scope } = waiting(t); releaseCoordinator(ctx, 'stopped by the user');
  claimCoordinator(createContext(root, { session: 'session-other' })); prompt(root, `approve ${scope.id}`, 'session-other');
  claimCoordinator(createContext(root, { session: ctx.session }), { takeover: true });
  const first = prompt(root, 'how far is the work?', ctx.session);
  assert.match(first.text, new RegExp(`Answered in another session: ${scope.id} \\(.*\\) approved at`)); assert.match(first.text, /devpilot stop/);
  assert.doesNotMatch(prompt(root, 'and now?', ctx.session).text, /Answered in another session/, 'named once');
  // Its own answers are not named.
  assert.doesNotMatch(prompt(root, 'anything else?', 'session-other').text, /Answered in another session/);
});

const dialog = (root, question, choice, session) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'post-tool'], { input: JSON.stringify({ cwd: root, session_id: session, tool_name: 'AskUserQuestion', tool_input: {}, tool_response: { answers: { [question]: choice } } }), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
  assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? '' : '';
};

test('PS-1: a question dialog is held to the same rule as a typed answer', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  const q = ctx.store.transact((d, emit) => requestApproval(ctx, d, emit, { kind: 'task', title: 'Run the extra check', binding: 'extra-check' }));
  const ask = `${q.id}: Run the extra check`; const status = () => createContext(root).store.read().approvals[q.id].status;
  assert.match(dialog(root, ask, 'Approve', 'session-script'), /Not recorded: another session coordinates this project/); assert.equal(status(), 'pending');
  releaseCoordinator(ctx, 'stopped by the user');
  assert.match(dialog(root, ask, 'Approve', 'session-script'), /Not recorded: no session coordinates this project now/); assert.equal(status(), 'pending');
  assert.match(dialog(root, ask, 'Approve', ctx.session), /Recorded/); assert.equal(status(), 'approved');
});

test('PS-2: a new session is not told about the user\'s own earlier answers', (t) => {
  const { root, ctx, scope } = waiting(t);
  prompt(root, `approve ${scope.id}`, ctx.session); releaseCoordinator(ctx, 'stopped by the user');
  claimCoordinator(createContext(root, { session: 'session-2' }));
  assert.doesNotMatch(prompt(root, 'how far is the work?', 'session-2').text, /Answered in another session/);
});
