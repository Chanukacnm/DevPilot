// Review fixes for delivery from the checked-out branch: every delivery path passes the stage-findings gate, an interrupted
// delivery of an earlier version never creates a branch named by DevPilot, and routes that share the checked-out branch do
// not push into each other's open pull requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { drive, git, makeProject, start, task } from './helpers.mjs';
import { createSimulated, simulatedPeople } from '../src/providers/simulated.mjs';
import { amendNow, deliverOnce } from '../src/lib/delivery.mjs';
import { wakeConditions as engineWaitsOf } from '../src/lib/engine.mjs';
const engineWaits = (ctx) => engineWaitsOf(ctx, ctx.state);

const settings = (routes, more = {}) => ({ delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes }, capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 }, ...more });
function setup(t, routes = [{ id: 'main', target: 'main' }], more = {}) {
  let time = Date.now(); const p = makeProject(t, { remote: true, branch: 'feature', settings: settings(routes, more), now: () => time }); const c = { git: p.ctx.git, root: p.root };
  return { ...p, people: simulatedPeople(p.ctx.config.delivery, c), host: createSimulated(p.ctx.config.delivery, c), later: (s = 3600) => { time += s * 1000; } };
}
const prs = (ctx) => Object.values(ctx.state.prs);
const remoteHeads = (root) => git(root, 'ls-remote', '--heads', 'origin').split('\n').filter(Boolean).map((l) => l.split('\t')[1]).sort();
const remoteSha = (root, branch) => (git(root, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0] || null);
/** A blocking review finding of a planning stage, as the stage reviews record it. */
/** Delivery waits until the test lets it go, without touching the approved policy. */
const holdDelivery = (ctx, id = 'main') => ctx.store.transact((d) => { d.routes[id] = { id, active: null, seq: 0, failures: 0, nextTry: '2999-01-01T00:00:00.000Z', error: null, hold: null }; });
const releaseDelivery = (ctx, id = 'main') => ctx.store.transact((d) => { d.routes[id].nextTry = null; });
const blockingFinding = (ctx) => ctx.store.transact((d) => { d.meta.stageFindings = { seq: 1, items: { 'SF-1': { id: 'SF-1', status: 'open', severity: 'high', title: 'The retention period of audit records is not stated', stage: 'requirements', review: 'requirements-review', rounds: [] } } }; });

