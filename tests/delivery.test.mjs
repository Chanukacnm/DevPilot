import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { approveAll, drive, git, makeProject, start, task, write, defaults } from './helpers.mjs';
import { createSimulated, simulatedPeople } from '../src/providers/simulated.mjs';
import { deliverOnce, retryRoute } from '../src/lib/delivery.mjs';
import { findUnexpectedCommits } from '../src/lib/commit.mjs';

const settings = (delivery = {}, more = {}) => ({ delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }], ...delivery }, capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 }, ...more });
// Pull requests come from the checked-out branch, and a route's target cannot be one (BR-1). As a developer does, the
// project works on a branch of its own: "feature", made before DevPilot starts.
function setup(t, opts = {}) {
  let time = Date.now(); const p = makeProject(t, { remote: true, settings: settings(opts.delivery, opts.more), now: () => time, ...opts.project }); const c = { git: p.ctx.git, root: p.root };
  git(p.root, 'checkout', '-q', '-b', 'feature'); // DevPilot notices the checked-out branch by itself
  return { ...p, people: simulatedPeople(p.ctx.config.delivery, c), host: createSimulated(p.ctx.config.delivery, c), later: (s = 3600) => { time += s * 1000; } };
}
const prs = (ctx) => Object.values(ctx.state.prs);
const onMain = (root) => { git(root, 'fetch', '-q', 'origin', 'main'); return git(root, 'ls-tree', '-r', '--name-only', 'FETCH_HEAD').split('\n'); };

for (const how of ['merge', 'squash', 'rebase']) {
  test(`an open pull request stays as it is while work goes on, and the next follows a ${how} merge`, async (t) => {
    const { root, ctx, people, later } = setup(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] }), task('T3', { dependsOn: ['T1'] })]);
    await drive(ctx);
    assert.equal(people.list().length, 1); const first = prs(ctx)[0]; const items = [...first.items]; assert.equal(first.state, 'open'); assert.ok(items.includes('T1'));
    for (const id of ['T1', 'T2', 'T3']) assert.equal(ctx.state.items[id].verification, 'verified', `${id} was finished while the pull request was open`);
    const waiting = ['T1', 'T2', 'T3'].filter((x) => !items.includes(x)); assert.ok(waiting.length, 'later work waits in the queue'); for (const w of waiting) assert.equal(ctx.state.items[w].delivery, 'committed');
    const frozen = git(root, 'ls-remote', 'origin', first.branch).split('\t')[0]; assert.equal(frozen, first.head); assert.equal(first.branch, 'feature');
    people.review('1', 'approved'); later(); await drive(ctx); assert.equal(prs(ctx)[0].state, 'open', 'approved is not merged'); assert.equal(prs(ctx)[0].review, 'approved'); assert.equal(prs(ctx).length, 1);
    people.merge('1', how); later(); await drive(ctx);
    assert.equal(prs(ctx)[0].state, 'merged'); for (const i of items) assert.equal(ctx.state.items[i].delivery, 'merged');
    assert.equal(prs(ctx).length, 2, JSON.stringify(Object.values(ctx.state.blockers))); assert.deepEqual([...prs(ctx)[1].items].sort(), waiting.sort()); assert.equal(people.list().length, 2);
    assert.equal(prs(ctx)[1].branch, 'feature'); assert.equal(git(root, 'merge-base', frozen, prs(ctx)[1].head), frozen, 'the branch only grew: nothing was rewritten or force-pushed');
    people.merge('2', how); later(); await drive(ctx); for (const i of ['T1', 'T2', 'T3']) { assert.equal(ctx.state.items[i].delivery, 'merged'); assert.ok(onMain(root).includes(`src/${i.toLowerCase()}.mjs`)); }
  });
}

test('a closed pull request is never counted as delivered and is sent again only on request', async (t) => {
  const { ctx, people, later } = setup(t); start(ctx, [task('T1')]); await drive(ctx); people.close('1'); later(); await drive(ctx); later(); await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'held'); assert.equal(people.list().length, 1); assert.ok(Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /closed without a merge/.test(b.title)));
  retryRoute(ctx, 'main'); await drive(ctx); assert.equal(people.list().length, 2); assert.equal(ctx.state.items.T1.delivery, 'pr_open');
});

