// The sidebar sections beside the first ones: approvals, implementation plan, testing, dependency graph and impact, security
// findings, team, policies and deployment readiness, and the design versions, change summaries and review findings. Each one
// is empty-safe, built only from the engine's answers, and none of them approves anything. Pure functions plus one live run
// against the real status service; the parts that need VS Code itself are not run here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeProject, start, task } from './helpers.mjs';
import { overview } from '../src/lib/report.mjs';
import { startDashboard } from '../src/dashboard/server.mjs';
import { TYPED_ONLY } from '../src/lib/approvals.mjs';
import { testsView } from '../src/dashboard/views.mjs';
import { createContext } from '../src/lib/context.mjs';
import { runChecks, selectChecks } from '../src/lib/testing.mjs';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extensions', 'vscode');
const model = require('../extensions/vscode/lib/model.js');
const webview = require('../extensions/vscode/lib/webview.js');
const { Connection } = require('../extensions/vscode/lib/connection.js');
const flat = (nodes) => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);
const until = async (ok, ms = 8000) => { const t = Date.now(); while (!ok()) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 50)); } return true; };

const SECTIONS = { approvalNodes: 'devpilot.approvals', planNodes: 'devpilot.plan', testingNodes: 'devpilot.testing', graphNodes: 'devpilot.graph', securityNodes: 'devpilot.security', teamNodes: 'devpilot.team', policyNodes: 'devpilot.policies', readinessNodes: 'devpilot.readiness' };
/** The only commands a node may carry: copy an approval's text, show details, open a preview or a pull request, ask for an impact. */
const SAFE = new Set(['devpilot.copyApproval', 'devpilot.showDetails', 'devpilot.openArtifact', 'devpilot.openPullRequest', 'devpilot.showImpact']);
const ids = (nodes) => flat(nodes).map((n) => n.id);

const VIEWS = {
  typedOnly: Object.keys(TYPED_ONLY),
  security: { counts: { open: 1, review: 0, accepted: 1, fixed: 2 }, limit: 'medium', blocking: 1, requiredScans: [], scans: [{ kind: 'dependencies', at: '2026-12-01T10:00:00.000Z', complete: true, findings: 1 }, { kind: 'licences', at: null }, { kind: 'secrets', at: '2026-12-01T10:00:00.000Z', complete: false, findings: 0, summary: '1 file not read' }],
    findings: [{ id: 'SEC-1', kind: 'secrets', severity: 'critical', title: 'Key in config', status: 'open', above: true, remediation: 'Rotate it' }, { id: 'SEC-2', kind: 'dependencies', severity: 'high', title: 'Old package', status: 'accepted', above: false, until: '2027-01-31T00:00:00.000Z', approval: 'A-9' }] },
  team: { synced: '2026-12-01T10:00:00.000Z', developer: 'ana', members: [{ developer: 'ana', workers: 2, items: ['T1'], active: true }, { developer: 'ben', workers: 0, items: [], active: false }], conflicts: ['T3'], handedToMe: ['T4'], error: null },
  policies: { any: true, organization: { file: 'org.json', revision: 'r7', readable: true }, project: null, settings: { maxAllowedSeverity: 'high', allowRiskAcceptance: true, maxAcceptanceDays: 30, scans: ['secrets'] }, violations: [{ code: 'WEAKER_THAN_RECORDED', field: 'security.maxAllowedSeverity', message: 'It was medium and is now high' }], recorded: { at: '2026-12-01T09:00:00.000Z', approval: null, current: false } },
  audit: { ok: true, entries: 40, hashed: 40, head: '0123456789abcdef', breaks: 0, torn: false },
  graph: { builtAt: 'x', summary: { nodes: { task: 3, screen: 2 }, edges: { builds: 4 } }, incomplete: ['No knowledge yet'], truncated: false, conflicts: [{ tasks: ['T1', 'T2'], shared: 'entity:E-1' }], recheck: [{ gate: 'design', approvals: ['A-2'], tasks: [{ id: 'T1', reason: 'screen:S-1 <- task:T1' }], artifacts: [] }], knowledge: { version: 2, facts: 12, stale: 1, outdated: [], missing: false, damaged: null } },
  // Shaped exactly as testsView gives the engine's records; the test 'the latest results fixture has the shape...' checks it.
  tests: [{ unit: 'unit:tests', state: 'FAILED', item: 'T1', at: '2026-12-01T10:00:00.000Z', counts: { passed: 3, failed: 1 }, flaky: false, outcome: 'failed-after-retry', failureClass: 'runtime-limit', failureReason: 'stopped after its time limit', attempts: 2, elapsedMs: 61_500 },
    { unit: 'unit:lint', state: 'PASSED', item: null, at: null, counts: null, flaky: false, outcome: 'passed', failureClass: null, failureReason: null, attempts: null, elapsedMs: 800 }],
};
const OVERVIEW = {
  approvals: [{ id: 'A-1', title: 'Approve the scope', kind: 'scope', details: ['3 tasks'] }, { id: 'A-2', title: 'Use PostgreSQL?', kind: 'decision', details: [] }],
  stages: [{ id: 'requirements', title: 'Requirements', status: 'done' }, { id: 'plan', title: 'Implementation plan', status: 'running' }],
  tasks: [{ id: 'T1', title: 'Add T1', status: 'Verified', group: 'verified', workstream: 'api' }, { id: 'T2', title: 'Add T2', status: 'Ready', group: 'ready', workstream: 'api' }, { id: 'T3', title: 'Add T3', status: 'Waiting', group: 'waiting' }],
  phases: { phases: [{ phase: 'implementation', applies: 3, done: 1, percent: 33 }, { phase: 'production', applies: 0, done: 0, percent: 0 }] },
  metrics: { tests: { executed: 5, reused: 2, avoided: 1 } }, tests: { failing: ['unit:tests'], retest: ['T2'], rerun: [], invalidated: 1 },
  ci: { open: 1, failures: [{ id: 'CI-1', job: 'test', test: 'login works', class: 'infrastructure', status: 'open', reason: 'runner lost', runs: 2, commits: 1 }] },
  readiness: { currentTitle: 'Built', states: [{ id: 'built', title: 'Built', status: 'reached', evidence: ['E-1: npm test'] }, { id: 'deployed', title: 'Deployed', status: 'not-reached', evidence: [], reason: 'never inferred' }], warnings: [], note: 'Counted from recorded evidence only.' },
};

