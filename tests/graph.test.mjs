// The dependency graph: built from the requirements, the recorded design, the plan, findings, tests and deployment files;
// impact walks it with reasons and widens where it cannot map a change; a design revision lists what needs a re-check.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveAll, drive, git, makeProject, read, start, tempDir, write } from './helpers.mjs';
import { initProject } from '../src/lib/bootstrap.mjs';
import { readManifest, snapshotArtifact } from '../src/lib/artifacts.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { activate } from '../src/lib/activation.mjs';
import { advance } from '../src/lib/engine.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { selectChecks } from '../src/lib/testing.mjs';
import { conflictsOf, dependencyGraph, impactOf, relatedTests, relatedWork, revisionImpact, traceOf } from '../src/lib/graph.mjs';
import { readKnowledge, refreshKnowledge } from '../src/lib/knowledge.mjs';
import { startDashboard } from '../src/dashboard/server.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const doc = (root, name, text) => write(root, `.devpilot/docs/${name}`, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
const PRD = '# Leave desk\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Staff see their requests.\n';
const SCREENS = { screens: [{ id: 'S-1', title: 'Request leave', route: '/leave', roles: ['staff'], states: ['loading', 'error', 'success'], components: ['C-1'], requirements: ['FR-1'] }] };
const COMPONENTS = { components: [{ id: 'C-1', name: 'Request form', variants: ['default'], endpoints: ['API-1'] }] };
const MODELS = { entities: [{ id: 'E-1', name: 'LeaveRequest', fields: [{ name: 'id', type: 'uuid', key: 'primary', required: true }], requirements: ['FR-1'] }], dtos: [{ id: 'D-1', name: 'LeaveRequestInput', entities: ['E-1'], fields: [{ name: 'start', type: 'date', required: true }] }] };
const OPENAPI = { openapi: '3.0.3', info: { title: 'Leave', version: '1' }, paths: { '/leave': { post: { operationId: 'API-1', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/LeaveRequestInput' } } } } } } }, components: { schemas: { LeaveRequestInput: { type: 'object' } } } };
const TEST = (name, from) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${name} } from '${from}';\ntest('${name}', () => assert.ok(${name}));\n`;
const leaf = (id, extra) => ({ id, kind: 'task', title: `Build ${id}`, acceptance: [`${id} works`], ...extra });
const PLAN = [
  leaf('TD', { requirements: ['FR-1'], entities: ['E-1'], dtos: ['D-1'], files: ['src/leave/model.mjs'], tests: ['tests/model.test.mjs'] }),
  leaf('TA', { endpoints: ['API-1'], dependsOn: ['TD'], files: ['src/leave/api.mjs'], tests: ['tests/api.test.mjs'] }),
  leaf('TU', { screens: ['S-1'], components: ['C-1'], files: ['src/ui/screen.mjs'], tests: ['tests/ui.test.mjs'] }),
  leaf('TL', { requirements: ['FR-2'], files: ['src/list/list.mjs'], tests: ['tests/list.test.mjs'] }),
];

/** A project whose recorded design chains a screen to a component, an endpoint, a DTO and an entity, with code and tests. */
function leaveProject(t) {
  const { root, ctx } = makeProject(t, { init: { design: true }, files: {
    'src/leave/model.mjs': 'export const model = { id: 1 };\n', 'src/leave/api.mjs': "import { model } from './model.mjs';\nexport const api = () => model;\n", 'src/leave/notes.mjs': 'export const notes = [];\n',
    'src/ui/screen.mjs': 'export const screen = 1;\n', 'src/list/list.mjs': 'export const list = [];\n', 'Dockerfile': 'FROM node:20\n',
    'tests/model.test.mjs': TEST('model', '../src/leave/model.mjs'), 'tests/api.test.mjs': TEST('api', '../src/leave/api.mjs'), 'tests/ui.test.mjs': TEST('screen', '../src/ui/screen.mjs'), 'tests/list.test.mjs': TEST('list', '../src/list/list.mjs'),
  } });
  doc(root, 'PRD.md', PRD); doc(root, 'design/screens.json', SCREENS); doc(root, 'design/components.json', COMPONENTS); doc(root, 'design/tokens.json', { tokens: {} }); doc(root, 'design/prototype/index.html', '<main data-screen="S-1">Prototype with made-up data</main>\n');
  doc(root, 'models.json', MODELS); doc(root, 'api/openapi.json', OPENAPI); doc(root, 'ARCHITECTURE.md', '# Architecture\n\n- AC-1: Leave service, serves API-1 and stores E-1.\n'); doc(root, 'adr/ADR-1.md', '# ADR-1: Files\n');
  for (const id of ['requirements', 'ui-design', 'data', 'api', 'architecture']) assert.ok(snapshotArtifact(root, id)?.created, id);
  start(ctx, PLAN);
  return { root, ctx };
}
const ids = (r, type) => r.byType[type] ?? [];

test('impact runs from an entity through the DTO, endpoint, component and screen to the tasks that build them and their tests, with reasons', (t) => {
  const { ctx } = leaveProject(t); const k = refreshKnowledge(ctx); const g = dependencyGraph(ctx, { knowledge: k });
  for (const [from, type, to] of [['screen:S-1', 'uses', 'component:C-1'], ['component:C-1', 'uses', 'endpoint:API-1'], ['endpoint:API-1', 'uses', 'dto:D-1'], ['dto:D-1', 'uses', 'entity:E-1'], ['architecture:AC-1', 'exposes', 'endpoint:API-1'], ['architecture:AC-1', 'persists', 'entity:E-1'], ['task:TU', 'implements', 'screen:S-1'], ['task:TA', 'depends-on', 'task:TD'], ['test:tests/ui.test.mjs', 'tests', 'task:TU'], ['test:tests/api.test.mjs', 'tests', 'file:src/leave/model.mjs'], ['screen:S-1', 'implements', 'requirement:FR-1']]) assert.ok(g.keys.has(`${from}|${type}|${to}`), `${from} ${type} ${to}`);
  assert.ok(g.nodes.has('deployment:Dockerfile'));
  const r = impactOf(g, ['E-1']); assert.equal(r.scope, 'exact'); assert.deepEqual(r.unknown, []);
  assert.deepEqual(r.nodes.find((n) => n.id === 'screen:S-1').path, ['entity:E-1', 'dto:D-1', 'endpoint:API-1', 'component:C-1', 'screen:S-1']);
  for (const x of ['task:TD', 'task:TA', 'task:TU']) assert.ok(ids(r, 'task').includes(x), x);
  for (const x of ['test:tests/ui.test.mjs', 'test:tests/api.test.mjs', 'test:tests/model.test.mjs']) assert.ok(ids(r, 'test').includes(x), x);
  assert.deepEqual(r.nodes.find((n) => n.id === 'test:tests/ui.test.mjs').path, ['entity:E-1', 'dto:D-1', 'endpoint:API-1', 'component:C-1', 'task:TU', 'test:tests/ui.test.mjs'], 'TU builds C-1 itself, the shortest chain');
  assert.ok(!ids(r, 'task').includes('task:TL'), 'a task that shares nothing is not affected'); assert.ok(!ids(r, 'test').includes('test:tests/list.test.mjs'));
  // A changed file of the data task changes what it builds, and so reaches the screen task and its test.
  const f = impactOf(g, ['src/leave/model.mjs']); assert.equal(f.scope, 'exact');
  assert.ok(ids(f, 'test').includes('test:tests/ui.test.mjs')); assert.ok(ids(f, 'test').includes('test:tests/api.test.mjs')); assert.ok(ids(f, 'deployment').includes('deployment:Dockerfile'));
  assert.deepEqual(f.nodes.find((n) => n.id === 'task:TU').path.slice(0, 2), ['file:src/leave/model.mjs', 'task:TD']);
  // Traceability from a requirement to its tests.
  const tr = traceOf(g, 'FR-1'); assert.ok(tr.known); assert.deepEqual(tr.tasks, ['task:TA', 'task:TD', 'task:TU']); assert.ok(tr.design.includes('component:C-1') && tr.design.includes('dto:D-1')); assert.deepEqual(tr.tests, ['test:tests/api.test.mjs', 'test:tests/model.test.mjs', 'test:tests/ui.test.mjs']); assert.deepEqual(tr.gaps, []);
  assert.deepEqual(traceOf(g, 'FR-9').known, false); assert.deepEqual(traceOf(g, 'FR-2').tasks, ['task:TL']);
  assert.deepEqual(conflictsOf(g), [], 'TA waits for TD, and no two open tasks build the same element without an order');
});

test('an unmapped file widens the impact to its module, or to everything; an unknown ID widens to everything', (t) => {
  const { root, ctx } = leaveProject(t); const g = dependencyGraph(ctx, { knowledge: refreshKnowledge(ctx) });
  const m = impactOf(g, ['src/leave/notes.mjs']); assert.equal(m.scope, 'module'); assert.deepEqual(m.widened.map((w) => w.to), ['module src/leave']);
  assert.ok(ids(m, 'task').includes('task:TD') && ids(m, 'task').includes('task:TA'), 'the tasks of the module'); assert.ok(ids(m, 'test').includes('test:tests/ui.test.mjs'), 'and what they reach');
  assert.ok(!ids(m, 'task').includes('task:TL'));
  write(root, 'scripts/new-tool.mjs', 'export {};\n');
  const all = impactOf(g, ['scripts/new-tool.mjs']); assert.equal(all.scope, 'all'); assert.equal(all.count, g.nodes.size); assert.ok(ids(all, 'task').includes('task:TL'));
  assert.equal(impactOf(g, ['notes.txt']).scope, 'all', 'a file at the top belongs to no module');
  const u = impactOf(g, ['S-99']); assert.equal(u.scope, 'all'); assert.deepEqual(u.unknown, ['S-99']);
  // Without the knowledge model the graph says it is incomplete, and still widens.
  const bare = dependencyGraph(ctx); assert.match(bare.incomplete.join(' '), /without the knowledge model/); assert.equal(impactOf(bare, ['src/leave/notes.mjs']).scope, 'module');
  assert.equal(impactOf(bare, ['src/elsewhere/x.mjs']).scope, 'all');
});

test('test selection and review scope only add what the graph finds: regression checks of verified tasks', (t) => {
  const { root, ctx } = leaveProject(t);
  // Before anything is verified the graph adds nothing.
  assert.deepEqual(relatedTests(ctx, ctx.state.items.TD, ['src/leave/model.mjs']), []);
  ctx.store.transact((d) => { d.items.TU.verification = 'verified'; d.items.TL.verification = 'verified'; });
  const add = relatedTests(ctx, ctx.state.items.TD, ['src/leave/model.mjs']); assert.deepEqual(add.map((x) => x.pattern), ['tests/ui.test.mjs']); assert.match(add[0].reason, /dependency graph: TU is verified/);
  const base = selectChecks(ctx, { dir: root, changed: ['src/leave/model.mjs'], named: ['tests/model.test.mjs'] }); const more = selectChecks(ctx, { dir: root, changed: ['src/leave/model.mjs'], named: ['tests/model.test.mjs'], related: add });
  const units = (s) => s.selected.map((x) => x.unit.id).sort();
  for (const u of units(base)) assert.ok(units(more).includes(u), `${u} stays selected`);
  assert.ok(!units(base).includes('tests/ui.test.mjs')); assert.ok(units(more).includes('tests/ui.test.mjs')); assert.match(more.selected.find((x) => x.unit.id === 'tests/ui.test.mjs').reason, /dependency graph/);
  assert.equal(more.selected.find((x) => x.unit.id === 'tests/api.test.mjs')?.reason, base.selected.find((x) => x.unit.id === 'tests/api.test.mjs')?.reason, 'an existing reason is kept');
  const w = relatedWork(ctx, ctx.state, ctx.state.items.TD, ['src/leave/model.mjs']); assert.equal(w.scope, 'exact'); assert.deepEqual(w.tasks.map((x) => x.id).sort(), ['TA', 'TU']); assert.ok(w.design.includes('S-1'));
  // An unmapped file in the change widens the review list too.
  assert.equal(relatedWork(ctx, ctx.state, ctx.state.items.TL, ['README.md']).scope, 'all');
});

test('devpilot graph, impact and knowledge work on the command line, and GET /api/graph is read only', async (t) => {
  const { root, ctx } = leaveProject(t); const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
  const g = cli('graph', '--json'); assert.equal(g.status, 0, g.stderr); const data = JSON.parse(g.stdout); assert.ok(data.summary.nodes.task >= 4); assert.ok(data.summary.edges.uses >= 4); assert.equal(data.knowledge.version, 1);
  const i = cli('impact', 'E-1', '--json'); assert.equal(i.status, 0, i.stderr); assert.ok(JSON.parse(i.stdout).byType.task.includes('task:TU'));
  const text = cli('impact', 'src/leave/notes.mjs'); assert.equal(text.status, 0); assert.match(text.stdout, /scope module/); assert.match(text.stdout, /Widened to module src\/leave/);
  const tr = cli('graph', 'trace', 'FR-1'); assert.equal(tr.status, 0, tr.stdout); assert.match(tr.stdout, /Tests: tests\/api\.test\.mjs/);
  assert.equal(cli('graph', 'trace', 'FR-9').status, 1); assert.equal(cli('impact').status, 2);
  const k = cli('knowledge'); assert.equal(k.status, 0); assert.match(k.stdout, /Knowledge version 1/);
  const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const get = (p, method = 'GET') => new Promise((resolve, reject) => { const req = http.request({ host: '127.0.0.1', port: dash.port, path: p, method, headers: { Host: `127.0.0.1:${dash.port}` } }, (res) => { const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString() })); }); req.on('error', reject); req.end(); });
  write(root, 'src/leave/model.mjs', 'export const model = { id: 2 };\n'); const before = read(root, '.devpilot/knowledge/model.json');
  const r = await get('/api/graph'); assert.equal(r.status, 200); const body = JSON.parse(r.body); assert.ok(body.nodes.some((n) => n.id === 'screen:S-1')); assert.ok(body.knowledge.stale.includes('tests:tests/model.test.mjs'), 'stale knowledge shows as stale');
  assert.equal(read(root, '.devpilot/knowledge/model.json'), before, 'the dashboard never refreshes it'); assert.equal((await get('/api/graph', 'POST')).status, 405);
  // The graph is kept while the knowledge, the state and the design stay the same, and built again as soon as one changes.
  let clock = Date.parse('2030-01-01T00:00:00Z'); ctx.now = () => (clock += 60e3); const graph = async () => JSON.parse((await get('/api/graph')).body);
  const first = await graph(); assert.equal((await graph()).builtAt, first.builtAt, 'nothing changed, so it was not built again');
  write(root, 'src/list/list.mjs', 'export const list = [1];\n'); const stale = await graph();
  assert.notEqual(stale.builtAt, first.builtAt); assert.ok(stale.knowledge.stale.includes('tests:tests/list.test.mjs'), 'a fact that became stale shows at once');
  ctx.store.transact((d) => { d.meta.recheck = { design: { key: 'k1', tasks: [] } }; }); const moved = await graph();
  assert.notEqual(moved.builtAt, stale.builtAt); assert.deepEqual(moved.recheck, { design: { key: 'k1', tasks: [] } });
  assert.equal(read(root, '.devpilot/knowledge/model.json'), before);
});

// ---- a design revision after approval ----------------------------------------------------------------------------------
const PRD2 = '# Leave desk\n\n## Functional requirements\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n';
const SCREENS2 = { screens: [{ id: 'S-1', title: 'My requests', route: '/leave', roles: ['staff'], states: ['loading', 'empty', 'error', 'success'], components: ['C-1'], requirements: ['FR-1'] }, { id: 'S-2', title: 'Team requests', route: '/team', roles: ['manager'], states: ['loading', 'empty', 'error', 'success'], components: ['C-2'], requirements: ['FR-2'] }] };
const PLAN2 = { objective: 'Leave desk', items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, { id: 'T1', kind: 'task', parent: 'E1', title: 'Requests', requirements: ['FR-1'], screens: ['S-1'], components: ['C-1'], entities: ['E-1'], endpoints: ['API-1'], files: ['src/t1.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['Dates are checked'] },
  { id: 'T2', kind: 'task', parent: 'E1', title: 'Approval', requirements: ['FR-2'], screens: ['S-2'], components: ['C-2'], files: ['src/t2.mjs'], tests: ['tests/t2.test.mjs'], acceptance: ['Only the manager decides'] }] };
const done = (w, files) => ({ status: 'completed', summary: `${w.stage} written`, documents: files.map((f) => `.devpilot/docs/${f}`) });
const ui2 = (root, screens = SCREENS2) => { doc(root, 'design/screens.json', screens); doc(root, 'design/components.json', { components: [{ id: 'C-1', name: 'Request list', variants: ['default'] }, { id: 'C-2', name: 'Team list', variants: ['default'] }] }); doc(root, 'design/tokens.json', { tokens: { color: { light: {}, dark: {} } } }); doc(root, 'design/prototype/index.html', '<!doctype html><div>Prototype with made-up data. Nothing here is saved.</div><main data-screen="S-1"></main><main data-screen="S-2"></main>\n'); };
const roles = (root) => ({ stage({ w }) {
  if (w.stage.endsWith('-review')) return { status: 'completed', summary: 'clean', verdict: 'pass', findings: [] };
  if (w.stage === 'requirements') { doc(root, 'PRD.md', PRD2); return { ...done(w, ['PRD.md']), interface: { kind: 'ui', reason: 'People use screens' } }; }
  if (w.stage === 'ux-design') { ui2(root); return done(w, ['design/screens.json']); }
  if (w.stage === 'stack') { doc(root, 'TECH_STACK.md', '# Stack\n\nNode.js with node:test.\n'); return { ...done(w, ['TECH_STACK.md']), tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } }; }
  if (w.stage === 'architecture') { doc(root, 'ARCHITECTURE.md', '# Architecture\n\n- AC-1: Leave module.\n'); doc(root, 'diagrams/context.mmd', 'flowchart LR\n  a --> b\n'); doc(root, 'api/openapi.json', { openapi: '3.0.3', info: { title: 'L', version: '1' }, paths: { '/leave': { get: { operationId: 'API-1' } } } }); return done(w, ['ARCHITECTURE.md']); }
  if (w.stage === 'data-model') { doc(root, 'DATABASE_DESIGN.md', '# Data\n\nOne table of leave requests.\n'); doc(root, 'models.json', { entities: [{ id: 'E-1', name: 'Leave', fields: [{ name: 'id', type: 'uuid' }] }], dtos: [] }); doc(root, 'er.mmd', 'erDiagram\n  LEAVE {\n    uuid id\n  }\n'); return done(w, ['DATABASE_DESIGN.md']); }
  if (w.stage === 'plan') { doc(root, 'plan.json', PLAN2); return done(w, ['plan.json']); }
  throw new Error(`no script for ${w.stage}`);
} });

test('a newer design version lists the approvals of the old one and the tasks its changed elements reach, and clears once approved', async (t) => {
  const root = tempDir(t); initProject(root, { name: 'Leave desk', idea: 'Staff request leave', settings: { capabilities: { enabled: false } }, design: true }); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid');
  const ctx = createContext(root, { session: 's1' }); activate(ctx, { env: { CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') } }); claimCoordinator(ctx);
  for (let i = 0; i < 3; i++) { await drive(ctx, roles(root)); approveAll(ctx); } await drive(ctx, roles(root)); approveAll(ctx);
  const old = ctx.state.stages['ux-review'].approval; assert.equal(ctx.state.approvals[old].status, 'approved'); assert.equal(ctx.state.meta.recheck?.design, undefined, 'nothing to re-check while the approved version is the newest');
  // Only S-2 changes in version 2: T2 builds it, T1 does not.
  ui2(root, { screens: [SCREENS2.screens[0], { ...SCREENS2.screens[1], title: 'Team calendar' }] }); await advance(ctx);
  const rc = ctx.state.meta.recheck.design; assert.ok(rc, JSON.stringify(ctx.state.meta.recheck));
  assert.deepEqual(rc.artifacts, [{ id: 'ui-design', from: 1, to: 2, changed: ['S-2'], widened: false }]); assert.deepEqual(rc.approvals, [old]); assert.deepEqual(rc.tasks.map((x) => x.id), ['T2']); assert.match(rc.tasks[0].reason, /S-2/);
  assert.ok(ctx.store.recent(40).some((e) => e.type === 'design.recheck' && /T2/.test(e.summary) && new RegExp(old).test(e.summary)));
  // It only lists: the gate check still holds both tasks of the changed design and asks for a new approval, as before.
  const asked = Object.values(ctx.state.approvals).find((a) => a.kind === 'design' && a.status === 'pending'); assert.match(asked.title, /version 2/);
  assert.equal(ctx.state.approvals[old].status, 'approved', 'no approval is changed by the graph');
  assert.deepEqual(revisionImpact(ctx, ctx.state, 'design').tasks.map((x) => x.id), ['T2']); await advance(ctx); assert.equal(ctx.state.meta.recheck.design.key, rc.key, 'said once');
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, asked.id, 'approved', { source: 'user-prompt', text: `approve ${asked.id}` })); await advance(ctx);
  assert.equal(ctx.state.meta.recheck.design, undefined, 'the newest version is approved, so nothing is left to re-check'); assert.equal(readManifest(root).artifacts['ui-design'].versions.at(-1).status, 'approved');
});
