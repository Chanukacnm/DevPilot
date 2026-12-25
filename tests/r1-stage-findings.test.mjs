// R1: review findings of the planning stages (DP-018, DP-019, DP-022). Each test names the item and the regression test
// of the backlog it covers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveAll, drive, git, read, start, task, tempDir, write } from './helpers.mjs';
import { initProject, noteChangedRequirements, replan, retryStage } from '../src/lib/bootstrap.mjs';
import { activate } from '../src/lib/activation.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { resolveApproval, typedOnly } from '../src/lib/approvals.mjs';
import { decisionsOf } from '../src/lib/roles.mjs';
import { overview, statusText } from '../src/lib/report.mjs';
import { applyStageAcceptances, askToAcceptStageFindings, recordReviewRound, reviewStatus, stageFinding, stageFindings, stageFindingsGate } from '../src/lib/stage-findings.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'devpilot.mjs');
const model = createRequire(import.meta.url)(path.join(ROOT, 'extensions', 'vscode', 'lib', 'model.js'));
const env = (root) => ({ CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') });
function fresh(t, { settings = {}, ...init } = {}) {
  const root = tempDir(t);
  initProject(root, { name: 'Leave desk', settings: { capabilities: { enabled: false }, ...settings }, ...init });
  git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid');
  const ctx = createContext(root, { session: 's1' }); activate(ctx, { env: env(root) }); claimCoordinator(ctx); return { root, ctx };
}
const PRD = '# Leave desk\n\n## Functional requirements\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n\n## Security and privacy\n\n- SEC-1: Only the manager of a person must see the reason for leave.\n';
const PLAN = { objective: 'Leave desk', items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, { id: 'T1', kind: 'task', parent: 'E1', title: 'Requests', requirements: ['FR-1'], files: ['src/t1.mjs', 'tests/t1.test.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['Dates are checked'] }, { id: 'T2', kind: 'task', parent: 'E1', title: 'Approval', requirements: ['FR-2', 'SEC-1'], dependsOn: ['T1'], risk: 'high', files: ['src/t2.mjs', 'tests/t2.test.mjs'], tests: ['tests/t2.test.mjs'], acceptance: ['Only the manager decides'] }] };
const doc = (root, name, text) => write(root, `.devpilot/docs/${name}`, text);
const review = (findings, verdict = findings.length ? 'changes_requested' : 'pass', extra = {}) => ({ status: 'completed', summary: 'reviewed', verdict, findings: findings.map(([severity, title, more = {}]) => ({ severity, title, expected: 'e', actual: 'a', ...more })), ...extra });
const clean = review([]);
/** One planning agent for each stage; `hooks` can replace what a stage returns. Packets are kept by stage. */
const planner = (root, hooks = {}, seen = [], packets = {}) => ({ stage({ w, ctx }) {
  seen.push(w.stage); const packet = read(root, w.packet); (packets[w.stage] ??= []).push(packet);
  if (hooks[w.stage]) { const r = hooks[w.stage]({ w, ctx, packet, n: seen.filter((x) => x === w.stage).length }); if (r) return r; }
  if (w.stage.endsWith('-review')) return clean;
  const D = { requirements: ['PRD.md', PRD], discovery: ['EXISTING.md', '# What exists\n\nOne module with a test.\n'], stack: ['TECH_STACK.md', '# Stack\n\nNode.js with node:test.\n'], architecture: ['ARCHITECTURE.md', '# Architecture\n\nTwo modules in src.\n'], plan: ['plan.json', JSON.stringify(PLAN)] }[w.stage]; doc(root, ...D);
  return { status: 'completed', summary: `${w.stage} written`, documents: [`.devpilot/docs/${D[0]}`], ...(w.stage === 'stack' ? { tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } } : {}) };
} });
const cli = (root, ...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: 's1' } });
const ids = (d) => stageFindings(d).map((f) => [f.id, f.severity, f.status]);
const events = (ctx, type) => ctx.store.recent(500).filter((e) => e.type === type);

// ---- DP-018 -------------------------------------------------------------------------------------------------------------

test('DP-018 RT changes_requested with only lows: the verdict is stored as given and the review is never called clean', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const seen = [];
  await drive(ctx, planner(root, { 'requirements-review': ({ n }) => (n === 1 ? review([['low', 'Name the time zone of dates'], ['low', 'Say how long the history is kept']]) : null) }, seen));
  const s = ctx.state.stages['requirements-review'];
  assert.equal(s.results[0].verdict, 'changes_requested', 'the verdict as the reviewer gave it');
  assert.equal(s.status, 'done', 'lows do not block with the default review.blocking');
  assert.equal(seen.filter((x) => x === 'requirements').length, 1, 'lows do not send the document back');
  assert.equal(s.reviewStatus, 'findings-carried-forward'); assert.equal(reviewStatus(ctx, ctx.state, s), 'findings-carried-forward');
  assert.deepEqual(ids(ctx.state), [['SF-1', 'low', 'open'], ['SF-2', 'low', 'open']]);
  const done = events(ctx, 'stage.finished').filter((e) => /Requirements review/.test(e.summary)); assert.ok(done.length);
  for (const e of done) assert.doesNotMatch(e.summary, /clean/); assert.match(done.at(-1).summary, /findings carried forward.*SF-1.*SF-2/);
});

test('DP-018 RT several rounds with mixed severities: each round is kept, mediums block by default, and clean comes only at the end', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const seen = []; const packets = {};
  const rounds = [review([['high', 'Nobody can cancel a request'], ['low', 'The wording of FR-2 is vague']]), review([['medium', 'Say which time zone applies to dates'], ['low', 'The wording of FR-2 is vague']]), clean];
  await drive(ctx, planner(root, { 'requirements-review': ({ n }) => rounds[n - 1] ?? clean }, seen, packets));
  const s = ctx.state.stages['requirements-review'];
  assert.equal(seen.filter((x) => x === 'requirements').length, 3, 'the high and then the medium each send the document back');
  assert.deepEqual(s.results.map((r) => r.verdict), ['changes_requested', 'changes_requested', 'pass']);
  assert.deepEqual(s.results.map((r) => r.findings.map((f) => f.id)), [['SF-1', 'SF-2'], ['SF-3', 'SF-2'], []], 'every round keeps its findings with their IDs');
  const f = (id) => stageFinding(ctx.state, id);
  assert.deepEqual(f('SF-2').rounds.map((r) => r.round), [1, 2], 'a repeated finding keeps its ID');
  assert.equal(f('SF-1').status, 'resolved'); assert.equal(f('SF-1').resolution.how, 'not-repeated'); assert.match(f('SF-1').resolution.evidence, /round 2/);
  assert.equal(f('SF-3').status, 'resolved'); assert.equal(f('SF-2').status, 'resolved');
  assert.equal(s.reviewStatus, 'clean');
  assert.match(packets.requirements[1], /SF-1 \(high\) Nobody can cancel a request/); assert.match(packets['requirements-review'][1], /SF-1[\s\S]*SF-2/, 'the next round is told which findings are open');
});