test('a lost answer does not lead to a second pull request', async (t) => {
  const { ctx, people, host, later } = setup(t); start(ctx, [task('T1')]); let calls = 0;
  const flaky = { ...host, async createPullRequest(x) { calls++; await host.createPullRequest(x); throw Object.assign(new Error('connection lost'), { name: 'DevPilotError', code: 'PROVIDER', kind: 'uncertain' }); } };
  await drive(ctx, {}, { provider: flaky }); later(); await drive(ctx, {}, { provider: flaky }); assert.equal(calls, 1); assert.equal(people.list().length, 1); assert.equal(prs(ctx).length, 1); assert.equal(prs(ctx)[0].state, 'open');
});

test('an interruption between push and pull request is completed, not repeated', async (t) => {
  const { ctx, people, host, later } = setup(t); start(ctx, [task('T1')]);
  const down = { ...host, async findPullRequests() { throw Object.assign(new Error('no network'), { name: 'DevPilotError', code: 'PROVIDER', kind: 'network' }); } };
  await drive(ctx, {}, { provider: down }); assert.equal(prs(ctx)[0].state, 'creating'); assert.equal(people.list().length, 0); assert.match(ctx.state.routes.main.error, /no network/);
  assert.equal(ctx.state.items.T1.delivery, 'committed', 'an outage does not undo or repeat the work'); const branches = () => git(ctx.root, 'ls-remote', '--heads', 'origin').split('\n').length; const n = branches();
  later(); await drive(ctx); assert.equal(people.list().length, 1); assert.equal(prs(ctx).length, 1); assert.equal(branches(), n);
});

test('an interrupted delivery that is completed later passes the security gate first', async (t) => {
  const { ctx, people, host, later } = setup(t); start(ctx, [task('T1')]);
  const down = { ...host, async findPullRequests() { throw Object.assign(new Error('no network'), { name: 'DevPilotError', code: 'PROVIDER', kind: 'network' }); } };
  await drive(ctx, {}, { provider: down }); assert.equal(prs(ctx)[0].state, 'creating');
  // A critical finding is recorded before the delivery is resumed. Critical findings always hold delivery.
  ctx.store.transact((d) => { d.security['SEC-test'] = { id: 'SEC-test', kind: 'dependency', tool: 'test', severity: 'critical', status: 'open', title: 'A known critical vulnerability', remediation: 'Update the package', history: [] }; });
  later(); await drive(ctx);
  assert.equal(people.list().length, 0, 'no pull request is created while the security policy holds delivery'); assert.equal(prs(ctx)[0].state, 'creating');
  const held = Object.values(ctx.state.blockers).find((b) => b.status === 'open' && b.securityGate); assert.ok(held, JSON.stringify(Object.values(ctx.state.blockers).map((b) => b.title))); assert.match(held.evidence, /SEC-test/);
  ctx.store.transact((d) => { d.security['SEC-test'].status = 'fixed'; }); later(); await drive(ctx);
  assert.equal(people.list().length, 1, 'completed once the policy is met'); assert.equal(prs(ctx)[0].state, 'open'); assert.equal(ctx.state.blockers[held.id].status, 'resolved');
});

test('repeated failures stop with a clear blocker after a limited number of attempts', async (t) => {
  const { ctx, host, later } = setup(t, { delivery: { retries: 2 } }); start(ctx, [task('T1')]); let n = 0; const down = { ...host, async findPullRequests() { n++; throw Object.assign(new Error('service unavailable'), { name: 'DevPilotError', code: 'PROVIDER', kind: 'server' }); } };
  await drive(ctx, {}, { provider: down }); for (let i = 0; i < 6; i++) { later(); await deliverOnce(ctx, { provider: down }); } assert.equal(n, 3); assert.ok(ctx.state.routes.main.hold);
  retryRoute(ctx, 'main'); await drive(ctx); assert.equal(prs(ctx)[0].state, 'open');
});

