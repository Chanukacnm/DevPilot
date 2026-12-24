// Local extensions (experimental). An extension is a folder in .devpilot/extensions/<id> with a manifest,
// extension.json, in the form of schemas/extension.schema.json: what it is (a generator, a review, test or security
// tool, a Git provider, a deployment adapter, a skill, an agent or a template), its capabilities, permissions, inputs,
// outputs and lifecycle commands.
//
// An extension stays disabled until the user types an approval of its hash, which covers the manifest and every file in
// its folder. A command must run a script file inside that folder (or be a program inside it), so the hash covers what
// runs. When any of them changes, it is disabled again until the new hash is approved. A disabled extension never runs:
// DevPilot starts its commands only from "devpilot extension run" and its lifecycle steps, and only while enabled. It
// gets no credentials: its environment is reduced to what a program needs to start.
//
// An extension runs with the user's own permissions, so DevPilot cannot stop what it does during the run. It holds the
// state lock while the extension runs, so no DevPilot process writes the state meanwhile, and compares afterwards: a
// change outside its "write" permission, or to Git, to DevPilot's records and state, to .claude, to a worker checkout or
// to an ignored file such as .env, fails the run, disables it and withdraws its approval. DevPilot's own records are put
// back as they were before the run; other files are not. What DevPilot cannot see (reading, the network, a change made
// after the run) is said in docs/extensions.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clip, clone, fail, hashOf, matchesAny, nowIso, redact, sha256, toPosix, uniq } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { requestApproval } from './approvals.mjs';
import { byUser } from './policy.mjs';
import { withLock } from './store.mjs';
import { resolveCommand } from './testing.mjs';

export const extensionsDir = (root) => path.join(root, '.devpilot', 'extensions');
const PLUGIN_VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8')).version;
const COMMAND_KINDS = new Set(['generator', 'review-tool', 'test-tool', 'security-tool', 'git-provider', 'deployment-adapter']);
const FILE_KINDS = new Set(['skill', 'agent', 'template']);
const MAX_FILES = 200; const MAX_BYTES = 5_000_000; const MAX_EXTENSIONS = 50; const RUNS_KEPT = 20; const TIMEOUT = 600_000;
// After the time limit the whole process tree is stopped; this long is waited for it to let go of its output.
const GRACE = 5_000;
// Only what a program needs to start. No tokens, no keys, no proxy settings and no DevPilot settings are passed on.
const PASS_ENV = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'TZ'];
const PROTECTED = ['.git/**', '.devpilot/**', '.claude/**', '.env', '.env.*', '**/.env', '**/.env.*'];
// The protected places are compared file by file. Beyond WATCH_FILES a run is not started, because a change could not be
// seen. Files up to HASH_FILE bytes are hashed while HASH_TOTAL lasts; larger ones are compared by size and times.
const WATCH_FILES = 20_000; const HASH_FILE = 1_000_000; const HASH_TOTAL = 100_000_000;
// A folder that Git ignores as a whole (secrets/, node_modules/) is compared file by file up to FOLDER_FILES files, and
// all such folders together up to LOOSE_FILES. A larger folder is compared by its top-level entries only. These never
// stop a run.
const FOLDER_FILES = 2_000; const LOOSE_FILES = 20_000;
// Worker checkouts in .devpilot/worktrees compared file by file (the files Git shows as changed, new or ignored). Every
// checkout's HEAD and index are compared in any case, through .git/worktrees.
const WORKTREES = 20;
// Folders of .devpilot compared in their own way: the state through its journal, snapshot and records, the worker
// checkouts through Git, and the evidence logs (one per check run, never pruned) by name, size and times, without a
// count limit. Temporary files and hook logs are not compared: hooks of other sessions write them at any time.
const DEVPILOT_OWN = new Set(['worktrees', 'tmp', 'logs', 'state', 'evidence']);
// Lock files of the state folder: DevPilot's own lock while the extension runs, and the Git lock other work may take.
const LOCK_FILE = /\.lock(?:$|\.)/;
// A file a command runs: a script or a program. Such an argument after the script must lie inside the extension's folder.
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py[wz]?|rb|pl|php|sh|bash|zsh|fish|ps1|psm1|cmd|bat|exe|com|jar|lua|r)$/i;
// Programs that run a script file named on their command line. `inline` options run code from the command line, a
// module, a package script or the standard input instead of that file, and are refused. `load` options load a file before
// it, which must lie inside the extension's folder. `valued` options take the next argument as their value. `file` is the
// option that names the script, where the program needs one. With `cluster`, short options may be written together.
const RUNNERS = [
  { names: ['node', 'nodejs'], inline: ['-e', '--eval', '-p', '--print', '-i', '--interactive', '--run', '-'], load: ['-r', '--require', '--import', '--loader', '--experimental-loader'], valued: [] },
  { names: ['python', 'python3', 'python2', 'py', 'pythonw'], inline: ['-c', '-m', '-'], load: [], valued: ['-W', '-X', '-Q'], cluster: true },
  { names: ['sh', 'bash', 'zsh', 'dash', 'ksh'], inline: ['-c', '-s', '-i', '-'], load: [], valued: ['-o', '-O', '+o', '+O'], cluster: true },
  { names: ['ruby'], inline: ['-e', '-'], load: ['-r'], valued: ['-I', '-C', '-E'], cluster: true },
  { names: ['perl'], inline: ['-e', '-E', '-M', '-m', '-'], load: [], valued: ['-I'], cluster: true },
  { names: ['php'], inline: ['-r', '-a', '-B', '-R', '-F', '-E'], load: [], valued: ['-c', '-d', '-z'], file: '-f' },
  { names: ['pwsh', 'powershell'], inline: ['-command', '-c', '-encodedcommand', '-e', '-ec', '-commandwithargs', '-cwa'], load: [], valued: ['-executionpolicy', '-ex', '-ep', '-workingdirectory', '-wd'], file: '-file', caseless: true, needsFile: true },
];
const RUNNER_NAMES = RUNNERS.flatMap((r) => r.names.slice(0, 1)).join(', ');

