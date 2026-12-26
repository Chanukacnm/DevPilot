// Prepares the project of the "work" scenario of extensions/vscode/scripts/itest.mjs, a project in the middle of its work. The
// engine runs for real with the scripted agents of the demo harness:
// - work goes on on the developer's own branch "feature", with a pull request to main through the simulated provider;
// - checks ran, so there is evidence;
// - one task stays running because its agent has not answered;
// - one task waits for it.
// Then, through the same functions the command line uses, it adds an open decision and a blocker on the waiting task (which
// then shows as blocked). An open blocking finding of the requirements review is written as a fixture (this project skips
// the planning stages, so no review round recorded it).
// Every folder is made under the system temporary folder, which the caller points at its own test folder. Prints the
// project folder on the last line.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const h = await import(new URL('../../../examples/demo/harness.mjs', import.meta.url));
const { createContext } = await import(new URL('../../../src/lib/context.mjs', import.meta.url));
const { addBlocker } = await import(new URL('../../../src/lib/blockers.mjs', import.meta.url));

const settings = { dashboard: { port: 0 }, concurrency: { maxWorkers: 3, reviewers: 2, testRunners: 2 }, delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] } };
const { root, ctx } = h.makeProject(null, { remote: true, settings, branch: 'feature' });
h.start(ctx, [h.task('T1'), h.task('T2', { dependsOn: ['T1'] }), h.task('T3'), h.task('T4', { dependsOn: ['T3'] })]);
await h.drive(ctx, { builder: (a) => (a.item.id === 'T3' ? null : h.defaults.builder(a)) });

const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed'), CLAUDE_PROJECT_DIR: '' };
const cli = (...args) => { const r = spawnSync(process.execPath, [path.join(repo, 'bin', 'devpilot.mjs'), ...args], { cwd: root, encoding: 'utf8', env, windowsHide: true }); if (r.status !== 0) throw new Error(`devpilot ${args.join(' ')} failed:\n${r.stdout}${r.stderr}`); return r.stdout; };
const c = createContext(root, { session: 'session-1' });
c.store.transact((d) => { d.meta.stageFindings = { seq: 1, items: { 'SF-1': { id: 'SF-1', status: 'open', severity: 'high', title: 'The retention period of audit records is not stated', stage: 'requirements', review: 'requirements-review', rounds: [1], owner: 'analyst', history: [] } } }; });
cli('decision', 'add', '--question', 'Which database should store leave requests?', '--recommended', 'PostgreSQL', '--context', 'Two options were compared in the architecture');
c.store.transact((d, emit) => addBlocker(c, d, emit, { item: 'T4', kind: 'external', title: 'The test environment for T4 is not reachable', source: 'user', recommended: 'Ask the platform team to start it' }));
console.log(root);
