// Risk-based model requests and workflow modes. Both map onto the existing engine: nothing here skips a review, a test or an approval.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeProject, read, start, task, tempDir, write } from './helpers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { agentStarted, dispatch, launchDecision } from '../src/lib/workers.mjs';
import { createContext } from '../src/lib/context.mjs';
import { normaliseConfig, policyFingerprint, recommendWorkflow, riskTier, saveConfig, topFolders, withWorkflow } from '../src/lib/config.mjs';
import { scopeApproval } from '../src/lib/approvals.mjs';
import { overview, statusText } from '../src/lib/report.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...args], { cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'session-1', CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: cwd, DEVPILOT_MANAGED_DIR: cwd } });
const raw = (root) => JSON.parse(read(root, '.devpilot/config.json'));
const builders = (r) => Object.fromEntries(r.started.filter((w) => w.role === 'builder').map((w) => [w.item, w]));

// ---- models ------------------------------------------------------------------------------------------------------------

test('manual policy, the default, requests only a model named for the role, as before', async (t) => {
  const a = makeProject(t); start(a.ctx, [task('T1')]);
  assert.equal(a.ctx.config.models.policy, 'manual');
  assert.equal(builders(await advance(a.ctx)).T1.model, null, 'no model is requested without a role setting');
  const b = makeProject(t, { settings: { models: { builder: 'opus' } } }); start(b.ctx, [task('T1')]);
  assert.deepEqual(builders(await advance(b.ctx)).T1.model, { requested: 'opus', tier: null, reason: 'models.builder is set' });
});

test('auto policy chooses a tier from the risk of the work and shows it in status', async (t) => {
  const { ctx } = makeProject(t, { settings: { models: { policy: 'auto' }, concurrency: { maxWorkers: 5, reviewers: 2, testRunners: 2 } } });
  start(ctx, [task('H1', { risk: 'high' }), task('N1'), task('D1', { role: 'documentation', files: ['docs/d1.md'], tests: [] }), task('X1', { files: ['src/x1.mjs', 'tests/x1.test.mjs', 'lib/x1.mjs', 'web/x1.mjs'] }), task('Y1', { files: ['src/y1.mjs', 'tests/y1.test.mjs', 'docs/y1.md'] })]);
  const w = builders(await advance(ctx));
  assert.deepEqual([w.H1.model.tier, w.H1.model.requested], ['strong', 'opus']); assert.match(w.H1.model.reason, /high risk/);
  assert.deepEqual([w.N1.model.tier, w.N1.model.requested], ['standard', 'sonnet']);
  assert.equal(w.D1.agent, 'documentation-writer'); assert.deepEqual([w.D1.model.tier, w.D1.model.requested], ['light', 'haiku']);
  assert.equal(w.X1.model.tier, 'strong'); assert.match(w.X1.model.reason, /3 top-level folders/); assert.equal(w.Y1.model.tier, 'standard', 'code with its tests and documents is one module');
  const o = overview(ctx).workers.find((x) => x.item === 'H1'); assert.equal(o.model, 'opus', 'overview keeps the model as text'); assert.equal(o.modelTier, 'strong'); assert.equal(o.modelReported, null);
  assert.match(statusText(ctx), /H1 \(starting, now\), model requested: opus \(strong\)/);
  assert.equal(Object.values(ctx.state.workers).some((x) => x.model?.reported), false, 'nothing claims which model ran');
});

test('a model named for a role wins over the tier, and the tier names are configurable', async (t) => {
  const { ctx } = makeProject(t, { settings: { models: { policy: 'auto', builder: 'haiku', strong: 'opus[1m]' } } });
  start(ctx, [task('H1', { risk: 'high' }), task('N1')]);
  const w = builders(await advance(ctx));
  assert.equal(w.H1.model.requested, 'haiku'); assert.equal(w.H1.model.tier, 'strong'); assert.match(w.H1.model.reason, /models\.builder is set, which wins over the strong tier/);
  assert.equal(normaliseConfig({ schema: 1, models: { policy: 'auto' } }).models.strong, 'opus');
  assert.throws(() => normaliseConfig({ schema: 1, models: { policy: 'sometimes' } }), /models\.policy/);
});

