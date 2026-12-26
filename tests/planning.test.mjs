import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { approveAll, drive, finish, git, launch, read, tempDir, write } from './helpers.mjs';
import { acceptPlan, applyStage, importConfigured, initProject, replan } from '../src/lib/bootstrap.mjs';
import { activate } from '../src/lib/activation.mjs';
import { advance } from '../src/lib/engine.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { PRECEDENCE, authorityOf, classify, coverage, importSource, relevantInstructions, statements } from '../src/lib/registry.mjs';
import { detectProject } from '../src/lib/detect.mjs';

const env = (root) => ({ CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') });
function fresh(t, init = {}, files = {}) {
  const root = tempDir(t); if (Object.keys(files).length) { git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid'); for (const [f, s] of Object.entries(files)) write(root, f, s); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Existing'); }
  const r = initProject(root, { name: 'Leave desk', settings: { capabilities: { enabled: false } }, ...init }); if (!Object.keys(files).length) { git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid'); } const ctx = createContext(root, { session: 's1' }); activate(ctx, { env: env(root) }); claimCoordinator(ctx); return { root, ctx, r };
}
const PRD = '# Leave desk\n\n## Functional requirements\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n\n## Security and privacy\n\n- SEC-1: Only the manager of a person must see the reason for leave.\n';
const PLAN = { objective: 'Leave desk', items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, { id: 'T1', kind: 'task', parent: 'E1', title: 'Requests', requirements: ['FR-1'], files: ['src/t1.mjs', 'tests/t1.test.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['Dates are checked'] }, { id: 'T2', kind: 'task', parent: 'E1', title: 'Approval', requirements: ['FR-2', 'SEC-1'], dependsOn: ['T1'], risk: 'high', files: ['src/t2.mjs', 'tests/t2.test.mjs'], tests: ['tests/t2.test.mjs'], acceptance: ['Only the manager decides'] }] };
const doc = (root, name, text) => write(root, `.devpilot/docs/${name}`, text);
const clean = { status: 'completed', summary: 'clean', verdict: 'pass', findings: [] };
/** One planning agent for each stage. `hooks` can replace what a stage does. */
const planner = (root, hooks = {}, seen = []) => ({ stage({ w, ctx }) {
  seen.push(w.stage); const packet = read(root, w.packet); if (hooks[w.stage]) { const r = hooks[w.stage]({ w, ctx, packet, n: seen.filter((x) => x === w.stage).length }); if (r) return r; }
  if (w.stage.endsWith('-review')) return clean; const D = { requirements: ['PRD.md', PRD], discovery: ['EXISTING.md', '# What exists\n\nOne module with a test.\n'], stack: ['TECH_STACK.md', '# Stack\n\nNode.js with node:test.\n'], architecture: ['ARCHITECTURE.md', '# Architecture\n\nTwo modules in src.\n'], plan: ['plan.json', JSON.stringify(PLAN)] }[w.stage]; doc(root, ...D);
  return { status: 'completed', summary: `${w.stage} written`, documents: [`.devpilot/docs/${D[0]}`], assumptions: w.stage === 'requirements' ? ['One manager for each person'] : [], ...(w.stage === 'stack' ? { tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } } : {}) };
} });

test('an idea in an empty folder becomes reviewed documents, a plan, one approval and finished work', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'A small tool where staff request leave and managers approve it' }); assert.equal(ctx.config.project.type, 'new'); const seen = []; const roles = planner(root, {}, seen); await drive(ctx, roles);
  assert.deepEqual(seen, ['requirements', 'requirements-review', 'stack', 'architecture', 'architecture-review', 'plan', 'plan-review']); assert.match(read(root, '.devpilot/packets/W-1.md'), /staff request leave/); assert.doesNotMatch(read(root, '.devpilot/packets/W-3.md'), /in the user's words/);
  const pending = Object.values(ctx.state.approvals).filter((a) => a.status === 'pending'); // One approval for everything, and on main (a protected branch) committing there is its own typed approval, asked right after it.
  assert.deepEqual(pending.map((a) => a.kind), ['scope', 'protected-branch'], 'one scope approval, then the separate one for committing on main'); assert.equal(pending[1].items.branch, 'main'); assert.equal(Object.values(ctx.state.workers).some((w) => w.role === 'builder'), false, 'nothing is built before it');
  for (const f of ['IMPLEMENTATION_PLAN.md', 'TASKS.md', 'TEST_STRATEGY.md', 'REVIEW_POLICY.md', 'DELIVERY_POLICY.md', 'DECISIONS.md', 'PROJECT_STATUS.md']) assert.ok(fs.existsSync(path.join(root, '.devpilot/docs', f)), f); assert.match(read(root, '.devpilot/docs/DECISIONS.md'), /One manager for each person/);
  approveAll(ctx); await drive(ctx, roles); assert.equal(ctx.state.items.T2.delivery, 'committed'); assert.deepEqual(coverage(ctx.state).rows.map((r) => r.state), ['verified', 'verified', 'verified']); assert.equal(git(root, 'status', '--porcelain'), '');
});

test('review findings send a document back with the finding, and an endless loop ends with a question', async (t) => {
  const bad = { status: 'completed', summary: 'gap', verdict: 'changes_requested', findings: [{ severity: 'high', title: 'Nobody can cancel a request', expected: 'a cancel rule', actual: 'none' }] }; let again = '';
  const a = fresh(t, { idea: 'Leave requests' }); const seen = []; await drive(a.ctx, planner(a.root, { requirements: ({ packet, n }) => { if (n === 2) again = packet; }, 'requirements-review': ({ n }) => (n === 1 ? bad : null) }, seen)); assert.deepEqual(seen.slice(0, 4), ['requirements', 'requirements-review', 'requirements', 'requirements-review']); assert.match(again, /Nobody can cancel a request/);
  const b = fresh(t, { idea: 'Leave requests' }); await drive(b.ctx, planner(b.root, { 'requirements-review': () => bad })); const open = Object.values(b.ctx.state.blockers).filter((x) => x.status === 'open'); assert.equal(open.length, 1); assert.match(open[0].title, /remain after 3 rounds/);
});

test('stage results that are incomplete, misplaced or unsafe are refused', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const w = (await advance(ctx)).started[0]; const id = launch(ctx, w); const give = (r) => finish(ctx, w, id, { status: 'completed', summary: 's', ...r }); const no = (r, re) => { let m; try { const x = give(r); m = x.accepted ? 'accepted' : x.reason; } catch (e) { m = e.message; } assert.match(m, re); };
  no({}, /was not written/); doc(root, 'PRD.md', '# Title only\n\nA long text without any numbered statement in it.\n'); no({}, /No requirement was found/); doc(root, 'PRD.md', `${PRD}\nkey ghp_${'a1B2'.repeat(9)}\n`); no({}, /secret/);
});

test('plans that drop a requirement, repeat an ID, loop or leave the project are refused', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'x' }); doc(root, 'PRD.md', PRD); ctx.store.transact((d, emit) => importSource(ctx, d, emit, '.devpilot/docs/PRD.md')); const tryPlan = (change, skip = []) => { const p = structuredClone(PLAN); change(p.items, p); try { ctx.store.transact((d, emit) => { acceptPlan(ctx, d, emit, p, skip); throw new Error('accepted'); }); } catch (e) { return e.message; } return ''; };
  assert.equal(tryPlan(() => {}), 'accepted'); assert.match(tryPlan((i) => { i[2].requirements = ['FR-2']; }), /SEC-1/); assert.equal(tryPlan((i) => { i[2].requirements = ['FR-2']; }, [{ id: 'SEC-1', reason: 'Handled by the identity service' }]), 'accepted'); assert.match(tryPlan((i) => i.push({ ...i[1] })), /T1/); assert.match(tryPlan((i) => { i[1].dependsOn = ['T2']; }), /circ|cycle|loop|each other/i); assert.match(tryPlan((i) => { i[1].dependsOn = ['T99']; }), /T99/); assert.match(tryPlan((i) => { i[1].files = ['../other/x.mjs']; }), /outside|\.\./); assert.match(tryPlan((i) => { i[1].acceptance = []; }), /accept/i);
});

