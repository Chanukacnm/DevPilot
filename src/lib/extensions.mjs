// Local extensions (experimental). An extension is a folder in .devpilot/extensions/<id> with a manifest,
// extension.json, in the form of schemas/extension.schema.json: what it is (a generator, a review, test or security
// tool, a Git provider, a deployment adapter, a skill, an agent or a template), its capabilities, permissions, inputs,
// outputs and lifecycle commands.
//
// An extension stays disabled until the user types an approval of its hash, which covers the manifest and every file in
// its folder. When any of them changes, it is disabled again until the new hash is approved. A disabled extension never
// runs: DevPilot starts its commands only from "devpilot extension run" and its lifecycle steps, and only while enabled.
// It gets no network permission and no credentials: its environment is reduced to what a program needs to start, and a
// change to a project file outside its "write" permission disables it. What DevPilot cannot prevent is said in
// docs/extensions.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clip, fail, hashOf, matchesAny, nowIso, redact, sha256, toPosix } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { requestApproval } from './approvals.mjs';
import { byUser } from './policy.mjs';
import { resolveCommand } from './testing.mjs';

export const extensionsDir = (root) => path.join(root, '.devpilot', 'extensions');
const PLUGIN_VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8')).version;
const COMMAND_KINDS = new Set(['generator', 'review-tool', 'test-tool', 'security-tool', 'git-provider', 'deployment-adapter']);
const FILE_KINDS = new Set(['skill', 'agent', 'template']);
const MAX_FILES = 200; const MAX_BYTES = 5_000_000; const MAX_EXTENSIONS = 50; const RUNS_KEPT = 20; const TIMEOUT = 600_000;
// Only what a program needs to start. No tokens, no keys, no proxy settings and no DevPilot settings are passed on.
const PASS_ENV = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'TZ'];
const PROTECTED = ['.git/**', '.devpilot/**', '.claude/**', '.env', '.env.*', '**/.env', '**/.env.*'];

const newer = (want, have) => { const a = want.split('.').map(Number); const b = have.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); } return false; };

/** The files of an extension's folder with their hashes, bounded. */
function folderHashes(dir) {
  const out = {}; let n = 0; let bytes = 0; const errors = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) { const p = path.join(d, e.name); if (e.isSymbolicLink()) { errors.push(`${toPosix(path.relative(dir, p))}: links are not allowed in an extension`); continue; } if (e.isDirectory()) { walk(p); continue; } if (++n > MAX_FILES) { errors.push(`more than ${MAX_FILES} files`); return; } const buf = fs.readFileSync(p); bytes += buf.length; if (bytes > MAX_BYTES) { errors.push(`more than ${MAX_BYTES} bytes`); return; } out[toPosix(path.relative(dir, p))] = sha256(buf); } };
  walk(dir); return { files: out, errors };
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
  }
  if (!out.errors.length) { out.manifest = m; out.hash = hashOf({ manifest: m, files }); }
  return out;
}

/** Every extension in the project, with its state: enabled only while the user's approval matches its current hash. */
export function listExtensions(ctx, d = ctx.state) {
  const dir = extensionsDir(ctx.root); const found = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort().slice(0, MAX_EXTENSIONS) : [];
  return found.map((name) => { const x = readExtension(path.join(dir, name)); return { ...x, ...stateOf(d, x) }; });
}

/** The approval that enables this hash, if the user gave it. */
const approvalOf = (d, x) => Object.values(d.approvals).find((a) => a.kind === 'extension' && a.decision === x.id && a.binding === x.hash && byUser(a)) ?? null;
function stateOf(d, x) {
  const rec = d.meta.extensions?.[x.id] ?? null; const ok = !x.errors.length && x.hash && rec?.status === 'enabled' && rec.hash === x.hash && approvalOf(d, x);
  const why = x.errors.length ? 'its manifest has problems' : !rec || rec.status === 'removed' ? 'not approved' : rec.status === 'disabled' ? rec.reason ?? 'disabled' : rec.hash !== x.hash ? 'it changed after it was approved' : !approvalOf(d, x) ? 'its approval is missing' : '';
  return { enabled: !!ok, why: ok ? '' : why, record: rec };
}

/** Disables every enabled extension whose files changed since the approval. Returns the IDs it disabled. */
export function disableChanged(ctx, d, emit) {
  const out = [];
  for (const x of listExtensions(ctx, d)) { const rec = x.record; if (rec?.status !== 'enabled' || x.enabled) continue; Object.assign(rec, { status: 'disabled', reason: x.errors.length ? 'its manifest has problems' : 'it changed after it was approved', at: nowIso(ctx.now()) }); out.push(x.id); emit('extension.disabled', { summary: `Extension ${x.id} is disabled: ${rec.reason}. It runs again only after the user approves the new version` }); }
  return out;
}

