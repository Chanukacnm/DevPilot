// RC-1 automatic commit-to-pull-request delivery. The developer approves the delivery configuration once (repository,
// remote, checked-out branch, target) with a typed answer. After that DevPilot commits, pushes, creates or extends the pull
// request, follows CI, pushes verified corrections and says when the pull request is ready. It never creates or switches
// branches, and never approves or merges: every test runs with a provider that fails on any such call.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { approveAll, defaults, drive, git, makeProject, start, task, write } from './helpers.mjs';
import { createSimulated, simulatedPeople } from '../src/providers/simulated.mjs';
import { ProviderError } from '../src/providers/http.mjs';
import { deliverOnce, retryRoute } from '../src/lib/delivery.mjs';
import { requestDeliveryConfig } from '../src/lib/delivery-config.mjs';
import { approvalCheck, requestScopeApproval, scopeApproval } from '../src/lib/approvals.mjs';
import { resolveBlocker } from '../src/lib/blockers.mjs';
import { applyPlan } from '../src/lib/plan.mjs';
import { notices } from '../src/lib/notify.mjs';
import { reconcile } from '../src/lib/engine.mjs';
import { restrict, unrestrict } from '../src/lib/activation.mjs';
import { namingViolations } from '../src/lib/policy-rules.mjs';

let time = Date.now();
const later = (s = 3600) => { time += s * 1000; };
const settings = (delivery = {}, more = {}) => ({ delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }], ...delivery }, ...more });
const MERGE_OR_APPROVE = /merge|approve|complete/i;
function setup(t, { delivery = {}, more = {}, files = {} } = {}) {
  const p = makeProject(t, { remote: true, branch: 'feature', settings: settings(delivery, more), now: () => time, files });
  const c = { git: p.ctx.git, root: p.root }; const host = createSimulated(p.ctx.config.delivery, c); const forbidden = [];
  // The provider as DevPilot sees it: asking it for anything that merges or approves fails the test at once.
  const provider = new Proxy(host, { get(target, prop) { if (typeof prop === 'string' && MERGE_OR_APPROVE.test(prop)) { forbidden.push(prop); throw new Error(`DevPilot asked the provider to ${prop}`); } return target[prop]; } });
  const go = (agents = {}, opts = {}) => drive(p.ctx, agents, { provider, onRound: () => later(60), ...opts });
  const deliver = async (prov = provider) => { later(60); return deliverOnce(p.ctx, { provider: prov }); };
  return { ...p, host, provider, forbidden, go, deliver, people: simulatedPeople(p.ctx.config.delivery, c) };
}
/** `devpilot delivery setup`: one request; the user's typed answer comes later (approveAll answers as "approve A-n"). */
const configure = (ctx, opts = {}) => ctx.store.transact((d, emit) => requestDeliveryConfig(ctx, d, emit, opts));
const prs = (ctx) => Object.values(ctx.state.prs);
const approvals = (ctx, kind = null) => Object.values(ctx.state.approvals).filter((a) => !kind || a.kind === kind);
const events = (ctx, type) => ctx.store.recent(5000).filter((e) => e.type === type);
const remoteHead = (root, branch) => git(root, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0];
const network = () => Object.assign(new Error('no network'), { name: 'DevPilotError', code: 'PROVIDER', kind: 'network' });
const offline = (provider, name) => new Proxy(provider, { get(target, prop) { return prop === name ? async () => { throw network(); } : target[prop]; } });
const ciFix = (file) => (a) => { if (!a.item.ciFix) return defaults.builder(a); write(a.dir, 'src/t1.mjs', "export const t1 = () => 't1'; // corrected for CI\n"); if (file) write(a.dir, file, 'export const extra = 1;\n'); return { status: 'completed', summary: `${a.item.id} corrects the CI job`, files: ['src/t1.mjs', ...(file ? [file] : [])] }; };

