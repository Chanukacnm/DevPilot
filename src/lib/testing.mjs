// Runs checks and keeps the evidence.
//
// Evidence is tied to a fingerprint of everything that can change a result: the command, every file in the check's
// closure, the shared configuration files and the environment. Same fingerprint: the earlier result still holds and is
// reused, and recorded as reused. Different fingerprint: the check runs again. Review cycles play no part in it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ImpactGraph } from './impact.mjs';
import { clip, fail, hashOf, insideRoot, matchesAny, nowIso, redact, shortId, toPosix, uniq } from './util.mjs';
import { taskDir } from './workspace.mjs';

const OUTPUT_LIMIT = 2 * 1024 * 1024;

export function projectFiles(git, skip = []) {
  return uniq(git.zlist(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).map(toPosix))
    .filter((f) => !f.startsWith('.devpilot/') && !skip.some((l) => f === l || f.startsWith(`${l}/`)) && fs.existsSync(path.join(git.cwd, f)));
}

export function listUnits(config, files) {
  const out = new Map();
  for (const d of config.tests.discover) {
    for (const f of files) {
      if (!matchesAny(f, d.pattern) || out.has(f)) continue;
      out.set(f, { id: f, file: f, command: d.command.map((a) => a.replaceAll('{file}', f)), kind: d.kind, scope: 'affected', cwd: '.', timeoutSeconds: d.timeoutSeconds, resources: d.resources, deterministic: d.deterministic });
    }
  }
  for (const u of config.tests.units) out.set(u.id, { ...u });
  return [...out.values()];
}

export function buildGraph(ctx, dir) {
  const files = projectFiles(ctx.git.at(dir), ctx.config.workspace.link);
  return { graph: new ImpactGraph(dir, files, ctx.config.tests), units: listUnits(ctx.config, files), files };
}

const environmentOf = (config) => ({ platform: process.platform, arch: process.arch, node: process.version, vars: Object.fromEntries(config.tests.environment.map((k) => [k, hashOf(process.env[k] ?? null)])) });
export const fingerprint = (ctx, graph, unit) => hashOf({ unit: unit.id, command: unit.command, cwd: unit.cwd, content: graph.contentHash(unit), environment: environmentOf(ctx.config) });

/** The newest result for a check with this fingerprint, if it can be relied on. */
export function validEvidence(state, unit, print) {
  if (unit.deterministic === false) return null;
  const found = Object.values(state.evidence).filter((e) => e.unit === unit.id && e.fingerprint === print && ['PASSED', 'FAILED'].includes(e.status));
  return found.sort((a, b) => b.n - a.n)[0] ?? null;
}

/** The newest result for exactly this content. Checks that may not be reused still count for the content they ran on. */
export const latestResult = (state, unit, print) => Object.values(state.evidence).filter((e) => e.unit === unit.id && e.fingerprint === print).sort((a, b) => b.n - a.n)[0] ?? null;

/** Decide what must hold for a change, what can be reused and what has to run. */
export function selectChecks(ctx, { dir, changed, named = [], scope = 'affected', state = ctx.state }) {
  const started = performance.now();
  const { graph, units } = buildGraph(ctx, dir);
  const touched = new Set(changed);
  const broad = changed.filter((f) => matchesAny(f, ctx.config.tests.broadTriggers));
  const gone = changed.filter((f) => !graph.files.has(f)); // a deleted file is in nobody's closure, so look at names too
  const mapped = new Set(ctx.config.tests.mappings.filter((m) => changed.some((f) => matchesAny(f, m.paths))).flatMap((m) => m.units));
  const selected = [];
  for (const u of units) {
    if (u.scope === 'delivery' && scope !== 'delivery') continue;
    const c = graph.closure(u);
    let reason = null;
    if (scope === 'delivery' && ctx.config.tests.deliveryScope === 'all') reason = 'required before delivery';
    else if (broad.length) reason = `shared file changed: ${broad[0]}`;
    else if (mapped.has('*') || mapped.has(u.id) || (u.file && [...mapped].some((m) => matchesAny(u.file, m)))) reason = 'project mapping';
    else if (named.some((n) => n === u.id || (u.file && matchesAny(u.file, n)))) reason = 'named by the task';
    else if (c.uncertain && changed.length) reason = `impact uncertain: ${c.uncertain}`;
    else if (gone.length) reason = `file removed: ${gone[0]}`;
    else { const hit = [...c.files].find((f) => touched.has(f)); if (hit) reason = hit === u.file ? 'the test changed' : `uses ${hit}`; }
    if (!reason) continue;
    const print = fingerprint(ctx, graph, u);
    const prior = validEvidence(state, u, print);
    selected.push({ unit: u, reason, fingerprint: print, files: c.files.size, prior, action: prior?.status === 'PASSED' ? 'reuse' : 'run' });
  }
  const missing = named.filter((n) => !units.some((u) => n === u.id || (u.file && matchesAny(u.file, n))));
  return { selected, total: units.filter((u) => scope === 'delivery' || u.scope !== 'delivery').length, missing, selectionMs: Math.round(performance.now() - started), broad: broad.length > 0 };
}

