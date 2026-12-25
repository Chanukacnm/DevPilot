import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { approveAll, drive, git, launch, makeProject, read, start, task, tempDir, write } from './helpers.mjs';
import { claimCoordinator, createContext } from '../src/lib/context.mjs';
import { activate } from '../src/lib/activation.mjs';
import { acceptPlan, afterPlanning, initProject, skipStages } from '../src/lib/bootstrap.mjs';
import { advance, saveCheckpoint } from '../src/lib/engine.mjs';
import { overview, statusText } from '../src/lib/report.mjs';
import { adoptFinished, handOff, syncTeam } from '../src/lib/team.mjs';
import { dashboardInfo, startDashboard, stopDashboard } from '../src/dashboard/server.mjs';
import { addBlocker, resolveBlocker } from '../src/lib/blockers.mjs';
import { doctor } from '../src/lib/doctor.mjs';
import { ImpactGraph } from '../src/lib/impact.mjs';
import { closeWorkspace, openWorkspace, takeSnapshot } from '../src/lib/workspace.mjs';
import { requestIsolation } from '../src/lib/branch-policy.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';

/** Separate working copies, as the user approves them in a typed answer (BR-1). */
function withCopies(t, opts = {}) {
  const p = makeProject(t, { ...opts, settings: { ...opts.settings, workspace: { strategy: 'worktree' }, branch: { allowWorktrees: true } } });
  p.ctx.store.transact((d, emit) => { const a = requestIsolation(p.ctx, d, emit); resolveApproval(p.ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }); });
  return p;
}

// ---- team -----------------------------------------------------------------------------------------------------------------
function teammates(t, { sharedLimit = 0 } = {}) {
  const origin = tempDir(t); git(origin, 'init', '-q', '--bare', '-b', 'main'); const seed = tempDir(t); git(seed, 'clone', '-q', origin, '.'); git(seed, 'config', 'user.name', 'S'); git(seed, 'config', 'user.email', 's@example.invalid'); write(seed, 'package.json', '{"type":"module"}\n'); git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'x'); git(seed, 'push', '-q', 'origin', 'HEAD:main'); const clock = { now: Date.now() };
  return { origin, clock, people: ['ann', 'ben'].map((name) => {
    const root = tempDir(t); git(root, 'clone', '-q', origin, '.'); git(root, 'config', 'user.name', name); git(root, 'config', 'user.email', `${name}@example.invalid`); git(root, 'config', 'core.autocrlf', 'false'); initProject(root, { name: 'Team', settings: { capabilities: { enabled: false }, concurrency: { maxWorkers: 2, reviewers: 2 }, team: { enabled: true, developer: name, sharedLimit } } }); const ctx = createContext(root, { session: name, now: () => clock.now }); activate(ctx, { env: { CLAUDE_CONFIG_DIR: path.join(root, 'n'), DEVPILOT_MANAGED_DIR: path.join(root, 'm') } }); claimCoordinator(ctx); ctx.store.transact((d, emit) => { acceptPlan(ctx, d, emit, { items: ['T1', 'T2', 'T3', 'T4'].map((x) => task(x)) }, [], { strict: false }); skipStages(d, emit, 'x'); afterPlanning(ctx, d, emit); }); approveAll(ctx); return { root, ctx };
  }) };
}

