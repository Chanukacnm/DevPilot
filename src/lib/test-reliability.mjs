// Why a check failed, whether one more attempt may help, and whether a check is flaky.
//
// A failure gets one class, read from what was recorded: a time limit, a program that could not start, the exit code, a
// signal and the output. Nothing else is guessed: a failure that shows none of the known causes stays "unknown".
// Only failures that the machine or a service around the check explains are tried again, a bounded number of times, and
// every attempt stays in the evidence. A check is flaky only when separate runs on exactly the same content (the same
// fingerprint: command, files, configuration and environment) gave different results. One attempt that failed and a retry
// that passed is not enough. A flaky check never counts as passing.
import { clip, nowIso } from './util.mjs';

export const FAILURE_CLASSES = ['application-defect', 'test-defect', 'configuration', 'environment', 'dependency', 'resource', 'concurrency', 'external-service', 'authentication', 'flaky', 'runtime-limit', 'unknown'];
export const CLASS_TITLES = {
  'application-defect': 'application defect', 'test-defect': 'test defect', configuration: 'configuration', environment: 'environment', dependency: 'dependency', resource: 'resource exhaustion',
  concurrency: 'concurrency conflict', 'external-service': 'external service', authentication: 'authentication', flaky: 'flaky test', 'runtime-limit': 'runtime limit', unknown: 'unknown',
};
/** Classes another attempt can solve without a change to the code or the test. The only ones that are retried. */
export const TRANSIENT = new Set(['environment', 'resource', 'external-service', 'runtime-limit']);
/**
 * Failures that another check running at the same time can cause: resource exhaustion, a time limit, or a conflict between
 * processes over a port, a file, a lock or a database. A race inside the code under test (a data race, a deadlock, a
 * concurrent modification) is not one of them, also when the same output shows a conflict between processes too. With concurrency.testRunners auto, a check that failed so while another check
 * ran beside it runs once more alone (testing.mjs).
 */
const BETWEEN_PROCESSES = /\bEADDRINUSE\b|address already in use|\bEBUSY\b|resource busy or locked|database is locked|\bSQLITE_BUSY\b|lock wait timeout|could not obtain lock/i;
const INSIDE = /WARNING: DATA RACE|\bdeadlock\b|ConcurrentModificationException|could not serialize access/i;
export const sharingMayCause = (failure, output = '') => { const text = excerpt(String(output)); return !!failure && !failure.permanent && !failure.mixed && !INSIDE.test(text) && (['resource', 'runtime-limit'].includes(failure.class) || (failure.class === 'concurrency' && BETWEEN_PROCESSES.test(text))); };
/** Failures that something outside the test explains. They are no evidence that the test itself gives changing results. */
const OUTSIDE = new Set(['configuration', 'environment', 'dependency', 'resource', 'external-service', 'authentication']);

