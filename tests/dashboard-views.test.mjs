// The dashboard beside the overview: /api/views (security findings, team, policies, audit trail, graph summary and latest
// test results), Mermaid drawn by the built-in renderer, version change summaries and design-review findings. All read only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeProject, start, task, write } from './helpers.mjs';
import { createContext } from '../src/lib/context.mjs';
import { runChecks, selectChecks } from '../src/lib/testing.mjs';
import { snapshotArtifact } from '../src/lib/artifacts.mjs';
import { ARTIFACT_CSP, startDashboard } from '../src/dashboard/server.mjs';
import { extraViews, graphSummary, policyView, securityView, teamView, testsView } from '../src/dashboard/views.mjs';
import { jsonIds, versionChanges, designReviews } from '../src/lib/design-versions.mjs';
import { SCAN_KINDS } from '../src/lib/security.mjs';
import { TYPED_ONLY } from '../src/lib/approvals.mjs';

function raw(port, p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => { const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) })); });
    req.on('error', reject); req.end();
  });
}
const journalSize = (ctx) => { try { return fs.statSync(ctx.store.journalFile).size; } catch { return 0; } };

test('/api/views is empty-safe: a project without findings, team, policies or results gets empty parts, not errors', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const before = journalSize(ctx); const r = await raw(dash.port, '/api/views'); assert.equal(r.status, 200); assert.match(r.headers['content-type'], /^application\/json/); assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  const v = JSON.parse(r.body);
  assert.deepEqual(v.typedOnly, Object.keys(TYPED_ONLY)); assert.deepEqual(v.security.counts, { open: 0, review: 0, accepted: 0, fixed: 0 }); assert.equal(v.security.blocking, 0); assert.deepEqual(v.security.findings, []); assert.deepEqual(v.security.scans.map((x) => [x.kind, x.at]), SCAN_KINDS.map((k) => [k, null]), 'every scan kind the security module knows, none run yet');
  assert.equal(v.team, null, 'team coordination is off'); assert.equal(v.policies.any, false); assert.equal(v.policies.organization, null); assert.deepEqual(v.policies.violations, []); assert.equal(v.policies.settings.maxAllowedSeverity, 'medium');
  assert.equal(v.audit.ok, true); assert.ok(v.audit.entries > 0); assert.match(v.audit.head, /^[0-9a-f]{16}$/); assert.deepEqual(v.tests, []);
  assert.ok(v.graph === null || typeof v.graph.summary === 'object'); assert.ok(!('nodes' in (v.graph ?? {})), 'the graph comes without its nodes and edges');
  // Read only: nothing is recorded by asking, other methods are refused, and another site cannot read it.
  await raw(dash.port, '/api/views'); assert.equal(journalSize(ctx), before, 'asking writes nothing to the journal');
  for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await raw(dash.port, '/api/views', { method })).status, 405, method);
  for (const headers of [{ Host: `evil.example:${dash.port}` }, { Origin: 'http://evil.example' }, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'empty' }, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' }]) assert.equal((await raw(dash.port, '/api/views', { headers })).status, 403, JSON.stringify(headers));
  const { key } = JSON.parse(fs.readFileSync(path.join(ctx.root, '.devpilot', 'dashboard.json'), 'utf8')); assert.ok(!r.body.toString().includes(key), 'never the key');
});

// Two checks the engine runs and records itself: one fails on a missing service after a retry, one passes.
const CHECK = "const ok = process.argv[2] === 'pass'; if (ok) console.log('ok'); else console.error('Error: connect ECONNREFUSED 127.0.0.1:5432'); process.exit(ok ? 0 : 1);\n";
async function recordedChecks(root) {
  const raw = JSON.parse(fs.readFileSync(path.join(root, '.devpilot', 'config.json'), 'utf8'));
  raw.tests = { units: [{ id: 'unit:tests', command: ['node', 'check.mjs', 'fail'] }, { id: 'unit:lint', command: ['node', 'check.mjs', 'pass'] }] }; raw.reliability = { ...(raw.reliability ?? {}), retryDelaySeconds: 0 };
  fs.writeFileSync(path.join(root, '.devpilot', 'config.json'), JSON.stringify(raw));
  const ctx = createContext(root, { session: 'session-1' });
  for (const unit of ['unit:tests', 'unit:lint']) await runChecks(ctx, { dir: root, selection: selectChecks(ctx, { dir: root, changed: [], named: [unit] }) });
  return ctx;
}

