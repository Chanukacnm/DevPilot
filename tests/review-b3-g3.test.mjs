// Review of batch 3, dashboard views and VS Code: the views read the records the engine really writes (failure classes,
// flaky marks, passes on a retry, attempts and time), count the same policy violations and blocking findings as the
// delivery gate, and the VS Code sidebar names every typed-only kind, the deployment design and stale versions, and takes
// a Windows path for the impact. Each test builds its data with the engine itself, never by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeProject, start, task, write } from './helpers.mjs';
import { createContext } from '../src/lib/context.mjs';
import { runChecks, selectChecks } from '../src/lib/testing.mjs';
import { checkPolicy } from '../src/lib/policy.mjs';
import { securityGate } from '../src/lib/security.mjs';
import { TYPED_ONLY } from '../src/lib/approvals.mjs';
import { snapshotArtifact } from '../src/lib/artifacts.mjs';
import { extraViews, policyView, testsView } from '../src/dashboard/views.mjs';
import { designView } from '../src/dashboard/server.mjs';
import { overview } from '../src/lib/report.mjs';

const require = createRequire(import.meta.url);
const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const model = require('../extensions/vscode/lib/model.js');
const flat = (nodes) => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);
const journalSize = (ctx) => { try { return fs.statSync(ctx.store.journalFile).size; } catch { return 0; } };

// A check that does what its plan says on each run: pass, net (a service error) or assert (a failed assertion).
const PROBE = `import fs from 'node:fs';
const [file, plan] = process.argv.slice(2); const steps = plan.split(',');
const n = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0; fs.writeFileSync(file, String(n + 1));
const step = steps[Math.min(n, steps.length - 1)];
if (step === 'pass') { console.log('ok'); process.exit(0); }
if (step === 'net') { console.error('Error: read ECONNRESET'); process.exit(1); }
if (step === 'assert') { console.error('AssertionError [ERR_ASSERTION]: 1 == 2'); process.exit(1); }
`;

/** A project whose checks fail on a service (twice), pass on a retry, and change result on the same content (flaky). */
async function engineEvidence(t) {
  const { root } = makeProject(t, { files: { 'probe.mjs': PROBE }, settings: { tests: { units: [] }, reliability: { retryDelaySeconds: 0 } } });
  const raw = JSON.parse(fs.readFileSync(path.join(root, '.devpilot', 'config.json'), 'utf8'));
  const unit = (id, plan) => ({ id, command: ['node', 'probe.mjs', path.join(root, '.devpilot', `count-${id}`), plan] });
  raw.tests = { units: [unit('svc', 'net'), unit('retry', 'net,pass'), unit('flaky', 'assert,pass')] }; fs.writeFileSync(path.join(root, '.devpilot', 'config.json'), JSON.stringify(raw));
  const ctx = createContext(root, { session: 'session-1' });
  const run = (named) => runChecks(ctx, { dir: root, selection: selectChecks(ctx, { dir: root, changed: [], named }) });
  await run(['svc', 'retry', 'flaky']); await run(['flaky']);
  return { root, ctx };
}

test('C1-3, C2-3: the latest results carry the failure class, flaky mark, pass on a retry, attempts and time of the real records', async (t) => {
  const { ctx } = await engineEvidence(t);
  const records = Object.values(ctx.state.evidence);
  // The engine's own fields, as the views read them: no flaky, failureClass or top-level class of its own.
  for (const e of records) { assert.ok(!('flaky' in e) && !('failureClass' in e) && !('class' in e), `engine record ${e.id}`); assert.ok('outcome' in e && 'failure' in e, e.id); }
  const v = Object.fromEntries(testsView(ctx.state).map((x) => [x.unit, x]));
  assert.deepEqual(Object.keys(v).sort(), ['flaky', 'retry', 'svc']);
  assert.equal(v.svc.state, 'FAILED'); assert.equal(v.svc.failureClass, 'external-service'); assert.equal(v.svc.attempts, 2); assert.equal(v.svc.flaky, false); assert.match(v.svc.failureReason, /\S/);
  assert.equal(v.retry.state, 'PASSED'); assert.equal(v.retry.outcome, 'passed-on-retry'); assert.equal(v.retry.attempts, 2); assert.equal(v.retry.failureClass, null);
  assert.equal(v.flaky.state, 'FLAKY'); assert.equal(v.flaky.flaky, true); assert.equal(v.flaky.failureClass, 'flaky'); assert.equal(v.flaky.attempts, null, 'not retried: a failed assertion is never retried');
  for (const x of Object.values(v)) assert.ok(Number.isInteger(x.elapsedMs) && x.elapsedMs >= 0, `${x.unit} has its time`);
  // VS Code: the icon and the line say what happened; a pass on a retry is no plain pass, and flaky never a pass.
  const nodes = Object.fromEntries(flat(model.testingNodes({}, null, { tests: testsView(ctx.state) })).filter((n) => n.id.startsWith('testing/unit/')).map((n) => [n.label, n]));
  assert.match(nodes.svc.description, /^failed · external service failure · 2 attempts · \d+\.\d s$/); assert.equal(nodes.svc.icon, 'error'); assert.match(nodes.svc.tooltip, /^Why: /);
  assert.match(nodes.retry.description, /^passed on a retry · 2 attempts · /); assert.equal(nodes.retry.icon, 'debug-restart');
  assert.match(nodes.flaky.description, /^flaky · \d+\.\d s$/); assert.equal(nodes.flaky.icon, 'warning');
  // A record of an earlier version (no outcome, no failure, no attempts) still shows, with nothing made up.
  const old = testsView({ evidence: { 'E-1': { id: 'E-1', n: 1, unit: 'u', status: 'PASSED', state: 'PASSED', durationMs: 1200, endedAt: 'x' } } })[0];
  assert.deepEqual([old.outcome, old.failureClass, old.flaky, old.attempts, old.elapsedMs], [null, null, false, null, 1200]);
});