test('DP-018 RT the review.blocking threshold decides what sends a document back', async (t) => {
  const a = fresh(t, { idea: 'Leave requests', settings: { review: { blocking: ['critical', 'high'] } } }); const seenA = [];
  await drive(a.ctx, planner(a.root, { 'requirements-review': ({ n }) => (n === 1 ? review([['medium', 'Say which time zone applies to dates']]) : null) }, seenA));
  assert.equal(seenA.filter((x) => x === 'requirements').length, 1, 'a medium does not block when review.blocking leaves it out');
  assert.equal(a.ctx.state.stages['requirements-review'].reviewStatus, 'findings-carried-forward'); assert.deepEqual(ids(a.ctx.state), [['SF-1', 'medium', 'open']]);
  const b = fresh(t, { idea: 'Leave requests', settings: { review: { blocking: ['critical', 'high', 'medium', 'low'] } } }); const seenB = [];
  await drive(b.ctx, planner(b.root, { 'requirements-review': ({ n }) => (n === 1 ? review([['low', 'Name the time zone of dates']]) : null) }, seenB));
  assert.equal(seenB.filter((x) => x === 'requirements').length, 2, 'a low blocks when review.blocking names it');
});

test('DP-018 RT going on past unresolved blocking findings needs a typed approval', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const seen = [];
  const roles = planner(root, { 'requirements-review': ({ n }) => (n <= 3 ? review([['high', 'Nobody can cancel a request']]) : null) }, seen);
  await drive(ctx, roles);
  const s = () => ctx.state.stages['requirements-review'];
  assert.equal(s().status, 'blocked'); assert.equal(s().reviewStatus, 'blocked'); assert.ok(Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /remain after 3 rounds/.test(b.title)));
  const a = ctx.store.transact((d, emit) => retryStage(ctx, d, emit, { accept: true }));
  assert.equal(a?.kind, 'accept-stage-findings'); assert.ok(typedOnly(a.kind)); assert.ok(decisionsOf(a).includes('requirements'));
  assert.equal(s().status, 'blocked', '"stage accept" alone does not go on');
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-question', text: 'yes' })), /typing/);
  approveAll(ctx); await drive(ctx, roles);
  assert.equal(s().status, 'done'); assert.equal(s().reviewStatus, 'accepted-risk');
  assert.equal(stageFinding(ctx.state, 'SF-1').status, 'accepted'); assert.equal(stageFinding(ctx.state, 'SF-1').acceptedIn, a.id);
  assert.ok(seen.includes('stack'), 'the stages after it start once the user typed the approval');
  assert.ok(!Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /remain after/.test(b.title)), 'its blocker is resolved');
});