test('every new section is empty-safe: no overview data, no views answer, or an empty one, never throws and never invents', () => {
  for (const name of Object.keys(SECTIONS)) for (const [o, v] of [[{}, null], [{}, {}], [{ approvals: null, tasks: 'x', stages: [null], ci: { failures: [{}] } }, { security: {}, team: null, policies: {}, graph: {}, tests: 'x' }], [{}, { security: { error: 'broken' }, policies: { error: 'broken' }, graph: { error: 'broken' } }]]) {
    const nodes = model[name](o, null, v); assert.ok(Array.isArray(nodes) && nodes.length, `${name} has at least one node`);
    for (const n of flat(nodes)) { assert.equal(typeof n.id, 'string', name); assert.equal(typeof n.label, 'string', name); assert.doesNotMatch(n.label, /undefined|NaN|\[object/, `${name}: ${n.label}`); }
  }
  // Without an answer, a section says it is reading; with nothing there, it says so.
  assert.deepEqual(ids(model.securityNodes({}, null, null)), ['security/wait']); assert.deepEqual(ids(model.teamNodes({}, null, {})), ['team/off']); assert.deepEqual(ids(model.graphNodes({}, null, {})), ['graph/none', 'impact/ask']);
  assert.deepEqual(ids(model.readinessNodes({})), ['readiness/none']); assert.deepEqual(ids(model.approvalNodes({}, null, null)), ['approvals/pending', 'approvals/pending/empty']);
  assert.match(flat(model.planNodes({})).find((n) => n.id === 'plan/workstreams/empty').label, /no plan yet/); assert.ok(ids(model.testingNodes({}, null, null)).includes('testing/results/wait'));
  assert.deepEqual(ids(model.securityNodes({}, null, { security: { error: 'broken' } })), ['security/error']); assert.equal(flat(model.graphNodes({}, null, { graph: { error: 'x' } }))[0].label, 'The dependency graph cannot be read');
});

test('each section shows the engine\'s data: approvals marked typed-only, plan by workstream, test classes, graph, findings, team, policies and readiness', () => {
  const a = flat(model.approvalNodes(OVERVIEW, null, VIEWS)); const scope = a.find((n) => n.id === 'approvals/A-1'); const q = a.find((n) => n.id === 'approvals/A-2');
  assert.match(scope.description, /typed answer only/); assert.equal(scope.icon, 'shield'); assert.match(scope.tooltip, /Only an answer you type in Claude Code counts: "approve A-1"/); assert.doesNotMatch(q.description, /typed/);
  assert.deepEqual(scope.command, { id: 'devpilot.copyApproval', args: ['A-1'] }); assert.equal(scope.contextValue, 'approval'); assert.ok(a.some((n) => n.id === 'approvals/typed'));
  // The extension's own list of typed-only kinds is the engine's, and the service's answer wins when it differs.
  assert.deepEqual(model.TYPED_KINDS, Object.keys(TYPED_ONLY)); assert.match(flat(model.approvalNodes(OVERVIEW, null, { typedOnly: ['decision'] })).find((n) => n.id === 'approvals/A-2').description, /typed answer only/);
  const plan = flat(model.planNodes(OVERVIEW)); assert.equal(plan.find((n) => n.id === 'plan/ws/api').description, '1 of 2 done'); assert.ok(plan.some((n) => n.id === 'plan/ws/default')); assert.equal(plan.find((n) => n.id === 'plan/stage/plan').description, 'running');
  assert.deepEqual(plan.find((n) => n.id === 'plan/task/T2').command, { id: 'devpilot.showDetails', args: ['T2'] }); assert.deepEqual(plan.filter((n) => n.id.startsWith('plan/phase/')).map((n) => n.description), ['1 of 3 (33 %)']);
  const tst = flat(model.testingNodes(OVERVIEW, null, VIEWS)); assert.equal(tst.find((n) => n.id === 'testing/unit/unit:tests').description, 'failed · 3 passed, 1 failed · runtime limit failure · 2 attempts · 62 s'); assert.equal(tst.find((n) => n.id === 'testing/unit/unit:lint').description, 'passed · 0.8 s');
  assert.equal(tst.find((n) => n.id === 'testing/ci/CI-1').description, 'infrastructure · open'); assert.ok(tst.some((n) => n.label === 're-test of T2')); assert.equal(tst.find((n) => n.id === 'testing/summary').label, '5 checks run · 2 reused · 1 not needed');
  const g = flat(model.graphNodes(OVERVIEW, null, VIEWS)); assert.equal(g.find((n) => n.id === 'graph/nodes/task').description, '3'); assert.equal(g.find((n) => n.id === 'impact/conflict/0').label, 'T1 and T2');
  assert.deepEqual(g.find((n) => n.id === 'impact/recheck/0/T1').command, { id: 'devpilot.showDetails', args: ['T1'] }); assert.match(g.find((n) => n.id === 'graph/knowledge').label, /version 2: 12 facts/); assert.deepEqual(g.find((n) => n.id === 'impact/ask').command, { id: 'devpilot.showImpact', args: [] });
  const s = flat(model.securityNodes(OVERVIEW, null, VIEWS)); assert.equal(s.find((n) => n.id === 'security/counts').label, '1 open · 0 waiting for a re-review · 1 accepted · 2 fixed'); assert.equal(s.find((n) => n.id === 'security/counts').icon, 'shield'); assert.match(s.find((n) => n.id === 'security/finding/SEC-1').description, /critical · open · above the policy limit/);
  assert.match(s.find((n) => n.id === 'security/finding/SEC-2').description, /accepted until 2027-01-31/); assert.match(s.find((n) => n.id === 'security/finding/SEC-1').tooltip, /only by your typed answer/); assert.equal(s.find((n) => n.id === 'security/scan/licences').description, 'never run');
  const team = flat(model.teamNodes(OVERVIEW, null, VIEWS)); assert.equal(team.find((n) => n.id === 'team/me').label, 'You: ana'); assert.equal(team.find((n) => n.id === 'team/member/ben').description, 'not active'); assert.ok(team.some((n) => n.id === 'team/conflicts'));
  const p = flat(model.policyNodes(OVERVIEW, null, VIEWS)); assert.equal(p.find((n) => n.id === 'policy/org').label, 'Organization policy: org.json'); assert.equal(p.find((n) => n.id === 'policy/gate').label, 'Security gate: above high holds delivery'); assert.equal(p.find((n) => n.id === 'policy/recorded').description, 'differs from the policy now'); assert.equal(p.filter((n) => n.id.startsWith('policy/violation/')).length, 1);
  const r = flat(model.readinessNodes(OVERVIEW)); assert.equal(r.find((n) => n.id === 'readiness/current').label, 'Reached: Built'); assert.equal(r.find((n) => n.id === 'readiness/state/deployed').tooltip, 'never inferred');
  // Nothing in any section approves: every command is a safe one, and the approval text comes from the ID, never sent.
  for (const name of Object.keys(SECTIONS)) for (const n of flat(model[name](OVERVIEW, null, VIEWS))) if (n.command) assert.ok(SAFE.has(n.command.id), `${name}: ${n.command.id}`);
  // Agent-written text stays text: tree items are plain text in VS Code, and nothing here is cut into a command.
  const hostile = { ...OVERVIEW, approvals: [{ id: 'A-3', title: 'x\u0007'.padEnd(400, 'y'), kind: 'scope', details: ['<script>'] }] };
  const h = flat(model.approvalNodes(hostile, null, VIEWS)).find((n) => n.id === 'approvals/A-3'); assert.ok(h.label.length <= 130); assert.doesNotMatch(h.label, /\u0007/); assert.deepEqual(h.command.args, ['A-3']);
});

test('the Design Studio shows each artifact\'s versions with their change summary, and its review findings', () => {
  const design = { artifacts: [{ id: 'ui-design', title: 'UI/UX design', current: 2, status: 'awaiting-approval', review: { title: 'UI/UX design review', status: 'done', rounds: 2, at: '2026-12-01T10:00:00.000Z', verdict: 'pass', findings: [{ severity: 'medium', title: 'S-3 needs a filter', expected: 'A filter', actual: 'None', correction: 'Add one' }], remarks: ['Consider a compact list'] },
    versions: [{ v: 1, status: 'superseded', files: [{ path: 'prototype/index.html', type: 'html' }], ids: { screens: ['S-1', 'S-2'] }, changes: null }, { v: 2, status: 'awaiting-approval', approval: 'A-5', summary: 'S-2 replaced', files: [{ path: 'prototype/index.html', type: 'html' }, { path: 'screens.json', type: 'json' }], ids: { screens: ['S-1', 'S-3'] },
      changes: { from: 1, compared: true, files: { added: { list: ['screens.json'], count: 1 }, removed: { list: [], count: 0 }, changed: { list: ['prototype/index.html'], count: 1 } }, ids: { added: { list: ['S-3'], count: 1 }, removed: { list: ['S-2'], count: 1 }, changed: { list: [], count: 0 } } } }] }], trace: {}, coverage: {} };
  const all = flat(model.designNodes({ design: { enabled: true } }, design)); const by = (id) => all.find((n) => n.id === id);
  assert.deepEqual(by('design/ui/versions').children.map((n) => [n.label, n.description]), [['v2', 'awaiting approval · current'], ['v1', 'superseded']]);
  assert.equal(by('design/ui/version/2').tooltip, 'Since v1: files added screens.json; changed prototype/index.html. IDs added S-3; removed S-2.\nS-2 replaced');
  assert.deepEqual(by('design/ui/version/1').command, { id: 'devpilot.openArtifact', args: ['ui-design', 1, 'prototype/index.html'] }); assert.equal(by('design/ui/version/1').tooltip, 'The first version.');
  assert.equal(by('design/ui/review').description, '1 finding(s) · pass'); assert.match(by('design/ui/review').tooltip, /Remarks passed on: Consider a compact list/); assert.match(by('design/ui/finding/0').tooltip, /Expected: A filter\nFound: None\nCorrection: Add one/);
  assert.equal(model.changeText({ v: 3, changes: { from: 2, compared: false, files: { added: { list: [], count: 0 }, removed: { list: [], count: 0 }, changed: { list: ['a.json'], count: 1 } }, ids: null } }), 'Since v2: files changed a.json. IDs not compared: a file is not as it was recorded.');
  assert.equal(model.changeText({ v: 2, changes: { from: 1, files: { added: { list: ['a', 'b'], count: 250 } }, ids: null } }), 'Since v1: files added a, b and 248 more.');
  for (const bad of [null, {}, { v: 2 }, { v: 2, changes: 'x' }, { v: 2, changes: { from: 1, files: { added: { list: 'x', count: 'y' } } } }]) assert.equal(typeof model.changeText(bad), 'string');
  // The preview carries the same summary and findings, as text in its state.
  const st = webview.panelState({ design, overview: { approvals: [] }, id: 'ui-design' }); assert.equal(st.change, by('design/ui/version/2').tooltip.split('\n')[0]); assert.equal(st.summary, 'S-2 replaced'); assert.deepEqual(st.review.findings.map((f) => f.title), ['S-3 needs a filter']); assert.equal(st.review.reviewed, true);
  const html = webview.panelHtml({ port: 4680, nonce: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', state: { ...st, review: { ...st.review, title: '</script><script>alert(1)</script>' } } });
  assert.ok(!html.includes('<script>alert(1)</script>')); assert.match(html, /<div id="changes"><\/div>/); assert.match(html, /<div id="review"><\/div>/); assert.equal(html.match(/<script nonce=/g).length, 1);
  assert.match(html, /if \(isMermaid\(st\.file\)\) return u \+ '\?view=svg'/, 'a Mermaid file is framed as its drawing, from the same artifact path');
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
});

test('the package declares each new view, the team view only when team coordination is on, and the impact command, which only asks and shows', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8')); const views = pkg.contributes.views.devpilot;
  for (const id of Object.values(SECTIONS)) assert.ok(views.some((v) => v.id === id && v.visibility === 'collapsed'), id);
  assert.equal(views.find((v) => v.id === 'devpilot.team').when, 'devpilot.teamEnabled'); assert.equal(views.find((v) => v.id === 'devpilot.delivery').name, 'Queue and Pull Requests');
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'devpilot.showImpact')); assert.ok(pkg.contributes.menus['view/item/context'].some((m) => m.command === 'devpilot.copyApproval' && /view == devpilot\.approvals/.test(m.when)));
  const source = fs.readFileSync(path.join(ext, 'extension.js'), 'utf8');
  for (const [fn, id] of Object.entries(SECTIONS)) assert.ok(source.includes(`'${id}': model.${fn}`), `${id} is drawn by ${fn}`);
  assert.match(source, /this\.build\(c\.overview, c\.design, c\.views\)/);
  const impact = source.slice(source.indexOf("async 'devpilot.showImpact'"), source.indexOf("async 'devpilot.showDetails'"));
  assert.match(impact, /showInputBox/); assert.doesNotMatch(impact, /approve|reject|createTerminal|inClaude|writeText/);
  assert.match(impact, /cliToOutput\(\['impact', target\]/);
  for (const ok of ['FR-1', 'API-2', 'src/app.js', 'T1.2', 'src\\app.js']) assert.ok(model.impactTarget(ok), ok);
  for (const bad of ['-x', '--json', '../secret', 'a/../b', '/etc/passwd', 'a b', 'C:\\x', '', 'x'.repeat(201), 'a;rm', '$(x)']) assert.equal(model.impactTarget(bad), null, bad);
});

test('the connection reads /api/views from the real status service, and the sections draw from it', async (t) => {
  const { root: project, ctx } = makeProject(t); start(ctx, [task('T1')]);
  ctx.store.transact((d) => { d.security['SEC-eeeeeeeeeeee'] = { id: 'SEC-eeeeeeeeeeee', kind: 'secrets', severity: 'high', title: 'Token in a test file', status: 'open', remediation: 'Remove it' }; });
  const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const c = new Connection({ folder: project, plugin: () => ({ cli: path.join(root, 'bin', 'devpilot.mjs') }), autoStart: false }); t.after(() => c.dispose());
  await c.connect(); assert.ok(await until(() => c.state === 'connected' && c.views), `the views arrive (state ${c.state})`);
  assert.deepEqual(c.views.typedOnly, Object.keys(TYPED_ONLY)); assert.equal(c.views.team, null);
  const s = flat(model.securityNodes(c.overview, c.design, c.views)); assert.match(s.find((n) => n.id === 'security/finding/SEC-eeeeeeeeeeee').description, /high · open · above the policy limit/);
  assert.equal(flat(model.teamNodes(c.overview, c.design, c.views))[0].id, 'team/off'); assert.ok(flat(model.policyNodes(c.overview, c.design, c.views)).some((n) => n.label === 'No organization policy'));
  assert.equal(flat(model.planNodes(c.overview)).find((n) => n.id === 'plan/task/T1').label, 'T1 Add T1'); assert.equal(overview(ctx).tasks.length, 1);
  dash.close(); assert.ok(await until(() => c.state === 'disconnected')); assert.equal(c.views, null, 'a closed service leaves no old views on show');
});

test('the latest results fixture has the shape testsView gives the records the engine writes', async (t) => {
  const { root } = makeProject(t, { files: { 'check.mjs': "process.exit(process.argv[2] === 'pass' ? 0 : 1);\n" } });
  const raw = JSON.parse(fs.readFileSync(path.join(root, '.devpilot', 'config.json'), 'utf8'));
  raw.tests = { units: [{ id: 'unit:lint', command: ['node', 'check.mjs', 'pass'] }] }; fs.writeFileSync(path.join(root, '.devpilot', 'config.json'), JSON.stringify(raw));
  const ctx = createContext(root, { session: 'session-1' }); await runChecks(ctx, { dir: root, selection: selectChecks(ctx, { dir: root, changed: [], named: ['unit:lint'] }) });
  const real = testsView(ctx.state); assert.equal(real.length, 1);
  for (const x of VIEWS.tests) assert.deepEqual(Object.keys(x).sort(), Object.keys(real[0]).sort(), x.unit);
  assert.equal(flat(model.testingNodes(OVERVIEW, null, { tests: real })).find((n) => n.id === 'testing/unit/unit:lint').icon, 'pass');
});
