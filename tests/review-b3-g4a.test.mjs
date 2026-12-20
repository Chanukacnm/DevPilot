// Review of batch 3: the engine, scheduling, knowledge and test runner fixes (group g4a).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { advance } from '../src/lib/engine.mjs';
import { launch, makeProject, start, task, write } from './helpers.mjs';
import { classText, flakyEvidence, retrySettings } from '../src/lib/test-reliability.mjs';
import { execute, executeWithRetries, runChecks, selectChecks, stopTree } from '../src/lib/testing.mjs';
import { finalReport } from '../src/lib/report.mjs';
import { createContext } from '../src/lib/context.mjs';
import { reserve } from '../src/lib/workers.mjs';
import { PLANNING_STAGES, prepareAnalysis, useAnalysis } from '../src/lib/bootstrap.mjs';
import { conflictsOf, dependencyGraph, designOverlap, overlapIndex } from '../src/lib/graph.mjs';
import { readKnowledge, refreshKnowledge } from '../src/lib/knowledge.mjs';
import { contextPackage, useSources } from '../src/lib/context-packages.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// A check that does what its plan says on each run: pass, assert (a failed assertion) or hang.
const PROBE = `import fs from 'node:fs';
const [file, plan] = process.argv.slice(2); const steps = plan.split(',');
const n = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0; fs.writeFileSync(file, String(n + 1));
const step = steps[Math.min(n, steps.length - 1)];
if (step === 'pass') { console.log('ok'); process.exit(0); }
if (step === 'assert') { console.error('AssertionError [ERR_ASSERTION]: 1 == 2'); process.exit(1); }
if (step === 'hang') setTimeout(() => {}, 60000);
`;
function probeProject(t, plan, reliability = {}, unit = {}) {
  const { root } = makeProject(t, { files: { 'probe.mjs': PROBE }, settings: { tests: { units: [] }, reliability: { retryDelaySeconds: 0, ...reliability } } });
  const counter = path.join(root, '.devpilot', 'probe-count');
  const file = path.join(root, '.devpilot', 'config.json'); const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.tests = { units: [{ id: 'probe', command: ['node', 'probe.mjs', counter, plan], ...unit }] }; fs.writeFileSync(file, JSON.stringify(raw));
  const ctx = createContext(root, { session: 'session-1' });
  const run = async () => (await runChecks(ctx, { dir: root, selection: selectChecks(ctx, { dir: root, changed: [], named: ['probe'] }) }))[0];
  return { root, ctx, run };
}
const newest = (ctx) => Object.values(ctx.state.evidence).sort((a, b) => b.n - a.n)[0];

// ---- flaky evidence (C5-2, C4-1, C5-6) and the retry note (C2-19) ---------------------------------------------------

test('C5-2: a failure recorded by 0.2.3 (no result, no failure class) does not make the first pass after an upgrade flaky', async (t) => {
  const p = probeProject(t, 'assert,pass');
  assert.equal((await p.run()).status, 'FAILED');
  // The record as 0.2.3 wrote it: the status only, no result field and no failure class.
  p.ctx.store.transact((d) => { const e = Object.values(d.evidence)[0]; delete e.result; delete e.failure; delete e.outcome; delete e.attempts; });
  const old = newest(p.ctx); assert.equal(Object.hasOwn(old, 'result'), false); assert.equal(old.status, 'FAILED');
  const r = await p.run();
  assert.equal(r.status, 'PASSED', 'the pass is judged on its own'); assert.deepEqual(p.ctx.state.meta.flaky ?? {}, {});
  assert.equal(flakyEvidence(p.ctx.state.evidence, 'probe', old.fingerprint).flaky, false);
  // Records of this version still count: a new failure and a pass on the same content are flaky.
  const q = probeProject(t, 'assert,pass'); await q.run(); assert.equal((await q.run()).status, 'FLAKY');
});

test('C4-1: a run cut short by the total time budget is no flaky evidence, and the record and the report say the budget ended it', async (t) => {
  const p = probeProject(t, 'hang,pass', { retries: 0, totalTimeoutSeconds: 2 }, { timeoutSeconds: 30 });
  const r1 = await p.run(); const e1 = newest(p.ctx);
  assert.equal(r1.status, 'FAILED'); assert.equal(e1.budgetStopped, true); assert.equal(e1.failure.budgetStopped, true); assert.equal(e1.failure.class, 'runtime-limit');
  assert.match(classText(e1.failure), /Cut short by the total time limit/);
  assert.match(finalReport(p.ctx), /Cut short by the total time limit for all attempts/);
  const r2 = await p.run();
  assert.equal(r2.status, 'PASSED', 'the next pass on the same content is not flaky'); assert.deepEqual(p.ctx.state.meta.flaky ?? {}, {});
});