test('/api/views shows recorded findings, scans, results and the recorded policy, clipped and without secrets', async (t) => {
  const made = makeProject(t, { files: { 'check.mjs': CHECK } }); start(made.ctx, [task('T1')]); const ctx = await recordedChecks(made.root);
  ctx.store.transact((d) => {
    d.security['SEC-aaaaaaaaaaaa'] = { id: 'SEC-aaaaaaaaaaaa', kind: 'secrets', severity: 'critical', title: `Key in config ${'x'.repeat(400)}`, status: 'open', remediation: 'Remove it and rotate', evidence: 'src/a.js:3' };
    d.security['SEC-bbbbbbbbbbbb'] = { id: 'SEC-bbbbbbbbbbbb', kind: 'dependencies', severity: 'low', title: 'Old package', status: 'open', remediation: 'Update it' };
    d.security['SEC-cccccccccccc'] = { id: 'SEC-cccccccccccc', kind: 'dependencies', severity: 'high', title: 'Known flaw', status: 'accepted', acceptance: { at: new Date(ctx.now()).toISOString(), until: new Date(ctx.now() + 30 * 86_400_000).toISOString(), days: 30, severity: 'high', approval: 'A-9', reason: 'no fix yet' } };
    d.security['SEC-dddddddddddd'] = { id: 'SEC-dddddddddddd', kind: 'licences', severity: 'medium', title: 'Fixed one', status: 'fixed' };
    d.meta.securityScans = { secrets: { kind: 'secrets', at: '2026-12-01T10:00:00.000Z', complete: false, summary: '3 file(s) read, 1 larger than 1 MB not read', findings: 1 } };
    d.meta.policy = { hash: 'not-the-current-one', at: '2026-12-01T09:00:00.000Z', approval: 'A-3', effective: {} };
  });
  const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const v = JSON.parse((await raw(dash.port, '/api/views')).body);
  assert.deepEqual(v.security.counts, { open: 2, review: 0, accepted: 1, fixed: 1 }); assert.equal(v.security.blocking, 1, 'the critical one; the accepted risk is still valid'); assert.deepEqual(v.security.findings.map((f) => [f.id, f.status, f.above]), [['SEC-aaaaaaaaaaaa', 'open', true], ['SEC-cccccccccccc', 'accepted', false], ['SEC-bbbbbbbbbbbb', 'open', false]]);
  assert.ok(v.security.findings[0].title.length <= 200); assert.match(v.security.findings[1].until, /^\d{4}-\d\d-\d\dT/); assert.equal(v.security.findings[1].approval, 'A-9');
  assert.deepEqual(v.security.scans.find((x) => x.kind === 'secrets'), { kind: 'secrets', at: '2026-12-01T10:00:00.000Z', complete: false, findings: 1, summary: '3 file(s) read, 1 larger than 1 MB not read' });
  // The results as the engine recorded them: its failure class and its attempts, read from its own fields.
  assert.deepEqual(v.tests.map((e) => [e.unit, e.state, e.flaky, e.failureClass, e.outcome, e.attempts]), [['unit:lint', 'PASSED', false, null, 'passed', null], ['unit:tests', 'FAILED', false, 'external-service', 'failed-after-retry', 2]]);
  for (const e of v.tests) assert.ok(Number.isInteger(e.elapsedMs), e.unit);
  assert.deepEqual(v.policies.recorded, { at: '2026-12-01T09:00:00.000Z', approval: 'A-3', current: false });
});

