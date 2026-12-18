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
import { leftOut, taskDir } from './workspace.mjs';
import { sensitiveFiles } from './review.mjs';
import { leaves } from './plan.mjs';

const OUTPUT_LIMIT = 2 * 1024 * 1024;

export function projectFiles(git, skip = []) {
  return uniq(git.zlist(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).map(toPosix))
    .filter((f) => !f.startsWith('.devpilot/') && !skip.some((l) => f === l || f.startsWith(`${l}/`)) && fs.existsSync(path.join(git.cwd, f)));
}

/** From version 21 on, "node --test" reads the names it is given as patterns. A name such as [id] has to be written so that it means itself. */
const testName = (command, file) => (command[0] === 'node' && command.includes('--test') && Number(process.versions.node.split('.')[0]) >= 21 ? file.replace(/[[\]{}()*?]/g, (c) => (c === ']' || c === '}' || c === ')' ? c : `[${c}]`)).replace(/^!/, './!') : file);

export function listUnits(config, files) {
  const out = new Map();
  for (const d of config.tests.discover) {
    for (const f of files) {
      if (!matchesAny(f, d.pattern) || out.has(f)) continue;
      out.set(f, { id: f, file: f, command: d.command.map((a) => a.replaceAll('{file}', testName(d.command, f))), kind: d.kind, scope: 'affected', cwd: '.', timeoutSeconds: d.timeoutSeconds, resources: d.resources, deterministic: d.deterministic });
    }
  }
  for (const u of config.tests.units) out.set(u.id, { ...u });
  return [...out.values()];
}

export function buildGraph(ctx, dir) {
  const files = projectFiles(ctx.git.at(dir), ctx.config.workspace.link);
  return { graph: new ImpactGraph(dir, files, ctx.config.tests), units: listUnits(ctx.config, files), files };
}

