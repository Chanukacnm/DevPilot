// T10, packet freshness (DP-021a, early slice): guidance given before an agent starts is in the packet it reads, under
// the same ticket; a running agent's packet is never written again, and its reviewer is told; the guide output says
// which happened; guidance beyond the kept number is cut with a record, never silently. Synthetic projects.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { advance } from '../src/lib/engine.mjs';
import { addDecision, addGuidance, applyDecision, GUIDANCE_KEPT } from '../src/lib/blockers.mjs';
import { guidanceOutcome } from '../src/lib/workers.mjs';
import { approveAll, defaults, drive, finish, launch, makeProject, start, task } from './helpers.mjs';

const packetOf = (ctx, w) => fs.readFileSync(path.join(ctx.root, ctx.state.workers[w.id].packet), 'utf8');
const guide = (ctx, id, text) => ctx.store.transact((d, emit) => { addGuidance(d.items[id], { at: new Date().toISOString(), text, blocker: 'note' }, emit); return guidanceOutcome(d, [d.items[id]]); });
const events = (ctx, type) => ctx.store.readJournal().entries.filter((e) => e.type === type);

test('T10: guidance given before the agent starts is in the packet it reads at launch, under the same ticket and prompt', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const [w] = (await advance(ctx)).started; const prompt = w.prompt;
  assert.doesNotMatch(packetOf(ctx, w), /Use the existing logger/);
  const said = guide(ctx, 'T1', 'Use the existing logger, not console.log.');
  assert.match(said, new RegExp(`${w.id} has not started; its assignment is written again with this guidance when it starts`));
  launch(ctx, w);
  const now = ctx.state.workers[w.id];
  assert.equal(now.id, w.id); assert.equal(now.prompt, prompt, 'same prompt');
  assert.match(packetOf(ctx, w), /Use the existing logger, not console\.log\./);
  assert.equal(now.refreshed, 1); assert.equal(now.guidanceRev, ctx.state.items.T1.guidanceRev);
  assert.equal(events(ctx, 'worker.packet-refreshed').length, 1);
});

test('T10: a running agent\'s packet is never written again; the next reviewer is told that guidance came after the work started', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const [w] = (await advance(ctx)).started; const agentId = launch(ctx, w); const before = packetOf(ctx, w);
  const said = guide(ctx, 'T1', 'Keep the public names unchanged.');
  assert.match(said, new RegExp(`${w.id} is already working and does not see it`));
  assert.equal(packetOf(ctx, w), before, 'untouched'); assert.equal(ctx.state.workers[w.id].refreshed, undefined);
  finish(ctx, w, agentId, defaults.builder({ dir: path.join(ctx.root, ctx.state.items.T1.workspace ?? ''), item: ctx.state.items.T1 }));
  let reviewer = null;
  await drive(ctx, { reviewer: (a) => { reviewer ??= a.w; return defaults.reviewer(a); } }, { rounds: 20, until: () => !!reviewer });
  assert.ok(reviewer, 'a reviewer was started');
  const text = packetOf(ctx, reviewer);
  assert.match(text, /## Guidance given after the work started/); assert.match(text, /Keep the public names unchanged\./);
});

test('T10: with no agent on the task, the guide output says the next agent gets it', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  assert.equal(guide(ctx, 'T1', 'Prefer small functions.'), 'T1: the next agent on this task gets it');
});

test('T10: guidance beyond the kept number is cut with a record and an event, and the packet says so', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  for (let n = 1; n <= GUIDANCE_KEPT + 2; n++) guide(ctx, 'T1', `Entry ${n}.`);
  const it = ctx.state.items.T1;
  assert.equal(it.guidance.length, GUIDANCE_KEPT); assert.equal(it.guidanceCut, 2); assert.equal(it.guidanceRev, GUIDANCE_KEPT + 2);
  assert.equal(it.guidance[0].text, 'Entry 3.');
  const ev = events(ctx, 'task.guidance-cut'); assert.equal(ev.length, 2); assert.match(JSON.stringify(ev[0]), /Entry 1\./);
  assert.match(guide(ctx, 'T1', 'Entry 13.'), /3 older ones were cut/);
  const [w] = (await advance(ctx)).started;
  assert.match(packetOf(ctx, w), /3 older guidance entries were cut; only the newest are listed here/);
});

// ---- Review 5419e2b3 (CG-3, CG-6) ------------------------------------------------------------------------------------------
test('CG-3: guidance given while the reviewer works gets one more review with it before the task is verified', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); let said = null;
  await drive(ctx, { reviewer: (a) => { said ??= guide(ctx, 'T1', 'MARK-LATE keep the names'); return defaults.reviewer(a); } });
  assert.match(said, /W-\d+ is already reviewing and does not see it; one more review with this guidance follows before the task is verified/);
  const it = ctx.state.items.T1; assert.equal(it.verification, 'verified');
  const reviews = Object.values(ctx.state.reviews).filter((r) => r.item === 'T1');
  assert.equal(reviews.length, 2, 'the clean review written before the guidance was not the last one');
  assert.equal(reviews.at(-1).guidanceRev, it.guidanceRev, 'the last review was written with the guidance');
  const reviewer = ctx.state.workers[reviews.at(-1).worker]; assert.match(packetOf(ctx, reviewer), /MARK-LATE/, 'and its packet holds it');
  // CG-7: the extra review is told that the guidance is its reason, not to confirm without looking.
  const packet = packetOf(ctx, reviewer); assert.match(packet, /That guidance is the reason for this review/); assert.ok(!packet.includes('Do not look for something to report'));
  assert.match(packet, /The files of the task, in the working folder:\n- src\/t1\.mjs/);
});

test('CG-3: guidance for a verified task says plainly that no agent will see it', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(ctx.state.items.T1.verification, 'verified');
  assert.match(guide(ctx, 'T1', 'too late'), /T1: it is already verified, so no agent on this task will see this guidance/);
});

test('CG-6: guidance that a decision adds and that cuts an older entry is recorded too', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  for (let n = 1; n <= GUIDANCE_KEPT; n++) guide(ctx, 'T1', `G${n}`);
  const cuts = events(ctx, 'task.guidance-cut').length;
  ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { id: 'D-NAME', question: 'Which name?', options: ['A', 'B'], recommended: 'A', items: ['T1'] }));
  approveAll(ctx); ctx.store.transact((d, emit) => applyDecision(ctx, d, emit, 'D-NAME'));
  assert.equal(events(ctx, 'task.guidance-cut').length, cuts + 1);
});
