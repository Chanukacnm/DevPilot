// Takes the extension's screenshots: a made-up "Leave desk" project driven by the real DevPilot engine with scripted agents,
// shown in an isolated VS Code (its own user data and extensions folders) in three themes. Windows only: the window is captured
// with PrintWindow (PW_RENDERFULLCONTENT). Python with Pillow turns the pictures into WebP files of at most 300 KB.
//
//   node extensions/vscode/scripts/screenshots.mjs [--out assets/screenshots] [--dir <parent folder>] [--prefix <name>] [--keep] [--dry-run]
//
// --dry-run drives the project to the moment of the pictures and prints what the sidebar would show, without starting VS Code.
// The pictures are cropped to the window and scaled, never edited.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanEnv, endTree, findVSCode, isolatedProfile, onPath } from './code-bin.mjs';

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(ext, '..', '..');
const argv = process.argv.slice(2); const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const dry = argv.includes('--dry-run'); const keep = argv.includes('--keep');
const out = path.resolve(opt('--out', path.join(root, 'assets', 'screenshots')));
const THEMES = [['dark', 'Default Dark Modern'], ['light', 'Default Light Modern'], ['hc', 'Default High Contrast']];
const LIMIT = 300 * 1024;

if (process.platform !== 'win32' && !dry) { console.error('The window capture works on Windows only. Use --dry-run elsewhere.'); process.exit(2); }
const parent = path.resolve(opt('--dir', process.env.TEMP || process.env.TMPDIR || '/tmp')); fs.mkdirSync(parent, { recursive: true });
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, opt('--prefix', 'devpilot-shots-'))));
// The demonstration harness makes its projects in the system's temporary folder: point that here.
process.env.TEMP = base; process.env.TMP = base; process.env.TMPDIR = base;
for (const k of Object.keys(process.env)) if (/^(CLAUDE|VSCODE_|ELECTRON_)/.test(k)) delete process.env[k];
process.env.CLAUDE_CONFIG_DIR = path.join(base, 'claude-config'); process.env.DEVPILOT_MANAGED_DIR = path.join(base, 'managed');

const load = (p) => import(pathToFileURL(path.join(root, p)).href);
const { defaults, drive, makeProject, start, task } = await load('examples/demo/harness.mjs');
const { startDashboard } = await load('src/dashboard/server.mjs');
const { overview } = await load('src/lib/report.mjs');
const model = (await import(pathToFileURL(path.join(ext, 'lib', 'model.js')).href)).default;

const cleanup = []; const life = { after: (f) => cleanup.push(f) }; const spawned = new Set();
let dash = null;
const finish = (code) => { for (const pid of spawned) endTree(pid); try { dash?.close(); } catch { /* closed */ } if (!keep) { for (const f of cleanup) f(); try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { console.log(`Could not remove ${base} completely.`); } } process.exit(code); };
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => finish(130));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- The project ----
let time = Date.now();
const { ctx } = makeProject(life, { now: () => time, init: { name: 'Leave desk', idea: 'A small web app where staff request leave and managers approve it' }, settings: { capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 } } });
start(ctx, [
  task('T1', { title: 'Leave request model and storage', acceptance: ['A request keeps its start and end date', 'An end date before the start date is refused'] }),
  task('T2', { title: 'Submit a leave request', dependsOn: ['T1'] }),
  task('T3', { title: 'Manager approves or rejects a request', dependsOn: ['T1'], risk: 'high' }),
  task('T4', { title: 'Team calendar of approved leave', dependsOn: ['T1'] }),
  task('T5', { title: 'Notify staff of the decision', dependsOn: ['T3'] }),
  task('T6', { title: 'Import public holidays', dependsOn: ['T1'] }),
]);
dash = await startDashboard(ctx, { port: 0 });
console.log(`Project: ${ctx.root}\nStatus service: ${dash.url}`);

// ---- VS Code and the capture ----
const CAPTURE = String.raw`param([int]$ProcessId, [string]$Out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class DevPilotShot {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
[void][DevPilotShot]::SetThreadDpiAwarenessContext([IntPtr]-4)
# Only windows of the VS Code that this script started, never another program's.
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId
$tree = @($ProcessId); do { $n = $tree.Count; $tree = @($tree + ($all | Where-Object { $tree -contains $_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId }) | Select-Object -Unique) } while ($tree.Count -gt $n)
$found = [IntPtr]::Zero
[void][DevPilotShot]::EnumWindows({ param($h, $l)
  if (-not [DevPilotShot]::IsWindowVisible($h)) { return $true }
  $p = [uint32]0; [void][DevPilotShot]::GetWindowThreadProcessId($h, [ref]$p)
  $sb = New-Object System.Text.StringBuilder 512; [void][DevPilotShot]::GetWindowText($h, $sb, 512)
  if ($tree -contains [int]$p -and $sb.ToString() -like '*Extension Development Host*') { $script:found = $h; return $false }
  return $true }, [IntPtr]::Zero)
if ($found -eq [IntPtr]::Zero) { throw 'The window of the isolated VS Code was not found' }
$r = New-Object DevPilotShot+RECT; [void][DevPilotShot]::GetWindowRect($found, [ref]$r)
$v = New-Object DevPilotShot+RECT; if ([DevPilotShot]::DwmGetWindowAttribute($found, 9, [ref]$v, 16) -ne 0) { $v = $r }
$bmp = New-Object System.Drawing.Bitmap ($r.Right - $r.Left), ($r.Bottom - $r.Top)
$g = [System.Drawing.Graphics]::FromImage($bmp); $hdc = $g.GetHdc()
$ok = [DevPilotShot]::PrintWindow($found, $hdc, 2); $g.ReleaseHdc($hdc); $g.Dispose()
if (-not $ok) { throw 'PrintWindow failed' }
$crop = New-Object System.Drawing.Rectangle ($v.Left - $r.Left), ($v.Top - $r.Top), ($v.Right - $v.Left), ($v.Bottom - $v.Top)
$bmp.Clone($crop, $bmp.PixelFormat).Save($Out, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
Write-Output "$($crop.Width)x$($crop.Height)"
`;
const TO_WEBP = `import sys
from PIL import Image
src, dst, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
im = Image.open(src).convert('RGB')
scale = 1.0
while True:
    img = im if scale == 1.0 else im.resize((round(im.width * scale), round(im.height * scale)), Image.LANCZOS)
    for q in (90, 85, 80, 75, 70):
        img.save(dst, 'WEBP', quality=q, method=6)
        import os
        if os.path.getsize(dst) <= limit:
            print(f'{img.width}x{img.height} q{q} {os.path.getsize(dst) // 1024} KB'); sys.exit(0)
    scale *= 0.9
`;