test('an existing project keeps its stack: it is studied first, and there is no architecture stage', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Add leave requests' }, { 'package.json': '{"name":"x","type":"module","scripts":{"lint":"eslint ."}}', 'src/a.mjs': 'export const a = 1;\n', 'tests/a.test.mjs': "import test from 'node:test';\ntest('a', () => {});\n", 'CONTRIBUTING.md': '# Rules\n\n- Never log personal data.\n- Tests must live next to the feature.\n' }); const before = read(root, 'src/a.mjs'); assert.equal(ctx.config.project.type, 'existing'); assert.deepEqual(ctx.config.sources.instructions, ['CONTRIBUTING.md']);
  const seen = []; await drive(ctx, planner(root, {}, seen)); assert.deepEqual(seen, ['discovery', 'requirements', 'requirements-review', 'plan', 'plan-review']); assert.match(read(root, '.devpilot/packets/W-2.md'), /Never log personal data/); assert.equal(read(root, 'src/a.mjs'), before);
});

test('setting up again changes nothing, and unsafe starting points are refused', (t) => {
  const { root, ctx } = fresh(t, { idea: 'x' }); const cfg = read(root, '.devpilot/config.json'); const r = initProject(root, { name: 'Other', idea: 'y' }); assert.equal(r.fresh, false); assert.equal(read(root, '.devpilot/config.json'), cfg); assert.equal(ctx.state.meta.idea, 'x');
  const dir = tempDir(t); write(dir, 'src/a.js', 'x'); assert.throws(() => initProject(dir), /no commits yet/); fs.mkdirSync(path.join(root, 'sub')); assert.throws(() => initProject(path.join(root, 'sub')), /top folder/);
});