test('the tier rules: design stages, security, repeated failures, migrations, cross-module, light work', () => {
  for (const stage of ['architecture', 'data-model', 'architecture-review']) assert.equal(riskTier({ role: 'analyst', stage }).tier, 'strong', stage);
  assert.equal(riskTier({ role: 'analyst', stage: 'plan' }).tier, 'standard');
  assert.equal(riskTier({ role: 'reviewer', agent: 'security-reviewer' }).tier, 'strong');
  assert.equal(riskTier({ role: 'reviewer', agent: 'focused-reviewer', covers: ['R3'], securitySensitive: true }).tier, 'strong');
  assert.equal(riskTier({ role: 'fixer', agent: 'fixer', attempts: 1 }).tier, 'standard');
  assert.equal(riskTier({ role: 'fixer', agent: 'fixer', attempts: 2 }).tier, 'strong');
  assert.equal(riskTier({ role: 'builder', itemRole: 'database', files: ['db/migrations/001.sql'] }).tier, 'strong');
  assert.equal(riskTier({ role: 'builder', itemRole: 'integration', files: ['src/auth/client.mjs'] }).tier, 'strong');
  assert.equal(riskTier({ role: 'builder', itemRole: 'database', files: ['src/db/query.mjs'] }).tier, 'standard');
  assert.equal(riskTier({ role: 'builder', agent: 'documentation-writer', itemRole: 'documentation', risk: 'high' }).tier, 'strong');
  assert.equal(riskTier({ role: 'reviewer', reviewMode: 'confirm', changed: 0 }).tier, 'light');
  assert.equal(riskTier({ role: 'reviewer', reviewMode: 'confirm', changed: 2 }).tier, 'standard');
  assert.equal(riskTier({ role: 'other', summary: true }).tier, 'light');
  assert.deepEqual(topFolders(['README.md', 'src/a.mjs', 'src/b.mjs', './tests/a.test.mjs']), ['src', 'tests']);
});

test('the model passed to the Agent tool is recorded as passed; only a model Claude Code reports counts as reported', async (t) => {
  const { ctx } = makeProject(t, { settings: { models: { policy: 'auto' } } }); start(ctx, [task('T1'), task('T2')]);
  const [a, b] = (await advance(ctx)).started;
  assert.equal(launchDecision(ctx, { prompt: a.prompt, agentType: `devpilot:${a.agent}`, toolUseId: 'tool-a', model: 'sonnet' }).allow, true);
  agentStarted(ctx, { agentId: 'agent-a', agentType: `devpilot:${a.agent}` });
  const x = ctx.state.workers[a.id].model; assert.equal(x.passed, 'sonnet'); assert.equal(x.requested, 'sonnet'); assert.equal('reported' in x, false);
  assert.equal(launchDecision(ctx, { prompt: b.prompt, agentType: `devpilot:${b.agent}`, toolUseId: 'tool-b' }).allow, true);
  agentStarted(ctx, { agentId: 'agent-b', agentType: `devpilot:${b.agent}`, model: 'claude-sonnet-x' });
  const y = ctx.state.workers[b.id].model; assert.equal(y.reported, 'claude-sonnet-x'); assert.equal('passed' in y, false);
});

// ---- workflows ---------------------------------------------------------------------------------------------------------

