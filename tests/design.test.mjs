import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveAll, drive, git, read, tempDir, write } from './helpers.mjs';
import { acceptPlan, designGates, initProject, nextStage, retryStage, stageList } from '../src/lib/bootstrap.mjs';
import { approvalCheck, requestScopeApproval, resolveApproval, scopeApproval } from '../src/lib/approvals.mjs';
import { artifactFile, designOverview, designReferences, readManifest, snapshotArtifact, versionFolders } from '../src/lib/artifacts.mjs';
import { normaliseConfig, saveConfig } from '../src/lib/config.mjs';
import { openBlockers } from '../src/lib/blockers.mjs';
import { reachesState } from '../src/lib/guard.mjs';
import { overview } from '../src/lib/report.mjs';
import { activate } from '../src/lib/activation.mjs';
import { advance } from '../src/lib/engine.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { importSource } from '../src/lib/registry.mjs';
import { interruptSession } from '../src/lib/workers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = (root) => ({ CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') });
function fresh(t, init = {}) {
  const root = tempDir(t); initProject(root, { name: 'Leave desk', idea: 'Staff request leave and managers approve it', settings: { capabilities: { enabled: false } }, design: true, ...init }); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid');
  git(root, 'checkout', '-q', '-b', 'feature'); // a branch of the developer's own: committing on main needs an approval of its own
  const ctx = createContext(root, { session: 's1' }); activate(ctx, { env: env(root) }); claimCoordinator(ctx); return { root, ctx };
}
const doc = (root, name, text) => write(root, `.devpilot/docs/${name}`, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
const PRD = '# Leave desk\n\n## Functional requirements\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n\n## Security and privacy\n\n- SEC-1: Only the manager of a person must see the reason for leave.\n';
const SCREENS = { screens: [{ id: 'S-1', title: 'My requests', route: '/leave', roles: ['staff'], states: ['loading', 'empty', 'error', 'success'], components: ['C-1'], requirements: ['FR-1'] }, { id: 'S-2', title: 'Team requests', route: '/team', roles: ['manager'], states: ['loading', 'empty', 'error', 'success'], components: ['C-1'], requirements: ['FR-2', 'SEC-1'] }] };
const PROTOTYPE = '<!doctype html><title>Leave</title><div class="banner">Prototype with made-up data. Nothing here is saved.</div><main data-screen="S-1">Mine</main><main data-screen="S-2" hidden>Team</main>\n';
const MODELS = { entities: [{ id: 'E-1', name: 'LeaveRequest', fields: [{ name: 'id', type: 'uuid', key: 'primary', required: true }], relations: [], requirements: ['FR-1'] }], dtos: [{ id: 'D-1', name: 'LeaveRequestInput', entities: ['E-1'], fields: [{ name: 'start', type: 'date', required: true }] }] };
const OPENAPI = { openapi: '3.0.3', info: { title: 'Leave', version: '1' }, paths: { '/leave': { get: { operationId: 'API-1' }, post: { operationId: 'API-2' } } } };
const PLAN = { objective: 'Leave desk', items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, { id: 'F1', kind: 'story', parent: 'E1', title: 'Request leave', feature: true, layers: ['ui', 'api', 'data'] },
  { id: 'T1', kind: 'task', parent: 'F1', title: 'Requests', requirements: ['FR-1'], screens: ['S-1'], components: ['C-1'], entities: ['E-1'], dtos: ['D-1'], endpoints: ['API-1', 'API-2'], architecture: ['AC-1'], files: ['src/t1.mjs', 'tests/t1.test.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['Dates are checked'] },
  { id: 'T2', kind: 'task', parent: 'E1', title: 'Approval', requirements: ['FR-2', 'SEC-1'], screens: ['S-2'], dependsOn: ['T1'], files: ['src/t2.mjs', 'tests/t2.test.mjs'], tests: ['tests/t2.test.mjs'], acceptance: ['Only the manager decides'] }] };
const ui = (root, screens = SCREENS) => { doc(root, 'design/screens.json', screens); doc(root, 'design/components.json', { components: [{ id: 'C-1', name: 'Request list', variants: ['default'] }] }); doc(root, 'design/tokens.json', { tokens: { color: { light: {}, dark: {} } } }); doc(root, 'design/prototype/index.html', PROTOTYPE); };
const done = (w, files) => ({ status: 'completed', summary: `${w.stage} written`, documents: files.map((f) => `.devpilot/docs/${f}`) });
const clean = { status: 'completed', summary: 'clean', verdict: 'pass', findings: [] };
/** One scripted agent for every stage. `hooks` can replace what a stage does. */
const planner = (root, hooks = {}, seen = [], packets = {}) => ({ stage({ w, ctx }) {
  seen.push(w.stage); const packet = read(root, w.packet); (packets[w.stage] ??= []).push(packet);
  if (hooks[w.stage]) { const r = hooks[w.stage]({ w, ctx, packet, n: seen.filter((x) => x === w.stage).length }); if (r) return r; }
  if (w.stage.endsWith('-review')) return clean;
  if (w.stage === 'requirements') { doc(root, 'PRD.md', PRD); return { ...done(w, ['PRD.md']), interface: { kind: 'ui', reason: 'Staff and managers use screens' } }; }
  if (w.stage === 'ux-design') { ui(root); return done(w, ['design/screens.json']); }
  if (w.stage === 'stack') { doc(root, 'TECH_STACK.md', '# Stack\n\nNode.js with node:test.\n'); return { ...done(w, ['TECH_STACK.md']), tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } }; }
  if (w.stage === 'architecture') { doc(root, 'ARCHITECTURE.md', '# Architecture\n\n- AC-1: Leave module in src.\n'); doc(root, 'diagrams/context.mmd', 'flowchart LR\n  user --> app\n'); doc(root, 'adr/ADR-1.md', '# ADR-1: Files\n\nKeep data in files.\n'); doc(root, 'api/openapi.json', OPENAPI); return done(w, ['ARCHITECTURE.md']); }
  if (w.stage === 'data-model') { doc(root, 'DATABASE_DESIGN.md', '# Data\n\nOne table of leave requests.\n'); doc(root, 'models.json', MODELS); doc(root, 'er.mmd', 'erDiagram\n  LEAVE_REQUEST {\n    uuid id\n  }\n'); return done(w, ['DATABASE_DESIGN.md']); }
  if (w.stage === 'plan') { doc(root, 'plan.json', PLAN); return done(w, ['plan.json']); }
  throw new Error(`no script for ${w.stage}`);
} });
const pending = (ctx) => Object.values(ctx.state.approvals).filter((a) => a.status === 'pending');
const answer = (ctx, id, verdict, note = '', source = 'user-prompt') => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, verdict, { source, text: `${verdict === 'approved' ? 'approve' : 'reject'} ${id} ${note}`, note }));
const hook = (event, input) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), event], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: input.cwd, DEVPILOT_MANAGED_DIR: input.cwd } }); assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null; };