test('each part of the views stands alone: the team only when it is on, and a broken part is an error, not a crash', (t) => {
  assert.equal(teamView({ team: { enabled: false } }, { meta: { team: { members: [{ developer: 'ana' }] } } }), null);
  const on = teamView({ team: { enabled: true, developer: 'ana' } }, { meta: { team: { at: '2026-12-01T10:00:00.000Z', members: [{ developer: 'ana', workers: 2, items: ['T1'], active: true }, { developer: 'ben', workers: '3', items: 'T2', active: 0 }], conflicts: ['T3'], handedToMe: ['T4'], error: null } } });
  assert.deepEqual(on.members, [{ developer: 'ana', workers: 2, items: ['T1'], active: true }, { developer: 'ben', workers: 3, items: [], active: false }]); assert.deepEqual(on.conflicts, ['T3']); assert.equal(on.synced, '2026-12-01T10:00:00.000Z');
  assert.deepEqual(teamView({ team: { enabled: true, developer: 'ana' } }, { meta: {} }).members, [], 'on, but never synchronized');
  assert.deepEqual(securityView({ meta: {} }, null).counts, { open: 0, review: 0, accepted: 0, fixed: 0 }); assert.deepEqual(testsView({}), []);
  assert.equal(graphSummary(null), null); assert.deepEqual(graphSummary({ error: 'boom' }), { error: 'boom' });
  const g = graphSummary({ builtAt: 'x', summary: { nodes: { task: 2 }, edges: {} }, incomplete: ['no knowledge'], nodes: [{ id: 'task:T1' }], edges: [{}], conflicts: [{ tasks: ['T1', 'T2'], shared: 'entity:E-1' }], recheck: { design: { gate: 'design', artifacts: [{ id: 'ui-design', from: 1, to: 2, changed: ['S-1'] }], approvals: ['A-2'], tasks: [{ id: 'T1', reason: 'screen:S-1 <- task:T1' }] } }, knowledge: { version: 3, facts: 10, stale: ['f1'], outdated: [], missing: false } });
  assert.ok(!('nodes' in g) && !('edges' in g)); assert.deepEqual(g.recheck[0].tasks.map((x) => x.id), ['T1']); assert.equal(g.knowledge.stale, 1); assert.deepEqual(g.conflicts, [{ tasks: ['T1', 'T2'], shared: 'entity:E-1' }]);
  const { ctx } = makeProject(t);
  const org = path.join(ctx.root, 'org-policy.json'); fs.writeFileSync(org, '{ not json');
  const p = policyView(ctx, ctx.state, { env: { DEVPILOT_ORG_POLICY: org } }); assert.equal(p.any, true); assert.equal(p.organization.file, 'org-policy.json'); assert.equal(p.organization.readable, false); assert.ok(p.violations.some((x) => x.code === 'ORGANIZATION_POLICY_UNREADABLE'));
  const broken = extraViews({ ...ctx, get state() { throw new Error('the state is damaged'); } });
  assert.deepEqual(broken, { error: 'the state is damaged' });
});

