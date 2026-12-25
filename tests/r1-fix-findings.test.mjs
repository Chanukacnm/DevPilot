// R1 review fixes for the review findings of planning stages and for the decision model (C1-5 to C1-9, C2-2, C2-5, C4-4).
// Each test names the review finding it covers.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { approveAll, drive, git, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { initProject, replan, retryStage } from '../src/lib/bootstrap.mjs';
import { activate } from '../src/lib/activation.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { addDecision, checkDecisions, openBlockers, resolveBlocker } from '../src/lib/blockers.mjs';
import { decisionLines } from '../src/lib/decisions.mjs';
import { importSource } from '../src/lib/registry.mjs';
import { reconcile } from '../src/lib/engine.mjs';
import { applyStageAcceptances, askToAcceptStageFindings, openBlockingStageFindings, recordReviewRound, resolveStageFinding, stageFinding, stageFindings, stageFindingsGate } from '../src/lib/stage-findings.mjs';

const env = (root) => ({ CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') });
function fresh(t, { settings = {}, ...init } = {}) {
  const root = tempDir(t);
  initProject(root, { name: 'Leave desk', settings: { capabilities: { enabled: false }, ...settings }, ...init });
  git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid');
  const ctx = createContext(root, { session: 's1' }); activate(ctx, { env: env(root) }); claimCoordinator(ctx); return { root, ctx };
}
const PRD = '# Leave desk\n\n## Functional requirements\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n';
const PLAN = { objective: 'Leave desk', items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, { id: 'T1', kind: 'task', parent: 'E1', title: 'Requests', requirements: ['FR-1', 'FR-2'], files: ['src/t1.mjs', 'tests/t1.test.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['Dates are checked'] }] };
const review = (findings, verdict = findings.length ? 'changes_requested' : 'pass') => ({ status: 'completed', summary: 'reviewed', verdict, findings: findings.map(([severity, title, more = {}]) => ({ severity, title, expected: 'e', actual: 'a', ...more })) });
const clean = review([]);
const planner = (root, hooks = {}, seen = []) => ({ stage({ w, ctx }) {
  seen.push(w.stage);
  if (hooks[w.stage]) { const r = hooks[w.stage]({ w, ctx, n: seen.filter((x) => x === w.stage).length }); if (r) return r; }
  if (w.stage.endsWith('-review')) return clean;
  const D = { requirements: ['PRD.md', PRD], discovery: ['EXISTING.md', '# What exists\n\nOne module with a test.\n'], stack: ['TECH_STACK.md', '# Stack\n\nNode.js with node:test.\n'], architecture: ['ARCHITECTURE.md', '# Architecture\n\nTwo modules in src.\n'], plan: ['plan.json', JSON.stringify(PLAN)] }[w.stage]; write(root, `.devpilot/docs/${D[0]}`, D[1]);
  return { status: 'completed', summary: `${w.stage} written`, documents: [`.devpilot/docs/${D[0]}`], ...(w.stage === 'stack' ? { tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } } : {}) };
} });
const RR = { id: 'requirements-review', title: 'Requirements review', reviews: 'requirements' };
const round = (ctx, s, n, findings) => { s.round = n; return ctx.store.transact((d, emit) => recordReviewRound(ctx, d, emit, s, review(findings))); };
const accept = (ctx, ids) => { const a = ctx.store.transact((d, emit) => askToAcceptStageFindings(ctx, d, emit, ids, { reason: 'Comes in the next release' })); approveAll(ctx); ctx.store.transact((d, emit) => applyStageAcceptances(ctx, d, emit)); return a; };

// ---- C2-2 (blocking): an accepted finding reported again as worse opens again -------------------------------------------

test('C2-2: an accepted finding that a later round reports as more severe, as security or with other text opens again and needs a new typed acceptance', (t) => {
  const cases = [
    ['higher severity, by title', ['critical', 'Nobody can cancel a request']],
    ['newly security, by title', ['high', 'Nobody can cancel a request', { category: 'security' }]],
    ['changed expected and actual, by title', ['high', 'Nobody can cancel a request', { expected: 'Staff cancel approved leave up to the day before it starts', actual: 'Cancelled leave is still paid out and the manager is never told' }]],
    ['higher severity, by its ID', ['critical', 'Nobody can cancel a request', { id: 'SF-1' }]],
  ];
  for (const [name, again] of cases) {
    const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR };
    round(ctx, s, 1, [['high', 'Nobody can cancel a request']]);
    const a = accept(ctx, ['SF-1']); assert.equal(stageFinding(ctx.state, 'SF-1').status, 'accepted', name);
    const r = round(ctx, s, 2, [again]);
    const f = stageFinding(ctx.state, 'SF-1');
    assert.deepEqual(r.ids, ['SF-1'], `${name}: the same ID, no new finding`); assert.equal(stageFindings(ctx.state).length, 1, name);
    assert.equal(f.status, 'open', `${name}: the earlier acceptance no longer covers it`);
    assert.match(f.history.at(-1).note, new RegExp(`${a.id}`), `${name}: the history names the earlier acceptance`);
    assert.ok(openBlockingStageFindings(ctx, ctx.state).some((x) => x.id === 'SF-1'), `${name}: it blocks delivery again`);
    const b = accept(ctx, ['SF-1']); assert.notEqual(b.id, a.id); assert.equal(stageFinding(ctx.state, 'SF-1').status, 'accepted', `${name}: a new typed acceptance settles it`);
    assert.equal(stageFinding(ctx.state, 'SF-1').acceptedIn, b.id, name);
  }
  // Reported again at the same severity with the same text, by title or by its ID: it stays accepted.
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR };
  round(ctx, s, 1, [['high', 'Nobody can cancel a request']]); accept(ctx, ['SF-1']);
  round(ctx, s, 2, [['high', 'Nobody can cancel a request', { id: 'SF-1' }]]); round(ctx, s, 3, [['medium', 'Nobody can cancel a request']]);
  assert.equal(stageFinding(ctx.state, 'SF-1').status, 'accepted'); assert.deepEqual(stageFinding(ctx.state, 'SF-1').rounds.map((x) => x.round), [1, 2, 3]);
});

// ---- C1-5: the delivery gate does not use up a typed acceptance -----------------------------------------------------------

test('C1-5: a typed stage-advance acceptance is not used up by the delivery gate', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const seen = [];
  const roles = planner(root, { 'requirements-review': ({ n }) => (n <= 3 ? review([['high', 'Nobody can cancel a request']]) : null) }, seen);
  await drive(ctx, roles);
  const s = () => ctx.state.stages['requirements-review']; assert.equal(s().status, 'blocked');
  const a = ctx.store.transact((d, emit) => retryStage(ctx, d, emit, { accept: true })); approveAll(ctx);
  assert.equal(stageFindingsGate(ctx, { id: 'main', target: 'main' }).ok, false, 'the gate runs before the engine applied the answer');
  assert.equal(ctx.state.approvals[a.id].stageApplied, undefined, 'the gate reads approvals, it does not use them');
  await drive(ctx, roles);
  assert.equal(s().status, 'done'); assert.equal(s().reviewStatus, 'accepted-risk'); assert.equal(s().acceptedIn, a.id);
  assert.ok(seen.includes('stack'), 'the stages after it start');
});

// ---- C1-6: passing rounds do not use up the round bound -------------------------------------------------------------------

test('C1-6: passing review rounds that leave a low finding open do not use up the round bound across replans', async (t) => {
  const { root, ctx } = fresh(t, { idea: 'Leave requests' }); const seen = []; let last = 0;
  const roles = planner(root, { 'requirements-review': () => review([['low', 'Name the time zone of dates']], 'pass') }, seen);
  const rounds = () => seen.filter((x) => x === 'requirements-review').length;
  await drive(ctx, roles, { rounds: 40, until: () => rounds() >= 5, onRound: (i, c) => { const s = c.state.stages['requirements-review']; const n = s.results?.length ?? 0; if (n > last && s.status === 'done') { last = n; c.store.transact((d, emit) => replan(d, emit, c.config, { from: 'requirements' })); } } });
  const s = ctx.state.stages['requirements-review'];
  assert.ok(rounds() >= 5, `five passing rounds ran (${rounds()})`); assert.notEqual(s.status, 'blocked');
  assert.equal(s.roundBase, s.round, 'a passing round ends the loop'); assert.equal(stageFinding(ctx.state, 'SF-1').status, 'open', 'the low stays open and carried forward');
  assert.ok(!Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /review round\(s\) since the last clean round/.test(b.title)));
});

