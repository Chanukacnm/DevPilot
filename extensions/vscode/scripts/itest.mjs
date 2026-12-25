// Runs the extension's tests inside VS Code (extensions/vscode/itest/index.js), with the VS Code installed on this computer.
// Each run gets fresh user data and extensions folders, so the VS Code you work in is not touched. The projects are made with
// the plugin's own command-line tool. Node built-ins only; nothing is downloaded or installed.
//
//   node extensions/vscode/scripts/itest.mjs [--only project,plain,multi,untrusted,design,work] [--dir <parent folder>] [--prefix <name>] [--keep] [--prepare-only]
//
// The exit code is 0 only when every scenario ran and every check passed. DEVPILOT_VSCODE may name the VS Code program.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanEnv, endTree, findVSCode, isolatedProfile } from './code-bin.mjs';

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(ext, '..', '..');
const CLI = path.join(root, 'bin', 'devpilot.mjs');
const argv = process.argv.slice(2); const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const ALL = ['project', 'plain', 'multi', 'untrusted', 'design', 'work'];
const only = opt('--only', ALL.join(',')).split(',').filter(Boolean); for (const s of only) if (!ALL.includes(s)) { console.error(`Unknown scenario ${s}. Known: ${ALL.join(', ')}`); process.exit(2); }
const prepareOnly = argv.includes('--prepare-only'); const keep = prepareOnly || argv.includes('--keep');

const parent = path.resolve(opt('--dir', process.env.TEMP || process.env.TMPDIR || '/tmp')); fs.mkdirSync(parent, { recursive: true });
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, opt('--prefix', 'devpilot-itest-'))));
const claudeConfig = path.join(base, 'claude-config'); const managed = path.join(base, 'managed'); fs.mkdirSync(claudeConfig); fs.mkdirSync(managed);
const env = cleanEnv({ CLAUDE_CONFIG_DIR: claudeConfig, DEVPILOT_MANAGED_DIR: managed });
const spawned = new Set();
const finish = (code) => { for (const pid of spawned) endTree(pid); if (!keep) { try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { console.log(`Could not remove ${base} completely; a program still holds a file.`); } } process.exit(code); };
// Status services run detached: an interrupted run stops them too, or they keep files of the test folder open.
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { try { stopService(); stopDesign(); } catch { /* not defined yet: no service started */ } finish(130); });

