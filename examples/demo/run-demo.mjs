// Shows how DevPilot Flow works, in temporary made-up projects, in about two minutes and without using any tokens.
//
// The engine, the Git commits, the tests and the saved state are real. The agents are scripted: they stand in for the
// language model. The pull request service is simulated. Nothing leaves this machine.
//
//   node examples/demo/run-demo.mjs [A] [B] [C] [D] [E] [--json <file>] [--keep]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { approveAll, defaults, drive, git, launch, makeProject, start, task, tempDir, write } from './harness.mjs';
import { initProject } from '../../src/lib/bootstrap.mjs';
import { activate } from '../../src/lib/activation.mjs';
import { claimCoordinator, createContext } from '../../src/lib/context.mjs';
import { advance } from '../../src/lib/engine.mjs';
import { interruptSession } from '../../src/lib/workers.mjs';
import { runScript } from '../../src/lib/capabilities.mjs';
import { simulatedPeople } from '../../src/providers/simulated.mjs';
import { metrics, progress } from '../../src/lib/report.mjs';

// Started from a terminal inside Claude Code, the demo would count as that session. Its made-up sessions stand alone.
delete process.env.CLAUDE_PID;
const args = process.argv.slice(2); const wanted = args.filter((a) => /^[A-E]$/i.test(a)).map((a) => a.toUpperCase()); const jsonFile = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
const cleanup = []; const life = { after: (f) => { if (!args.includes('--keep')) cleanup.push(f); } }; const say = (s) => console.log(`   ${s}`);
const env = (root) => ({ CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') });
const summary = (ctx) => { const p = progress(ctx); const m = metrics(ctx); return { tasks: p.total, verified: p.verified, reviews: Object.keys(ctx.state.reviews).length, findings: Object.keys(ctx.state.findings).length, agents: Object.keys(ctx.state.workers).length, commits: Object.keys(ctx.state.commits).length, checks: ctx.state.meta.testTotals, metrics: m }; };

const PRD = '# Leave desk\n\n## Functional requirements\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n- FR-3: Everybody sees a calendar of approved leave.\n';
const PLAN = { objective: 'Leave desk', items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, ...[['T1', 'Requests', 'FR-1', []], ['T2', 'Approval', 'FR-2', ['T1']], ['T3', 'Calendar', 'FR-3', ['T1']]].map(([id, title, r, dependsOn]) => ({ ...task(id), parent: 'E1', title, requirements: [r], dependsOn }))] };
const planners = (root) => ({ stage({ w }) {
  if (w.stage.endsWith('-review')) return { status: 'completed', summary: 'No findings', verdict: 'pass', findings: [] };
  const D = { requirements: ['PRD.md', PRD], stack: ['TECH_STACK.md', '# Stack\n\nNode.js with its own test runner.\n'], architecture: ['ARCHITECTURE.md', '# Architecture\n\nOne module for each area in src.\n'], discovery: ['EXISTING.md', '# What exists\n\nOne module with a test.\n'], plan: ['plan.json', JSON.stringify(PLAN)] }[w.stage]; write(root, `.devpilot/docs/${D[0]}`, D[1]); say(`${w.agent} wrote ${D[0]}`);
  return { status: 'completed', summary: 'Written', documents: [`.devpilot/docs/${D[0]}`], ...(w.stage === 'stack' ? { tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } } : {}) };
} });

