#!/usr/bin/env node
// Installs DevPilot: the Claude Code plugin from this folder, and the VS Code extension from its VSIX file. It shows every
// command first and runs nothing until you agree. Programs are started with argument lists, never through a shell, and no
// settings file is edited here: Claude Code and VS Code record the installation themselves.
//
//   node scripts/install.mjs [--yes] [--dry-run] [--plugin-only | --extension-only] [--vsix <file>] [--source <plugin folder>]
//
// Upgrading is the same command. Each project's state stays in its own .devpilot folder and is never touched by installing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanEnv, findVSCode, onPath } from '../extensions/vscode/scripts/code-bin.mjs';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (k) => argv.includes(k); const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const KNOWN = ['--yes', '-y', '--dry-run', '--plugin-only', '--extension-only', '--vsix', '--source', '--help', '-h'];
const say = (s = '') => process.stdout.write(`${s}\n`);
const STATE = 'Project state is kept: each project keeps its plans, tasks, approvals and history in its own .devpilot folder, which installing or upgrading the plugin or the extension never reads, moves or deletes.';

if (flag('--help') || flag('-h')) {
  say('Usage: node scripts/install.mjs [--yes] [--dry-run] [--plugin-only | --extension-only] [--vsix <file>] [--source <plugin folder>]');
  say('  --yes             agree without being asked');
  say('  --dry-run         show what would run, run nothing');
  say('  --plugin-only     only the Claude Code plugin');
  say('  --extension-only  only the VS Code extension');
  say('  --vsix <file>     install this VSIX instead of building one from extensions/vscode');
  say('  --source <folder> the plugin folder to install from (default: this one). Keep it in place: Claude Code loads the plugin from it');
  say(`\n${STATE}`); process.exit(0);
}
for (let i = 0; i < argv.length; i++) { if (!KNOWN.includes(argv[i])) { console.error(`Unknown option ${argv[i]}. See: node scripts/install.mjs --help`); process.exit(2); } if (['--vsix', '--source'].includes(argv[i])) { if (!argv[i + 1] || argv[i + 1].startsWith('--')) { console.error(`${argv[i]} needs a value`); process.exit(2); } i++; } }
if (flag('--plugin-only') && flag('--extension-only')) { console.error('Choose one of --plugin-only and --extension-only, or neither for both.'); process.exit(2); }
const dry = flag('--dry-run'); const yes = flag('--yes') || flag('-y');
const wantPlugin = !flag('--extension-only'); const wantExtension = !flag('--plugin-only');

// ---- What would run ----
const shown = (cmd, args) => [cmd, ...args].map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ');
const steps = []; const problems = []; const notes = [];