function run(cmd, args, cwd, extra = {}) { const r = spawnSync(cmd, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8', windowsHide: true, shell: false }); if (r.status !== 0) throw new Error(`${path.basename(cmd)} ${args.join(' ')} failed in ${cwd}:\n${r.stdout}${r.stderr}${r.error ?? ''}`); return r.stdout.trim(); }
const devpilot = (cwd, ...args) => run(process.execPath, [CLI, ...args], cwd);
const write = (dir, file, text) => { const p = path.join(dir, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

// ---- The workspaces ----
const project = path.join(base, 'sample-project'); fs.mkdirSync(project);
for (const a of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Sample Developer'], ['config', 'user.email', 'dev@example.invalid'], ['config', 'core.autocrlf', 'false']]) run('git', a, project);
write(project, 'package.json', '{"name":"sample","type":"module","private":true}\n'); write(project, 'src/base.mjs', 'export const base = 1;\n');
run('git', ['add', '.'], project); run('git', ['commit', '-q', '-m', 'Existing project'], project);
devpilot(project, 'init', '--name', 'Sample', '--idea', 'A small sample used by the extension tests');
// The status service of each test project takes a free port, never the default one that a real project may be using.
devpilot(project, 'config', 'set', 'dashboard.port', '0');
const task = (id, extra = {}) => ({ id, kind: 'task', title: `Add ${id}`, files: [`src/${id.toLowerCase()}.mjs`], tests: [`tests/${id.toLowerCase()}.test.mjs`], acceptance: [`${id} returns its name`], ...extra });
write(base, 'plan.json', JSON.stringify({ items: [task('T1'), task('T2', { dependsOn: ['T1'] }), task('T3', { dependsOn: ['T1'] })] }));
devpilot(project, 'plan', 'apply', path.join(base, 'plan.json'));
const plain = path.join(base, 'plain-folder'); write(plain, 'README.md', '# A folder that does not use DevPilot\n');
const workspace = path.join(base, 'both.code-workspace'); fs.writeFileSync(workspace, JSON.stringify({ folders: [{ path: project }, { path: plain }], settings: {} }, null, 2));
// A project that designs first, with its design stored by the engine's own versioning (no agent runs here).
const designProject = path.join(base, 'design-project'); fs.mkdirSync(designProject);
for (const a of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Sample Developer'], ['config', 'user.email', 'dev@example.invalid'], ['config', 'core.autocrlf', 'false']]) run('git', a, designProject);
write(designProject, 'package.json', '{"name":"leave","type":"module","private":true}\n'); run('git', ['add', '.'], designProject); run('git', ['commit', '-q', '-m', 'Empty project'], designProject);
devpilot(designProject, 'init', '--name', 'Leave desk', '--idea', 'Staff request leave and managers approve it');
devpilot(designProject, 'config', 'set', 'dashboard.port', '0');
const docs = (file, text) => write(designProject, `.devpilot/docs/${file}`, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
docs('PRD.md', '# Leave desk\n\n- FR-1: Staff can request leave.\n- FR-2: Managers approve or reject a request.\n');
docs('design/screens.json', { screens: [{ id: 'S-1', title: 'My requests', route: '/leave', states: ['success'], components: ['C-1'], requirements: ['FR-1'] }, { id: 'S-2', title: 'Team requests', route: '/team', states: ['success'], components: ['C-1'], requirements: ['FR-2'] }] });
docs('design/components.json', { components: [{ id: 'C-1', name: 'Request list', variants: ['default'] }] }); docs('design/tokens.json', { tokens: { color: {} } });
docs('design/prototype/index.html', '<!doctype html><title>Leave</title><div>Prototype with made-up data. Nothing here is saved.</div><main data-screen="S-1">Mine</main><main data-screen="S-2" hidden>Team</main>\n');
docs('ARCHITECTURE.md', '# Architecture\n\n- AC-1: One module.\n'); docs('diagrams/context.mmd', 'flowchart LR\n  user --> app\n'); docs('adr/ADR-1.md', '# ADR-1\n');
docs('api/openapi.json', { openapi: '3.0.3', info: { title: 'Leave', version: '1' }, paths: { '/leave': { get: { operationId: 'API-1' } } } }); docs('models.json', { entities: [{ id: 'E-1', name: 'LeaveRequest', fields: [{ name: 'id', type: 'uuid' }] }], dtos: [] }); docs('er.mmd', 'erDiagram\n  LEAVE {\n    uuid id\n  }\n');
run(process.execPath, ['--input-type=module', '-e', `import { snapshotArtifact } from ${JSON.stringify(pathToFileURL(path.join(root, 'src', 'lib', 'artifacts.mjs')).href)}; for (const id of ['requirements', 'ui-design', 'architecture', 'data', 'api']) if (!snapshotArtifact(process.cwd(), id)) throw new Error(id);`], designProject);
// A project in the middle of its work (agents, findings, evidence, a decision, a blocker, a pull request), made by the engine with
// the demo harness's scripted agents. Its folders are made inside the test folder.
let workProject = null;
if (only.includes('work')) {
  try { workProject = run(process.execPath, [path.join(ext, 'itest', 'work-project.mjs')], base, { TEMP: base, TMP: base, TMPDIR: base }).split(/\r?\n/).at(-1).trim(); if (!workProject || !fs.existsSync(path.join(workProject, '.devpilot'))) throw new Error(`no project was made (got "${workProject}")`); }
  catch (e) { console.error(`The project of the work scenario could not be prepared: ${e.message}`); finish(2); }
}
const stopService = () => spawnSync(process.execPath, [CLI, 'dashboard', 'stop'], { cwd: project, env, encoding: 'utf8', windowsHide: true });

const vscode = findVSCode({ env: process.env });
const SCENARIOS = {
  project: { open: project, trust: false }, plain: { open: plain, trust: false }, multi: { open: workspace, trust: false },
  untrusted: { open: project, trust: true }, // workspace trust stays on: no --disable-workspace-trust, a fresh profile that trusts nothing
  design: { open: designProject, trust: false },
  work: { open: workProject, trust: false },
};

function launch(name) {
  const s = SCENARIOS[name]; const result = path.join(base, `result-${name}.json`);
  const profile = isolatedProfile(base, `vscode-${name}`, {
    'devpilot.pluginPath': root, 'devpilot.nodePath': process.execPath, 'devpilot.claudePath': path.join(base, 'no-claude-here', process.platform === 'win32' ? 'claude.exe' : 'claude'),
    'security.workspace.trust.enabled': true,
  });
  const args = [`--extensionDevelopmentPath=${ext}`, `--extensionTestsPath=${path.join(ext, 'itest', 'index.js')}`, '--user-data-dir', profile.userData, '--extensions-dir', profile.extensions,
    '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--new-window', ...(s.trust ? [] : ['--disable-workspace-trust']), s.open];
  const cfg = { scenario: name, project, plain, designProject, workProject, cli: CLI, node: process.execPath, result };
  if (prepareOnly) { console.log(`\n[${name}]\n${vscode.exe ?? 'code'} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}\nDEVPILOT_ITEST=${JSON.stringify(cfg)}`); return Promise.resolve({ name, code: 0, prepared: true }); }
  return new Promise((resolve) => {
    const started = Date.now(); let log = '';
    const p = spawn(vscode.exe, args, { env: { ...env, DEVPILOT_ITEST: JSON.stringify(cfg) }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false, shell: false, detached: process.platform !== 'win32' });
    spawned.add(p.pid); console.log(`\n[${name}] VS Code started (process ${p.pid}), opening ${path.basename(s.open)}${s.trust ? ' with workspace trust on' : ''}`);
    const take = (c) => { const t = String(c); log += t; for (const line of t.split(/\r?\n/)) if (/\[itest\]|Error|rror:/.test(line) && !/gpu|GPU|DevTools/.test(line)) console.log(`  ${line.trim()}`); };
    p.stdout.on('data', take); p.stderr.on('data', take);
    const timer = setTimeout(() => { console.log(`[${name}] no result after 5 minutes: ending VS Code process ${p.pid}`); endTree(p.pid); }, 300_000);
    p.on('error', (e) => { clearTimeout(timer); spawned.delete(p.pid); resolve({ name, code: null, error: e.message, log }); });
    p.on('close', (code) => {
      clearTimeout(timer); spawned.delete(p.pid);
      let res = null; try { res = JSON.parse(fs.readFileSync(result, 'utf8')); } catch { /* none written */ }
      resolve({ name, code, res, log, seconds: Math.round((Date.now() - started) / 1000) });
    });
  });
}

if (vscode.error) { console.error(vscode.error); finish(2); }
console.log(`VS Code: ${vscode.exe}\nTest folder: ${base}`);
const runs = [];
const stopDesign = () => { for (const cwd of [designProject, workProject].filter(Boolean)) spawnSync(process.execPath, [CLI, 'dashboard', 'stop'], { cwd, env, encoding: 'utf8', windowsHide: true }); };
for (const name of only) { stopService(); stopDesign(); runs.push(await launch(name)); stopService(); stopDesign(); }

let passed = 0; let failed = 0; let ok = true;
console.log('\nSummary');
for (const r of runs) {
  if (r.prepared) continue;
  const list = r.res?.results ?? []; const p = list.filter((x) => x.ok).length; const f = list.length - p; passed += p; failed += f;
  if (r.code !== 0 || !r.res || f) ok = false;
  const why = !r.res && /currently being updated/.test(r.log ?? '') ? ' VS Code refused to start because an update of it is being installed. Restart the VS Code you work in to finish the update, then run this again.'
    : !r.res && /only supported if no other instance/.test(r.log ?? '') ? ' VS Code refused to start a second instance for tests.' : !r.res ? ` No result was written.${r.error ? ` ${r.error}` : ''}` : '';
  console.log(`  ${r.name}: exit ${r.code}, ${p} passed, ${f} failed${r.res ? `, VS Code ${r.res.vscode}, trusted ${r.res.trusted}` : ''}, ${r.seconds ?? 0} s.${why}`);
  for (const x of list.filter((y) => !y.ok)) console.log(`    FAIL ${x.name}\n      ${x.error.split('\n').slice(0, 4).join('\n      ')}`);
}
if (prepareOnly) { console.log(`Prepared only. Folders kept in ${base}`); finish(0); }
console.log(`${passed} checks passed, ${failed} failed, ${runs.filter((r) => r.res).length} of ${runs.length} scenarios ran.${keep ? ` Folders kept in ${base}` : ''}`);
finish(ok ? 0 : 1);