// Checked in this order, because one output can name more than one thing. Each expression runs in linear time: no nested
// quantifiers, and every gap between two words is bounded.
const PATTERNS = [
  ['resource', /\b(?:ENOSPC|EMFILE|ENFILE|ENOMEM)\b|no space left on device|disk (?:is )?full|heap out of memory|out of memory|cannot allocate memory|too many open files|\bMemoryError\b|OutOfMemoryError|quota exceeded/i, 'the machine ran out of disk space, memory or open files'],
  ['authentication', /\b401 Unauthori[sz]ed|\b403 Forbidden|authentication (?:failed|required|error)|invalid (?:api[ _-]?key|token|credentials)|(?:token|credentials?) (?:has |have )?expired|bad credentials|not logged in|login required|permission denied \(publickey/i, 'access was refused: credentials are missing, wrong or expired'],
  ['concurrency', /\bEADDRINUSE\b|address already in use|\bEBUSY\b|resource busy or locked|database is locked|\bSQLITE_BUSY\b|\bdeadlock\b|lock wait timeout|could not obtain lock|WARNING: DATA RACE|ConcurrentModificationException|could not serialize access/i, 'two runs or processes got in each other\'s way (a port, a lock or a shared file)'],
  ['dependency', /Cannot find package '|Cannot find module '[^'./\\][^':]{0,200}'|ModuleNotFoundError: No module named|\bERESOLVE\b|\bETARGET\b|No matching version found|could not resolve dependencies|unresolved import|no required module provides package|Could not find artifact|Unable to find package/i, 'a package the project needs is missing or cannot be resolved'],
  ['configuration', /invalid configuration|configuration (?:error|is invalid)|unknown (?:option|argument|compiler option)|unrecognized (?:option|arguments?)|Validation Error:|\berror TS5\d{3}\b|failed to load config|cannot find config|environment variable [\w-]{1,100} (?:is )?(?:not set|missing|required)|missing required environment variable/i, 'the test runner or the project is configured in a way it cannot run'],
  ['environment', /command not found|is not recognized as an internal or external command|is not recognized as the name of a cmdlet|executable (?:file )?not found|spawn [^\s]{1,200} ENOENT|\bEACCES\b|\bEPERM\b|permission denied|operation not permitted|unsupported engine|\bEAGAIN\b|resource temporarily unavailable|\bETXTBSY\b|text file busy/i, 'a program, file or permission the check needs is missing on this machine, or the machine was briefly busy'],
  ['external-service', /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b|socket hang up|could not resolve host|\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)\b|429 Too Many Requests|rate limit (?:exceeded|reached)|service unavailable/i, 'a service outside the project did not answer or failed'],
  ['runtime-limit', /Timeout of \d+ ?ms exceeded|Exceeded timeout of \d+ ?ms|test timed out|panic: test timed out|timed out after \d+/i, 'a test ran past its time limit'],
  ['test-defect', /"(?:before|after) (?:all|each)" hook|\bin (?:beforeAll|beforeEach|afterAll|afterEach)\b|fixture '[^']{1,200}' not found|\b(?:describe|it|test|expect) is not defined\b|obsolete snapshot|\bERROR collecting\b|errors? during collection/i, 'the test code itself failed before or around its assertions (a hook, a fixture or the runner setup)'],
  ['application-defect', /AssertionError|\bERR_ASSERTION\b|expect\(received\)|^--- FAIL: |panicked at|assertion `[^`]{1,200}` failed|\bAssert\.\w{1,40} failed/im, 'an assertion failed: the code does not do what the test expects'],
];

const ASSERTION = PATTERNS.find(([cls]) => cls === 'application-defect')[1];
// Causes inside a class that is otherwise retried, which another attempt cannot fix: a missing program, a refused
// permission, an unsupported engine, a host name that does not resolve (nearly always a wrong address in the configuration).
// These are never retried, whatever retryOn says. Each says why.
const PERMANENT = [
  [/command not found|is not recognized as (?:an internal or external command|the name of a cmdlet)|executable (?:file )?not found|spawn [^\s]{1,200} ENOENT/i, 'the program does not exist on this machine; another attempt finds the same'],
  [/\bEACCES\b|\bEPERM\b|permission denied|operation not permitted/i, 'a permission was refused; another attempt gets the same answer'],
  [/unsupported engine/i, 'the installed runtime is not one the project supports'],
  [/\bENOTFOUND\b|could not resolve host/i, 'a host name does not resolve; that is nearly always a wrong address in the configuration'],
];
const permanentWhy = (text) => PERMANENT.find(([re]) => re.test(text))?.[1] ?? null;
// Words that show a line is part of a failed expectation: the value a test got, not something that happened to the run.
const EXPECTATION = /AssertionError|ERR_ASSERTION|expect\(|\bExpected\b|\bReceived\b|\bexpected\b[^\n]{0,200}\bto\b|!==|\bto(?:Be|Equal|StrictEqual|Match)\b|\bassert\w{0,20}\(/;
/** Is the line of this match, or one of the 3 lines before it, part of a failed expectation? */
function insideExpectation(text, index) {
  let from = index; for (let n = 0; n < 4 && from > 0; n++) { const p = text.lastIndexOf('\n', from - 1); from = p < 0 ? 0 : p; if (p < 0) break; }
  const to = text.indexOf('\n', index); return EXPECTATION.test(text.slice(from, to < 0 ? undefined : to));
}
const TIMEOUT_CODES = new Map([[124, 'the command was stopped by its time limit (exit code 124)']]);
const ENVIRONMENT_CODES = new Map([[127, 'the program was not found (exit code 127)'], [126, 'the program could not be run (exit code 126)'], [9009, 'the program was not found (exit code 9009)']]);

/** Only the start and the end of a very long output are read; that is where runners print causes and totals. */
const excerpt = (t) => (t.length > 300_000 ? `${t.slice(0, 100_000)}\n${t.slice(-200_000)}` : t);

/**
 * The class of a failure in the output of a command or a CI job. `timedOut` and `error` (could not start) come from the
 * runner; `counts` are the test totals when they were read. Returns { class, transient, reason }.
 */
export function classifyFailure({ output = '', exitCode = null, signal = null, timedOut = false, error = null, counts = null } = {}) {
  const signals = [];
  const out = (cls, reason, { permanent = null, mixed = false } = {}) => ({
    class: cls, transient: TRANSIENT.has(cls) && !permanent, reason: clip(reason, 300),
    ...(permanent && TRANSIENT.has(cls) ? { permanent: clip(permanent, 200) } : {}), ...(mixed ? { mixed: true } : {}),
    ...(signals.length > 1 ? { signals: signals.slice(0, 5) } : {}),
  });
  if (timedOut) return out('runtime-limit', 'the command was stopped after its time limit');
  const text = excerpt(String(output ?? '').replace(/\x1b\[[0-9;]*m/g, ''));
  if (error) { const e = String(error); const hit = PATTERNS.find(([, re]) => re.test(e)); return out(hit ? hit[0] : 'environment', `it could not start: ${hit ? hit[2] : clip(e, 120)}`, { permanent: permanentWhy(e) }); }
  if (TIMEOUT_CODES.has(exitCode)) return out('runtime-limit', TIMEOUT_CODES.get(exitCode));
  if (ENVIRONMENT_CODES.has(exitCode)) return out('environment', ENVIRONMENT_CODES.get(exitCode), { permanent: 'the program is missing or cannot be run; another attempt finds the same' });
  // Every cause the output names is kept, with the reasoning, so mixed evidence stays visible. The first that counts wins:
  // - a failed assertion outranks words about access anywhere in the output: a test that expects 200 and gets "401
  //   Unauthorized" is a defect of the code, not credentials that someone has to renew;
  // - a service or a time limit named on the line of a failed expectation is the value the code gave, not what happened to
  //   the run, so it does not make the failure transient.
  const asserted = ASSERTION.test(text); let chosen = null;
  for (const [cls, re, why] of PATTERNS) {
    const m = re.exec(text); if (!m) continue;
    let counted = true; let note = '';
    if (cls === 'authentication' && asserted) { counted = false; note = ' (not counted: a failed assertion explains it)'; }
    else if (TRANSIENT.has(cls) && asserted && insideExpectation(text, m.index)) { counted = false; note = ' (not counted: it is part of a failed expectation)'; }
    signals.push({ class: cls, reason: clip(`${why}: "${clip(m[0].trim(), 80)}"${note}`, 200), counted });
    if (counted && !chosen) chosen = { cls, reason: `${why}: "${clip(m[0].trim(), 80)}"`, permanent: TRANSIENT.has(cls) ? permanentWhy(m[0]) : null };
  }
  if (chosen) return out(chosen.cls, chosen.reason, { permanent: chosen.permanent, mixed: asserted && chosen.cls !== 'application-defect' });
  if (asserted) return out('application-defect', 'an assertion failed: the code does not do what the test expects');
  if (counts?.failed > 0) return out('application-defect', `${counts.failed} test(s) reported failing, and the output names no other cause`);
  if (signal) return out('unknown', `the command ended on signal ${signal}, and the output names no cause`);
  return out('unknown', exitCode === null ? 'the command ended without an exit code, and the output names no cause' : `exit code ${exitCode}, and the output names no known cause`);
}

/** The retry settings of the project, with their defaults for a configuration written before they existed. */
export function retrySettings(config) {
  const r = config?.reliability ?? {};
  return { retries: Number.isInteger(r.retries) ? r.retries : 1, retryOn: Array.isArray(r.retryOn) ? r.retryOn.filter((c) => TRANSIENT.has(c)) : [...TRANSIENT], delayMs: (Number.isInteger(r.retryDelaySeconds) ? r.retryDelaySeconds : 2) * 1000, totalMs: Number.isInteger(r.totalTimeoutSeconds) && r.totalTimeoutSeconds > 0 ? r.totalTimeoutSeconds * 1000 : null, flakyThreshold: Number.isInteger(r.flakyThreshold) ? r.flakyThreshold : 1 };
}

/** May attempt `attempt` (1 is the first) be followed by another one? Only for a transient failure (a class that is retried and no permanent cause), and never past the limit. */
export const mayRetry = (failure, attempt, settings) => !!failure && TRANSIENT.has(failure.class) && failure.transient !== false && !failure.permanent && settings.retryOn.includes(failure.class) && attempt <= settings.retries;

/** The result of a run with all its attempts, for the evidence record. A pass after a failed attempt is never a plain pass. */
export function runOutcome(attempts) {
  const last = attempts.at(-1); const failedBefore = attempts.slice(0, -1).filter((a) => a.status === 'FAILED');
  if (last.status === 'PASSED' && failedBefore.length) return { outcome: 'passed-on-retry', note: `Passed on attempt ${attempts.length}, after ${failedBefore.length} failed attempt(s): ${failedBefore.map((a) => CLASS_TITLES[a.failure?.class] ?? 'unknown').join(', ')}. Not a plain pass: the failed attempts are kept with the evidence` };
  return { outcome: attempts.length > 1 ? `${String(last.status).toLowerCase()}-after-retry` : String(last.status).toLowerCase(), note: null };
}

/** The result a run had before a flaky mark: PASSED or FAILED. Records of earlier versions carry it in their status. */
const resultOf = (e) => e.result ?? (['PASSED', 'FAILED'].includes(e.status) ? e.status : null);

/**
 * Whether a recorded run says anything about the test itself. Left out:
 * - a failure that something outside the test explains (configuration, environment, dependency, resource, service, access);
 * - a run that DevPilot's own total time budget cut short: the runner stopped it, the test did nothing wrong;
 * - a record written before failures were classified (no `result` field, as 0.2.3 wrote them). Its failure may have had
 *   an outside cause, such as a database that was not running, and nothing in the record can tell. Counting it would make
 *   the first pass after an upgrade flaky.
 */
export const countsAsFlakyEvidence = (e) => Object.hasOwn(e, 'result') && !!resultOf(e) && !e.budgetStopped && !e.failure?.budgetStopped && !(resultOf(e) === 'FAILED' && OUTSIDE.has(e.failure?.class));

/**
 * The flaky evidence for a check on one fingerprint, from its runs in the order they were recorded. Each run counts once,
 * with its final result: retries inside a run are not separate runs. Runs that say nothing about the test do not count
 * (see countsAsFlakyEvidence). flaky when the result changed between runs at least `threshold` times; a threshold of 0
 * turns the detection off.
 */
export function flakyEvidence(evidence, unit, fingerprint, threshold = 1) {
  const runs = Object.values(evidence).filter((e) => e.unit === unit && e.fingerprint === fingerprint && countsAsFlakyEvidence(e)).sort((a, b) => a.n - b.n);
  let changes = 0; for (let i = 1; i < runs.length; i++) if (resultOf(runs[i]) !== resultOf(runs[i - 1])) changes += 1;
  const passed = runs.filter((e) => resultOf(e) === 'PASSED').length; const failed = runs.length - passed;
  return { flaky: threshold > 0 && changes >= threshold && passed > 0 && failed > 0, changes, passed, failed, runs: runs.slice(-20).map((e) => ({ id: e.id, result: resultOf(e), class: e.failure?.class ?? null, at: e.endedAt ?? null })) };
}

const FLAKY_KEPT = 200;
/** Keep the flaky record of a check, inside a transaction. Only the newest FLAKY_KEPT records stay. */
export function recordFlaky(d, { unit, fingerprint, found, now }) {
  const box = (d.meta.flaky ??= {}); const key = `${unit}@${String(fingerprint).slice(0, 16)}`; const at = nowIso(now);
  box[key] = { unit, fingerprint: String(fingerprint).slice(0, 16), firstSeen: box[key]?.firstSeen ?? at, lastSeen: at, changes: found.changes, passed: found.passed, failed: found.failed, runs: found.runs };
  const keys = Object.keys(box); if (keys.length > FLAKY_KEPT) for (const k of keys.sort((a, b) => String(box[a].lastSeen).localeCompare(String(box[b].lastSeen))).slice(0, keys.length - FLAKY_KEPT)) delete box[k];
  return box[key];
}

/** The flaky checks whose newest result is still the flaky one: the content has not changed since. */
export function flakyChecks(d) {
  const newest = new Map(); for (const e of Object.values(d.evidence ?? {})) if (!newest.has(e.unit) || newest.get(e.unit).n < e.n) newest.set(e.unit, e);
  return [...newest.values()].filter((e) => (e.state ?? e.status) === 'FLAKY').map((e) => ({ unit: e.unit, evidence: e.id, ...(d.meta?.flaky?.[`${e.unit}@${String(e.fingerprint).slice(0, 16)}`] ?? {}) }));
}

/** The class and its reason, and why it was not tried again when a permanent cause or the total time budget decided that. */
export function classText(f) {
  if (!f?.class) return '';
  const extra = [f.permanent ? `Not retried: ${f.permanent}` : null, f.budgetStopped ? 'Cut short by the total time limit for all attempts, so it is no evidence about the check and does not count towards a flaky mark' : null].filter(Boolean);
  return `${CLASS_TITLES[f.class] ?? f.class}${f.reason ? `: ${f.reason}` : ''}${extra.length ? `. ${extra.join('. ')}` : ''}`;
}
