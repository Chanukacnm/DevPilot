// Local extensions (experimental). An extension is a folder in .devpilot/extensions/<id> with a manifest,
// extension.json, in the form of schemas/extension.schema.json: what it is (a generator, a review, test or security
// tool, a Git provider, a deployment adapter, a skill, an agent or a template), its capabilities, permissions, inputs,
// outputs and lifecycle commands.
//
// An extension stays disabled until the user types an approval of its hash, which covers the manifest and every file in
// its folder. A command may run only scripts and programs inside that folder, so the hash covers what runs. When any of
// them changes, it is disabled again until the new hash is approved. A disabled extension never runs: DevPilot starts its
// commands only from "devpilot extension run" and its lifecycle steps, and only while enabled. It gets no credentials:
// its environment is reduced to what a program needs to start. A change outside its "write" permission, or to Git, to
// DevPilot's records, to .claude or to an ignored file such as .env, fails the run, disables it and withdraws its
// approval. What DevPilot cannot prevent (reading, the network, a change made after the run) is said in
// docs/extensions.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clip, fail, hashOf, matchesAny, nowIso, redact, sha256, toPosix, uniq } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { requestApproval } from './approvals.mjs';
import { byUser } from './policy.mjs';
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
// The protected places are compared file by file. Beyond these limits a run is not started, because a change could not
// be seen. Files up to HASH_FILE bytes are hashed while HASH_TOTAL lasts; larger ones are compared by size and time.
const WATCH_FILES = 20_000; const HASH_FILE = 1_000_000; const HASH_TOTAL = 100_000_000;
// Folders of .devpilot that are not compared: worker checkouts (each a Git worktree of its own, often large), temporary
// files and hook logs, which DevPilot writes while other work runs. The state folder is checked through its journal.
const DEVPILOT_SKIP = new Set(['worktrees', 'tmp', 'logs', 'state']);
// A file a command runs: a script or a program. Such an argument must lie inside the extension's folder.
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py[wz]?|rb|pl|php|sh|bash|zsh|fish|ps1|psm1|cmd|bat|exe|com|jar|lua|r)$/i;

const newer = (want, have) => { const a = want.split('.').map(Number); const b = have.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); } return false; };
const within = (base, p) => { const r = path.relative(base, p); return !r.startsWith('..') && !path.isAbsolute(r); };

/** The files of an extension's folder with their hashes, bounded. */
function folderHashes(dir) {
  const out = {}; let n = 0; let bytes = 0; const errors = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) { const p = path.join(d, e.name); if (e.isSymbolicLink()) { errors.push(`${toPosix(path.relative(dir, p))}: links are not allowed in an extension`); continue; } if (e.isDirectory()) { walk(p); continue; } if (++n > MAX_FILES) { errors.push(`more than ${MAX_FILES} files`); return; } const buf = fs.readFileSync(p); bytes += buf.length; if (bytes > MAX_BYTES) { errors.push(`more than ${MAX_BYTES} bytes`); return; } out[toPosix(path.relative(dir, p))] = sha256(buf); } };
  walk(dir); return { files: out, errors };
}

/**
 * Arguments of a command that name a script or a program outside the extension's folder. The approval's hash covers only
 * the folder, so such a file could be changed afterwards without disabling the extension. A program found on the PATH
 * ("node") or installed outside the project is the user's own tool and is allowed as the first word.
 */