test('DP-018 RT the review status is the same in the CLI, the journal, /api/overview and the VS Code model', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' });
  await drive(ctx, planner(root, { 'requirements-review': ({ n }) => (n === 1 ? review([['low', 'Name the time zone of dates'], ['low', 'Say how long the history is kept']]) : null) }));
  const o = overview(ctx);
  assert.equal(o.stages.find((x) => x.id === 'requirements-review').review, 'findings-carried-forward');
  assert.equal(o.stageFindings.open, 2); assert.equal(o.stageFindings.blocking, 0); assert.deepEqual(o.stageFindings.list.map((f) => f.id), ['SF-1', 'SF-2']);
  assert.equal(o.stageFindings.reviews.find((r) => r.stage === 'requirements-review').status, 'findings-carried-forward');
  assert.match(statusText(ctx), /Requirements review findings carried forward/); assert.match(statusText(ctx), /SF-1 \(low\)/);
  const out = cli(root, 'status'); assert.equal(out.status, 0, out.stderr); assert.match(out.stdout, /Requirements review findings carried forward/); assert.match(out.stdout, /SF-2 \(low\)/);
  const js = cli(root, 'status', '--json'); assert.equal(js.status, 0, js.stderr); const parsed = JSON.parse(js.stdout); assert.equal(parsed.stageFindings.open, 2); assert.equal(parsed.stages.find((x) => x.id === 'requirements-review').review, 'findings-carried-forward');
  const show = cli(root, 'show', 'SF-1'); assert.equal(show.status, 0, show.stderr); assert.equal(JSON.parse(show.stdout).id, 'SF-1');
  assert.ok(events(ctx, 'stage.finished').some((e) => /Requirements review: findings carried forward/.test(e.summary)));
  const node = model.overviewNodes(o).find((n) => n.id === 'stage-findings'); assert.ok(node, 'the VS Code overview shows them'); assert.match(node.label, /2 open/); assert.match(node.tooltip, /SF-1/);
  assert.match(fs.readFileSync(path.join(ROOT, 'src', 'dashboard', 'page.html'), 'utf8'), /o\.stageFindings/, 'the dashboard page reads the same overview field');
});

