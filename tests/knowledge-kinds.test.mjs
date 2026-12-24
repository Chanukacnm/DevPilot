// The knowledge model's facts about the project as a whole (classification, sign-in, business logic, shared libraries,
// deployment, standards and technical debt), how they go stale, and how the model is kept current without being asked:
// at session start and before planning, in bounded time, skipping when another refresh runs and never failing the caller.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { git, makeProject, read, write } from './helpers.mjs';
import { FACT_KINDS, KNOWLEDGE_DIR, autoRefreshKnowledge, knowledgeText, lastAutoRefresh, readKnowledge, refreshKnowledge } from '../src/lib/knowledge.mjs';
import { loadSchema, validate } from '../src/lib/schema.mjs';
import { activate } from '../src/lib/activation.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { setRun, advance } from '../src/lib/engine.mjs';
import { initProject } from '../src/lib/bootstrap.mjs';
import { dependencyGraph } from '../src/lib/graph.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARK = ['TO', 'DO'].join(''); const FIX = ['FIX', 'ME'].join('');
const SARIF = JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'Semgrep' } }, results: [{ level: 'error', message: { text: 'a' } }, { level: 'warning', message: { text: 'b' } }] }] });
/**
 * Sets the modification time of project files (not .git or .devpilot). A file's size and time are recorded only once it
 * has not changed for a while, and saving new records counts as a refresh's unit of work; fixing the ages keeps a test
 * independent of how fast the machine runs it.
 */
function age(root, ms, files = null) {
  const when = new Date(Date.now() + ms);
  const walk = (dir) => { for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) { const rel = dir ? `${dir}/${e.name}` : e.name; if (['.git', '.devpilot'].includes(rel)) continue; if (e.isDirectory()) walk(rel); else fs.utimesSync(path.join(root, rel), when, when); } };
  if (files) for (const f of files) fs.utimesSync(path.join(root, f), when, when); else walk('');
}

function project(t) {
  return makeProject(t, { files: {
    'package.json': JSON.stringify({ name: 'shop', private: true, type: 'module', workspaces: ['packages/*'], dependencies: { express: '4', passport: '0.7' }, devDependencies: { eslint: '9', prettier: '3' }, scripts: { lint: 'eslint .' } }),
    'src/auth/middleware.mjs': 'export const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).end());\n',
    'src/orders/services/pricing.mjs': `// ${MARK} round half up\nexport const price = (x) => x;\n`, 'src/orders/total.mjs': `/** @deprecated use price */\nexport const total = (x) => x; // ${FIX} negative totals\n`,
    'src/common/format.mjs': 'export const format = (x) => String(x);\n',
    'packages/shared/package.json': JSON.stringify({ name: '@shop/shared' }), 'packages/shared/index.mjs': 'export const s = 1;\n', 'packages/app/package.json': JSON.stringify({ name: '@shop/app', dependencies: { '@shop/shared': '*' } }), 'packages/app/index.mjs': 'export const a = 1;\n',
    Dockerfile: 'FROM node:20-alpine\nEXPOSE 8080\n', '.github/workflows/ci.yml': 'name: ci\njobs:\n  test:\n    runs-on: ubuntu-latest\n', 'infra/main.tf': 'resource "x" "y" {}\n',
    '.eslintrc.json': '{}\n', '.prettierrc': '{}\n', 'reports/scan.sarif': SARIF,
  } });
}
const fact = (k, id) => k.facts.find((f) => f.id === id);