const detailsOf = (x) => { const m = x.manifest; const p = m.permissions; return [`${m.name} ${m.version} (${m.kind}): ${m.capabilities.join('; ')}`, `May change: ${p.write.join(', ') || 'no project files'}${p.read?.length ? `. Reads: ${p.read.join(', ')}` : ''}. DevPilot state: ${p.state}. No network, no credentials`, ...(m.entry?.command ? [`Runs: ${m.entry.command.join(' ')}`] : []), ...Object.entries(m.lifecycle ?? {}).map(([k, c]) => `At ${k}: ${c.join(' ')}`), `Hash ${x.hash.slice(0, 16)}: the manifest and every file of .devpilot/extensions/${x.id}. A change disables it again`, 'Only a typed answer counts: approve <ID> in the chat'] };

/**
 * Enables an extension. Without the user's approval of its current hash, asks for it and changes nothing else. With it,
 * runs its install and enable steps and records it as enabled.
 */
export function enableExtension(ctx, id) {
  const pre = ctx.store.transact((d, emit) => {
    disableChanged(ctx, d, emit);
    const x = listExtensions(ctx, d).find((e) => e.id === id) ?? fail('UNKNOWN_EXTENSION', `There is no extension ${id} in .devpilot/extensions.`);
    if (x.errors.length) fail('BAD_EXTENSION', `Extension ${id} cannot be used:\n- ${x.errors.join('\n- ')}`);
    if (x.enabled) return { enabled: true, extension: x };
    const ok = approvalOf(d, x);
    if (!ok) return { enabled: false, approval: requestApproval(ctx, d, emit, { kind: 'extension', title: `Enable the extension ${id} ${x.manifest.version}`, decision: id, binding: x.hash, details: detailsOf(x) }) };
    return { x, ok, first: d.meta.extensions?.[id]?.installed !== x.hash };
  });
  if (!pre.x) return pre;
  // The steps run outside the state's lock, so a slow step does not stop other work. The hash is checked again afterwards.
  const steps = [...(pre.first ? ['install'] : []), 'enable'].map((st) => runStep(ctx, pre.x, st)).filter(Boolean);
  return ctx.store.transact((d, emit) => {
    const now = listExtensions(ctx, d).find((e) => e.id === id); if (now?.hash !== pre.x.hash) fail('CHANGED', `Extension ${id} changed while it was being enabled. Approve the new version: devpilot extension enable ${id}`);
    const failed = steps.find((st) => !st.ok); const rec = d.meta.extensions?.[id];
    (d.meta.extensions ??= {})[id] = { status: failed ? 'disabled' : 'enabled', reason: failed ? `its ${failed.step} step failed` : null, hash: pre.x.hash, approval: pre.ok.id, installed: failed?.step === 'install' ? rec?.installed ?? null : pre.x.hash, at: nowIso(ctx.now()), runs: [...(rec?.runs ?? []), ...steps].slice(-RUNS_KEPT) };
    emit(failed ? 'extension.disabled' : 'extension.enabled', { summary: failed ? `Extension ${id} stays disabled: its ${failed.step} step failed` : `Extension ${id} ${pre.x.manifest.version} is enabled, approved by the user in ${pre.ok.id}` });
    return { enabled: !failed, extension: pre.x, steps };
  });
}

