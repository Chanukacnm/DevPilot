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
import { ImpactGraph, frontendChanges, isProse } from './impact.mjs';
import { clip, fail, hashOf, insideRoot, matchesAny, nowIso, redact, sha256, shortId, toPosix, uniq } from './util.mjs';
import { closeCheckCopy, combinedContent, leftOut, openCheckCopy, taskDir } from './workspace.mjs';
import { sensitiveFiles } from './review.mjs';
import { leaves } from './plan.mjs';
import { ARTIFACT_DIR, approvedVersion, artifactFile, readManifest, refsOf } from './artifacts.mjs';
import { VISUAL_CATEGORY, comparePng, encodePng, percent, visualSettings, visualVerdict } from './visual.mjs';
import { pruneVisualRuns } from './retention.mjs';
import { relatedTests } from './graph.mjs';
import { classifyFailure, flakyEvidence, mayRetry, recordFlaky, retrySettings, runOutcome, sharingMayCause } from './test-reliability.mjs';
import { ownEnv } from './git.mjs';
import { checkWaitOf, ownerOf } from './workers.mjs';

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
  // A visual check may come from a configuration written before its fields were known: missing values get their defaults.
  for (const u of config.tests.units) out.set(u.id, u.kind === 'visual' ? { cwd: '.', scope: 'affected', timeoutSeconds: 600, resources: [], ...u, ...visualSettings(u) } : { ...u });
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

/**
 * The newest result for a check with this fingerprint, if it can be relied on. `tree` accepts only results for exactly this
 * content of the whole project. `delivery` is the delivered content: a pass for exactly that content counts as before; another
 * pass counts only when it was made in a check copy (no ignored or uncommitted file could influence it), passed at its first
 * attempt, and its check has no flaky record; otherwise the check runs again.
 */
export function validEvidence(state, unit, print, tree = null, delivery = null) {
  if (unit.deterministic === false) return null;
  // A flaky result is the newest of its content too, so an older pass of the same content is not reused past it.
  const found = Object.values(state.evidence).filter((e) => e.unit === unit.id && e.fingerprint === print && ['PASSED', 'FAILED', 'FLAKY'].includes(e.status) && (!tree || e.tree === tree));
  const newest = found.sort((a, b) => b.n - a.n)[0] ?? null;
  // A result for exactly the delivered content counts as it always did; only reuse by the fingerprint asks more.
  if (delivery && newest?.status === 'PASSED' && newest.tree !== delivery && (newest.clean !== true || newest.outcome === 'passed-on-retry' || Object.values(state.meta?.flaky ?? {}).some((f) => f.unit === unit.id))) return null;
  return newest;
}

/** The newest result for exactly this content. Checks that may not be reused still count for the content they ran on. */
export const latestResult = (state, unit, print) => Object.values(state.evidence).filter((e) => e.unit === unit.id && e.fingerprint === print).sort((a, b) => b.n - a.n)[0] ?? null;

/** Decide what must hold for a change, what can be reused and what has to run. */
export function selectChecks(ctx, { dir, changed, named = [], scope = 'affected', state = ctx.state, tree = null, screens = null, related = [] }) {
  const started = performance.now();
  const { graph, units } = buildGraph(ctx, dir);
  const touched = new Set(changed);
  const broad = changed.filter((f) => matchesAny(f, ctx.config.tests.broadTriggers));
  // Authentication, permissions, cryptography, schemas, contracts and shared code: a mistake there shows up far away.
  const sensitive = sensitiveFiles(ctx, changed);
  const gone = changed.filter((f) => !graph.files.has(f)); // a deleted file is in nobody's closure, so look at names too
  const mapped = new Set(ctx.config.tests.mappings.filter((m) => changed.some((f) => matchesAny(f, m.paths))).flatMap((m) => m.units));
  // Before delivery every check must hold for the delivered content, whatever the analysis says, so there it is not asked.
  // A passing result counts when the check, the content of every file the analysis found for it and its environment are
  // unchanged (its fingerprint), and it was made in a check copy, at the first attempt, by a check with no flaky record, or
  // for exactly the delivered content (validEvidence). A check whose dependencies are uncertain depends on every file, so
  // any change runs it again. A file the analysis cannot see is not in the fingerprint (docs/limitations.md);
  // tests.deliveryEvidence "tree" counts only results for exactly the delivered content of the whole project, so every check
  // runs again for new content.
  const whole = scope === 'delivery' && ctx.config.tests.deliveryScope === 'all' && ctx.config.tests.deliveryEvidence === 'tree' ? tree ?? 'unknown' : null;
  const delivery = scope === 'delivery' && ctx.config.tests.deliveryScope === 'all' && !whole ? tree ?? 'unknown' : null; const selected = []; const skipped = [];
  for (const u of units) {
    if (u.scope === 'delivery' && scope !== 'delivery') continue;
    if (u.kind === 'visual') {
      const v = selectVisual(ctx, u, { dir, changed, named, mapped, scope, screens });
      if (v.skip) { skipped.push({ unit: u.id, reason: v.skip }); continue; }
      const print = hashOf({ check: fingerprint(ctx, graph, u), design: v.visual.design.hash, screens: v.visual.screens, viewports: v.visual.viewports, threshold: v.visual.threshold });
      const prior = validEvidence(state, u, print, whole, delivery);
      selected.push({ whole, delivery, tree, unit: u, reason: v.reason, fingerprint: print, files: graph.closure(u).files.size, prior, action: prior?.status === 'PASSED' ? 'reuse' : 'run', visual: v.visual });
      continue;
    }
    const c = graph.closure(u);
    let reason = null;
    if (scope === 'delivery' && ctx.config.tests.deliveryScope === 'all') reason = 'required before delivery';
    else if (broad.length) reason = `shared file changed: ${broad[0]}`;
    else if (sensitive.length) reason = `sensitive area changed: ${sensitive[0]}`;
    else if (mapped.has('*') || mapped.has(u.id) || (u.file && [...mapped].some((m) => matchesAny(u.file, m)))) reason = 'project mapping';
    else if (named.some((n) => n === u.id || (u.file && matchesAny(u.file, n)))) reason = 'named by the task';
    // Documentation that nothing could read is left out of a test's uncertain closure (impact.mjs), so changing only such
    // documentation does not select it. Any other change does, also of a file outside the project list.
    else if (c.uncertain && changed.some((f) => !isProse(f) || c.files.has(f))) reason = `impact uncertain: ${c.uncertain}`;
    else if (gone.length) reason = `file removed: ${gone[0]}`;
    else { const hit = [...c.files].find((f) => touched.has(f)); if (hit) reason = hit === u.file ? 'the test changed' : `uses ${hit}`; }
    // A file that counts only by its name (a folder that markdown mentions): the fingerprint holds whether it is there, so a
    // result stays valid when only its content changed, and a new file makes the check run.
    if (!reason) { const hit = [...c.present ?? []].find((f) => touched.has(f)); if (hit) reason = `mentions ${hit}`; }
    // The dependency graph can only add a check (tests of verified tasks the change may affect), never drop one.
    if (!reason) reason = related.find((r) => r.all || r.pattern === u.id || (u.file && matchesAny(u.file, r.pattern)))?.reason ?? null;
    if (!reason) continue;
    const print = fingerprint(ctx, graph, u);
    const prior = validEvidence(state, u, print, whole, delivery);
    selected.push({ whole, delivery, tree, unit: u, reason, fingerprint: print, files: c.files.size, prior, action: prior?.status === 'PASSED' ? 'reuse' : 'run' });
  }
  const missing = named.filter((n) => !units.some((u) => n === u.id || (u.file && matchesAny(u.file, n))));
  const out = { selected, skipped, total: units.filter((u) => scope === 'delivery' || u.scope !== 'delivery').length, missing, selectionMs: Math.round(performance.now() - started), broad: broad.length > 0 || sensitive.length > 0 };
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

/**
 * Stop a check with everything it started. On Windows taskkill ends the tree; if taskkill itself cannot start, the error
 * is handled here (an unhandled one would end the runner) and the check's own process is stopped instead. Elsewhere the
 * check runs in a process group of its own, which is stopped as a whole. `spawnKill` stands in for spawn in tests.
 */
export function stopTree(child, { spawnKill = spawn } = {}) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const fallback = () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } };
    try { const k = spawnKill('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); k.on('error', fallback); } catch { fallback(); }
  } else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } } }
}
/**
 * After the check's own process ended, what it left running (a server holding a port, say) is stopped before anything
 * else runs, so a retry does not meet it. Outside Windows the check's process group is stopped; the group exists only
 * while one of its processes still lives. On Windows a process ID is reused quickly once its process ended, so nothing is
 * stopped by number there: the note says that a process was left behind.
 */