test('the new kinds are recorded with their evidence: classification, sign-in, business logic, libraries, deployment, standards and debt', (t) => {
  const { root, ctx } = project(t); const k = refreshKnowledge(ctx); assert.deepEqual(k.errors, []); assert.deepEqual(k.deferred, []);
  for (const kind of ['project', 'auth', 'logic', 'libraries', 'deployment', 'debt', 'standards']) { assert.ok(FACT_KINDS.includes(kind)); assert.ok(k.facts.some((f) => f.kind === kind), kind); }
  for (const f of k.facts) for (const e of f.evidence) assert.match(e.sha256, /^(?:[0-9a-f]{64}|missing)$/, `${f.id} ${e.path}`);
  const c = fact(k, 'project:classification'); assert.deepEqual(c.value.kinds.map((x) => x.kind), ['backend', 'api', 'monorepo']); assert.deepEqual(c.value.auth.map((x) => x.name), ['Passport']); assert.deepEqual(c.value.ci.map((x) => x.provider), ['GitHub Actions']);
  assert.ok(c.evidence.some((e) => e.path === 'package.json') && c.evidence.some((e) => e.path === '<listing>'));
  assert.deepEqual(fact(k, 'auth:Passport').value.evidence, ['package.json depends on passport']); assert.deepEqual(fact(k, 'auth:src/auth/middleware.mjs').value.markers, ['requireAuth']);
  assert.deepEqual(fact(k, 'auth:project').value.mechanisms, ['Passport']);
  assert.equal(fact(k, 'logic:src/orders/services').value.kind, 'services');
  assert.deepEqual(fact(k, 'libraries:packages/shared').value.usedBy, ['packages/app']); assert.equal(fact(k, 'libraries:src/common').value.kind, 'folder');
  assert.deepEqual(fact(k, 'deployment:Dockerfile').value, { file: 'Dockerfile', kind: 'container', tool: 'Docker', images: ['node:20-alpine'], ports: ['8080'] });
  assert.deepEqual(fact(k, 'deployment:.github/workflows/ci.yml').value.jobs, ['test']); assert.equal(fact(k, 'deployment:infra/main.tf').value.tool, 'Terraform');
  const eslint = fact(k, 'standards:ESLint').value; assert.deepEqual(eslint.config, ['.eslintrc.json']); assert.deepEqual(eslint.scripts, { 'package.json#lint': 'eslint .' }); assert.ok(fact(k, 'standards:Prettier'));
  // Debt only as the project states it: marker comments and deprecations counted per module, and a tool's report.
  const orders = fact(k, 'debt:src/orders').value; assert.deepEqual(orders.markers, { [MARK]: 1, [FIX]: 1 }); assert.equal(orders.deprecated, 1); assert.equal(orders.withMarkers, 2);
  assert.deepEqual(fact(k, 'debt:src/common').value.markers, {}); assert.deepEqual(fact(k, 'debt:report:reports/scan.sarif').value, { file: 'reports/scan.sarif', tool: 'Semgrep', format: 'sarif', readable: true, results: 2, byLevel: { error: 1, warning: 1 } });
  assert.deepEqual(validate(loadSchema('knowledge'), JSON.parse(read(root, `${KNOWLEDGE_DIR}/model.json`))), []);
  assert.match(knowledgeText(readKnowledge(ctx)), /debt\s+\d+ current/);
  // Deployment facts become deployment nodes of the graph.
  const g = dependencyGraph(ctx, { knowledge: readKnowledge(ctx) }); assert.equal(g.nodes.get('deployment:infra/main.tf')?.tool, 'Terraform');
});

test('the new facts go stale when their evidence changes, and a refresh derives only those again', (t) => {
  const { root, ctx } = project(t); refreshKnowledge(ctx);
  // A marker in a file that had none: only the debt of its module is stale.
  write(root, 'src/common/format.mjs', `export const format = (x) => String(x); // ${MARK} locale\n`);
  let k = readKnowledge(ctx); assert.deepEqual(k.stale, ['debt:src/common']); assert.deepEqual(fact(k, 'debt:src/common').changed, ['src/common/format.mjs']);
  let r = refreshKnowledge(ctx); assert.deepEqual(r.ran, ['debt']); assert.deepEqual(fact(r, 'debt:src/common').value.markers, { [MARK]: 1 }); assert.deepEqual(readKnowledge(ctx).stale, []);
  // A new sign-in library: the facts that read package.json are stale and the new mechanism appears.
  const pkg = JSON.parse(read(root, 'package.json')); pkg.dependencies.jsonwebtoken = '9'; write(root, 'package.json', JSON.stringify(pkg));
  k = readKnowledge(ctx); for (const id of ['auth:Passport', 'auth:project', 'project:classification', 'standards:ESLint']) assert.ok(k.stale.includes(id), id);
  assert.ok(!k.stale.includes('deployment:Dockerfile'), 'an unrelated fact stays current');
  r = refreshKnowledge(ctx); assert.ok(fact(r, 'auth:JWT')); assert.ok(!r.ran.includes('deployment'));
  // A deployment file that goes away is never reported as current; the refresh removes its fact.
  fs.rmSync(path.join(root, 'infra/main.tf')); k = readKnowledge(ctx); assert.ok(k.stale.includes('deployment:infra/main.tf')); assert.ok(k.outdated.includes('deployment'));
  r = refreshKnowledge(ctx); assert.ok(r.removed.includes('deployment:infra/main.tf'));
});