test('C1-4: the policy view reports the violations the delivery gate counts, writes nothing, and checks the files again only when they change', async (t) => {
  const { root, ctx } = makeProject(t, { files: { 'src/ui/v.js': "import { q } from '../db/q.js';\nexport const v = q;\n", 'src/db/q.js': 'export const q = 1;\n' },
    settings: { policy: { version: 1, architecture: { forbiddenImports: [{ from: 'src/ui', to: 'src/db' }] }, security: { maxAllowedSeverity: 'high' } } } });
  start(ctx, [task('T1')]);
  const gate = checkPolicy(ctx, structuredClone(ctx.state), () => {}); // as the gate counts them, on a copy
  assert.deepEqual(gate.violations.map((x) => x.code).sort(), ['BOUNDARY_VIOLATION', 'WEAKER_THAN_DEFAULTS']);
  const before = journalSize(ctx); const state = JSON.stringify(ctx.state); const config = fs.readFileSync(path.join(root, '.devpilot', 'config.json'), 'utf8');
  let now = 1_000_000; const clock = () => now;
  const p = policyView(ctx, ctx.state, { env: {}, clock });
  assert.deepEqual(p.violations.map((x) => x.code).sort(), gate.violations.map((x) => x.code).sort(), 'the same violations as the gate');
  assert.match(p.violations.find((x) => x.code === 'BOUNDARY_VIOLATION').message, /src\/ui\/v\.js imports src\/db\/q\.js/);
  assert.equal(journalSize(ctx), before, 'nothing journalled'); assert.equal(JSON.stringify(ctx.state), state, 'nothing recorded'); assert.equal(fs.readFileSync(path.join(root, '.devpilot', 'config.json'), 'utf8'), config);
  const v = extraViews(ctx, { env: {} }); assert.equal(v.policies.violations.length, 2, '/api/views has them too');
  // Kept while the files are the same; checked again when a file changes, and the new import is found.
  now += 1000; assert.equal(policyView(ctx, ctx.state, { env: {}, clock }).checkedAt, p.checkedAt, 'not checked again');
  write(root, 'src/ui/w.js', "import { q } from '../db/q.js';\nexport const w = q;\n"); now += 1000;
  const again = policyView(ctx, ctx.state, { env: {}, clock }); assert.notEqual(again.checkedAt, p.checkedAt); assert.equal(again.violations.filter((x) => x.code === 'BOUNDARY_VIOLATION').length, 2);
  fs.appendFileSync(path.join(root, 'src/ui/w.js'), '// an edit of a file that was already changed\n'); now += 1000;
  assert.notEqual(policyView(ctx, ctx.state, { env: {}, clock }).checkedAt, again.checkedAt, 'an edit of a changed file counts as a change');
  // A check that took long runs at most every 30 s, even when files change.
  const slow = () => { const t0 = now; now += 600; return t0; }; // each reading of the clock takes 600 ms
  write(root, 'src/ui/y.js', 'export const y = 1;\n'); now += 1000;
  const first = policyView(ctx, { ...ctx.state }, { env: {}, clock: (() => { let calls = 0; return () => (++calls === 1 ? now : slow()); })() });
  write(root, 'src/ui/x.js', "import { q } from '../db/q.js';\n"); now += 5000;
  assert.equal(policyView(ctx, ctx.state, { env: {}, clock }).checkedAt, first.checkedAt, 'a slow check is not repeated within 30 s');
  now += 30_000; const later = policyView(ctx, ctx.state, { env: {}, clock }); assert.notEqual(later.checkedAt, first.checkedAt); assert.equal(later.violations.filter((x) => x.code === 'BOUNDARY_VIOLATION').length, 3);
  // VS Code lists them and does not say "No violations".
  const nodes = flat(model.policyNodes({}, null, v)); assert.equal(nodes.find((n) => n.id === 'policy/violations').label, 'Violations (2)'); assert.ok(!nodes.some((n) => n.label === 'No violations'));
});