test('C5-6: flakyThreshold 0 is accepted and turns flaky detection off', async (t) => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas', 'config.schema.json'), 'utf8'));
  assert.equal(schema.properties.reliability.properties.flakyThreshold.minimum, 0);
  const p = probeProject(t, 'assert,pass', { flakyThreshold: 0 });
  assert.equal(retrySettings(p.ctx.config).flakyThreshold, 0);
  assert.equal((await p.run()).status, 'FAILED'); assert.equal((await p.run()).status, 'PASSED');
  assert.deepEqual(p.ctx.state.meta.flaky ?? {}, {});
  assert.equal(flakyEvidence(p.ctx.state.evidence, 'probe', newest(p.ctx).fingerprint, 0).flaky, false);
});

test('C2-19: a check not retried because of a permanent cause says why, in its note and in the report text', async () => {
  const failure = { class: 'external-service', transient: false, reason: 'a service outside the project did not answer or failed: "ENOTFOUND"', permanent: 'a host name does not resolve; that is nearly always a wrong address in the configuration' };
  let calls = 0; const run = async () => { calls += 1; return { status: 'FAILED', exitCode: 1, counts: null, note: null, startedAt: 'x', endedAt: 'x', durationMs: 5, output: '', failure }; };
  const r = await executeWithRetries({ id: 'u', command: ['node', '-v'], cwd: '.', timeoutSeconds: 30 }, '.', { settings: retrySettings({ reliability: { retries: 3, retryDelaySeconds: 0 } }), run });
  assert.equal(calls, 1); assert.match(r.note, /Not retried: a host name does not resolve/);
  assert.match(classText(r.failure), /Not retried: a host name does not resolve/);
});

// ---- processes left by an attempt (C4-10) ---------------------------------------------------------------------------

test('C4-10: taskkill that cannot start is handled, and the check is stopped another way', { skip: process.platform !== 'win32' && 'taskkill is used on Windows only' }, () => {
  let killed = null; const child = { pid: 4242, kill: (s) => { killed = s; } };
  const fake = new EventEmitter();
  stopTree(child, { spawnKill: () => fake });
  assert.doesNotThrow(() => fake.emit('error', Object.assign(new Error('spawn taskkill ENOENT'), { code: 'ENOENT' })));
  assert.equal(killed, 'SIGKILL');
});