test('a new goal plans again and keeps finished work', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const roles = planner(root); await drive(ctx, roles); approveAll(ctx); await drive(ctx, roles); const sha = ctx.state.items.T1.commit; ctx.store.transact((d, emit) => replan(d, emit, ctx.config, { idea: 'Also show a calendar' })); let packet = '';
  await drive(ctx, planner(root, { requirements: ({ packet: p }) => { packet = p; doc(root, 'PRD.md', `${PRD}\n## More functional requirements\n\n- FR-3: Everybody sees a calendar of approved leave.\n`); return { status: 'completed', summary: 'more', documents: ['.devpilot/docs/PRD.md'] }; }, plan: () => { doc(root, 'plan.json', JSON.stringify({ objective: 'Leave desk', items: [{ id: 'T3', kind: 'task', parent: 'E1', title: 'Calendar', requirements: ['FR-3'], dependsOn: ['T2'], files: ['src/t3.mjs', 'tests/t3.test.mjs'], tests: ['tests/t3.test.mjs'], acceptance: ['Approved leave is shown'] }] })); return { status: 'completed', summary: 'more', documents: ['.devpilot/docs/plan.json'] }; } })); assert.match(packet, /Also show a calendar/); assert.equal(ctx.state.items.T3.impl, 'proposed', 'new scope waits for approval'); approveAll(ctx); await drive(ctx, roles); assert.equal(ctx.state.items.T3.delivery, 'committed'); assert.equal(ctx.state.items.T1.commit, sha);
});

test('statements keep their IDs when documents change, and affected tasks are named', (t) => {
  const { root, ctx } = fresh(t, { idea: 'x' }); const imp = () => ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'spec.md')); write(root, 'spec.md', '# Requirements\n\n- The export must contain every row.\n- Files must be encrypted at rest.\n- R-7: Users can sign out.\n\n```\n- must not be read\n```\n'); assert.deepEqual(imp().added, ['REQ-001', 'REQ-002', 'R-7']); assert.equal(imp().unchanged, true); ctx.store.transact((d) => { d.items.T1 = { id: 'T1', kind: 'task', parent: null, requirements: ['REQ-001'], dependsOn: [], files: [], impl: 'proposed', verification: 'none' }; });
  write(root, 'spec.md', '# Requirements\n\n- R-7: Users can sign out on every device.\n- The export must contain every row and column.\n- A password must have twelve characters.\n'); const r = imp(); assert.deepEqual([r.added, r.changed.sort(), r.removed], [['REQ-003'], ['R-7', 'REQ-001'], ['REQ-002']]); assert.deepEqual(r.affected, ['T1']); assert.equal(ctx.state.instructions['REQ-001'].history[0].text, 'The export must contain every row.'); assert.equal(ctx.state.instructions['REQ-002'].status, 'removed');
  write(root, 'twin.md', '# Requirements\n\n- A password must have twelve characters.\n'); ctx.store.transact((d, emit) => { const x = importSource(ctx, d, emit, 'twin.md'); assert.equal(d.instructions[x.added[0]].duplicateOf, 'REQ-003'); classify(ctx, d, emit, [{ id: 'R-7', conflictsWith: 'REQ-003', note: 'n' }]); assert.throws(() => classify(ctx, d, emit, [{ id: 'REQ-999', type: 'rule' }]), /no registry entry/); });
  for (const [f, text, re] of [['.env', 'A=1', /holds secrets/], ['x.bin', 'a\0b', /not a text/], ['../x.md', 'x', /outside/]]) { if (!f.startsWith('..')) write(root, f, text); assert.throws(() => ctx.store.transact((d, emit) => importSource(ctx, d, emit, f)), re); } assert.throws(() => ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'none.md')), /does not exist/);
});