const newer = (want, have) => { const a = want.split('.').map(Number); const b = have.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); } return false; };
const within = (base, p) => { const r = path.relative(base, p); return !r.startsWith('..') && !path.isAbsolute(r); };

/** The files of an extension's folder with their hashes, bounded. */
function folderHashes(dir) {
  const out = {}; let n = 0; let bytes = 0; const errors = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) { const p = path.join(d, e.name); if (e.isSymbolicLink()) { errors.push(`${toPosix(path.relative(dir, p))}: links are not allowed in an extension`); continue; } if (e.isDirectory()) { walk(p); continue; } if (++n > MAX_FILES) { errors.push(`more than ${MAX_FILES} files`); return; } const buf = fs.readFileSync(p); bytes += buf.length; if (bytes > MAX_BYTES) { errors.push(`more than ${MAX_BYTES} bytes`); return; } out[toPosix(path.relative(dir, p))] = sha256(buf); } };
  walk(dir); return { files: out, errors };
}

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/**
 * The problems of one command. The approval's hash covers only the extension's folder, so a command must run a file of
 * that folder: either the program is a file inside it, or the program is a script runner (node, python, a shell, ruby,
 * perl, php, PowerShell) whose script is a file inside it. Code given on the command line (-e, -c), a module (-m), a
 * package script (npm run, node --run), the standard input, or a file loaded from elsewhere (--require, --import) is
 * refused, as is any other program: what it runs could be changed later without disabling the extension.
 */
function commandProblems(root, dir, command) {
  const args = command.map(String); const [first, ...rest] = args;
  const folder = toPosix(path.relative(root, dir));
  const outside = (a) => `"${a}" is a script or program outside the extension's folder, so its approval would not cover it. Move it into ${folder}`;
  const own = (v) => within(dir, path.resolve(root, v)) && isFile(path.resolve(root, v));
  // Arguments after the script are the script's own. One that names a code file outside the folder is refused all the same.
  const after = (list) => list.filter((s) => { const v = s.startsWith('-') ? (s.includes('=') ? s.slice(s.indexOf('=') + 1) : '') : s; return v && CODE_FILE.test(v) && !within(dir, path.resolve(root, v)); }).map(outside);
  const pathLike = /[\\/]/.test(first);
  if (pathLike && within(dir, path.resolve(root, first))) return own(first) ? after(rest) : [`"${first}" is not a file in the extension's folder`];
  if (pathLike && within(root, path.resolve(root, first))) return [outside(first)];
  const name = path.basename(first).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
  const runner = RUNNERS.find((r) => r.names.includes(name));
  if (!runner) return [`"${first}" does not run a file of the extension. A command is a program inside ${folder}, or ${RUNNER_NAMES} followed by a script inside it. Package scripts, shells with -c and other programs are refused, because the approval would not cover what they run`];
  const inline = (a) => `"${a}" runs code given on the command line, a module, a package script or the standard input instead of a file of the extension, so its approval would not cover it`;
  const out = []; let script = null; let i = 0;
  for (; i < rest.length; i++) {
    const a = rest[i]; const low = runner.caseless ? a.toLowerCase() : a;
    if (a === '--') { script = rest[++i] ?? null; break; }
    if (runner.file && low === runner.file) { script = rest[++i] ?? null; break; }
    if (a === '-') return [inline(a)];
    if (!/^[-+]/.test(a)) { if (runner.needsFile) return [`${first} must name its script with ${runner.file}`]; script = a; break; }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1; const opt = eq > 0 ? low.slice(0, eq) : low;
    const cluster = runner.cluster && /^-[A-Za-z]{2,}$/.test(a) && [...a.slice(1)].some((ch) => runner.inline.includes(`-${ch}`));
    if (runner.inline.includes(opt) || cluster) return [inline(a)];
    if (runner.load.includes(opt)) { const v = eq > 0 ? a.slice(eq + 1) : rest[++i]; if (v === undefined || !own(v)) out.push(outside(eq > 0 || v === undefined ? a : `${a} ${v}`)); continue; }
    if (runner.valued.includes(opt) && eq < 0) i++;
  }
  if (script === null) return [...out, `${first} must be followed by a script file inside ${folder}`];
  if (!own(script)) out.push(within(dir, path.resolve(root, script)) ? `"${script}" is not a file in the extension's folder` : outside(script));
  return [...out, ...after(rest.slice(i + 1))];
}

