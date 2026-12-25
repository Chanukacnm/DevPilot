// R1 interfaces: the `devpilot branch` command, the dashboard page drawn from a real /api/overview (the branch line and the
// stage-findings card), and the VS Code model showing a stage's review status when no finding is open.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveAll, drive, git, makeProject, tempDir, write } from './helpers.mjs';
import { initProject, retryStage } from '../src/lib/bootstrap.mjs';
import { activate } from '../src/lib/activation.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { startDashboard } from '../src/dashboard/server.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'devpilot.mjs');
const model = createRequire(import.meta.url)(path.join(ROOT, 'extensions', 'vscode', 'lib', 'model.js'));
const cli = (root, ...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: 'session-1' } });
const env = (root) => ({ CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') });
const branches = (root) => git(root, 'branch', '--list', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
const approvalsOf = (root) => Object.values(createContext(root, { session: 'reader' }).state.approvals);
/** The user's own typed answer, as the hook records it. */
const typed = (root, id) => { const ctx = createContext(root, { session: 'session-1' }); ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-prompt', text: `approve ${id}` })); };
const waitingId = (out) => { assert.equal(out.status, 0, out.stderr); const m = /Waiting for the user: (A-\d+)\. Answer: approve \1\. Only a typed answer counts/.exec(out.stdout); assert.ok(m, out.stdout); return m[1]; };

// ---- devpilot branch -----------------------------------------------------------------------------------------------------

test('devpilot branch status shows the checked-out branch, the pull request targets and the policy, and creates no branch', (t) => {
  const { root } = makeProject(t, { branch: 'develop', settings: { delivery: { provider: 'simulated', routes: [{ id: 'main', target: 'main' }] } } });
  const before = branches(root);
  const out = cli(root, 'branch'); assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /^Branch: develop \(protected; commits: needs approval; pushes: needs approval\)$/m);
  assert.match(out.stdout, /^Pull request target: main$/m);
  assert.match(out.stdout, /^Protected: .*\bmain\b.*\bdevelop\b/m); assert.match(out.stdout, /^Tasks run: in the project folder/m);
  const js = cli(root, 'branch', 'status', '--json'); assert.equal(js.status, 0, js.stderr); const v = JSON.parse(js.stdout);
  assert.equal(v.active, 'develop'); assert.equal(v.policy, 'continue-current'); assert.equal(v.guard, 'protected');
  assert.deepEqual(v.targets, [{ route: 'main', target: 'main', source: 'develop' }]); assert.equal(v.commits, 'needs approval'); assert.equal(v.pushes, 'needs approval');
  assert.equal(v.worktrees.allowed, false); assert.equal(v.worktrees.strategy, 'shared');
  assert.equal(cli(root, 'branch', 'rename').status === 0, false, 'an unknown subcommand is refused');
  assert.deepEqual(branches(root), before, 'no branch was created, renamed or deleted'); assert.equal(git(root, 'branch', '--show-current'), 'develop');
});

test('devpilot branch allow-protected commit asks one typed protected-branch approval, and only the typed answer allows it', (t) => {
  const { root } = makeProject(t); // main, protected by default, no delivery route
  const id = waitingId(cli(root, 'branch', 'allow-protected', 'commit'));
  const a = approvalsOf(root).find((x) => x.id === id);
  assert.equal(a.kind, 'protected-branch'); assert.deepEqual({ action: a.items.action, branch: a.items.branch, why: a.items.why }, { action: 'commit', branch: 'main', why: 'protected' });
  assert.equal(a.title, 'Commit verified work directly on "main"'); assert.equal(a.status, 'pending');
  assert.equal(waitingId(cli(root, 'branch', 'allow-protected')), id, 'asked once: "commit" is the default and the open request is named again');
  const ctx = createContext(root, { session: 'session-1' });
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-question', text: 'yes' })), /typ/i, 'a choice in a dialog does not count');
  assert.match(cli(root, 'branch').stdout, /commits: needs approval/);
  typed(root, id);
  assert.match(cli(root, 'branch').stdout, /^Branch: main \(protected; commits: allowed\)$/m);
  const again = cli(root, 'branch', 'allow-protected', 'commit'); assert.equal(again.status, 0, again.stderr); assert.match(again.stdout, /Committing on "main" is allowed already\./);
  assert.equal(approvalsOf(root).filter((x) => x.kind === 'protected-branch').length, 1, 'no second request');
});

test('devpilot branch allow-protected push on a protected branch that is not a pull request target asks its own approval', (t) => {
  const { root } = makeProject(t, { branch: 'develop', settings: { delivery: { provider: 'simulated', routes: [{ id: 'main', target: 'main' }] } } });
  const push = waitingId(cli(root, 'branch', 'allow-protected', 'push'));
  const a = approvalsOf(root).find((x) => x.id === push);
  assert.equal(a.kind, 'protected-branch'); assert.equal(a.items.action, 'push'); assert.equal(a.items.branch, 'develop'); assert.equal(a.items.why, 'protected');
  assert.match(a.title, /^Push "develop" to /);
  // Pushing and committing are separate requests: approving the push does not allow commits.
  typed(root, push);
  const v = JSON.parse(cli(root, 'branch', '--json').stdout); assert.equal(v.pushes, 'allowed'); assert.equal(v.commits, 'needs approval');
  const commit = waitingId(cli(root, 'branch', 'allow-protected', 'commit')); assert.notEqual(commit, push);
  assert.equal(cli(root, 'branch', 'allow-protected', 'merge').status === 0, false, 'only "commit" or "push"');
  // A branch that is not protected needs nothing.
  git(root, 'checkout', '-q', '-b', 'feature');
  const free = cli(root, 'branch', 'allow-protected', 'push'); assert.equal(free.status, 0, free.stderr); assert.match(free.stdout, /"feature" is not protected, so no approval is needed\./);
  assert.equal(approvalsOf(root).filter((x) => x.kind === 'protected-branch').length, 2);
});

test('devpilot branch allow-worktrees asks one typed isolation approval', (t) => {
  const { root } = makeProject(t);
  const id = waitingId(cli(root, 'branch', 'allow-worktrees'));
  const a = approvalsOf(root).find((x) => x.id === id); assert.equal(a.kind, 'isolation'); assert.equal(a.title, 'Allow separate working copies (task worktrees) for parallel agents');
  assert.equal(waitingId(cli(root, 'branch', 'allow-worktrees')), id, 'asked once');
  const ctx = createContext(root, { session: 'session-1' });
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-question', text: 'yes' })), /typ/i, 'a choice in a dialog does not count');
  typed(root, id);
  const done = cli(root, 'branch', 'allow-worktrees'); assert.equal(done.status, 0, done.stderr); assert.match(done.stdout, new RegExp(`Task worktrees are allowed already \\(${id}\\)\\.`));
  assert.deepEqual(branches(root), ['main'], 'no branch and no worktree branch was created');
  assert.equal(git(root, 'worktree', 'list').split('\n').length, 1, 'no Git worktree was made by asking');
});

// ---- the dashboard page and the VS Code model, from a real overview ------------------------------------------------------

const PRD = '# Leave desk\n\n## Functional requirements\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n';
const PLAN = { objective: 'Leave desk', items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, { id: 'T1', kind: 'task', parent: 'E1', title: 'Requests', requirements: ['FR-1'], files: ['src/t1.mjs', 'tests/t1.test.mjs'], tests: ['tests/t1.test.mjs'], acceptance: ['Dates are checked'] }, { id: 'T2', kind: 'task', parent: 'E1', title: 'Approval', requirements: ['FR-2'], dependsOn: ['T1'], files: ['src/t2.mjs', 'tests/t2.test.mjs'], tests: ['tests/t2.test.mjs'], acceptance: ['A manager decides'] }] };
const review = (findings) => ({ status: 'completed', summary: 'reviewed', verdict: findings.length ? 'changes_requested' : 'pass', findings: findings.map(([severity, title]) => ({ severity, title, expected: 'e', actual: 'a' })) });
const planner = (root, hooks = {}) => { const seen = []; return { stage({ w, ctx }) {
  seen.push(w.stage); if (hooks[w.stage]) { const r = hooks[w.stage]({ ctx, n: seen.filter((x) => x === w.stage).length }); if (r) return r; }
  if (w.stage.endsWith('-review')) return review([]);
  const D = { requirements: ['PRD.md', PRD], discovery: ['EXISTING.md', '# What exists\n\nOne module.\n'], stack: ['TECH_STACK.md', '# Stack\n\nNode.js with node:test.\n'], architecture: ['ARCHITECTURE.md', '# Architecture\n\nOne module in src.\n'], plan: ['plan.json', JSON.stringify(PLAN)] }[w.stage];
  write(root, `.devpilot/docs/${D[0]}`, D[1]);
  return { status: 'completed', summary: `${w.stage} written`, documents: [`.devpilot/docs/${D[0]}`], ...(w.stage === 'stack' ? { tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } } : {}) };
} }; };
/** A new project on the developer's own branch "work", with a route to main. */
function fresh(t) {
  const root = tempDir(t); git(root, 'init', '-q', '-b', 'work'); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid'); git(root, 'config', 'core.autocrlf', 'false');
  initProject(root, { name: 'Leave desk', idea: 'Leave requests', settings: { capabilities: { enabled: false }, delivery: { provider: 'simulated', routes: [{ id: 'main', target: 'main' }] } } });
  const ctx = createContext(root, { session: 's1' }); activate(ctx, { env: env(root) }); claimCoordinator(ctx); return { root, ctx };
}
function getJson(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` } }, (res) => { const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString('utf8')) }); } catch (e) { reject(e); } }); });
    req.on('error', reject); req.end();
  });
}
async function liveOverview(t, ctx) {
  const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const r = await getJson(dash.port, '/api/overview'); assert.equal(r.status, 200); return r.body;
}

/** A small stand-in for the browser's document, enough for the dashboard page to draw into. It has no innerHTML at all. */
class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.className = ''; this.style = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...c) { for (const x of c) this.children.push(x instanceof FakeNode ? x : String(x)); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  set textContent(x) { this.children = [String(x)]; }
  get textContent() { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
}
const nodesOf = (n) => (n instanceof FakeNode ? [n, ...n.children.flatMap(nodesOf)] : []);
/** Draws an overview with the dashboard page's own script (no network) and returns the cards of the top area by title. */
function drawTop(o) {
  const page = fs.readFileSync(path.join(ROOT, 'src', 'dashboard', 'page.html'), 'utf8'); const script = page.split('<script>')[1].split('</script>')[0];
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML/, 'the page builds its DOM from text nodes');
  const ids = new Map(); const document = { title: '', createElement: (tag) => new FakeNode(tag), getElementById: (id) => { if (!ids.has(id)) ids.set(id, new FakeNode('div')); return ids.get(id); } };
  const sandbox = { document, fetch: async () => ({ ok: false, text: async () => '', json: async () => ({}) }), EventSource: class { constructor() { this.onmessage = null; this.onerror = null; } }, matchMedia: () => ({ matches: false }), addEventListener: () => {}, URLSearchParams, console };
  vm.createContext(sandbox); vm.runInContext(`${script}\n;globalThis.__show = (o) => { data = o; draw(); };`, sandbox); sandbox.__show(o);
  const sections = nodesOf(document.getElementById('top')).filter((n) => n.tag === 'section');
  return { first: sections[0], byTitle: (re) => sections.find((s) => re.test(s.children[0]?.textContent ?? '')) ?? null };
}

test('the dashboard page draws the branch line and the stage-findings card from a real /api/overview', async (t) => {
  const { root, ctx } = fresh(t);
  await drive(ctx, planner(root, { 'requirements-review': ({ n }) => (n === 1 ? review([['low', 'Name the time zone of dates'], ['low', 'Say how long the history is kept']]) : null) }));
  const o = await liveOverview(t, ctx);
  assert.equal(o.branch.active, 'work'); assert.equal(o.branch.policy, 'continue-current'); assert.deepEqual([...new Set(o.branch.targets.map((x) => x.target))], ['main']);
  assert.equal(o.stageFindings.open, 2); assert.equal(o.stages.find((x) => x.id === 'requirements-review').review, 'findings-carried-forward');
  const page = drawTop(o);
  assert.match(page.first.textContent, /Branch: work · Pull request target: main/, 'the header names the checked-out branch and the target apart');
  const card = page.byTitle(/^Open review findings of planning stages \(2, 0 blocking\)$/); assert.ok(card, 'the stage-findings card is drawn');
  assert.match(card.textContent, /Requirements review: findings carried forward/); assert.match(card.textContent, /SF-1 \(low\) /); assert.match(card.textContent, /SF-2 \(low\) /);
  assert.match(card.textContent, /devpilot findings accept <ID> --reason/);
  for (const n of nodesOf(card)) { assert.notEqual(n.tag, 'button'); assert.ok(!Object.keys(n).some((k) => k.startsWith('on')), 'the card holds no control'); }
  // The same overview in the VS Code model: the branch, the target and the stage findings.
  const nodes = model.overviewNodes(o);
  assert.equal(nodes.find((n) => n.id === 'branch').label, 'Branch: work'); assert.equal(nodes.find((n) => n.id === 'target').label, 'Pull request target: main');
  assert.match(nodes.find((n) => n.id === 'stage-findings').label, /^Stage findings: 2 open$/);
  assert.match(model.planNodes(o)[0].children.find((n) => n.id === 'plan/stage/requirements-review').description, /review: findings carried forward/, 'a stage that is done shows its review status beside it');
});

test('an accepted risk with no open finding stays visible on the dashboard and in the VS Code model', async (t) => {
  const { root, ctx } = fresh(t);
  const roles = planner(root, { 'requirements-review': ({ n }) => (n <= 3 ? review([['high', 'Nobody can cancel a request']]) : null) });
  await drive(ctx, roles);
  assert.equal(ctx.state.stages['requirements-review'].status, 'blocked');
  const a = ctx.store.transact((d, emit) => retryStage(ctx, d, emit, { accept: true })); assert.equal(a?.kind, 'accept-stage-findings');
  approveAll(ctx); await drive(ctx, roles);
  const o = await liveOverview(t, ctx);
  const s = o.stages.find((x) => x.id === 'requirements-review'); assert.equal(s.status, 'done'); assert.equal(s.review, 'accepted-risk');
  assert.equal(o.stageFindings.open, 0, 'no finding is open: SF-1 was accepted');
  // Dashboard: the review status is drawn although nothing is open.
  const page = drawTop(o);
  assert.equal(page.byTitle(/^Open review findings/), null);
  const card = page.byTitle(/^Review status of planning stages$/); assert.ok(card, 'a card shows the review status');
  assert.match(card.textContent, /Requirements review: accepted risk/); assert.match(card.textContent, /No review finding of a planning stage is open/);
  // VS Code: the overview node and the planning stage both say "accepted risk", not merely "done".
  const node = model.overviewNodes(o).find((n) => n.id === 'stage-findings'); assert.ok(node, 'the VS Code overview shows the review status');
  assert.match(node.label, /no open finding/); assert.match(node.description, /Requirements review: accepted risk/);
  const stage = model.planNodes(o)[0].children.find((n) => n.id === 'plan/stage/requirements-review'); assert.match(stage.description, /^done · review: accepted risk$/);
  // A clean review adds nothing: the stages without findings keep their plain status.
  for (const x of o.stages.filter((y) => y.review === 'clean')) assert.doesNotMatch(model.planNodes(o)[0].children.find((n) => n.id === `plan/stage/${x.id}`).description, /review/);
});

test('the VS Code model shows a review in findings-carried-forward or accepted-risk without open findings, and stays quiet when clean', () => {
  const base = { project: 'P', run: 'running', progress: {}, stages: [{ id: 'requirements', title: 'Requirements', status: 'done' }, { id: 'requirements-review', title: 'Requirements review', status: 'done', review: 'accepted-risk' }] };
  const reviews = [{ stage: 'requirements-review', title: 'Requirements review', status: 'accepted-risk', round: 1 }];
  const accepted = model.overviewNodes({ ...base, stageFindings: { total: 1, open: 0, blocking: 0, security: 0, reviews, list: [] } }).find((n) => n.id === 'stage-findings');
  assert.ok(accepted); assert.equal(accepted.description, 'Requirements review: accepted risk');
  const clean = model.overviewNodes({ ...base, stages: [{ ...base.stages[1], review: 'clean' }], stageFindings: { total: 0, open: 0, blocking: 0, security: 0, reviews: [{ ...reviews[0], status: 'clean' }], list: [] } });
  assert.equal(clean.find((n) => n.id === 'stage-findings'), undefined, 'a clean review needs no node');
  assert.equal(model.planNodes({ ...base, stages: [{ ...base.stages[1], review: 'clean' }] })[0].children[0].description, 'done');
  assert.equal(model.planNodes({ ...base, stages: [{ ...base.stages[1], review: '<b>x</b>\u0000' }] })[0].children[0].description, 'done · review: <b>x</b> ', 'shown as plain text, control characters removed');
});