/** Which build of a program a check uses, so that an update of Python or Go makes older results invalid. */
const PROGRAMS = new Map();
function programOf(bin) {
  if (['node', 'npm', 'npx'].includes(bin)) return bin;
  if (PROGRAMS.has(bin)) return PROGRAMS.get(bin);
  let found = bin;
  for (const d of /[\\/]/.test(bin) ? [''] : (process.env.PATH ?? '').split(path.delimiter)) {
    const p = (process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']).map((x) => path.join(d, bin + x)).find((x) => fs.statSync(x, { throwIfNoEntry: false })?.isFile());
    if (p) { const s = fs.statSync(p); found = `${path.basename(p)}:${s.size}:${Math.round(s.mtimeMs)}`; break; }
  }
  PROGRAMS.set(bin, found); return found;
}
const environmentOf = (config, unit) => ({ platform: process.platform, arch: process.arch, node: process.version, program: programOf(unit.command[0]), vars: Object.fromEntries(config.tests.environment.map((k) => [k, hashOf(process.env[k] ?? null)])) });
export const fingerprint = (ctx, graph, unit) => hashOf({ unit: unit.id, command: unit.command, cwd: unit.cwd, content: graph.contentHash(unit), environment: environmentOf(ctx.config, unit) });

/** The newest result for a check with this fingerprint, if it can be relied on. `tree` accepts only results for exactly this content of the whole project. */
export function validEvidence(state, unit, print, tree = null) {
  if (unit.deterministic === false) return null;
  const found = Object.values(state.evidence).filter((e) => e.unit === unit.id && e.fingerprint === print && ['PASSED', 'FAILED'].includes(e.status) && (!tree || e.tree === tree));
  return found.sort((a, b) => b.n - a.n)[0] ?? null;
}

/** The newest result for exactly this content. Checks that may not be reused still count for the content they ran on. */
export const latestResult = (state, unit, print) => Object.values(state.evidence).filter((e) => e.unit === unit.id && e.fingerprint === print).sort((a, b) => b.n - a.n)[0] ?? null;

/** Decide what must hold for a change, what can be reused and what has to run. */
export function selectChecks(ctx, { dir, changed, named = [], scope = 'affected', state = ctx.state, tree = null }) {
  const started = performance.now();
  const { graph, units } = buildGraph(ctx, dir);
  const touched = new Set(changed);
  const broad = changed.filter((f) => matchesAny(f, ctx.config.tests.broadTriggers));
  // Authentication, permissions, cryptography, schemas, contracts and shared code: a mistake there shows up far away.
  const sensitive = sensitiveFiles(ctx, changed);
  const gone = changed.filter((f) => !graph.files.has(f)); // a deleted file is in nobody's closure, so look at names too
  const mapped = new Set(ctx.config.tests.mappings.filter((m) => changed.some((f) => matchesAny(f, m.paths))).flatMap((m) => m.units));
  // The full run before delivery is the safety net for everything the analysis cannot see, so there it is not asked.
  const whole = scope === 'delivery' && ctx.config.tests.deliveryScope === 'all' ? tree ?? 'unknown' : null; const selected = [];
  for (const u of units) {
    if (u.scope === 'delivery' && scope !== 'delivery') continue;
    const c = graph.closure(u);
    let reason = null;
    if (scope === 'delivery' && ctx.config.tests.deliveryScope === 'all') reason = 'required before delivery';
    else if (broad.length) reason = `shared file changed: ${broad[0]}`;
    else if (sensitive.length) reason = `sensitive area changed: ${sensitive[0]}`;
    else if (mapped.has('*') || mapped.has(u.id) || (u.file && [...mapped].some((m) => matchesAny(u.file, m)))) reason = 'project mapping';
    else if (named.some((n) => n === u.id || (u.file && matchesAny(u.file, n)))) reason = 'named by the task';
    else if (c.uncertain && changed.length) reason = `impact uncertain: ${c.uncertain}`;
    else if (gone.length) reason = `file removed: ${gone[0]}`;
    else { const hit = [...c.files].find((f) => touched.has(f)); if (hit) reason = hit === u.file ? 'the test changed' : `uses ${hit}`; }
    if (!reason) continue;
    const print = fingerprint(ctx, graph, u);
    const prior = validEvidence(state, u, print, whole);
    selected.push({ whole, tree, unit: u, reason, fingerprint: print, files: c.files.size, prior, action: prior?.status === 'PASSED' ? 'reuse' : 'run' });
  }
  const missing = named.filter((n) => !units.some((u) => n === u.id || (u.file && matchesAny(u.file, n))));
  const out = { selected, total: units.filter((u) => scope === 'delivery' || u.scope !== 'delivery').length, missing, selectionMs: Math.round(performance.now() - started), broad: broad.length > 0 || sensitive.length > 0 };
  return Object.defineProperty(out, 'graph', { value: graph, enumerable: false });
}

// A secret word at the end of a name or a part of it, also joined (PGPASSWORD, SYSTEM_ACCESSTOKEN, CLIENTSECRET), and
// PAT or PWD as a part of their own. PATH, PWD and OLDPWD are not taken for secrets; AZURE_DEVOPS_EXT_PAT and MYSQL_PWD are.
const SECRET_NAME = /(?:tokens?|secrets?|passw(?:or)?ds?|credentials?|api[_-]?keys?|private[_-]?keys?|access[_-]?keys?|signing[_-]?keys?|connection[_-]?strings?|conn[_-]?str)(?:$|[_-])|(?:^|[_-])pat(?:$|[_-])|[_-]pwd$/i;
const NONE = { passed: 0, failed: 0, skipped: 0 };
const sum = (l) => (l.length ? l.reduce((a, b) => ({ passed: a.passed + b.passed, failed: a.failed + b.failed, skipped: a.skipped + b.skipped })) : null);
// The runner's totals come last. A test that prints a line of the same form earlier does not count.
const lastMatch = (re, t) => { let m = null; for (const x of t.matchAll(re)) m = x; return m; };
const COUNTERS = [
  (t) => { const p = lastMatch(/^(?:#|ℹ) pass (\d+)/gm, t); if (!p) return null; const rest = t.slice(p.index); const g = (k) => Number(new RegExp(`^(?:#|ℹ) ${k} (\\d+)`, 'm').exec(rest)?.[1] ?? 0); return { passed: Number(p[1]), failed: g('fail') + g('cancelled'), skipped: g('skipped') + g('todo') }; },
  (t) => { const m = lastMatch(/^\s*Tests:?\s+(.*(?:passed|failed|skipped|todo).*)$/gm, t); if (!m) return null; const g = (k) => Number(new RegExp(`(\\d+) ${k}`).exec(m[1])?.[1] ?? 0); return { passed: g('passed'), failed: g('failed'), skipped: g('skipped') + g('todo') }; },
  (t) => sum([...t.matchAll(/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+)/g)].map((m) => ({ failed: Number(m[1]), passed: Number(m[2]), skipped: Number(m[3]) }))) ?? (/^\s*No test (?:is available|matches)/m.test(t) ? NONE : null),
  (t) => sum([...t.matchAll(/^test result: .*?(\d+) passed; (\d+) failed; (\d+) ignored/gm)].map((m) => ({ passed: Number(m[1]), failed: Number(m[2]), skipped: Number(m[3]) }))), // cargo
  (t) => (/\[no test(?: files|s to run)\]/.test(t) && !/^(?:FAIL|--- FAIL)\b/m.test(t) && !/^ok\s+(?!.*\[no tests to run\])/m.test(t) ? NONE : null), // go
  (t) => { const m = lastMatch(/^(?:=+ )?((?:\d+ (?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?)(?:, )?)+|no tests ran)(?: in [\d.:hms ()]+)?(?: =+)?$/gm, t); if (!m) return null; const g = (k) => Number(new RegExp(`(\\d+) ${k}`).exec(m[1])?.[1] ?? 0); return { passed: g('passed'), failed: g('failed') + g('error'), skipped: g('skipped') }; },
];
export function countTests(output) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  for (const c of COUNTERS) { const r = c(text); if (r) return r; }
  return null;
}

/** "node --test" reports a file without any test as one passed test that has the name of the file. */
function emptyFile(unit, dir, out) {
  if (!unit.file) return false;
  const text = out.replace(/\\+/g, '/'); if (!text.split('\n').some((l) => /^(?:# Subtest: |✔ )/.test(l) && l.replace(/^(?:# Subtest: |✔ )/, '').replace(/ \([\d.]+m?s\)\s*$/, '').trim().endsWith(unit.file))) return false;
  let src; try { src = fs.readFileSync(path.join(dir, unit.file), 'utf8'); } catch { return false; }
  return !/\b(?:assert|expect|throw|process\.exit|exitCode|test|it|describe|suite|import|require)\b/.test(src.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ''));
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
    let out = ''; let tail = ''; let cut = false; let timedOut = false; let timer = null; let late = null;
    const child = spawn(cmd.file, cmd.args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: !!cmd.verbatim, detached: process.platform !== 'win32' });
    const add = (b) => { if (out.length < OUTPUT_LIMIT) out += b; else { cut = true; tail = (tail + b).slice(-65_536); } }; // the totals are at the end
    child.stdout.setEncoding('utf8').on('data', add); child.stderr.setEncoding('utf8').on('data', add);
    const done = (x) => { clearTimeout(timer); clearTimeout(late); child.stdout.destroy(); child.stderr.destroy(); resolve({ ...x, out: cut ? `${out}\n[output cut at ${OUTPUT_LIMIT} characters]\n${tail}` : out, timedOut }); };
    // A process that the check leaves behind keeps the output open. The check itself is over, so nobody waits for that process.
    const endsIn = (ms, code) => { clearTimeout(late); late = setTimeout(() => done({ code, left: true }), ms); };
    timer = setTimeout(() => { timedOut = true; stopTree(child); endsIn(5000, null); }, unit.timeoutSeconds * 1000);
    child.on('error', (e) => { out += `\n${e.message}`; done({ code: null, error: e.message }); });
    child.on('exit', (code) => { clearTimeout(timer); endsIn(3000, code); });
    child.on('close', (code) => done({ code }));
  });
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a stray handle: the system cleans its temp folder */ }
  // Secrets the check got from the environment are taken out of its output before anything keeps it.
  for (const [k, v] of Object.entries(env)) if (SECRET_NAME.test(k) && v && v.length >= 8) r.out = r.out.split(v).join(`[redacted ${k}]`);
  const counts = countTests(r.out);
  let status = r.code === 0 ? 'PASSED' : 'FAILED'; let note = null;
  if (r.timedOut) { status = 'FAILED'; note = `Stopped after ${unit.timeoutSeconds} seconds`; }
  else if (r.error) { status = 'FAILED'; note = `Could not start: ${r.error}`; }
  else if (status === 'PASSED' && counts && counts.passed + counts.failed === 0) { status = counts.skipped ? 'SKIPPED' : 'NOT_RUN'; note = counts.skipped ? 'Every test was skipped' : 'The command ran no tests'; }
  else if (status === 'PASSED' && counts?.passed === 1 && emptyFile(unit, dir, r.out)) { status = 'NOT_RUN'; note = 'The file contains no tests'; }
  else if (status === 'PASSED' && counts?.failed) { status = 'FAILED'; note = 'The command exited with 0 but reported failed tests'; }
  if (r.left && !r.timedOut) note = [note, 'It left a process running that still holds its output'].filter(Boolean).join('. ');
  return { status, exitCode: r.code, counts, note, startedAt: nowIso(started), endedAt: nowIso(), durationMs: Date.now() - started, output: redact(r.out) };
}