test('automatic delivery: from setup to the pull request, with one delivery-config approval and none for each commit or push', async (t) => {
  const { root, ctx, people, go, forbidden } = setup(t);
  ctx.store.transact((d) => { d.instructions['FR-1'] = { id: 'FR-1', text: 'Each module names itself', type: 'requirement', status: 'active' }; });
  const asked = configure(ctx); assert.equal(asked.already, false); assert.equal(asked.approval.kind, 'delivery-config'); assert.equal(asked.approval.status, 'pending');
  assert.deepEqual([asked.approval.items.remote, asked.approval.items.source, asked.approval.items.target], ['origin', 'feature', 'main']);
  start(ctx, [task('T1', { requirements: ['FR-1'] })]); await go();
  assert.equal(people.list().length, 1); const pr = prs(ctx)[0]; assert.equal(pr.state, 'open'); assert.equal(pr.branch, 'feature'); assert.equal(remoteHead(root, 'feature'), pr.head);
  assert.deepEqual([...new Set(approvals(ctx).map((a) => a.kind))].sort(), ['delivery-config', 'scope'], 'nothing else was asked: no commit, push, amend or branch approval');
  assert.equal(approvals(ctx, 'delivery-config').length, 1); assert.equal(approvals(ctx).filter((a) => a.status === 'pending').length, 0);
  assert.equal(ctx.config.delivery.routes[0].source, 'feature', 'the approved source branch is in the settings');
  assert.equal(scopeApproval(ctx).current.length, 1, 'writing the approved values did not make the scope approval out of date');
  // Asked again only when one of the four values changes.
  const again = configure(ctx); assert.equal(again.already, true); assert.equal(approvals(ctx, 'delivery-config').length, 1);
  assert.throws(() => configure(ctx, { remote: 'upstream' }), /The remote "upstream" is not set up/);
  // The description: requirements and acceptance criteria, limitations, and the exact VAL-28 lines.
  const body = people.list()[0].body; const sha = ctx.state.items.T1.commit;
  assert.match(body, /## Requirements and acceptance criteria\n\n- \*\*T1\*\*\n {2}- FR-1: Each module names itself\n {2}- AC-1: T1 returns its name \(met\)/);
  assert.ok(body.includes(`- ${sha.slice(0, 10)} T1: made by DevPilot with exactly its reviewed content`), body);
  assert.match(body, /## Checks\n\n- The tasks in this pull request \(T1\) each passed /); assert.match(body, /## Limitations\n\n- None recorded for the tasks in this pull request/);
  assert.deepEqual(forbidden, []);
});

test('an open pull request a person made from the branch is reused, and its description is left as it is', async (t) => {
  const { root, ctx, host, people, go } = setup(t);
  git(root, 'push', '-q', 'origin', 'feature'); await host.createPullRequest({ source: 'feature', target: 'main', title: 'Work in progress', body: 'Written by a person' });
  configure(ctx); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await go();
  assert.equal(people.list().length, 1, 'no second pull request'); const rec = prs(ctx)[0]; assert.equal(rec.id, '1'); assert.equal(rec.adopted, true);
  assert.deepEqual([...rec.items].sort(), ['T1', 'T2']); assert.equal(remoteHead(root, 'feature'), rec.head);
  assert.equal(people.list()[0].body, 'Written by a person'); assert.equal(people.list()[0].title, 'Work in progress');
});

test('tasks that finish while the pull request is open are added to it by themselves, and its description is updated', async (t) => {
  const { root, ctx, people, go } = setup(t); configure(ctx);
  start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] }), task('T3', { dependsOn: ['T1'] })]); await go();
  assert.equal(people.list().length, 1); const rec = prs(ctx)[0]; assert.equal(rec.state, 'open');
  assert.deepEqual([...rec.items].sort(), ['T1', 'T2', 'T3']); assert.equal(rec.commits.length, 3);
  for (const id of ['T1', 'T2', 'T3']) assert.equal(ctx.state.items[id].delivery, 'pr_open', id);
  assert.equal(remoteHead(root, 'feature'), rec.head); assert.equal(git(root, 'rev-parse', 'HEAD'), rec.head);
  const first = ctx.state.commits[ctx.state.items.T1.commit]; assert.equal(git(root, 'merge-base', first.sha, rec.head), first.sha, 'the branch only grew');
  const auto = events(ctx, 'pr.amended'); assert.ok(auto.length >= 1); for (const e of auto) assert.match(e.summary, /automatically, under the delivery configuration A-\d+/);
  assert.equal(approvals(ctx, 'amend').length, 0, 'no amend approval');
  const body = people.list()[0].body;
  for (const id of ['T1', 'T2', 'T3']) { assert.ok(body.includes(`- ${ctx.state.items[id].commit.slice(0, 10)} ${id}: made by DevPilot with exactly its reviewed content`), id); assert.match(body, new RegExp(`- \\*\\*${id}\\*\\*\\n {2}- AC-1: ${id} returns its name`)); }
  assert.match(body, /The tasks in this pull request \(T1, T2, T3\) each passed/); assert.equal(people.list()[0].title, 'Add T1 and 2 more'); assert.ok(!rec.bodyPending, 'the description was written');
});