// ---- C1-8: the security wording heuristic ---------------------------------------------------------------------------------

test('C1-8: ordinary business wording is not a security finding, and real security wording still is', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR };
  round(ctx, s, 1, [['low', 'Say who may authorise a leave request'], ['low', 'Describe the permissions of managers'], ['low', 'Say which team access rules apply to the calendar'],
    ['low', 'Passwords are kept as plain text'], ['low', 'The search field allows SQL injection'], ['low', 'Session tokens leak into the server logs'], ['low', 'Reasons for leave are visible to all staff', { category: 'security' }]]);
  const by = Object.fromEntries(stageFindings(ctx.state).map((f) => [f.title, [f.security, f.effective]]));
  assert.deepEqual(by['Say who may authorise a leave request'], [false, 'low']);
  assert.deepEqual(by['Describe the permissions of managers'], [false, 'low']);
  assert.deepEqual(by['Say which team access rules apply to the calendar'], [false, 'low']);
  for (const x of ['Passwords are kept as plain text', 'The search field allows SQL injection', 'Session tokens leak into the server logs', 'Reasons for leave are visible to all staff']) assert.deepEqual(by[x], [true, 'medium'], x);
});

test('re-review RS-3: missing access control, authentication, IDOR, GDPR and plain HTTP are security wording; describing them is not', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR };
  const yes = ['There is no authorization check on the export', 'The API does not require authentication', 'Missing access control for the reports', 'An IDOR lets staff read other requests', 'The GDPR retention period is not stated', 'Cookies are sent over HTTP not HTTPS'];
  const no = ['Managers authorise leave requests', 'Describe the authentication flow'];
  round(ctx, s, 1, [...yes, ...no].map((x) => ['low', x]));
  const by = Object.fromEntries(stageFindings(ctx.state).map((f) => [f.title, f.security]));
  for (const x of yes) assert.equal(by[x], true, x);
  for (const x of no) assert.equal(by[x], false, x);
});