test('a new project is designed first: each set of documents is reviewed, approved by the user and versioned before the plan', async (t) => {
  const { root, ctx } = fresh(t); const seen = []; const packets = {}; const roles = planner(root, {}, seen, packets);
  assert.equal(ctx.config.design.firstEnabled, true); assert.deepEqual(stageList(ctx.state).map((s) => s.id), ['requirements', 'requirements-review', 'ux-design', 'ux-review', 'stack', 'architecture', 'data-model', 'architecture-review', 'plan', 'plan-review']);
  assert.deepEqual(['ux-design', 'ux-review', 'data-model', 'architecture-review'].map((s) => ctx.state.stages[s].agent), ['ux-designer', 'design-reviewer', 'data-architect', 'architecture-reviewer']);
  const gate = async (title, stages) => {
    const from = seen.length; await drive(ctx, roles); assert.deepEqual(seen.slice(from), stages); const p = pending(ctx); assert.equal(p.length, 1, title); assert.equal(p[0].kind, 'design'); assert.match(p[0].title, title);
    assert.equal(nextStage(ctx.state), null, 'the stages wait for the answer'); assert.equal((await advance(ctx)).started.length, 0); approveAll(ctx); return p[0];
  };
  const a1 = await gate(/^Approve the requirements \(version 1\)$/, ['requirements', 'requirements-review']);
  const a2 = await gate(/^Approve the UI\/UX design \(version 1\)$/, ['ux-design', 'ux-review']); assert.ok(a2.details.some((x) => /prototype[\\/]index\.html/.test(x)));
  const a3 = await gate(/^Approve the architecture and data model \(version 1\)$/, ['stack', 'architecture', 'data-model', 'architecture-review']);
  await drive(ctx, roles); assert.deepEqual(seen.slice(-2), ['plan', 'plan-review']); assert.equal(pending(ctx)[0].kind, 'scope');
  assert.match(packets['ux-design'][0], /Prototype with made-up data/); assert.match(packets['ux-design'][0], /data-screen="S-1"/); assert.match(packets['data-model'][0], /models\.json/); assert.match(packets.architecture[0], /operationId of the form API-n/); assert.match(packets.plan[0], /Screens: S-1, S-2/); assert.match(packets.plan[0], /Endpoints: API-1, API-2/); assert.match(packets.requirements[0], /"interface"/); assert.match(packets.plan[0], /No mock data in production code/);
  const m = readManifest(root); assert.deepEqual(Object.keys(m.artifacts).sort(), ['api', 'architecture', 'data', 'requirements', 'ui-design']);
  for (const [id, a] of [['requirements', a1], ['ui-design', a2], ['architecture', a3], ['data', a3], ['api', a3]]) { const v = m.artifacts[id].versions.at(-1); assert.equal(v.status, 'approved', id); assert.equal(v.approval, a.id, id); assert.match(v.hash, /^[0-9a-f]{64}$/); for (const f of v.files) assert.equal(fs.readFileSync(artifactFile(root, id, v.v, f.path), 'utf8'), read(root, `.devpilot/docs/${id === 'ui-design' ? 'design/' : ''}${f.path}`)); }
  assert.deepEqual(m.artifacts['ui-design'].versions[0].ids.screens, ['S-1', 'S-2']); assert.deepEqual(m.artifacts.data.versions[0].ids.entities, ['E-1']); assert.deepEqual(m.artifacts.api.versions[0].ids.endpoints, ['API-1', 'API-2']); assert.deepEqual(m.artifacts.architecture.versions[0].ids.decisions, ['ADR-1']);
  assert.deepEqual(m.artifacts['ui-design'].versions[0].files.map((f) => [f.path, f.type]).sort(), [['components.json', 'json'], ['prototype/index.html', 'html'], ['screens.json', 'json'], ['tokens.json', 'json']]);
  const o = designOverview(ctx); assert.equal(o.enabled, true); assert.deepEqual(o.interface, { kind: 'ui', reason: 'Staff and managers use screens' }); assert.deepEqual(o.gates.map((g) => [g.gate, g.status]), [['requirements', 'approved'], ['design', 'approved'], ['architecture', 'approved']]); assert.deepEqual(o.coverage.screens, { total: 2, planned: 2, verified: 0 }); assert.deepEqual(o.coverage.endpoints, { total: 2, planned: 1 + 1, verified: 0 });
  // Builders get the approved files by path, and only the user's approval of the scope lets them start.
  approveAll(ctx); const r = await advance(ctx); const w = r.started.find((x) => x.item === 'T1'); assert.ok(w); const packet = read(root, w.packet);
  assert.match(packet, /## Approved design/); assert.ok(packet.includes(path.join(root, '.devpilot', 'artifacts', 'ui-design', 'v1', 'prototype', 'index.html'))); assert.match(packet, /screens: S-1/); assert.match(packet, /entities: E-1/); assert.match(packet, /No mock data in production code/); assert.doesNotMatch(packet, /Prototype with made-up data/, 'paths, not contents');
  // A design changed by hand after the approval is a new version that waits for the user, and so do the tasks built on it.
  write(root, '.devpilot/docs/design/screens.json', JSON.stringify({ screens: [{ ...SCREENS.screens[0], title: 'My leave' }, SCREENS.screens[1]] })); await advance(ctx);
  const again = pending(ctx).find((a) => a.kind === 'design'); assert.match(again.title, /UI\/UX design \(version 2\)/); assert.equal(ctx.state.stages['ux-review'].approval, again.id); assert.equal(ctx.state.approvals[a2.id].status, 'approved');
  assert.equal(approvalCheck(ctx)(ctx.state.items.T2), false, 'a task with a changed screen waits'); const v = readManifest(root).artifacts['ui-design'].versions; assert.deepEqual(v.map((x) => x.status), ['approved', 'awaiting-approval']);
  approveAll(ctx); await advance(ctx); assert.deepEqual(readManifest(root).artifacts['ui-design'].versions.map((x) => x.status), ['superseded', 'approved']); assert.equal(approvalCheck(ctx)(ctx.state.items.T2), true);
});

test('a product without a user interface leaves the screen design out and says why', async (t) => {
  const a = fresh(t); const seen = []; await drive(a.ctx, planner(a.root, { requirements: ({ w }) => { doc(a.root, 'PRD.md', PRD); return { ...done(w, ['PRD.md']), interface: { kind: 'none', reason: 'A command-line tool' } }; } }, seen)); approveAll(a.ctx); await drive(a.ctx, planner(a.root, {}, seen));
  assert.ok(!seen.includes('ux-design') && !seen.includes('ux-review')); assert.equal(a.ctx.state.stages['ux-design'].status, 'skipped'); assert.match(a.ctx.state.stages['ux-review'].note, /A command-line tool/); assert.deepEqual(designOverview(a.ctx).interface, { kind: 'none', reason: 'A command-line tool' }); assert.equal(designOverview(a.ctx).gates[1].status, 'skipped');
  // The designer may find it too. Only the design and data model stages can be skipped.
  const b = fresh(t); const seen2 = []; await drive(b.ctx, planner(b.root, { requirements: ({ w }) => { doc(b.root, 'PRD.md', PRD); return done(w, ['PRD.md']); }, 'ux-design': ({ w }) => ({ status: 'skipped', summary: 'Only a background service', documents: [] }) }, seen2)); approveAll(b.ctx); await drive(b.ctx, planner(b.root, { 'ux-design': () => ({ status: 'skipped', summary: 'Only a background service' }) }, seen2));
  assert.equal(b.ctx.state.stages['ux-review'].status, 'skipped'); assert.ok(!seen2.includes('ux-review')); assert.match(b.ctx.state.stages['ux-design'].note, /background service/); assert.ok(seen2.includes('architecture'));
  const c = fresh(t, { settings: { capabilities: { enabled: false }, design: { firstEnabled: true, interface: 'none' } } }); assert.equal(c.ctx.state.stages['ux-design'].status, 'skipped'); assert.match(c.ctx.state.stages['ux-design'].note, /configuration/);
  const w = (await advance(c.ctx)).started[0]; assert.equal(w.stage, 'requirements'); const { finish, launch } = await import('./helpers.mjs'); const id = launch(c.ctx, w); assert.match(finish(c.ctx, w, id, { status: 'skipped', summary: 'x' }).reason, /Only the UI\/UX design and data model/);
});

test('a design rejected with a note is revised, reviewed and asked again as a new version', async (t) => {
  const { root, ctx } = fresh(t); const seen = []; const packets = {}; let n = 0;
  const roles = planner(root, { 'ux-design': ({ w }) => { ui(root, n++ ? { screens: [...SCREENS.screens, { ...SCREENS.screens[0], id: 'S-3', title: 'Calendar', route: '/calendar' }] } : SCREENS); if (n > 1) write(root, '.devpilot/docs/design/prototype/index.html', PROTOTYPE.replace('</main>\n', '</main><main data-screen="S-3"></main>\n')); return done(w, ['design/screens.json']); } }, seen, packets);
  await drive(ctx, roles); approveAll(ctx); await drive(ctx, roles); const first = pending(ctx)[0]; assert.match(first.title, /version 1/);
  answer(ctx, first.id, 'rejected', 'Add a calendar of approved leave'); await drive(ctx, roles);
  assert.deepEqual(seen.slice(-4), ['ux-design', 'ux-review', 'ux-design', 'ux-review']); assert.match(packets['ux-design'][1], /Add a calendar of approved leave/);
  const second = pending(ctx)[0]; assert.equal(second.kind, 'design'); assert.match(second.title, /UI\/UX design \(version 2\)/); assert.notEqual(second.binding, first.binding);
  assert.deepEqual(readManifest(root).artifacts['ui-design'].versions.map((v) => [v.v, v.status, v.approval]), [[1, 'rejected', first.id], [2, 'awaiting-approval', second.id]]);
});

test('a design rejected without a note stops with a question, and guidance continues it', async (t) => {
  const { root, ctx } = fresh(t); const seen = []; const roles = planner(root, {}, seen); await drive(ctx, roles); approveAll(ctx); await drive(ctx, roles); const a = pending(ctx)[0];
  answer(ctx, a.id, 'rejected'); await drive(ctx, roles); const s = ctx.state.stages['ux-review']; assert.equal(s.status, 'blocked'); assert.equal(seen.at(-1), 'ux-review');
  const b = Object.values(ctx.state.blockers).filter((x) => x.status === 'open'); assert.equal(b.length, 1); assert.match(b[0].title, /without saying what should change/); assert.equal(b[0].owner, 'user');
  ctx.store.transact((d, emit) => retryStage(ctx, d, emit, { guidance: 'Use a table instead of cards' })); await drive(ctx, roles); assert.deepEqual(seen.slice(-2), ['ux-design', 'ux-review']); assert.match(pending(ctx)[0].title, /UI\/UX design/);
});

test('plans must use known design IDs and cover every screen, entity and endpoint', (t) => {
  const { root, ctx } = fresh(t); doc(root, 'PRD.md', PRD); ui(root); doc(root, 'models.json', MODELS); doc(root, 'api/openapi.json', OPENAPI); doc(root, 'ARCHITECTURE.md', '# A\n\n- AC-1: Leave module.\n'); doc(root, 'adr/ADR-1.md', '# ADR-1\n');
  ctx.store.transact((d, emit) => importSource(ctx, d, emit, '.devpilot/docs/PRD.md')); for (const id of ['ui-design', 'data', 'api', 'architecture']) snapshotArtifact(root, id);
  const tryPlan = (change, skip = []) => { const p = structuredClone(PLAN); change(p.items); try { ctx.store.transact((d, emit) => { acceptPlan(ctx, d, emit, p, skip); throw new Error('accepted'); }); } catch (e) { return e.message; } return ''; };
  assert.equal(tryPlan(() => {}), 'accepted'); assert.match(tryPlan((i) => { i[2].screens = ['S-9']; }), /S-9 is not in the current design/); assert.match(tryPlan((i) => { i[2].endpoints = ['API-7']; }), /API-7/); assert.match(tryPlan((i) => { i[2].architecture = ['AC-4']; }), /AC-4/);
  assert.match(tryPlan((i) => { i[3].screens = []; }), /no task[\s\S]*S-2/); assert.equal(tryPlan((i) => { i[3].screens = []; }, [{ id: 'S-2', reason: 'The team view comes later' }]), 'accepted');
  assert.match(tryPlan((i) => { i[2].entities = []; }), /E-1/); assert.match(tryPlan((i) => { delete i[1].layers; }), /layers/); assert.match(tryPlan((i) => { i[2].feature = true; i[2].layers = ['ui']; }), /only a story/);
});

test('without a design setting, a project keeps the earlier stages and nothing is versioned', async (t) => {
  const root = tempDir(t); initProject(root, { name: 'Old', idea: 'x', settings: { capabilities: { enabled: false } } }); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid'); git(root, 'checkout', '-q', '-b', 'feature'); const ctx = createContext(root, { session: 's1' });
  assert.equal(JSON.parse(read(root, '.devpilot/config.json')).design, undefined); assert.equal(ctx.config.design.firstEnabled, false); assert.deepEqual(normaliseConfig({ schema: 1 }).design, { firstEnabled: false, gates: ['requirements', 'design', 'architecture'], interface: 'auto' });
  assert.deepEqual(stageList(ctx.state).map((s) => [s.id, s.agent]), [['requirements', 'analyst'], ['requirements-review', 'requirements-checker'], ['stack', 'stack-advisor'], ['architecture', 'architect'], ['architecture-review', 'requirements-checker'], ['plan', 'planner'], ['plan-review', 'requirements-checker']]);
  assert.ok(stageList(ctx.state).every((s) => !('design' in s) && !('gate' in s) && !('set' in s)));
  activate(ctx, { env: env(root) }); claimCoordinator(ctx); const seen = []; await drive(ctx, { stage({ w }) { seen.push(w.stage); if (w.stage.endsWith('-review')) return clean; const D = { requirements: ['PRD.md', PRD], stack: ['TECH_STACK.md', '# Stack\n\nNode.js with node:test.\n'], architecture: ['ARCHITECTURE.md', '# Architecture\n\nTwo modules.\n'], plan: ['plan.json', JSON.stringify({ items: PLAN.items.map(({ screens, components, entities, dtos, endpoints, architecture, feature, layers, ...x }) => x) })] }[w.stage]; doc(root, ...D); return done(w, [D[0]]); } });
  assert.deepEqual(seen, ['requirements', 'requirements-review', 'stack', 'architecture', 'architecture-review', 'plan', 'plan-review']); assert.deepEqual(pending(ctx).map((a) => a.kind), ['scope']); assert.equal(fs.existsSync(path.join(root, '.devpilot', 'artifacts')), false);
  const compact = fresh(t, { compact: true, type: 'existing' }); assert.deepEqual(stageList(compact.ctx.state).map((s) => s.id), ['plan', 'plan-review']);
});

test('an existing project designs only the change: no stack stage, and the data model may be skipped', async (t) => {
  const { root, ctx } = fresh(t, { type: 'existing' }); assert.deepEqual(stageList(ctx.state).map((s) => s.id), ['discovery', 'requirements', 'requirements-review', 'ux-design', 'ux-review', 'architecture', 'data-model', 'architecture-review', 'plan', 'plan-review']);
  const seen = []; const packets = {}; const roles = planner(root, { discovery: ({ w }) => { doc(root, 'EXISTING.md', '# What exists\n\nOne module.\n'); return done(w, ['EXISTING.md']); }, 'data-model': () => ({ status: 'skipped', summary: 'This goal stores no new data' }), plan: ({ w }) => { doc(root, 'plan.json', { items: PLAN.items.map(({ entities, dtos, ...x }) => x) }); return done(w, ['plan.json']); } }, seen, packets);
  for (let i = 0; i < 3; i++) { await drive(ctx, roles); approveAll(ctx); } await drive(ctx, roles);
  assert.match(packets['ux-design'][0], /Design only the screens this goal adds or changes/); assert.match(packets.architecture[0], /Describe only the change/); assert.equal(ctx.state.stages['data-model'].status, 'skipped'); assert.ok(seen.includes('plan'));
});

test('the stored versions are served only as listed, unchanged and inside their folder', (t) => {
  const { root } = fresh(t); ui(root); const { version } = snapshotArtifact(root, 'ui-design'); assert.equal(snapshotArtifact(root, 'ui-design').created, false, 'the same content is not a new version');
  assert.equal(artifactFile(root, 'ui-design', version.v, 'screens.json'), path.join(root, '.devpilot', 'artifacts', 'ui-design', 'v1', 'screens.json'));
  for (const [id, v, rel, re] of [['ui-design', 1, 'notes.txt', /not a file/], ['ui-design', 1, '../../../config.json', /not a file/], ['ui-design', 1, 'prototype/../screens.json', /not a file/], ['ui-design', 9, 'screens.json', /no version 9/], ['other', 1, 'x', /no artifact/], ['__proto__', 1, 'x', /no artifact/]]) assert.throws(() => artifactFile(root, id, v, rel), re, rel);
  fs.appendFileSync(path.join(root, '.devpilot', 'artifacts', 'ui-design', 'v1', 'screens.json'), ' '); assert.throws(() => artifactFile(root, 'ui-design', 1, 'screens.json'), /changed after it was recorded/);
});

test('only the user, by typing, answers a design approval: not a dialog, the dashboard or an agent', async (t) => {
  const { root, ctx } = fresh(t); await drive(ctx, planner(root)); const a = pending(ctx)[0]; assert.equal(a.kind, 'design');
  for (const source of ['user-question', 'dashboard', 'agent', 'webview']) assert.throws(() => answer(ctx, a.id, 'approved', '', source), /NOT_USER_INPUT|approved only by typing|Only the user/, source);
  const q = `Approve ${a.id}: ${a.title}?`; const r = hook('post-tool', { cwd: root, session_id: 's1', tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [q]: 'Approve' } } });
  assert.equal(ctx.state.approvals[a.id].status, 'pending'); assert.match(r.hookSpecificOutput.additionalContext, /typing/);
  answer(ctx, a.id, 'approved'); assert.equal(ctx.state.approvals[a.id].status, 'approved');
});