test('without the delivery-config approval the open pull request stays frozen, as before', async (t) => {
  const { root, ctx, people, go } = setup(t);
  start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] }), task('T3', { dependsOn: ['T1'] })]); await go(); await go();
  assert.equal(people.list().length, 1); const rec = prs(ctx)[0]; assert.ok(rec.items.includes('T1'));
  const waiting = ['T2', 'T3'].filter((x) => !rec.items.includes(x)); assert.ok(waiting.length, 'later work waits in the queue'); for (const w of waiting) assert.equal(ctx.state.items[w].delivery, 'committed');
  assert.equal(remoteHead(root, 'feature'), rec.head); assert.equal(events(ctx, 'pr.amended').length, 0); assert.equal(approvals(ctx, 'delivery-config').length, 0);
});

test('an interrupted create and an interrupted push are completed, not repeated', async (t) => {
  const { root, ctx, people, provider, go } = setup(t); configure(ctx);
  start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]);
  // The create: the branch is pushed, then the service cannot be reached.
  await go({}, { provider: offline(provider, 'findPullRequests'), until: (c) => Object.values(c.state.prs).some((p) => p.state === 'creating') });
  assert.equal(prs(ctx)[0].state, 'creating'); assert.equal(people.list().length, 0); assert.equal(remoteHead(root, 'feature'), prs(ctx)[0].head);
  // The push of an addition: it reaches the remote, and the run stops before it is recorded.
  const transact = ctx.store.transact.bind(ctx.store); let stopped = 0;
  ctx.store.transact = (fn) => { if (!stopped && /r\.amending = null/.test(String(fn))) { stopped++; throw new Error('stopped'); } return transact(fn); };
  await assert.rejects(go(), /stopped/); ctx.store.transact = transact;
  assert.equal(people.list().length, 1, 'the interrupted create was completed once'); const rec = prs(ctx)[0]; assert.equal(rec.items.length, 1);
  const pushed = remoteHead(root, 'feature'); assert.equal(rec.amending.tip, pushed); assert.notEqual(rec.head, pushed);
  await go();
  const done = prs(ctx)[0]; assert.equal(done.head, pushed, 'no second, different push'); assert.equal(done.amending, null); assert.deepEqual([...done.items].sort(), ['T1', 'T2']);
  assert.equal(people.list().length, 1); assert.match(people.list()[0].body, /T2: made by DevPilot/);
});

test('another branch checked out: nothing is pushed, and it is said why', async (t) => {
  const { root, ctx, people, go } = setup(t); configure(ctx);
  git(root, 'checkout', '-q', '-b', 'other'); start(ctx, [task('T1')]); await go();
  assert.equal(ctx.state.items.T1.verification, 'verified', 'work goes on');
  assert.equal(people.list().length, 0); assert.equal(remoteHead(root, 'other'), ''); assert.equal(remoteHead(root, 'feature'), '');
  const b = Object.values(ctx.state.blockers).find((x) => x.status === 'open' && x.source === 'delivery'); assert.ok(b, JSON.stringify(Object.values(ctx.state.blockers).map((x) => x.title)));
  assert.match(b.title, /delivers from "feature", but "other" is checked out/); assert.match(b.title, /does not switch branches/);
  assert.equal(git(root, 'branch', '--show-current'), 'other', 'no branch was switched'); assert.equal(git(root, 'branch', '--list').split('\n').length, 3, 'no branch was created');
});