/**
 * The findings a run of this check can settle: a failure of the check itself, findings that ask for it as a required test,
 * and fixes of the task that wait for their check. Linked in the evidence record, so each result says what it was for.
 */
export function relatedFindings(d, item, unit) {
  if (!item) return [];
  const named = (f) => (f.tests ?? []).some((t) => t === unit.id || (unit.file && t === unit.file));
  return Object.values(d.findings).filter((f) => f.item === item.id && (f.key === `test:${unit.id}` || named(f) || f.status === 'FIXED')).map((f) => f.id);
}
/** Acceptance criteria and findings of an evidence record. Records of earlier versions have none. */
export const evidenceLinks = (e) => ({ acceptance: e.acceptance ?? [], findings: e.findings ?? [] });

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
    const prior = force ? null : validEvidence(d, s.unit, s.fingerprint, s.whole);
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
      id, n, unit: s.unit.id, kind: s.unit.kind, item: item?.id ?? null, cycle: item?.cycle ?? null, purpose, acceptance: (d.items[item?.id]?.acceptance ?? []).map((a) => a.id), findings: relatedFindings(d, item, s.unit), phase: purpose === 'delivery' ? 'delivery suite' : failedBefore ? 'corrected or repeated run' : 'first run', reason: s.reason, command: s.unit.command.join(' '),
      commit, fingerprint: s.fingerprint, tree: r.status === 'CHANGED' ? null : s.tree ?? null, environment: environmentOf(ctx.config, s.unit), status: r.status, state: r.status === 'CHANGED' ? 'REQUIRES_RETEST' : r.status, exitCode: r.exitCode, counts: r.counts, note: r.note, startedAt: r.startedAt, endedAt: r.endedAt, durationMs: r.durationMs, log, validity: r.status === 'CHANGED' ? 'not usable: files changed during the run' : 'valid',
    };
    for (const e of Object.values(d.evidence)) if (e.unit === s.unit.id && e.n < n && e.validity === 'valid' && e.fingerprint !== s.fingerprint) Object.assign(e, { validity: 'superseded by newer content', state: 'INVALIDATED' });
    delete d.runs[key];
    emit('test.finished', { item: item?.id, summary: `${s.unit.id}: ${r.status.toLowerCase()}${r.counts ? ` (${r.counts.passed} passed, ${r.counts.failed} failed)` : ''}` });
    return d.evidence[id];
  });
  // A result belongs to the content it was worked out for. When files changed since then, it says nothing.
  const moved = (unit) => { const files = selection.graph?.moved(unit) ?? []; return files.length ? { status: 'CHANGED', exitCode: null, counts: null, note: `Project files changed while it was running: ${files.slice(0, 3).join(', ')}`, startedAt: nowIso(), endedAt: nowIso(), durationMs: 0, output: '' } : null; };
  const worker = async () => {
    for (;;) {
      const s = queue.shift(); if (!s) return;
      for (;;) {
        const c = claim(s);
        if (c.prior) { results.push({ unit: s.unit.id, status: 'VALID_REUSED', evidence: c.prior.id, reason: s.reason, why: `Nothing this check depends on has changed since ${c.prior.id}` }); break; }
        if (c.wait) { await new Promise((r) => setTimeout(r, 150)); continue; }
        let r; try { r = moved(s.unit) ?? await execute(s.unit, dir); const now = r.status === 'CHANGED' ? null : moved(s.unit); if (now) r = { ...r, status: 'CHANGED', note: now.note }; } catch (e) { r = { status: 'FAILED', exitCode: null, counts: null, note: e.message, startedAt: nowIso(), endedAt: nowIso(), durationMs: 0, output: redact(e.message) }; }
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

/**
 * Files the change needs that Git does not have and the commit would not hold. `own` were made by the task: it has to
 * include them. `user` may be the user's: they are asked. `waits` belong to another task that is not committed yet.
 * Only imports count, and files the agent wrote itself: a folder the code reads or a file a test writes is not needed.
 */
function outsideImports(ctx, item, graph, files) {
  const out = { own: [], user: [], waits: [] }; if (!files.length) return out;
  const tracked = new Set(ctx.git.at(taskDir(ctx, item)).zlist(['ls-tree', '-r', '-z', '--name-only', 'HEAD']).map(toPosix)); // staged is not committed
  const mine = new Set(files); const seen = new Set(); const edited = new Set(item.edited ?? []);
  // Only tasks that do work: a task split into smaller ones names their files too, but commits nothing itself.
  const other = (x) => leaves(ctx.state.items).find((o) => o.id !== item.id && o.files?.length && matchesAny(x, o.files) && !['committed', 'merged'].includes(o.delivery));
  for (const f of files) {
    const d = graph.direct(f);
    for (const x of d.deps) {
      if (seen.has(x) || tracked.has(x) || mine.has(x) || x.startsWith('.devpilot/') || !(d.imports.has(x) || edited.has(x))) continue; seen.add(x);
      const o = other(x);
      if (o) out.waits.push({ file: x, task: o.id });
      else if (item.workspace || edited.has(x)) out.own.push(x);
      else out.user.push(x); // in the shared folder: there before the task, or made by somebody the plugin cannot see
    }
  }
  return out;
}

/** With `complete`, files that the change needs but Git ignores are listed too. */
export function taskSelection(ctx, item, { complete = false } = {}) {
  const snap = ctx.state.snapshots[item.snapshot];
  // Only a separate working copy holds exactly the snapshot. In the shared folder other uncommitted files are present too.
  const selection = selectChecks(ctx, { dir: taskDir(ctx, item), changed: snap?.files ?? [], named: item.tests, tree: item.workspace ? snap?.tree ?? null : null });
  if (complete) { selection.ignored = leftOut(ctx, item, selection.graph.notTracked(snap?.files ?? [])); selection.outside = outsideImports(ctx, item, selection.graph, snap?.files ?? []); }
  return selection;
}