test('workflows map onto existing settings, fill only what is open and refuse contradictions', () => {
  const c = (x) => normaliseConfig({ schema: 1, ...x });
  assert.equal(c({}).workflow, 'auto');
  assert.equal(policyFingerprint(c({})), policyFingerprint(c({ workflow: 'auto' })), 'approvals from before workflows stay valid');
  assert.notEqual(policyFingerprint(c({})), policyFingerprint(c({ workflow: 'feature' })), 'another workflow needs a new approval');
  assert.equal(c({ workflow: 'enterprise' }).mode, 'strict'); assert.equal(c({ workflow: 'audit' }).mode, 'advisory');
  assert.equal(c({ workflow: 'feature' }).design.firstEnabled, true); assert.equal(c({ workflow: 'quick-fix' }).design.firstEnabled, false);
  assert.equal(c({ workflow: 'quick-fix', mode: 'strict' }).mode, 'strict', 'a stricter choice is kept');
  assert.throws(() => c({ workflow: 'enterprise', mode: 'autonomous' }), /workflow: "enterprise" needs mode "strict"/);
  assert.throws(() => c({ workflow: 'audit', mode: 'autonomous' }), /needs mode "advisory"/);
  assert.throws(() => c({ workflow: 'feature', design: { firstEnabled: false } }), /design\.firstEnabled on/);
  assert.throws(() => c({ workflow: 'team' }), /team\.enabled on/);
  assert.throws(() => withWorkflow({ schema: 1 }, 'team'), /turn it on yourself[\s\S]*Nothing was changed/);
  assert.throws(() => withWorkflow({ schema: 1 }, 'turbo'), /not a workflow/);
  const e = withWorkflow({ schema: 1, mode: 'autonomous' }, 'enterprise'); assert.deepEqual(e.changes.map((x) => [x.key, x.to]), [['mode', 'strict'], ['design.firstEnabled', true]]);
  const r = withWorkflow(e.raw, 'recovery'); assert.equal(r.raw.recoveryFrom, 'enterprise');
  assert.equal(policyFingerprint(normaliseConfig(r.raw)), policyFingerprint(normaliseConfig(e.raw)), 'recovery is a pause, not another policy');
  assert.equal(withWorkflow(r.raw, 'recovery').raw.recoveryFrom, 'enterprise', 'recovery twice keeps where it returns to');
});

test('workflows choose the planning stages', (t) => {
  const stages = (settings) => Object.keys(makeProject(t, { settings }).ctx.state.stages);
  assert.deepEqual(stages({ workflow: 'quick-fix' }), ['plan', 'plan-review']);
  const feature = stages({ workflow: 'feature' }); assert.ok(feature.includes('discovery') && feature.includes('ux-design') && feature.includes('data-model')); assert.equal(feature.includes('stack'), false);
  const full = stages({ workflow: 'full' }); assert.ok(full.includes('stack') && full.includes('ux-design') && full.includes('architecture-review'));
  assert.deepEqual(stages({}), ['discovery', 'requirements', 'requirements-review', 'plan', 'plan-review'], 'auto keeps the stages of before');
});

test('enterprise: each task needs its own approval and a high-risk task gets a security approval gate', async (t) => {
  const { ctx } = makeProject(t, { settings: { workflow: 'enterprise' } });
  assert.equal(ctx.config.mode, 'strict'); assert.deepEqual(ctx.config.design.gates, ['requirements', 'design', 'architecture']);
  start(ctx, [task('H1', { risk: 'high' }), task('N1')]);
  assert.deepEqual(ctx.state.items.H1.gates.map((g) => g.kind), ['security-approval']); assert.deepEqual(ctx.state.items.N1.gates, []);
  assert.equal((await advance(ctx)).started.filter((w) => w.role === 'builder').length, 0, 'strict: the scope approval alone starts no task');
});

test('audit really starts no builder, even with a scope approved before the switch', async (t) => {
  const { ctx } = makeProject(t, { settings: { workflow: 'audit' } }); start(ctx, [task('T1')]);
  assert.equal(ctx.config.mode, 'advisory');
  assert.equal((await advance(ctx)).started.length, 0); assert.equal(dispatch(ctx).started.length, 0);
  const b = makeProject(t); start(b.ctx, [task('T1')]); assert.equal(scopeApproval(b.ctx).current.length, 1);
  saveConfig(b.root, withWorkflow(raw(b.root), 'audit').raw); const c = createContext(b.root, { session: 'session-1' });
  assert.equal((await advance(c)).started.filter((w) => w.role === 'builder').length, 0); assert.equal(dispatch(c).started.length, 0);
  assert.equal(Object.values(c.state.workers).some((w) => w.role === 'builder'), false);
});

