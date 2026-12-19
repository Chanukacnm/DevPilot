// The combined installer (scripts/install.mjs): it shows every command first, installs nothing without consent, and explains
// what is missing. Nothing is installed here: the Claude Code and VS Code programs are stand-ins that cannot run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDir, write } from './helpers.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'install.mjs');
const { name, version } = JSON.parse(fs.readFileSync(path.join(root, 'extensions', 'vscode', 'package.json'), 'utf8'));
const market = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), 'utf8')).name;

/** Stand-ins for Claude Code and VS Code: files that exist but are not programs, so a command that ran would fail visibly. */
function fakes(t) {
  const dir = tempDir(t);
  const claude = path.join(dir, process.platform === 'win32' ? 'claude.exe' : 'claude'); fs.writeFileSync(claude, 'not a program');
  const code = path.join(dir, 'vscode', process.platform === 'win32' ? 'Code.exe' : 'code'); write(dir, 'vscode/resources/app/out/cli.js', '// not VS Code\n'); fs.writeFileSync(code, 'not a program');
  return { dir, claude, code };
}
const install = (env, args, input = '') => spawnSync(process.execPath, [script, ...args], { cwd: root, input, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60_000 });

test('a dry run shows every command it would run, says that project state is kept, and runs nothing', (t) => {
  const f = fakes(t); const env = { DEVPILOT_CLAUDE: f.claude, DEVPILOT_VSCODE: f.code };
  const dist = path.join(root, 'extensions', 'vscode', 'dist', `${name}-${version}.vsix`); const before = fs.existsSync(dist) ? fs.statSync(dist).mtimeMs : null;
  const r = install(env, ['--dry-run']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`plugin marketplace add ${root.replace(/[\\.]/g, (c) => `\\${c}`)}`));
  assert.match(r.stdout, new RegExp(`plugin install devpilot@${market}`));
  assert.match(r.stdout, /scripts[\\/]package\.mjs/);
  assert.match(r.stdout, new RegExp(`--install-extension \\S*${name}-${version}\\.vsix --force`));
  assert.match(r.stdout, /code --install-extension/);
  assert.match(r.stdout, /\.devpilot folder/); assert.match(r.stdout, /never reads, moves or deletes/);
  assert.match(r.stdout, /Dry run: nothing was installed or built/);
  assert.match(r.stdout, /Could not ask Claude Code/, 'the stand-in cannot answer, so a first installation is assumed');
  assert.doesNotMatch(r.stdout, /^\$ /m, 'no step was started');
  assert.equal(fs.existsSync(dist) ? fs.statSync(dist).mtimeMs : null, before, 'the VSIX was not built');
  // The order: the plugin first, then the extension, every command shown before anything runs.
  const at = (s) => r.stdout.indexOf(s); assert.ok(at('plugin marketplace add') < at('plugin install') && at('plugin install') < at('--install-extension'));

  const only = install(env, ['--dry-run', '--extension-only', '--vsix', f.claude]);
  assert.equal(only.status, 0, only.stdout); assert.doesNotMatch(only.stdout, /plugin install|package\.mjs/); assert.match(only.stdout, /--install-extension/);
  const plugin = install(env, ['--dry-run', '--plugin-only']);
  assert.equal(plugin.status, 0, plugin.stdout); assert.doesNotMatch(plugin.stdout, /--install-extension/); assert.match(plugin.stdout, /plugin install devpilot@/);
});

test('without consent nothing is installed', (t) => {
  const f = fakes(t); const env = { DEVPILOT_CLAUDE: f.claude, DEVPILOT_VSCODE: f.code };
  for (const answer of ['n\n', '\n', '', 'maybe\n']) {
    const r = install(env, [], answer);
    assert.equal(r.status, 1, `${JSON.stringify(answer)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /Install\? \[y\/N\]/); assert.match(r.stdout, /Nothing was installed\./);
    assert.doesNotMatch(r.stdout, /^\$ /m, 'no step was started');
  }
});

test('missing programs are explained, and contradictory options are refused', (t) => {
  const f = fakes(t);
  const noClaude = install({ DEVPILOT_CLAUDE: path.join(f.dir, 'missing', 'claude'), DEVPILOT_VSCODE: f.code }, ['--dry-run', '--plugin-only']);
  assert.equal(noClaude.status, 1); assert.match(noClaude.stdout, /Claude Code was not found/); assert.match(noClaude.stdout, /--extension-only/);
  const noCode = install({ DEVPILOT_CLAUDE: f.claude, DEVPILOT_VSCODE: path.join(f.dir, 'missing', 'Code.exe') }, ['--dry-run', '--extension-only']);
  assert.equal(noCode.status, 1); assert.match(noCode.stdout, /VS Code was not found/); assert.match(noCode.stdout, /--plugin-only/);
  const badVsix = install({ DEVPILOT_CLAUDE: f.claude, DEVPILOT_VSCODE: f.code }, ['--dry-run', '--extension-only', '--vsix', path.join(f.dir, 'none.vsix')]);
  assert.equal(badVsix.status, 1); assert.match(badVsix.stdout, /VSIX file does not exist/);
  const both = install({}, ['--plugin-only', '--extension-only']); assert.equal(both.status, 2); assert.match(both.stderr, /Choose one/);
  const unknown = install({}, ['--force']); assert.equal(unknown.status, 2); assert.match(unknown.stderr, /Unknown option/);
  const help = install({}, ['--help']); assert.equal(help.status, 0); assert.match(help.stdout, /--dry-run/); assert.match(help.stdout, /\.devpilot folder/);
});

test('the installer starts programs only with argument lists, never through a shell, and edits no settings file', () => {
  const source = fs.readFileSync(script, 'utf8');
  assert.doesNotMatch(source, /shell:\s*true|execSync|exec\(/);
  assert.equal((source.match(/spawn\(/g) ?? []).length, (source.match(/shell: false/g) ?? []).length);
  assert.doesNotMatch(source, /writeFile|settings\.json|installed_plugins/);
});
