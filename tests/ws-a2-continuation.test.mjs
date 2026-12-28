// DP-005, the part in the release candidate: the background process does not end on a new question or blocker while
// agents work, a runner that was just asked for is not asked for again before it starts, and each question is shown in
// full once for each change of it. Synthetic projects, scripted agents.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaults, drive, finish, git, launch, makeProject, start, task } from './helpers.mjs';
import { advance, run, runnerNeeded } from '../src/lib/engine.mjs';
import { addBlocker } from '../src/lib/blockers.mjs';
import { requestApproval } from '../src/lib/approvals.mjs';
import { stopDecision } from '../src/lib/continuation.mjs';
import { createContext } from '../src/lib/context.mjs';

test('DP-005: a new blocker does not end the background process while an agent works; the user is told and it keeps watching', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); const [w] = (await advance(ctx)).started; launch(ctx, w);
  const stop = new AbortController(); const logs = []; let sleeps = 0;
  const sleep = async () => {
    sleeps++;
    if (sleeps === 1) ctx.store.transact((d, emit) => addBlocker(ctx, d, emit, { kind: 'external', title: 'Something outside the project needs the user', source: 'test' }));
    if (sleeps > 8) stop.abort();
  };
  const why = await run(ctx, { signal: stop.signal, sleep, log: (x) => logs.push(x) });
  assert.equal(why, 'stopped', 'it ran on until it was stopped, not "needs attention"');
  assert.equal(logs.filter((l) => /Needs the user, while other work goes on/.test(l)).length, 1, 'told once');
  assert.ok(Object.values(ctx.state.workers).some((x) => x.status === 'running'));
});

test('DP-005: with no agent and nothing to deliver, a new blocker still ends the background process', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); const [w] = (await advance(ctx)).started; launch(ctx, w);
  let sleeps = 0;
  const sleep = async () => {
    sleeps++;
    // The agent is gone (its worker is taken back) and a blocker arrives in the same moment.
    if (sleeps === 1) ctx.store.transact((d, emit) => { for (const x of Object.values(d.workers)) if (x.status === 'running') x.status = 'failed'; addBlocker(ctx, d, emit, { kind: 'external', title: 'Something outside', source: 'test' }); });
    if (sleeps > 20) throw new Error('it did not end');
  };
  const why = await run(ctx, { sleep });
  assert.ok(/needs attention|work is ready/.test(why), why);
});

test('DP-005: a runner just asked for is not asked for again before it writes its record, by "devpilot next" or the stop hook', async (t) => {
  let time = Date.parse('2026-01-05T10:00:00Z'); const { ctx } = makeProject(t, { now: () => time }); start(ctx, [task('T1')]);
  const r = await advance(ctx); for (const w of r.started) launch(ctx, w);
  assert.equal(r.runner, true); assert.ok(ctx.state.meta.runnerAsked);
  time += 30_000; assert.equal((await advance(ctx)).runner, false); assert.equal(runnerNeeded(ctx), false);
  const once = stopDecision(ctx); assert.equal(once.block, true); assert.match(once.reason, /already running in the background, end the turn now and do not start another/);
  assert.equal(stopDecision(ctx).block, false, 'one reminder only');
  time += 120_000; assert.equal(runnerNeeded(ctx), true, 'no record after two minutes: it is asked for again');
});

test('DP-005: each question is shown in full once, and again only when it changes', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const first = await advance(ctx); const ids = first.approvals.map((a) => a.id); const id = ids[0]; assert.ok(id);
  assert.deepEqual(first.unseen, ids);
  assert.deepEqual((await advance(ctx)).unseen, [], 'shown before');
  assert.deepEqual((await advance(ctx)).approvals.map((a) => a.id), ids, 'still listed as waiting');
  ctx.store.transact((d) => { d.approvals[id].details = [...(d.approvals[id].details ?? []), 'Something changed']; });
  assert.deepEqual((await advance(ctx)).unseen, [id], 'shown again after a change');
});

// ---- Review 5419e2b3 (CG-1, CG-2, CG-4, CG-5) ------------------------------------------------------------------------------
const delivering = { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, capabilities: { enabled: false } };
/** A project with an open pull request of T1 and nothing else going on. */
async function withPr(t, items = [task('T1')], agents = {}) {
  let time = Date.now(); const p = makeProject(t, { remote: true, now: () => time, settings: delivering });
  git(p.root, 'checkout', '-q', '-b', 'feature'); start(p.ctx, items); await drive(p.ctx, agents);
  assert.equal(Object.values(p.ctx.state.prs).filter((x) => x.state === 'open').length, 1, 'a pull request is open');
  return { ...p, tick: (s) => { time += s * 1000; } };
}
/** The background process, watching; `each(n)` runs at every sleep. It is stopped after 40 sleeps. */
async function watchWith(p, each) {
  const stop = new AbortController(); const logs = []; let n = 0;
  const why = await run(p.ctx, { signal: stop.signal, log: (x) => logs.push(x), sleep: async () => { n++; p.tick(10); await each(n); if (n > 40) stop.abort(); } });
  return { why, logs, n };
}
const ask = (ctx) => ctx.store.transact((d, emit) => requestApproval(ctx, d, emit, { kind: 'policy-change', title: 'Allow a weaker check', binding: 'test-weaker', items: {}, details: ['A test question'] }));