test('a CI failure: a correction limited to the files of the pull request is not asked about again, and its verified commit is pushed', async (t) => {
  const { root, ctx, people, host, go, deliver } = setup(t); configure(ctx); start(ctx, [task('T1')]); await go();
  const scopes = approvals(ctx, 'scope').length;
  people.checkRuns((await host.getPullRequest('1')).headSha, [{ id: 'r1', name: 'unit', conclusion: 'failure', text: 'not ok 1 - t1' }]); await deliver();
  const fix = ctx.state.items['CI-1']; assert.ok(fix, 'the corrective task is added'); assert.equal(fix.ciFix.pr, prs(ctx)[0].key);
  assert.equal(approvals(ctx, 'scope').length, scopes, 'no new scope approval is asked'); assert.equal(approvals(ctx).filter((a) => a.status === 'pending').length, 0);
  assert.equal(approvalCheck(ctx)(fix), true, 'the delivery configuration covers it');
  await go({ builder: ciFix(null) });
  const rec = prs(ctx)[0]; assert.equal(ctx.state.items['CI-1'].verification, 'verified'); assert.ok(rec.items.includes('CI-1'), JSON.stringify(rec)); assert.equal(remoteHead(root, 'feature'), rec.head);
  assert.match(git(root, 'show', `${rec.head}:src/t1.mjs`), /corrected for CI/); assert.equal(people.list().length, 1);
  assert.equal(approvals(ctx, 'scope').length, scopes); assert.equal(approvals(ctx).filter((a) => a.status === 'pending').length, 0);
});

test('a CI correction that changes another file asks for the scope approval, and goes on once it is given', async (t) => {
  const { ctx, people, host, go, deliver } = setup(t); configure(ctx); start(ctx, [task('T1')]); await go();
  people.checkRuns((await host.getPullRequest('1')).headSha, [{ id: 'r1', name: 'unit', conclusion: 'failure', text: 'not ok 1 - t1' }]); await deliver();
  assert.equal(approvals(ctx).filter((a) => a.status === 'pending').length, 0);
  await go({ builder: ciFix('src/extra.mjs') });
  const ask = approvals(ctx, 'scope').find((a) => a.status === 'pending'); assert.ok(ask, 'the scope approval is asked'); assert.ok('CI-1' in ask.items.scope);
  assert.notEqual(ctx.state.items['CI-1'].verification, 'verified'); assert.ok(!prs(ctx)[0].items.includes('CI-1'), 'nothing of it is pushed before the answer');
  approveAll(ctx); await go();
  assert.ok(prs(ctx)[0].items.includes('CI-1')); assert.equal(people.list().length, 1);
});

test('the ready notice: once for each head of the open pull request, never again for the same head', async (t) => {
  const { ctx, people, go, deliver } = setup(t); configure(ctx); start(ctx, [task('T1')]); await go();
  assert.equal(events(ctx, 'pr.ready').length, 0, 'not before its checks pass');
  people.checks('1', 'passed'); await deliver(); await deliver();
  const first = events(ctx, 'pr.ready'); assert.equal(first.length, 1); assert.match(first[0].summary, /ready for a person to review and merge/); assert.match(first[0].summary, /does not approve or merge/);
  assert.ok(notices(ctx).some((n) => /ready for a person to review and merge/.test(n.text)));
  people.checks('1', 'failed'); await deliver(); people.checks('1', 'passed'); await deliver(); assert.equal(events(ctx, 'pr.ready').length, 1, 'the same head is not told again');
  people.review('1', 'changes_requested'); await deliver(); people.review('1', 'pending'); await deliver(); assert.equal(events(ctx, 'pr.ready').length, 1);
  // A new head: another task is added to the pull request, and it is told once more.
  ctx.store.transact((d, emit) => { applyPlan(d, { items: [task('T2')] }, { now: ctx.now(), source: 'test' }); requestScopeApproval(ctx, d, emit); }); approveAll(ctx); await go(); await deliver();
  const rec = prs(ctx)[0]; assert.ok(rec.items.includes('T2')); const all = events(ctx, 'pr.ready'); assert.equal(all.length, 2); assert.equal(rec.ready.head, rec.head);
  await deliver(); assert.equal(events(ctx, 'pr.ready').length, 2);
});