function outsideCode(root, dir, command) {
  return command.filter((a, i) => {
    const s = String(a); if (s.startsWith('-') && !s.includes('=')) return false;
    const v = s.startsWith('-') ? s.slice(s.indexOf('=') + 1) : s; const named = /[\\/]/.test(v);
    if (i === 0 ? !named : !CODE_FILE.test(v)) return false;
    const p = path.resolve(root, v); if (within(dir, p)) return false;
    return i > 0 || within(root, p);
  });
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
    for (const [where, c] of commands) for (const a of outsideCode(root, dir, c)) out.errors.push(`${where}: "${a}" is a script or program outside the extension's folder, so its approval would not cover it. Move it into .devpilot/extensions/${id}`);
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
  `Declares: may change ${p.write.join(', ') || 'no project files'}; reads ${p.read?.length ? p.read.join(', ') : 'nothing named'}; DevPilot state: ${p.state}; no network, no credentials`,
  'Enforced by DevPilot: it starts only while this exact version is approved, gets no credentials from the environment, and a change outside its write permission, or to .git, .devpilot, .claude or ignored files such as .env, fails the run, disables it and withdraws this approval. The change itself is not undone',
  'Not enforced: what it reads and whether it uses the network, which are only declarations; a change made by a process it leaves running after the run; files outside the project. Review its code before approving',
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
  // The steps run outside the state's lock, so a slow step does not stop other work. The hash is checked again afterwards.
  const steps = [];
  for (const st of [...(pre.first ? ['install'] : []), 'enable']) { const r = runStep(ctx, pre.x, st, { timeoutMs }); if (r) steps.push(r); if (r && !r.ok) break; }
  return ctx.store.transact((d, emit) => {
    const now = listExtensions(ctx, d).find((e) => e.id === id); const failed = steps.find((st) => !st.ok); const rec = d.meta.extensions?.[id]; const broke = steps.some((st) => st.outside.length);
    if (now?.hash !== pre.x.hash && !broke) fail('CHANGED', `Extension ${id} changed while it was being enabled. Approve the new version: ${enableNext(id)}`);
    (d.meta.extensions ??= {})[id] = { ...(rec ?? {}), status: failed ? 'disabled' : 'enabled', reason: failed ? `its ${failed.step} step failed: ${failed.error}` : null, hash: pre.x.hash, approval: pre.ok.id, installed: failed?.step === 'install' ? rec?.installed ?? null : pre.x.hash, at: nowIso(ctx.now()), runs: [...(rec?.runs ?? []), ...steps].slice(-RUNS_KEPT), ...(broke ? { revoked: uniq([...(rec?.revoked ?? []), pre.ok.id]) } : {}) };
    if (broke) emit('extension.violation', { summary: `Extension ${id} changed ${failed.outside.slice(0, 5).join(', ')} in its ${failed.step} step, outside its permission. It stays disabled and needs a new approval. Check those changes` });
    else emit(failed ? 'extension.disabled' : 'extension.enabled', { summary: failed ? `Extension ${id} stays disabled: its ${failed.step} step failed` : `Extension ${id} ${pre.x.manifest.version} is enabled, approved by the user in ${pre.ok.id}` });
    return { enabled: !failed, extension: pre.x, steps };
  });
}