/** One extension as found on the disk: its manifest, its problems and its hash. Problems are returned, never thrown. */
export function readExtension(dir) {
  const id = path.basename(dir); const out = { id, dir, manifest: null, errors: [], hash: null };
  let m; try { m = JSON.parse(fs.readFileSync(path.join(dir, 'extension.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { out.errors.push(e.code === 'ENOENT' ? 'extension.json does not exist' : `extension.json cannot be read as JSON (${clip(e.message, 160)})`); return out; }
  out.errors.push(...validate(loadSchema('extension'), m));
  const { files, errors } = folderHashes(dir); out.errors.push(...errors);
  if (!out.errors.length) {
    if (m.id !== id) out.errors.push(`id: "${m.id}" must be the name of its folder ("${id}")`);
    if (m.devpilot && newer(m.devpilot.slice(2), PLUGIN_VERSION)) out.errors.push(`devpilot: it needs DevPilot ${m.devpilot.slice(2)} or newer; this is ${PLUGIN_VERSION}`);
    if (COMMAND_KINDS.has(m.kind) && !m.entry?.command) out.errors.push(`entry.command: a ${m.kind} needs the command DevPilot starts`);
    if (FILE_KINDS.has(m.kind)) { const f = m.entry?.file; if (!f) out.errors.push(`entry.file: a ${m.kind} needs its file`); else if (!files[toPosix(path.normalize(f))] || path.isAbsolute(f) || toPosix(f).split('/').includes('..')) out.errors.push(`entry.file: "${f}" is not a file inside the extension's folder`); }
    for (const w of m.permissions.write ?? []) if (/^(?:\.\/)?\.(?:git|devpilot|claude)(?:\/|$)|(?:^|\/)\.env(?:$|[./])/.test(toPosix(w))) out.errors.push(`permissions.write: "${w}" names DevPilot's records, Git or secrets, which no extension may change`);
    // The project folder is three levels up: <root>/.devpilot/extensions/<id>.
    const root = path.resolve(dir, '..', '..', '..');
    const commands = [...(m.entry?.command ? [['entry.command', m.entry.command]] : []), ...Object.entries(m.lifecycle ?? {}).map(([k, c]) => [`lifecycle.${k}`, c])];
    for (const [where, c] of commands) for (const p of commandProblems(root, dir, c)) out.errors.push(`${where}: ${p}`);
  }
  if (!out.errors.length) { out.manifest = m; out.hash = hashOf({ manifest: m, files }); }
  return out;
}

/** Every extension in the project, with its state: enabled only while the user's approval matches its current hash. */
export function listExtensions(ctx, d = ctx.state) {
  const dir = extensionsDir(ctx.root); const found = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort().slice(0, MAX_EXTENSIONS) : [];
  return found.map((name) => { const x = readExtension(path.join(dir, name)); return { ...x, ...stateOf(d, x) }; });
}

/**
 * The approval that enables this hash, if the user gave it. An approval is withdrawn when the extension changed something
 * it may not: then only a new typed approval enables it again.
 */
const approvalOf = (d, x) => { const gone = d.meta.extensions?.[x.id]?.revoked ?? []; return Object.values(d.approvals).find((a) => a.kind === 'extension' && a.decision === x.id && a.binding === x.hash && byUser(a) && !gone.includes(a.id)) ?? null; };
/** What to run next, said in every place that shows an extension's state: the approval is one step, enabling is the next. */
const enableNext = (id) => `devpilot extension enable ${id}`;
function stateOf(d, x) {
  const rec = d.meta.extensions?.[x.id] ?? null; const a = !x.errors.length && x.hash ? approvalOf(d, x) : null;
  const ok = a && rec?.status === 'enabled' && rec.hash === x.hash;
  let why = '';
  if (x.errors.length) why = 'its manifest has problems';
  else if (!ok && a) why = rec?.status === 'disabled' && rec.hash === x.hash ? `${rec.reason ?? 'disabled'}; still approved in ${a.id}. To enable it again: ${enableNext(x.id)}` : `approved by the user in ${a.id}, not enabled yet. To run its install and enable steps and enable it: ${enableNext(x.id)}`;
  else if (!ok) why = `${!rec || rec.status === 'removed' ? 'not approved' : rec.status === 'disabled' ? rec.reason ?? 'disabled' : rec.hash !== x.hash ? 'it changed after it was approved' : 'its approval is missing'}. To ask the user for an approval: ${enableNext(x.id)}`;
  return { enabled: !!ok, why, record: rec, approval: a?.id ?? null };
}

/** Disables every enabled extension whose files changed since the approval. Returns the IDs it disabled. */
export function disableChanged(ctx, d, emit) {
  const out = [];
  for (const x of listExtensions(ctx, d)) { const rec = x.record; if (rec?.status !== 'enabled' || x.enabled) continue; Object.assign(rec, { status: 'disabled', reason: x.errors.length ? 'its manifest has problems' : 'it changed after it was approved', at: nowIso(ctx.now()) }); out.push(x.id); emit('extension.disabled', { summary: `Extension ${x.id} is disabled: ${rec.reason}. It runs again only after the user approves the new version` }); }
  return out;
}

// The approval says what the manifest declares, what DevPilot enforces and what it does not, as docs/extensions.md does.
const detailsOf = (x) => { const m = x.manifest; const p = m.permissions; return [
  `${m.name} ${m.version} (${m.kind}): ${m.capabilities.join('; ')}`,
  ...(m.entry?.command ? [`Runs: ${m.entry.command.join(' ')}`] : []), ...Object.entries(m.lifecycle ?? {}).map(([k, c]) => `At ${k}: ${c.join(' ')}`),
  "It runs with your user's permissions. DevPilot checks afterwards what it changed and disables it on any change outside its permission, but cannot stop it during the run",
  `Declares: may change ${p.write.join(', ') || 'no project files'}; reads ${p.read?.length ? p.read.join(', ') : 'nothing named'}; DevPilot state: ${p.state}; no network, no credentials`,
  "Enforced by DevPilot: it starts only while this exact version is approved and gets no credentials from the environment. After each run, a change outside its write permission, or to .git, .devpilot, .claude or ignored files such as .env (DevPilot's own state and approvals, the worker checkouts in .devpilot/worktrees and files in ignored folders included), fails the run, disables it and withdraws this approval. DevPilot puts its own state back as it was before the run; other changes are not undone",
  `Not enforced: what it reads and whether it uses the network, which are only declarations; anything it does during the run, which DevPilot sees only afterwards; a change made by a process it leaves running after the run; files outside the project; .devpilot/tmp and .devpilot/logs; changes deep inside an ignored folder of more than ${FOLDER_FILES.toLocaleString('en-US')} files, such as node_modules, of which only the top-level entries are compared. Review its code before approving`,
  `Hash ${x.hash.slice(0, 16)}: the manifest and every file of .devpilot/extensions/${x.id}. A change disables it again`,
  `Only a typed answer counts: approve <ID> in the chat. Then run ${enableNext(x.id)}, which runs its install and enable steps and enables it`,
]; };

/**
 * Enables an extension. Without the user's approval of its current hash, asks for it and changes nothing else; `next`
 * says what to run once the user typed the approval. With it, runs its install and enable steps and records it as
 * enabled. The approval is only typed by the user, never given here, so this second call is what turns it on.
 */
export function enableExtension(ctx, id, { timeoutMs = TIMEOUT } = {}) {
  const pre = ctx.store.transact((d, emit) => {
    disableChanged(ctx, d, emit);
    const x = listExtensions(ctx, d).find((e) => e.id === id) ?? fail('UNKNOWN_EXTENSION', `There is no extension ${id} in .devpilot/extensions.`);
    if (x.errors.length) fail('BAD_EXTENSION', `Extension ${id} cannot be used:\n- ${x.errors.join('\n- ')}`);
    if (x.enabled) return { enabled: true, extension: x };
    const ok = approvalOf(d, x);
    if (!ok) { const approval = requestApproval(ctx, d, emit, { kind: 'extension', title: `Enable the extension ${id} ${x.manifest.version}`, decision: id, binding: x.hash, details: detailsOf(x) }); return { enabled: false, approval, next: `After the user types "approve ${approval.id}" in the chat, run: ${enableNext(id)}` }; }
    return { x, ok, first: d.meta.extensions?.[id]?.installed !== x.hash };
  });
  if (!pre.x) return pre;
  // Each step holds the state lock while it runs (see runCommand), and the state is written only between the steps. The
  // hash is checked again afterwards.
  const steps = [];
  for (const st of [...(pre.first ? ['install'] : []), 'enable']) { const r = runStep(ctx, pre.x, st, { timeoutMs }); if (r) steps.push(r); if (r && !r.ok) break; }
  return afterStep(ctx, id, steps, (d, emit) => {
    const failed = steps.find((st) => !st.ok); const broke = failed?.outside.length ? failed : null;
    if (broke) {
      const rec = recordViolation(d, emit, id, broke, pre.ok.id);
      Object.assign(rec, { hash: pre.x.hash, approval: pre.ok.id, installed: broke.step === 'install' ? rec.installed ?? null : pre.x.hash, runs: [...(rec.runs ?? []), ...steps].slice(-RUNS_KEPT) });
      return { enabled: false, extension: pre.x, steps };
    }
    const now = listExtensions(ctx, d).find((e) => e.id === id); const rec = d.meta.extensions?.[id];
    if (now?.hash !== pre.x.hash) fail('CHANGED', `Extension ${id} changed while it was being enabled. Approve the new version: ${enableNext(id)}`);
    (d.meta.extensions ??= {})[id] = { ...(rec ?? {}), status: failed ? 'disabled' : 'enabled', reason: failed ? `its ${failed.step} step failed: ${failed.error}` : null, hash: pre.x.hash, approval: pre.ok.id, installed: failed?.step === 'install' ? rec?.installed ?? null : pre.x.hash, at: nowIso(ctx.now()), runs: [...(rec?.runs ?? []), ...steps].slice(-RUNS_KEPT) };
    emit(failed ? 'extension.disabled' : 'extension.enabled', { summary: failed ? `Extension ${id} stays disabled: its ${failed.step} step failed` : `Extension ${id} ${pre.x.manifest.version} is enabled, approved by the user in ${pre.ok.id}` });
    return { enabled: !failed, extension: pre.x, steps };
  });
}

/** Disables or removes an extension. Its disable or remove step runs only when it was enabled and is still the approved version. */
export function disableExtension(ctx, id, { remove = false, timeoutMs = TIMEOUT } = {}) {
  const x = listExtensions(ctx).find((e) => e.id === id); const known = ctx.state.meta.extensions?.[id];
  if (!x && !known) fail('UNKNOWN_EXTENSION', `There is no extension ${id}.`);
  const step = x?.enabled ? runStep(ctx, x, remove ? 'remove' : 'disable', { timeoutMs }) : null;
  return afterStep(ctx, id, [step], (d, emit) => {
    if (step?.outside.length) recordViolation(d, emit, id, step, x.approval);
    const rec = d.meta.extensions?.[id];
    (d.meta.extensions ??= {})[id] = { ...(rec ?? {}), status: remove ? 'removed' : 'disabled', reason: remove ? 'removed by the user' : step?.outside.length ? `disabled by the user; ${rec.reason}` : 'disabled by the user', at: nowIso(ctx.now()), runs: [...(rec?.runs ?? []), ...(step ? [step] : [])].slice(-RUNS_KEPT) };
    emit(remove ? 'extension.removed' : 'extension.disabled', { summary: `Extension ${id} is ${remove ? 'removed. Its folder is left as it is; delete it yourself' : 'disabled'}` });
    return { id, step };
  });
}

/** Files that differ from HEAD or are new, with their hashes: what a run changed is compared with this. */
function workingState(ctx) {
  const out = new Map(); if (!ctx.git?.isRepo()) return out;
  for (const f of ctx.git.zlist(['ls-files', '-z', '--modified', '--others', '--exclude-standard']).map(toPosix)) { let h; try { h = sha256(fs.readFileSync(path.join(ctx.root, f))); } catch { h = 'missing'; } out.set(f, h); }
  for (const f of ctx.git.zlist(['diff', '--name-only', '-z', '--cached']).map(toPosix)) if (!out.has(f)) out.set(f, 'staged');
  return out;
}

const times = (st) => `${st.size} bytes, modified ${st.mtimeMs}, changed ${st.ctimeMs}`;
const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const readOr = (p, other) => { try { return fs.readFileSync(p); } catch { return other; } };

/**
 * The places no extension may change, each file with a fingerprint. `fixed` holds what no permission allows: Git's HEAD,
 * refs, configuration, hooks, info files and worktree records, DevPilot's records and evidence, the worker checkouts in
 * .devpilot/worktrees and .claude. `ignored` holds the ignored files of the project (such as .env, and the files of a
 * folder ignored as a whole), which the working-tree listing does not show; a "write" permission may allow those.
 * DevPilot's state is read as a whole: its journal and snapshot are hashed and its records kept, to name and put back
 * what changed. `over` says that there were more files than can be compared.
 */
function protectedState(ctx) {
  const fixed = new Map(); const ignored = new Map(); let left = WATCH_FILES; let budget = HASH_TOTAL; let loose = LOOSE_FILES; let over = false;
  const sign = (p) => {
    const st = lstat(p); if (!st) return null;
    if (st.isSymbolicLink()) { try { return `link to ${fs.readlinkSync(p)}`; } catch { return 'link'; } }
    if (st.size <= HASH_FILE && st.size <= budget) { budget -= st.size; try { return sha256(fs.readFileSync(p)); } catch { return 'unreadable'; } }
    return times(st);
  };
  const add = (map, name, p) => { if (over) return; if (--left < 0) { over = true; return; } const h = sign(p); if (h !== null) map.set(name, h); };
  const walk = (map, abs, name, skip = () => false) => { let list; try { list = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; } for (const e of list) { if (over) return; const n = `${name}/${e.name}`; if (skip(e.name)) continue; if (e.isDirectory()) walk(map, path.join(abs, e.name), n); else add(map, n, path.join(abs, e.name)); } };
  // A folder Git ignores as a whole: file by file while it is small, otherwise by its top-level entries. Never `over`.
  const folder = (map, abs, name) => {
    const found = []; let big = false;
    const visit = (a, n) => { let list; try { list = fs.readdirSync(a, { withFileTypes: true }); } catch { return; } for (const e of list) { if (big) return; const p = path.join(a, e.name); if (e.isDirectory()) visit(p, `${n}/${e.name}`); else if (found.length >= Math.min(FOLDER_FILES, loose)) big = true; else found.push([`${n}/${e.name}`, p]); } };
    visit(abs, name);
    if (!big) { loose -= found.length; for (const [n, p] of found) { const h = sign(p); if (h !== null) map.set(n, h); } return; }
    let list; try { list = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of list) { const st = lstat(path.join(abs, e.name)); if (st) map.set(`${name}/${e.name}`, `${e.isDirectory() ? 'folder' : 'file'}, ${times(st)}`); }
  };
  // Ignored entries of a checkout: single files as files, folders ignored as a whole through `folder`.
  const ignoredOf = (g, base, prefix, map, skip = () => false) => { for (const f of g.zlist(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).map(toPosix)) { if (skip(f)) continue; const abs = path.join(base, f); if (f.endsWith('/')) folder(map, abs.replace(/[\\/]$/, ''), `${prefix}${f.slice(0, -1)}`); else add(map, `${prefix}${f}`, abs); } };
  const dp = path.join(ctx.root, '.devpilot');
  walk(fixed, dp, '.devpilot', (n) => DEVPILOT_OWN.has(n));
  walk(fixed, path.join(dp, 'state'), '.devpilot/state', (n) => LOCK_FILE.test(n) || n === 'journal.jsonl' || n === 'snapshot.json');
  // Evidence logs: one per check run and never pruned, so they are compared by name, size and times, without a limit.
  const evidence = (abs, name) => { let list; try { list = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; } for (const e of list) { const p = path.join(abs, e.name); if (e.isDirectory()) evidence(p, `${name}/${e.name}`); else { const st = lstat(p); if (st) fixed.set(`${name}/${e.name}`, times(st)); } } };
  evidence(path.join(dp, 'evidence'), '.devpilot/evidence');
  walk(fixed, path.join(ctx.root, '.claude'), '.claude');
  if (ctx.git?.isRepo()) {
    const dir = path.resolve(ctx.root, ctx.git.try(['rev-parse', '--git-dir']) ?? '.git'); const common = path.resolve(ctx.root, ctx.git.try(['rev-parse', '--git-common-dir']) ?? '.git');
    add(fixed, '.git/HEAD', path.join(dir, 'HEAD')); add(fixed, '.git/config', path.join(common, 'config')); add(fixed, '.git/packed-refs', path.join(common, 'packed-refs'));
    walk(fixed, path.join(common, 'hooks'), '.git/hooks'); walk(fixed, path.join(common, 'info'), '.git/info');
    // The HEAD, index and logs of every linked worktree, so a commit or a staged change in a worker checkout counts.
    walk(fixed, path.join(common, 'worktrees'), '.git/worktrees');
    // Every branch, tag and stash: an extension that commits what it changed leaves a clean working tree, but moves a ref.
    for (const line of (ctx.git.try(['for-each-ref', '--format=%(objectname) %(refname)']) ?? '').split('\n').filter(Boolean)) { if (--left < 0) { over = true; break; } const i = line.indexOf(' '); fixed.set(`.git/${line.slice(i + 1)}`, line.slice(0, i)); }
    // Ignored files are not in the working-tree listing. .devpilot and .claude are compared above.
    ignoredOf(ctx.git, ctx.root, '', ignored, (f) => /^\.(?:devpilot|claude)\//.test(f));
  } else {
    for (const f of fs.readdirSync(ctx.root)) if (/^\.env(?:$|\.)/.test(f)) add(ignored, f, path.join(ctx.root, f));
  }
  // Worker checkouts: the files their Git shows as changed, new or ignored. A folder there that is not a checkout of its
  // own is compared like an ignored folder.
  const wt = path.join(dp, 'worktrees'); let names = []; try { names = fs.readdirSync(wt, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { /* no worker checkouts */ }
  for (const n of names.slice(0, WORKTREES)) {
    const base = path.join(wt, n); const prefix = `.devpilot/worktrees/${n}/`;
    if (!ctx.git || !fs.existsSync(path.join(base, '.git'))) { folder(fixed, base, prefix.slice(0, -1)); continue; }
    try { const g = ctx.git.at(base); for (const f of g.zlist(['ls-files', '-z', '--modified', '--others', '--exclude-standard']).map(toPosix)) add(fixed, `${prefix}${f}`, path.join(base, f)); ignoredOf(g, base, prefix, fixed); } catch { folder(fixed, base, prefix.slice(0, -1)); }
  }
  // DevPilot's state as a whole. While the extension runs DevPilot holds the state lock, so any change is the extension's.
  const journal = readOr(ctx.store.journalFile, Buffer.alloc(0)); const snapshot = readOr(ctx.store.snapshotFile, null);
  let state; try { state = ctx.store.load().state; } catch (e) { state = { error: clip(e.message, 200) }; }
  return { fixed, ignored, over, journal: `${journal.length} bytes, ${sha256(journal)}`, snapshot: snapshot ? sha256(snapshot) : null, state };
}

const STATE_FILES = ['.devpilot/state/journal.jsonl', '.devpilot/state/snapshot.json'];
const isState = (name) => name.startsWith('state: ') || STATE_FILES.includes(name);
const statusOf = (v) => (v && typeof v === 'object' ? [v.kind, v.status].filter((s) => typeof s === 'string').join(', ') : '');

/**
 * DevPilot's records that differ between two readings of the state, named for the user ("state: approvals/A-3 from
 * pending to approved"), with what they were and became, so that they can be put back.
 */
function stateChanges(before, after) {
  if (after.error && !before.error) return { names: [`state: DevPilot's state cannot be read any more (${after.error})`], records: [] };
  const names = []; const records = [];
  for (const c of uniq([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[c]; const b = after[c];
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') { if (JSON.stringify(a) !== JSON.stringify(b)) names.push(`state: ${c} changed`); continue; }
    for (const k of uniq([...Object.keys(a), ...Object.keys(b)]).sort()) {
      const was = a[k]; const now = b[k]; if (JSON.stringify(was) === JSON.stringify(now)) continue;
      records.push({ c, k, was, now });
      if (was === undefined) names.push(`state: ${c}/${k} added${statusOf(now) ? ` (${statusOf(now)})` : ''}`);
      else if (now === undefined) names.push(`state: ${c}/${k} removed`);
      else if (was?.status !== now?.status && typeof now?.status === 'string') names.push(`state: ${c}/${k} from ${was?.status ?? 'no status'} to ${now.status}`);
      else names.push(`state: ${c}/${k} changed`);
    }
  }
  return { names, records };
}

/** What changed in the protected places between two readings: `outside` is not allowed, `allowed` is in "write". */
function protectedChanges(before, after, write) {
  const diff = (a, b) => [...b].filter(([f, h]) => a.get(f) !== h).map(([f]) => f).concat([...a.keys()].filter((f) => !b.has(f)));
  const loose = diff(before.ignored, after.ignored); const free = (f) => matchesAny(f, write) && !matchesAny(f, PROTECTED);
  const outside = [...diff(before.fixed, after.fixed), ...loose.filter((f) => !free(f))];
  if (after.over) outside.push(`(more than ${WATCH_FILES} files in .devpilot, .claude, .git and the ignored files, which cannot all be compared)`);
  if (after.journal !== before.journal) outside.push(STATE_FILES[0]);
  if (after.snapshot !== before.snapshot) outside.push(STATE_FILES[1]);
  const state = stateChanges(before.state, after.state);
  return { outside: uniq([...state.names, ...outside]), allowed: loose.filter(free), records: state.records };
}

// The extension's command runs under a small supervising Node process. On the time limit it stops the whole process tree
// (taskkill /T on Windows, the process group elsewhere) and ends after a grace period even if a process it could not stop
// still holds the output, so the wait never goes past the limit by more than that period. While the command runs, it
// renews the time of DevPilot's state lock, so that a waiting process does not take the lock as abandoned.
const SUPERVISOR = `
const { spawn, spawnSync } = require('node:child_process'); const { createHash } = require('node:crypto'); const fs = require('node:fs');
const s = JSON.parse(fs.readFileSync(0, 'utf8')); const win = process.platform === 'win32';
let out = ''; const hash = createHash('sha256'); let timedOut = false; let done = false; let exit = null;
const renew = s.lock ? setInterval(() => { try { if (JSON.parse(fs.readFileSync(s.lock.file, 'utf8')).token === s.lock.token) { const t = new Date(); fs.utimesSync(s.lock.file, t, t); } } catch {} }, s.lock.every) : null;
const child = spawn(s.file, s.args, { cwd: s.cwd, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: s.verbatim, detached: !win });
const add = (b) => { hash.update(b); if (out.length < s.keep) out += b.toString('utf8'); };
child.stdout.on('data', add); child.stderr.on('data', add);
const stop = () => { if (!child.pid) return; if (win) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } } };
const finish = (x) => { if (done) return; done = true; clearTimeout(timer); clearInterval(renew); if (!win && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } process.stdout.write(JSON.stringify({ ...x, timedOut, output: out, outputHash: hash.digest('hex') }), () => process.exit(0)); };
const timer = setTimeout(() => { timedOut = true; stop(); setTimeout(() => finish({ status: null, signal: 'SIGKILL', left: true }), s.grace); }, s.timeout);
child.on('error', (e) => finish({ status: null, error: e.message }));
child.on('exit', (code, signal) => { exit = { status: code, signal }; if (!timedOut) { clearTimeout(timer); setTimeout(() => finish({ ...exit, left: true }), Math.min(3000, s.grace)); } });
child.on('close', (code, signal) => { if (!timedOut) finish({ status: code, signal }); else finish({ status: null, signal: 'SIGKILL' }); });
`;

// DevPilot's records an extension changed, by run record: what they were before the run and what it left. Kept beside
// the run record, not in it, so that the run records in the state stay small.
const FORGED = new WeakMap();
// How often the supervisor renews the state lock's time: well within LOCK_STALE_MS of the store (30 seconds).
const LOCK_RENEW = 10_000;

/**
 * Runs one command of an extension under its permissions. Returns the run record; never throws for the command's own
 * failure. DevPilot's state lock is held from before the first reading of the protected places to after the second, so
 * that no DevPilot process changes the state meanwhile: a DevPilot command or hook that changes state waits for it, and
 * stops with "State is locked" after its wait. A change to the state in that time is therefore the extension's.
 */
function runCommand(ctx, x, command, opts) {
  return withLock(ctx.store.lockFile, () => runLocked(ctx, x, command, opts), { timeoutMs: ctx.store.lockWaitMs });
}

function runLocked(ctx, x, command, { step, inputs = {}, timeoutMs = TIMEOUT }) {
  const env = Object.fromEntries(PASS_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  Object.assign(env, { DEVPILOT_EXTENSION: x.id, DEVPILOT_EXTENSION_DIR: x.dir, DEVPILOT_EXTENSION_STEP: step, DEVPILOT_STATE_ACCESS: x.manifest.permissions.state, NO_COLOR: '1' });
  for (const [k, v] of Object.entries(inputs)) env[`DEVPILOT_INPUT_${k.toUpperCase()}`] = String(v);
  const guard = protectedState(ctx);
  if (guard.over) fail('TOO_MANY_FILES', `Extension ${x.id} was not started: .devpilot, .claude, .git and the ignored files hold more than ${WATCH_FILES} files, so a change to them could not be seen. Remove what is not needed there (ignored build files outside an ignored folder, or files in .claude) and run it again. Evidence logs and the files inside an ignored folder do not count.`);
  let token = null; try { token = JSON.parse(fs.readFileSync(ctx.store.lockFile, 'utf8')).token; } catch { /* the lock was just taken; without its token the supervisor does not renew it */ }
  const before = workingState(ctx); const cmd = resolveCommand(command); const started = Date.now();
  const spec = { file: cmd.file, args: cmd.args, verbatim: !!cmd.verbatim, cwd: ctx.root, timeout: timeoutMs, grace: GRACE, keep: 200_000, lock: token ? { file: ctx.store.lockFile, token, every: LOCK_RENEW } : null };
  const sup = spawnSync(process.execPath, ['-e', SUPERVISOR], { cwd: ctx.root, env, input: JSON.stringify(spec), encoding: 'utf8', timeout: timeoutMs + GRACE + 30_000, windowsHide: true, maxBuffer: 8_000_000 });
  let r; try { r = JSON.parse(sup.stdout); } catch { const o = `${sup.stdout ?? ''}${sup.stderr ?? ''}`; r = { status: null, error: sup.error ? sup.error.message : `its supervising process ended without a result (${sup.status ?? sup.signal})`, output: o, outputHash: sha256(o) }; }
  const after = workingState(ctx); const changed = [...after].filter(([f, h]) => before.get(f) !== h).map(([f]) => f).concat([...before.keys()].filter((f) => !after.has(f)));
  const guarded = protectedChanges(guard, protectedState(ctx), x.manifest.permissions.write);
  const outside = uniq([...guarded.outside, ...changed.filter((f) => !matchesAny(f, x.manifest.permissions.write) || matchesAny(f, PROTECTED))]);
  const touched = outside.some(isState);
  const limit = `stopped at its time limit of ${Math.round(timeoutMs / 100) / 10} seconds${r.left ? '; a process it started may still run' : ', with every process it started'}`;
  const error = r.timedOut ? limit : r.error ? clip(r.error, 200) : r.status !== 0 ? `exit code ${r.status ?? r.signal}` : touched ? "changed DevPilot's state" : outside.length ? 'changed files outside its write permission' : null;
  const run = { step, ok: !r.timedOut && r.status === 0 && !outside.length, exitCode: r.status ?? null, timedOut: !!r.timedOut, error, ...(r.left && !r.timedOut ? { note: 'It left a process running that still held its output' } : {}), ...(touched ? { protectedState: true } : {}), changed: uniq([...guarded.outside, ...changed, ...guarded.allowed]).slice(0, 50), outside: outside.slice(0, 50), outputHash: r.outputHash, output: clip(redact(r.output ?? ''), 2000), ms: Date.now() - started, at: nowIso(ctx.now()) };
  if (guarded.records.length) FORGED.set(run, guarded.records);
  return run;
}
const runStep = (ctx, x, step, opts = {}) => (x.manifest.lifecycle?.[step] ? runCommand(ctx, x, x.manifest.lifecycle[step], { step, ...opts }) : null);

/**
 * Puts back DevPilot's records that a run changed, as they were before it. A record changed again since the run (after
 * the lock was released) is left as it is. Returns the names put back and the names left.
 */
function putBack(d, run) {
  const back = []; const left = [];
  for (const { c, k, was, now } of FORGED.get(run) ?? []) {
    const name = `${c}/${k}`;
    if (!d[c] || typeof d[c] !== 'object' || JSON.stringify(d[c][k]) !== JSON.stringify(now)) { left.push(name); continue; }
    if (was === undefined) delete d[c][k]; else d[c][k] = clone(was);
    back.push(name);
  }
  return { back, left };
}

/** The reason a violation disables the extension, and its journal entry: what changed, and what was put back. */
function violationOf(id, run, { back, left }) {
  const where = run.step === 'run' ? '' : ` in its ${run.step} step`;
  const state = run.outside.filter(isState); const other = run.outside.filter((o) => !isState(o));
  const reason = `it changed ${run.outside.slice(0, 5).join(', ')}${where} outside its write permission${state.length ? ", DevPilot's state included" : ''}`;
  if (!state.length) return { reason, event: { summary: `Extension ${id} changed files outside its permission${where} (${run.outside.slice(0, 5).join(', ')}) and is disabled. Its approval is withdrawn. Check those changes`, violation: 'write-permission', changes: run.outside } };
  const summary = [`Extension ${id} changed DevPilot's state while it ran${where}: ${state.slice(0, 8).join('; ')}.`, other.length ? `It also changed ${other.slice(0, 5).join(', ')}.` : '', 'It is disabled and its approval is withdrawn.', back.length ? `DevPilot put back its records as they were before the run (${back.slice(0, 8).join(', ')}); the entries the extension wrote stay in the journal.` : '', left.length ? `Changed again since, and left as they are: ${left.slice(0, 5).join(', ')}.` : '', 'Check those changes'].filter(Boolean).join(' ');
  return { reason, event: { summary, violation: 'protected-state', changes: run.outside, ...(back.length ? { restored: back } : {}) } };
}

/** Records a step that changed what it may not: its records put back, the extension disabled and its approval withdrawn. */
function recordViolation(d, emit, id, run, approval) {
  const v = violationOf(id, run, putBack(d, run));
  const rec = ((d.meta.extensions ??= {})[id] ??= {});
  Object.assign(rec, { status: 'disabled', reason: v.reason, revoked: uniq([...(rec.revoked ?? []), approval, rec.approval].filter(Boolean)), at: run.at });
  emit('extension.violation', v.event);
  return rec;
}

/** A state transaction after a step. When the step changed DevPilot's state so that it cannot be written, says so plainly. */
function afterStep(ctx, id, runs, fn) {
  try { return ctx.store.transact(fn); } catch (e) {
    const bad = runs.find((r) => r?.protectedState); if (!bad) throw e;
    return fail('STATE_CHANGED', `Extension ${id} changed DevPilot's state while it ran (${bad.outside.filter(isState).slice(0, 5).join('; ')}), and the state cannot be written any more, so the extension could not be disabled: ${clip(e.message, 300)} Do not run it again. Check the state with: devpilot doctor`);
  }
}

/**
 * Runs an enabled extension's entry command with named inputs. A disabled or changed extension is refused before
 * anything starts. A run that changed files outside its write permission disables the extension and withdraws its
 * approval, so only a new typed approval enables it again.
 */
export function runExtension(ctx, id, inputs = {}, { timeoutMs = TIMEOUT } = {}) {
  const x = ctx.store.transact((d, emit) => { disableChanged(ctx, d, emit); return listExtensions(ctx, d).find((e) => e.id === id); });
  if (!x) fail('UNKNOWN_EXTENSION', `There is no extension ${id}.`);
  if (!x.enabled) fail('EXTENSION_DISABLED', `Extension ${id} is disabled: ${x.why}`);
  if (!x.manifest.entry?.command) fail('NOT_RUNNABLE', `Extension ${id} is a ${x.manifest.kind}; it has no command to run.`);
  const known = new Set(x.manifest.inputs.map((i) => i.name));
  for (const k of Object.keys(inputs)) if (!known.has(k)) fail('BAD_INPUT', `Extension ${id} has no input "${k}". Its inputs: ${[...known].join(', ') || 'none'}.`);
  for (const i of x.manifest.inputs) if (i.required && inputs[i.name] === undefined) fail('BAD_INPUT', `Extension ${id} needs the input "${i.name}": --input ${i.name}=<value>`);
  const run = runCommand(ctx, x, x.manifest.entry.command, { step: 'run', inputs, timeoutMs });
  afterStep(ctx, id, [run], (d, emit) => {
    // The approval that enabled it, as read before the run: the extension may have changed its own record meanwhile.
    if (run.outside.length) { const rec = recordViolation(d, emit, id, run, x.approval); rec.runs = [...(rec.runs ?? []), run].slice(-RUNS_KEPT); return; }
    const rec = d.meta.extensions[id]; rec.runs = [...(rec.runs ?? []), run].slice(-RUNS_KEPT);
    emit('extension.ran', { summary: `Extension ${id} ran: ${run.ok ? 'ok' : run.error}` });
  });
  return run;
}

/** Template files of enabled template extensions, for templates.mjs. */
export const templateFiles = (ctx) => listExtensions(ctx).filter((x) => x.enabled && x.manifest.kind === 'template').map((x) => ({ file: path.join(x.dir, x.manifest.entry.file), source: `extension ${x.id}` }));

export const extensionText = (list) => (list.length ? list.map((x) => `${x.id.padEnd(20)} ${x.enabled ? 'enabled ' : 'disabled'} ${x.manifest ? `${x.manifest.kind} ${x.manifest.version}` : ''}${x.enabled ? '' : ` (${x.why})`}${x.errors.map((e) => `\n    - ${e}`).join('')}`).join('\n') : 'No extensions in .devpilot/extensions.');