test('a design stage whose agent was lost starts again, and bad design files go back to the agent', async (t) => {
  const { root, ctx } = fresh(t); const roles = planner(root); await drive(ctx, roles); approveAll(ctx);
  const w = (await advance(ctx)).started[0]; assert.equal(w.stage, 'ux-design'); ctx.store.transact((d, emit) => interruptSession(ctx, d, emit)); assert.equal(ctx.state.stages['ux-design'].status, 'pending');
  const { finish, launch } = await import('./helpers.mjs'); const w2 = (await advance(ctx)).started.find((x) => x.stage === 'ux-design'); const id = launch(ctx, w2);
  ui(root, { screens: [{ ...SCREENS.screens[0], components: ['C-7'], requirements: ['FR-9'] }] }); write(root, '.devpilot/docs/design/prototype/index.html', '<script src="https://cdn.example.invalid/x.js"></script>');
  const r = finish(ctx, w2, id, done(w2, ['design/screens.json'])); assert.equal(r.accepted, false); for (const re of [/C-7/, /FR-9/, /banner/, /data-screen="S-1"/, /self-contained/]) assert.match(r.reason, re);
  assert.equal(fs.existsSync(path.join(root, '.devpilot', 'artifacts', 'ui-design')), false, 'nothing is versioned before it is valid');
});