test('C2-4: a finding waiting for its re-review is counted and holds delivery in both views, as in the gate', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  ctx.store.transact((d) => { d.security['SEC-ffffffffffff'] = { id: 'SEC-ffffffffffff', kind: 'secrets', severity: 'high', title: 'Token in a test file', status: 'fix-review', task: 'T1', remediation: 'Remove it' }; });
  const gate = securityGate(ctx, structuredClone(ctx.state), () => {}, { env: {} });
  assert.deepEqual(gate.blocking, ['SEC-ffffffffffff'], 'the gate holds on it');
  const v = extraViews(ctx, { env: {} }); const s = v.security;
  assert.deepEqual(s.counts, { open: 0, review: 1, accepted: 0, fixed: 0 }); assert.equal(s.blocking, gate.blocking.length); assert.equal(s.findings[0].above, true); assert.equal(s.findings[0].task, 'T1');
  const nodes = flat(model.securityNodes({}, null, v)); const sum = nodes.find((n) => n.id === 'security/counts');
  assert.equal(sum.label, '0 open · 1 waiting for a re-review · 0 accepted · 0 fixed'); assert.notEqual(sum.icon, 'pass'); assert.equal(sum.description, '1 finding holds delivery');
  assert.match(nodes.find((n) => n.id === 'security/finding/SEC-ffffffffffff').description, /high · waiting for a re-review · above the policy limit, holds delivery/);
  // Whatever the gate counts, the view counts: here a finding of a scan the policy does not require is added.
  ctx.store.transact((d) => { d.security['SEC-aaaaaaaaaaaa'] = { id: 'SEC-aaaaaaaaaaaa', kind: 'sast', severity: 'high', title: 'Eval of input', status: 'open', remediation: 'Remove it' }; });
  assert.equal(extraViews(ctx, { env: {} }).security.blocking, securityGate(ctx, structuredClone(ctx.state), () => {}, { env: {} }).blocking.length);
  ctx.store.transact((d) => { delete d.security['SEC-aaaaaaaaaaaa']; });
  // Below the limit, it holds nothing, and the pass icon is back.
  ctx.store.transact((d) => { d.security['SEC-ffffffffffff'].severity = 'low'; });
  const low = extraViews(ctx, { env: {} }); assert.equal(low.security.blocking, 0); assert.deepEqual(securityGate(ctx, structuredClone(ctx.state), () => {}, { env: {} }).blocking, []);
  assert.equal(flat(model.securityNodes({}, null, low)).find((n) => n.id === 'security/counts').icon, 'pass');
  // An older service without "blocking": a finding waiting for its re-review still takes the pass icon away.
  assert.equal(flat(model.securityNodes({}, null, { security: { counts: { open: 0, review: 1, accepted: 0, fixed: 0 }, findings: [], scans: [] } })).find((n) => n.id === 'security/counts').icon, 'shield');
});

test('C1-8: the typed-only help names every kind the engine treats as typed only', () => {
  const ask = { approvals: [{ id: 'A-1', title: 'Run the migration', kind: 'migration', details: [] }] };
  const tip = flat(model.approvalNodes(ask, null, { typedOnly: Object.keys(TYPED_ONLY) })).find((n) => n.id === 'approvals/typed').tooltip;
  for (const words of ['the scope', 'designs', 'deployments', 'weaker policies', 'accepted security risks', 'destructive migrations', 'breaking API changes', 'extensions']) assert.ok(tip.includes(words), words);
  assert.match(flat(model.approvalNodes(ask, null, { typedOnly: ['migration', 'some-new-kind'] })).find((n) => n.id === 'approvals/typed').tooltip, /destructive migrations, migration history changes and runs outside development and some new kind count only/);
  const docs = fs.readFileSync(path.join(repo, 'docs', 'vscode-extension.md'), 'utf8').split('\n').find((l) => l.startsWith('| Approvals'));
  for (const words of ['migration', 'breaking API changes', 'extensions']) assert.ok(docs.includes(words), `the docs name ${words}`);
});