test('two developers never get the same task, even when both ask at once', async (t) => {
  const { people: [a, b] } = teammates(t); const [x, y] = await Promise.all([advance(a.ctx), advance(b.ctx)]); const mine = x.started.map((w) => w.item); const theirs = y.started.map((w) => w.item); assert.ok(mine.length && theirs.length, JSON.stringify([mine, theirs])); assert.equal(mine.filter((i) => theirs.includes(i)).length, 0, `${mine} ${theirs}`); assert.equal(a.ctx.state.meta.team.claims[mine[0]].developer, 'ann');
});
test('a shared limit counts the workers of everybody', async (t) => { const { people: [a, b] } = teammates(t, { sharedLimit: 3 }); assert.equal((await advance(a.ctx)).started.length, 2); await syncTeam(a.ctx); assert.equal((await advance(b.ctx)).started.length, 1); });
test('claims of a developer who disappeared expire, and finished work is taken over with its commit', async (t) => {
  const { people: [a, b], clock } = teammates(t); await advance(a.ctx); const held = Object.keys(a.ctx.state.meta.team.claims); clock.now += 3 * 3600_000; await syncTeam(b.ctx); assert.equal(b.ctx.state.meta.team.claims[held[0]]?.developer === 'ann', false);
  const { people: [c, e] } = teammates(t); await drive(c.ctx, {}, { until: () => c.ctx.state.items.T1.commit }); await syncTeam(c.ctx); await syncTeam(e.ctx); assert.deepEqual(adoptFinished(e.ctx), [], 'the commit is not in this branch yet'); git(c.root, 'push', '-q', 'origin', 'HEAD:main'); git(e.root, 'pull', '-q', '--ff-only', 'origin', 'main'); assert.ok(adoptFinished(e.ctx).includes('T1')); assert.equal(e.ctx.state.items.T1.delivery, 'committed'); assert.equal(e.ctx.state.items.T1.elsewhere, 'ann');
});
test('a workstream another developer names is left to them, and a task handed to somebody is taken only by them', async (t) => {
  const { people: [a, b] } = teammates(t); const ws = (ctx) => ctx.store.transact((d) => { for (const [id, w] of Object.entries({ T1: 'web', T2: 'web', T3: 'api', T4: 'api' })) d.items[id].workstream = w; });
  ws(a.ctx); ws(b.ctx); b.ctx.config.team.skills = ['api'];
  await syncTeam(b.ctx); const mine = (await advance(a.ctx)).started.map((w) => w.item).sort(); assert.deepEqual(mine, ['T1', 'T2'], 'api is left to ben');
  assert.deepEqual(a.ctx.state.meta.team.members.find((m) => m.developer === 'ben').skills, ['api']);
  const p = teammates(t); const [c, e] = p.people;
  handOff(c.ctx, 'T1', 'ben'); assert.throws(() => handOff(c.ctx, 'T9', 'ben'), /no task T9/); await syncTeam(c.ctx);
  assert.ok(!(await advance(c.ctx)).started.some((w) => w.item === 'T1'), 'ann does not take what she handed over');
  assert.ok((await advance(e.ctx)).started.some((w) => w.item === 'T1'), 'ben takes it first'); assert.deepEqual(e.ctx.state.meta.team.handedToMe, ['T1']);
  await syncTeam(c.ctx); assert.deepEqual(c.ctx.state.meta.team.handoffs, {}, 'the handoff ends once ben holds it');
});
test('the team branch holds no private data, and broken or false entries are ignored', async (t) => {
  const { origin, people: [a, b] } = teammates(t); await advance(a.ctx); const branch = a.ctx.config.team.branch; const text = git(origin, 'show', `${branch}:members/ann.json`); assert.doesNotMatch(text, /@|[A-Z]:\\|returns its name/); assert.doesNotMatch(git(origin, 'log', '-1', '--format=%an %ae', branch), /ann|example/);
  const w = tempDir(t); git(w, 'clone', '-q', '-b', branch, origin, '.'); git(w, 'config', 'user.name', 'S'); git(w, 'config', 'user.email', 's@example.invalid'); write(w, 'members/bad.json', '{'); write(w, 'members/fake.json', JSON.stringify({ developer: 'ann', expires: '2999-01-01T00:00:00Z', items: { T4: 1 }, workers: 9999 })); git(w, 'add', '.'); git(w, 'commit', '-qm', 'x'); git(w, 'push', '-q'); await syncTeam(b.ctx); assert.deepEqual(b.ctx.state.meta.team.members.map((m) => m.developer), ['ann']);
});
test('without the team server nothing new is claimed, and running work is kept', async (t) => { const { origin, people: [a] } = teammates(t); await advance(a.ctx); fs.renameSync(path.join(origin, 'HEAD'), path.join(origin, 'HEAD.off')); const r = await advance(a.ctx); assert.equal(r.started.filter((w) => w.role === 'builder' && !a.ctx.state.workers[w.id].createdAt).length, 0); assert.match(a.ctx.state.meta.team.error, /could not be read/); assert.equal(r.workers.length, 2); });

