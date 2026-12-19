// Finds the installed VS Code and starts it without a shell: the window program for extension tests and screenshots, and its
// command-line part (the same `cli.js` that the `code` launcher runs) for --install-extension and --list-extensions.
// Used by the extension's own scripts and by scripts/install.mjs. Node built-ins only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** A program on the PATH. On Windows the extensions are tried in the given order. */
export function onPath(name, { env = process.env, platform = process.platform, exts = platform === 'win32' ? ['.exe', '.cmd'] : [''] } = {}) {
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) { const f = path.join(dir, name + ext); try { if (fs.statSync(f).isFile()) return f; } catch { /* not here */ } }
  }
  return null;
}

/**
 * The VS Code installation: { exe, cli, launcher } or { error }. `exe` is the window program, `cli` the script that the
 * `code` launcher runs with ELECTRON_RUN_AS_NODE. DEVPILOT_VSCODE may name the window program directly.
 */
export function findVSCode({ env = process.env, platform = process.platform } = {}) {
  const cliNear = (dir) => [path.join(dir, 'resources', 'app', 'out', 'cli.js'), path.join(dir, 'Contents', 'Resources', 'app', 'out', 'cli.js'), path.join(dir, '..', 'Resources', 'app', 'out', 'cli.js')].find((f) => fs.existsSync(f));
  if (env.DEVPILOT_VSCODE) {
    const exe = path.resolve(env.DEVPILOT_VSCODE); if (!fs.existsSync(exe)) return { error: `DEVPILOT_VSCODE does not exist: ${exe}` };
    return { exe, cli: cliNear(path.dirname(exe)) ?? null, launcher: null };
  }
  const launcher = onPath('code', { env, platform, exts: platform === 'win32' ? ['.cmd'] : [''] });
  if (!launcher) return { error: 'The "code" command was not found on the PATH. In VS Code run "Shell Command: Install \'code\' command in PATH" (macOS), or reinstall VS Code with "Add to PATH" (Windows).' };
  const real = fs.realpathSync(launcher); const bin = path.dirname(real); const home = path.dirname(bin);
  if (platform === 'win32') {
    // code.cmd runs: "%~dp0..\Code.exe" "%~dp0..\<version folder>\resources\app\out\cli.js" %*
    const text = fs.readFileSync(real, 'utf8');
    const exeRel = /"%~dp0\.\.\\([^"\\]+\.exe)"/i.exec(text)?.[1] ?? 'Code.exe';
    const cliRel = /"%~dp0\.\.\\([^"]*cli\.js)"/i.exec(text)?.[1];
    const exe = path.join(home, exeRel); const cli = cliRel ? path.join(home, cliRel) : cliNear(home);
    return fs.existsSync(exe) && cli && fs.existsSync(cli) ? { exe, cli, launcher } : { error: `VS Code was not found next to ${launcher}` };
  }
  if (platform === 'darwin') { // .../Visual Studio Code.app/Contents/Resources/app/bin/code
    const contents = path.resolve(bin, '..', '..', '..'); const exe = ['Electron', 'Code'].map((n) => path.join(contents, 'MacOS', n)).find((f) => fs.existsSync(f));
    const cli = path.join(contents, 'Resources', 'app', 'out', 'cli.js');
    return exe && fs.existsSync(cli) ? { exe, cli, launcher } : { error: `VS Code was not found next to ${launcher}` };
  }
  const exe = path.join(home, 'code'); const cli = path.join(home, 'resources', 'app', 'out', 'cli.js'); // /usr/share/code/bin/code
  return fs.existsSync(exe) && fs.existsSync(cli) ? { exe, cli, launcher } : { error: `VS Code was not found next to ${launcher}` };
}

/**
 * The environment for a VS Code started from here. Variables of the VS Code or Claude Code session that runs this script are
 * removed: VSCODE_IPC_HOOK_CLI would send the command to the running VS Code, VSCODE_ESM_ENTRYPOINT and ELECTRON_RUN_AS_NODE
 * would change what the program does, and CLAUDE_* would make the plugin's tool think it runs in a Claude Code session.
 */
export function cleanEnv(extra = {}, env = process.env) {
  const out = {}; for (const [k, v] of Object.entries(env)) if (!/^(VSCODE_|ELECTRON_|CLAUDE|CLAUDECODE$|AI_AGENT$)/i.test(k)) out[k] = v;
  return { ...out, ...extra };
}

/** Runs VS Code's command-line part, e.g. ['--list-extensions', '--extensions-dir', dir]. Returns { code, out, err }. */
export function codeCli(vscode, args, { env = cleanEnv(), timeout = 180_000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(vscode.exe, [vscode.cli, ...args], { env: { ...env, ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' }, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = ''; const t = setTimeout(() => p.kill(), timeout);
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('error', (e) => { clearTimeout(t); resolve({ code: null, out, err: e.message }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
}

/** Ends a process that this script started, with everything it started in turn. Never used for other processes. */
export function endTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, shell: false });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } } }
}

/** User settings for an isolated VS Code profile: no updates, telemetry, welcome pages or AI side panels. */
export const quietSettings = {
  'update.mode': 'none', 'telemetry.telemetryLevel': 'off', 'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'extensions.ignoreRecommendations': true,
  'workbench.startupEditor': 'none', 'workbench.tips.enabled': false, 'workbench.enableExperiments': false, 'window.restoreWindows': 'none', 'window.commandCenter': false,
  'chat.disableAIFeatures': true, 'workbench.secondarySideBar.defaultVisibility': 'hidden', 'git.openRepositoryInParentFolders': 'never', 'security.workspace.trust.startupPrompt': 'never',
};

/** A fresh, isolated profile: its own user data and extensions folders, with the given user settings. */
export function isolatedProfile(base, name, settings = {}) {
  const userData = path.join(base, `${name}-user`); const extensions = path.join(base, `${name}-ext`);
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true }); fs.mkdirSync(extensions, { recursive: true });
  const file = path.join(userData, 'User', 'settings.json'); fs.writeFileSync(file, `${JSON.stringify({ ...quietSettings, ...settings }, null, 2)}\n`);
  return { userData, extensions, settingsFile: file };
}

export const tmpBase = (prefix) => fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.DEVPILOT_SCRATCH || os.tmpdir(), prefix)));