/** Disables or removes an extension. Its disable or remove step runs only when it was enabled and is still the approved version. */
export function disableExtension(ctx, id, { remove = false, timeoutMs = TIMEOUT } = {}) {
  const x = listExtensions(ctx).find((e) => e.id === id); const known = ctx.state.meta.extensions?.[id];
  if (!x && !known) fail('UNKNOWN_EXTENSION', `There is no extension ${id}.`);
  const step = x?.enabled ? runStep(ctx, x, remove ? 'remove' : 'disable', { timeoutMs }) : null;
  return ctx.store.transact((d, emit) => {
    const rec = d.meta.extensions?.[id]; const broke = !!step?.outside.length;
    (d.meta.extensions ??= {})[id] = { ...(rec ?? {}), status: remove ? 'removed' : 'disabled', reason: remove ? 'removed by the user' : 'disabled by the user', at: nowIso(ctx.now()), runs: [...(rec?.runs ?? []), ...(step ? [step] : [])].slice(-RUNS_KEPT), ...(broke ? { revoked: uniq([...(rec?.revoked ?? []), rec?.approval].filter(Boolean)) } : {}) };
    if (broke) emit('extension.violation', { summary: `Extension ${id} changed ${step.outside.slice(0, 5).join(', ')} in its ${step.step} step, outside its permission. Its approval is withdrawn. Check those changes` });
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

/**
 * The places no extension may change, each file with a fingerprint: Git's HEAD, refs, configuration, hooks and info
 * files, DevPilot's records, .claude and the ignored files that exist (such as .env), none of which the working-tree
 * listing shows. Bounded: `over` says that there were more files than can be compared.
 */
function protectedState(ctx, journalUpTo = null) {
  const files = new Map(); let left = WATCH_FILES; let budget = HASH_TOTAL; let over = false;
  const sign = (p) => {
    let st; try { st = fs.lstatSync(p); } catch { return null; }
    if (st.isSymbolicLink()) { try { return `link to ${fs.readlinkSync(p)}`; } catch { return 'link'; } }
    if (st.size <= HASH_FILE && st.size <= budget) { budget -= st.size; try { return sha256(fs.readFileSync(p)); } catch { return 'unreadable'; } }
    return `${st.size} bytes, modified ${st.mtimeMs}`;
  };
  const add = (name, p) => { if (over) return; if (--left < 0) { over = true; return; } const h = sign(p); if (h !== null) files.set(name, h); };
  const walk = (abs, name, skip = () => false) => { let list; try { list = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; } for (const e of list) { if (over) return; const n = `${name}/${e.name}`; if (skip(e.name)) continue; if (e.isDirectory()) walk(path.join(abs, e.name), n); else add(n, path.join(abs, e.name)); } };
  walk(path.join(ctx.root, '.devpilot'), '.devpilot', (n) => DEVPILOT_SKIP.has(n));
  walk(path.join(ctx.root, '.claude'), '.claude');
  if (ctx.git?.isRepo()) {
    const dir = path.resolve(ctx.root, ctx.git.try(['rev-parse', '--git-dir']) ?? '.git'); const common = path.resolve(ctx.root, ctx.git.try(['rev-parse', '--git-common-dir']) ?? '.git');
    add('.git/HEAD', path.join(dir, 'HEAD')); add('.git/config', path.join(common, 'config')); add('.git/packed-refs', path.join(common, 'packed-refs'));
    walk(path.join(common, 'hooks'), '.git/hooks'); walk(path.join(common, 'info'), '.git/info');
    // Every branch, tag and stash: an extension that commits what it changed leaves a clean working tree, but moves a ref.
    for (const line of (ctx.git.try(['for-each-ref', '--format=%(objectname) %(refname)']) ?? '').split('\n').filter(Boolean)) { if (--left < 0) { over = true; break; } const i = line.indexOf(' '); files.set(`.git/${line.slice(i + 1)}`, line.slice(0, i)); }
    // Ignored files are not in the working-tree listing. A folder that is ignored as a whole (node_modules) is not entered.
    for (const f of ctx.git.zlist(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).map(toPosix)) if (!f.endsWith('/') && !/^\.(?:devpilot|claude)\//.test(f)) add(f, path.join(ctx.root, f));
  } else {
    for (const f of fs.readdirSync(ctx.root)) if (/^\.env(?:$|\.)/.test(f)) add(f, path.join(ctx.root, f));
  }
  // The state journal grows while other work runs, so only what was there before must stay as it was. The snapshot
  // changes only together with the journal; a snapshot changed alone was written by somebody else.
  const journal = (() => { try { return fs.readFileSync(ctx.store.journalFile); } catch { return Buffer.alloc(0); } })();
  const snapshot = (() => { try { return sha256(fs.readFileSync(ctx.store.snapshotFile)); } catch { return null; } })();
  return { files, over, journal: { size: journal.length, hash: sha256(journal.subarray(0, journalUpTo ?? journal.length)) }, snapshot };
}

/** What changed in the protected places between two readings. */
function protectedChanges(ctx, before, after) {
  const out = [...after.files].filter(([f, h]) => before.files.get(f) !== h).map(([f]) => f).concat([...before.files.keys()].filter((f) => !after.files.has(f)));
  if (after.over) out.push(`(more than ${WATCH_FILES} files in .devpilot, .claude, .git and the ignored files, which cannot all be compared)`);
  if (after.journal.size < before.journal.size || after.journal.hash !== before.journal.hash) out.push('.devpilot/state/journal.jsonl');
  else if (after.journal.size === before.journal.size) { if (after.snapshot !== before.snapshot) out.push('.devpilot/state/snapshot.json'); }
  // The journal grew: DevPilot's own entries keep the hash chain, and the snapshot agrees with them.
  else if (ctx.store.verify().problems.some((p) => !p.startsWith('The last entry was cut off'))) out.push('.devpilot/state/snapshot.json');
  return uniq(out);
}

// The extension's command runs under a small supervising Node process. On the time limit it stops the whole process tree
// (taskkill /T on Windows, the process group elsewhere) and ends after a grace period even if a process it could not stop
// still holds the output, so the wait never goes past the limit by more than that period.
const SUPERVISOR = `
const { spawn, spawnSync } = require('node:child_process'); const { createHash } = require('node:crypto');
const s = JSON.parse(require('node:fs').readFileSync(0, 'utf8')); const win = process.platform === 'win32';
let out = ''; const hash = createHash('sha256'); let timedOut = false; let done = false; let exit = null;
const child = spawn(s.file, s.args, { cwd: s.cwd, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: s.verbatim, detached: !win });
const add = (b) => { hash.update(b); if (out.length < s.keep) out += b.toString('utf8'); };
child.stdout.on('data', add); child.stderr.on('data', add);
const stop = () => { if (!child.pid) return; if (win) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } } };
const finish = (x) => { if (done) return; done = true; clearTimeout(timer); if (!win && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } process.stdout.write(JSON.stringify({ ...x, timedOut, output: out, outputHash: hash.digest('hex') }), () => process.exit(0)); };
const timer = setTimeout(() => { timedOut = true; stop(); setTimeout(() => finish({ status: null, signal: 'SIGKILL', left: true }), s.grace); }, s.timeout);
child.on('error', (e) => finish({ status: null, error: e.message }));
child.on('exit', (code, signal) => { exit = { status: code, signal }; if (!timedOut) { clearTimeout(timer); setTimeout(() => finish({ ...exit, left: true }), Math.min(3000, s.grace)); } });
child.on('close', (code, signal) => { if (!timedOut) finish({ status: code, signal }); else finish({ status: null, signal: 'SIGKILL' }); });
`;

/** Runs one command of an extension under its permissions. Returns the run record; never throws for the command's own failure. */
function runCommand(ctx, x, command, { step, inputs = {}, timeoutMs = TIMEOUT }) {
  const env = Object.fromEntries(PASS_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  Object.assign(env, { DEVPILOT_EXTENSION: x.id, DEVPILOT_EXTENSION_DIR: x.dir, DEVPILOT_EXTENSION_STEP: step, DEVPILOT_STATE_ACCESS: x.manifest.permissions.state, NO_COLOR: '1' });
  for (const [k, v] of Object.entries(inputs)) env[`DEVPILOT_INPUT_${k.toUpperCase()}`] = String(v);
  const guard = protectedState(ctx);
  if (guard.over) fail('TOO_MANY_FILES', `Extension ${x.id} was not started: .devpilot, .claude, .git and the ignored files hold more than ${WATCH_FILES} files, so a change to them could not be seen. Remove what is not needed there (old evidence, logs or ignored build files outside an ignored folder) and run it again.`);
  const before = workingState(ctx); const cmd = resolveCommand(command); const started = Date.now();
  const spec = { file: cmd.file, args: cmd.args, verbatim: !!cmd.verbatim, cwd: ctx.root, timeout: timeoutMs, grace: GRACE, keep: 200_000 };
  const sup = spawnSync(process.execPath, ['-e', SUPERVISOR], { cwd: ctx.root, env, input: JSON.stringify(spec), encoding: 'utf8', timeout: timeoutMs + GRACE + 30_000, windowsHide: true, maxBuffer: 8_000_000 });
  let r; try { r = JSON.parse(sup.stdout); } catch { const o = `${sup.stdout ?? ''}${sup.stderr ?? ''}`; r = { status: null, error: sup.error ? sup.error.message : `its supervising process ended without a result (${sup.status ?? sup.signal})`, output: o, outputHash: sha256(o) }; }
  const after = workingState(ctx); const changed = [...after].filter(([f, h]) => before.get(f) !== h).map(([f]) => f).concat([...before.keys()].filter((f) => !after.has(f)));
  const guarded = protectedChanges(ctx, guard, protectedState(ctx, guard.journal.size));
  const outside = uniq([...guarded, ...changed.filter((f) => !matchesAny(f, x.manifest.permissions.write) || matchesAny(f, PROTECTED))]);
  const limit = `stopped at its time limit of ${Math.round(timeoutMs / 100) / 10} seconds${r.left ? '; a process it started may still run' : ', with every process it started'}`;
  const error = r.timedOut ? limit : r.error ? clip(r.error, 200) : r.status !== 0 ? `exit code ${r.status ?? r.signal}` : outside.length ? 'changed files outside its write permission' : null;
  return { step, ok: !r.timedOut && r.status === 0 && !outside.length, exitCode: r.status ?? null, timedOut: !!r.timedOut, error, ...(r.left && !r.timedOut ? { note: 'It left a process running that still held its output' } : {}), changed: uniq([...changed, ...guarded]).slice(0, 50), outside: outside.slice(0, 50), outputHash: r.outputHash, output: clip(redact(r.output ?? ''), 2000), ms: Date.now() - started, at: nowIso(ctx.now()) };
}
const runStep = (ctx, x, step, opts = {}) => (x.manifest.lifecycle?.[step] ? runCommand(ctx, x, x.manifest.lifecycle[step], { step, ...opts }) : null);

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
  ctx.store.transact((d, emit) => {
    const rec = d.meta.extensions[id]; rec.runs = [...(rec.runs ?? []), run].slice(-RUNS_KEPT);
    if (run.outside.length) { Object.assign(rec, { status: 'disabled', reason: `it changed ${run.outside.slice(0, 5).join(', ')} outside its write permission`, revoked: uniq([...(rec.revoked ?? []), rec.approval].filter(Boolean)), at: run.at }); emit('extension.violation', { summary: `Extension ${id} changed files outside its permission (${run.outside.slice(0, 5).join(', ')}) and is disabled. Its approval is withdrawn. Check those changes` }); }
    else emit('extension.ran', { summary: `Extension ${id} ran: ${run.ok ? 'ok' : run.error}` });
  });
  return run;
}

/** Template files of enabled template extensions, for templates.mjs. */
export const templateFiles = (ctx) => listExtensions(ctx).filter((x) => x.enabled && x.manifest.kind === 'template').map((x) => ({ file: path.join(x.dir, x.manifest.entry.file), source: `extension ${x.id}` }));

export const extensionText = (list) => (list.length ? list.map((x) => `${x.id.padEnd(20)} ${x.enabled ? 'enabled ' : 'disabled'} ${x.manifest ? `${x.manifest.kind} ${x.manifest.version}` : ''}${x.enabled ? '' : ` (${x.why})`}${x.errors.map((e) => `\n    - ${e}`).join('')}`).join('\n') : 'No extensions in .devpilot/extensions.');