// ---- dashboard --------------------------------------------------------------------------------------------------------------
const get = (port, p, { headers = {}, method = 'GET' } = {}) => new Promise((ok, no) => { const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => { let s = ''; res.on('data', (c) => { s += c; if (p === '/events') { r.destroy(); ok({ code: res.statusCode, body: s, headers: res.headers }); } }); res.on('end', () => ok({ code: res.statusCode, body: s, headers: res.headers })); }); r.on('error', no); r.end(); });
test('the dashboard is local, read-only, and closed to other websites', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1', { title: '<img src=x onerror=alert(1)>' }), task('T2', { title: `uses ghp_${'a1B2'.repeat(9)}` })]); const s = await startDashboard(ctx, { port: 0 }); t.after(() => s.close()); const host = { host: `127.0.0.1:${s.port}` };
  const page = await get(s.port, '/', { headers: host }); assert.equal(page.code, 200); assert.match(page.headers['content-security-policy'], /default-src 'none'/); assert.doesNotMatch(page.body, /https?:\/\/(?!127|localhost|www\.w3\.org)/); assert.doesNotMatch(page.body, /innerHTML|insertAdjacentHTML|document\.write/);
  const api = await get(s.port, '/api/overview', { headers: host }); const o = JSON.parse(api.body); assert.equal(o.tasks.length, 2); assert.doesNotMatch(api.body, /ghp_a1B2/); assert.match((await get(s.port, '/events', { headers: host })).body, /^data: \{/);
  for (const [p, opt] of [['/', { headers: { host: 'evil.example' } }], ['/api/overview', { headers: { ...host, origin: 'http://evil.example' } }], ['/api/overview', { headers: { ...host, 'sec-fetch-site': 'cross-site' } }]]) assert.equal((await get(s.port, p, opt)).code, 403); for (const m of ['POST', 'PUT', 'DELETE']) assert.equal((await get(s.port, '/api/overview', { method: m, headers: host })).code, 405); assert.equal((await get(s.port, '/stop', { method: 'POST', headers: host })).code, 405); assert.equal((await get(s.port, '/../package.json', { headers: host })).code, 404);
  const second = await startDashboard(ctx, { port: s.port }); assert.notEqual(second.port, s.port, 'a used port is left alone'); assert.ok(await dashboardInfo(ctx)); assert.equal(await stopDashboard(ctx), true); await new Promise((r) => setTimeout(r, 150)); assert.equal(await dashboardInfo(ctx), null);
});

// ---- doctor -----------------------------------------------------------------------------------------------------------------
test('the status shows the objective, fixes, re-tests, invalid evidence, release readiness and the last checkpoint', (t) => {
  const time = Date.parse('2026-01-05T10:00:00Z'); const { ctx } = makeProject(t, { now: () => time }); start(ctx, [task('T1'), task('T2'), task('T3')]);
  ctx.store.transact((d, emit) => {
    d.meta.objective = 'A reading list that remembers what you finished'; d.meta.checkpoint = { at: '2026-01-05T09:58:00.000Z', session: 'older', head: null }; // saved by an earlier version
    Object.assign(d.items.T1, { impl: 'implemented', verification: 'fixing', cycle: 1 }); Object.assign(d.items.T2, { impl: 'implemented', verification: 'testing', cycle: 2, testing: { executed: 1, reused: 0, avoided: 0 } });
    d.commits.c1 = { sha: 'c1', item: 'T3', status: 'verified', n: 1 }; d.commits.c2 = { sha: 'c2', item: null, status: 'unexpected', n: 2 };
    d.evidence['E-1'] = { id: 'E-1', n: 1, unit: 'unit-a', status: 'PASSED', validity: 'superseded by newer content' }; // no state yet, as in older projects
    d.evidence['E-2'] = { id: 'E-2', n: 2, unit: 'unit-a', status: 'FAILED', state: 'FAILED', validity: 'valid' };
    d.evidence['E-3'] = { id: 'E-3', n: 3, unit: 'unit-b', status: 'CHANGED', state: 'REQUIRES_RETEST', validity: 'not usable: files changed during the run' };
    d.findings['F-1'] = { id: 'F-1', item: 'T3', severity: 'high', status: 'OPEN', source: 'review', title: 'Wrong order' }; addBlocker(ctx, d, emit, { title: 'The database cannot be reached' });
  });
  const o = overview(ctx); assert.equal(o.progress.fixing, 1); assert.equal(o.progress.testing, 1); assert.equal(o.progress.verifiedCommits, 1, 'only commits made after verification');
  assert.deepEqual(o.tests, { invalidated: 2, retest: ['T2'], rerun: ['unit-b'], failing: ['unit-a'] }); assert.equal(o.release.ready, false); assert.equal(o.release.met, 0);
  const s = statusText(ctx); assert.match(s, /Objective: A reading list that remembers what you finished/); assert.match(s, /Being fixed 1, being tested 1, verified commits 1/);
  assert.match(s, /Release readiness: 0 of 5 conditions met\. Not yet: 0 of 3 approved tasks verified; 1 open blocker\(s\); 1 failing check\(s\): unit-a; 1 open high or critical finding\(s\); 0 of 3 approved tasks committed/);
  assert.match(s, /2 result\(s\) invalidated by changes, 2 regression check\(s\) pending \(re-test of T2, unit-b again\)/); assert.match(s, /Last checkpoint: 2 min ago, saved/);
  saveCheckpoint(ctx, 'before the conversation was shortened', 'State checked'); assert.match(statusText(ctx), /Last checkpoint: just now, before the conversation was shortened/); assert.match(statusText(ctx, { plain: true }), /Last checkpoint: 2026-01-05 10:00 UTC/);
});