test('C1-9: the VS Code Design Studio shows the deployment design and says when a version is built on an older one', (t) => {
  const { root, ctx } = makeProject(t, { init: { design: true } });
  write(root, '.devpilot/docs/PRD.md', '# P\n\n- FR-1: Staff can request leave.\n'); write(root, '.devpilot/docs/ARCHITECTURE.md', '# A\n');
  write(root, '.devpilot/docs/deployment/DEPLOYMENT.md', '# Deployment\n'); write(root, '.devpilot/docs/deployment/deployment.json', '{"environments":[]}\n');
  for (const id of ['requirements', 'architecture', 'deployment']) assert.ok(snapshotArtifact(root, id)?.created, id);
  write(root, '.devpilot/docs/PRD.md', '# P\n\n- FR-1: Staff can request leave.\n- FR-2: Managers approve.\n'); assert.equal(snapshotArtifact(root, 'requirements')?.version.v, 2);
  start(ctx, [task('T1')]);
  const design = designView(ctx); assert.ok(design.artifacts.find((a) => a.id === 'deployment').versions[0].stale, 'the engine marks the deployment design stale');
  const all = flat(model.designNodes({ design: { enabled: true } }, design)); const by = (id) => all.find((n) => n.id === id);
  assert.ok(by('design/deployment'), 'a deployment group'); assert.match(by('design/deployment').description, /^v1 · .* · stale$/); assert.match(by('design/deployment').tooltip, /Built on an older requirements: v2 is newer/);
  assert.ok(all.some((n) => n.id === 'design/deployment/file/deployment/DEPLOYMENT.md'), 'its files'); assert.match(by('design/deployment/version/1').description, /stale/);
  assert.match(by('design/architecture/version/1').tooltip, /Built on an older requirements/);
  assert.equal(flat(model.designNodes({ design: { enabled: true } }, { artifacts: [] })).find((n) => n.id === 'design/deployment/empty').label, 'No deployment design stored yet');
});

test('C2-17: "Show the impact" takes a Windows relative path, and still refuses options, absolute paths and ".."', () => {
  assert.equal(model.impactTarget('src\\app.js'), 'src/app.js'); assert.equal(model.impactTarget(' FR-1 '), 'FR-1'); assert.equal(model.impactTarget('src/app.js'), 'src/app.js');
  for (const bad of ['C:\\x', '..\\secret', 'a\\..\\b', '\\\\server\\share', '\\x', '-x', '', undefined, 'a b', 'x'.repeat(201)]) assert.equal(model.impactTarget(bad), null, String(bad));
  const source = fs.readFileSync(path.join(repo, 'extensions', 'vscode', 'extension.js'), 'utf8');
  assert.match(source, /const target = model\.impactTarget\(what\); if \(!target\) return;\n\s*const r = await cliToOutput\(\['impact', target\]/);
});

test('C1-11, C5-11: the impact is not called read-only, and the extension README and CHANGELOG name the new views', () => {
  const source = fs.readFileSync(path.join(repo, 'extensions', 'vscode', 'extension.js'), 'utf8');
  assert.doesNotMatch(source, /read-only "impact"/); assert.match(source, /records the assessment in the journal/);
  const readme = fs.readFileSync(path.join(repo, 'extensions', 'vscode', 'README.md'), 'utf8'); const changes = fs.readFileSync(path.join(repo, 'extensions', 'vscode', 'CHANGELOG.md'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'extensions', 'vscode', 'package.json'), 'utf8'));
  for (const v of pkg.contributes.views.devpilot) assert.ok(readme.includes(`**${v.name}**`), `the README names ${v.name}`);
  assert.doesNotMatch(readme, /\*\*Delivery\*\*/); assert.match(readme, /Show the Impact of an ID or File/);
  for (const name of ['Approvals', 'Implementation Plan', 'Testing', 'Dependency Graph and Impact', 'Security Findings', 'Team', 'Policies', 'Deployment Readiness', 'Show the Impact']) assert.ok(changes.includes(name), `the CHANGELOG names ${name}`);
});