// ---- C1-7: decision conflicts the user settled, and conflicts that arise during execution ---------------------------------

const typed = (ctx, id) => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-prompt', text: `approve ${id}` }));
const ask = (ctx, q) => ctx.store.transact((d, emit) => addDecision(ctx, d, emit, q));

test('C1-7: a decision conflict whose blocker was resolved is no longer listed to planners', (t) => {
  const { root, ctx } = makeProject(t, { files: { 'docs/req.md': '# Leave\n\n- FR-1: Staff can request leave for whole days.\n- FR-2: Guests can see the team calendar.\n' } });
  start(ctx, [task('T1')]);
  ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'docs/req.md', 'requirements'));
  const days = ask(ctx, { question: 'How are half days handled under FR-1?', options: ['Not at all', 'As 0.5'], recommended: 'Not at all' }); typed(ctx, days.approval);
  const guests = ask(ctx, { question: 'Does FR-2 include guests who are not signed in?', options: ['Yes', 'No'], recommended: 'No' }); typed(ctx, guests.approval);
  write(root, 'docs/req.md', '# Leave\n\n- FR-1: Staff can request leave for whole or half days.\n');
  ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'docs/req.md', 'requirements'));
  ctx.store.transact((d, emit) => checkDecisions(ctx, d, emit));
  assert.match(decisionLines(ctx.state).join('\n'), /Conflict: .*FR-1/); assert.match(decisionLines(ctx.state).join('\n'), /Conflict: .*FR-2/);
  const kept = openBlockers(ctx.state).find((b) => b.source === 'decisions' && b.title.includes('FR-1'));
  ctx.store.transact((d, emit) => resolveBlocker(ctx, d, emit, kept.id, { resolution: `Keep ${days.approval}: half days stay out of scope` }));
  const lines = decisionLines(ctx.state).join('\n');
  assert.doesNotMatch(lines, /Conflict: .*FR-1/, 'the settled conflict is left out'); assert.match(lines, /Conflict: .*FR-2/, 'the one still open is listed');
});