test('doctor reports what it saw, and repairs only a derived snapshot', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const of = (l, n) => l.find((x) => x.name === n); let l = await doctor(ctx); assert.equal(of(l, 'Saved state').ok, true, of(l, 'Saved state').text); assert.equal(of(l, 'Hooks').ok, null, 'nothing is claimed that was not observed'); assert.equal(of(await doctor(null), 'Project').ok, null);
  const snap = path.join(ctx.store.stateDir, 'snapshot.json'); const file = fs.existsSync(snap) ? snap : path.join(ctx.store.stateDir, fs.readdirSync(ctx.store.stateDir).find((f) => /snap|state.*\.json$/.test(f))); fs.writeFileSync(file, '{"broken":'); const again = createContext(root, { session: 'session-1' }); l = await doctor(again, { repair: true }); assert.equal(of(l, 'Saved state').ok, true, JSON.stringify(of(l, 'Saved state'))); assert.ok(again.state.items.T1);
  const j = fs.readFileSync(ctx.store.journalFile, 'utf8').split('\n'); j[1] = j[1].replace(/"ts":"2/, '"ts":"1'); fs.writeFileSync(ctx.store.journalFile, j.join('\n')); let bad; try { bad = of(await doctor(createContext(root, { session: 'session-1' }), { repair: true }), 'Saved state'); } catch (e) { bad = { ok: false, text: e.message }; } assert.equal(bad.ok, false, 'a changed journal is never repaired silently');
});

// ---- impact ------------------------------------------------------------------------------------------------------------------
test('a check depends on what it really uses, and doubt means more', (t) => {
  const dir = tempDir(t); const files = { 'package.json': '{"name":"app","imports":{"#lib/*":"./lib/*.mjs"},"dependencies":{"left":"1"}}', 'lib/a.mjs': "import { b } from './b.mjs';\n// import './unused.mjs'\nexport const a = b;", 'lib/b.mjs': 'export const b = 1;', 'lib/unused.mjs': '', 'lib/c.ts': 'export const c = 1;', 'data/x.json': '{}', 'README.md': '', 'lock.json': '', 't/a.test.mjs': "import { a } from '#lib/a';\nimport left from 'left';\nimport fs from 'node:fs';\nfs.readFileSync('data/x.json');", 't/c.test.mjs': "import { c } from '../lib/c.js';", 't/dyn.test.mjs': 'const n = process.argv[2]; await import(n);', 't/lost.test.mjs': "import '../lib/gone.mjs';", 'p/m.py': 'X = 1', 'p/test_m.py': 'from p.m import X', 'p/conftest.py': '' }; for (const [f, s] of Object.entries(files)) write(dir, f, s);
  const g = new ImpactGraph(dir, Object.keys(files), { broadTriggers: ['lock.json'], mappings: [{ paths: ['data/**'], units: ['t/c.test.mjs'] }] }); const of = (f) => { const c = g.closure({ id: f, file: f }); return [[...c.files].sort(), !!c.uncertain]; }; assert.deepEqual(of('t/a.test.mjs'), [['data/x.json', 'lib/a.mjs', 'lib/b.mjs', 'lock.json', 't/a.test.mjs'], false], 'an import in a comment does not count'); assert.deepEqual(of('t/c.test.mjs'), [['data/x.json', 'lib/c.ts', 'lock.json', 't/c.test.mjs'], false]); for (const f of ['t/dyn.test.mjs', 't/lost.test.mjs']) { const [l, u] = of(f); assert.equal(u, true); assert.ok(l.includes('lib/c.ts') && l.includes('README.md'), 'doubt covers every file'); } assert.deepEqual(of('p/test_m.py'), [['lock.json', 'p/conftest.py', 'p/m.py', 'p/test_m.py'], false]);
  const u = { id: 'x', file: 't/a.test.mjs' }; const before = g.contentHash(u); write(dir, 'lib/c.ts', 'changed'); const same = new ImpactGraph(dir, Object.keys(files), { broadTriggers: ['lock.json'] }).contentHash(u); write(dir, 'lib/b.mjs', 'export const b = 2;'); assert.equal(before, same); assert.notEqual(before, new ImpactGraph(dir, Object.keys(files), { broadTriggers: ['lock.json'] }).contentHash(u));
});