/** Disables or removes an extension. Its disable or remove step runs only when it was enabled and is still the approved version. */
export function disableExtension(ctx, id, { remove = false } = {}) {
  const x = listExtensions(ctx).find((e) => e.id === id); const known = ctx.state.meta.extensions?.[id];
  if (!x && !known) fail('UNKNOWN_EXTENSION', `There is no extension ${id}.`);
  const step = x?.enabled ? runStep(ctx, x, remove ? 'remove' : 'disable') : null;
  return ctx.store.transact((d, emit) => {
    const rec = d.meta.extensions?.[id];
    (d.meta.extensions ??= {})[id] = { ...(rec ?? {}), status: remove ? 'removed' : 'disabled', reason: remove ? 'removed by the user' : 'disabled by the user', at: nowIso(ctx.now()), runs: [...(rec?.runs ?? []), ...(step ? [step] : [])].slice(-RUNS_KEPT) };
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

/** Runs one command of an extension under its permissions. Returns the run record; never throws for the command's own failure. */
function runCommand(ctx, x, command, { step, inputs = {} }) {
  const env = Object.fromEntries(PASS_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  Object.assign(env, { DEVPILOT_EXTENSION: x.id, DEVPILOT_EXTENSION_DIR: x.dir, DEVPILOT_EXTENSION_STEP: step, DEVPILOT_STATE_ACCESS: x.manifest.permissions.state, NO_COLOR: '1' });
  for (const [k, v] of Object.entries(inputs)) env[`DEVPILOT_INPUT_${k.toUpperCase()}`] = String(v);
  const before = workingState(ctx); const cmd = resolveCommand(command); const started = Date.now();
  const r = spawnSync(cmd.file, cmd.args, { cwd: ctx.root, env, encoding: 'utf8', timeout: TIMEOUT, windowsHide: true, maxBuffer: 4_000_000, windowsVerbatimArguments: !!cmd.verbatim });
  const after = workingState(ctx); const changed = [...after].filter(([f, h]) => before.get(f) !== h).map(([f]) => f).concat([...before.keys()].filter((f) => !after.has(f)));
  const outside = changed.filter((f) => !matchesAny(f, x.manifest.permissions.write) || matchesAny(f, PROTECTED));
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { step, ok: r.status === 0 && !outside.length, exitCode: r.status, error: r.error ? clip(r.error.message, 200) : r.status !== 0 ? `exit code ${r.status}` : outside.length ? 'changed files outside its write permission' : null, changed: changed.slice(0, 50), outside: outside.slice(0, 50), outputHash: sha256(output), output: clip(redact(output), 2000), ms: Date.now() - started, at: nowIso(ctx.now()) };
}
const runStep = (ctx, x, step) => (x.manifest.lifecycle?.[step] ? runCommand(ctx, x, x.manifest.lifecycle[step], { step }) : null);

/**
 * Runs an enabled extension's entry command with named inputs. A disabled or changed extension is refused before
 * anything starts. A run that changed files outside its write permission disables the extension.
 */
export function runExtension(ctx, id, inputs = {}) {
  const x = ctx.store.transact((d, emit) => { disableChanged(ctx, d, emit); return listExtensions(ctx, d).find((e) => e.id === id); });
  if (!x) fail('UNKNOWN_EXTENSION', `There is no extension ${id}.`);
  if (!x.enabled) fail('EXTENSION_DISABLED', `Extension ${id} is disabled (${x.why}). It runs only after the user approves it: devpilot extension enable ${id}`);
  if (!x.manifest.entry?.command) fail('NOT_RUNNABLE', `Extension ${id} is a ${x.manifest.kind}; it has no command to run.`);
  const known = new Set(x.manifest.inputs.map((i) => i.name));
  for (const k of Object.keys(inputs)) if (!known.has(k)) fail('BAD_INPUT', `Extension ${id} has no input "${k}". Its inputs: ${[...known].join(', ') || 'none'}.`);
  for (const i of x.manifest.inputs) if (i.required && inputs[i.name] === undefined) fail('BAD_INPUT', `Extension ${id} needs the input "${i.name}": --input ${i.name}=<value>`);
  const run = runCommand(ctx, x, x.manifest.entry.command, { step: 'run', inputs });
  ctx.store.transact((d, emit) => {
    const rec = d.meta.extensions[id]; rec.runs = [...(rec.runs ?? []), run].slice(-RUNS_KEPT);
    if (run.outside.length) { Object.assign(rec, { status: 'disabled', reason: `it changed ${run.outside.slice(0, 5).join(', ')} outside its write permission`, at: run.at }); emit('extension.violation', { summary: `Extension ${id} changed files outside its permission (${run.outside.slice(0, 5).join(', ')}) and is disabled. Check those changes` }); }
    else emit('extension.ran', { summary: `Extension ${id} ran: ${run.ok ? 'ok' : run.error}` });
  });
  return run;
}

/** Template files of enabled template extensions, for templates.mjs. */
export const templateFiles = (ctx) => listExtensions(ctx).filter((x) => x.enabled && x.manifest.kind === 'template').map((x) => ({ file: path.join(x.dir, x.manifest.entry.file), source: `extension ${x.id}` }));

export const extensionText = (list) => (list.length ? list.map((x) => `${x.id.padEnd(20)} ${x.enabled ? 'enabled ' : 'disabled'} ${x.manifest ? `${x.manifest.kind} ${x.manifest.version}` : ''}${x.enabled ? '' : ` (${x.why})`}${x.errors.map((e) => `\n    - ${e}`).join('')}`).join('\n') : 'No extensions in .devpilot/extensions.');