// ---- DP-019 -------------------------------------------------------------------------------------------------------------

test('DP-019 RT stage findings survive a restart and keep their IDs across rounds, also under new wording', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' });
  await drive(ctx, planner(root, { 'requirements-review': () => review([['medium', 'Dates have no time zone']]) }), { until: (c) => (c.state.stages['requirements-review'].results?.length ?? 0) >= 1 });
  assert.deepEqual(ids(ctx.state), [['SF-1', 'medium', 'open']]);
  const again = createContext(root, { session: 's1' }); claimCoordinator(again); // a new process reads the saved state
  assert.deepEqual(ids(again.state), [['SF-1', 'medium', 'open']]);
  await assert.rejects(drive(again, planner(root, { 'requirements-review': () => review([['medium', 'Still no time zone', { id: 'SF-9' }]]) })), /SF-9 is not a finding/);
  const third = fresh(t, { idea: 'Leave requests' });
  const rounds = [review([['medium', 'Dates have no time zone']]), review([['medium', 'The time zone of dates is still missing', { id: 'SF-1' }]]), clean];
  await drive(third.ctx, planner(third.root, { 'requirements-review': ({ n }) => rounds[n - 1] ?? clean }));
  const f = stageFinding(third.ctx.state, 'SF-1'); assert.deepEqual(f.rounds.map((r) => r.round), [1, 2]); assert.equal(f.status, 'resolved'); assert.equal(stageFindings(third.ctx.state).length, 1, 'no second ID for the same finding');
});

test('DP-019 RT a security finding is raised to the security floor and cannot stay open without a typed acceptance', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests', settings: { review: { blocking: ['critical', 'high'] } } }); const seen = [];
  const roles = planner(root, { 'requirements-review': ({ n }) => (n <= 3 ? review([['low', 'Reasons for leave are visible to every member of staff', { category: 'security' }], ['low', 'Passwords are kept as plain text'], ['low', 'Say how long the history is kept']]) : null) }, seen);
  await drive(ctx, roles);
  const [a, b, c] = stageFindings(ctx.state);
  for (const f of [a, b]) { assert.equal(f.security, true, f.title); assert.equal(f.effective, 'medium'); assert.deepEqual([f.escalated.from, f.escalated.to], ['low', 'medium']); }
  assert.equal(c.security, false); assert.equal(c.effective, 'low');
  assert.equal(seen.filter((x) => x === 'requirements').length, 3, 'security lows send the document back even when medium does not block');
  assert.equal(ctx.state.stages['requirements-review'].status, 'blocked');
  const ask = ctx.store.transact((d, emit) => retryStage(ctx, d, emit, { accept: true })); assert.ok(decisionsOf(ask).includes('security'), 'accepting a security finding is a security decision');
  const high = fresh(t, { idea: 'Leave requests', settings: { review: { securityFloor: 'high' } } });
  await drive(high.ctx, planner(high.root, { 'requirements-review': ({ n }) => (n === 1 ? review([['low', 'Passwords are kept as plain text']]) : null) }));
  assert.equal(stageFinding(high.ctx.state, 'SF-1').effective, 'high');
});