const COUNTERS = [
  (t) => { const p = /^(?:#|ℹ) pass (\d+)/m.exec(t); if (!p) return null; const g = (k) => Number(new RegExp(`^(?:#|ℹ) ${k} (\\d+)`, 'm').exec(t)?.[1] ?? 0); return { passed: Number(p[1]), failed: g('fail') + g('cancelled'), skipped: g('skipped') + g('todo') }; },
  (t) => { const m = /^\s*Tests:?\s+(.*(?:passed|failed|skipped|todo).*)$/m.exec(t); if (!m) return null; const g = (k) => Number(new RegExp(`(\\d+) ${k}`).exec(m[1])?.[1] ?? 0); return { passed: g('passed'), failed: g('failed'), skipped: g('skipped') + g('todo') }; },
  (t) => { const m = /Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+)/.exec(t); return m && { failed: Number(m[1]), passed: Number(m[2]), skipped: Number(m[3]) }; },
  (t) => { const m = /^=+ (.*(?:passed|failed|error|skipped|no tests ran).*) =+$/m.exec(t); if (!m) return null; const g = (k) => Number(new RegExp(`(\\d+) ${k}`).exec(m[1])?.[1] ?? 0); return { passed: g('passed'), failed: g('failed') + g('error'), skipped: g('skipped') }; },
];
export function countTests(output) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  for (const c of COUNTERS) { const r = c(text); if (r) return r; }
  return null;
}

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); s.on('error', () => res(0)); });

/** npm, npx and similar are .cmd files on Windows and can only start through cmd.exe. Arguments are restricted instead of escaped. */
export function resolveCommand(command) {
  const [bin, ...args] = command;
  if (bin === 'node') return { file: process.execPath, args };
  if (process.platform !== 'win32' || /\.(exe|com)$/i.test(bin)) return { file: bin, args };
  const dirs = bin.includes('/') || bin.includes('\\') ? [''] : (process.env.PATH ?? '').split(path.delimiter);
  for (const d of dirs) {
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const p = path.join(d, bin + (bin.toLowerCase().endsWith(ext) ? '' : ext));
      if (!fs.existsSync(p)) continue;
      if (ext === '.exe') return { file: p, args };
      const bad = [p, ...args].find((a) => /["%!^&|<>\r\n]/.test(a));
      if (bad !== undefined) fail('UNSAFE_ARGUMENT', `"${clip(bad, 80)}" contains characters that cannot be passed safely to ${bin} on Windows.`);
      const q = (a) => (/[\s()@,;=]/.test(a) || a === '' ? `"${a}"` : a);
      return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${[p, ...args].map(q).join(' ')}"`], verbatim: true };
    }
  }
  return { file: bin, args };
}

function stopTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}

export async function execute(unit, dir) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-run-'));
  const cmd = resolveCommand(unit.command);
  const cwd = insideRoot(dir, unit.cwd || '.').abs;
  const port = await freePort();
  const env = { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, DEVPILOT_TEST_PORT: String(port), CI: process.env.CI ?? '1', NO_COLOR: '1', FORCE_COLOR: '0' };
  delete env.NODE_TEST_CONTEXT; // set by an outer "node --test"; it would make an inner run report nothing
  const started = Date.now();
  const r = await new Promise((resolve) => {
    let out = ''; let cut = false; let timedOut = false;
    const child = spawn(cmd.file, cmd.args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: !!cmd.verbatim, detached: process.platform !== 'win32' });
    const add = (b) => { if (out.length < OUTPUT_LIMIT) out += b.toString('utf8'); else cut = true; };
    child.stdout.on('data', add); child.stderr.on('data', add);
    const timer = setTimeout(() => { timedOut = true; stopTree(child); }, unit.timeoutSeconds * 1000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, out: `${out}\n${e.message}`, error: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out: cut ? `${out}\n[output cut at ${OUTPUT_LIMIT} bytes]` : out, timedOut }); });
  });
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a stray handle: the system cleans its temp folder */ }
  const counts = countTests(r.out);
  let status = r.code === 0 ? 'PASSED' : 'FAILED'; let note = null;
  if (r.timedOut) { status = 'FAILED'; note = `Stopped after ${unit.timeoutSeconds} seconds`; }
  else if (r.error) { status = 'FAILED'; note = `Could not start: ${r.error}`; }
  else if (status === 'PASSED' && counts && counts.passed + counts.failed === 0) { status = counts.skipped ? 'SKIPPED' : 'NOT_RUN'; note = counts.skipped ? 'Every test was skipped' : 'The command ran no tests'; }
  else if (status === 'PASSED' && counts?.failed) { status = 'FAILED'; note = 'The command exited with 0 but reported failed tests'; }
  return { status, exitCode: r.code, counts, note, startedAt: nowIso(started), endedAt: nowIso(), durationMs: Date.now() - started, output: redact(r.out) };
}