test('C1-7: two answers to one question given during execution get a blocker at the next reconcile', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  const a = ask(ctx, { question: 'Which calendar library?', options: ['FullCalendar', 'Own'], recommended: 'FullCalendar' }); typed(ctx, a.approval);
  const b = ask(ctx, { question: 'which calendar library', options: ['FullCalendar', 'Own'], recommended: 'Own' }); typed(ctx, b.approval);
  reconcile(ctx);
  const mine = openBlockers(ctx.state).filter((x) => x.source === 'decisions');
  assert.equal(mine.length, 1); assert.deepEqual(mine[0].decisions, [a.approval, b.approval]);
});

// ---- C2-5: provenance of a command-line resolution ------------------------------------------------------------------------

test('C2-5: a stage finding closed through the command line is recorded as the command line, not the user', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); round(ctx, { ...RR }, 1, [['low', 'Name the time zone of dates']]);
  ctx.store.transact((d, emit) => resolveStageFinding(ctx, d, emit, 'SF-1', { evidence: 'FR-1 names UTC' }));
  assert.equal(stageFinding(ctx.state, 'SF-1').resolution.by, 'cli');
});

// ---- C1-9 nits ------------------------------------------------------------------------------------------------------------

test('C1-9: trimming the list never drops an accepted finding', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR };
  round(ctx, s, 1, [['high', 'Nobody can cancel a request']]); accept(ctx, ['SF-1']);
  round(ctx, s, 2, Array.from({ length: 210 }, (_, i) => ['low', `Point ${i} of the glossary: ${'abcdefghij'[i % 10].repeat(1 + (i % 7))} ${i * 7919}`]));
  assert.equal(stageFinding(ctx.state, 'SF-1')?.status, 'accepted', 'accepted risk stays on record');
});

test('C1-9: a finding named in "supersedes" and reported again in the same round is refused, so no duplicate opens', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR };
  round(ctx, s, 1, [['high', 'Login has no lockout after failed attempts']]);
  assert.throws(() => round(ctx, s, 2, [['high', 'Billing cycles are not defined', { supersedes: ['SF-1'] }], ['high', 'Login has no lockout after failed attempts', { id: 'SF-1' }]]), /SF-1 is both reported again and superseded/);
  assert.deepEqual(stageFindings(ctx.state).map((f) => `${f.id}:${f.status}`), ['SF-1:open']);
});

test('C1-9: the delivery gate keeps one blocker per route and updates it when the count changes', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR }; const route = { id: 'main', target: 'main' };
  round(ctx, s, 1, [['high', 'Nobody can cancel a request']]); stageFindingsGate(ctx, route);
  round(ctx, s, 2, [['high', 'Nobody can cancel a request'], ['high', 'Nobody can delete a request']]); stageFindingsGate(ctx, route);
  const mine = openBlockers(ctx.state).filter((b) => b.stageFindingsGate && b.route === 'main');
  assert.equal(mine.length, 1); assert.match(mine[0].title, /held by 2 blocking review finding/); assert.match(mine[0].evidence, /SF-2/);
  round(ctx, s, 3, []); stageFindingsGate(ctx, route);
  assert.equal(openBlockers(ctx.state).filter((b) => b.stageFindingsGate).length, 0);
});

// ---- re-review RS-4 and RS-5 ----------------------------------------------------------------------------------------------