test('DP-019 RT delivery is refused while a blocking stage finding is open, and goes on once it is accepted', async (t) => {
  let time = Date.now();
  // A project on a branch of its own with a remote: pull requests come from the checked-out branch, never from the target.
  const root = tempDir(t); const origin = tempDir(t, 'devpilot-origin-'); git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid'); git(root, 'config', 'core.autocrlf', 'false');
  write(root, 'package.json', '{"name":"sample","type":"module","private":true}\n'); write(root, 'src/base.mjs', 'export const base = 1;\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Existing project');
  git(root, 'remote', 'add', 'origin', origin); git(root, 'push', '-q', 'origin', 'main'); git(root, 'checkout', '-q', '-b', 'leave-desk');
  initProject(root, { name: 'Sample', settings: { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 } } });
  const ctx = createContext(root, { session: 'session-1', now: () => time });
  start(ctx, [task('T1')]);
  const fake = { id: 'requirements-review', title: 'Requirements review', reviews: 'requirements', round: 1 };
  ctx.store.transact((d, emit) => recordReviewRound(ctx, d, emit, fake, review([['high', 'Nobody can cancel a request']])));
  await drive(ctx);
  assert.equal(Object.values(ctx.state.prs).length, 0, 'no pull request while SF-1 blocks');
  assert.ok(Object.values(ctx.state.blockers).some((b) => b.status === 'open' && b.stageFindingsGate && /held by 1 blocking review finding/.test(b.title)));
  assert.equal(stageFindingsGate(ctx, { id: 'main', target: 'main' }).ok, false);
  const a = ctx.store.transact((d, emit) => askToAcceptStageFindings(ctx, d, emit, ['SF-1'], { reason: 'Cancelling comes in the next release' }));
  assert.equal(a.kind, 'accept-stage-findings'); approveAll(ctx); time += 3_600_000; await drive(ctx);
  assert.equal(stageFinding(ctx.state, 'SF-1').status, 'accepted');
  assert.equal(Object.values(ctx.state.prs).length, 1, 'delivery goes on'); assert.ok(!Object.values(ctx.state.blockers).some((b) => b.status === 'open' && b.stageFindingsGate));
});

test('DP-019: a finding the user accepted that a later round reports again stays accepted, and a changed one is not accepted', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { id: 'requirements-review', title: 'Requirements review', reviews: 'requirements', round: 1 };
  ctx.store.transact((d, emit) => recordReviewRound(ctx, d, emit, s, review([['high', 'Nobody can cancel a request'], ['high', 'Nobody can delete a request']])));
  ctx.store.transact((d, emit) => askToAcceptStageFindings(ctx, d, emit, ['SF-1'], { reason: 'Cancelling comes later' }));
  const late = ctx.store.transact((d, emit) => askToAcceptStageFindings(ctx, d, emit, ['SF-2'], { reason: 'Deleting comes later' }));
  s.round = 2; ctx.store.transact((d, emit) => recordReviewRound(ctx, d, emit, s, review([['critical', 'Nobody can delete a request', { id: 'SF-2' }]]))); // SF-2 changed after the question
  approveAll(ctx); ctx.store.transact((d, emit) => applyStageAcceptances(ctx, d, emit));
  assert.equal(stageFinding(ctx.state, 'SF-2').status, 'open', 'an acceptance of an earlier version does not count'); assert.match(ctx.state.approvals[late.id].problem, /changed after the question/);
  assert.equal(stageFinding(ctx.state, 'SF-1').status, 'resolved', 'not reported in round 2, so resolved before the answer came');
  const t3 = fresh(t, { idea: 'Leave requests' }); const s3 = { ...s, round: 1 };
  t3.ctx.store.transact((d, emit) => recordReviewRound(t3.ctx, d, emit, s3, review([['high', 'Nobody can cancel a request']])));
  t3.ctx.store.transact((d, emit) => askToAcceptStageFindings(t3.ctx, d, emit, ['SF-1'], { reason: 'later' })); approveAll(t3.ctx); t3.ctx.store.transact((d, emit) => applyStageAcceptances(t3.ctx, d, emit));
  s3.round = 2; t3.ctx.store.transact((d, emit) => recordReviewRound(t3.ctx, d, emit, s3, review([['high', 'Nobody can cancel a request']])));
  assert.deepEqual(ids(t3.ctx.state), [['SF-1', 'high', 'accepted']], 'reported again, it stays accepted and no new ID opens'); assert.deepEqual(stageFinding(t3.ctx.state, 'SF-1').rounds.map((r) => r.round), [1, 2]);
});