test('an automatic refresh is bounded: when time is short it does part, keeps the rest exactly as it was, and finishes later', (t) => {
  const { root, ctx } = project(t); let now = 0; const step = () => (now += 1000); // every look at the clock costs a second
  const first = autoRefreshKnowledge(ctx, { trigger: 'test', budgetMs: 10, clock: step });
  assert.equal(first.outcome, 'partial'); assert.deepEqual(first.ran, ['structure'], 'the first extractor always finishes, so each refresh makes progress'); assert.ok(first.deferred.includes('tests') && first.deferred.includes('debt'));
  let k = readKnowledge(ctx); assert.ok(k.facts.every((f) => f.kind === 'structure')); assert.ok(k.outdated.includes('debt'), 'what was left is reported as outdated');
  assert.equal(lastAutoRefresh(root).outcome, 'partial'); assert.match(knowledgeText(k), /Last automatic refresh: .*partial, left for later/);
  assert.equal(ctx.state.meta.knowledge.outcome, 'partial'); assert.ok(ctx.store.recent(5).some((e) => e.type === 'knowledge.refreshed' && /in part/.test(e.summary)));
  age(root, -3_600_000); // settled files: the full refresh records their size and time, so later checks need no new records
  const full = autoRefreshKnowledge(ctx, { trigger: 'test', budgetMs: 120_000 }); assert.equal(full.outcome, 'refreshed'); assert.deepEqual(full.deferred, []); assert.equal(readKnowledge(ctx).outdated.length, 0);
  // A stale fact of an extractor that had to wait stays stale: it is neither dropped nor passed on as current.
  write(root, 'src/common/format.mjs', `export const format = (x) => String(x); // ${MARK} later\n`); write(root, 'src/base.mjs', 'export const base = 2;\n');
  age(root, 60_000, ['src/common/format.mjs', 'src/base.mjs']); // just changed, however long the machine takes: not recorded yet
  const part = autoRefreshKnowledge(ctx, { trigger: 'test', budgetMs: 10, clock: step }); assert.equal(part.outcome, 'partial'); assert.deepEqual(part.ran, ['tests']); assert.ok(part.deferred.includes('debt'));
  k = readKnowledge(ctx); assert.equal(fact(k, 'debt:src/common').status, 'stale'); assert.equal(fact(k, 'debt:src').status, 'stale'); assert.equal(fact(k, 'tests:tests/base.test.mjs').status, 'current');
  assert.equal(autoRefreshKnowledge(ctx, { trigger: 'test', budgetMs: 120_000 }).outcome, 'refreshed'); k = readKnowledge(ctx); assert.deepEqual(k.stale, []); assert.deepEqual(fact(k, 'debt:src/common').value.markers, { [MARK]: 1 });
  // Nothing new: nothing is derived and the journal does not hear of it.
  const seq = ctx.store.recent(1)[0].seq; const quiet = autoRefreshKnowledge(ctx, { trigger: 'test', budgetMs: 120_000 }); assert.equal(quiet.changed, false); assert.equal(ctx.store.recent(1)[0].seq, seq);
});

