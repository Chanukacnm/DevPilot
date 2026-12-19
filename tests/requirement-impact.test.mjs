// One assessment of a changed requirement: the artifacts, tasks (done and pending), findings, tests, approvals to renew and
// pending delivery it reaches, with the unaffected work kept. Shown by "devpilot impact <requirement>" and recorded in the
// journal, also when requirements change during the work.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeProject, start, write } from './helpers.mjs';
import { snapshotArtifact } from '../src/lib/artifacts.mjs';
import { noteChangedRequirements } from '../src/lib/bootstrap.mjs';
import { recordRequirementImpact, requirementImpact, requirementImpactText } from '../src/lib/change-impact.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const doc = (root, name, v) => write(root, `.devpilot/docs/${name}`, typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const leaf = (id, extra) => ({ id, kind: 'task', title: `Build ${id}`, acceptance: [`${id} works`], ...extra });

function project(t) {
  const { root, ctx } = makeProject(t, { init: { design: true }, files: { 'src/leave/model.mjs': 'export const m = 1;\n' } });
  doc(root, 'PRD.md', '# Leave\n\n- FR-1: Staff can request leave.\n- FR-2: Staff see their requests.\n- FR-3: Requests can be exported.\n- SEC-1: Only staff see their own requests.\n');
  doc(root, 'design/screens.json', { screens: [{ id: 'S-1', title: 'Request leave', route: '/leave', roles: ['staff'], states: ['loading', 'error', 'success'], components: ['C-1'], requirements: ['FR-1'] }] });
  doc(root, 'design/components.json', { components: [{ id: 'C-1', name: 'Request form', variants: ['default'], endpoints: ['API-1'] }] }); doc(root, 'design/tokens.json', { tokens: {} }); doc(root, 'design/prototype/index.html', '<main data-screen="S-1">Prototype with made-up data</main>\n');
  doc(root, 'models.json', { entities: [{ id: 'E-1', name: 'LeaveRequest', fields: [{ name: 'id', type: 'uuid' }], requirements: ['FR-1'] }], dtos: [{ id: 'D-1', name: 'LeaveInput', entities: ['E-1'], fields: [{ name: 'start', type: 'date' }] }] });
  doc(root, 'api/openapi.json', { openapi: '3.0.3', info: { title: 'L', version: '1' }, paths: { '/leave': { post: { operationId: 'API-1', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/LeaveInput' } } } } } } }, components: { schemas: { LeaveInput: { type: 'object' } } } });
  doc(root, 'ARCHITECTURE.md', '# Architecture\n\n- AC-1: Leave service, serves API-1 and stores E-1.\n');
  for (const id of ['requirements', 'ui-design', 'data', 'api', 'architecture']) assert.ok(snapshotArtifact(root, id)?.created, id);
  start(ctx, [leaf('TD', { requirements: ['FR-1'], entities: ['E-1'], dtos: ['D-1'], files: ['src/leave/model.mjs'], tests: ['tests/model.test.mjs'] }), leaf('TA', { endpoints: ['API-1'], dependsOn: ['TD'], files: ['src/leave/api.mjs'], tests: ['tests/api.test.mjs'] }),
    leaf('TU', { screens: ['S-1'], components: ['C-1'], files: ['src/ui/screen.mjs'], tests: ['tests/ui.test.mjs'] }), leaf('TL', { requirements: ['FR-2', 'SEC-1'], files: ['src/list/list.mjs'], tests: ['tests/list.test.mjs'] })]);
  const at = new Date(0).toISOString();
  ctx.store.transact((d) => {
    Object.assign(d.items.TD, { verification: 'verified', delivery: 'queued' }); Object.assign(d.items.TU, { verification: 'verified' });
    d.findings['F-1'] = { id: 'F-1', item: 'TU', status: 'OPEN', severity: 'medium', title: 'Dates are not checked' }; d.findings['F-2'] = { id: 'F-2', item: 'TL', status: 'OPEN', severity: 'low', title: 'Unrelated' };
    d.findings['F-3'] = { id: 'F-3', item: 'TD', status: 'VERIFIED', severity: 'high', title: 'Fixed earlier' };
    d.approvals['A-90'] = { id: 'A-90', kind: 'design', status: 'approved', title: 'Approve the data model', items: { gate: 'data', artifacts: { data: 1 } }, requestedAt: at };
    d.approvals['A-91'] = { id: 'A-91', kind: 'task', status: 'approved', item: 'TL', title: 'Implement TL', requestedAt: at };
    d.prs['github:feature'] = { key: 'github:feature', route: 'main', state: 'open', items: ['TD'], url: 'https://example.invalid/pr/1', commits: [] };
  });
  return { root, ctx };
}

test('one assessment lists the artifacts, done and pending tasks, findings, tests, approvals and delivery a changed requirement reaches, and keeps the rest', (t) => {
  const { ctx } = project(t); const a = requirementImpact(ctx, ctx.state, ['FR-1']);
  assert.equal(a.scope, 'exact'); assert.deepEqual(a.mapped, ['FR-1']); assert.deepEqual(a.unmapped, []);
  assert.deepEqual(a.tasks.done.map((x) => x.id).sort(), ['TD', 'TU']); assert.deepEqual(a.tasks.pending.map((x) => x.id), ['TA']);
  assert.equal(a.tasks.done.find((x) => x.id === 'TD').how, 'builds FR-1'); assert.match(a.tasks.done.find((x) => x.id === 'TU').reason, /FR-1 <- S-1 <- TU/);
  for (const x of ['requirements', 'ui-design', 'data', 'api']) assert.ok(a.artifacts.some((y) => y.artifact === x && y.version === 1), x);
  for (const x of ['S-1', 'C-1', 'E-1', 'D-1', 'API-1']) assert.ok(a.design.some((y) => y.id === x), x);
  assert.deepEqual(a.findings.map((f) => [f.id, f.action]), [['F-1', 'check against the changed requirement'], ['F-3', 'evidence kept; checked again with its task']]);
  assert.deepEqual(a.tests.map((x) => x.test).sort(), ['tests/api.test.mjs', 'tests/model.test.mjs', 'tests/ui.test.mjs']);
  const renew = a.approvals.map((x) => x.id); assert.ok(renew.includes('A-90'), 'the design approval of the data model'); assert.ok(a.approvals.some((x) => x.kind === 'scope'), 'the scope approval'); assert.ok(!renew.includes('A-91'), 'not the approval of an unaffected task');
  assert.deepEqual(a.batches.pullRequests.map((p) => [p.key, p.items]), [['github:feature', ['TD']]]); assert.deepEqual(a.batches.queued, [{ item: 'TD', delivery: 'queued' }]);
  assert.deepEqual(a.unaffected, { count: 1, tasks: ['TL'] }); assert.equal(a.security, false);
  const text = requirementImpactText(a); assert.match(text, /Requirement change: changed FR-1 \(scope exact\)/); assert.match(text, /Approvals to renew:\n {2}A-1 \(scope, approved\)[^\n]*\n {2}A-90 \(design, approved\)/); assert.match(text, /Unaffected and kept with their evidence: 1 task\(s\) \(TL\)/); assert.match(text, /Nothing was changed/);
  // Nothing was changed by working it out.
  assert.equal(ctx.state.items.TD.delivery, 'queued'); assert.equal(ctx.state.approvals['A-90'].status, 'approved');
});

test('a requirement nothing traces to is never taken to affect nothing; a security requirement asks for the security review again', (t) => {
  const { ctx } = project(t);
  const u = requirementImpact(ctx, ctx.state, ['FR-3']); assert.equal(u.scope, 'widened'); assert.deepEqual(u.unmapped, ['FR-3']); assert.equal(u.tasks.count, 4); assert.ok([...u.tasks.done, ...u.tasks.pending].every((x) => !x.traced && /possibly/.test(x.how))); assert.equal(u.unaffected.count, 0); assert.match(u.notes[0], /no work can be ruled out/);
  const s = requirementImpact(ctx, ctx.state, ['SEC-1']); assert.equal(s.security, true); assert.deepEqual(s.tasks.pending.map((x) => x.id), ['TL']); assert.ok(s.findings.some((f) => f.id === 'F-2')); assert.ok(s.notes.some((n) => /security review/.test(n)));
  const added = requirementImpact(ctx, ctx.state, { added: ['FR-9'] }); assert.equal(added.tasks.count, 0); assert.ok(added.notes.some((n) => /New: FR-9/.test(n))); assert.ok(added.approvals.some((x) => x.kind === 'scope'));
});

test('devpilot impact <requirement> shows the assessment and records it; other IDs keep the graph impact; a requirement change during the work records it too', (t) => {
  const { root, ctx } = project(t); const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
  const r = cli('impact', 'FR-1'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Pending tasks to replan:\n {2}TA Build TA/); assert.match(r.stdout, /Pending delivery:\n {2}pull request https:\/\/example\.invalid\/pr\/1: TD/);
  const e = ctx.store.recent(5).find((x) => x.type === 'requirements.impact'); assert.ok(e); assert.equal(e.source, 'command'); assert.deepEqual(e.assessment.tasks.pending, ['TA']); assert.equal(e.assessment.unaffected, 1);
  const j = JSON.parse(cli('impact', 'FR-1', '--json').stdout); assert.equal(j.recorded, true); assert.deepEqual(j.unaffected.tasks, ['TL']);
  const g = JSON.parse(cli('impact', 'E-1', '--json').stdout); assert.equal(g.scope, 'exact'); assert.ok(g.byType.task.includes('task:TD'), 'a design ID keeps the graph impact');
  // During the work: the change is assessed once and recorded before planning starts again.
  ctx.store.transact((d, emit) => noteChangedRequirements(ctx, d, emit, [{ added: [], changed: ['FR-1'], removed: [], affected: ['TD'] }]));
  const d = ctx.state; assert.deepEqual(d.meta.requirementChanges.assessment.tasks.done.sort(), ['TD', 'TU']); assert.deepEqual(d.meta.requirementChanges.assessment.batches.pullRequests, ['github:feature']);
  assert.match(ctx.store.recent(10).find((x) => x.type === 'requirements.impact' && !x.source).summary, /2 done and 1 pending task\(s\) affected.*1 task\(s\) unaffected and kept/);
  // An assessment that cannot be made is recorded as widened, never as "no impact".
  const out = ctx.store.transact((x, emit) => recordRequirementImpact(Object.create(ctx, { root: { value: `${root}\0gone` } }), x, emit, ['FR-1']));
  assert.equal(out.scope, 'widened'); assert.ok(out.error); assert.match(ctx.store.recent(1)[0].summary, /could not be worked out.*possibly affected/);
});
