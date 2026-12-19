// The dependency graph and the knowledge model at work in the engine: tasks that share files or design elements run one
// after the other with the reason recorded, an unmapped change widens review and test selection, and every task packet
// carries a bounded context package with the mandatory rules and cached file summaries that are made again on change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeProject, read, start, task, write } from './helpers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { designOverlap, relatedTests, relatedWork } from '../src/lib/graph.mjs';
import { selectChecks } from '../src/lib/testing.mjs';
import { refreshKnowledge } from '../src/lib/knowledge.mjs';
import { snapshotArtifact } from '../src/lib/artifacts.mjs';
import { CONTEXT_LIMIT, MANDATORY_RULES, contextPackage, fileSummaries, summarize } from '../src/lib/context-packages.mjs';

/** A project with a recorded data model, so that plans can name its entities. */
function designed(t, files = {}) {
  const p = makeProject(t, { init: { design: true }, files });
  write(p.root, '.devpilot/docs/models.json', JSON.stringify({ entities: [{ id: 'E-1', name: 'Order', fields: [{ name: 'id', type: 'uuid' }] }, { id: 'E-2', name: 'Invoice', fields: [{ name: 'id', type: 'uuid' }] }], dtos: [] }));
  assert.ok(snapshotArtifact(p.root, 'data')?.created); return p;
}

test('tasks that change the same files or build the same design element do not run at once: the engine waits and records why', async (t) => {
  const { ctx } = designed(t);
  start(ctx, [task('T1', { entities: ['E-1'] }), task('T2', { entities: ['E-1'] }), task('T3', { files: ['src/t1.mjs', 'src/t3.mjs', 'tests/t3.test.mjs'] }), task('T4', { entities: ['E-1'], dependsOn: ['T1'] }), task('T5', { entities: ['E-2'] })]);
  const first = await advance(ctx); const started = first.started.map((w) => w.item).sort();
  assert.deepEqual(started, ['T1', 'T5'], 'only one of the tasks on E-1, and the one on its own element');
  assert.match(first.skipped.find((s) => s.item === 'T2').why, /T1 builds entity:E-1 too, so they run one after the other/);
  assert.match(first.skipped.find((s) => s.item === 'T3').why, /T1 is working on the same files/);
  assert.ok(!first.skipped.some((s) => s.item === 'T4'), 'a task that waits for T1 anyway is not held twice');
  const d = ctx.state; assert.deepEqual(d.items.T2.waitingOn, { with: 'T1', why: 'T1 builds entity:E-1 too, so they run one after the other', element: 'entity:E-1', since: d.items.T2.waitingOn.since }); assert.equal(d.items.T3.waitingOn.with, 'T1');
  const waits = ctx.store.recent(40).filter((e) => e.type === 'task.waits').map((e) => e.summary); assert.ok(waits.some((s) => /^T2 waits: T1 builds entity:E-1/.test(s))); assert.ok(waits.some((s) => /^T3 waits: T1 is working on the same files/.test(s)));
  // Said once: another pass with the same reason adds no entry.
  const n = ctx.store.recent(200).filter((e) => e.type === 'task.waits').length; await advance(ctx); assert.equal(ctx.store.recent(200).filter((e) => e.type === 'task.waits').length, n);
  // Elements a parent names are context, not work: they do not hold siblings back.
  const items = { S: { id: 'S', kind: 'story', entities: ['E-9'] }, A: { id: 'A', kind: 'task', parent: 'S' }, B: { id: 'B', kind: 'task', parent: 'S' } };
  assert.equal(designOverlap(items, items.A, [items.B]), null); assert.equal(designOverlap({ ...items, B: { ...items.B, entities: ['E-9'] } }, { ...items.A, entities: ['E-9'] }, [{ ...items.B, entities: ['E-9'] }]).element, 'entity:E-9');
});

test('a change the graph cannot map widens review and test selection to everything, and a graph that fails is never read as no impact', (t) => {
  const { root, ctx } = makeProject(t, { files: { 'tests/other.test.mjs': "import test from 'node:test';\ntest('other', () => {});\n", 'notes.txt': 'Notes\n' } });
  start(ctx, [task('T1'), task('T2')]); ctx.store.transact((d) => { d.items.T2.verification = 'verified'; });
  const mapped = relatedTests(ctx, ctx.state.items.T1, ['src/t1.mjs']); assert.ok(!mapped.some((x) => x.all), 'a mapped change adds nothing wholesale');
  const wide = relatedTests(ctx, ctx.state.items.T1, ['notes.txt']); const all = wide.find((x) => x.all); assert.ok(all); assert.match(all.reason, /widened to every check/);
  const sel = selectChecks(ctx, { dir: root, changed: ['notes.txt'], named: [], related: wide }); assert.ok(sel.selected.some((s) => s.unit.id === 'tests/other.test.mjs' && /widened/.test(s.reason)), 'an unrelated test is run too');
  // No graph at all: every other task counts as possibly affected.
  const broken = Object.create(ctx, { root: { value: `${root}\0missing` } }); const w = relatedWork(broken, ctx.state, ctx.state.items.T1, ['src/t1.mjs']);
  assert.equal(w.scope, 'all'); assert.deepEqual(w.tasks.map((x) => x.id), ['T2']); assert.match(w.widened[0].why, /could not be built/);
});