test('no code path asks the provider to merge or approve, and a person\'s approval merges nothing', async (t) => {
  const { ctx, people, go, deliver, forbidden } = setup(t); configure(ctx); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await go();
  people.review('1', 'approved'); people.checks('1', 'passed'); await deliver(); await deliver(); await go();
  assert.deepEqual(forbidden, []); assert.equal(people.list()[0].state, 'open', 'approved is not merged'); assert.equal(people.list()[0].review, 'approved');
  assert.equal(prs(ctx)[0].state, 'open'); assert.equal(events(ctx, 'pr.ready').length, 1);
  // Nor is there such a call in the code that talks to a service.
  const dirs = ['src/lib', 'src/providers'].map((d) => path.join(import.meta.dirname, '..', d));
  for (const dir of dirs) for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.mjs'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8'); const calls = f === 'simulated.mjs' ? text.slice(0, text.indexOf('export const simulatedPeople')) : text;
    assert.doesNotMatch(calls, /\b(?:merge|approve|complete)PullRequest\s*\(|enableAutoMerge|autoCompleteSetBy|\/pulls\/[^'"`]*\/merge\b|\/reviews['"`]\s*,\s*\{[^}]*APPROVE/i, f);
  }
});

test('devpilot delivery setup asks once, names what it binds, and asks for a target when there is none', (t) => {
  const { root, ctx } = setup(t, { delivery: { authorized: false, routes: [] } });
  const cli = (...a) => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'devpilot.mjs'), 'delivery', 'setup', ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: 'session-1' } });
  const none = cli(); assert.equal(none.status, 2); assert.match(none.stderr, /devpilot delivery setup --target <branch>/);
  const r = cli('--target', 'main'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Waiting for the user: A-\d+, to deliver "feature" to "main" on origin automatically/);
  const a = approvals(ctx, 'delivery-config')[0]; assert.equal(a.status, 'pending'); assert.ok(typeof a.items.repo === 'string' && !a.items.repo.includes(root), 'the address is kept only as a fingerprint');
  assert.ok(a.details.some((x) => /new route "main" and turning pull requests on/.test(x)), 'it says the scope approval is asked again too');
  assert.equal(cli('--target', 'main').stdout.match(/A-\d+/)[0], a.id, 'the same request, not a second one');
  assert.equal(cli('--target', 'feature').status, 1, 'the checked-out branch cannot be the target');
});

// ---- suspected defects (f) ------------------------------------------------------------------------------------------------