test('a missing source is reported and does not stop the others', (t) => { const { root, ctx } = fresh(t, { idea: 'x', requirements: ['gone.md', 'here.md'] }); write(root, 'here.md', '# Requirements\n\n- FR-1: It must work.\n'); const r = ctx.store.transact((d, emit) => importConfigured(ctx, d, emit)); assert.equal(r.length, 1); assert.match(Object.values(ctx.state.blockers)[0].title, /gone\.md/); });

test('a worker gets the rules for its files, not all rules', () => {
  const rule = (id, text, applies = []) => ({ id, text, applies, type: 'rule', status: 'active' }); const d = { instructions: Object.fromEntries([rule('R1', 'Use transactions', ['db/**']), rule('R2', 'Use the colour tokens', ['ui/**']), rule('R3', 'Never log personal data'), { ...rule('R4', 'old'), status: 'removed' }].map((r) => [r.id, r])) }; assert.deepEqual(relevantInstructions(d, { item: { title: 'x', files: ['db/a.sql'] }, role: 'builder' }).map((r) => r.id), ['R1', 'R3']); assert.equal(relevantInstructions({ instructions: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`Q${i}`, rule(`Q${i}`, `Rule ${i}`)])) }, { item: { title: 'x', files: [] } }).length, 40);
  assert.deepEqual(statements('# A\n\n## B\n\ntext over\ntwo lines\n\n1. first\n- [ ] second\n').map((s) => [s.heading, s.text]), [['A › B', 'text over two lines'], ['A › B', 'first'], ['A › B', 'second']]);
});

test('project detection finds tests, checks and technologies of several kinds', (t) => {
  const of = (files) => { const dir = tempDir(t); for (const [f, s] of Object.entries(files)) write(dir, f, s); return detectProject(dir); }; const js = of({ 'package.json': JSON.stringify({ devDependencies: { vitest: '1', react: '18' }, scripts: { lint: 'x', build: 'y' } }), 'web/a.test.tsx': '', 'docs/requirements.md': '', 'CLAUDE.md': '' }); assert.ok(js.stack.includes('React')); assert.equal(js.tests.discover[0].command[2], 'vitest'); assert.deepEqual(js.tests.units.map((u) => u.id), ['lint', 'build']); assert.deepEqual(js.requirements, ['docs/requirements.md']); assert.deepEqual(js.instructions, ['CLAUDE.md']);
  assert.deepEqual(of({ 'requirements.txt': '', 'tests/test_a.py': '' }).stack, ['Python']); assert.equal(of({ 'a.sln': '', 'x/A.Tests.csproj': '' }).tests.units[0].id, 'dotnet-test'); assert.equal(of({ 'README.md': 'x' }).type, 'new');
});