/** The Claude Code program, started without a shell: claude(.exe), or the npm launcher's script run with this Node.js. */
function findClaude() {
  if (process.env.DEVPILOT_CLAUDE) return fs.existsSync(process.env.DEVPILOT_CLAUDE) ? { cmd: process.env.DEVPILOT_CLAUDE, pre: [] } : null;
  const f = onPath('claude', { exts: process.platform === 'win32' ? ['.exe', '.cmd'] : [''] }) ?? [path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude')].find((x) => fs.existsSync(x));
  if (!f) return null;
  if (f.toLowerCase().endsWith('.cmd')) { // the npm launcher: run its script directly, a .cmd file would need a shell
    const js = path.join(path.dirname(f), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    return fs.existsSync(js) ? { cmd: process.execPath, pre: [js] } : null;
  }
  return { cmd: f, pre: [] };
}

function run(cmd, args, { capture = false } = {}) {
  return new Promise((resolve) => {
    let p; try { p = spawn(cmd, args, { shell: false, windowsHide: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: process.env }); } catch (e) { resolve({ code: null, out: '', error: e.message }); return; } // e.g. not a program
    let out = ''; if (capture) { p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', () => {}); }
    p.on('error', (e) => resolve({ code: null, out, error: e.message }));
    p.on('close', (code) => resolve({ code, out }));
  });
}

const source = path.resolve(opt('--source') ?? here);
say('DevPilot installer');
if (wantPlugin) say(`Plugin folder: ${source}`);
let market = null; let pluginName = null; let asked = false;
if (wantPlugin) {
  try {
    const plugin = JSON.parse(fs.readFileSync(path.join(source, '.claude-plugin', 'plugin.json'), 'utf8'));
    const m = JSON.parse(fs.readFileSync(path.join(source, '.claude-plugin', 'marketplace.json'), 'utf8'));
    market = m.name; pluginName = (m.plugins ?? []).find((p) => p.name === plugin.name)?.name;
    if (!market || !pluginName || !fs.existsSync(path.join(source, 'bin', 'devpilot.mjs'))) throw new Error('incomplete');
  } catch { problems.push(`${source} is not the DevPilot plugin folder (.claude-plugin/plugin.json, .claude-plugin/marketplace.json and bin/devpilot.mjs are needed).`); }
  const claude = findClaude();
  if (!claude) problems.push('Claude Code was not found: the "claude" program is not on the PATH. Install Claude Code first (see its installation guide), open a new terminal, and run this again. To install only the VS Code extension, use --extension-only.');
  if (claude && market) {
    // Read-only questions to Claude Code: is the marketplace or the plugin already there? Then this is an upgrade.
    const list = async (args) => { const r = await run(claude.cmd, [...claude.pre, ...args, '--json'], { capture: true }); try { return r.code === 0 ? JSON.parse(r.out) : null; } catch { return null; } };
    say(`Asking Claude Code what is installed already (read-only):\n  ${shown(claude.cmd, [...claude.pre, 'plugin', 'marketplace', 'list', '--json'])}\n  ${shown(claude.cmd, [...claude.pre, 'plugin', 'list', '--json'])}`);
    asked = true; const markets = await list(['plugin', 'marketplace', 'list']); const plugins = await list(['plugin', 'list']);
    const known = Array.isArray(markets) ? markets.find((x) => x.name === market) : null;
    const installed = Array.isArray(plugins) && plugins.some((x) => x.id === `${pluginName}@${market}`);
    if (markets === null || plugins === null) notes.push('Could not ask Claude Code what is installed already, so a first installation is assumed.');
    if (known) notes.push(`The marketplace "${market}" is already added (source: ${known.path ?? known.repo ?? known.url ?? known.installLocation ?? 'unknown'}), so it is updated from that source. To install from ${source} instead, first run: claude plugin marketplace remove ${market}`);
    steps.push(known ? { group: 'plugin', what: `Update the marketplace "${market}"`, cmd: claude.cmd, args: [...claude.pre, 'plugin', 'marketplace', 'update', market] } : { group: 'plugin', what: `Add ${source} as the local marketplace "${market}"`, cmd: claude.cmd, args: [...claude.pre, 'plugin', 'marketplace', 'add', source] });
    steps.push(installed ? { group: 'plugin', what: `Update the plugin ${pluginName}@${market}`, cmd: claude.cmd, args: [...claude.pre, 'plugin', 'update', `${pluginName}@${market}`] } : { group: 'plugin', what: `Install the plugin ${pluginName}@${market} for your user`, cmd: claude.cmd, args: [...claude.pre, 'plugin', 'install', `${pluginName}@${market}`] });
  }
}
if (wantExtension) {
  const vscode = findVSCode();
  if (vscode.error) problems.push(`VS Code was not found: ${vscode.error} To install only the Claude Code plugin, use --plugin-only.`);
  else if (!vscode.cli) problems.push(`The command-line part of VS Code was not found next to ${vscode.exe}.`);
  let vsix = opt('--vsix') ? path.resolve(opt('--vsix')) : null;
  const ext = path.join(here, 'extensions', 'vscode');
  if (vsix && !fs.existsSync(vsix)) problems.push(`The VSIX file does not exist: ${vsix}`);
  if (!vsix) {
    if (!fs.existsSync(path.join(ext, 'scripts', 'package.mjs'))) problems.push('There is no extensions/vscode folder here to build the VSIX from. Download the .vsix of the release and pass it with --vsix <file>.');
    else {
      const { name, version } = JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8'));
      const dist = path.join(ext, 'dist'); vsix = path.join(dist, `${name}-${version}.vsix`);
      steps.push({ group: 'extension', what: 'Build the VS Code extension package (VSIX)', cmd: process.execPath, args: [path.join(ext, 'scripts', 'package.mjs'), dist] });
    }
  }
  if (!vscode.error && vscode.cli && vsix) steps.push({ group: 'extension', what: 'Install the VS Code extension for your user (it replaces an earlier version)', cmd: vscode.exe, args: [vscode.cli, '--install-extension', vsix, '--force'], same: `code --install-extension ${/\s/.test(vsix) ? `"${vsix}"` : vsix} --force`, env: { ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' }, clean: true });
}

if (steps.length) { say('\nThis will run, in this order:'); steps.forEach((s, i) => say(`  ${i + 1}. ${s.what}\n     ${shown(s.cmd, s.args)}${s.same ? `\n     (the same as: ${s.same})` : ''}`)); }
for (const n of notes) say(`\nNote: ${n}`);
for (const p of problems) say(`\nCannot do: ${p}`);
say(`\n${STATE}`);
if (wantPlugin) say('After installing the plugin, start a new Claude Code session so that it loads. Keep the plugin folder in place.');
if (wantExtension) say('After installing the extension, reload VS Code. The DevPilot icon appears in the Activity Bar, also in folders without a DevPilot project.');

if (dry) { say(`\nDry run: nothing was installed or built.${asked ? ' Only the read-only questions above were asked.' : ''}`); process.exit(problems.length ? 1 : 0); }
if (!steps.length) { say('\nNothing can be installed.'); process.exit(1); }

async function consent() {
  if (yes) return true;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  return new Promise((resolve) => {
    let answered = false;
    rl.question(`\n${problems.length ? 'Run the steps that can run? ' : 'Install? '}[y/N] `, (a) => { answered = true; rl.close(); resolve(/^y(es)?$/i.test(a.trim())); });
    rl.on('close', () => { if (!answered) resolve(false); });
  });
}
if (!(await consent())) { say('\nNothing was installed.'); process.exit(1); }

let failed = 0; const skip = new Set();
for (const s of steps) {
  if (skip.has(s.group)) { say(`\n> ${s.what}: skipped, because the step before it failed.`); continue; }
  say(`\n> ${s.what}\n$ ${shown(s.cmd, s.args)}`);
  const env = s.clean ? cleanEnv(s.env) : { ...process.env, ...s.env };
  const r = await new Promise((resolve) => {
    let p; try { p = spawn(s.cmd, s.args, { shell: false, windowsHide: true, stdio: 'inherit', env }); } catch (e) { resolve({ code: null, error: e.message }); return; }
    p.on('error', (e) => resolve({ code: null, error: e.message })); p.on('close', (code) => resolve({ code }));
  });
  if (r.code !== 0) { failed++; skip.add(s.group); say(`Failed${r.error ? `: ${r.error}` : ` with exit code ${r.code}`}.`); }
}
say(failed || problems.length ? `\n${failed} step(s) failed${problems.length ? `, ${problems.length} could not run` : ''}. See above.` : '\nDone.');
process.exit(failed || problems.length ? 1 : 0);