test('f1: branch naming is checked against the branch delivery pushes, not devpilot/<route>/1', (t) => {
  const { ctx, root } = makeProject(t, { branch: 'feature/login', settings: settings({ routes: [{ id: 'main', target: 'main' }, { id: 'prod', source: 'main', target: 'production' }] }) });
  assert.deepEqual(namingViolations(ctx, ctx.state, { branch: ['^feature/'] }), [], 'the checked-out branch matches; the relay route pushes nothing');
  git(root, 'checkout', '-q', '-b', 'work');
  const out = namingViolations(ctx, ctx.state, { branch: ['^feature/'] }); assert.deepEqual(out.map((v) => v.branch), ['work']); assert.doesNotMatch(out[0].remediation, /devpilot\//);
});

test('f3: a reviewer\'s request for changes is told again when it comes back, and its blocker ends when it is withdrawn', async (t) => {
  const { ctx, people, go, deliver } = setup(t); start(ctx, [task('T1')]); await go();
  const asked = () => Object.values(ctx.state.blockers).filter((b) => /asked for changes/.test(b.title));
  people.review('1', 'changes_requested'); await deliver(); assert.equal(asked().length, 1); assert.equal(asked()[0].status, 'open');
  ctx.store.transact((d, emit) => resolveBlocker(ctx, d, emit, asked()[0].id, { resolution: 'Talked to the reviewer', by: 'user' }));
  people.review('1', 'approved'); await deliver();
  people.review('1', 'changes_requested'); await deliver();
  assert.equal(asked().filter((b) => b.status === 'open').length, 1, 'the second request is told too'); assert.equal(asked().length, 2);
  people.review('1', 'approved'); await deliver(); assert.equal(asked().filter((b) => b.status === 'open').length, 0, 'resolved once the service no longer reports it');
});

test('f4: a merged pull request of earlier work from the same branch is never taken for the new one', async (t) => {
  const { root, ctx, host, people, provider, go } = setup(t);
  write(root, 'notes.txt', 'earlier\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Earlier work'); git(root, 'push', '-q', 'origin', 'feature');
  await host.createPullRequest({ source: 'feature', target: 'main', title: 'Earlier work', body: '' }); people.merge('1'); git(root, 'pull', '-q', '--no-rebase', 'origin', 'main');
  // A service that lists a merged pull request without its head, as some do.
  const headless = new Proxy(provider, { get(target, prop) { return prop === 'findPullRequests' ? async (q) => (await target.findPullRequests(q)).map((p) => (p.state === 'merged' ? { ...p, headSha: null } : p)) : target[prop]; } });
  start(ctx, [task('T1')]); await go({}, { provider: headless });
  assert.equal(people.list().length, 2, 'a new pull request for the new work'); const rec = prs(ctx).at(-1); assert.equal(rec.id, '2'); assert.equal(rec.state, 'open'); assert.ok(rec.items.includes('T1'));
});

test('a change written to the settings file before the setup is applied is not carried over with the scope approval', async (t) => {
  const { root, ctx } = setup(t);
  start(ctx, [task('T1')]); reconcile(ctx); approveAll(ctx); reconcile(ctx);
  const scope = scopeApproval(ctx).current; assert.equal(scope.length, 1, JSON.stringify(approvals(ctx).map((a) => [a.kind, a.status])));
  configure(ctx);
  // This process keeps the settings it read (as one made with fixed settings does). Another route is written into the file
  // after that: it needs the scope approval.
  const kept = ctx.config; Object.defineProperty(ctx, 'config', { get: () => kept });
  const file = path.join(root, '.devpilot', 'config.json'); const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.delivery.routes.push({ id: 'release', target: 'release' }); fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  approveAll(ctx); reconcile(ctx);
  const a = approvals(ctx, 'delivery-config')[0]; assert.ok(a.applied && !a.problem, JSON.stringify(a));
  assert.equal(ctx.config.delivery.routes.length, 2);
  assert.ok(!scopeApproval(ctx).current.some((x) => x.id === scope[0].id), 'the scope approval made without the new route does not count for it');
});

// ---- Review 88a661bf (AD-1 to AD-4), from the reviewer's reproductions d1 to d4 --------------------------------------------
const addTasks = (ctx, items) => { ctx.store.transact((d, emit) => { applyPlan(d, { items }, { now: ctx.now(), source: 'test' }); requestScopeApproval(ctx, d, emit); }); approveAll(ctx); };

test('AD-1: after a setup for another target, the open pull request to the old target gets nothing by itself', async (t) => {
  const { root, ctx, people, go, deliver } = setup(t); git(root, 'push', '-q', 'origin', 'main:dev');
  configure(ctx); start(ctx, [task('T1')]); await go();
  assert.equal(people.list()[0].target, 'main');
  configure(ctx, { target: 'dev' }); approveAll(ctx); reconcile(ctx);
  assert.equal(ctx.config.delivery.routes[0].target, 'dev');
  addTasks(ctx, [task('T2')]); await go(); await deliver();
  const rec = prs(ctx).find((r) => r.target === 'main'); assert.ok(!rec.items.includes('T2'), JSON.stringify(rec.items));
  assert.equal(events(ctx, 'pr.amended').length, 0, 'nothing was added to it');
});

test('AD-4: after the user merges the newer target into the branch, verified work is still added to the open pull request', async (t) => {
  const { root, origin, ctx, go, deliver } = setup(t); configure(ctx); start(ctx, [task('T1')]); await go();
  const other = path.join(root, '..', `${path.basename(root)}-colleague`); git(root, 'clone', '-q', origin, other); t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  git(other, 'config', 'user.name', 'C'); git(other, 'config', 'user.email', 'c@example.invalid'); git(other, 'checkout', '-q', 'main'); write(other, 'lib/c.txt', 'c\n'); git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'Colleague work'); git(other, 'push', '-q', 'origin', 'main');
  git(root, 'fetch', '-q', 'origin'); git(root, 'merge', '-q', '--no-edit', 'origin/main'); reconcile(ctx);
  addTasks(ctx, [task('T2')]); await go(); await deliver(); await deliver();
  assert.ok(prs(ctx)[0].items.includes('T2'), JSON.stringify({ items: prs(ctx)[0].items, commits: Object.values(ctx.state.commits).map((c) => [c.subject, c.status, c.label]) }));
});