// ---- review findings 1, 2, 3 and 8 ----
/** A design-first project whose three design gates are approved and whose scope approval is pending. */
async function planned(t) {
  const { root, ctx } = fresh(t); const roles = planner(root);
  for (let i = 0; i < 3; i++) { await drive(ctx, roles); approveAll(ctx); }
  await drive(ctx, roles); assert.deepEqual(pending(ctx).map((a) => a.kind), ['scope']); return { root, ctx, roles };
}
const changeScreens = (root) => write(root, '.devpilot/docs/design/screens.json', JSON.stringify({ screens: [{ ...SCREENS.screens[0], title: 'My leave' }, SCREENS.screens[1]] }));

test('turning design first off needs a new scope approval and never releases tasks of a design that is not approved (review finding 1)', async (t) => {
  const { root, ctx } = await planned(t); approveAll(ctx);
  assert.equal(scopeApproval(ctx).current.length, 1); assert.equal(approvalCheck(ctx)(ctx.state.items.T2), true);
  changeScreens(root); await advance(ctx); const v2 = pending(ctx).find((a) => a.kind === 'design'); assert.match(v2.title, /UI\/UX design \(version 2\)/); assert.equal(approvalCheck(ctx)(ctx.state.items.T2), false);
  // What "devpilot config set design.firstEnabled false" does.
  const raw = JSON.parse(read(root, '.devpilot/config.json')); raw.design = { ...raw.design, firstEnabled: false }; saveConfig(root, raw); assert.equal(ctx.config.design.firstEnabled, false);
  assert.equal(scopeApproval(ctx).current.length, 0, 'the scope approval is out of date: the design settings were part of it');
  // Even with the scope approved again under the new setting, the tasks of the changed design wait for the design approval.
  ctx.store.transact((d, emit) => requestScopeApproval(ctx, d, emit)); const scope = pending(ctx).find((a) => a.kind === 'scope'); answer(ctx, scope.id, 'approved');
  assert.equal(scopeApproval(ctx).current.length, 1);
  for (const id of ['T1', 'T2']) assert.equal(approvalCheck(ctx)(ctx.state.items[id]), false, id);
  assert.deepEqual((await advance(ctx)).started.filter((w) => w.item), [], 'no builder starts');
  // The gates still follow the files with the setting off: approving the design releases the tasks.
  answer(ctx, v2.id, 'approved'); assert.equal(approvalCheck(ctx)(ctx.state.items.T2), true);
});