function stopLeftovers(child) {
  if (process.platform === 'win32' || !child.pid) return false;
  try { process.kill(-child.pid, 'SIGKILL'); return true; } catch { return false; }
}

/**
 * `extra` adds variables for this run only, such as where a visual check writes its screenshots. `limitMs` replaces the
 * check's own time limit when the total time for all attempts leaves less (`byBudget` then names that limit in the note),
 * and `graceMs` bounds the wait for the stopped process to let go of its output. Durations come from the monotonic clock.
 */
export async function execute(unit, dir, extra = {}, { limitMs = unit.timeoutSeconds * 1000, deadline = null, graceMs = 5000, byBudget = null, clock = () => performance.now() } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-run-'));
  const cmd = resolveCommand(unit.command);
  const cwd = insideRoot(dir, unit.cwd || '.').abs;
  const port = await freePort();
  // An inherited GIT_DIR (set by a Git hook, for example) would make a check that uses Git act on another repository.
  const env = { ...ownEnv(), TMP: tmp, TEMP: tmp, TMPDIR: tmp, DEVPILOT_TEST_PORT: String(port), CI: process.env.CI ?? '1', NO_COLOR: '1', FORCE_COLOR: '0' };
  delete env.NODE_TEST_CONTEXT; // set by an outer "node --test"; it would make an inner run report nothing
  for (const k of Object.keys(env)) if (k.startsWith('DEVPILOT_VISUAL_')) delete env[k]; // only what this run sets
  Object.assign(env, extra);
  const started = Date.now(); const t0 = clock();
  const r = await new Promise((resolve) => {
    let out = ''; let tail = ''; let cut = false; let timedOut = false; let timer = null; let late = null; let signal = null;
    const child = spawn(cmd.file, cmd.args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: !!cmd.verbatim, detached: process.platform !== 'win32' });
    const add = (b) => { if (out.length < OUTPUT_LIMIT) out += b; else { cut = true; tail = (tail + b).slice(-65_536); } }; // the totals are at the end
    child.stdout.setEncoding('utf8').on('data', add); child.stderr.setEncoding('utf8').on('data', add);
    // Whatever the check started and left behind is stopped as soon as the check is over (see stopLeftovers).
    const done = (x) => { clearTimeout(timer); clearTimeout(late); child.stdout.destroy(); child.stderr.destroy(); const stopped = stopLeftovers(child); resolve({ ...x, ...(x.left ? { leftStopped: stopped } : {}), out: cut ? `${out}\n[output cut at ${OUTPUT_LIMIT} characters]\n${tail}` : out, timedOut, signal }); };
    // A process that the check leaves behind keeps the output open. The check itself is over, so nobody waits for that process.
    const endsIn = (ms, code) => { clearTimeout(late); late = setTimeout(() => done({ code, left: true }), ms); };
    // Setting up took time too: with a deadline, the limit is what is left of it once the process runs, less the time to stop it.
    const lim = deadline === null ? limitMs : Math.min(limitMs, deadline - graceMs - clock());
    timer = setTimeout(() => { timedOut = true; stopTree(child); endsIn(graceMs, null); }, Math.max(1, lim));
    child.on('error', (e) => { out += `\n${e.message}`; done({ code: null, error: e.message }); });
    child.on('exit', (code, sig) => { clearTimeout(timer); signal = sig ?? null; endsIn(Math.min(3000, graceMs), code); });
    child.on('close', (code) => done({ code }));
  });
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a stray handle: the system cleans its temp folder */ }
  // Secrets the check got from the environment are taken out of its output before anything keeps it.
  for (const [k, v] of Object.entries(env)) if (SECRET_NAME.test(k) && v && v.length >= 8) r.out = r.out.split(v).join(`[redacted ${k}]`);
  const counts = countTests(r.out);
  let status = r.code === 0 ? 'PASSED' : 'FAILED'; let note = null;
  if (r.timedOut) { status = 'FAILED'; note = byBudget ? `Stopped after ${Math.round(limitMs / 100) / 10} seconds, at ${byBudget}` : `Stopped after ${unit.timeoutSeconds} seconds`; }
  else if (r.error) { status = 'FAILED'; note = `Could not start: ${r.error}`; }
  else if (status === 'PASSED' && counts && counts.passed + counts.failed === 0) { status = counts.skipped ? 'SKIPPED' : 'NOT_RUN'; note = counts.skipped ? 'Every test was skipped' : 'The command ran no tests'; }
  else if (status === 'PASSED' && counts?.passed === 1 && emptyFile(unit, dir, r.out)) { status = 'NOT_RUN'; note = 'The file contains no tests'; }
  else if (status === 'PASSED' && counts?.failed) { status = 'FAILED'; note = 'The command exited with 0 but reported failed tests'; }
  if (r.left && !r.timedOut) note = [note, `It left a process running that still holds its output${r.leftStopped ? '; that process was stopped' : process.platform === 'win32' ? '; it may still be running' : ''}`].filter(Boolean).join('. ');
  // Why it failed, from the time limit, the exit code, a signal and the output. A time limit is the runtime-limit class.
  const failure = status === 'FAILED' ? classifyFailure({ output: r.out, exitCode: r.code, signal: r.signal, timedOut: r.timedOut, error: r.error, counts }) : null;
  return { status, exitCode: r.code, counts, note, startedAt: nowIso(started), endedAt: nowIso(), durationMs: Math.round(clock() - t0), output: redact(r.out), timedOut: !!r.timedOut, signal: r.signal ?? null, failure, ...(r.timedOut && byBudget ? { budgetStopped: true } : {}) };
}

/** Wait `ms`, in steps of at most 250 ms, and stop early with the reason when `cancelled()` gives one. */
export async function cancellableWait(ms, cancelled = () => null, { sleep = (n) => new Promise((res) => setTimeout(res, n)), clock = () => performance.now() } = {}) {
  const end = clock() + ms;
  for (;;) { const why = cancelled(); if (why) return why; const left = end - clock(); if (left <= 0) return null; await sleep(Math.min(250, left)); }
}

/**
 * Run a check, and run it again while it fails for a transient reason (the machine, a service, a time limit), up to the
 * configured number of retries. A defect, and a permanent cause inside a retried class, is never retried. Every attempt is
 * returned, so none is hidden.
 *
 * With `settings.totalMs`, that is the budget for everything: the first attempt, each retry, the waits between them and
 * stopping a process that ran too long. It is measured on the monotonic clock, from the start of the first attempt. Each
 * attempt's time limit is cut so that stopping it still fits, a retry starts only when the time left after its wait is at
 * least what the last attempt took, and the record keeps the elapsed time and says when and why the budget ended the run.
 * Before every retry, and during its wait, the run checks that it was not cancelled (`cancelled()` gives a reason), that it
 * still owns the check (`owned()`), and that the files it depends on did not change (`moved()`).
 */