test('re-review RS-4: a finding reported twice in one round, by its ID and by its title, stays one finding and counts once', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR };
  round(ctx, s, 1, [['medium', 'The retention period of audit records is not stated']]);
  const [first] = stageFindings(ctx.state); assert.equal(first.id, 'SF-1');
  s.round = 2;
  ctx.store.transact((d, emit) => recordReviewRound(ctx, d, emit, s, { verdict: 'changes_requested', findings: [{ severity: 'medium', title: 'The retention period of audit records is not stated' }, { id: 'SF-1', severity: 'high', title: 'Audit retention is missing' }], resolved: [] }));
  const all = stageFindings(ctx.state); assert.deepEqual(all.map((f) => f.id), ['SF-1'], 'no second finding was made');
  assert.equal(all[0].effective, 'high', 'the worse of the two reports counts'); assert.equal(all[0].rounds.filter((r) => r.round === 2).length, 1, 'the round is counted once');
});

test('re-review RS-5: the command line does not settle a decision conflict; the user settles it with a typed answer', async (t) => {
  const { spawnSync } = await import('node:child_process'); const { fileURLToPath } = await import('node:url');
  const { root, ctx } = makeProject(t, { files: { 'docs/req.md': '# Leave\n\n- FR-1: Staff can request leave for whole days.\n' } });
  start(ctx, [task('T1')]);
  ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'docs/req.md', 'requirements'));
  const days = ask(ctx, { question: 'How are half days handled under FR-1?', options: ['Not at all', 'As 0.5'], recommended: 'Not at all' }); typed(ctx, days.approval);
  write(root, 'docs/req.md', '# Leave\n\n- FR-1: Staff can request leave for whole or half days.\n');
  ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'docs/req.md', 'requirements'));
  ctx.store.transact((d, emit) => checkDecisions(ctx, d, emit));
  const conflict = openBlockers(ctx.state).find((b) => b.source === 'decisions'); assert.ok(conflict);
  const cli = (...a) => spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs'), ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env(root), CLAUDE_PROJECT_DIR: '' } });
  const r = cli('blocker', 'resolve', conflict.id, 'Keep it'); assert.notEqual(r.status, 0, 'refused'); assert.match(r.stdout + r.stderr, /only you settle/);
  const { createContext: again } = await import('../src/lib/context.mjs'); const now = again(root, { session: 'session-1' });
  assert.equal(now.state.blockers[conflict.id].status, 'open'); assert.match(decisionLines(now.state).join('\n'), /Conflict: .*FR-1/);
  // The user keeps the answer for the new text, by typing it.
  const kept = ask(now, { supersedes: days.approval, question: 'How are half days handled under FR-1?', options: ['Not at all', 'As 0.5'], recommended: 'As 0.5' }); typed(now, kept.approval);
  now.store.transact((d, emit) => checkDecisions(now, d, emit));
  assert.notEqual(now.state.blockers[conflict.id].status, 'open', 'the conflict closed by itself'); assert.doesNotMatch(decisionLines(now.state).join('\n'), /Conflict: .*FR-1/);
});

test('re-review RL-8: business wording about approvals and public pages is not security wording; the missed security forms are', (t) => {
  const { ctx } = fresh(t, { idea: 'Leave requests' }); const s = { ...RR };
  const yes = ['Cookies go over HTTP, not HTTPS', 'Personal data is logged in plain text', 'The export works without any authentication', 'The endpoint is not authenticated', 'An attacker can reset any account', 'The API doesn’t check authorization', 'There is no authorization check on the export', 'Missing access control for the reports'];
  const no = ['There is no authorisation step for managers on leave', 'No authorization is needed for sick leave under two days', 'The public calendar works without authentication'];
  round(ctx, s, 1, [...yes, ...no].map((x) => ['low', x]));
  const by = Object.fromEntries(stageFindings(ctx.state).map((f) => [f.title, f.security]));
  for (const x of yes) assert.equal(by[x], true, x);
  for (const x of no) assert.equal(by[x], false, x);
});