// The branch is pushed as it is, so a commit of someone else before the verified ones holds delivery until the user decides.
// T11-a: including it starts its checks and one independent review; only a pass delivers it.
test('a commit made by someone else is kept out until the user includes it and its checks and review pass', async (t) => {
  const { root, ctx, people, later } = setup(t); start(ctx, [task('T1')]); write(root, 'extra.txt', 'by hand\n'); git(root, 'add', 'extra.txt'); git(root, 'commit', '-q', '-m', 'By hand'); await drive(ctx);
  assert.equal(prs(ctx).length, 0, 'nothing is pushed while it is not cleared'); assert.equal(git(root, 'ls-remote', 'origin', 'feature'), ''); const ask = Object.values(ctx.state.approvals).find((a) => a.kind === 'commit'); assert.equal(ask.status, 'pending');
  approveAll(ctx); later(); await drive(ctx); assert.equal(git(root, 'ls-tree', '-r', '--name-only', prs(ctx)[0].head).includes('extra.txt'), true); assert.match(people.list()[0].body, /not made by DevPilot; its checks and an independent review passed/); assert.ok(prs(ctx)[0].items.includes('T1'));
});

test('changed branch history holds delivery and changes nothing', async (t) => {
  const { root, ctx } = setup(t); start(ctx, [task('T1')]); write(root, 'a.txt', '1'); git(root, 'add', 'a.txt'); git(root, 'commit', '-q', '-m', 'a'); ctx.store.transact((d, e) => findUnexpectedCommits(ctx, d, e)); git(root, 'reset', '-q', '--hard', 'HEAD~1'); write(root, 'b.txt', '1'); git(root, 'add', 'b.txt'); git(root, 'commit', '-q', '-m', 'b'); const head = git(root, 'rev-parse', 'HEAD');
  ctx.store.transact((d, e) => findUnexpectedCommits(ctx, d, e)); assert.match(ctx.state.meta.branch.hold.reason, /history was changed/); assert.equal(git(root, 'rev-parse', 'HEAD'), head);
});

test('a failing combined check keeps the change on this machine', async (t) => {
  const { root, ctx, people } = setup(t); git(root, 'checkout', '-q', '-b', 'other'); write(root, 'tests/count.test.mjs', "import test from 'node:test';\nimport fs from 'node:fs';\nimport assert from 'node:assert/strict';\ntest('few files', () => assert.ok(fs.readdirSync(new URL('../src/', import.meta.url)).length < 2));\n"); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'limit'); git(root, 'push', '-q', 'origin', 'other:main'); git(root, 'checkout', '-q', 'feature');
  start(ctx, [task('T1')]); await drive(ctx); assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(people.list().length, 0); assert.ok(Object.values(ctx.state.blockers).some((b) => /combined change for main fails/.test(b.title)));
});

// The checked-out branch is pushed as it is, so a conflict is the user's to resolve on it: nothing is rebuilt or left out.
test('a branch that conflicts with the target is not pushed, and a blocker names the files', async (t) => {
  const { root, ctx } = setup(t); const base = git(root, 'rev-parse', 'HEAD'); git(root, 'checkout', '-q', '-b', 'other'); write(root, 'src/t1.mjs', 'export const other = true;\n'); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'same file'); git(root, 'push', '-q', 'origin', 'other:main'); git(root, 'checkout', '-q', 'feature'); assert.equal(git(root, 'rev-parse', 'HEAD'), base);
  start(ctx, [task('T1'), task('T2'), task('T3', { dependsOn: ['T1'] })]); await drive(ctx); assert.equal(prs(ctx).length, 0); assert.equal(git(root, 'ls-remote', 'origin', 'feature'), '', 'nothing was pushed'); assert.equal(ctx.state.items.T3.verification, 'verified');
  assert.ok(Object.values(ctx.state.blockers).some((b) => b.status === 'open' && /conflicts with main in src\/t1\.mjs/.test(b.title)), JSON.stringify(Object.values(ctx.state.blockers).map((b) => b.title)));
});