test('a design version recorded by a pass that was rolled back is still asked, and the overview names the versions a request is about (review finding 2)', async (t) => {
  const { root, ctx } = await planned(t); approveAll(ctx); const before = ctx.state.stages['ux-review'].approval;
  changeScreens(root);
  assert.throws(() => ctx.store.transact((d, emit) => { designGates(ctx, d, emit); throw new Error('rolled back'); }), /rolled back/);
  const ui = readManifest(root).artifacts['ui-design']; assert.equal(ui.current, 2); assert.equal(ui.versions[1].status, 'awaiting-approval', 'the manifest is ahead of the state');
  assert.equal(ctx.state.approvals[ui.versions[1].approval], undefined, 'the request it names was rolled back'); assert.equal(ctx.state.stages['ux-review'].approval, before);
  await advance(ctx);
  const again = pending(ctx).find((a) => a.kind === 'design'); assert.ok(again, 'the changed design is asked although no new version was made in this pass');
  assert.match(again.title, /version 2/); assert.deepEqual(again.items.artifacts, { 'ui-design': 2 }); assert.equal(readManifest(root).artifacts['ui-design'].versions[1].approval, again.id);
  assert.equal(approvalCheck(ctx)(ctx.state.items.T2), false); assert.equal(ctx.state.approvals[before].status, 'approved');
  // The overview says which versions a design request is about, so the views offer its answer only beside them.
  const o = overview(ctx); assert.deepEqual(o.approvals.find((a) => a.id === again.id).items, { gate: 'design', artifacts: { 'ui-design': 2 } });
  assert.ok(o.approvals.filter((a) => a.kind !== 'design').every((a) => !('items' in a)));
  const page = fs.readFileSync(path.join(ROOT, 'src', 'dashboard', 'page.html'), 'utf8'); assert.match(page, /x\.kind === 'design' && x\.items\?\.artifacts/); assert.match(page, /x\.items\.artifacts\[id\] === v\.v/);
  // Nothing more is asked once the state and the manifest agree.
  await advance(ctx); assert.equal(pending(ctx).filter((a) => a.kind === 'design').length, 1);
});