// ---- the dashboard page, run with a small stand-in for the browser's document ----
class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this.style = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...c) { for (const x of c) this.children.push(x instanceof FakeNode ? x : String(x)); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  set textContent(x) { this.children = [String(x)]; }
  get textContent() { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
}
const nodesOf = (n) => (n instanceof FakeNode ? [n, ...n.children.flatMap(nodesOf)] : []);
/** The page's script in a sandbox: no network (fetch records what it was asked for and answers "not found"), and its drawing functions reachable. */
function loadPage() {
  const page = fs.readFileSync(path.join(repo, 'src', 'dashboard', 'page.html'), 'utf8'); const script = page.split('<script>')[1].split('</script>')[0];
  const ids = new Map(); const document = { title: '', createElement: (t) => new FakeNode(t), getElementById: (id) => { if (!ids.has(id)) ids.set(id, new FakeNode('div')); return ids.get(id); } };
  const asked = []; const sources = [];
  const sandbox = { document, fetch: async (u) => { asked.push(u); return { ok: false, text: async () => '' }; }, EventSource: class { constructor(u) { this.url = u; this.onmessage = null; this.onerror = null; sources.push(this); } }, matchMedia: () => ({ matches: false }), addEventListener: () => {}, URLSearchParams, console };
  vm.createContext(sandbox); vm.runInContext(`${script}\n;globalThis.__page = { V, drawMore, more };`, sandbox);
  const p = sandbox.__page;
  return { asked, sources, byId: (id) => document.getElementById(id), draw(views) { p.V.views = views; p.drawMore(); return p.more; }, cards(root) { return Object.fromEntries(nodesOf(root).filter((n) => n.tag === 'section').map((s) => [s.children[0].textContent, s])); } };
}

test('C5-15, C1-3, C2-4, C1-4: the dashboard cards show what the views hold, from real records, and hold no control', async (t) => {
  const page = loadPage();
  assert.equal(page.draw(null).children.length, 0, 'nothing is shown without an answer'); assert.equal(page.draw({ error: 'x' }).children.length, 0);
  const { ctx } = await engineEvidence(t);
  ctx.store.transact((d) => { d.security['SEC-ffffffffffff'] = { id: 'SEC-ffffffffffff', kind: 'secrets', severity: 'high', title: 'Token in a test file', status: 'fix-review', task: 'T9', remediation: 'Remove it' }; });
  const views = JSON.parse(JSON.stringify(extraViews(ctx, { env: {} })));
  const cards = page.cards(page.draw(views));
  assert.deepEqual(Object.keys(cards).sort(), ['Audit trail', 'Dependency graph', 'Knowledge', 'Latest check results', 'Security findings'], 'no team card when team coordination is off, no policies card without a policy');
  const results = cards['Latest check results'].textContent;
  assert.match(results, /svcfailed.*external service failure · 2 attempts/); assert.match(results, /retrypassed on a retry/); assert.match(results, /flakyflaky: does not count as passing/);
  const sec = cards['Security findings'].textContent;
  assert.match(sec, /1 waiting for a re-review/); assert.match(sec, /1 finding\(s\) hold delivery under the policy/); assert.match(sec, /waiting for the re-review of T9, above the policy limit \(medium\): holds delivery/);
  // With a policy and a team, their cards appear; a violation is listed, not "No violations".
  const more = page.cards(page.draw({ ...views, team: { synced: null, developer: 'dev', members: [], conflicts: [], handedToMe: [] }, policies: { ...views.policies, any: true, violations: [{ code: 'BOUNDARY_VIOLATION', message: 'src/ui/v.js imports src/db/q.js' }], more: 2 } }));
  assert.ok(more.Team && more.Policies); assert.match(more.Policies.textContent, /src\/ui\/v\.js imports src\/db\/q\.js/); assert.match(more.Policies.textContent, /2 more: devpilot policy check/); assert.doesNotMatch(more.Policies.textContent, /No violations/);
  // An update from the service draws the overview, with its own cards, and asks for the views again.
  const page2 = loadPage(); assert.deepEqual(page2.asked.sort(), ['/api/design', '/api/views'], 'at once, beside the first update'); page2.asked.length = 0; await new Promise((r) => setImmediate(r));
  page2.sources[0].onmessage({ data: JSON.stringify(overview(ctx)) }); assert.ok(page2.asked.includes('/api/views'), 'the views are read again on every update');
  assert.ok(page2.cards(page2.byId('body')).Tasks, 'the overview is drawn');
  // Read only: no button, link handler or input in any of these cards.
  for (const n of nodesOf(page.draw(views))) { assert.notEqual(n.tag, 'button'); assert.notEqual(n.tag, 'input'); assert.ok(!Object.keys(n).some((k) => k.startsWith('on')), `${n.tag} has no handler`); }
});