test('C4-10: a process an attempt leaves behind is stopped before anything else runs', { skip: process.platform === 'win32' && 'on Windows a process ID is not stopped by number once its process ended' }, async (t) => {
  const { root } = makeProject(t);
  const pidFile = path.join(root, 'left.pid');
  const code = `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); process.exit(0);`;
  const r = await execute({ id: 'left', command: ['node', '-e', code], cwd: '.', timeoutSeconds: 30 }, root, {}, { graceMs: 300 });
  assert.match(r.note ?? '', /left a process running/); assert.match(r.note, /that process was stopped/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((res) => setTimeout(res, 200));
  assert.throws(() => process.kill(pid, 0), 'the process the check left is gone');
});

// ---- stage agents get the policy's stage tools (C1-2) ---------------------------------------------------------------

test('C1-2: a stage agent gets the policy\'s agents.tools.stage, not the analyst list', (t) => {
  const { ctx } = makeProject(t, { settings: { policy: { version: 1, agents: { tools: { stage: ['Read', 'Write'], analyst: ['Read'] } } } } });
  const w = ctx.store.transact((d, emit) => reserve(ctx, d, emit, { role: 'analyst', stage: 'requirements', agent: 'analyst', scope: { mode: null, body: 'Write the requirements.' } }));
  assert.deepEqual(w.policyTools, ['Read', 'Write']); assert.deepEqual(w.tools, ['Read', 'Write']); assert.match(w.prompt, /Tools the policy allows you: Read, Write/);
  const a = ctx.store.transact((d, emit) => reserve(ctx, d, emit, { role: 'analyst', agent: 'analyst', scope: { mode: null, body: 'Study.' } }));
  assert.deepEqual(a.policyTools, ['Read'], 'an analyst that is not a stage keeps the analyst list');
});

// ---- the hook checks WebFetch and WebSearch (C3-8) ------------------------------------------------------------------

test('C3-8: WebFetch and WebSearch are refused for an agent whose policy leaves them out, and allowed when it lists them', async (t) => {
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
  const matcher = hooks.hooks.PreToolUse[0].matcher.split('|'); assert.ok(matcher.includes('WebFetch') && matcher.includes('WebSearch'), matcher.join('|'));
  const hook = (input) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool'], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: input.cwd, DEVPILOT_MANAGED_DIR: input.cwd } }); assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null; };
  for (const [tools, refused] of [[['Read', 'Edit'], true], [['Read', 'Edit', 'Bash', 'WebFetch', 'WebSearch'], false]]) {
    const { root, ctx } = makeProject(t, { settings: { policy: { version: 1, agents: { tools: { builder: tools } } } } });
    start(ctx, [task('T1')]); const w = (await advance(ctx)).started.find((x) => x.item === 'T1'); const agentId = launch(ctx, w);
    for (const tool of ['WebFetch', 'WebSearch']) {
      const out = hook({ cwd: root, session_id: 'session-1', agent_id: agentId, agent_type: 'devpilot:builder', tool_name: tool, tool_input: { url: 'https://example.invalid', query: 'x' } });
      if (refused) { assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny', tool); assert.match(out.hookSpecificOutput.permissionDecisionReason, new RegExp(`only these tools: Read, Edit. ${tool} is not one of them`)); }
      else assert.equal(out, null, `${tool} is allowed when the policy lists it`);
    }
    // The user's own session is never limited by an agent policy.
    assert.equal(hook({ cwd: root, session_id: 'session-1', tool_name: 'WebFetch', tool_input: { url: 'https://example.invalid' } }), null);
  }
});

// ---- scheduling: one rule for "the same element", and fast (C1-7, C4-3) ---------------------------------------------

test('C1-7: the views list only pairs the scheduler runs one after the other; an element a parent names does not count', (t) => {
  const { ctx } = makeProject(t);
  const base = { acceptance: [], tests: [], requirements: [], files: [] };
  const items = {
    S1: { id: 'S1', kind: 'story', title: 'Users', entities: ['ENT-1'], ...base },
    T1: { id: 'T1', kind: 'task', parent: 'S1', title: 'One', ...base }, T2: { id: 'T2', kind: 'task', parent: 'S1', title: 'Two', ...base },
    T3: { id: 'T3', kind: 'task', title: 'Three', entities: ['E-1'], ...base }, T4: { id: 'T4', kind: 'task', title: 'Four', entities: ['E-1'], ...base },
    T5: { id: 'T5', kind: 'task', title: 'Five', entities: ['E-1'], dependsOn: ['T3'], ...base },
  };
  const g = dependencyGraph(ctx, { state: { items } });
  assert.equal(designOverlap(items, items.T2, [items.T1]), null, 'the scheduler runs T1 and T2 together');
  assert.deepEqual(conflictsOf(g), [{ tasks: ['T3', 'T4'], shared: 'entity:E-1' }, { tasks: ['T4', 'T5'], shared: 'entity:E-1' }], 'S1\'s entity is not listed, and T5 waits for T3');
  assert.equal(designOverlap(items, items.T4, [items.T3]).element, 'entity:E-1'); assert.equal(designOverlap(items, items.T5, [items.T3]), null);
});

test('C4-3: deciding the design overlap for 100 ready tasks against 150 holders takes well under a second', () => {
  const items = {}; const base = { kind: 'task', acceptance: [], tests: [], requirements: [], files: [], entities: ['E-1'] };
  // 150 verified tasks in a chain, not committed yet, so they still hold the entity; 100 ready tasks that come after them.
  for (let i = 1; i <= 150; i++) items[`H${i}`] = { id: `H${i}`, title: `H${i}`, ...base, dependsOn: i > 1 ? [`H${i - 1}`] : [] };
  for (let i = 1; i <= 100; i++) items[`R${i}`] = { id: `R${i}`, title: `R${i}`, ...base, dependsOn: ['H150'] };
  const holders = Object.values(items).filter((x) => x.id.startsWith('H')); const ready = Object.values(items).filter((x) => x.id.startsWith('R'));
  const t0 = performance.now(); const index = overlapIndex(items);
  const found = ready.map((r) => designOverlap(items, r, holders, index));
  const ms = performance.now() - t0;
  assert.ok(found.every((x) => x === null), 'each ready task waits for every holder, so none conflicts');
  assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
  // A ready task that does not wait for them is held by the first holder.
  items.X = { id: 'X', title: 'X', ...base, dependsOn: [] }; assert.equal(designOverlap(items, items.X, holders).task, 'H1');
});

// ---- the automatic knowledge refresh makes progress (C4-2) ----------------------------------------------------------

test('C4-2: with a clock that is always past the budget, each refresh still makes progress until the knowledge is current', (t) => {
  const files = {}; for (let i = 0; i < 320; i++) files[`src/m${i % 8}/f${i}.mjs`] = `export const v${i} = ${i};\n`;
  const { root, ctx } = makeProject(t, { files });
  const age = (ms) => { const at = new Date(Date.now() - ms); for (const f of Object.keys(files)) fs.utimesSync(path.join(root, f), at, at); };
  age(3_600_000); refreshKnowledge(ctx); refreshKnowledge(ctx); // the second records the size and time of every settled file
  assert.equal(readKnowledge(ctx).stale.length, 0);
  // Every file changes, and has settled since (an old modification time, so its size and time are recorded).
  for (const f of Object.keys(files)) write(root, f, `export const changed = '${f}';\n`); age(7_200_000);
  const stale = readKnowledge(ctx).stale.length; assert.ok(stale > 0);
  // Each reading of this clock moves it 2 s, past the 1.5 s budget: the deadline has passed at the first look.
  let now = 0; const clock = () => (now += 2000);
  const calls = [];
  for (let i = 0; i < 40; i++) { const r = refreshKnowledge(ctx, { budgetMs: 1500, clock, wait: false }); calls.push(r); if (!r.deferred.length) break; }
  const first = calls[0];
  assert.ok(first.stale.length > 0, 'the first call reports what is stale, not 0');
  assert.ok(fs.existsSync(path.join(root, '.devpilot', 'knowledge', 'seen.json')), 'what the check found is kept for the next refresh');
  // A call that saved what its check read may stop there; the next one checks quickly and derives.
  for (const [i, c] of calls.entries()) assert.ok(c.ran.length > 0 || i === 0 || calls[i - 1].ran.length > 0 || fs.existsSync(path.join(root, '.devpilot', 'knowledge', 'seen.json')), `call ${i + 1} made progress`);
  assert.ok(calls.slice(1, 4).some((c) => c.ran.length > 0), 'a following call derives again');
  assert.equal(calls.at(-1).deferred.length, 0, `finished after ${calls.length} calls`);
  assert.equal(readKnowledge(ctx).stale.length, 0, 'the knowledge is current again');
});

// ---- lock holding, the planning stage list and the import cycle (C4-8, C1-10, C1-6) ----------------------------------

test('C4-8: packets use the knowledge and graph read before the transaction, and stage analyses are read once per state', (t) => {
  const { ctx } = makeProject(t);
  const d = ctx.store.read(); const item = { id: 'T9', title: 'x', files: ['src/x.mjs'], acceptance: [], tests: [] };
  useSources(d, { knowledge: null, graph: null, problems: ['read before the lock'] });
  assert.match(contextPackage(ctx, d, item).text, /Not available: read before the lock/);
  const text = prepareAnalysis(ctx); assert.equal(typeof text, 'string');
  const e = ctx.store.read(); useAnalysis(e, 'prepared analysis'); assert.equal(prepareAnalysis(ctx, e), 'prepared analysis', 'the prepared text is used for that state');
});

test('C1-10: the engine and the stage packets share one list of planning stages', () => {
  assert.deepEqual([...PLANNING_STAGES], ['discovery', 'stack', 'architecture', 'data-model', 'database', 'domain-model', 'api-design', 'deployment', 'plan']);
  assert.ok(Object.isFrozen(PLANNING_STAGES));
});

test('C1-6: every module of src/lib loads when it is imported first, in a fresh process', () => {
  const dir = path.join(ROOT, 'src', 'lib'); const failed = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mjs')).sort()) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(path.join(dir, f)).href)});`], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    if (r.status !== 0) failed.push(`${f}: ${(r.stderr || '').split('\n').find((l) => /Error/.test(l)) ?? r.stderr}`);
  }
  assert.deepEqual(failed, []);
});