// ---- DP-022 -------------------------------------------------------------------------------------------------------------

test('DP-022 RT a requirement change after planning keeps every open finding with its ID and marks the affected ones to reassess', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const packets = {}; const seen = [];
  const hooks = { 'requirements-review': ({ n }) => (n === 1 ? review([['low', 'FR-2 does not name who approves'], ['low', 'Say how long the history is kept']]) : null), 'architecture-review': ({ n }) => (n === 1 ? review([['low', 'Name where the logs are stored']]) : null) };
  await drive(ctx, planner(root, hooks, seen, packets));
  assert.deepEqual(ids(ctx.state), [['SF-1', 'low', 'open'], ['SF-2', 'low', 'open'], ['SF-3', 'low', 'open']]);
  ctx.store.transact((d, emit) => noteChangedRequirements(ctx, d, emit, [{ added: [], changed: ['FR-2'], removed: [], affected: [] }]));
  assert.deepEqual(ids(ctx.state), [['SF-1', 'low', 'reassess'], ['SF-2', 'low', 'reassess'], ['SF-3', 'low', 'open']], 'nothing is deleted; the ones the change reaches are reassessed');
  assert.match(stageFinding(ctx.state, 'SF-1').reassess.reason, /FR-2 changed/);
  await drive(ctx, planner(root, hooks, seen, packets));
  assert.match(packets.requirements.at(-1), /SF-1 \(low, to reassess\)/, 'the stage that is written again sees them');
  for (const id of ['SF-1', 'SF-2', 'SF-3']) assert.equal(stageFinding(ctx.state, id).status, 'resolved', `${id} was settled by the next round of its review`);
});

test('DP-022 RT consecutive replans keep the findings, and review rounds are bounded across replans (no import-review loop)', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const seen = [];
  const gaps = ['Say how long the history is kept', 'Name the approver of a request', 'Define the date format', 'Explain half days', 'Explain public holidays'];
  let replans = 0; let last = 0;
  const roles = planner(root, { 'requirements-review': ({ n }) => review(gaps.slice(0, n).map((g) => ['low', g])) }, seen);
  await drive(ctx, roles, { rounds: 40, onRound: (i, c) => { const n = c.state.stages['requirements-review'].results?.length ?? 0; if (n > last && c.state.stages['requirements-review'].status === 'done') { last = n; replans++; c.store.transact((d, emit) => replan(d, emit, c.config, { from: 'requirements' })); } } });
  assert.equal(seen.filter((x) => x === 'requirements-review').length, 3, `three review rounds, then a person decides (replans: ${replans})`);
  assert.deepEqual(ids(ctx.state), [['SF-1', 'low', 'open'], ['SF-2', 'low', 'open'], ['SF-3', 'low', 'open']], 'the findings outlive every replan with their IDs');
  const s = ctx.state.stages['requirements-review']; assert.equal(s.status, 'blocked');
  assert.ok(Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /3 review round\(s\) since the last clean round/.test(b.title)));
  ctx.store.transact((d, emit) => retryStage(ctx, d, emit, { guidance: 'Keep the PRD short' })); await drive(ctx, roles, { rounds: 6 });
  assert.equal(seen.filter((x) => x === 'requirements-review').length, 4, 'guidance gives the review new rounds');
});