test('extending an open pull request waits while a blocking stage finding is open', async (t) => {
  const { root, ctx, people, later } = setup(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(ctx);
  people.review('1', 'changes_requested'); later(); await drive(ctx);
  const rec = prs(ctx)[0]; const before = remoteSha(root, rec.branch); assert.equal(rec.branch, 'feature');
  blockingFinding(ctx);
  await assert.rejects(amendNow(ctx, rec.key, ['T2']), (e) => e.code === 'STAGE_FINDINGS' && /SF-1/.test(e.message));
  assert.equal(remoteSha(root, rec.branch), before, 'nothing was pushed'); assert.deepEqual(prs(ctx)[0].items, rec.items);
});

test('an interrupted delivery of an earlier version, saved for a branch DevPilot named, is dropped instead of creating that branch', async (t) => {
  const { root, ctx, later } = setup(t, [{ id: 'main', target: 'main' }], { commits: { auto: true } });
  holdDelivery(ctx); start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.equal(prs(ctx).length, 0);
  const sha = ctx.state.items.T1.commit; const base = git(root, 'rev-parse', 'origin/main');
  // As release 0.2.3 saved it just before pushing devpilot/main/1.
  ctx.store.transact((d) => { d.prs['main-1'] = { key: 'main-1', route: 'main', branch: 'devpilot/main/1', target: 'main', base, head: sha, commits: [sha], items: ['T1'], pushes: true, title: 'T1', body: '', state: 'creating', review: 'none', checks: 'none' }; d.routes.main.seq = 1; });
  releaseDelivery(ctx); later(); await deliverOnce(ctx);
  assert.ok(!remoteHeads(root).includes('refs/heads/devpilot/main/1'), 'no branch named by DevPilot was created');
  assert.ok(ctx.store.readJournal().entries.some((e) => e.type === 'delivery.dropped'));
  const open = prs(ctx).filter((p) => p.state !== 'closed'); assert.equal(open.length, 1); assert.equal(open[0].branch, 'feature', 'delivery started again from the checked-out branch');
});

test('a resumed delivery passes the stage-findings gate before anything is pushed', async (t) => {
  const { root, ctx, later } = setup(t);
  holdDelivery(ctx); start(ctx, [task('T1')]); await drive(ctx);
  const sha = ctx.state.items.T1.commit; const base = git(root, 'rev-parse', 'origin/main');
  ctx.store.transact((d) => { d.prs['main-1'] = { key: 'main-1', route: 'main', branch: 'feature', target: 'main', base, head: sha, commits: [sha], items: ['T1'], pushes: true, title: 'T1', body: '', state: 'creating', review: 'none', checks: 'none' }; d.routes.main.seq = 1; });
  blockingFinding(ctx); releaseDelivery(ctx); later(); await deliverOnce(ctx);
  assert.deepEqual(remoteHeads(root), ['refs/heads/main'], 'nothing was pushed'); assert.equal(ctx.state.prs['main-1'].state, 'creating');
});

test('a route waits while another route has a pull request open from the same checked-out branch', async (t) => {
  const p = setup(t, [{ id: 'a', target: 'main' }, { id: 'b', target: 'release' }]);
  git(p.root, 'push', '-q', 'origin', 'main:release'); // the second target exists on the remote, as it would in a real project
  start(p.ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(p.ctx); p.later(); await drive(p.ctx);
  const open = prs(p.ctx).filter((x) => x.state === 'open');
  assert.equal(open.length, 1, `only one route opened a pull request: ${JSON.stringify(prs(p.ctx).map((x) => [x.route, x.state]))}`);
  assert.equal(remoteSha(p.root, 'feature'), open[0].head, 'the open pull request got nothing nobody approved for it');
  const other = open[0].route === 'a' ? 'b' : 'a'; p.later(); const r = await deliverOnce(p.ctx); const mine = r.routes.find((x) => x.route === other);
  assert.match(JSON.stringify(mine), /waiting: pull request .* is open from feature/);
});

test('a removed route whose pull request was never opened does not keep another route waiting on the branch they shared', async (t) => {
  const p = setup(t, [{ id: 'b', target: 'release' }]);
  git(p.root, 'push', '-q', 'origin', 'main:release');
  holdDelivery(p.ctx, 'b'); start(p.ctx, [task('T1')]); await drive(p.ctx);
  const sha = p.ctx.state.items.T1.commit; const base = git(p.root, 'rev-parse', 'origin/main');
  // Route a was taken out of the settings while its delivery was being prepared: the pull request was never opened.
  p.ctx.store.transact((d) => { d.prs['a-1'] = { key: 'a-1', route: 'a', branch: 'feature', target: 'main', base, head: sha, commits: [sha], items: ['T1'], pushes: true, title: 'T1', body: '', state: 'creating', review: 'none', checks: 'none' }; });
  releaseDelivery(p.ctx, 'b'); p.later(); const r = await deliverOnce(p.ctx);
  assert.equal(p.ctx.state.prs['a-1'].state, 'closed', 'the record of the pull request that was never opened is closed');
  assert.doesNotMatch(JSON.stringify(r.routes.find((x) => x.route === 'b')), /waiting/i, 'no wait for a route that is no longer followed');
  assert.equal(prs(p.ctx).filter((x) => x.route === 'b' && x.state === 'open').length, 1, 'route b opened its pull request');
  assert.equal(Object.values(p.ctx.state.blockers).filter((b) => b.status === 'open').length, 0);
});

test('the open pull request of a removed route gets no commits: the route that shares its branch waits with a blocker until it is closed', async (t) => {
  const { readJson } = await import('../src/lib/util.mjs'); const { configFile, saveConfig } = await import('../src/lib/config.mjs');
  const { createContext } = await import('../src/lib/context.mjs'); const { approveAll } = await import('./helpers.mjs');
  const p = setup(t, [{ id: 'a', target: 'main' }, { id: 'b', target: 'release' }]);
  git(p.root, 'push', '-q', 'origin', 'main:release');
  start(p.ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(p.ctx); p.later(); await drive(p.ctx);
  const [open] = prs(p.ctx).filter((x) => x.state === 'open'); assert.ok(open); const other = open.route === 'a' ? 'b' : 'a';
  assert.notEqual(git(p.root, 'rev-parse', 'HEAD'), open.head, 'the branch has a commit that the open pull request does not hold');
  const raw = readJson(configFile(p.root)); raw.delivery.routes = raw.delivery.routes.filter((r) => r.id !== open.route); saveConfig(p.root, raw);
  const ctx = createContext(p.root, { session: 'session-1', now: p.ctx.now }); await drive(ctx); approveAll(ctx);
  p.later(); await deliverOnce(ctx); p.later(); await deliverOnce(ctx);
  assert.equal(remoteSha(p.root, 'feature'), open.head, 'nothing was pushed to the branch of the open pull request');
  assert.equal(p.people.list().find((x) => x.id === open.id).headSha ?? remoteSha(p.root, 'feature'), open.head);
  assert.equal(prs(ctx).filter((x) => x.route === other).length, 0, 'the other route opened nothing yet');
  const waits = Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.source === 'delivery');
  assert.equal(waits.length, 1, JSON.stringify(waits)); assert.match(waits[0].title, new RegExp(`pull request ${open.id}.*removed route ${open.route}.*still open`, 'i'));
  // The wait is shown where the docs say: devpilot delivery (the route list of the overview) and the status text.
  const { overview } = await import('../src/lib/report.mjs'); const route = overview(ctx).delivery.routes.find((r) => r.id === other);
  assert.match(String(route.waiting), /removed route/); const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/devpilot.mjs', import.meta.url)), 'delivery'], { cwd: p.root, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: p.root + '/.no-config', DEVPILOT_MANAGED_DIR: p.root + '/.no-managed', CLAUDE_PROJECT_DIR: '' } });
  assert.match(cli.stdout, new RegExp(`${other} → \\S+: waiting: Pull request ${open.id} of the removed route`), cli.stdout + cli.stderr);
  // The user closes it on the service. The next pass sees that, closes the record and the blocker, and the other route goes on.
  p.people.close(open.id); p.later(); await deliverOnce(ctx); p.later(); await drive(ctx);
  assert.equal(ctx.state.prs[open.key].state, 'closed'); assert.equal(Object.values(ctx.state.blockers).filter((b) => b.status === 'open' && b.source === 'delivery').length, 0);
  assert.equal(prs(ctx).filter((x) => x.route === other && x.state === 'open').length, 1, 'the other route opened its pull request');
  assert.ok(!engineWaits(ctx).some((w) => w.key === 'pull-request' && w.refs.includes(open.key)), 'nothing waits for the closed pull request');
});

test('the open pull request of a removed route is followed: when it is merged on the service the project stops waiting for it', async (t) => {
  const { readJson } = await import('../src/lib/util.mjs'); const { configFile, saveConfig } = await import('../src/lib/config.mjs');
  const { createContext } = await import('../src/lib/context.mjs'); const { approveAll } = await import('./helpers.mjs');
  const p = setup(t, [{ id: 'a', target: 'main' }, { id: 'b', target: 'release' }]);
  git(p.root, 'push', '-q', 'origin', 'main:release');
  start(p.ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(p.ctx); p.later(); await drive(p.ctx);
  const [open] = prs(p.ctx).filter((x) => x.state === 'open');
  const raw = readJson(configFile(p.root)); raw.delivery.routes = raw.delivery.routes.filter((r) => r.id !== open.route); saveConfig(p.root, raw);
  const ctx = createContext(p.root, { session: 'session-1', now: p.ctx.now }); await drive(ctx); approveAll(ctx);
  p.people.merge(open.id); p.later(); await deliverOnce(ctx);
  assert.equal(ctx.state.prs[open.key].state, 'merged');
  assert.ok(!engineWaits(ctx).some((w) => w.key === 'pull-request' && w.refs.includes(open.key)));
});

// ---- interrupted deliveries: the same remote, the same branch, the exact approved commit (re-review RS-6) ----------------
/** A project with T1 committed and an interrupted delivery of T1 saved the way release 0.2.3 saved it. */
async function interrupted(t, branch = 'devpilot/main/1') {
  const p = setup(t, [{ id: 'main', target: 'main' }]); holdDelivery(p.ctx); start(p.ctx, [task('T1')]); await drive(p.ctx);
  const sha = p.ctx.state.items.T1.commit; const base = git(p.root, 'rev-parse', 'origin/main');
  p.ctx.store.transact((d) => { d.prs['main-1'] = { key: 'main-1', route: 'main', branch, target: 'main', base, head: sha, commits: [sha], items: ['T1'], pushes: true, title: 'T1', body: '', state: 'creating', review: 'none', checks: 'none' }; d.routes.main.seq = 1; });
  return { ...p, sha, base };
}
const problems = (ctx) => JSON.stringify([...Object.values(ctx.state.blockers).filter((b) => b.status === 'open').map((b) => b.title), ...Object.values(ctx.state.routes).map((r) => r.error ?? '')]);

test('an interrupted delivery whose branch is on the remote at another commit opens no pull request', async (t) => {
  const { root, ctx, later, base } = await interrupted(t);
  git(root, 'push', '-q', 'origin', `${base}:refs/heads/devpilot/main/1`); // the branch exists, but not at the approved commit
  releaseDelivery(ctx); later(); await deliverOnce(ctx);
  assert.equal(prs(ctx).filter((p) => p.state === 'open').length, 0, 'no pull request was opened'); assert.equal(ctx.state.prs['main-1'].state, 'creating', 'the intention is kept');
  assert.equal(remoteSha(root, 'devpilot/main/1'), base, 'nothing was pushed'); assert.match(problems(ctx), /not at .*the commit the interrupted delivery was approved for/);
});

test('when the remote cannot be asked, an interrupted delivery is kept and waits: a network failure is no proof the branch is missing', async (t) => {
  const { root, ctx, later } = await interrupted(t);
  const url = git(root, 'remote', 'get-url', 'origin'); git(root, 'remote', 'set-url', 'origin', `${url}-unreachable`);
  releaseDelivery(ctx); later(); await deliverOnce(ctx);
  assert.ok(ctx.state.prs['main-1'], 'the intention was not dropped'); assert.equal(ctx.state.prs['main-1'].state, 'creating');
  assert.ok(!ctx.store.readJournal().entries.some((e) => e.type === 'delivery.dropped')); assert.match(problems(ctx), /could not be asked/);
  git(root, 'remote', 'set-url', 'origin', url);
});

test('an interrupted delivery whose branch is gone because its pull request was merged keeps that pull request', async (t) => {
  const { root, ctx, later, host } = await interrupted(t);
  // While DevPilot was stopped: the branch was pushed, its pull request opened, merged, and the branch deleted.
  git(root, 'push', '-q', 'origin', `${ctx.state.items.T1.commit}:refs/heads/devpilot/main/1`);
  const made = await host.createPullRequest({ source: 'devpilot/main/1', target: 'main', title: 'T1', body: '' });
  const people = simulatedPeople(ctx.config.delivery, { git: ctx.git, root }); people.review(String(made.id), 'approved'); people.merge?.(String(made.id));
  git(root, 'push', '-q', 'origin', ':refs/heads/devpilot/main/1');
  releaseDelivery(ctx); later(); await deliverOnce(ctx);
  assert.ok(!ctx.store.readJournal().entries.some((e) => e.type === 'delivery.dropped'), 'the link to the pull request was not dropped');
  assert.equal(String(ctx.state.prs['main-1'].id ?? ctx.state.prs['main-1'].number), String(made.id)); assert.ok(!remoteHeads(root).includes('refs/heads/devpilot/main/1'), 'and the branch is not made again');
});

test('an interrupted delivery saved for another address of the remote pushes nothing', async (t) => {
  const { root, ctx, later } = await interrupted(t, 'feature');
  ctx.store.transact((d) => { d.prs['main-1'].remoteId = 'saved-for-other'; });
  releaseDelivery(ctx); later(); await deliverOnce(ctx);
  assert.deepEqual(remoteHeads(root), ['refs/heads/main'], 'nothing was pushed'); assert.match(problems(ctx), /saved for another address/);
});
