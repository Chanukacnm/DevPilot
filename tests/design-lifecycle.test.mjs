import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { approveAll, drive, finish, git, launch, read, tempDir, write } from './helpers.mjs';
import { initProject, nextStage, readyStages, stageList } from '../src/lib/bootstrap.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { designOverview, readManifest, snapshotArtifact, staleArtifacts } from '../src/lib/artifacts.mjs';
import { deploymentErrors, designSystemReport, prdReport } from '../src/lib/design-checks.mjs';
import { activate } from '../src/lib/activation.mjs';
import { advance } from '../src/lib/engine.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { interruptSession } from '../src/lib/workers.mjs';
import { normaliseConfig } from '../src/lib/config.mjs';

const env = (root) => ({ CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') });
function fresh(t, { design = {}, settings = {}, ...init } = {}) {
  const root = tempDir(t); initProject(root, { name: 'Leave desk', idea: 'Staff request leave and managers approve it', settings: { capabilities: { enabled: false }, design: { firstEnabled: true, ...design }, ...settings }, design: true, ...init });
  git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid');
  const ctx = createContext(root, { session: 's1' }); activate(ctx, { env: env(root) }); claimCoordinator(ctx); return { root, ctx };
}
const deps = (t, extra = {}) => fresh(t, { ...extra, design: { lifecycle: 'dependencies', ...extra.design } });
const doc = (root, name, x) => write(root, `.devpilot/docs/${name}`, typeof x === 'string' ? x : JSON.stringify(x, null, 2));

const PRD = ['# Leave desk', '## Objectives', 'Staff request leave and managers decide quickly.', '## Users and roles', '- Staff and managers.', '## Functional requirements', '- FR-1: Staff can request leave with a start and end date.', '- FR-2: Managers can approve or reject a request.',
  '## Non-functional requirements', '- NFR-1: A page answers within one second.', '## User stories', 'As staff I request leave so that my manager knows.', '## Business rules', 'A request ends on or after its start.', '## Acceptance criteria', 'A request that ends before it starts is refused.',
  '## Security and privacy', '- SEC-1: Only the manager of a person sees the reason for leave.', '## Data', 'Leave requests with dates and a reason.', '## Integrations', 'Not applicable: the product talks to no other system.', '## Constraints', 'Runs on Node.js.',
  '## Assumptions', 'One manager per person.', '## Open decisions', 'None at the moment.', '## Exclusions', 'Payroll is out of scope.', ''].join('\n\n');
const THIN_PRD = '# Leave desk\n\n## Functional requirements\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n\n## Security and privacy\n\n- SEC-1: Only the manager of a person must see the reason for leave.\n';
const SCREENS = { screens: [{ id: 'S-1', title: 'My requests', route: '/leave', roles: ['staff'], states: ['loading', 'empty', 'error', 'success'], components: ['C-1'], requirements: ['FR-1', 'NFR-1'] }, { id: 'S-2', title: 'Team requests', route: '/team', roles: ['manager'], states: ['loading', 'success'], components: ['C-1'], requirements: ['FR-2', 'SEC-1'] }] };
const COMPONENTS = { components: [{ id: 'C-1', name: 'Request form', variants: ['default'], states: ['default', 'focus', 'disabled', 'error'] }] };
const TOKENS = { tokens: { color: { light: { bg: '#ffffff' }, dark: { bg: '#111111' } }, typography: { body: '16px' }, spacing: { s: 4 }, icons: { set: 'inline' }, layout: { breakpoints: { mobile: 390, tablet: 834, desktop: 1280 } }, interaction: { focus: 'outline' } } };
const PROTOTYPE = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Leave</title><style>@media (max-width: 834px) { main { padding: 4px } } @media (prefers-color-scheme: dark) { body { background: #111 } }</style></head><body>
<div class="banner">Prototype with made-up data. Nothing here is saved.</div><nav><a href="#screen=S-1">Mine</a> <a href="#screen=S-2">Team</a></nav>
<main data-screen="S-1"><div data-state="loading">Loading</div><div data-state="empty">None yet</div><div data-state="error">Could not load</div><div data-state="success">Saved</div>
<form><label for="start">Start</label><input id="start" required aria-invalid="false"><p data-form-state="required">Required</p><p data-form-state="invalid">Not a date</p><p data-form-state="valid">Fine</p><p data-form-state="submitting">Sending</p><p data-form-state="failed">Not sent</p><button type="submit">Send</button></form><img src="data:image/png;base64,AA==" alt="Logo"></main>
<main data-screen="S-2" hidden>Team</main><script>addEventListener('hashchange', () => { const p = new URLSearchParams(location.hash.slice(1)); document.body.dataset.theme = p.get('theme') || ''; });</script></body></html>
`;
const MODELS = { entities: [{ id: 'E-1', name: 'LeaveRequest', fields: [{ name: 'id', type: 'uuid', key: 'primary', required: true }], relations: [], requirements: ['FR-1'] }], dtos: [{ id: 'D-1', name: 'LeaveRequestInput', entities: ['E-1'], fields: [{ name: 'start', type: 'date', required: true }] }] };
const OPENAPI = { openapi: '3.0.3', info: { title: 'Leave', version: '1' }, paths: { '/leave': { get: { operationId: 'API-1' }, post: { operationId: 'API-2' } } } };
const DEPLOY = { environments: [{ name: 'staging', purpose: 'Checks before release' }, { name: 'production' }], topology: [{ name: 'web', kind: 'service', environments: ['staging', 'production'], connectsTo: ['database', 'external:mail'] }, { name: 'database', kind: 'database', environments: ['staging', 'production'] }], configuration: [{ name: 'DATABASE_URL', secret: true, environments: ['staging', 'production'], purpose: 'Where the data is' }], rollout: { strategy: 'staging first', steps: ['Deploy to staging', 'Promote to production'] }, rollback: { when: 'Errors rise after a release', steps: ['Deploy the previous release'] } };
const DEPLOY_NOTES = '# Deployment\n\nStaging first, then production. DATABASE_URL is set per environment by the operators. Roll back by deploying the previous release.\n';
const PLAN = { objective: 'Leave desk', items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, { id: 'F1', kind: 'story', parent: 'E1', title: 'Request leave', feature: true, layers: ['ui', 'api', 'data'] },
  { id: 'T1', kind: 'task', parent: 'F1', title: 'Requests', requirements: ['FR-1', 'NFR-1', 'REQ-003', 'REQ-005'], screens: ['S-1'], components: ['C-1'], entities: ['E-1'], dtos: ['D-1'], endpoints: ['API-1', 'API-2'], architecture: ['AC-1'], files: ['src/t1.mjs', 'tests/t1.test.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['Dates are checked'] },
  { id: 'T2', kind: 'task', parent: 'E1', title: 'Approval', requirements: ['FR-2', 'SEC-1'], screens: ['S-2'], dependsOn: ['T1'], files: ['src/t2.mjs', 'tests/t2.test.mjs'], tests: ['tests/t2.test.mjs'], acceptance: ['Only the manager decides'] }] };
const FILES = {
  requirements: [['PRD.md', PRD]], 'ux-design': [['design/screens.json', SCREENS], ['design/components.json', COMPONENTS], ['design/tokens.json', TOKENS], ['design/prototype/index.html', PROTOTYPE]],
  stack: [['TECH_STACK.md', '# Stack\n\nNode.js with node:test.\n']], architecture: [['ARCHITECTURE.md', '# Architecture\n\n- AC-1: Leave module in src.\n'], ['diagrams/context.mmd', 'flowchart LR\n  user --> app\n']],
  database: [['DATABASE_DESIGN.md', '# Database\n\nOne table of leave requests.\n'], ['er.mmd', 'erDiagram\n  LEAVE_REQUEST {\n    uuid id\n  }\n']], 'domain-model': [['models.json', MODELS]],
  'data-model': [['DATABASE_DESIGN.md', '# Data\n\nOne table of leave requests.\n'], ['models.json', MODELS], ['er.mmd', 'erDiagram\n  LEAVE_REQUEST {\n    uuid id\n  }\n']],
  'api-design': [['API_CONTRACTS.md', '# API\n\n- API-1: list requests.\n- API-2: create a request.\n'], ['api/openapi.json', OPENAPI]], deployment: [['deployment/deployment.json', DEPLOY], ['deployment/DEPLOYMENT.md', DEPLOY_NOTES]], plan: [['plan.json', PLAN]],
};
const clean = { status: 'completed', summary: 'clean', verdict: 'pass', findings: [] };
/** One scripted agent for every stage; `hooks` replaces what a stage does. */
const agent = (root, hooks = {}, seen = [], packets = {}) => ({ stage({ w }) {
  seen.push(w.stage); (packets[w.stage] ??= []).push(read(root, w.packet));
  if (hooks[w.stage]) { const r = hooks[w.stage]({ w }); if (r) return r; }
  if (w.stage.endsWith('-review')) return clean;
  const files = FILES[w.stage]; if (!files) throw new Error(`no script for ${w.stage}`); for (const [f, x] of files) doc(root, f, x);
  return { status: 'completed', summary: `${w.stage} written`, documents: [`.devpilot/docs/${files[0][0]}`], ...(w.stage === 'requirements' ? { interface: { kind: 'ui', reason: 'Staff and managers use screens' } } : {}), ...(w.stage === 'stack' ? { tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } } : {}) };
} });
const pending = (ctx) => Object.values(ctx.state.approvals).filter((a) => a.status === 'pending');
const status = (ctx, ...ids) => ids.map((id) => ctx.state.stages[id].status);
const started = (r) => r.started.map((w) => w.stage).filter(Boolean);
/** Start one stage by hand and hand in a result. */
async function runOne(ctx, stage, result) { const w = (await advance(ctx)).started.find((x) => x.stage === stage); assert.ok(w, `${stage} starts`); return { w, r: finish(ctx, w, launch(ctx, w), result) }; }

test('the dependency lifecycle has separate database, domain and models, API and deployment stages; the sequential one is unchanged', (t) => {
  const { ctx } = deps(t);
  assert.deepEqual(stageList(ctx.state).map((s) => s.id), ['requirements', 'requirements-review', 'ux-design', 'ux-review', 'stack', 'architecture', 'database', 'domain-model', 'api-design', 'deployment', 'architecture-review', 'plan', 'plan-review']);
  assert.deepEqual(ctx.state.stages['api-design'].needs, ['domain-model']); assert.deepEqual(ctx.state.stages['architecture-review'].needs, ['ux-review', 'architecture', 'database', 'domain-model', 'api-design', 'deployment']);
  assert.deepEqual(['database', 'domain-model', 'api-design', 'deployment'].map((s) => ctx.state.stages[s].agent), ['data-architect', 'data-architect', 'architect', 'architect']);
  const existing = deps(t, { type: 'existing' }).ctx; assert.deepEqual(existing.state.stages.requirements.needs, ['discovery']); assert.deepEqual(existing.state.stages.architecture.needs, ['requirements-review'], 'a stage the project does not have is not waited for');
  const seq = fresh(t).ctx; assert.ok(stageList(seq.state).every((s) => !('needs' in s))); assert.ok(stageList(seq.state).some((s) => s.id === 'data-model'));
  assert.deepEqual(normaliseConfig({ schema: 1 }).design, { firstEnabled: false, gates: ['requirements', 'design', 'architecture'], interface: 'auto' }, 'no new default is added to existing configurations');
  assert.throws(() => normaliseConfig({ schema: 1, design: { lifecycle: 'parallel' } }), /lifecycle/);
});

test('independent design stages run at the same time, a stage waits for what it depends on and its gate, and none is passed over', async (t) => {
  const { root, ctx } = deps(t); const seen = []; const packets = {}; const roles = agent(root, {}, seen, packets);
  await drive(ctx, roles); assert.deepEqual(seen, ['requirements', 'requirements-review']); assert.equal(pending(ctx)[0].kind, 'design');
  assert.deepEqual(readyStages(ctx.state), [], 'nothing starts before the requirements are approved'); approveAll(ctx);
  // Once the requirements are approved, the UI design and the stack are independent and start together.
  const first = await advance(ctx); assert.deepEqual(started(first), ['ux-design', 'stack']);
  assert.deepEqual(status(ctx, 'architecture', 'database', 'architecture-review', 'plan'), ['pending', 'pending', 'pending', 'pending'], 'stages that depend on running ones wait');
  await drive(ctx, roles);
  // The architecture work went on beside the UI design. The architecture review waits for the design gate.
  assert.deepEqual(status(ctx, 'ux-review', 'architecture', 'database', 'domain-model', 'api-design', 'deployment'), ['done', 'done', 'done', 'done', 'done', 'done']);
  assert.equal(ctx.state.stages['architecture-review'].status, 'pending'); assert.ok(!seen.includes('architecture-review')); assert.equal(nextStage(ctx.state), null);
  assert.ok(seen.indexOf('database') < seen.indexOf('domain-model') && seen.indexOf('domain-model') < seen.indexOf('api-design'), 'database, then domain and models, then API');
  assert.equal(pending(ctx).length, 1); assert.match(pending(ctx)[0].title, /UI\/UX design/);
  approveAll(ctx); await drive(ctx, roles); assert.equal(seen.at(-1), 'architecture-review'); const arch = pending(ctx)[0]; assert.match(arch.title, /architecture and data model/);
  assert.deepEqual(Object.keys(arch.items.artifacts).sort(), ['api', 'architecture', 'data', 'deployment'], 'the deployment design is approved with the architecture');
  approveAll(ctx); await drive(ctx, roles); assert.deepEqual(seen.slice(-2), ['plan', 'plan-review']); assert.equal(pending(ctx)[0].kind, 'scope');
  // No stage was skipped or left out: every stage ran once and is done.
  assert.deepEqual([...new Set(seen)].sort(), stageList(ctx.state).map((s) => s.id).sort()); assert.ok(stageList(ctx.state).every((s) => s.status === 'done'));
  const m = readManifest(root); assert.deepEqual(m.artifacts.data.versions.map((v) => v.ids.entities), [[], ['E-1']], 'the database and then the models made versions of the data model');
  assert.match(packets['domain-model'][0], /models\.json/); assert.match(packets['api-design'][0], /API_CONTRACTS\.md/); assert.match(packets.deployment[0], /never write a value/); assert.match(packets.architecture[0], /stage of their own/);
});

test('only the existing skip rules skip a stage, and a worker limit of one runs one stage at a time', async (t) => {
  const { root, ctx } = deps(t, { settings: { concurrency: { maxWorkers: 1, reviewers: 1 } } }); const roles = agent(root);
  await drive(ctx, roles); approveAll(ctx);
  const r = await advance(ctx); assert.deepEqual(started(r), ['ux-design']); assert.equal(ctx.state.stages.stack.status, 'pending'); assert.deepEqual(readyStages(ctx.state).map((s) => s.id), ['stack'], 'ready, but no worker is free');
  const a = deps(t); await drive(a.ctx, agent(a.root)); approveAll(a.ctx);
  await assert.rejects(drive(a.ctx, agent(a.root, { 'api-design': () => ({ status: 'skipped', summary: 'No API' }) })), /Only the UI\/UX design and data model/);
  assert.equal(a.ctx.state.stages['api-design'].status, 'running'); assert.equal(a.ctx.state.stages['architecture-review'].status, 'pending');
  // The database may be skipped, as the data model may: the stages after it still run.
  const b = deps(t); await drive(b.ctx, agent(b.root)); approveAll(b.ctx); const seen = [];
  await drive(b.ctx, agent(b.root, { database: () => ({ status: 'skipped', summary: 'Nothing is stored' }) }, seen));
  assert.equal(b.ctx.state.stages.database.status, 'skipped'); assert.equal(b.ctx.state.stages.database.skippedBy, 'agent'); assert.ok(seen.includes('domain-model') && seen.includes('api-design'));
});

test('a stage left running by a lost agent starts again, also when several run at once', async (t) => {
  const { root, ctx } = deps(t); const roles = agent(root); await drive(ctx, roles); approveAll(ctx);
  const r = await advance(ctx); assert.deepEqual(started(r), ['ux-design', 'stack']);
  // The session that started them ended: both are put back and start again.
  ctx.store.transact((d, emit) => interruptSession(ctx, d, emit)); assert.deepEqual(status(ctx, 'ux-design', 'stack'), ['pending', 'pending']); assert.deepEqual([ctx.state.stages['ux-design'].attempts, ctx.state.stages.stack.attempts], [1, 1]);
  const again = await advance(ctx); assert.deepEqual(started(again), ['ux-design', 'stack']);
  // A crash left a stage marked running while its agent's record had ended.
  const w = again.started.find((x) => x.stage === 'stack'); ctx.store.transact((d) => { d.workers[w.id].status = 'finished'; });
  const third = await advance(ctx); assert.equal(ctx.state.stages.stack.status, 'running'); assert.notEqual(ctx.state.stages.stack.worker, w.id); assert.equal(ctx.state.stages.stack.attempts, 2); assert.ok(started(third).includes('stack'));
  const lost = ctx.state.stages['ux-design'].worker; ctx.store.transact((d) => { delete d.workers[lost]; });
  await advance(ctx); assert.notEqual(ctx.state.stages['ux-design'].worker, lost); assert.equal(ctx.state.stages['ux-design'].status, 'running');
  await drive(ctx, roles); assert.equal(ctx.state.stages['ux-review'].status, 'done');
});

test('a rejected UI design is revised without throwing away the independent architecture work, and what was built on it is marked stale', async (t) => {
  const { root, ctx } = deps(t); const seen = []; const packets = {}; let n = 0;
  const roles = agent(root, { 'ux-design': () => { for (const [f, x] of FILES['ux-design']) doc(root, f, x); if (n++) doc(root, 'design/screens.json', { screens: [{ ...SCREENS.screens[0], title: 'My leave' }, SCREENS.screens[1]] }); return { status: 'completed', summary: 'ui', documents: ['.devpilot/docs/design/screens.json'] }; } }, seen, packets);
  await drive(ctx, roles); approveAll(ctx); await drive(ctx, roles); const a = pending(ctx)[0]; assert.match(a.title, /UI\/UX design \(version 1\)/);
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'rejected', { source: 'user-prompt', text: `reject ${a.id} Call it my leave`, note: 'Call it my leave' }));
  assert.deepEqual(started(await advance(ctx)), ['ux-design']);
  assert.deepEqual(status(ctx, 'ux-design', 'ux-review', 'architecture', 'database', 'deployment', 'architecture-review'), ['running', 'pending', 'done', 'done', 'done', 'pending']);
  const from = seen.length; await drive(ctx, roles); assert.deepEqual(seen.slice(from), ['ux-design', 'ux-review'], 'only the design and its review run again');
  const m = readManifest(root); assert.equal(m.artifacts['ui-design'].current, 2);
  const arch = m.artifacts.architecture.versions.at(-1); assert.deepEqual(arch.dependsOn, [{ id: 'requirements', v: 1 }, { id: 'ui-design', v: 1 }]);
  assert.deepEqual(staleArtifacts(m).map((x) => [x.id, x.stale.id, x.stale.v, x.stale.via ?? null]).sort(), [['api', 'ui-design', 2, null], ['architecture', 'ui-design', 2, null], ['data', 'ui-design', 2, null], ['deployment', 'ui-design', 2, 'architecture']], 'directly, or through what it is built on');
  approveAll(ctx); await drive(ctx, roles); assert.match(packets['architecture-review'][0], /Built on an older version:[\s\S]*Architecture v1 was made before UI\/UX design v2/);
  assert.equal(designOverview(ctx).artifacts.find((x) => x.id === 'architecture').stale.id, 'ui-design');
});

test('artifact versions record what they were built on; a new version of a dependency marks its dependants stale, and old manifests still read', (t) => {
  const { root, ctx } = fresh(t); const at = Date.parse('2026-01-01T00:00:00Z');
  doc(root, 'PRD.md', PRD); snapshotArtifact(root, 'requirements', { at }); for (const [f, x] of FILES['ux-design']) doc(root, f, x); snapshotArtifact(root, 'ui-design', { at });
  for (const [f, x] of FILES.architecture) doc(root, f, x); snapshotArtifact(root, 'architecture', { at }); doc(root, 'models.json', MODELS); doc(root, 'er.mmd', 'erDiagram\n'); snapshotArtifact(root, 'data', { at });
  let m = readManifest(root); assert.deepEqual(m.artifacts['ui-design'].versions[0].dependsOn, [{ id: 'requirements', v: 1 }]); assert.deepEqual(m.artifacts.data.versions[0].dependsOn, [{ id: 'requirements', v: 1 }, { id: 'ui-design', v: 1 }, { id: 'architecture', v: 1 }]);
  assert.deepEqual(staleArtifacts(m), []);
  // A new architecture: the data model built on version 1 is stale; the UI design does not depend on it and is not.
  doc(root, 'ARCHITECTURE.md', '# Architecture\n\n- AC-1: Leave module in src.\n- AC-2: Mail module.\n'); snapshotArtifact(root, 'architecture', { at });
  m = readManifest(root); assert.deepEqual(staleArtifacts(m).map((x) => [x.id, x.stale.id, x.stale.v]), [['data', 'architecture', 2]]); assert.equal(m.artifacts.data.versions[0].status, 'draft', 'a status is not changed');
  // A new PRD reaches everything, directly or through what it is built on.
  doc(root, 'PRD.md', `${PRD}\n- FR-3: Staff can cancel a request.\n`); snapshotArtifact(root, 'requirements', { at }); m = readManifest(root);
  assert.deepEqual(staleArtifacts(m).map((x) => [x.id, x.stale.id, x.stale.v]).sort(), [['architecture', 'requirements', 2], ['data', 'requirements', 2], ['ui-design', 'requirements', 2]]);
  // Building the UI design again on the new PRD gives a version without the flag.
  doc(root, 'design/screens.json', { screens: [...SCREENS.screens, { ...SCREENS.screens[0], id: 'S-3', title: 'Cancel', route: '/cancel' }] }); snapshotArtifact(root, 'ui-design', { at });
  m = readManifest(root); assert.equal(m.artifacts['ui-design'].versions.at(-1).stale, undefined); assert.deepEqual(m.artifacts['ui-design'].versions.at(-1).dependsOn, [{ id: 'requirements', v: 2 }]);
  // A manifest written before dependencies were kept: no dependsOn anywhere. It is read and shown as it is.
  const old = readManifest(root); for (const a of Object.values(old.artifacts)) for (const v of a.versions) { delete v.dependsOn; delete v.stale; }
  fs.writeFileSync(path.join(root, '.devpilot', 'artifacts', 'manifest.json'), JSON.stringify(old)); const o = designOverview(ctx);
  assert.ok(o.artifacts.every((a) => a.stale === null && a.versions.every((v) => Array.isArray(v.dependsOn) && v.dependsOn.length === 0)));
  doc(root, 'PRD.md', `${PRD}\n- FR-4: Managers see a calendar.\n`); snapshotArtifact(root, 'requirements', { at }); assert.deepEqual(staleArtifacts(readManifest(root)), [], 'nothing recorded, nothing marked');
});

test('PRD sections: every section, "Not applicable" with a reason, and the amendment form of an existing project', () => {
  assert.deepEqual(prdReport(PRD).problems, []); assert.equal(prdReport(PRD).form, 'full'); assert.ok(prdReport(PRD).passed.includes('Integrations (not applicable, with a reason)'));
  const thin = prdReport(THIN_PRD).problems; for (const s of ['Objectives', 'Users and roles', 'Non-functional requirements', 'User stories', 'Business rules', 'Acceptance criteria', 'Data', 'Integrations', 'Constraints', 'Assumptions', 'Open decisions', 'Exclusions']) assert.ok(thin.includes(`The PRD has no "${s}" section`), s);
  assert.ok(!thin.some((p) => /"Functional requirements"|"Security and privacy"/.test(p)), 'a non-functional heading does not stand in for the functional one, and the other way round');
  assert.ok(prdReport(PRD.replace('Not applicable: the product talks to no other system.', 'Not applicable')).problems.includes('The "Integrations" section is marked "Not applicable" without a reason'));
  assert.ok(prdReport(PRD.replace('One manager per person.', '')).problems.includes('The "Assumptions" section of the PRD is empty'));
  assert.ok(prdReport(PRD.replace('## Non-functional requirements', '## Quality')).problems.includes('The PRD has no "Non-functional requirements" section'));
  const amendment = ['# PRD amendment: cancel a request', '## Objective of the change', 'Staff can take back a request.', '## Changes', '- FR-3: Staff can cancel a pending request.', '## Impact on what exists', 'The list of requests shows a cancel button.', '## Acceptance criteria', '- A cancelled request is gone from the manager view.', '## Security and privacy', 'Not applicable: no new data or permission.', '## Open decisions', 'None.', '## Exclusions', 'Cancelling an approved request.'].join('\n\n');
  assert.deepEqual(prdReport(amendment, { existing: true }), { ...prdReport(amendment, { existing: true }), form: 'amendment', problems: [] });
  assert.equal(prdReport(amendment).form, 'full', 'a new project writes the whole PRD'); assert.ok(prdReport(amendment).problems.length > 5);
  assert.ok(prdReport(amendment.replace('## Impact on what exists\n\nThe list of requests shows a cancel button.\n\n', ''), { existing: true }).problems.includes('The PRD has no "Impact on what exists" section'));
  assert.ok(prdReport('# T\n\n```\n## Objectives\n```\n').problems.includes('The PRD has no "Objectives" section'), 'a heading inside a code block is not a section');
});

test('missing PRD sections go to the review, or back to the analyst when the checks are enforced', async (t) => {
  const a = fresh(t); const packets = {}; await drive(a.ctx, agent(a.root, { requirements: () => { doc(a.root, 'PRD.md', THIN_PRD); return { status: 'completed', summary: 'PRD', documents: ['.devpilot/docs/PRD.md'] }; } }, [], packets));
  assert.equal(a.ctx.state.stages.requirements.status, 'done'); assert.ok(a.ctx.state.stages.requirements.checks.problems.includes('The PRD has no "User stories" section'));
  assert.match(packets['requirements-review'][0], /## Static checks by DevPilot[\s\S]*The PRD has no "Open decisions" section[\s\S]*Not checked:/);
  assert.ok(readManifest(a.root).artifacts.requirements.versions[0].checks.problems.length > 5, 'the report is kept with the version');
  const b = fresh(t, { design: { checks: 'enforce' } }); doc(b.root, 'PRD.md', THIN_PRD);
  const { r } = await runOne(b.ctx, 'requirements', { status: 'completed', summary: 'PRD', documents: ['.devpilot/docs/PRD.md'] });
  assert.equal(r.accepted, false); assert.match(r.reason, /The PRD has no "User stories" section/); assert.match(r.reason, /no "Exclusions" section/);
  doc(b.root, 'PRD.md', PRD); const w = Object.values(b.ctx.state.workers).find((x) => x.stage === 'requirements' && x.status === 'running');
  assert.equal(finish(b.ctx, w, w.agentId, { status: 'completed', summary: 'PRD', documents: ['.devpilot/docs/PRD.md'], interface: { kind: 'ui', reason: 'Screens' } }).accepted, true);
  assert.equal(b.ctx.state.stages.requirements.status, 'done'); assert.deepEqual(b.ctx.state.stages.requirements.checks.problems, []);
});

test('design system and prototype checks: tokens, component states, reachable screens, states, themes, breakpoints, forms and accessibility', async (t) => {
  const all = { screens: SCREENS.screens, components: COMPONENTS.components, tokens: TOKENS.tokens };
  const good = designSystemReport(all, PROTOTYPE); assert.deepEqual(good.problems, []); assert.ok(good.notChecked.some((x) => /not followed in a browser/.test(x))); assert.ok(good.notChecked.some((x) => /contrast/.test(x)));
  const thin = designSystemReport({ screens: SCREENS.screens, components: [{ id: 'C-1', name: 'List' }], tokens: { color: { light: { bg: '#fff' } } } }, '<!doctype html><div>Prototype with made-up data</div><main data-screen="S-1"><input id="q"><img src="data:image/png;base64,AA=="></main><main data-screen="S-2"></main>').problems;
  for (const re of [/no type tokens/, /no spacing tokens/, /no icons tokens/, /no layout tokens/, /no interactions tokens/, /no colours for the dark theme/, /no responsive breakpoints/, /C-1 lists no states/, /Nothing in the prototype leads to S-2/, /declared state "empty"/, /prefers-color-scheme/, /address fragment/, /viewport meta/, /width media query/, /language/, /"submitting" validation state/, /aria-invalid/, /1 field\(s\) of the prototype have no label/, /1 image\(s\) of the prototype have no alt text/]) assert.ok(thin.some((p) => re.test(p)), String(re));
  assert.ok(!thin.some((p) => /leads to S-1/.test(p)), 'the first screen is where the prototype opens');
  assert.equal(designSystemReport(all, PROTOTYPE.replace('<label for="start">Start</label><input id="start" required aria-invalid="false">', '<label>Start <input id="start" required aria-invalid="false"></label>')).problems.length, 0, 'a field inside its label is labelled');
  assert.ok(designSystemReport(all, PROTOTYPE.replace('Prototype with made-up data', 'Demo')).problems.some((p) => /banner/.test(p)));
  // Enforced, a thin design system goes back to the designer; reported, it is accepted and the review is told.
  const thinUi = (root) => () => { doc(root, 'design/screens.json', SCREENS); doc(root, 'design/components.json', { components: [{ id: 'C-1', name: 'List' }] }); doc(root, 'design/tokens.json', { tokens: { color: { light: {}, dark: {} } } }); doc(root, 'design/prototype/index.html', PROTOTYPE); return { status: 'completed', summary: 'ui', documents: ['.devpilot/docs/design/screens.json'] }; };
  const { root, ctx } = fresh(t, { design: { checks: 'enforce' } }); await drive(ctx, agent(root)); approveAll(ctx);
  await assert.rejects(drive(ctx, agent(root, { 'ux-design': thinUi(root) })), (e) => /tokens\.json has no icons tokens/.test(e.message) && /C-1 lists no states/.test(e.message));
  assert.equal(fs.existsSync(path.join(root, '.devpilot', 'artifacts', 'ui-design')), false, 'nothing is versioned before it is valid');
  const b = fresh(t); const packets = {}; await drive(b.ctx, agent(b.root)); approveAll(b.ctx); await drive(b.ctx, agent(b.root, { 'ux-design': thinUi(b.root) }, [], packets));
  assert.match(packets['ux-review'][0], /## Static checks by DevPilot[\s\S]*tokens\.json has no icons tokens/); assert.ok(designOverview(b.ctx).artifacts.find((x) => x.id === 'ui-design').checks.problems.length > 0);
});

test('the deployment design: names configuration without values, is checked, versioned and listed with the other artifacts', async (t) => {
  assert.deepEqual(deploymentErrors(DEPLOY, DEPLOY_NOTES), []);
  const bad = (change, notes = DEPLOY_NOTES) => { const x = structuredClone(DEPLOY); change(x); return deploymentErrors(x, notes).join('\n'); };
  assert.match(bad((x) => { x.configuration[0].value = 'postgres://fake'; }), /DATABASE_URL has a value/); assert.match(bad((x) => { x.configuration[0].default = 'x'; }), /has a default/);
  assert.match(bad((x) => { x.topology[0].environments.push('qa'); }), /runs in "qa", which is not an environment/); assert.match(bad((x) => { x.topology[0].connectsTo.push('cache'); }), /connects to "cache"/);
  assert.match(bad((x) => { x.environments.push({ name: 'staging' }); }), /"staging" is listed twice/); assert.match(bad((x) => { x.rollback.steps = []; }), /rollback/); assert.match(bad((x) => { delete x.rollout; }), /rollout/);
  assert.match(bad(() => {}, '# Deployment\n\nDATABASE_URL=postgres://fake-host/db\n'), /sets a value for DATABASE_URL/); assert.match(bad(() => {}, null), /DEPLOYMENT\.md was not written/); assert.match(deploymentErrors(null, DEPLOY_NOTES).join('\n'), /deployment\.json was not written/);
  // In the sequential lifecycle the architect may write it; a value in it sends the work back.
  const { root, ctx } = fresh(t); const roles = agent(root);
  const arch = () => { for (const [f, x] of FILES.architecture) doc(root, f, x); doc(root, 'deployment/deployment.json', { ...DEPLOY, configuration: [{ name: 'API_TOKEN', value: 'fake-value' }] }); doc(root, 'deployment/DEPLOYMENT.md', DEPLOY_NOTES); return { status: 'completed', summary: 'arch', documents: ['.devpilot/docs/ARCHITECTURE.md'] }; };
  for (let i = 0; i < 2; i++) { await drive(ctx, roles); approveAll(ctx); }
  await assert.rejects(drive(ctx, agent(root, { architecture: arch })), /API_TOKEN has a value/);
  doc(root, 'deployment/deployment.json', DEPLOY); const w = Object.values(ctx.state.workers).find((x) => x.stage === 'architecture' && x.status === 'running');
  assert.equal(finish(ctx, w, w.agentId, { status: 'completed', summary: 'arch', documents: ['.devpilot/docs/ARCHITECTURE.md'] }).accepted, true);
  await drive(ctx, roles); const a = pending(ctx)[0]; assert.ok('deployment' in a.items.artifacts);
  const o = designOverview(ctx).artifacts.find((x) => x.id === 'deployment'); assert.equal(o.kind, 'deployment'); assert.deepEqual(o.versions[0].files.map((f) => [f.path, f.type]).sort(), [['deployment/DEPLOYMENT.md', 'markdown'], ['deployment/deployment.json', 'json']]);
  assert.deepEqual(o.versions[0].dependsOn, [{ id: 'requirements', v: 1 }, { id: 'architecture', v: 1 }]);
  const page = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard', 'page.html'), 'utf8'); assert.match(page, /rows\(\['architecture', 'data', 'api', 'deployment'\]\)/);
});

test('"devpilot config set design.lifecycle" sets the stages again while planning has not begun, and only then', async (t) => {
  const { root, ctx } = fresh(t); const cli = (...a) => spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs'), ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
  assert.ok(stageList(ctx.state).some((s) => s.id === 'data-model'));
  const r = cli('config', 'set', 'design.lifecycle', 'dependencies'); assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(stageList(ctx.state).filter((s) => s.needs).length, 13); assert.ok(stageList(ctx.state).some((s) => s.id === 'api-design'));
  assert.notEqual(cli('config', 'set', 'design.lifecycle', 'parallel').status, 0, 'an unknown lifecycle is refused');
  await advance(ctx); assert.equal(ctx.state.stages.requirements.status, 'running');
  assert.equal(cli('config', 'set', 'design.lifecycle', 'sequential').status, 0); assert.ok(stageList(ctx.state).some((s) => s.id === 'api-design'), 'once planning began, the stages stay');
});

// WS-A2 T2, TS-3: a design asked again keeps the user's words when it is rejected before the next engine step.
test('TS-3: a design asked again and rejected with words before the next step is revised with those words', async (t) => {
  const { reaskApproval } = await import('../src/lib/approvals.mjs');
  const { root, ctx } = deps(t); const roles = agent(root);
  await drive(ctx, roles); approveAll(ctx); await drive(ctx, roles);
  const a = pending(ctx).find((x) => x.kind === 'design'); assert.ok(a, 'a design waits for the user');
  const b = ctx.store.transact((d, emit) => reaskApproval(ctx, d, emit, a.id));
  const stage = Object.values(ctx.state.stages).find((s) => s.id === a.items.stage); assert.equal(stage.approval, b.id, 'the stage names the request asked now');
  const m = readManifest(root); const [id, v] = Object.entries(a.items.artifacts)[0]; assert.equal(m.artifacts[id].versions.find((x) => x.v === v).approval, b.id, 'so does the design manifest');
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, b.id, 'rejected', { source: 'user-prompt', text: `reject ${b.id} Call it my leave`, note: 'Call it my leave' }));
  await advance(ctx);
  assert.ok(Object.values(ctx.state.stages).some((s) => /Call it my leave/.test(s.guidance ?? '')), 'a stage got the words');
  assert.ok(!pending(ctx).some((x) => x.kind === 'design' && x.binding === a.binding), 'the same design is not asked again unchanged');
});