/**
 * Make the selected checks hold: reuse what is valid, run the rest. Two processes never run the same check on the same
 * content at once: the second waits for the first result. Returns one row per check.
 */
export async function runChecks(ctx, { dir, selection, item = null, purpose = 'task', commit = null, force = false }) {
  const results = []; const queue = [...selection.selected];
  const limit = ctx.config.concurrency.testRunners; const me = `${process.pid}-${shortId(3)}`;
  const claim = (s) => ctx.store.transact((d) => {
    const key = `${s.unit.id}@${s.fingerprint.slice(0, 16)}`;
    const now = ctx.now();
    for (const [k, r] of Object.entries(d.runs)) if (now - Date.parse(r.at) > (r.timeoutSeconds + 60) * 1000 || !processAlive(r.pid)) delete d.runs[k];
    const prior = force ? null : validEvidence(d, s.unit, s.fingerprint);
    if (prior?.status === 'PASSED') return { prior };
    const active = Object.values(d.runs);
    if (d.runs[key] || active.length >= limit) return { wait: true };
    for (const res of s.unit.resources ?? []) if (active.filter((r) => r.resources.includes(res)).length >= (ctx.config.concurrency.resources[res] ?? 1)) return { wait: true };
    d.runs[key] = { unit: s.unit.id, item: item?.id ?? null, owner: me, pid: process.pid, at: nowIso(now), resources: s.unit.resources ?? [], timeoutSeconds: s.unit.timeoutSeconds };
    return { key };
  });
  const record = (s, r, key) => ctx.store.transact((d, emit) => {
    const n = (d.meta.evidenceSeq ?? 0) + 1; d.meta.evidenceSeq = n;
    const id = `E-${n}`;
    const failedBefore = Object.values(d.evidence).some((e) => e.unit === s.unit.id && e.status === 'FAILED');
    const log = path.posix.join('.devpilot', 'evidence', `${id}.log`);
    fs.mkdirSync(path.join(ctx.root, '.devpilot', 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(ctx.root, log), `$ ${s.unit.command.join(' ')}\n${r.output}\n[exit ${r.exitCode}${r.note ? `: ${r.note}` : ''}]\n`);
    d.evidence[id] = {
      id, n, unit: s.unit.id, kind: s.unit.kind, item: item?.id ?? null, cycle: item?.cycle ?? null, purpose, phase: purpose === 'delivery' ? 'delivery suite' : failedBefore ? 'corrected or repeated run' : 'first run', reason: s.reason, command: s.unit.command.join(' '),
      commit, fingerprint: s.fingerprint, environment: environmentOf(ctx.config), status: r.status, exitCode: r.exitCode, counts: r.counts, note: r.note, startedAt: r.startedAt, endedAt: r.endedAt, durationMs: r.durationMs, log, validity: 'valid',
    };
    for (const e of Object.values(d.evidence)) if (e.unit === s.unit.id && e.n < n && e.validity === 'valid' && e.fingerprint !== s.fingerprint) e.validity = 'superseded by newer content';
    delete d.runs[key];
    emit('test.finished', { item: item?.id, summary: `${s.unit.id}: ${r.status.toLowerCase()}${r.counts ? ` (${r.counts.passed} passed, ${r.counts.failed} failed)` : ''}` });
    return d.evidence[id];
  });
  const worker = async () => {
    for (;;) {
      const s = queue.shift(); if (!s) return;
      for (;;) {
        const c = claim(s);
        if (c.prior) { results.push({ unit: s.unit.id, status: 'VALID_REUSED', evidence: c.prior.id, reason: s.reason, why: `Nothing this check depends on has changed since ${c.prior.id}` }); break; }
        if (c.wait) { await new Promise((r) => setTimeout(r, 150)); continue; }
        let r; try { r = await execute(s.unit, dir); } catch (e) { r = { status: 'FAILED', exitCode: null, counts: null, note: e.message, startedAt: nowIso(), endedAt: nowIso(), durationMs: 0, output: redact(e.message) }; }
        const ev = record(s, r, c.key);
        results.push({ unit: s.unit.id, status: ev.status, evidence: ev.id, reason: s.reason, durationMs: ev.durationMs, note: ev.note });
        break;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
  return results.sort((a, b) => (a.unit < b.unit ? -1 : 1));
}
const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export function taskSelection(ctx, item) {
  const snap = ctx.state.snapshots[item.snapshot];
  return selectChecks(ctx, { dir: taskDir(ctx, item), changed: snap?.files ?? [], named: item.tests });
}