// ---- working copies ------------------------------------------------------------------------------------------------------------
test('removing a working copy never reaches linked folders or unrecorded work', (t) => {
  const { root, ctx } = withCopies(t, { files: { '.gitignore': 'node_modules\nlocal.txt\n' } }); start(ctx, [task('T1')]); write(root, 'node_modules/dep/index.js', 'kept'); const item = { ...ctx.state.items.T1 }; Object.assign(item, openWorkspace(ctx, item)); const dir = path.join(root, item.workspace); assert.ok(fs.existsSync(path.join(dir, 'node_modules/dep/index.js'))); write(dir, 'src/t1.mjs', 'x'); ctx.store.transact((d) => { takeSnapshot({ ...ctx, state: d }, d, item, 'x'); }); write(dir, 'src/t1.mjs', 'newer'); assert.match(closeWorkspace(ctx, item).reason, /not reviewed/); write(dir, 'src/t1.mjs', 'x'); write(dir, 'local.txt', 'mine'); assert.match(closeWorkspace(ctx, item).reason, /local\.txt/); fs.rmSync(path.join(dir, 'local.txt')); assert.equal(closeWorkspace(ctx, item).removed, true); assert.equal(fs.existsSync(dir), false); assert.equal(fs.readFileSync(path.join(root, 'node_modules/dep/index.js'), 'utf8'), 'kept');
  write(root, '.devpilot/worktrees/T1/notes.txt', 'mine'); assert.throws(() => openWorkspace(ctx, { ...ctx.state.items.T1 }), /already exists/);
});

test('notices are given once for each channel, and nothing in them can run', async (t) => {
  const { takeNotices, desktopNotices } = await import('../src/lib/notify.mjs'); const { root, ctx } = makeProject(t, { settings: { notifications: { desktop: true } }, branch: 'feature' }); start(ctx, [task('T1')], { approve: false }); // off main: one approval
  const first = takeNotices(ctx, 'chat'); assert.equal(first.length, 1); assert.match(first[0].text, /approval is needed.*approve A-1/); assert.deepEqual(takeNotices(ctx, 'chat'), []);
  ctx.store.transact((d, emit) => addBlocker(ctx, d, emit, { item: 'T1', title: 'Broken "; calc.exe; $(whoami)' })); const ran = []; const fake = (cmd, args, o) => { ran.push({ cmd, args, o }); return { unref() {} }; };
  assert.equal(desktopNotices(ctx, { start: fake, platform: 'win32' }), 2, 'the desktop has its own list'); assert.equal(desktopNotices(ctx, { start: fake, platform: 'win32' }), 0); assert.equal(ran.length, 1); assert.doesNotMatch(ran[0].args.join(' '), /calc/); assert.match(ran[0].o.env.DEVPILOT_TEXT, /calc/);
  approveAll(ctx); ctx.store.transact((d, emit) => resolveBlocker(ctx, d, emit, 'B-1', { resolution: 'was a test' })); await drive(ctx); assert.match(takeNotices(ctx, 'chat').map((n) => n.text).join('\n'), /All 1 approved task/);
  write(root, '.devpilot/config.json', JSON.stringify({ ...JSON.parse(read(root, '.devpilot/config.json')), notifications: { enabled: false } })); ctx.store.transact((d, emit) => addBlocker(ctx, d, emit, { title: 'Later' })); assert.deepEqual(takeNotices(createContext(root, { session: 'session-1' }), 'chat'), []);
});

test('a commit made outside DevPilot and a branch whose history was changed are told to the user', async (t) => {
  const { notices } = await import('../src/lib/notify.mjs'); const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false }); await advance(ctx);
  write(root, 'notes.txt', 'mine\n'); git(root, 'add', 'notes.txt'); git(root, 'commit', '-q', '-m', 'My own notes'); await advance(ctx);
  const sha = git(root, 'rev-parse', 'HEAD').trim(); const told = notices(ctx);
  assert.match(told.find((n) => n.key === `unexpected:${sha}`)?.text ?? '', /\("My own notes"\) was not made by DevPilot/);
  git(root, 'reset', '-q', '--hard', 'HEAD~1'); write(root, 'other.txt', 'x\n'); git(root, 'add', 'other.txt'); git(root, 'commit', '-q', '-m', 'Another history'); await advance(ctx);
  assert.ok(ctx.state.meta.branch.hold, 'delivery is on hold'); assert.match(notices(ctx).find((n) => n.key.startsWith('hold:'))?.text ?? '', /Delivery is on hold: The branch history was changed outside DevPilot/);
});