test('DP-022 RT findings carry forward without planning again, and each ends resolved, superseded or accepted', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' });
  const rounds = [review([['high', 'Nobody can cancel a request']]), review([['high', 'Cancelling has no rule for approved leave', { supersedes: ['SF-1'] }]]), review([['low', 'Name the time zone of dates'], ['low', 'Say how long the history is kept']])];
  await drive(ctx, planner(root, { 'requirements-review': ({ n }) => rounds[n - 1] ?? null }));
  const f = (id) => stageFinding(ctx.state, id);
  assert.equal(f('SF-1').status, 'superseded'); assert.equal(f('SF-1').supersededBy, 'SF-2'); assert.match(f('SF-1').resolution.evidence, /SF-2/);
  assert.equal(f('SF-2').status, 'resolved');
  const restarts = events(ctx, 'stage.restarted').length;
  const list = cli(root, 'findings'); assert.equal(list.status, 0, list.stderr); assert.match(list.stdout, /SF-3/); assert.match(list.stdout, /SF-4/);
  const carry = cli(root, 'findings', 'carry'); assert.equal(carry.status, 0, carry.stderr); assert.match(carry.stdout, /SF-3, SF-4/);
  assert.equal(events(ctx, 'stage.restarted').length, restarts, 'carrying plans nothing again'); assert.equal(ctx.state.stages.requirements.status, 'done');
  assert.equal(f('SF-3').carriedTo, 'implementation'); assert.equal(f('SF-3').status, 'open');
  const resolve = cli(root, 'findings', 'resolve', 'SF-3', '--evidence', 'FR-1 names UTC'); assert.equal(resolve.status, 0, resolve.stderr); assert.equal(f('SF-3').status, 'resolved'); assert.equal(f('SF-3').resolution.how, 'evidence');
  const ask = cli(root, 'findings', 'accept', 'SF-4', '--reason', 'History rules come later'); assert.equal(ask.status, 0, ask.stderr); assert.match(ask.stdout, /approve A-\d+/);
  approveAll(ctx); await drive(ctx);
  assert.equal(f('SF-4').status, 'accepted');
  for (const x of stageFindings(ctx.state)) assert.ok(['resolved', 'superseded', 'accepted'].includes(x.status), `${x.id} ended ${x.status}`);
});

test('DP-022 RT a blocking stage finding cannot be closed by a command, only by its review or a typed acceptance', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' });
  await drive(ctx, planner(root, { 'requirements-review': () => review([['high', 'Nobody can cancel a request']]) }), { until: (c) => (c.state.stages['requirements-review'].results?.length ?? 0) >= 1 });
  const r = cli(root, 'findings', 'resolve', 'SF-1', '--evidence', 'trust me'); assert.notEqual(r.status, 0); assert.match(`${r.stdout}${r.stderr}`, /blocking/);
  assert.equal(stageFinding(ctx.state, 'SF-1').status, 'open');
});

test('DP-022 RT recovery: a state saved before stage findings existed loads, and the next round continues its count', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' });
  await drive(ctx, planner(root, {}), { until: (c) => c.state.stages['requirements-review'].status === 'done' });
  // As release 0.2.3 saved it: no round counter, no review status, no stage findings, results without IDs.
  ctx.store.transact((d) => { const s = d.stages['requirements-review']; delete s.round; delete s.roundBase; delete s.reviewStatus; s.results = [{ at: s.results[0].at, verdict: 'pass', findings: [] }]; delete d.meta.stageFindings; });
  const o = overview(ctx); assert.equal(o.stages.find((x) => x.id === 'requirements-review').review, 'clean'); assert.equal(o.stageFindings.open, 0);
  ctx.store.transact((d, emit) => replan(d, emit, ctx.config, { from: 'requirements' }));
  await drive(ctx, planner(root, { 'requirements-review': ({ n }) => (n === 1 ? review([['low', 'Name the time zone of dates']]) : null) }), { until: (c) => (c.state.stages['requirements-review'].results?.length ?? 0) >= 2 });
  const s = ctx.state.stages['requirements-review']; assert.equal(s.round, 2); assert.equal(s.results.at(-1).round, 2); assert.deepEqual(ids(ctx.state), [['SF-1', 'low', 'open']]);
});

test('DP-022: import --no-replan and devpilot findings are documented', (t) => {
  const text = fs.readFileSync(path.join(ROOT, 'docs', 'commands.md'), 'utf8');
  assert.match(text, /--no-replan/); assert.match(text, /devpilot findings carry/);
  const help = cli(tempDir(t), 'help'); assert.match(help.stdout, /findings/);
});