const DEMOS = {
  async A() {
    console.log('\nA. A new project from an idea');
    const root = tempDir(life, 'devpilot-demo-'); initProject(root, { name: 'Leave desk', idea: 'A small tool where staff request leave and managers approve it', settings: { capabilities: { enabled: false } } }); const ctx = createContext(root, { session: 'demo' }); activate(ctx, { env: env(root) }); claimCoordinator(ctx);
    await drive(ctx, planners(root)); const a = Object.values(ctx.state.approvals).find((x) => x.status === 'pending'); say(`One approval for everything: ${a.id}, ${a.title}`); assert.equal(Object.keys(ctx.state.commits).length, 0); approveAll(ctx); let once = true;
    await drive(ctx, { ...planners(root), reviewer(x) { const r = defaults.reviewer(x); if (x.item.id === 'T2' && once) { once = false; say('A reviewer found a missing check in T2. A fixer corrects it, and the next review looks only at that change'); return { ...r, verdict: 'changes_requested', findings: [{ severity: 'high', title: 'A manager can approve their own request', file: 'src/t2.mjs', line: 1, requirement: 'AC-1', expected: 'It is refused', actual: 'It is accepted', evidence: 'src/t2.mjs:1' }] }; } return r; }, fixer(x) { fs.appendFileSync(path.join(x.dir, 'src/t2.mjs'), 'export const ownRequest = (who, manager) => who === manager;\n'); return defaults.fixer(x); } });
    const s = summary(ctx); assert.equal(s.verified, 3); assert.ok(Object.values(ctx.state.reviews).some((r) => r.mode === 'delta')); say(`${s.verified} of ${s.tasks} tasks verified, ${s.reviews} reviews, ${s.commits} commits on the local branch`); for (const l of git(root, 'log', '--format=%h %s').split('\n')) say(`  ${l}`); return s;
  },
  async B() {
    console.log('\nB. An existing project');
    const { root, ctx } = makeProject(life, { files: { 'src/money.mjs': 'export const round = (x) => Math.round(x * 100) / 100;\n', 'tests/money.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { round } from '../src/money.mjs';\ntest('round', () => assert.equal(round(1.005 * 2), 2.01));\n" } }); const before = git(root, 'rev-parse', 'HEAD');
    start(ctx, [task('T1'), task('T2')]); await drive(ctx); const s = summary(ctx); assert.equal(git(root, 'diff', '--name-only', before, 'HEAD', '--', 'src/money.mjs', 'src/base.mjs', 'tests/money.test.mjs'), ''); assert.equal(s.verified, 2);
    // Both builders started before either finished: they worked at the same time.
    const builds = ctx.store.readJournal(0).entries.filter((e) => /^worker\.(?:started|finished)$/.test(e.type) && /builder/.test(e.summary ?? '')); const done = builds.findIndex((e) => e.type === 'worker.finished');
    assert.ok(builds.slice(0, done).filter((e) => e.type === 'worker.started').length >= 2, 'both builders ran at the same time');
    say('Both tasks were built at the same time in separate working copies'); say('The existing code is unchanged'); say(`Checks run: ${s.checks.executed}. Reused because nothing they depend on changed: ${s.checks.reused}. Not needed: ${s.checks.avoided}`); return s;
  },
  async C() {
    console.log('\nC. A skill made from repeated work');
    const { root, ctx } = makeProject(life, { settings: { capabilities: { enabled: true } } }); const route = (id, n, dependsOn = []) => task(id, { dependsOn, title: `Add the ${n} route`, objective: `A route handler for ${n} that validates the request input, registered in the router, with a test` }); start(ctx, [route('T1', 'orders'), route('T2', 'users'), route('T3', 'invoices', ['T1', 'T2']), route('T4', 'payments', ['T3'])]); let used = '';
    const script = "import fs from 'node:fs';\nexport const text = (name) => { if (!/^[a-z-]+$/.test(name ?? '')) throw new Error('name: small letters and - only'); return `export const route = '/${name}';\\n`; };\nif (process.argv[1]?.endsWith('make.mjs')) { try { const t = text(process.argv[2]); fs.mkdirSync('src/routes', { recursive: true }); fs.writeFileSync(`src/routes/${process.argv[2]}.mjs`, t); console.log('written'); } catch (e) { console.error(e.message); process.exitCode = 2; } }\n";
    const builder = (a) => {
      if (a.item.space === 'capabilities') { const g = a.d.capabilities[a.item.capability].slug; if (a.item.title.startsWith('Improve')) { fs.appendFileSync(path.join(a.dir, g, 'SKILL.md'), '\nRegister the route before running the tests.\n'); return { status: 'completed', summary: 'Improved' }; } write(a.dir, `${g}/SKILL.md`, `---\nname: ${g}\ndescription: Adds a route with its test. Use when a new endpoint is needed.\n---\n\n## Inputs\n\nname: the route\n\n## Steps\n\n1. Run the script make.\n2. Register the route in the router.\n\n## Check the result\n\nRun the tests.\n`); write(a.dir, `${g}/scripts/make.mjs`, script); write(a.dir, `${g}/${g}.test.mjs`, "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { text } from './scripts/make.mjs';\ntest('makes a route', () => assert.match(text('orders'), /orders/));\ntest('refuses a bad name', () => assert.throws(() => text('../x')));\n"); return { status: 'completed', summary: 'Made' }; }
      if (a.w.capabilities.length) used = a.item.id; return { ...defaults.builder(a), usedCapabilities: a.w.capabilities.map((id) => ({ id, result: 'worked' })), procedures: ['T1', 'T2'].includes(a.item.id) ? [{ name: `Add the ${a.item.id} endpoint`, steps: a.item.id === 'T1' ? ['Create a route handler', 'Validate the request input and return an error for wrong values', 'Register the route in the router', 'Write a test that calls the route with valid and invalid input', 'Run the tests'] : ['Add a handler for the route', 'Check the request input, return an error for wrong values', 'Register the handler in the router', 'Add a test calling the route with valid and invalid input', 'Run all tests'], technologies: ['Node.js'], deterministic: true }] : [] };
    };
    await drive(ctx, { builder }); const c = ctx.state.capabilities['C-1']; assert.equal(c.status, 'ACTIVE'); say(`Two tasks reported the same procedure in different words. ${c.id} was made from it, reviewed ${c.versions[0].reviews} times, tested and activated`); assert.ok(used); say(`${used} got it in its assignment and used it`); assert.equal(runScript(ctx, 'C-1', 'make', ['shipments'], { write: ['src'] }).code, 0); say('Its script made one more route in the sandbox');
    const later = createContext(root, { session: 'next-session' }); assert.equal(later.state.capabilities['C-1'].status, 'ACTIVE'); say('It is available in the next session too'); return { ...summary(ctx), capability: { uses: c.uses, worked: c.worked } };
  },
  async D() {
    console.log('\nD. Pull requests, one after the other (simulated service)');
    let time = Date.now(); const { root, ctx } = makeProject(life, { remote: true, now: () => time, settings: { capabilities: { enabled: false }, delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] } } }); const people = simulatedPeople(ctx.config.delivery, { git: ctx.git, root }); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] }), task('T3', { dependsOn: ['T1'] })]); await drive(ctx);
    const prs = () => Object.values(ctx.state.prs); const tip = () => git(root, 'ls-remote', 'origin', prs()[0].branch).split('\t')[0]; const head = tip(); assert.equal(prs().length, 1); say(`Pull request 1 with ${prs()[0].items.join(', ')} is open. Work went on: ${progress(ctx).verified} tasks are verified`); say('Pull request 1 did not change while it was open'); people.merge('1', 'squash'); say('A person merges it'); time += 3600_000; await drive(ctx);
    assert.equal(prs().length, 2); assert.equal(tip(), head); say(`Pull request 2 with ${prs()[1].items.join(', ')} was created without anyone asking`); people.merge('2', 'merge'); time += 3600_000; await drive(ctx); assert.ok(['T1', 'T2', 'T3'].every((x) => ctx.state.items[x].delivery === 'merged')); say('Everything is merged'); return { ...summary(ctx), pullRequests: prs().length };
  },
  async E() {
    console.log('\nE. Interruption, conflict and recovery');
    const { root, ctx } = makeProject(life); start(ctx, [task('T1', { files: ['src/t1.mjs', 'tests/t1.test.mjs'] }), task('T2')]); const r = await advance(ctx); for (const w of r.started) launch(ctx, w); const ws = path.join(root, ctx.state.items.T1.workspace); write(ws, 'src/t1.mjs', '// half finished\n'); say(`${r.started.length} agents are working when the session is lost`);
    const next = createContext(root, { session: 'after-restart' }); claimCoordinator(next, { takeover: true }); next.store.transact((d, emit) => interruptSession(next, d, emit, { keep: 'after-restart' })); assert.equal(fs.readFileSync(path.join(ws, 'src/t1.mjs'), 'utf8'), '// half finished\n'); say('The new session finds the plan, the approval and the unfinished files'); let stale = ''; try { await advance(ctx); } catch (e) { if (e.name !== 'DevPilotError') throw e; stale = e.code; } assert.ok(stale, 'the old session is refused'); say('The old session can no longer change anything');
    write(root, 'src/shared.mjs', 'export const limit = 1;\n'); git(root, 'add', '.'); git(root, 'commit', '-qm', 'Add a limit'); let conflict = false;
    await drive(next, { builder(x) { const out = defaults.builder(x); if (x.item.id === 'T2') { write(x.dir, 'src/shared.mjs', 'export const limit = 5;\n'); } else write(x.dir, 'src/shared.mjs', 'export const limit = 9;\n'); return out; }, fixer(x) { if (/<<<<<<</.test(fs.readFileSync(path.join(x.dir, 'src/shared.mjs'), 'utf8'))) { conflict = true; write(x.dir, 'src/shared.mjs', 'export const limit = 9;\n'); } return defaults.fixer(x); } });
    const s = summary(next); assert.equal(s.verified, 2, JSON.stringify(Object.values(next.state.blockers))); if (conflict) say('Two tasks changed the same line. The second was moved onto the first, corrected, and tested and reviewed again'); assert.equal(next.store.verify().ok, true); say('The saved state is intact, and both tasks are committed'); return { ...s, conflictSolved: conflict };
  },
};

const results = {}; let failed = 0; console.log('DevPilot Flow demonstration. The agents are scripted and the pull request service is simulated.');
for (const k of wanted.length ? wanted : Object.keys(DEMOS)) { const t = Date.now(); try { results[k] = { ok: true, seconds: 0, ...(await DEMOS[k]()) }; } catch (e) { failed++; results[k] = { ok: false, error: e.message }; console.error(`   FAILED: ${e.stack}`); } results[k].seconds = Math.round((Date.now() - t) / 100) / 10; say(`(${results[k].seconds} s)`); }
for (const f of cleanup) f();
if (jsonFile) fs.writeFileSync(jsonFile, `${JSON.stringify(results, null, 2)}\n`);
console.log(failed ? `\n${failed} demonstration(s) failed` : '\nAll demonstrations worked'); process.exitCode = failed ? 1 : 0;