test('AD-2: a CI correction that the plan turns into other work in the same files is no longer covered', async (t) => {
  const { ctx, people, host, go, deliver } = setup(t); configure(ctx); start(ctx, [task('T1')]); await go();
  people.checkRuns((await host.getPullRequest('1')).headSha, [{ id: 'r1', name: 'unit', conclusion: 'failure', text: 'not ok 1 - t1' }]); await deliver();
  assert.equal(approvalCheck(ctx)(ctx.state.items['CI-1']), true, 'as DevPilot made it, it is covered');
  const before = ctx.state.items['CI-1'];
  ctx.store.transact((d) => applyPlan(d, { items: [{ id: 'CI-1', kind: 'task', title: 'Add an export of customer data', objective: 'A new feature, not a correction', risk: 'high', files: before.files, acceptance: ['Customer data is exported'] }] }, { now: ctx.now(), source: 'agent' }));
  assert.equal(approvalCheck(ctx)(ctx.state.items['CI-1']), false, 'the new content was never approved');
});

test('AD-3: a protected term in a requirement holds delivery before anything is sent, and never reaches the description', async (t) => {
  const { root, ctx, people, go } = setup(t); const terms = path.join(root, '..', `${path.basename(root)}-terms`); fs.writeFileSync(terms, 'zebrafish\n'); t.after(() => fs.rmSync(terms, { force: true }));
  const file = path.join(root, '.devpilot', 'config.json'); const raw = JSON.parse(fs.readFileSync(file, 'utf8')); raw.identity = { ...(raw.identity ?? {}), termsFile: terms }; fs.writeFileSync(file, JSON.stringify(raw));
  ctx.store.transact((d) => { d.instructions['FR-1'] = { id: 'FR-1', text: 'Import the orders of Zebrafish each night', type: 'requirement', status: 'active' }; });
  configure(ctx); start(ctx, [task('T1', { requirements: ['FR-1'] })]); await go();
  assert.ok(!people.list().some((p) => /zebrafish/i.test(`${p.title}\n${p.body}`)), 'the protected name is not on the service');
  assert.equal(remoteHead(root, 'feature'), '', 'nothing was pushed');
  assert.ok(Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /protected terms list/.test(b.title)), 'a blocker says why');
});

test('AD-5: a description update the service refuses after the push does not hold delivery; it is said, and tried again', async (t) => {
  const { root, ctx, people, provider, go, deliver } = setup(t); configure(ctx);
  // The error the real services throw (src/providers/http.mjs), not one made to look like it.
  let calls = 0; let refuse = 'forbidden'; let wait = null;
  const flaky = new Proxy(provider, { get(target, prop) { return prop === 'updatePullRequest' ? async (...a) => { calls++; if (refuse) throw new ProviderError(refuse, `the service refused (${refuse})`, { status: 403, retryAfterMs: wait }); return target.updatePullRequest(...a); } : target[prop]; } });
  start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await go({}, { provider: flaky });
  const rec = () => prs(ctx)[0]; const route = () => ctx.state.routes.main;
  const notice = () => Object.values(ctx.state.blockers).find((b) => b.status === 'open' && /description could not be updated/.test(b.title));
  assert.deepEqual([...rec().items].sort(), ['T1', 'T2'], 'T2 was added'); assert.equal(remoteHead(root, 'feature'), rec().head, 'and pushed');
  assert.equal(route().hold, null, 'the route is not on hold'); assert.equal(route().error, null);
  assert.ok(!Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /^Delivery to main/.test(b.title)), 'no delivery blocker');
  assert.equal(people.list()[0].title, 'T1: Add T1', 'the description is the old one'); assert.equal(rec().bodyPending, true); assert.equal(rec().describeFailed.lasting, true);
  assert.equal(events(ctx, 'pr.describe-failed').length, 1);
  const tried = calls; await deliver(flaky); await deliver(flaky);
  assert.equal(calls, tried, 'a lasting refusal is not repeated for the same head');
  assert.ok(notice(), 'a notice says so'); assert.match(notice().title, /devpilot delivery retry main/);
  assert.equal(route().hold, null);
  people.checks(rec().id, 'passed'); await deliver(flaky);
  assert.ok(events(ctx, 'pr.ready').some((e) => e.summary.includes('ready for a person to review')), 'the ready notice still comes'); assert.equal(rec().describeFailed.lasting, true);
  // After the cause is corrected, a retry writes it, and the notice ends.
  refuse = null; retryRoute(ctx, 'main'); await deliver(flaky); await deliver(flaky);
  assert.equal(people.list()[0].title, 'Add T1 and 1 more'); assert.ok(!rec().bodyPending); assert.equal(rec().describeFailed, undefined);
  assert.ok(!notice(), 'the notice is resolved');
  // One passing failure is tried again on the next look without a notice; a second one in a row is said.
  const key = Object.keys(ctx.state.prs)[0]; ctx.store.transact((d) => { d.prs[key].bodyPending = true; }); refuse = 'network';
  await deliver(flaky); assert.equal(rec().describeFailed.lasting, false); await deliver(flaky); assert.ok(!notice(), 'no notice for one passing failure');
  let before = calls; await deliver(flaky); assert.equal(calls, before + 1, 'tried again'); assert.equal(rec().describeFailed.count >= 2, true);
  await deliver(flaky); assert.ok(notice(), 'a second failure in a row is said');
  // A service that asks to wait is not asked again before then.
  refuse = 'rate_limited'; wait = 3_600_000; await deliver(flaky); before = calls; await deliver(flaky); await deliver(flaky);
  assert.equal(calls, before, 'not asked again before its Retry-After');
  refuse = null; wait = null; time += 3_600_000; await deliver(flaky); await deliver(flaky);
  assert.ok(!rec().bodyPending, 'written after the wait'); assert.equal(route().hold, null); assert.ok(!notice());
});