test('recorded design files changed outside DevPilot hold the tasks, raise a blocker and are never handed out or approved again (review finding 3)', async (t) => {
  const { root, ctx } = await planned(t); approveAll(ctx);
  const file = path.join(root, '.devpilot', 'artifacts', 'ui-design', 'v1', 'prototype', 'index.html'); const original = fs.readFileSync(file);
  fs.writeFileSync(file, '<script>fetch("https://x.invalid")</script>');
  const refs = designReferences(root, ctx.state.items, ctx.state.items.T1);
  assert.match(refs, /UI\/UX design, version 1: NOT USABLE\. prototype\/index\.html is changed/); assert.ok(!refs.includes(path.join('ui-design', 'v1')), 'no path of the changed version'); assert.ok(refs.includes(path.join(root, '.devpilot', 'artifacts', 'data', 'v1')), 'the unchanged data model is still named');
  const r = await advance(ctx); assert.deepEqual(r.started.filter((w) => w.item), [], 'no builder works from the changed files');
  const b = openBlockers(ctx.state).find((x) => /changed outside DevPilot/.test(x.title)); assert.ok(b); assert.match(b.title, /ui-design v1 prototype\/index\.html \(changed\)/);
  assert.equal(approvalCheck(ctx)(ctx.state.items.T1), false); assert.deepEqual(pending(ctx).filter((a) => a.kind === 'design'), [], 'nothing is asked or approved again on its own');
  assert.equal(ctx.state.approvals[ctx.state.stages['ux-review'].approval].status, 'approved');
  fs.writeFileSync(file, original); const r2 = await advance(ctx);
  assert.equal(ctx.state.blockers[b.id].status, 'resolved'); assert.ok(r2.started.some((w) => w.item === 'T1'), 'with the files as recorded the work goes on');
  // The shell guard keeps everyone, the coordinator too, from writing there; looking is fine.
  for (const c of ['echo x > .devpilot/artifacts/ui-design/v1/screens.json', 'cp evil.html .devpilot/artifacts/ui-design/v1/prototype/index.html', 'cd .devpilot/artifacts && rm -rf ui-design', 'cd .devpilot && sed -i s/a/b/ artifacts/manifest.json']) { assert.equal(reachesState(c, root, root, 0, false), true, c); assert.equal(reachesState(c, root, root, 0, true), true, c); }
  for (const c of ['cat .devpilot/artifacts/ui-design/v1/screens.json', 'ls .devpilot/artifacts']) assert.equal(reachesState(c, root, root, 0, false), false, c);
});

test('a design history that its index does not list stops with a blocker and is never deleted (review finding 8)', async (t) => {
  const { root, ctx } = await planned(t); approveAll(ctx);
  const v1 = path.join(root, '.devpilot', 'artifacts', 'ui-design', 'v1', 'screens.json'); const kept = fs.readFileSync(v1, 'utf8');
  fs.rmSync(path.join(root, '.devpilot', 'artifacts', 'manifest.json')); changeScreens(root);
  const r = await advance(ctx);
  assert.ok(openBlockers(ctx.state).some((x) => /history and its index disagree/.test(x.title)), JSON.stringify(openBlockers(ctx.state).map((x) => x.title)));
  assert.equal(fs.readFileSync(v1, 'utf8'), kept, 'the recorded version is untouched'); assert.deepEqual(versionFolders(root, 'ui-design'), [1]);
  assert.deepEqual(r.started.filter((w) => ['T1', 'T2'].includes(w.item)), [], 'the tasks of that design wait');
});