test('a route without extra branches pushes the working branch only while nothing is open', async (t) => {
  const { root, ctx, people, later } = setup(t, { delivery: { routes: [{ id: 'dev', source: 'work', target: 'main', strategy: 'frozen-source' }] }, project: {} });
  git(root, 'checkout', '-q', '-b', 'work'); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(ctx);
  const pr = prs(ctx)[0]; assert.equal(pr.branch, 'work'); assert.deepEqual(pr.items, ['T1']); assert.equal(git(root, 'ls-remote', 'origin', 'work').split('\t')[0], pr.head, 'T2 was not pushed'); assert.equal(ctx.state.items.T2.delivery, 'committed');
  people.merge('1'); later(); await drive(ctx); assert.deepEqual(prs(ctx)[1].items, ['T2']);
});

test('merged work is passed on to the next branch', async (t) => {
  const { root, ctx, people, later } = setup(t, { delivery: { routes: [{ id: 'integration', target: 'integration' }, { id: 'release', source: 'integration', target: 'main' }] } }); git(root, 'push', '-q', 'origin', 'main:integration'); start(ctx, [task('T1')]); await drive(ctx);
  assert.deepEqual(prs(ctx).map((p) => p.target), ['integration']); people.merge('1'); later(); await drive(ctx); assert.deepEqual(prs(ctx).map((p) => [p.branch, p.target]).at(-1), ['integration', 'main']); people.merge('2'); later(); await drive(ctx); assert.ok(onMain(root).includes('src/t1.mjs')); assert.equal(prs(ctx).length, 2);
});

test('nothing is pushed without authorization or approval', async (t) => {
  const a = setup(t, { delivery: { authorized: false } }); start(a.ctx, [task('T1')]); await drive(a.ctx); assert.equal(git(a.root, 'ls-remote', '--heads', 'origin').split('\n').length, 1); assert.equal(a.ctx.state.items.T1.delivery, 'committed');
  const b = setup(t); start(b.ctx, [task('T1')], { approve: false }); await drive(b.ctx); assert.equal(b.ctx.state.items.T1.impl, 'proposed'); assert.equal(fs.existsSync(`${b.root}/.devpilot/simulated-host.json`), false);
});