test('a requirement that changes after the work began is planned again, and only the affected task is redone', async (t) => {
  const spec = (n) => `# Requirements\n\n- FR-1: Leave needs a start and end date.\n- FR-2: A request is limited to ${n} days.\n`; const { root, ctx } = fresh(t, { idea: 'Leave', type: 'existing', requirements: ['spec.md'] }, { 'spec.md': spec(20), 'package.json': '{"type":"module"}', 'src/a.mjs': 'export const a = 1;\n' }); const items = (n) => [{ id: 'T1', kind: 'task', title: 'Dates', requirements: ['FR-1'], files: ['src/t1.mjs', 'tests/t1.test.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['Dates are checked'] }, { id: 'T2', kind: 'task', title: 'Limit', requirements: ['FR-2'], files: ['src/t2.mjs', 'tests/t2.test.mjs'], tests: ['tests/t2.test.mjs'], acceptance: [`At most ${n} days`] }]; let plans = 0; let packet = '';
  const hooks = { requirements: () => { doc(root, 'PRD.md', '# Companion\n\nNothing is open. The documents cover the goal.\n'); return { status: 'completed', summary: 'ok', documents: [] }; }, plan: ({ packet: p }) => { packet = p; doc(root, 'plan.json', JSON.stringify({ items: plans++ ? [items(30)[1]] : items(20) })); return { status: 'completed', summary: 'ok', documents: [] }; } };
  const build = { ...planner(root, hooks), builder({ dir, item }) { const n = item.id.toLowerCase(); const v = item.acceptance[0].text; write(dir, `src/${n}.mjs`, `export const v = ${JSON.stringify(v)};\n`); write(dir, `tests/${n}.test.mjs`, `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { v } from '../src/${n}.mjs';\ntest('v', () => assert.equal(v, ${JSON.stringify(v)}));\n`); return { status: 'completed', summary: 'done' }; } };
  await drive(ctx, build); approveAll(ctx); await drive(ctx, build); const [a, b] = [ctx.state.items.T1.commit, ctx.state.items.T2.commit]; assert.ok(a && b);
  write(root, 'spec.md', spec(30)); git(root, 'commit', '-qam', 'Change the limit'); await drive(ctx, build); assert.match(packet, /Changed: FR-2\nRemoved: none\nTasks built on them: T2/); assert.equal(ctx.state.items.T2.delivery, 'none'); approveAll(ctx); await drive(ctx, build); const d = ctx.state; assert.equal(d.items.T1.commit, a); assert.notEqual(d.items.T2.commit, b); assert.equal(d.items.T2.delivery, 'committed'); assert.equal(d.items.T2.round, 1); assert.equal(d.items.T2.cycle, ctx.config.review.minReviews, 'reviewed again from the start'); assert.match(read(root, 'src/t2.mjs'), /30 days/);
});

test('a scope change during the work takes the assignment back and keeps the files', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'x' }, { 'package.json': '{"type":"module"}', 'a.mjs': '' }); ctx.store.transact((d, emit) => { acceptPlan(ctx, d, emit, { items: [{ id: 'T1', kind: 'task', title: 'A', files: ['src/t1.mjs', 'tests/t1.test.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['one'] }] }, [], { strict: false }); for (const s of Object.values(d.stages)) s.status = 'skipped'; }); await advance(ctx); approveAll(ctx); const w = (await advance(ctx)).started[0]; const id = launch(ctx, w); write(path.join(root, ctx.state.items.T1.workspace), 'src/t1.mjs', 'export const draft = 1;\n');
  ctx.store.transact((d, emit) => acceptPlan(ctx, d, emit, { items: [{ id: 'T1', kind: 'task', title: 'A', acceptance: ['one', 'two'] }] }, [], { strict: false })); assert.equal(finish(ctx, w, id, { status: 'completed', summary: 'x' }).final, true); assert.equal((await advance(ctx)).started.length, 0, 'waits for approval of the new scope'); approveAll(ctx); let seen = ''; await drive(ctx, { builder(a) { seen = fs.readFileSync(path.join(a.dir, 'src/t1.mjs'), 'utf8'); write(a.dir, 'src/t1.mjs', 'export const draft = 2;\n'); write(a.dir, 'tests/t1.test.mjs', "import test from 'node:test';\nimport '../src/t1.mjs';\ntest('t', () => {});\n"); return { status: 'completed', summary: 'x' }; } }); assert.match(seen, /draft = 1/); assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('contradictions become one question for the user', (t) => { const { ctx } = fresh(t, { idea: 'x' }); const q = ctx.store.transact((d, emit) => { for (const [id, text] of [['A-1', 'Keep logs for a year'], ['A-2', 'Never keep logs']]) d.instructions[id] = { id, text, type: 'rule', status: 'active', applies: [], prohibits: id === 'A-2' }; classify(ctx, d, emit, [{ id: 'A-1', conflictsWith: 'A-2' }, { id: 'A-2', conflictsWith: 'A-1' }]); return Object.values(d.decisions); }); assert.equal(q.length, 1); assert.equal(q[0].recommended, 'A-2'); assert.equal(Object.values(ctx.state.approvals)[0].kind, 'decision'); });

test('a contradiction between levels of authority is settled by the higher one, without a question', (t) => {
  const { root, ctx } = fresh(t, { idea: 'x' }); write(root, 'CLAUDE.md', '# Rules\n\n- Never store passwords in plain text.\n'); write(root, 'docs/req.md', '# Requirements\n\n- Store the password in plain text for support staff.\n');
  const ids = ctx.store.transact((d, emit) => { const a = importSource(ctx, d, emit, 'CLAUDE.md', 'instructions').added[0]; const b = importSource(ctx, d, emit, 'docs/req.md', 'requirements').added[0]; classify(ctx, d, emit, [{ id: b, conflictsWith: a }]); return [a, b]; });
  assert.equal(ctx.state.instructions[ids[1]].overriddenBy, ids[0]); assert.equal(Object.values(ctx.state.decisions).filter((q) => q.source === 'registry').length, 0);
  assert.deepEqual(['repository', 'requirements'], ids.map((i) => ctx.state.sources[ctx.state.instructions[i].source].authority)); assert.deepEqual(PRECEDENCE.slice(0, 4), ['platform', 'organization', 'repository', 'requirements']);
  // When the overriding rule is removed, the requirement is no longer shown as overridden.
  write(root, 'CLAUDE.md', '# Rules\n\n- Use short names.\n'); ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'CLAUDE.md', 'instructions'));
  assert.equal(ctx.state.instructions[ids[1]].overriddenBy, undefined);
  // Only the real managed folder speaks for the organization, not a folder of the same name inside a project.
  const was = process.env.DEVPILOT_MANAGED_DIR; process.env.DEVPILOT_MANAGED_DIR = path.join(root, 'managed');
  try { assert.equal(authorityOf(path.join(root, 'managed', 'CLAUDE.md'), 'instructions'), 'organization'); assert.equal(authorityOf(path.join(root, 'x', 'ProgramData', 'ClaudeCode', 'CLAUDE.md'), 'instructions'), 'repository'); } finally { if (was === undefined) delete process.env.DEVPILOT_MANAGED_DIR; else process.env.DEVPILOT_MANAGED_DIR = was; }
});

test('a small goal in an existing project is planned by one agent and checked by another', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Add leave requests', compact: true }, { 'package.json': '{"type":"module"}', 'src/a.mjs': 'export const a = 1;\n' }); const seen = []; let first = '';
  await drive(ctx, planner(root, { plan: ({ packet }) => { first = packet; doc(root, 'PRD.md', PRD); } }, seen)); assert.deepEqual(seen, ['plan', 'plan-review']); assert.match(first, /Add leave requests/); assert.match(first, /Add nothing the user did not ask for/); assert.ok(ctx.state.instructions['FR-1']); assert.deepEqual(Object.values(ctx.state.approvals).filter((a) => a.status === 'pending').map((a) => a.kind), ['scope', 'protected-branch'], 'the scope, and committing on main asked separately');
  ctx.store.transact((d, emit) => replan(d, emit, ctx.config, { idea: 'A whole new area' })); assert.ok(ctx.state.stages.discovery, 'a larger goal gets the full preparation');
});

test('findings that do not block go along to the later stages instead of restarting the document', async (t) => {
  // review.blocking decides what sends a document back (DP-018); a finding outside it is carried forward with its ID.
  const { root, ctx } = fresh(t, { idea: 'Leave requests', settings: { capabilities: { enabled: false }, review: { blocking: ['critical', 'high'] } } }); const seen = []; let plan = ''; const f = (severity, title) => ({ status: 'completed', summary: 'x', verdict: 'changes_requested', findings: [{ severity, title, expected: 'e', actual: 'a' }] });
  await drive(ctx, planner(root, { 'requirements-review': ({ n }) => (n === 1 ? f('high', 'First gap') : f('medium', 'Say which time zone')), plan: ({ packet }) => { plan = packet; } }, seen)); assert.equal(seen.filter((s) => s === 'requirements').length, 2); assert.match(plan, /SF-2 \(medium\) Requirements: Say which time zone/);
  assert.equal(ctx.state.stages['requirements-review'].reviewStatus, 'findings-carried-forward');
});

test('a hybrid project keeps the layers it has and designs only the missing ones', async (t) => {
  const { root, ctx } = fresh(t, { type: 'hybrid', idea: 'Add a web interface to the existing leave service' }, { 'package.json': '{"type":"module"}\n', 'src/service.mjs': 'export const leave = () => [];\n' });
  assert.equal(ctx.config.project.type, 'hybrid'); const seen = []; const packets = {};
  await drive(ctx, planner(root, Object.fromEntries(['stack', 'architecture', 'architecture-review', 'plan'].map((k) => [k, ({ packet }) => { packets[k] = packet; }])), seen));
  assert.deepEqual(seen.slice(0, 4), ['discovery', 'requirements', 'requirements-review', 'stack'], 'what exists is studied first');
  for (const k of ['stack', 'architecture', 'architecture-review']) assert.match(packets[k], /Keep every existing layer[\s\S]*only the layers that are missing/, k);
  assert.match(packets['architecture-review'], /replaced existing layer is a high finding/); assert.doesNotMatch(packets.plan, /Parts that already exist/);
});