test('a profile brings settings, rules, a stack and deferred scope, and never an approval', async (t) => {
  const { loadProfile, shippedProfiles, exportProfile } = await import('../src/lib/profiles.mjs'); const { initProject, nextStage } = await import('../src/lib/bootstrap.mjs'); const { advance } = await import('../src/lib/engine.mjs'); const { activate } = await import('../src/lib/activation.mjs'); const { normaliseConfig } = await import('../src/lib/config.mjs');
  assert.ok(shippedProfiles().includes('web-app')); const p = loadProfile('web-app'); const root = tempDir(t); initProject(root, { idea: 'A list of plants', profile: p }); const ctx = createContext(root, { session: 'session-1' }); const d = ctx.state;
  assert.equal(ctx.config.tests.units.length, 2); assert.equal(d.stages.stack.status, 'done'); assert.match(read(root, '.devpilot/docs/TECH_STACK.md'), /Fastify/); assert.equal(nextStage(d).id, 'requirements'); assert.equal(Object.keys(d.approvals).length, 0);
  activate(ctx, { env: { CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } }); const [w] = (await advance(ctx)).started; const packet = read(root, w.packet); assert.match(packet, /Never log passwords/); assert.match(packet, /Left for later[\s\S]*Offline use/);
  const { root: old } = makeProject(t, { init: { profile: p } }); assert.deepEqual(createContext(old, { session: 's' }).config.tests.discover[0].command.slice(0, 2), ['node', '--test'], 'checks found in the project win'); assert.equal(fs.existsSync(path.join(old, '.devpilot/docs/TECH_STACK.md')), false);
  const bad = (x) => { const f = path.join(tempDir(t), 'p.json'); fs.writeFileSync(f, JSON.stringify({ schema: 1, name: 'x', ...x })); return () => loadProfile(f); };
  assert.throws(bad({ settings: { delivery: { authorized: true } } }), /cannot authorize/); assert.throws(bad({ settings: { team: {} } }), /belong to one project/); assert.throws(bad({ settings: { nonsense: 1 } }), /configuration/); assert.throws(bad({ extra: 1 }), /not valid/);
  const out = exportProfile(ctx, d, JSON.parse(read(root, '.devpilot/config.json')), 'mine'); assert.deepEqual(Object.keys(out.settings).filter((k) => ['project', 'sources', 'delivery'].includes(k)), []); normaliseConfig({ schema: 1, project: { name: 'x' }, ...out.settings });
});

test('a worker that has been silent too long is shown as having no recent activity, in the status and the dashboard data', async (t) => {
  let clock = Date.parse('2026-03-02T09:00:00Z'); const { ctx } = makeProject(t, { now: () => clock }); start(ctx, [task('T1')]); for (const w of (await advance(ctx)).started) launch(ctx, w);
  const one = () => overview(ctx).workers[0]; assert.equal(one().status, 'running');
  clock += (ctx.config.concurrency.staleMinutes + 1) * 60_000; assert.equal(one().status, 'no recent activity');
  assert.match(statusText(ctx, { plain: true }), /no recent activity/);
});

test('the prototype skill asks for a page marked as a prototype with made-up data only, and a prototype never counts as work', async (t) => {
  const skill = fs.readFileSync(path.join(import.meta.dirname, '..', 'skills', 'prototype', 'SKILL.md'), 'utf8');
  assert.match(skill, /Prototype with made-up data\. Nothing here is saved\./); assert.match(skill, /never part of the product, does not count as progress/); assert.match(skill, /\.devpilot\/docs\/prototype\/index\.html/); assert.match(skill, /ask for no password/);
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const { progress } = await import('../src/lib/report.mjs'); const before = progress(ctx);
  write(root, '.devpilot/docs/prototype/index.html', '<p>Prototype with made-up data. Nothing here is saved.</p>');
  const after = progress(ctx); assert.deepEqual([after.total, after.verified, after.percent], [before.total, before.verified, before.percent]); assert.deepEqual(Object.keys(ctx.state.items), ['T1']);
});