test('a task packet carries the mandatory rules and a bounded context package from the graph and the knowledge model', async (t) => {
  const { root, ctx } = designed(t, {
    'src/orders/total.mjs': "import { round } from '../common/round.mjs';\nexport const total = (xs) => round(xs.reduce((a, b) => a + b, 0));\nexport function tax(x) { return x * 0.2; }\n", 'src/common/round.mjs': 'export const round = (x) => Math.round(x);\n',
    'tests/total.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from '../src/orders/total.mjs';\ntest('total', () => assert.equal(total([1, 2]), 3));\n", '.eslintrc.json': '{}\n', 'src/auth/guard.mjs': 'export const requireAuth = () => true;\n',
  });
  refreshKnowledge(ctx);
  start(ctx, [task('T1', { files: ['src/orders/total.mjs', 'tests/total.test.mjs'], tests: ['tests/total.test.mjs'], entities: ['E-1'] }), task('T2', { files: ['src/orders/other.mjs'], entities: ['E-1'], dependsOn: ['T1'], risk: 'high' })]);
  const out = await advance(ctx); const w = out.started.find((x) => x.item === 'T1'); const packet = read(root, w.packet);
  assert.match(packet, /## Rules that always apply/); for (const r of MANDATORY_RULES) assert.ok(packet.includes(r), r);
  assert.match(packet, /## Project context\n\nFrom the knowledge model, version 1\./);
  assert.match(packet, /### Work around it\n\n- T2 builds on it \(proposed\)/); assert.match(packet, /### Where its files live\n\n- src\/orders:/); assert.match(packet, /src\/common: shared folder/);
  assert.match(packet, /### Standards to follow\n\n- ESLint \(linter\): \.eslintrc\.json/); assert.match(packet, /### Tests that already read these files\n\n- tests\/total\.test\.mjs/);
  assert.match(packet, /src\/orders\/total\.mjs: 3 lines, declares total, tax, imports \.\.\/common\/round\.mjs/);
  assert.ok(!/### Authentication/.test(packet), 'sign-in context only for work that touches it or is high risk');
  const rec = ctx.state.workers[w.id].context; assert.ok(rec.bytes <= CONTEXT_LIMIT); assert.equal(rec.knowledge.version, 1); assert.deepEqual(rec.summaries, { reused: 0, made: 2, invalidated: 0 });
  // A high-risk task gets the sign-in context; the size limit holds however small it is set, and the rules are never cut.
  const d = ctx.state; const small = contextPackage(ctx, d, d.items.T2, { limit: 300 }); assert.ok(small.bytes <= 300); assert.equal(small.truncated, true); assert.match(small.text, /left out to keep this short/); assert.deepEqual(small.mandatory, MANDATORY_RULES);
  assert.match(contextPackage(ctx, d, d.items.T2).text, /### Authentication in the project\n\n- src\/auth\/guard\.mjs enforces it \(requireAuth\)/);
  // Stale knowledge is left out and counted, never passed on as current.
  write(root, '.eslintrc.json', '{"root":true}\n'); const stale = contextPackage(ctx, structuredClone(ctx.state), ctx.state.items.T1);
  assert.ok(!/### Standards to follow/.test(stale.text)); assert.match(stale.text, /\d+ fact\(s\) whose evidence changed since they were recorded are left out/);
});

test('cached file summaries are reused while the file is unchanged and made again when its hash changes', (t) => {
  const { root } = makeProject(t, { files: { 'src/a.mjs': 'export const a = 1;\n', 'src/b.py': 'def run():\n    pass\nclass Job:\n    pass\n' } });
  const one = fileSummaries(root, ['src/a.mjs', 'src/b.py', 'missing.mjs', '../outside.mjs']); assert.deepEqual([one.made, one.reused, one.invalidated], [2, 0, 0]); assert.deepEqual(one.list.map((s) => s.exports), [['a'], ['run', 'Job']]);
  const cache = JSON.parse(read(root, '.devpilot/knowledge/summaries.json')); assert.match(cache.entries['src/a.mjs'].sha256, /^[0-9a-f]{64}$/);
  const two = fileSummaries(root, ['src/a.mjs', 'src/b.py']); assert.deepEqual([two.made, two.reused], [0, 2]); assert.ok(two.list.every((s) => s.cached));
  write(root, 'src/a.mjs', 'export const a = 1;\nexport class Changed {}\n');
  const three = fileSummaries(root, ['src/a.mjs']); assert.deepEqual([three.made, three.reused, three.invalidated], [1, 0, 1]); assert.deepEqual(three.list[0].exports, ['a', 'Changed']); assert.equal(three.list[0].cached, false);
  // A damaged cache is not trusted: everything is made again.
  fs.writeFileSync(path.join(root, '.devpilot/knowledge/summaries.json'), '{bad'); assert.equal(fileSummaries(root, ['src/a.mjs']).made, 1);
  assert.deepEqual(summarize('export default async function main() {}\nimport x from "./x.mjs";\nimport y from "lib";\n'), { exports: ['main'], imports: ['./x.mjs'], lines: 3 });
  const started = performance.now(); summarize(`export ${' '.repeat(200_000)}\npublic ${'x '.repeat(100_000)}\nimport ${'a'.repeat(200_000)}`); assert.ok(performance.now() - started < 2000);
});