test('an automatic refresh never blocks or fails its caller: another refresh running is skipped and recorded, an error is recorded', (t) => {
  const { root, ctx } = project(t);
  const lock = path.join(root, KNOWLEDGE_DIR, 'refresh.lock'); fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: 'here', token: 'held', at: Date.now() }));
  const started = performance.now(); const r = autoRefreshKnowledge(ctx, { trigger: 'session startup' });
  assert.ok(performance.now() - started < 2000, 'it did not wait for the other refresh'); assert.equal(r.outcome, 'skipped'); assert.match(r.reason, /another refresh/);
  assert.equal(lastAutoRefresh(root).outcome, 'skipped'); assert.ok(ctx.store.recent(3).some((e) => e.type === 'knowledge.refreshed' && /skipped \(session startup\)/.test(e.summary)));
  assert.ok(!fs.existsSync(path.join(root, KNOWLEDGE_DIR, 'model.json')), 'nothing was built meanwhile'); fs.rmSync(lock);
  // A folder that cannot be written: the refresh fails, says so, and the caller goes on.
  const broken = Object.create(ctx, { root: { value: `${root}\0missing` } });
  const f = autoRefreshKnowledge(broken, { trigger: 'before plan' }); assert.equal(f.outcome, 'failed'); assert.ok(f.reason.length > 0); assert.equal(ctx.state.meta.knowledge.outcome, 'failed');
  assert.ok(ctx.store.recent(3).some((e) => e.type === 'knowledge.refreshed' && /failed \(before plan\)/.test(e.summary)));
  // An extractor that fails is reported with the refresh, which goes on with the others.
  const noConfig = Object.create(ctx, { config: { get() { throw new Error('the configuration cannot be read'); } } });
  const e = autoRefreshKnowledge(noConfig, { trigger: 'test', budgetMs: 120_000 }); assert.ok(e.errors.length); assert.match(e.errors[0], /cannot be read/);
});

test('the session-start hook keeps the knowledge current, and the engine refreshes it before planning', async (t) => {
  const { root, ctx } = project(t); activate(ctx, { env: { CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') } });
  const hook = (source) => spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'session-start'], { input: JSON.stringify({ cwd: root, session_id: 'session-9', source }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') } });
  const r = hook('startup'); assert.equal(r.status, 0, r.stderr); assert.match(JSON.parse(r.stdout).hookSpecificOutput.hookEventName, /SessionStart/);
  const a = lastAutoRefresh(root); assert.equal(a.trigger, 'session startup'); assert.ok(['refreshed', 'partial'].includes(a.outcome)); assert.ok(fs.existsSync(path.join(root, KNOWLEDGE_DIR, 'model.json')));
  // After compaction the session goes on: no refresh then.
  fs.rmSync(path.join(root, KNOWLEDGE_DIR, 'auto.json')); assert.equal(hook('compact').status, 0); assert.equal(lastAutoRefresh(root), null);
  // A stage that studies the project or plans gets a current model first, and its packet the analysis with evidence.
  const dir = path.join(root, '..', `${path.basename(root)}-plan`); fs.mkdirSync(dir); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'user.name', 'Sample Developer'); git(dir, 'config', 'user.email', 'dev@example.invalid');
  write(dir, 'package.json', JSON.stringify({ name: 'x', type: 'module', dependencies: { fastify: '4' } })); write(dir, 'src/a.mjs', 'export const a = 1;\n'); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'Existing');
  initProject(dir, { name: 'Planned', idea: 'Add a report', settings: { capabilities: { enabled: false } } }); const p = createContext(dir, { session: 's1' });
  activate(p, { env: { CLAUDE_CONFIG_DIR: path.join(dir, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(dir, '.no-managed') } }); claimCoordinator(p); setRun(p, 'running');
  const out = await advance(p); const stage = out.started.find((w) => w.stage === 'discovery'); assert.ok(stage, 'the discovery stage started');
  assert.equal(lastAutoRefresh(dir).trigger, 'before discovery'); assert.match(read(dir, stage.packet), /## What DevPilot found in the project\n\nStatus: existing[\s\S]*Kinds: backend \(package\.json depends on fastify\)/);
});