test('CG-1: a new question ends the background process while only a pull request is followed', async (t) => {
  const p = await withPr(t); let a = null;
  const r = await watchWith(p, (n) => { if (n === 1) a = ask(p.ctx); });
  assert.equal(r.why, `needs attention: ${a.id}`, JSON.stringify(r));
});

test('CG-1: a new blocker ends the background process while only a pull request is followed', async (t) => {
  const p = await withPr(t); let b = null;
  const r = await watchWith(p, (n) => { if (n === 1) b = p.ctx.store.transact((d, emit) => addBlocker(p.ctx, d, emit, { kind: 'external', title: 'Needs the user', source: 'test' })); });
  assert.equal(r.why, `needs attention: ${b.id}`, JSON.stringify(r));
});

test('CG-1: a blocker that came while an agent worked ends the background process once the agent is gone and a pull request is open', async (t) => {
  let held = null;
  const p = await withPr(t, [task('T1'), task('T2', { dependsOn: ['T1'] })], { builder: (a) => { if (a.item.id !== 'T2') return defaults.builder(a); held = a.w; return null; } });
  assert.ok(held && p.ctx.state.workers[held.id].status === 'running', 'T2\'s builder is still working');
  let b = null;
  const r = await watchWith(p, (n) => {
    if (n === 1) b = p.ctx.store.transact((d, emit) => addBlocker(p.ctx, d, emit, { kind: 'external', title: 'Needs the user', source: 'test' }));
    // The agent ends; its task waits for something else, so nothing can be started.
    if (n === 4) p.ctx.store.transact((d, emit) => { d.workers[held.id].status = 'interrupted'; d.items.T2.hold = { kind: 'deferred', reason: 'test', at: new Date().toISOString() }; emit('test.agent-ended', { summary: 'the agent ended' }); });
  });
  assert.ok(r.logs.some((l) => l.includes(`Needs the user, while other work goes on: ${b.id}`)), 'while the agent worked it went on');
  assert.equal(r.why, `needs attention: ${b.id}`, JSON.stringify(r));
});

const ROOT = path.resolve('.');
const hook = (event, input) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), event], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: input.cwd, DEVPILOT_MANAGED_DIR: input.cwd } }); assert.equal(r.status, 0, r.stderr); return r; };

test('CG-2: a question shown in one session is shown in full again to another session, and after a resume or a compaction', async (t) => {
  const { ctx, root } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const first = await advance(ctx); assert.ok(first.unseen.length > 0); assert.deepEqual((await advance(ctx)).unseen, [], 'shown once in this session');
  // Another session takes over.
  const two = createContext(root, { session: 'session-2', now: ctx.now }); const taken = await advance(two, { takeover: true });
  assert.deepEqual(taken.unseen.sort(), first.unseen.sort(), 'the new session shows them in full');
  assert.deepEqual((await advance(ctx, { takeover: true })).unseen.sort(), first.unseen.sort(), 'the first session, taking back over, shows them in full again');
  assert.deepEqual((await advance(ctx)).unseen, []);
  // The same session after its conversation was shortened, and after a resume: the session-start hook clears the record.
  hook('session-start', { cwd: root, session_id: ctx.session, source: 'compact' });
  assert.deepEqual((await advance(ctx)).unseen.sort(), first.unseen.sort(), 'shown in full again after a compaction');
  hook('session-start', { cwd: root, session_id: ctx.session, source: 'resume' });
  assert.deepEqual((await advance(ctx)).unseen.sort(), first.unseen.sort(), 'and after a resume');
});

test('CG-4: after the stop hook reminded once, a runner that never started is asked for again when no agent works', async (t) => {
  let time = Date.now(); const { ctx } = makeProject(t, { now: () => time }); start(ctx, [task('T1')]);
  const [w] = (await advance(ctx)).started; const id = launch(ctx, w); const d = ctx.state;
  finish(ctx, w, id, defaults.builder({ dir: path.join(ctx.root, d.items.T1.workspace ?? ''), item: d.items.T1 }));
  ctx.store.transact((x) => { delete x.meta.runnerAsked; });
  assert.equal((await advance(ctx)).runner, true, 'the tests wait: the runner is asked for');
  time += 5000; stopDecision(ctx); stopDecision(ctx); // the one reminder is used
  time += 15000; // the runner failed before it wrote its record, and no agent works
  assert.equal((await advance(ctx)).runner, true, 'it is asked for again');
  assert.equal(runnerNeeded(ctx), false, 'and then it counts as starting again');
});

test('CG-5: the record of a dead runner does not stop the grace: the runner is asked for once', async (t) => {
  let time = Date.now(); const { ctx } = makeProject(t, { now: () => time }); start(ctx, [task('T1')]);
  for (const w of (await advance(ctx)).started) launch(ctx, w);
  ctx.store.transact((d) => { delete d.meta.runnerAsked; d.meta.runner = { pid: 999999, start: 'x', host: 'x', id: 'dead', fence: d.meta.coordinator.fence, at: new Date(time - 3600_000).toISOString(), since: new Date(time - 3600_000).toISOString() }; });
  const asked = []; for (let n = 0; n < 3; n++) { asked.push((await advance(ctx)).runner); time += 5000; }
  assert.deepEqual(asked, [true, false, false]);
});