export async function executeWithRetries(unit, dir, { settings, moved = () => null, cancelled = () => null, owned = () => true, run = execute, sleep, clock = () => performance.now() } = {}) {
  const attempts = []; let stop = null; const t0 = clock(); const end = settings.totalMs ? t0 + settings.totalMs : null;
  const budget = `the total time limit of ${Math.round((settings.totalMs ?? 0) / 1000)} s for all attempts`;
  const delays = [];
  for (;;) {
    const own = unit.timeoutSeconds * 1000; let opts = { clock };
    if (end !== null) {
      const left = end - clock();
      if (left <= 0) { stop = `Not retried: ${budget} is used up`; break; }
      const graceMs = Math.min(5000, Math.max(200, Math.floor(left * 0.05)));
      const limitMs = Math.max(1, Math.min(own, left - graceMs));
      opts = { ...opts, graceMs, limitMs, deadline: end, byBudget: limitMs < own ? budget : null };
    }
    const r = await run(unit, dir, {}, opts); attempts.push(r);
    if (r.status !== 'FAILED') break;
    // A cause another attempt cannot fix (a missing program, a refused permission, a host name that does not resolve) is
    // said, so a reader of the evidence and the report sees why a check that retries got one attempt only.
    if (r.failure?.permanent && settings.retries >= attempts.length && settings.retryOn.includes(r.failure.class)) { stop = `Not retried: ${r.failure.permanent}`; break; }
    if (!mayRetry(r.failure, attempts.length, settings)) break;
    if (r.budgetStopped) { stop = `Not retried: ${budget} is used up`; break; }
    if (moved()) break;
    const why = cancelled(); if (why) { stop = `Not retried: ${why}`; break; }
    if (!owned()) { stop = 'Not retried: this run no longer holds the check, another process may run it'; break; }
    if (end !== null) {
      const need = settings.delayMs + Math.min(own, Math.max(1000, r.durationMs ?? 0));
      if (clock() + need > end) { stop = `Not retried: less of ${budget} is left than the wait and the last attempt took`; break; }
    }
    if (settings.delayMs) {
      const w0 = clock(); const why2 = await cancellableWait(settings.delayMs, () => cancelled() || (moved() ? 'project files changed' : null), { ...(sleep ? { sleep } : {}), clock });
      delays.push(Math.round(clock() - w0));
      if (why2) { stop = `Not retried: ${why2} during the wait before attempt ${attempts.length + 1}`; break; }
      if (!owned()) { stop = 'Not retried: this run no longer holds the check, another process may run it'; break; }
    }
  }
  const elapsedMs = Math.round(clock() - t0);
  const over = end !== null && clock() > end ? Math.round(clock() - end) : 0;
  const overNote = over ? `It ended ${over} ms after ${budget}: stopping the process took that long` : null;
  if (attempts.length === 0) return { status: 'FAILED', exitCode: null, counts: null, note: stop, startedAt: nowIso(), endedAt: nowIso(), durationMs: 0, elapsedMs, output: '', failure: { class: 'runtime-limit', transient: false, reason: stop } };
  const last = attempts.at(-1);
  if (attempts.length === 1) return { ...last, elapsedMs, note: [last.note, stop, overNote].filter(Boolean).join('. ') || null, ...(over ? { overBudgetMs: over } : {}) };
  const o = runOutcome(attempts);
  return { ...last, startedAt: attempts[0].startedAt, durationMs: attempts.reduce((n, a) => n + a.durationMs, 0), elapsedMs, note: [last.note, o.note, stop, overNote].filter(Boolean).join('. ') || null, outcome: o.outcome, ...(over ? { overBudgetMs: over } : {}),
    output: attempts.map((a, i) => `[attempt ${i + 1} of ${attempts.length}: ${a.status.toLowerCase()}${a.failure ? `, ${a.failure.class}` : ''}]\n${a.output}`).join('\n'),
    attempts: attempts.map((a, i) => ({ n: i + 1, status: a.status, exitCode: a.exitCode, failure: a.failure, durationMs: a.durationMs, ...(i > 0 ? { waitedMs: delays[i - 1] ?? 0 } : {}), note: a.note })) };
}

/**
 * The findings a run of this check can settle: a failure of the check itself, findings that ask for it as a required test,
 * and fixes of the task that wait for their check. Linked in the evidence record, so each result says what it was for.
 */
export function relatedFindings(d, item, unit) {
  if (!item) return [];
  const named = (f) => (f.tests ?? []).some((t) => t === unit.id || (unit.file && t === unit.file));
  return Object.values(d.findings).filter((f) => f.item === item.id && (f.key === `test:${unit.id}` || String(f.key ?? '').startsWith(`visual:${unit.id}:`) || named(f) || f.status === 'FIXED')).map((f) => f.id);
}
/** Acceptance criteria and findings of an evidence record. Records of earlier versions have none. */
export const evidenceLinks = (e) => ({ acceptance: e.acceptance ?? [], findings: e.findings ?? [] });

/**
 * Make the selected checks hold: reuse what is valid, run the rest. Two processes never run the same check on the same
 * content at once: the second waits for the first result. Returns one row per check.
 */