const doc = (root, name, text) => write(root, `.devpilot/docs/${name}`, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
const SCREENS = (list) => ({ screens: list.map(([id, title]) => ({ id, title, route: `/${id}`, states: ['success'], components: ['C-1'], requirements: ['FR-1'] })) });
function designProject(t) {
  const { root, ctx } = makeProject(t, { init: { design: true } });
  doc(root, 'PRD.md', '# P\n\n- FR-1: Staff can request leave.\n'); doc(root, 'design/screens.json', SCREENS([['S-1', 'Mine'], ['S-2', 'Team']])); doc(root, 'design/components.json', { components: [{ id: 'C-1', name: 'List' }] }); doc(root, 'design/tokens.json', { tokens: {} }); doc(root, 'design/prototype/index.html', '<!doctype html><p>Prototype with made-up data.</p>');
  doc(root, 'ARCHITECTURE.md', '# A\n'); doc(root, 'diagrams/flow.mmd', 'flowchart LR\n  user["<script>alert(1)</script>"] --> app\n'); doc(root, 'diagrams/sequence.mmd', 'sequenceDiagram\n  A->>B: hello\n'); doc(root, 'diagrams/pie.mmd', 'pie\n  "a": 1\n');
  doc(root, 'DATABASE_DESIGN.md', '# D\n'); doc(root, 'models.json', { entities: [{ id: 'E-1', name: 'Leave', fields: [] }] }); doc(root, 'er.mmd', 'erDiagram\n  LEAVE {\n    uuid id PK\n  }\n');
  for (const id of ['requirements', 'ui-design', 'architecture', 'data']) assert.ok(snapshotArtifact(root, id)?.created, id);
  start(ctx, [task('T1', { screens: ['S-1'] })]);
  return { root, ctx };
}

test('a Mermaid file asked for with ?view=svg is drawn from the checked file, or explained as text, under the artifact policy', async (t) => {
  const { root, ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  for (const rel of ['diagrams/flow.mmd', 'diagrams/sequence.mmd']) {
    const r = await raw(dash.port, `/artifact/architecture/1/${rel}?view=svg`); assert.equal(r.status, 200, rel);
    assert.equal(r.headers['content-type'], 'image/svg+xml'); assert.equal(r.headers['content-security-policy'], ARTIFACT_CSP); assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.match(r.body.toString(), /^<svg xmlns=/); assert.doesNotMatch(r.body.toString(), /<script/);
  }
  assert.match((await raw(dash.port, '/artifact/architecture/1/diagrams/flow.mmd?view=svg')).body.toString(), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal((await raw(dash.port, '/artifact/data/1/er.mmd?view=svg')).headers['content-type'], 'image/svg+xml');
  const pie = await raw(dash.port, '/artifact/architecture/1/diagrams/pie.mmd?view=svg'); assert.equal(pie.status, 200); assert.match(pie.headers['content-type'], /^text\/plain/); assert.match(pie.body.toString(), /^Not drawn: only flowcharts/); assert.ok(pie.body.toString().endsWith('pie\n  "a": 1\n'));
  // Without ?view=svg the file is the file; other files ignore it; and a changed file is not drawn either.
  assert.equal((await raw(dash.port, '/artifact/architecture/1/diagrams/flow.mmd')).body.toString(), 'flowchart LR\n  user["<script>alert(1)</script>"] --> app\n');
  const html = await raw(dash.port, '/artifact/ui-design/1/prototype/index.html?view=svg'); assert.match(html.headers['content-type'], /^text\/html/); assert.match(html.body.toString(), /Prototype with made-up data/);
  fs.appendFileSync(path.join(root, '.devpilot', 'artifacts', 'architecture', 'v1', 'diagrams', 'sequence.mmd'), '  B->>A: changed\n');
  assert.equal((await raw(dash.port, '/artifact/architecture/1/diagrams/sequence.mmd?view=svg')).status, 404);
  for (const p of ['/artifact/architecture/1/diagrams/flow.mmd?view=svg&x=1', '/artifact/architecture/1/diagrams/flow.mmd?view=html']) assert.match((await raw(dash.port, p)).headers['content-type'], /^text\/plain/, p);
});

test('each version says what changed since the one before: files, and the IDs of JSON files; and the review findings come with it', async (t) => {
  const { root, ctx } = designProject(t);
  doc(root, 'design/screens.json', SCREENS([['S-1', 'My requests'], ['S-3', 'History']])); fs.rmSync(path.join(root, '.devpilot', 'docs', 'design', 'tokens.json'));
  assert.equal(snapshotArtifact(root, 'ui-design', { summary: 'S-1 renamed, S-2 replaced by S-3' })?.version.v, 2);
  ctx.store.transact((d) => {
    d.stages['ux-review'] = { ...(d.stages['ux-review'] ?? {}), id: 'ux-review', title: 'UI/UX design review', reviews: 'ux-design', status: 'done', attempts: 2,
      results: [{ at: '2026-12-01T09:00:00.000Z', verdict: 'changes_requested', findings: [{ severity: 'high', title: 'S-2 has no empty state', expected: 'x', actual: 'y' }] }, { at: '2026-12-01T10:00:00.000Z', verdict: 'pass', findings: [{ severity: 'medium', title: '<b>S-3 needs a filter</b>', expected: 'A filter by status', actual: 'No filter', correction: 'Add one' }] }] };
    d.meta.remarks = [{ stage: 'ux-design', text: 'Consider a compact list' }, { stage: 'requirements', text: 'not for the design' }];
  });
  const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const r = await raw(dash.port, '/api/design'); const text = r.body.toString(); const d = JSON.parse(text);
  const ui = d.artifacts.find((a) => a.id === 'ui-design'); const [v1, v2] = ui.versions;
  assert.equal(v1.changes, null, 'the first version has nothing before it'); assert.equal(v2.summary, 'S-1 renamed, S-2 replaced by S-3');
  assert.deepEqual(v2.changes, { from: 1, compared: true, files: { added: { list: [], count: 0 }, removed: { list: ['tokens.json'], count: 1 }, changed: { list: ['screens.json'], count: 1 } }, ids: { added: { list: ['S-3'], count: 1 }, removed: { list: ['S-2'], count: 1 }, changed: { list: ['S-1'], count: 1 } } });
  assert.deepEqual(ui.review.findings.map((f) => [f.severity, f.title]), [['medium', '<b>S-3 needs a filter</b>']]); assert.equal(ui.review.rounds, 2); assert.equal(ui.review.verdict, 'pass'); assert.deepEqual(ui.review.remarks, ['Consider a compact list']);
  const prd = d.artifacts.find((a) => a.id === 'requirements').review; assert.equal(prd.at, null, 'the requirements review did not run in this plan'); assert.deepEqual(prd.findings, []); assert.deepEqual(prd.remarks, ['not for the design']);
  for (const content of ['Staff can request leave', 'Prototype with made-up data', '"My requests"', 'History"', 'flowchart LR']) assert.ok(!text.includes(content), `no contents: ${content}`);
  assert.ok(!/sha256|"hash"/.test(text), 'no hashes either');
  // A version whose JSON file was changed after it was recorded is not compared, and says so.
  fs.appendFileSync(path.join(root, '.devpilot', 'artifacts', 'ui-design', 'v2', 'screens.json'), ' ');
  const again = JSON.parse((await raw(dash.port, '/api/design')).body).artifacts.find((a) => a.id === 'ui-design').versions[1].changes; assert.equal(again.compared, false); assert.equal(again.ids, null); assert.deepEqual(again.files.changed.list, ['screens.json']);
});

test('IDs of JSON design files are found in lists and OpenAPI operations, and the version comparison is bounded', () => {
  const ids = jsonIds({ screens: [{ id: 'S-1', t: 1 }, { id: 'nope' }, { id: 'S-2' }], nested: { entities: [{ id: 'E-1' }] }, paths: { '/a': { get: { operationId: 'API-1' }, post: { 'x-id': 'API-2' }, put: { operationId: 'getThing' } } } });
  assert.deepEqual([...ids.keys()].sort(), ['API-1', 'API-2', 'E-1', 'S-1', 'S-2']);
  assert.notEqual(jsonIds({ s: [{ id: 'S-1', t: 1 }] }).get('S-1'), jsonIds({ s: [{ id: 'S-1', t: 2 }] }).get('S-1'));
  for (const x of [null, 1, 'x', [], { paths: 'x' }, { paths: { '/a': null } }]) assert.equal(jsonIds(x).size, 0, JSON.stringify(x));
  const many = { id: 'x', versions: Array.from({ length: 30 }, (_, i) => ({ v: i + 1, files: [{ path: 'a.md', type: 'markdown', sha256: String(i % 2) }] })) };
  const ch = versionChanges('/nowhere', many); assert.equal(ch.size, 10, 'only the newest versions are compared'); assert.deepEqual([...ch.keys()], [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]); assert.deepEqual(ch.get(30).files.changed.list, ['a.md']); assert.equal(ch.get(30).ids, null);
  assert.equal(versionChanges('/nowhere', null).size, 0); assert.equal(designReviews(null)['ui-design'], null);
});

test('the dashboard draws the new cards from /api/views only, and they hold no control', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const page = (await raw(dash.port, '/')).body.toString(); const script = page.split('<script>')[1].split('</script>')[0];
  // Read only: no form, no other method than GET, no request that is not a GET of the page's own answers, and no input.
  assert.doesNotMatch(page, /<form|<input|<textarea|method:|'POST'|"POST"|\/stop|X-DevPilot-Key|innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  for (const [, url] of script.matchAll(/fetch\(([^)]*)\)/g)) assert.match(url, /^(?:'\/api\/(?:design|views)'|k|drawn)$/, url);
  // Which cards are drawn and what they show (nothing without an answer, the team card only with team coordination, the
  // policies card only with a policy, no control in any of them, and the views read again on every update) is tested by
  // running the page's own drawing code: tests/review-b3-g3.test.mjs.
  // Mermaid is drawn by the server and shown through <img>; the source stays beside it as text.
  assert.match(script, /el\('img', \{ src: drawn,/); assert.match(script, /`\$\{aurl\(id, v, f\.path\)\}\?view=svg`/); assert.match(script, /Mermaid source/);
});