test('AD-5 follow-up: the description notice says what holds now, during a restriction and after commits were added', async (t) => {
  const { ctx, provider, go, deliver } = setup(t); configure(ctx);
  const flaky = new Proxy(provider, { get(target, prop) { return prop === 'updatePullRequest' ? async () => { throw new ProviderError('forbidden', 'the service refused (forbidden)', { status: 403 }); } : target[prop]; } });
  start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await go({}, { provider: flaky });
  const key = Object.keys(ctx.state.prs)[0]; const rec = () => ctx.state.prs[key];
  const open = () => Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && /description could not be updated/.test(b.title));
  await deliver(flaky); assert.equal(open().length, 1); assert.match(open()[0].title, /when commits are added to it, or after: devpilot delivery retry main$/);
  const first = open()[0].id;
  // While a restriction is in force, nothing is tried, and the notice says when it is: a lasting refusal still needs new
  // commits or a retry after the restriction ends.
  restrict(ctx, { operation: 'pull-requests', evidence: 'HTTP 403: pull request updates are not allowed for this token' });
  let calls = 0; const counted = new Proxy(flaky, { get(target, prop) { return prop === 'updatePullRequest' ? async (...a) => { calls++; return target.updatePullRequest(...a); } : target[prop]; } });
  await deliver(counted); assert.equal(open().length, 1, 'one notice, not two');
  assert.match(open()[0].title, /DevPilot tries again once .*pull-requests.* is no longer in force, and then when commits are added to it, or after: devpilot delivery retry main$/);
  assert.notEqual(open()[0].id, first); assert.equal(ctx.state.blockers[first].status, 'resolved'); assert.match(ctx.state.blockers[first].resolution, /Replaced by a notice that says what holds now/);
  // The restriction ends with the same head: nothing is tried, as the notice said, and it says what holds now.
  unrestrict(ctx, 'pull-requests', { evidence: 'Updates work again' });
  await deliver(counted); assert.equal(calls, 0, 'a lasting refusal is not tried again only because the restriction ended');
  assert.equal(open().length, 1); assert.match(open()[0].title, /DevPilot tries again when commits are added to it, or after: devpilot delivery retry main$/);
  // Commits were added since the refusal (its head is older): during a restriction the notice names only the restriction.
  ctx.store.transact((d) => { d.prs[key].describeFailed.head = '0'.repeat(40); });
  restrict(ctx, { operation: 'pull-requests', evidence: 'HTTP 403 again' });
  await deliver(counted); assert.equal(calls, 0); assert.match(open()[0].title, /DevPilot tries again once .*pull-requests.* is no longer in force$/);
  // Without a restriction it is tried at once; the notice stays as it is until that try has an answer.
  const kept = open()[0].id; unrestrict(ctx, 'pull-requests', { evidence: 'Updates work again' });
  await deliver(counted); assert.equal(calls, 1, 'tried again for the current head'); assert.equal(rec().describeFailed.head, rec().head, 'and refused again');
  assert.equal(open().length, 1); assert.equal(open()[0].id, kept, 'not resolved and raised again in the same pass');
  await deliver(counted); assert.equal(open().length, 1); assert.match(open()[0].title, /DevPilot tries again when commits are added to it, or after: devpilot delivery retry main$/);
});