async function photograph() {
  const vscode = findVSCode({ env: process.env }); if (vscode.error) throw new Error(vscode.error);
  const python = onPath('python', { exts: ['.exe'] }) ?? onPath('py', { exts: ['.exe'] }); if (!python) throw new Error('Python with Pillow is needed to write the WebP files.');
  const profile = isolatedProfile(base, 'vscode-shots', { 'workbench.colorTheme': THEMES[0][1], 'devpilot.pluginPath': root, 'devpilot.nodePath': process.execPath, 'devpilot.startStatusService': false, 'window.newWindowDimensions': 'default', 'editor.minimap.enabled': false, 'workbench.layoutControl.enabled': false });
  const ready = path.join(base, 'shots-ready.json'); const done = path.join(base, 'shots-done');
  const open = path.join(ctx.root, 'src', 't1.mjs');
  const args = [`--extensionDevelopmentPath=${ext}`, `--extensionTestsPath=${path.join(ext, 'itest', 'shots.js')}`, '--user-data-dir', profile.userData, '--extensions-dir', profile.extensions, '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--disable-workspace-trust', '--new-window', ctx.root];
  const p = spawn(vscode.exe, args, { env: cleanEnv({ DEVPILOT_SHOTS: JSON.stringify({ ready, done, open }), CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, DEVPILOT_MANAGED_DIR: process.env.DEVPILOT_MANAGED_DIR }), stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  spawned.add(p.pid); let log = ''; p.stdout.on('data', (c) => { log += c; }); p.stderr.on('data', (c) => { log += c; });
  const exited = new Promise((r) => p.on('close', r));
  console.log(`VS Code started (process ${p.pid})`);
  for (let i = 0; !fs.existsSync(ready); i++) { if (i > 600 || p.exitCode !== null) throw new Error(`The isolated VS Code did not get ready.${/currently being updated/.test(log) ? ' VS Code refused to start because an update of it is being installed: restart the VS Code you work in first.' : ''}\n${log.slice(-2000)}`); await sleep(200); }
  console.log(`Sidebar ready: ${fs.readFileSync(ready, 'utf8')}`);
  const ps = path.join(base, 'capture.ps1'); fs.writeFileSync(ps, CAPTURE); const py = path.join(base, 'to-webp.py'); fs.writeFileSync(py, TO_WEBP);
  fs.mkdirSync(out, { recursive: true });
  for (const [key, theme] of THEMES) {
    const s = JSON.parse(fs.readFileSync(profile.settingsFile, 'utf8')); s['workbench.colorTheme'] = theme; fs.writeFileSync(profile.settingsFile, `${JSON.stringify(s, null, 2)}\n`);
    await sleep(3000); // VS Code applies a changed settings file by itself
    const png = path.join(base, `vscode-sidebar-${key}.png`);
    const c = spawnSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps, '-ProcessId', String(p.pid), '-Out', png], { encoding: 'utf8', windowsHide: true, shell: false });
    if (c.status !== 0) throw new Error(`Capture failed: ${c.stderr || c.stdout}`);
    const webp = path.join(out, `vscode-sidebar-${key}.webp`);
    const w = spawnSync(python, ['-P', py, png, webp, String(LIMIT)], { encoding: 'utf8', windowsHide: true, shell: false });
    if (w.status !== 0) throw new Error(`WebP conversion failed: ${w.stderr}`);
    console.log(`${path.relative(root, webp)}: ${theme}, captured ${c.stdout.trim()}, written ${w.stdout.trim()}`);
  }
  fs.writeFileSync(done, 'done');
  await Promise.race([exited, sleep(30_000)]); if (p.exitCode === null) endTree(p.pid); spawned.delete(p.pid);
}

// ---- Drive the project to the moment of the pictures: four agents at work after the first task is verified ----
let taken = false; let failure = null;
const moment = async () => {
  if (taken) return; const o = overview(ctx); if (o.workers.length < 3 || !o.progress.verified) return; taken = true;
  await sleep(1500); // the status service pushes once a second
  const s = model.statusOf('connected', overview(ctx));
  console.log(`Moment: ${overview(ctx).progress.verified} of ${overview(ctx).progress.total} verified, ${overview(ctx).workers.length} agents. Status bar: ${s.text}`);
  if (dry) return;
  try { await photograph(); } catch (e) { failure = e; }
};
await drive(ctx, { async builder(a) { await moment(); return defaults.builder(a); }, async reviewer(a) { await moment(); return defaults.reviewer(a); } }, { rounds: 20, until: () => taken });
if (!taken) { console.error('The project never reached the moment of the pictures.'); finish(1); }
if (failure) { console.error(failure.message); finish(1); }
finish(0);