test('an open pull request is extended only after the user approves exactly that', async (t) => {
  const { root, ctx, people, later } = setup(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(ctx); const before = prs(ctx)[0].head; people.review('1', 'changes_requested'); later(); await drive(ctx); assert.ok(Object.values(ctx.state.blockers).some((b) => /asked for changes/.test(b.title))); assert.equal(prs(ctx)[0].head, before);
  const { requestApproval } = await import('../src/lib/approvals.mjs'); ctx.store.transact((d, emit) => { requestApproval(ctx, d, emit, { kind: 'amend', title: 'x', item: 'main-1', binding: 'b' }).items = ['T2']; }); approveAll(ctx); later(); await drive(ctx);
  const pr = prs(ctx)[0]; assert.deepEqual(pr.items, ['T1', 'T2']); assert.notEqual(pr.head, before); assert.equal(git(root, 'merge-base', before, pr.head), before, 'only added, nothing rewritten'); assert.equal(people.list().length, 1);
});

test('closed and left-out work holds back what depends on it, also on a route without extra branches', async (t) => {
  const a = setup(t, { delivery: { maxCommitsPerPr: 1 } }); start(a.ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(a.ctx); a.people.close('1'); a.later(); await drive(a.ctx); a.later(); await drive(a.ctx);
  assert.deepEqual(prs(a.ctx).map((p) => [p.items, p.state]), [[['T1'], 'closed']], 'T2 needs T1, which came back');
  const b = setup(t, { delivery: { routes: [{ id: 'dev', source: 'work', target: 'main', strategy: 'frozen-source' }] } }); git(b.root, 'checkout', '-q', '-b', 'work'); start(b.ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(b.ctx);
  b.people.close('1'); b.later(); await drive(b.ctx); b.later(); await drive(b.ctx); assert.equal(prs(b.ctx).length, 1, 'the closed commits are not sent again without a request');
});

test('only content that the target really has counts as delivered', async (t) => {
  const { root, ctx } = setup(t); const { compose } = await import('../src/lib/delivery.mjs'); const base = git(root, 'rev-parse', 'HEAD'); const c = [];
  for (const v of ['2', '1', '2']) { write(root, 'src/base.mjs', `export const base = ${v};\n`); git(root, 'commit', '-qam', `v${v}`); c.push(git(root, 'rev-parse', 'HEAD')); }
  const r = compose(ctx, { items: {}, commits: {} }, [{ sha: c[0] }, { sha: c[2] }], base); assert.deepEqual(r.present, []); assert.deepEqual(r.taken, [c[0], c[2]]);
});

test('commits from before the start are not pushed along without a question, and private tags stay here', async (t) => {
  const { root, ctx } = setup(t, { delivery: { routes: [{ id: 'dev', source: 'work', target: 'main', strategy: 'frozen-source' }] } }); git(root, 'checkout', '-q', '-b', 'work'); write(root, 'draft.txt', 'not for others yet\n'); git(root, 'add', 'draft.txt'); git(root, 'commit', '-qm', 'My draft');
  git(root, 'config', 'push.followTags', 'true'); git(root, 'tag', '-a', 'private-note', '-m', 'internal', 'HEAD');
  ctx.store.transact((d) => { const h = git(root, 'rev-parse', 'HEAD'); Object.assign(d.meta.branch, { name: 'work', baseline: h, lastSeen: h }); }); start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(prs(ctx).length, 0, 'nothing is pushed before the user decides about the draft'); assert.ok(Object.values(ctx.state.approvals).some((a) => a.kind === 'commit' && a.status === 'pending'));
  assert.doesNotMatch(git(root, 'ls-remote', 'origin'), /private-note/);
});

test('a pull request is extended only with checked, existing work', async (t) => {
  const { ctx } = setup(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(ctx); const { checkAmend } = await import('../src/lib/delivery.mjs');
  assert.throws(() => checkAmend(ctx, 'main-1', ['T2', 'T9']), /T9 has no verified commit/);
});

test('an extension that stopped after its push goes on with the commits already pushed', async (t) => {
  const { root, ctx, people, later } = setup(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(ctx); people.review('1', 'changes_requested'); later(); await drive(ctx);
  const { amendNow } = await import('../src/lib/delivery.mjs'); const rec = () => prs(ctx)[0]; const before = rec().head; const transact = ctx.store.transact.bind(ctx.store); let once = true;
  ctx.store.transact = (fn) => { if (once && /r\.amending = null/.test(String(fn))) { once = false; throw new Error('stopped'); } return transact(fn); };
  await assert.rejects(amendNow(ctx, rec().key, ['T2']), /stopped/); ctx.store.transact = transact;
  const pushed = git(root, 'ls-remote', 'origin', rec().branch).split('\t')[0]; assert.equal(rec().head, before); assert.equal(rec().amending.tip, pushed);
  const seen = ctx.store.readJournal().entries.length; later(); const r = await deliverOnce(ctx); assert.ok(r.routes.some((x) => x.route === 'main' && !x.error), JSON.stringify(r)); assert.doesNotMatch(JSON.stringify(ctx.store.readJournal().entries.slice(seen)), /Someone pushed/, 'the own pushed extension is not taken for a stranger');
  await amendNow(ctx, rec().key, ['T2']); assert.equal(rec().head, pushed, 'no second, different push'); assert.deepEqual(rec().items, ['T1', 'T2']); assert.equal(rec().amending, null);
});

test('a commit of the user that is exactly a task is delivered, not asked about as an unknown commit', async (t) => {
  const { root, ctx } = setup(t, { more: { commits: { auto: false } } }); start(ctx, [task('T1')]); await drive(ctx);
  const snap = ctx.state.snapshots[ctx.state.items.T1.snapshot]; git(root, 'checkout', snap.commit, '--', ...snap.files); git(root, 'add', ...snap.files); git(root, 'commit', '-q', '-m', 'mine'); const sha = git(root, 'rev-parse', 'HEAD');
  await drive(ctx); await drive(ctx);
  assert.equal(ctx.state.items.T1.commit, sha); assert.notEqual(ctx.state.commits[sha].status, 'excluded');
  assert.ok(!Object.values(ctx.state.approvals).some((a) => a.kind === 'commit' && a.decision === sha && a.status === 'pending'), JSON.stringify(ctx.state.approvals));
  assert.ok(prs(ctx).some((r) => r.commits.includes(sha)), 'it goes into a pull request');
});

void defaults;