test('devpilot mode: set goes through the configuration and asks again, team is refused honestly, recovery pauses until resume', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); assert.equal(scopeApproval(ctx).current.length, 1);
  const set = cli(root, 'mode', 'set', 'enterprise'); assert.equal(set.status, 0, set.stderr); assert.match(set.stdout, /Workflow: enterprise[\s\S]*mode: "autonomous" → "strict"/);
  let c = createContext(root, { session: 'session-1' }); assert.equal(c.config.workflow, 'enterprise'); assert.equal(c.config.mode, 'strict');
  assert.equal(scopeApproval(c).current.length, 0, 'the approval was for the policy before');
  assert.equal(Object.values(c.state.approvals).filter((a) => a.kind === 'scope' && a.status === 'pending').length, 1, 'a new approval is asked');
  const team = cli(root, 'mode', 'set', 'team'); assert.equal(team.status, 1); assert.match(team.stderr, /team\.enabled on[\s\S]*Nothing was changed/); assert.equal(raw(root).workflow, 'enterprise');
  const bad = cli(root, 'mode', 'set', 'turbo'); assert.equal(bad.status, 1); assert.match(bad.stderr, /not a workflow/);
  const fp = policyFingerprint(c.config);
  const rec = cli(root, 'mode', 'set', 'recovery'); assert.equal(rec.status, 0, rec.stderr); assert.match(rec.stdout, /Recovery\. Nothing new starts[\s\S]*Saved state[\s\S]*returns to the workflow enterprise/);
  c = createContext(root, { session: 'session-1' }); assert.equal(c.state.meta.run.state, 'paused'); assert.equal(c.config.recoveryFrom, 'enterprise'); assert.equal(policyFingerprint(c.config), fp);
  assert.equal((await advance(c)).started.length, 0); assert.equal(dispatch(c).started.length, 0);
  assert.match(launchDecision(c, { prompt: 'x', agentType: 'devpilot:builder', toolUseId: 'u-1' }).reason, /paused|recovery/);
  const st = cli(root, 'status'); assert.match(st.stdout, /Workflow: recovery\. Nothing new starts until you resume/);
  const res = cli(root, 'resume'); assert.equal(res.status, 0, res.stderr);
  c = createContext(root, { session: 'session-1' }); assert.equal(c.config.workflow, 'enterprise'); assert.equal('recoveryFrom' in raw(root), false); assert.equal(c.state.meta.run.state, 'running');
  const show = cli(root, 'mode'); assert.match(show.stdout, /Workflow: enterprise, mode: strict[\s\S]*quick-fix/);
});

test('devpilot mode recommend gives a labelled heuristic with reasons', (t) => {
  const { root } = makeProject(t);
  const fix = cli(root, 'mode', 'recommend', '--goal', 'fix the typo in the greeting'); assert.equal(fix.status, 0, fix.stderr);
  assert.match(fix.stdout, /^Recommendation \(a heuristic from project facts, not a decision\): quick-fix[\s\S]*the goal says "fix"[\s\S]*devpilot mode set quick-fix/);
  assert.match(cli(root, 'mode', 'recommend', '--goal', 'add export of reports to CSV').stdout, /: feature\n/);
  const empty = tempDir(t); write(empty, 'notes.txt', 'ideas\n'); assert.match(cli(empty, 'mode', 'recommend', '--goal', 'a booking app').stdout, /: full\n[\s\S]*no code yet/);
  assert.equal(recommendWorkflow({ hasCode: true, interrupted: 2, goal: 'fix a bug' }).workflow, 'recovery');
  assert.equal(recommendWorkflow({ hasCode: true, teamEnabled: true, goal: 'add search' }).workflow, 'team');
  assert.equal(recommendWorkflow({ hasCode: true, goal: 'audit the payment module' }).workflow, 'audit');
  assert.equal(recommendWorkflow({ hasCode: true, goal: 'add consent records for GDPR' }).workflow, 'enterprise');
  assert.equal(recommendWorkflow({ hasCode: true, goal: 'build a new app for field visits from scratch' }).workflow, 'full');
  assert.equal(recommendWorkflow({ hasCode: true, goal: `fix ${'and change many things '.repeat(8)}` }).workflow, 'feature', 'a long goal is not a quick fix');
});

test('init --workflow sets the workflow, and a contradicting --mode is refused', (t) => {
  const a = tempDir(t); const ok = cli(a, 'init', '--idea', 'Check the code base', '--workflow', 'audit'); assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Workflow: audit/); assert.equal(normaliseConfig(JSON.parse(read(a, '.devpilot/config.json'))).mode, 'advisory');
  const b = tempDir(t); const no = cli(b, 'init', '--idea', 'x', '--workflow', 'enterprise', '--mode', 'autonomous'); assert.equal(no.status, 1); assert.match(no.stderr, /needs mode "strict"/);
  const c = tempDir(t); assert.match(cli(c, 'init', '--workflow', 'recovery').stderr, /nothing to recover/);
});