export async function runChecks(ctx, { dir, selection, item = null, purpose = 'task', commit = null, force = false, clean = false, machine = undefined }) {
  const results = []; const reliability = retrySettings(ctx.config);
  // Checks whose last result failed go first, so a fix is known to hold soonest; then the longest, so runners finish together.
  const last = new Map(); for (const e of Object.values(ctx.store.read().evidence ?? {})) if (!last.has(e.unit) || last.get(e.unit).n < e.n) last.set(e.unit, e);
  const failedLast = (s) => ['FAILED', 'FLAKY'].includes(last.get(s.unit.id)?.status);
  const queue = [...selection.selected].sort((a, b) => failedLast(b) - failedLast(a) || (last.get(b.unit.id)?.durationMs ?? 0) - (last.get(a.unit.id)?.durationMs ?? 0));
  const limit = testRunnerLimit(ctx.config, machine); const me = `${process.pid}-${shortId(3)}`;
  const auto = ctx.config.concurrency.testRunners === 'auto';
  // solo: run it alone even if its kind may run beside others (a check that failed beside others runs again alone).
  const claim = (s, solo = false) => ctx.store.transact((d) => {
    const key = `${s.unit.id}@${s.fingerprint.slice(0, 16)}`; const wkey = `waiting:${key}`;
    const now = ctx.now();
    for (const [k, r] of Object.entries(d.runs)) if (now - Date.parse(r.at) > (r.timeoutSeconds + 60) * 1000 || !processAlive(r.pid)) delete d.runs[k];
    const prior = force ? null : validEvidence(d, s.unit, s.fingerprint, s.whole, s.delivery);
    if (prior?.status === 'PASSED') {
      // A result reused for a delivery counts as that delivery's result too, for the readiness record (readiness.mjs).
      // deliveredN places it among the results by sequence, between the last recorded one and the next.
      if (purpose === 'delivery' && (s.delivery || s.whole)) Object.assign(prior, { deliveredAt: nowIso(now), deliveredN: (d.meta.evidenceSeq ?? 0) + 0.5 });
      if (d.runs[wkey]?.owner === me) delete d.runs[wkey];
      return { prior };
    }
    // The limit is worked out again for each start, so a run starts only while memory is free. A check that runs alone waits for
    // the others to finish, and nothing starts beside it (runsAlone). While it waits it holds a reservation (an entry marked
    // waiting, renewed at each try and removed with its process), so that no new check starts in the meantime and it is not
    // passed over again and again. One reservation at a time; another check that must run alone waits for it.
    const active = Object.values(d.runs).filter((r) => !r.waiting); const alone = solo || runsAlone(ctx.config, s.unit);
    const reserved = Object.entries(d.runs).some(([k, r]) => r.waiting && k !== wkey);
    if (alone && (active.length || reserved || d.runs[key])) {
      if (!reserved) d.runs[wkey] = { unit: s.unit.id, item: item?.id ?? null, owner: me, pid: process.pid, at: nowIso(now), resources: [], alone: true, waiting: true, timeoutSeconds: 30 };
      return { wait: true };
    }
    if (d.runs[key] || reserved || active.length >= testRunnerLimit(ctx.config, machine) || active.some((r) => r.alone)) return { wait: true };
    for (const res of s.unit.resources ?? []) if (active.filter((r) => r.resources.includes(res)).length >= (ctx.config.concurrency.resources[res] ?? 1)) return { wait: true };
    // shared: another check ran while this one did. Set on both sides once this one starts, so that each knows at its end.
    const shared = active.length > 0; for (const r of active) r.shared = true;
    const hold = s.unit.timeoutSeconds * (1 + reliability.retries) + Math.ceil(reliability.delayMs / 1000) * reliability.retries; // retries hold the claim too
    delete d.runs[wkey];
    d.runs[key] = { unit: s.unit.id, item: item?.id ?? null, owner: me, pid: process.pid, at: nowIso(now), resources: s.unit.resources ?? [], ...(alone ? { alone: true } : {}), ...(shared ? { shared: true } : {}), timeoutSeconds: reliability.totalMs ? Math.min(hold, Math.ceil(reliability.totalMs / 1000) + 5) : hold };
    return { key, alone };
  });
  const record = (s, r, key) => ctx.store.transact((d, emit) => {
    const n = (d.meta.evidenceSeq ?? 0) + 1; d.meta.evidenceSeq = n;
    const id = `E-${n}`;
    const failedBefore = Object.values(d.evidence).some((e) => e.unit === s.unit.id && e.status === 'FAILED');
    const log = path.posix.join('.devpilot', 'evidence', `${id}.log`);
    fs.mkdirSync(path.join(ctx.root, '.devpilot', 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(ctx.root, log), `$ ${s.unit.command.join(' ')}\n${r.output}\n[exit ${r.exitCode}${r.note ? `: ${r.note}` : ''}]\n`);
    d.evidence[id] = {
      id, n, unit: s.unit.id, kind: s.unit.kind, item: item?.id ?? null, cycle: item?.cycle ?? null, purpose, acceptance: (d.items[item?.id]?.acceptance ?? []).map((a) => a.id), findings: relatedFindings(d, item, s.unit), phase: purpose === 'delivery' ? 'delivery suite' : purpose === 'together' ? 'run together with the files of another task' : failedBefore ? 'corrected or repeated run' : 'first run', reason: s.reason, command: s.unit.command.join(' '),
      commit, fingerprint: s.fingerprint, tree: r.status === 'CHANGED' ? null : s.tree ?? null, ...(clean ? { clean: true } : {}), environment: environmentOf(ctx.config, s.unit), status: r.status, state: r.status === 'CHANGED' ? 'REQUIRES_RETEST' : r.status, exitCode: r.exitCode, counts: r.counts, note: r.note, startedAt: r.startedAt, endedAt: r.endedAt, durationMs: r.durationMs, ...(r.elapsedMs != null ? { elapsedMs: r.elapsedMs } : {}), ...(r.overBudgetMs ? { overBudgetMs: r.overBudgetMs } : {}), log, validity: r.status === 'CHANGED' ? 'not usable: files changed during the run' : 'valid',
      ...(r.visual ? { visual: r.visual } : {}),
      // A run that DevPilot's own total time budget cut short keeps its result and says so: it is no evidence about the check.
      ...(r.budgetStopped && r.status === 'FAILED' ? { budgetStopped: true } : {}),
      result: ['PASSED', 'FAILED'].includes(r.status) ? r.status : null, outcome: r.outcome ?? (r.status === 'CHANGED' ? 'changed' : String(r.status).toLowerCase()), failure: r.status === 'FAILED' ? (r.failure && r.budgetStopped ? { ...r.failure, budgetStopped: true } : r.failure) ?? (r.visual?.commandOk && r.visual.results?.some((x) => !x.error && x.verdict && x.verdict !== 'pass') ? { class: 'application-defect', transient: false, reason: 'the screens differ from the approved design' } : classifyFailure({ output: r.output, exitCode: r.exitCode, counts: r.counts })) : null,
      ...(r.attempts ? { attempts: r.attempts.slice(0, 12) } : {}),
    };
    // Different results on exactly this content in separate runs: the check is flaky, and this result does not count as passing.
    // Checks declared non-deterministic and visual checks are left out: their results are expected to vary, or are compared by pixels.
    // A run cut short by the total time budget is left out too, and flakyThreshold 0 turns the detection off.
    if (d.evidence[id].result && !d.evidence[id].budgetStopped && s.unit.deterministic !== false && !s.visual && reliability.flakyThreshold > 0) {
      const found = flakyEvidence(d.evidence, s.unit.id, s.fingerprint, reliability.flakyThreshold);
      if (found.flaky) {
        const f = recordFlaky(d, { unit: s.unit.id, fingerprint: s.fingerprint, found, now: ctx.now() });
        Object.assign(d.evidence[id], { status: 'FLAKY', state: 'FLAKY', failure: { class: 'flaky', transient: false, reason: `${found.changes} change(s) of result on the same content: ${found.passed} run(s) passed, ${found.failed} failed`, previous: d.evidence[id].failure }, note: [`Flaky: ${found.passed} run(s) passed and ${found.failed} failed on the same content (${found.runs.slice(-4).map((x) => `${x.id} ${x.result.toLowerCase()}`).join(', ')}). It does not count as passing`, r.note].filter(Boolean).join('. ') });
        emit('test.flaky', { item: item?.id, summary: `${s.unit.id} is flaky: ${f.passed} run(s) passed and ${f.failed} failed on the same content` });
      }
    }
    for (const e of Object.values(d.evidence)) if (e.unit === s.unit.id && e.n < n && e.validity === 'valid' && e.fingerprint !== s.fingerprint) Object.assign(e, { validity: 'superseded by newer content', state: 'INVALIDATED' });
    delete d.runs[key];
    emit('test.finished', { item: item?.id, summary: `${s.unit.id}: ${d.evidence[id].status.toLowerCase()}${r.outcome === 'passed-on-retry' ? ' on a retry' : ''}${r.counts ? ` (${r.counts.passed} passed, ${r.counts.failed} failed)` : ''}` });
    return d.evidence[id];
  });
  // A result belongs to the content it was worked out for. When files changed since then, it says nothing.
  const moved = (unit) => { const files = selection.graph?.moved(unit) ?? []; return files.length ? { status: 'CHANGED', exitCode: null, counts: null, note: `Project files changed while it was running: ${files.slice(0, 3).join(', ')}`, startedAt: nowIso(), endedAt: nowIso(), durationMs: 0, output: '' } : null; };
  // Before a retry: was the work paused, stopped or turned off since these checks started, and does this run still hold the claim?
  const at0 = ctx.store.read(); const run0 = at0.meta.run?.state ?? 'running'; const active0 = at0.meta.activation?.status !== 'INACTIVE';
  const cancelled = () => {
    const d = ctx.store.read(); const st = d.meta.run?.state ?? 'running';
    if (active0 && d.meta.activation?.status === 'INACTIVE') return 'DevPilot was turned off for this project';
    if (st !== run0 && st !== 'running') return `the work was ${st}`;
    if (item && !d.items[item.id]) return `task ${item.id} no longer exists`;
    return null;
  };
  const owned = (key) => ctx.store.transact((d) => { const r = d.runs[key]; if (!r || r.owner !== me) return false; r.at = nowIso(ctx.now()); return true; });
  const execute = async (s, c, settings = reliability) => {
    let r; try { r = moved(s.unit) ?? (s.visual ? await runVisual(ctx, s, dir, { item, purpose }) : await executeWithRetries(s.unit, dir, { settings, moved: () => moved(s.unit), cancelled, owned: () => owned(c.key) })); const now = r.status === 'CHANGED' ? null : moved(s.unit); if (now) r = { ...r, status: 'CHANGED', note: now.note }; } catch (e) { r = { status: 'FAILED', exitCode: null, counts: null, note: e.message, startedAt: nowIso(), endedAt: nowIso(), durationMs: 0, output: redact(e.message), failure: classifyFailure({ error: e.message }) }; }
    return r;
  };
  // With auto, waits grow from 150 ms to 1 s, so many waiting checks do not keep the state busy; with a number they stay 150 ms.
  // If a try fails (the state cannot be written), a reservation this run holds is given up before the error goes on.
  const giveUp = () => { try { ctx.store.transact((d) => { for (const [k, r] of Object.entries(d.runs)) if (r.waiting && r.owner === me) delete d.runs[k]; }); } catch { /* the stale cleanup removes it */ } };
  const claimed = async (s, solo = false) => { for (let n = 0; ; n++) { let c; try { c = claim(s, solo); } catch (e) { giveUp(); throw e; } if (!c.wait) return c; await new Promise((r) => setTimeout(r, auto ? Math.min(1000, Math.round(150 * 1.5 ** n)) : 150)); } };
  // A run that another check shared and that failed in a way sharing can cause is handed over, in one step, to a reservation to
  // run it again alone: nothing can start between the two, and a run that shared nothing is left as it is.
  const handOver = (s, c) => ctx.store.transact((d) => {
    const r = d.runs[c.key]; if (!r || r.owner !== me || !r.shared) return false;
    delete d.runs[c.key]; const wkey = `waiting:${c.key}`;
    if (!Object.values(d.runs).some((x) => x.waiting)) d.runs[wkey] = { unit: s.unit.id, item: item?.id ?? null, owner: me, pid: process.pid, at: nowIso(ctx.now()), resources: [], alone: true, waiting: true, timeoutSeconds: 30 };
    return true;
  });
  const worker = async () => {
    for (;;) {
      const s = queue.shift(); if (!s) return;
      for (;;) {
        let c = await claimed(s);
        if (c.prior) { results.push({ unit: s.unit.id, status: 'VALID_REUSED', evidence: c.prior.id, reason: s.reason, why: `Nothing this check depends on has changed since ${c.prior.id}` }); break; }
        let r = await execute(s, c);
        // With auto, a check that failed while another check ran beside it, in a way that check can cause (a conflict between
        // processes over a port, a file or a database, resource exhaustion, a time limit: sharingMayCause), runs once more alone,
        // unless retries are off (reliability.retries 0). That run gets one attempt. Only its result is recorded, with both runs
        // in it, and a check that also fails alone fails. A pass alone shows as a pass on a retry (a warning), like any other
        // retry. An assertion, a race inside the code and any other failure are never run again (test-reliability.md). The run
        // alone has what is left of the total time budget, and does not start when the work was stopped while it waited.
        const f = r.status === 'FAILED' ? r.failure ?? classifyFailure({ output: r.output, exitCode: r.exitCode, counts: r.counts }) : null;
        const left = reliability.totalMs ? reliability.totalMs - (r.durationMs ?? 0) : null;
        if (auto && f && !c.alone && !s.visual && !r.budgetStopped && (left === null || left > 0) && reliability.retries > 0 && sharingMayCause(f, r.output) && !cancelled() && handOver(s, c)) {
          const c2 = await claimed(s, true);
          if (cancelled()) { const ev = record(s, r, c2.key); results.push({ unit: s.unit.id, status: ev.status, evidence: ev.id, reason: s.reason, durationMs: ev.durationMs, note: ev.note, ...(failedLast(s) ? { afterFailure: true } : {}), ...(ev.failure ? { failure: ev.failure.class } : {}) }); break; }
          if (c2.prior) { results.push({ unit: s.unit.id, status: 'VALID_REUSED', evidence: c2.prior.id, reason: s.reason, why: `It failed beside other checks; meanwhile ${c2.prior.id} passed on the same content`, note: r.note ?? null }); break; }
          r = againAlone(r, await execute(s, c2, { ...reliability, retries: 0, totalMs: left })); c = c2;
        }
        const ev = record(s, r, c.key);
        results.push({ unit: s.unit.id, status: ev.status, evidence: ev.id, reason: s.reason, durationMs: ev.durationMs, note: ev.note, ...(failedLast(s) ? { afterFailure: true } : {}), ...(ev.failure ? { failure: ev.failure.class } : {}), ...(ev.outcome === 'passed-on-retry' ? { outcome: ev.outcome } : {}) });
        break;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
  return results.sort((a, b) => (a.unit < b.unit ? -1 : 1));
}
/** One result for a check that failed beside other checks and then ran alone: the second run decides, and both are kept. */
export function againAlone(first, second) {
  const one = (a) => (a.attempts ?? [{ status: a.status, exitCode: a.exitCode, failure: a.failure ?? null, durationMs: a.durationMs, note: a.note ?? null }]);
  return { ...second, startedAt: first.startedAt, durationMs: (first.durationMs ?? 0) + (second.durationMs ?? 0),
    note: [`The first run, beside other checks, failed${first.failure?.class ? ` (${first.failure.class})` : ''}; it ran again alone and ${String(second.status).toLowerCase()}`, second.note].filter(Boolean).join('. '),
    ...(second.status === 'PASSED' ? { outcome: 'passed-on-retry' } : {}),
    output: `[run 1 of 2, beside other checks: failed]\n${first.output ?? ''}\n[run 2 of 2, alone: ${String(second.status).toLowerCase()}]\n${second.output ?? ''}`,
    attempts: [...one(first).map((a) => ({ ...a, besideOthers: true })), ...one(second)].map((a, i) => ({ ...a, n: i + 1 })) };
}
/**
 * How many checks may run at once, in all processes of the project together. A number is used as it is. auto: half the
 * processors, at most 4, and no more than one for each free gigabyte of memory at the moment; always at least 1. Free memory is
 * what the process may still use where Node can tell (process.availableMemory, from Node 22), else what the system reports,
 * capped by a container limit less this process's own use (process.constrainedMemory; on Node 20 the checks already running
 * in the container are not subtracted).
 */
export function testRunnerLimit(config, { cpus = os.availableParallelism?.() ?? os.cpus().length, free = freeMemory() } = {}) {
  const v = config.concurrency.testRunners;
  if (v !== 'auto') return Math.max(1, Math.trunc(Number(v)) || 1);
  return Math.max(1, Math.min(4, Math.floor(cpus / 2), Math.floor(free / 2 ** 30)));
}
function freeMemory() {
  const limit = process.constrainedMemory?.() || Infinity;
  return Math.min(process.availableMemory?.() ?? os.freemem(), limit > 0 ? Math.max(0, limit - process.memoryUsage().rss) : Infinity);
}
/**
 * With auto, only file-based tests, lint and type checks run beside other checks. A build, an end-to-end, performance, visual or
 * other check, and a test that is not a single file (a whole suite), may write output or use ports and services that the others
 * use, so it runs alone. With a number, every check may run beside others, and declared resources keep them apart, as before.
 */
export const runsAlone = (config, unit) => config.concurrency.testRunners === 'auto' && !((unit.file && (unit.kind ?? 'test') === 'test') || ['lint', 'types'].includes(unit.kind));
/** Whether a change is documentation only, so that no check is needed for it. A check that covers one of the files still runs. */
export const proseOnly = (files) => files.length > 0 && files.every(isProse);

/**
 * What a set of results cost against running every one: failed checks run again, other affected checks run, results reused,
 * and the time the reused ones took when they last ran. Results that did not pass are counted as run, never as passed.
 */
export function runSummary(state, results) {
  // Only checks that ran to a result count as run; one stopped before it started (files changed) is not run.
  const ran = results.filter((r) => ['PASSED', 'FAILED', 'FLAKY'].includes(r.status)); const reused = results.filter((r) => r.status === 'VALID_REUSED');
  const out = { failedRerun: ran.filter((r) => r.afterFailure).length, impactedRun: ran.filter((r) => !r.afterFailure).length, reused: reused.length, notRun: results.length - ran.length - reused.length, ranMs: ran.reduce((a, r) => a + (r.durationMs ?? 0), 0), avoidedMs: reused.reduce((a, r) => a + (state?.evidence?.[r.evidence]?.durationMs ?? 0), 0) };
  out.text = `${out.failedRerun} failed check(s) run again, ${out.impactedRun} affected check(s) run, ${out.reused} result(s) reused${out.notRun ? `, ${out.notRun} not run` : ''}`;
  return out;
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
  // A tracked file with uncommitted changes of another task that holds it counts like a new one: the commit may need them (DP-037b).
  // In a check copy the committed version of such a file is used: recordTests drops the wait when a check that passed there
  // loads the importing file (FO-6), because then the commit works without the change.
  const changed = item.workspace ? new Set() : new Set(ctx.git.dirty().map((x) => toPosix(x.file)));
  const heldChange = (x) => changed.has(x) && ownerOf(ctx.state, item, x);
  // Only tasks that do work: a task split into smaller ones names their files too, but commits nothing itself.
  const other = (x) => leaves(ctx.state.items).find((o) => o.id !== item.id && o.files?.length && matchesAny(x, o.files) && !['committed', 'merged'].includes(o.delivery));
  for (const f of files) {
    const d = graph.direct(f);
    for (const x of d.deps) {
      if (seen.has(x) || (tracked.has(x) && !heldChange(x)) || mine.has(x) || x.startsWith('.devpilot/') || !(d.imports.has(x) || edited.has(x))) continue; seen.add(x);
      const o = other(x);
      if (o) out.waits.push({ file: x, task: o.id, from: f, ...(tracked.has(x) ? { tracked: true } : {}) });
      else if (item.workspace || edited.has(x)) out.own.push(x);
      else out.user.push(x); // in the shared folder: there before the task, or made by somebody the plugin cannot see
    }
  }
  return out;
}

/**
 * Checks whose import closure reaches a file with uncommitted changes of another task that holds it (DP-037a). Their
 * failure is not this task's: they wait until that task is committed or gives the file up. An uncertain closure counts as
 * reaching every such file, so it waits rather than blaming this task. Returns [{ unit, file, owner }].
 */
export function foreignClosure(ctx, item, selection, units) {
  if (item.workspace || !units.length) return [];
  const own = new Set(ctx.state.snapshots[item.snapshot]?.files ?? []);
  const held = ctx.git.dirty().map((x) => ({ file: toPosix(x.file), untracked: x.code === '??' })).filter((x) => !own.has(x.file)).map((x) => ({ ...x, owner: ownerOf(ctx.state, item, x.file)?.id })).filter((x) => x.owner);
  if (!held.length) return [];
  const out = [];
  for (const id of units) {
    const s = selection.selected.find((x) => x.unit.id === id); if (!s) continue;
    const c = (selection.sharedGraph ?? selection.graph).closure(s.unit);
    for (const h of held) {
      // An uncertain closure lists every file, so only a certain one names the held file for sure.
      // A new file in a folder that counts by its names (present) changes the check too.
      if (!c.uncertain && (c.files.has(h.file) || (h.untracked && c.present?.has(h.file)))) { out.push({ unit: id, file: h.file, owner: h.owner }); continue; }
      // A check copy holds the committed version of a tracked file, so only a new file of the other task, missing there, can be
      // the cause behind an uncertain closure. When the other task waits for this one, checkTogether decides (FO-4).
      if (c.uncertain && (!selection.copy || h.untracked)) out.push({ unit: id, file: h.file, owner: h.owner, uncertain: true });
    }
  }
  return out;
}

/** With `complete`, files that the change needs but Git ignores are listed too. */
export function taskSelection(ctx, item, { complete = false, copy = null } = {}) {
  const snap = ctx.state.snapshots[item.snapshot];
  // A separate working copy holds exactly the snapshot. In the shared folder the checks run in a check copy of the content the
  // task is committed with (copy: { dir, tree }, ext2 ii), so other tasks' uncommitted files are not part of them.
  const selection = selectChecks(ctx, { dir: copy?.dir ?? taskDir(ctx, item), changed: snap?.files ?? [], named: item.tests, tree: copy?.tree ?? (item.workspace ? snap?.tree ?? null : null), screens: refsOf(ctx.state.items, item).screens, related: relatedTests(ctx, item, snap?.files ?? []) });
  // What the working folder holds (left-out and outside files, other tasks' files a check reaches) is read there, not in the copy.
  const shared = copy && complete ? buildGraph(ctx, taskDir(ctx, item)).graph : selection.graph; selection.sharedGraph = shared;
  if (complete) { selection.ignored = leftOut(ctx, item, shared.notTracked(snap?.files ?? [])); selection.outside = outsideImports(ctx, item, shared, snap?.files ?? []); }
  selection.copy = !!copy;
  // A check that is itself an uncommitted file of another task that holds it is that task's check, not part of this task's
  // content: it is neither run nor required for this task (T8).
  if (!item.workspace && selection.selected.length) {
    const own = new Set(snap?.files ?? []); const theirs = new Map();
    // Only a new file that HEAD does not have: a check HEAD has is run in its committed version against this task (FO-1).
    for (const x of ctx.git.dirty()) { const f = toPosix(x.file); const o = x.code === '??' && !own.has(f) && ownerOf(ctx.state, item, f); if (o) theirs.set(f, o.id); }
    if (theirs.size) selection.selected = selection.selected.filter((s) => { const o = s.unit.file && theirs.get(toPosix(s.unit.file)); if (o) selection.skipped.push({ unit: s.unit.id, reason: `a check of ${o}, which is not committed yet` }); return !o; });
  }
  selection.foreign = (units) => foreignClosure(ctx, item, selection, units);
  return selection;
}

/**
 * Tasks whose waits point at each other would wait for ever (FO-4, FO-10): two checks that each reach the other task's
 * uncommitted files, or a check that waits for a task that is committed only after this one. Such a check runs once more on
 * the content they are committed with together: this task's, with the files of the others the engine names in
 * checkWait.together and of the tasks that wait for this one. Fails there too: the missing files do not explain the failure,
 * and recordTests makes it this task's finding. Passes there: the tasks need each other, and they get a blocker. The run has a
 * fingerprint of its own, so it is never taken as a result of any task alone.
 */
export async function checkTogether(ctx, item, selection, results) {
  const failed = results.filter((r) => !['PASSED', 'VALID_REUSED'].includes(r.status)).map((r) => r.unit);
  if (!selection.copy || !failed.length || !selection.foreign) return;
  const d = ctx.state; const waits = selection.foreign(failed);
  const named = new Set(item.checkWait?.snapshot === item.snapshot ? item.checkWait.together?.with ?? [] : []);
  const peer = (w) => named.has(w.owner) || checkWaitOf(d, d.items[w.owner] ?? {}).includes(item.id);
  const units = uniq(waits.map((w) => w.unit)).filter((u) => waits.filter((w) => w.unit === u).every(peer));
  const open = (o) => o && d.snapshots[o.snapshot] && !['committed', 'merged'].includes(o.delivery);
  const others = uniq([...waits.filter((w) => units.includes(w.unit)).map((w) => w.owner), ...named]).map((id) => d.items[id]).filter(open);
  if (!units.length || !others.length) return;
  selection.togetherWith = others.map((o) => o.id);
  const c = combinedContent(ctx, item, others); const dir = openCheckCopy(ctx, c.commit);
  try {
    const selected = selection.selected.filter((s) => units.includes(s.unit.id)).map((s) => ({ ...s, tree: c.tree, fingerprint: hashOf({ together: s.fingerprint, tree: c.tree }), reason: `run again together with the files of ${others.map((o) => o.id).join(', ')}` }));
    const again = await runChecks(ctx, { dir, selection: { ...selection, selected }, item, purpose: 'together', commit: c.commit, force: true });
    selection.together = Object.fromEntries(again.map((r) => [r.unit, { status: r.status, evidence: r.evidence, with: others.map((o) => o.id) }]));
  } finally { closeCheckCopy(ctx, dir); }
}

// ---- visual checks ------------------------------------------------------------------------------------------------------
// A check of kind "visual" runs the project's own screenshot command (DevPilot bundles no browser). The command gets
// DEVPILOT_VISUAL_OUT (an empty folder), DEVPILOT_VISUAL_SCREENS (S-n IDs, comma separated) and DEVPILOT_VISUAL_VIEWPORTS
// (widths), and writes <S-n>-<width>.png for each. Run once more with DEVPILOT_VISUAL_PROTOTYPE set to the approved
// prototype, it renders the expected images. Those are kept per approved version, so they are made once.

const VISUAL_DIR = `${ARTIFACT_DIR}/visual-tests`;
const isFile = (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile();
const safeName = (x) => String(x ?? '').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'run';

/** The approved UI design a visual check compares with, or { reason } when there is none that can be used. */
export function approvedDesign(root) {
  const v = approvedVersion(readManifest(root), 'ui-design');
  if (!v) return { reason: 'there is no approved UI design to compare with' };
  if (!v.files.some((f) => f.path === 'prototype/index.html')) return { reason: `UI design version ${v.v} has no prototype` };
  let prototype; try { prototype = artifactFile(root, 'ui-design', v.v, 'prototype/index.html'); } catch (e) { return { reason: `the approved prototype cannot be used: ${e.message}` }; }
  let screensFile = null; try { screensFile = artifactFile(root, 'ui-design', v.v, 'screens.json'); } catch { /* the screens are known from the manifest */ }
  return { v: v.v, hash: v.hash, screens: v.ids?.screens ?? [], prototype, screensFile };
}

/** Is a visual check needed: when the task builds screens, or a file that changes what users see was changed. */
function selectVisual(ctx, u, { dir, changed, named, mapped, scope, screens }) {
  const design = approvedDesign(ctx.root ?? dir); if (design.reason) return { skip: design.reason };
  const asked = Array.isArray(screens) ? screens : []; const own = asked.filter((x) => design.screens.includes(x)); const all = design.screens;
  let reason = null; let list = own.length ? own : all;
  if (scope === 'delivery' && ctx.config.tests.deliveryScope === 'all') { reason = 'required before delivery'; list = all; }
  else if (mapped.has('*') || mapped.has(u.id)) reason = 'project mapping';
  else if (named.includes(u.id)) reason = 'named by the task';
  else if (own.length) reason = `the task builds ${own.join(', ')}`;
  else { const hit = frontendChanges(changed, u)[0]; if (hit) { reason = `frontend file changed: ${hit}`; list = all; } }
  if (!reason) return { skip: asked.length ? `the screens the task names (${asked.join(', ')}) are not in approved UI design version ${design.v}, and no frontend file changed` : 'the task names no screen and changes no frontend file' };
  if (!list.length) return { skip: `approved UI design version ${design.v} defines no screens` };
  const { threshold, viewports } = visualSettings(u);
  return { reason, visual: { screens: list, viewports, threshold, design: { v: design.v, hash: design.hash }, prototype: design.prototype, screensFile: design.screensFile } };
}

/** Project files the command names, such as the screenshot script, by content: a changed script renders the prototype again. */
function commandFiles(dir, unit) {
  const cwd = path.resolve(dir, unit.cwd || '.'); const out = {};
  for (const a of unit.command.slice(1)) {
    const p = path.resolve(cwd, a.replace(/^--?[\w-]+=/, '')); const rel = path.relative(dir, p);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const st = fs.statSync(p, { throwIfNoEntry: false }); if (st?.isFile() && st.size <= 2 * 1024 * 1024) out[toPosix(rel)] = hashOf(fs.readFileSync(p).toString('base64'));
  }
  return out;
}

/** SHA-256 of the expected images of one folder as the state recorded them when they were rendered, by file name. */
function recordedExpected(ctx, rel) {
  let ev = {}; try { ev = ctx.state?.evidence ?? {}; } catch { /* without a state nothing was recorded */ }
  const out = {};
  for (const e of Object.values(ev).sort((a, b) => (a?.n ?? 0) - (b?.n ?? 0))) { const x = e?.visual?.expected; if (x?.dir === rel && x.hashes && typeof x.hashes === 'object') Object.assign(out, x.hashes); }
  return out;
}
const hashesOf = (abs, names) => Object.fromEntries(names.filter((n) => isFile(path.join(abs, n))).map((n) => [n, sha256(fs.readFileSync(path.join(abs, n)))]));

/**
 * Expected images of the approved prototype. Rendered only for the screens and widths that are missing for this version.
 * An image is reused only while it has the hash recorded in the state when it was rendered. One that differs was changed
 * outside DevPilot (the project's screenshot command could write there): it is rendered again and named in `changed`.
 */
async function renderExpected(ctx, s, dir, vars) {
  const root = ctx.root ?? dir; const v = s.visual;
  const key = hashOf({ design: v.design.hash, command: s.unit.command, cwd: s.unit.cwd ?? '.', files: commandFiles(dir, s.unit) }).slice(0, 16);
  const rel = path.posix.join(VISUAL_DIR, 'expected', `v${v.design.v}-${key}`); const abs = path.join(root, rel);
  const names = v.screens.flatMap((sc) => v.viewports.map((w) => `${sc}-${w}.png`)); const known = recordedExpected(ctx, rel); const changed = [];
  for (const [n, h] of Object.entries(hashesOf(abs, names))) { if (known[n] === h) continue; if (known[n]) changed.push(n); fs.rmSync(path.join(abs, n), { force: true }); } // an image without a record is not trusted either
  const missing = v.screens.filter((sc) => v.viewports.some((w) => !isFile(path.join(abs, `${sc}-${w}.png`))));
  if (!missing.length) return { rel, abs, reused: true, exitCode: null, durationMs: 0, note: null, output: '', hashes: hashesOf(abs, names), changed };
  const tmp = `${abs}.${shortId()}.tmp`; fs.mkdirSync(tmp, { recursive: true }); fs.mkdirSync(abs, { recursive: true });
  let r;
  try {
    r = await execute(s.unit, dir, { ...vars, DEVPILOT_VISUAL_SCREENS: missing.join(','), DEVPILOT_VISUAL_OUT: tmp, DEVPILOT_VISUAL_PROTOTYPE: v.prototype });
    // Only a render that succeeded is kept, so a broken one is not reused for this version.
    if (r.exitCode === 0 && r.status !== 'FAILED') for (const sc of missing) for (const w of v.viewports) { const n = `${sc}-${w}.png`; if (isFile(path.join(tmp, n)) && !isFile(path.join(abs, n))) fs.renameSync(path.join(tmp, n), path.join(abs, n)); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); }
  const ok = r.exitCode === 0 && r.status !== 'FAILED';
  fs.writeFileSync(path.join(abs, `render-${Date.now()}.json`), `${JSON.stringify({ design: v.design, prototype: toPosix(path.relative(root, v.prototype)), command: s.unit.command.join(' '), screens: missing, viewports: v.viewports, exitCode: r.exitCode, status: r.status, note: r.note, durationMs: r.durationMs, at: nowIso() }, null, 2)}\n`);
  return { rel, abs, reused: false, exitCode: r.exitCode, durationMs: r.durationMs, note: ok ? null : `rendering the prototype failed: ${r.note ?? `exit code ${r.exitCode}`}`, output: r.output, hashes: hashesOf(abs, names), changed };
}

const describeRow = (x) => `${x.screen} at ${x.width}px: ${x.error ? `not compared: ${x.error}` : x.layout ? `layout difference: the screenshot is ${x.layout.actual.width}x${x.layout.actual.height}, the prototype ${x.layout.expected.width}x${x.layout.expected.height}` : `${percent(x.diffRatio)} of pixels differ (threshold ${percent(x.threshold)}): ${x.verdict === 'pass' ? 'within the threshold' : x.verdict === 'difference' ? 'above the threshold' : 'above three times the threshold'}`}`;

/** Take the screenshots, render the prototype when needed, and compare. Returns a result like execute(), with `visual`. */
async function runVisual(ctx, s, dir, { item, purpose }) {
  const root = ctx.root ?? dir; const v = s.visual; const started = Date.now();
  const rel = path.posix.join(VISUAL_DIR, safeName(item?.id ?? purpose), `run-${nowIso(started).replace(/[:.]/g, '-')}-${shortId(2)}`); const out = path.join(root, rel);
  fs.mkdirSync(out, { recursive: true });
  const vars = { DEVPILOT_VISUAL_SCREENS: v.screens.join(','), DEVPILOT_VISUAL_VIEWPORTS: v.viewports.join(','), ...(v.screensFile ? { DEVPILOT_VISUAL_SCREENS_FILE: v.screensFile } : {}) };
  const expected = await renderExpected(ctx, s, dir, vars);
  // The comparison uses the expected images as they were checked, held in memory: the screenshot command runs next and
  // could write into the folder. What it changed there is put back and reported.
  const held = new Map(Object.keys(expected.hashes).map((n) => [n, fs.readFileSync(path.join(expected.abs, n))]));
  const r = await execute(s.unit, dir, { ...vars, DEVPILOT_VISUAL_OUT: out });
  for (const [n, buf] of held) { const p = path.join(expected.abs, n); if (!isFile(p) || sha256(fs.readFileSync(p)) !== expected.hashes[n]) { expected.changed.push(n); fs.writeFileSync(p, buf); } }
  // What counts is the exit code and the images. A screenshot script need not report tests in a form that is counted.
  const commandOk = r.exitCode === 0 && r.status !== 'FAILED'; const results = [];
  const at = (p) => toPosix(path.relative(root, p));
  if (commandOk) {
    for (const screen of v.screens) for (const width of v.viewports) {
      const name = `${screen}-${width}.png`; const a = path.join(out, name); const e = path.join(expected.abs, name);
      const row = { screen, width, diffRatio: null, threshold: v.threshold, pass: false, verdict: null, expected: at(e), actual: at(a) };
      if (!isFile(a)) row.error = `the screenshot command did not write ${name}`;
      else if (!held.has(name)) row.error = `there is no expected image ${name}${expected.note ? `: ${expected.note}` : ': the prototype render did not write it'}`;
      else {
        const c = comparePng(held.get(name), fs.readFileSync(a), { diff: true });
        if (!c.ok) row.error = `${c.which} image: ${c.error}`;
        else if (c.layout) Object.assign(row, { layout: c.layout, verdict: 'must-fix' });
        else {
          Object.assign(row, { diffRatio: c.diffRatio, differing: c.differing, pixels: c.width * c.height, verdict: visualVerdict(c.diffRatio, v.threshold) }); row.pass = row.verdict === 'pass';
          if (c.differing) { const file = path.join(out, `${screen}-${width}.diff.png`); fs.writeFileSync(file, encodePng(c.diffImage)); row.diffImage = at(file); }
        }
      }
      results.push(row);
    }
  }
  const visual = { out: rel, design: v.design, screens: v.screens, viewports: v.viewports, threshold: v.threshold, commandOk, expected: { dir: expected.rel, reused: expected.reused, exitCode: expected.exitCode, durationMs: expected.durationMs, note: expected.note, hashes: expected.hashes, ...(expected.changed.length ? { changed: uniq(expected.changed) } : {}) }, screenshots: { exitCode: r.exitCode, durationMs: r.durationMs }, results };
  fs.writeFileSync(path.join(out, 'result.json'), `${JSON.stringify({ unit: s.unit.id, task: item?.id ?? null, command: s.unit.command.join(' '), ...visual }, null, 2)}\n`);
  // Older runs of this task beyond the configured number go. Baselines and runs that something names are never deleted.
  try { let state = null; try { state = ctx.state; } catch { /* without a state only the newest runs are kept */ } pruneVisualRuns(root, { keep: ctx.config?.retention?.visualRuns, state, current: rel }); } catch { /* retention never fails a check */ }
  const errors = results.filter((x) => x.error); const must = results.filter((x) => x.verdict === 'must-fix'); const above = results.filter((x) => x.verdict === 'difference');
  let status = 'PASSED'; let note = null;
  if (!commandOk) { status = 'FAILED'; note = `The screenshot command failed: ${r.note ?? `exit code ${r.exitCode}`}`; }
  else if (errors.length) { status = 'FAILED'; note = `${errors.length} comparison(s) could not be made. ${describeRow(errors[0])}`; }
  else if (must.length) { status = 'FAILED'; note = `Visual difference: ${must.slice(0, 3).map(describeRow).join('; ')}`; }
  else if (above.length) note = `${above.length} screenshot(s) differ above the threshold but within three times it: ${above.slice(0, 3).map(describeRow).join('; ')}`;
  const output = [expected.reused ? `[prototype render] reused ${expected.rel}` : `[prototype render] exit ${expected.exitCode}\n${expected.output}`, `[screenshots] exit ${r.exitCode}\n${r.output}`, `[comparison] ${rel}/result.json`, ...results.map(describeRow)].join('\n');
  return { status, exitCode: r.exitCode, counts: r.counts, note, startedAt: nowIso(started), endedAt: nowIso(), durationMs: Date.now() - started, output: redact(output), visual };
}

/**
 * Findings for the visual differences in these results, for the step that turns test results into findings. One per
 * screen and width above the threshold, so the fixer gets the exact files. must-fix (above three times the threshold, or
 * a different size) is high and blocks; otherwise medium. A medium difference whose risk the user accepted is not raised
 * again unless it grew. `covers` lists the checks whose failure these findings fully explain, so no second finding is
 * needed for the failed check itself.
 */
export function visualProblems(d, item, results) {
  const problems = []; const covers = new Set();
  for (const r of results) {
    const e = r.evidence ? d.evidence[r.evidence] : null; const v = e?.visual; if (!v || !Array.isArray(v.results)) continue;
    // Expected images that did not have their recorded hash. They were rendered again or put back, so the comparison is
    // sound; the finding says that something outside DevPilot wrote there. Low severity: nothing for a fixer to change.
    const changed = Array.isArray(v.expected?.changed) ? v.expected.changed : [];
    if (changed.length) problems.push({ key: `visual-expected:${r.unit}`, unit: r.unit, source: 'test', category: VISUAL_CATEGORY, responsibility: 'R5', severity: 'low', must: false, tests: [r.unit],
      title: `The expected images of ${r.unit} were changed outside DevPilot: ${changed.slice(0, 6).join(', ')}`, expected: `The images rendered from UI design version ${v.design?.v} keep the SHA-256 recorded when they were rendered`, actual: `${changed.length} image(s) in ${v.expected.dir} had another content. They were rendered again or restored before the comparison`, evidence: `${r.evidence}: ${v.expected.dir}`,
      correction: 'Check what writes into .devpilot/artifacts/visual-tests (for example the screenshot command writing to a fixed folder instead of DEVPILOT_VISUAL_OUT) and stop it' });
    const diffs = v.results.filter((x) => !x.error && ['difference', 'must-fix'].includes(x.verdict));
    if (diffs.length && v.commandOk && !v.results.some((x) => x.error)) covers.add(r.unit);
    for (const x of diffs) {
      const key = `visual:${r.unit}:${x.screen}-${x.width}`; const must = x.verdict === 'must-fix';
      const accepted = item && Object.values(d.findings).find((f) => f.item === item.id && f.key === key && f.status === 'ACCEPTED_RISK');
      if (accepted && !must && typeof accepted.measured?.diffRatio === 'number' && x.diffRatio <= accepted.measured.diffRatio) continue;
      const files = [`result: ${v.out}/result.json`, `expected: ${x.expected}`, `actual: ${x.actual}`, ...(x.diffImage ? [`difference: ${x.diffImage}`] : [])];
      problems.push({
        key, unit: r.unit, source: 'test', category: VISUAL_CATEGORY, responsibility: 'R5', severity: must ? 'high' : 'medium', must, tests: [r.unit],
        title: x.layout ? `${x.screen} at ${x.width}px: layout difference from the approved prototype (${x.layout.actual.width}x${x.layout.actual.height} instead of ${x.layout.expected.width}x${x.layout.expected.height})` : `${x.screen} at ${x.width}px: ${percent(x.diffRatio)} of pixels differ from the approved prototype (threshold ${percent(x.threshold)})`,
        expected: `The screen matches UI design version ${v.design.v} within ${percent(x.threshold)} of pixels`,
        actual: describeRow(x), evidence: `${r.evidence}: ${files.join('; ')}`,
        correction: `Compare ${x.actual} with ${x.expected}${x.diffImage ? ` (differences in red in ${x.diffImage})` : ''} and change the screen to match the approved design. If the difference is intended, it needs a design revision`,
        measured: { screen: x.screen, width: x.width, diffRatio: x.diffRatio, threshold: x.threshold, layout: x.layout ?? null },
      });
    }
  }
  return { problems, covers };
}
