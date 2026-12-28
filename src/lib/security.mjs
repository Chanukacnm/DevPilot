// Security findings of the project and the security gate of delivery.
//
// The scans that produce findings: the dependency audit (supply.mjs), licence denials, secrets in tracked files, the
// built-in checks of code, container and infrastructure files, application configuration and authentication of
// protected operations (codescan.mjs), and optional external tools (scantools.mjs). Each finding has a stable ID made from
// the tool, the package or rule, and the location, so a re-scan finds the same record. For a secret the location is its
// file and a keyed fingerprint of its value, so another secret in the same place is another finding.
//
// Every finding has an owner. In a project with a plan, a finding that blocks delivery gets a fix task in the plan, which
// needs the user's scope approval like any new task. A finding is resolved only in these ways: a later scan that covers it
// no longer reports it (evidence of a fix) and, when it had a fix task, that task was verified with an independent
// re-review by the security reviewer, who did not write the fix, and a regression test the task changed; or the user
// accepted its risk through an approval, for a limited time that the policy may shorten by severity. A pending acceptance
// is not a fix, an expired one reopens the finding, and nothing is ever removed: the record and its history stay in the journal.
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { clip, fail, findSecrets, hashOf, nowIso, sha256, toPosix, uniq } from './util.mjs';
import { auditDependencies, checkLicences, findLockfiles, inventory, licencePolicy } from './supply.mjs';
import { requestApproval, requestScopeApproval } from './approvals.mjs';
import { addBlocker, openBlockers } from './blockers.mjs';
import { byUser, checkPolicy, loadPolicies } from './policy.mjs';
import { valueAt } from './config.mjs';
import { applyPlan } from './plan.mjs';
import { isVerified } from './lifecycle.mjs';
import { authFindings, authMark, codeScan, isTestPath, treeMark } from './codescan.mjs';
import { runTools, toolFindings } from './scantools.mjs';

export const SCAN_KINDS = ['dependencies', 'licences', 'secrets', 'sast', 'iac', 'config', 'auth', 'tools'];
/**
 * The scans a plain "devpilot security scan" runs and whose findings always count at the delivery gate: the three it had
 * before the code scans were added. The other kinds run, and hold delivery, only when the policy requires them
 * (policy.security.scans); without that they run on request (--only, --all) and their findings are reported, not gated.
 */
export const DEFAULT_SCAN_KINDS = ['dependencies', 'licences', 'secrets'];
/** Scans of the code: out of date once the checked-out commit changes. The built-in ones run again by themselves at delivery. */
export const CODE_KINDS = ['sast', 'iac', 'config', 'auth', 'tools'];
const BUILT_IN = ['sast', 'iac', 'config', 'auth'];
const LOCK_KINDS = ['dependencies', 'licences'];
/** Who looks after a finding until someone is assigned: a person for secrets (to revoke them) and licences, else the builder. */
const OWNERS = { secrets: 'user', licences: 'user' };
export const ownerOf = (f) => f.owner ?? OWNERS[f.kind] ?? 'builder';
const MAX_PER_SCAN = 500; const MAX_TASKS = 3;
const SEVERITY = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
// A severity the tool did not give (pip-audit names none) is treated as critical: nothing is guessed in its favour.
export const severityRank = (s) => SEVERITY[s] ?? SEVERITY.critical;
const LIMIT = { high: 3, medium: 2, low: 1, none: -1 };
const DAY = 86_400_000;
const HISTORY = 50;
/** The policy's gate settings, with the longest acceptance for each severity (policy.security.acceptanceDays). */
export const withLimits = (loaded) => ({ ...loaded.settings, acceptanceDays: valueAt(loaded.effective, 'security.acceptanceDays') ?? {} });
/** The longest time a risk of this severity may be accepted. A severity the tool did not give counts as critical. */
export const acceptanceLimit = (settings, severity) => Math.min(settings.maxAcceptanceDays, settings.acceptanceDays?.[SEVERITY[severity] === undefined ? 'critical' : severity] ?? Infinity);

/** The kinds whose findings count at the gate: the default ones and every kind the policy requires. */
export const gatedKinds = (settings) => new Set([...DEFAULT_SCAN_KINDS, ...(settings?.scans ?? [])]);
/**
 * Does a finding of this kind count at the gate? Only the code scans (CODE_KINDS) that the policy does not require are
 * reported without holding delivery. Every other kind counts, including a kind DevPilot does not know, such as a finding
 * recorded by hand or by an earlier version: an unknown kind fails closed.
 */
export const countsAtGate = (kind, settings) => !CODE_KINDS.includes(kind) || gatedKinds(settings).has(kind);
/** Does this finding hold delivery under these gate settings? Its kind must count (countsAtGate) and its severity block. */
export const holdsDelivery = (f, settings) => countsAtGate(f.kind, settings) && blocksAt(f, settings.maxAllowedSeverity);
/** What a plain "devpilot security scan" runs: the default kinds and the ones the policy requires, in SCAN_KINDS order. */
export function defaultScanKinds(ctx, { env = process.env } = {}) {
  const want = gatedKinds(loadPolicies({ config: ctx.config, env }).settings);
  return SCAN_KINDS.filter((k) => want.has(k));
}

/** The stable ID of a finding: a hash of the tool, the package or rule, and the location. */
export const securityId = (tool, subject, location) => `SEC-${sha256(`${tool}\0${subject}\0${location}`).slice(0, 12)}`;
const ecosystemOf = (purl) => /^pkg:([a-z]+)\//.exec(String(purl ?? ''))?.[1] ?? 'other';

/** The licence lists that apply: the project's settings together with the policy's lists. */
export function licenceRules(config, settings) {
  const base = licencePolicy(config);
  return { deny: uniq([...base.deny, ...(settings?.licenses?.deny ?? [])]), review: uniq([...base.review, ...(settings?.licenses?.review ?? [])]) };
}

/** A mark of the lockfiles' content. A dependency or licence scan of other lockfiles is out of date. */
export function lockfileMark(root) {
  return hashOf(findLockfiles(root).map((f) => { let h = null; try { h = sha256(fs.readFileSync(path.join(root, f.file))); } catch { /* unreadable: counted as such */ } return [f.file, h]; }));
}

// ---- turning tool output into findings -------------------------------------------------------------------------------

/** Findings from a dependency audit (auditDependencies). The location is the ecosystem; the folders are evidence. */
export function dependencyFindings(r) {
  const findings = r.findings.map((f) => ({
    id: securityId(f.source ?? 'audit', `${String(f.package).toLowerCase()}\0${f.advisory}`, f.ecosystem), kind: 'dependencies', tool: f.source ?? 'audit', subject: `${f.package}${f.version ? `@${f.version}` : ''}`, rule: f.advisory, location: f.ecosystem, scope: f.ecosystem,
    severity: f.severity ?? 'unknown', title: clip(`${f.package}: ${f.title ?? f.advisory}`, 300),
    evidence: clip(`${f.source ?? 'The audit'} reports ${f.advisory} for ${f.package}${f.version ? `@${f.version}` : ''}${f.affected ? ` (affected: ${f.affected})` : ''}${f.url ? `. ${f.url}` : ''}`, 600),
    remediation: f.fixAvailable ? `Update to ${f.fix ?? 'a fixed version'}, then run: devpilot security scan` : 'No fixed version is known. Replace or remove the package, or ask the user to accept the risk for a limited time',
  }));
  // An ecosystem counts as covered only when every scan of it ran. Otherwise its earlier findings are not taken as fixed.
  const eco = uniq(r.scans.map((s) => s.ecosystem));
  const covered = eco.filter((e) => r.scans.filter((s) => s.ecosystem === e).every((s) => s.status === 'scanned'));
  return { findings, covered: new Set(covered), complete: r.complete, summary: r.scans.map((s) => `${s.ecosystem} in ${s.folder}: ${s.status}`).join('; ') || 'no supported lockfile' };
}

/** Findings from the licence check: every denied component. A denial counts as critical. */
export function licenceFindings(r, inv) {
  const findings = r.denied.map((c) => ({
    id: securityId('licences', `${c.because.join(',')}`, c.purl ?? `${c.name}@${c.version}`), kind: 'licences', tool: 'licences', subject: `${c.name}${c.version ? `@${c.version}` : ''}`, rule: c.because.join(', '), location: c.purl ?? c.name, scope: ecosystemOf(c.purl),
    severity: 'critical', title: clip(`${c.name} has a denied licence (${c.license})`, 300), evidence: clip(`The lockfile records the licence "${c.license}" for ${c.name}${c.version ? `@${c.version}` : ''}. Denied: ${c.because.join(', ')}`, 600),
    remediation: `Replace or remove ${c.name}, or have the licence cleared and taken off the deny list by its owner. Then run: devpilot security scan`,
  }));
  const covered = new Set(uniq(inv.sources.filter((s) => s.status === 'parsed').map((s) => s.ecosystem)));
  return { findings, covered, complete: r.notParsed.length === 0, summary: `${r.total} component(s), ${r.denied.length} denied${r.notParsed.length ? `, not read: ${r.notParsed.join(', ')}` : ''}` };
}

const MAX_FILE = 1024 * 1024;

/**
 * The project's key for fingerprints of secret values, made once. It stays in .devpilot, which is never committed, so the
 * same value has another fingerprint in another project and a fingerprint cannot be looked up in a list of known values.
 */
export function secretKey(root) {
  const file = path.join(root, '.devpilot', 'secret-key');
  const read = () => { try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
  const have = read(); if (have) return have;
  // Written whole under another name and linked into place, so a scan running at the same time never reads half a key.
  fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, randomBytes(32).toString('hex'), { mode: 0o600 });
  try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') { try { fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL); } catch (x) { if (x.code !== 'EEXIST') throw x; } } } finally { fs.rmSync(tmp, { force: true }); }
  return read() || fail('SECRET_KEY', `${file} is empty. Delete it and scan again.`);
}

/**
 * Secrets in the files Git tracks, read from the working folder. The value is never kept: only its kind, its line and an
 * HMAC-SHA-256 of it under the project's key (secretKey), inside the finding's ID. The same secret on another line is the
 * same finding; another value in the same place is a new one, so an acceptance of the old one does not carry over.
 */
export function secretFindings(root, git, { key = secretKey(root) } = {}) {
  const files = git.zlist(['ls-files', '-z']).map(toPosix).filter((f) => !f.startsWith('.devpilot/'));
  const scanned = new Set(); const skipped = []; const findings = [];
  const mark = (kind, value) => createHmac('sha256', key).update(`${kind}\0${value}`).digest('hex');
  for (const file of files) {
    let buf; try { const st = fs.statSync(path.join(root, file)); if (!st.isFile()) continue; if (st.size > MAX_FILE) { skipped.push(file); continue; } buf = fs.readFileSync(path.join(root, file)); } catch { continue; }
    if (buf.subarray(0, 8000).includes(0)) { scanned.add(file); continue; } // binary
    scanned.add(file);
    for (const s of findSecrets(buf.toString('utf8'), { mark })) {
      findings.push({ id: securityId('secrets', s.kind, `${file}#${s.mark}`), kind: 'secrets', tool: 'secrets', subject: file, rule: s.kind, location: file, scope: file, severity: 'critical', title: clip(`${file} contains what looks like a ${s.kind}`, 300), evidence: `${file}, line ${s.line}: looks like a ${s.kind}. The value is not recorded`, remediation: `Remove the value from ${file}, revoke it where it was issued, and read it from an environment variable or a secret store. Then run: devpilot security scan` });
    }
  }
  // A file that is no longer tracked is covered: what was in it is not part of the project any more.
  return { findings, covered: { has: (f) => scanned.has(f) || !files.includes(f) }, complete: skipped.length === 0, summary: `${scanned.size} file(s) read${skipped.length ? `, ${skipped.length} larger than 1 MB not read` : ''}` };
}

// ---- recording scans ---------------------------------------------------------------------------------------------------

const note = (f, at, event, extra = {}) => { f.history = [...(f.history ?? []), { at, event, ...extra }].slice(-HISTORY); };
const cancelled = (it) => it.cancelled === true || it.hold?.kind === 'cancelled';
/** The fix task of a finding while it exists and is not cancelled. */
const liveTask = (d, f) => { const it = f.task ? d.items?.[f.task] : null; return it && !cancelled(it) ? it : null; };
/** Is the verified fix task's commit part of the checked-out code, which is what the scans read? */
const fixInHead = (ctx, it) => { if (!it.commit) return false; try { const h = ctx.git.head(); return !!h && (h === it.commit || ctx.git.isAncestor(it.commit, h)); } catch { return false; } };

// A code finding's ID hashes its line, so editing the line gives a new ID. These kinds have a rule, a file and a line, and
// a new finding that takes the place of an earlier one of the same rule in the same file continues it (see pairMoves).
const MOVE_KINDS = new Set(['sast', 'iac', 'config', 'tools']); const MOVE_LINES = 10;

/**
 * Pairs each new finding with the earlier open or accepted finding it replaces: same kind, tool, rule and file, and the
 * earlier one covered by this scan but no longer reported. One gone and one new in a file and rule are a pair wherever the
 * line is; with more, the nearest ones within MOVE_LINES lines are paired. Returns a map from the new ID to the earlier record.
 */
function pairMoves(d, kind, fresh, seen, covered) {
  const out = new Map(); if (!MOVE_KINDS.has(kind) || !fresh.length) return out;
  const key = (f) => `${f.tool}\0${f.rule}\0${f.file}`; const gone = new Map(); const news = new Map();
  for (const cur of Object.values(d.security)) {
    if (cur.kind !== kind || seen.has(cur.id) || !['open', 'accepted'].includes(cur.status) || !cur.file || !cur.rule || !covered.has(cur.scope)) continue;
    gone.set(key(cur), [...(gone.get(key(cur)) ?? []), cur]);
  }
  for (const f of fresh) if (f.file && f.rule && gone.has(key(f))) news.set(key(f), [...(news.get(key(f)) ?? []), f]);
  for (const [k, list] of news) {
    const olds = gone.get(k);
    if (list.length === 1 && olds.length === 1) { out.set(list[0].id, olds[0]); continue; }
    const pairs = []; for (const n of list) for (const o of olds) { const far = Math.abs((Number(n.line) || 0) - (Number(o.line) || 0)); if (far <= MOVE_LINES) pairs.push([far, n, o]); }
    pairs.sort((a, b) => a[0] - b[0] || (Number(a[1].line) || 0) - (Number(b[1].line) || 0) || (a[2].id < b[2].id ? -1 : 1));
    const usedNew = new Set(); const usedOld = new Set();
    for (const [, n, o] of pairs) { if (usedNew.has(n.id) || usedOld.has(o.id)) continue; usedNew.add(n.id); usedOld.add(o.id); out.set(n.id, o); }
  }
  return out;
}

/**
 * Records the result of one scan. New findings are opened, findings seen again are updated, and an earlier finding of
 * this kind that the scan covered but did not report is marked fixed, with the scan as evidence. One that has a fix task
 * waits for that task's independent re-review instead ("fix-review"). At most MAX_PER_SCAN findings of one scan are kept;
 * a scan with more is recorded as incomplete and marks nothing fixed.
 *
 * A code finding whose line was edited gets a new ID. When it takes the place of an earlier open or accepted finding
 * (pairMoves), the new one continues it: it keeps the owner and the fix task. An accepted risk does not go with it: the
 * user accepted the line they saw, and a typed acceptance is bound to it, so the new line is open until the user accepts
 * it again. Both records name each other (previous, movedTo), and the earlier one is closed as moved, not as fixed.
 */
export function recordScan(ctx, d, emit, kind, result, { mark = null } = {}) {
  if (!SCAN_KINDS.includes(kind)) fail('USAGE', `Unknown scan "${kind}". Use one of: ${SCAN_KINDS.join(', ')}.`);
  const at = nowIso(ctx.now()); let commit = null; try { commit = ctx.git.head() ?? null; } catch { /* not a repository */ }
  const seen = new Set(); const counts = { found: 0, reopened: 0, fixed: 0, review: 0, moved: 0 }; const fresh = [];
  const capped = result.findings.length > MAX_PER_SCAN;
  if (capped) result = { ...result, findings: result.findings.slice(0, MAX_PER_SCAN), covered: { has: () => false }, complete: false, summary: `${result.summary}; ${result.findings.length} findings, only the first ${MAX_PER_SCAN} recorded` };
  for (const f of result.findings) {
    if (seen.has(f.id)) continue; seen.add(f.id);
    const cur = d.security[f.id];
    if (!cur) { fresh.push(f); continue; }
    Object.assign(cur, { severity: f.severity, title: f.title, evidence: f.evidence, remediation: f.remediation, subject: f.subject, lastSeen: at }, f.line !== undefined ? { line: f.line } : {}, f.cwe !== undefined ? { cwe: f.cwe } : {}, f.component ? { component: f.component } : {});
    cur.owner ??= ownerOf(cur);
    if (cur.status === 'fixed' || cur.status === 'fix-review') { cur.status = 'open'; cur.acceptance = null; cur.fixedAt = null; cur.closure = null; note(cur, at, 'reported again', { commit }); counts.reopened++; emit('security.reopened', { summary: `${cur.id} is reported again: ${cur.title}` }); }
    // Its fix task was verified and is in the code that was scanned, and the problem is still there: that fix did not work.
    const it = liveTask(d, cur);
    if (it && isVerified(it) && fixInHead(ctx, it)) { note(cur, at, 'still reported after its fix task was verified', { task: it.id, commit }); cur.task = null; emit('security.fix-failed', { summary: `${cur.id} is still reported after ${it.id} was verified` }); }
  }
  const moves = pairMoves(d, kind, fresh, seen, result.covered);
  for (const f of fresh) {
    const rec = d.security[f.id] = { ...f, component: f.component ?? f.subject, owner: ownerOf(f), ownerSource: 'default', status: 'open', firstSeen: at, lastSeen: at, acceptance: null, history: [{ at, event: 'found', commit }] };
    const prev = moves.get(f.id);
    if (!prev) { counts.found++; emit('security.found', { summary: `${f.id} [${f.severity}] ${f.title}` }); continue; }
    const carried = ['owner']; Object.assign(rec, { owner: ownerOf(prev), ownerSource: prev.ownerSource ?? 'default', previous: prev.id, firstSeen: prev.firstSeen ?? at });
    const it = liveTask(d, prev);
    if (it) { Object.assign(rec, { task: it.id, tasks: prev.tasks ?? [it.id] }, prev.tasksExhausted ? { tasksExhausted: prev.tasksExhausted } : {}); it.security = rec.id; prev.task = null; carried.push(`fix task ${it.id}`); }
    // An accepted risk stays with the line the user accepted. The changed line needs a new typed acceptance.
    const wasAccepted = prev.status === 'accepted' && !!prev.acceptance;
    note(rec, at, 'continues an earlier finding whose line changed', { from: prev.id, carried, commit, ...(wasAccepted ? { acceptanceNotCarried: prev.acceptance.approval ?? true } : {}) });
    Object.assign(prev, { status: 'fixed', fixedAt: at, movedTo: rec.id, fixEvidence: `The ${kind} scan of ${at} reports the same rule in ${prev.file} as ${rec.id}: the line changed, and the finding continues under that ID` });
    note(prev, at, 'line changed; continues under a new ID', { to: rec.id, commit }); counts.moved++;
    emit('security.moved', { summary: `${prev.id} continues as ${rec.id} after its line changed (${prev.file}); kept: ${carried.join(', ')}${wasAccepted ? `. The risk accepted for ${prev.id} is not carried over; ${rec.id} needs a new acceptance or a fix` : ''}` });
  }
  for (const cur of Object.values(d.security)) {
    if (cur.kind !== kind || seen.has(cur.id) || cur.status === 'fixed' || cur.status === 'fix-review' || !result.covered.has(cur.scope)) continue;
    const evidence = `The ${kind} scan of ${at}${commit ? ` at commit ${commit.slice(0, 10)}` : ''} covered it and no longer reports it`;
    const it = liveTask(d, cur);
    if (it) {
      Object.assign(cur, { status: 'fix-review', goneAt: at, fixEvidence: evidence, acceptance: cur.status === 'accepted' ? cur.acceptance : null });
      note(cur, at, 'no longer reported; waiting for the re-review of its fix', { task: it.id, commit }); counts.review++;
      emit('security.fix-review', { summary: `${cur.id} is no longer reported. It closes once ${it.id} is verified with a re-review by the security reviewer and a regression test` });
      continue;
    }
    cur.status = 'fixed'; cur.fixedAt = at; cur.fixEvidence = evidence;
    note(cur, at, 'fixed', { commit }); counts.fixed++; emit('security.fixed', { summary: `${cur.id} is fixed: ${cur.fixEvidence}` });
  }
  d.meta.securityScans = { ...(d.meta.securityScans ?? {}), [kind]: { kind, at, commit, complete: !!result.complete, mark, summary: clip(result.summary, 500), findings: seen.size } };
  emit('security.scanned', { summary: `${kind} scan: ${seen.size} finding(s), ${counts.found} new, ${counts.fixed} fixed${counts.moved ? `, ${counts.moved} continued under a new ID` : ''}${counts.review ? `, ${counts.review} waiting for a re-review` : ''}${result.complete ? '' : '. Incomplete: '}${result.complete ? '' : clip(result.summary, 200)}` });
  settleFixReviews(ctx, d, emit);
  return { kind, ...counts, findings: seen.size, complete: !!result.complete };
}

/** The files Git tracks, without DevPilot's own folder. */
const tracked = (ctx) => ctx.git.zlist(['ls-files', '-z']).map(toPosix).filter((f) => !f.startsWith('.devpilot/'));

/** The built-in scans of code, configuration and authentication, with the mark that tells when each is out of date. */
export function builtInScans(ctx, kinds) {
  const want = kinds.filter((k) => BUILT_IN.includes(k)); if (!want.length) return {};
  const files = tracked(ctx); const out = {}; const tree = treeMark(ctx.git);
  if (want.some((k) => k !== 'auth')) { const r = codeScan(ctx.root, files, { idOf: securityId }); for (const k of want.filter((x) => x !== 'auth')) out[k] = { result: r[k], mark: tree }; }
  if (want.includes('auth')) out.auth = { result: authFindings(ctx.root, files, { idOf: securityId }), mark: authMark(ctx.root, ctx.git) };
  return out;
}

/**
 * Runs the scans and records them. The dependency audit uses the project's own tools (see supply.mjs); `tools` takes the
 * options of runTools (scantools.mjs). Blocking findings then get fix tasks, when the project has a plan.
 */
export async function runScans(ctx, { kinds = SCAN_KINDS, audit = {}, tools = {}, env = process.env } = {}) {
  const loaded = loadPolicies({ config: ctx.config, env }); const out = [];
  const results = {}; const marks = {};
  const mark = lockfileMark(ctx.root);
  if (kinds.includes('dependencies')) results.dependencies = dependencyFindings(await auditDependencies(ctx.root, audit));
  if (kinds.includes('licences')) { const inv = inventory(ctx.root); results.licences = licenceFindings(checkLicences(inv, licenceRules(ctx.config, loaded.settings)), inv); }
  if (kinds.includes('secrets')) results.secrets = secretFindings(ctx.root, ctx.git);
  for (const [k, r] of Object.entries(builtInScans(ctx, kinds))) { results[k] = r.result; marks[k] = r.mark; }
  if (kinds.includes('tools')) { results.tools = toolFindings(ctx.root, await runTools(ctx.root, tools), securityId); marks.tools = treeMark(ctx.git); }
  ctx.store.transact((d, emit) => {
    for (const [k, r] of Object.entries(results)) out.push(recordScan(ctx, d, emit, k, r, { mark: k in marks ? marks[k] : LOCK_KINDS.includes(k) ? mark : null }));
    planFixTasks(ctx, d, emit, withLimits(loaded));
  });
  return out;
}

/**
 * Runs the built-in scans that the policy requires and that are missing or out of date, for the delivery gate. They are
 * local and quick; external tools and the dependency audit are never started here.
 */
export function refreshScans(ctx, { env = process.env } = {}) {
  const s = withLimits(loadPolicies({ config: ctx.config, env })); const want = s.scans.filter((k) => BUILT_IN.includes(k)); if (!want.length) return [];
  const have = ctx.state.meta.securityScans ?? {}; const tree = treeMark(ctx.git); let auth;
  const due = want.filter((k) => { const now = k === 'auth' ? (auth ??= authMark(ctx.root, ctx.git)) : tree; return !have[k]?.mark || have[k].mark !== now; });
  if (!due.length) return [];
  const scans = builtInScans(ctx, due);
  return ctx.store.transact((d, emit) => { const out = Object.entries(scans).map(([k, r]) => recordScan(ctx, d, emit, k, r.result, { mark: r.mark })); planFixTasks(ctx, d, emit, s); return out; });
}

// ---- owners, fix tasks and the re-review ------------------------------------------------------------------------------

/** Assigns a finding to someone. The assignment and who it replaced stay in the finding's history. */
export function assignFinding(ctx, d, emit, id, owner) {
  const f = d.security[id] ?? fail('UNKNOWN_FINDING', `There is no security finding ${id}.`);
  const name = String(owner ?? '').trim(); if (!name || name.length > 80 || /[\r\n]/.test(name)) fail('USAGE', 'Name the owner in one line of at most 80 characters (--owner).');
  const before = ownerOf(f); Object.assign(f, { owner: name, ownerSource: 'assigned' }); note(f, nowIso(ctx.now()), 'owner assigned', { owner: name, before });
  emit('security.assigned', { summary: `${f.id} is owned by ${name} (was ${before})` });
  return f;
}

const TEST_GLOBS = ['tests/**', 'test/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*', '**/test_*.py', '**/*_test.py', '**/*_test.go', 'src/test/**', '**/*Tests.cs', '**/*Test.java'];
const planPath = (f) => /^(?:[\\/]|[A-Za-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)|^\.(?:git|devpilot)(?:[\\/]|$)/i.test(f) ? null : f;

/**
 * Adds a fix task to the plan for each finding that blocks delivery and has none: open, not validly accepted, above the
 * policy's limit, of a kind that counts at the gate (gatedKinds). Also when its earlier task was verified without the re-review its closing needs. Only in a project with
 * a plan, and at most MAX_TASKS tasks for one finding. New tasks need the user's scope approval, like any new task.
 */
export function planFixTasks(ctx, d, emit, settings) {
  if (!Object.keys(d.items ?? {}).length) return [];
  const added = []; const box = (d.meta.securityTasks ??= { seq: 0 }); const now = ctx.now();
  const due = Object.values(d.security).filter((f) => ['open', 'fix-review'].includes(f.status) && holdsDelivery(f, settings) && !acceptanceValid(f, settings, now)).sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (a.id < b.id ? -1 : 1));
  for (const f of due) {
    const it = liveTask(d, f);
    if (it && !(f.status === 'fix-review' && isVerified(it) && f.closure?.problem)) continue;
    const attempt = (f.tasks ?? []).length + 1;
    if (attempt > MAX_TASKS) { if (!f.tasksExhausted) { f.tasksExhausted = nowIso(now); note(f, f.tasksExhausted, 'no further fix task', { tasks: f.tasks }); emit('security.task-limit', { summary: `${f.id}: ${MAX_TASKS} fix tasks did not close it. It needs a person` }); } continue; }
    let n = (box.seq ?? 0) + 1; while (d.items[`SEC-FIX-${n}`]) n += 1; box.seq = n; const id = `SEC-FIX-${n}`;
    const file = ['dependencies', 'licences'].includes(f.kind) ? null : planPath(f.file ?? (f.kind === 'secrets' ? f.subject : null));
    try {
      applyPlan(d, { items: [{
        id, kind: 'task', title: clip(`Fix security finding ${f.id}${attempt > 1 ? ` (attempt ${attempt})` : ''}: ${f.title}`, 200), role: 'builder', risk: 'high', priority: f.severity === 'critical' || severityRank(f.severity) >= SEVERITY.critical ? 'urgent' : 'high',
        objective: clip(`Resolve the ${f.kind} finding ${f.id} [${f.severity}${f.cwe ? `, ${f.cwe}` : ''}] in ${f.component ?? f.subject}.`, 2000),
        description: clip(`${f.title}\n\nEvidence: ${f.evidence}\n\nRemedy: ${f.remediation}${f.closure?.problem ? `\n\nAn earlier fix task did not close it: ${f.closure.problem}` : ''}\n\nAdd or change a regression test that fails while the problem is there. Do not hide the finding: no suppression, no weaker check, no change to the scanner or the policy.`, 8000),
        files: file ? [file, ...TEST_GLOBS] : ['**/*'], tests: [],
        acceptance: [`${f.id} is no longer reported by the ${f.kind} scan (devpilot security scan --only ${f.kind})`, 'A regression test that fails while the problem is there is added or changed in this task', 'The security reviewer, who did not write the fix, reviews it'],
      }] }, { now, source: `security ${f.id}` });
    } catch (e) { note(f, nowIso(now), 'fix task not added', { reason: clip(e.message, 300) }); emit('security.task-refused', { summary: `${f.id}: no fix task could be added: ${clip(e.message, 200)}` }); continue; }
    d.items[id].security = f.id; f.task = id; f.tasks = [...(f.tasks ?? []), id].slice(-10); f.closure = null;
    note(f, nowIso(now), 'fix task added', { task: id }); added.push(id);
    emit('security.task', { item: id, summary: `${id} added to fix ${f.id} [${f.severity}]. It waits for your approval of the changed scope` });
  }
  if (added.length && ctx.config.mode !== 'advisory') requestScopeApproval(ctx, d, emit);
  return added;
}

/**
 * The re-review that closes a finding with a fix task: a passing review of the task by the security reviewer, with runtime
 * evidence when the settings ask for it, by an agent that did not build or fix it, of the content that was verified.
 */
export function securityReReview(ctx, d, it) {
  const authors = new Set(Object.values(d.workers).filter((w) => w.item === it.id && ['builder', 'fixer'].includes(w.role) && w.agentId).map((w) => w.agentId));
  const tree = d.snapshots?.[it.snapshot]?.tree;
  const sec = Object.values(d.reviews).filter((r) => r.item === it.id && r.round === (it.round ?? 0) && d.workers[r.worker]?.agent === 'security-reviewer');
  if (!sec.length) return { problem: `${it.id} was verified without a review by the security reviewer (a security-sensitive task needs a review by the security reviewer)` };
  const independent = sec.filter((r) => r.agentId && !authors.has(r.agentId) && (r.runtime || !ctx.config.review.requireRuntimeEvidence));
  if (!independent.length) return { problem: `the security review of ${it.id} came from an agent that wrote the fix, or has no runtime evidence` };
  const current = independent.filter((r) => d.snapshots?.[r.snapshot]?.tree === tree);
  if (!current.length) return { problem: `the security reviewer saw an earlier version of the fix in ${it.id}, not the one that was verified` };
  const pass = current.find((r) => r.verdict === 'pass');
  return pass ? { review: pass, worker: d.workers[pass.worker] } : { problem: `the security reviewer asked for changes in ${it.id}` };
}

/** The regression test of a fix task: a test file the task itself added or changed (its tests passed before verification). */
export function regressionTest(d, it) {
  const files = (d.snapshots?.[it.snapshot]?.files ?? []).map(toPosix).filter(isTestPath);
  return [...files.filter((f) => (it.tests ?? []).includes(f)), ...files][0] ?? null;
}

/** Closes the findings whose fix task now has its independent re-review and a regression test. Records why the others wait. */
export function settleFixReviews(ctx, d, emit) {
  for (const f of Object.values(d.security)) {
    if (f.status !== 'fix-review') continue;
    const it = liveTask(d, f); const wait = (problem) => { if (f.closure?.problem !== problem) f.closure = { problem, at: nowIso(ctx.now()) }; };
    if (!it) { wait('its fix task was removed or cancelled. A new one is added with the next scan'); continue; }
    if (!isVerified(it)) { wait(`${it.id} is not verified yet`); continue; }
    const rr = securityReReview(ctx, d, it); if (rr.problem) { wait(rr.problem); continue; }
    const test = regressionTest(d, it); if (!test) { wait(`${it.id} changed no test file, so there is no regression test`); continue; }
    const at = nowIso(ctx.now());
    Object.assign(f, { status: 'fixed', fixedAt: at, closure: { task: it.id, commit: it.commit ?? null, review: rr.review.id, reviewer: rr.worker?.agent ?? 'security-reviewer', worker: rr.review.worker, agentId: rr.review.agentId, test, at } });
    note(f, at, 'fixed after an independent re-review', { task: it.id, review: rr.review.id, test });
    emit('security.fixed', { summary: `${f.id} is fixed: ${it.id} was re-reviewed by the security reviewer (${rr.review.id}) with the regression test ${test}` });
  }
}

// ---- risk acceptance ---------------------------------------------------------------------------------------------------

/**
 * Asks the user to accept the risk of one finding for a number of days. Anyone may ask; only the user's answer counts,
 * and only within the policy's limits, which may be shorter for higher severities.
 */
export function askToAcceptSecurityRisk(ctx, d, emit, id, { reason = '', days = null } = {}, { env = process.env } = {}) {
  const f = d.security[id] ?? fail('UNKNOWN_FINDING', `There is no security finding ${id}.`);
  if (f.status === 'fixed') fail('NOT_OPEN', `${id} is fixed, so there is no risk to accept.`);
  const s = withLimits(loadPolicies({ config: ctx.config, env }));
  if (!s.allowRiskAcceptance) fail('NOT_ALLOWED', `The policy does not allow accepting security risks (policy.security.allowRiskAcceptance is false). Fix ${id} instead: ${f.remediation}`);
  if (!String(reason).trim()) fail('NO_REASON', 'Say why the risk is acceptable for now (--reason).');
  const limit = acceptanceLimit(s, f.severity); const n = Number(days ?? limit);
  if (!Number.isInteger(n) || n < 1 || n > limit) fail('BAD_DAYS', `--days must be a whole number from 1 to ${limit}, the policy's limit${limit < s.maxAcceptanceDays ? ` for ${f.severity} findings` : ''}.`);
  return requestApproval(ctx, d, emit, { kind: 'accept-security-risk', title: `Accept the security risk of ${id} for ${n} day(s): ${clip(f.title, 120)}`, decision: id, binding: `${id}:${f.severity}:${n}`, items: { finding: id, days: n, reason: clip(reason, 500) },
    details: [`Severity ${f.severity}. ${clip(f.evidence, 200)}`, `Owner: ${ownerOf(f)}${f.task ? `. Fix task: ${f.task}` : ''}`, `Remedy: ${clip(f.remediation, 200)}`, `Reason: ${clip(reason, 300)}`, `It counts for ${n} day(s) from the approval. Then the finding is open again and blocks delivery until it is fixed or accepted again`] });
}

/** Applies the user's approved acceptances. An approval that did not come from the user is refused and recorded as such. */
export function applyAcceptances(ctx, d, emit, settings) {
  for (const a of Object.values(d.approvals)) {
    if (a.kind !== 'accept-security-risk' || a.status !== 'approved' || a.securityApplied) continue;
    a.securityApplied = nowIso(ctx.now()); const f = d.security[a.decision];
    const refuse = (why) => { a.problem = why; emit('security.acceptance-refused', { summary: `${a.id}: ${why}` }); };
    if (!byUser(a)) { refuse(`${a.decision} was not accepted: the approval was not given by the user`); continue; }
    if (!settings.allowRiskAcceptance) { refuse(`${a.decision} was not accepted: the policy does not allow accepting security risks`); continue; }
    if (!f || f.status === 'fixed' || `${f.id}:${f.severity}:${a.items?.days}` !== a.binding) { refuse(`${a.decision} changed after the question, so nothing was accepted. Ask again if the risk is still acceptable`); continue; }
    const days = Math.min(a.items.days, acceptanceLimit(settings, f.severity)); const from = Date.parse(a.closedAt ?? a.securityApplied);
    f.acceptance = { approval: a.id, reason: a.items.reason, severity: f.severity, at: nowIso(from), until: nowIso(from + days * DAY), days, by: 'user', evidence: a.evidence?.hash ?? null, from: f.status === 'accepted' ? f.acceptance?.from ?? 'open' : f.status };
    f.acceptances = [...(f.acceptances ?? []), { approval: a.id, at: f.acceptance.at, until: f.acceptance.until, days, reason: clip(a.items.reason, 200), severity: f.severity }].slice(-20);
    f.status = 'accepted'; note(f, a.securityApplied, 'risk accepted', { approval: a.id, until: f.acceptance.until });
    emit('security.accepted', { summary: `${f.id}: the user accepted the risk until ${f.acceptance.until} (${a.id})` });
  }
}

/** Is an acceptance valid now? It ends at its expiry, at the policy's current limit for its severity, or when the severity rose. */
export function acceptanceValid(f, settings, now) {
  const a = f.acceptance; if (!a || f.status !== 'accepted' || !settings.allowRiskAcceptance) return false;
  const until = Math.min(Date.parse(a.until), Date.parse(a.at) + acceptanceLimit(settings, a.severity) * DAY);
  return now < until && severityRank(f.severity) <= severityRank(a.severity);
}

// ---- the gate ----------------------------------------------------------------------------------------------------------

/** Does this finding block at the given limit? Critical findings always do. */
export const blocksAt = (f, limit) => severityRank(f.severity) >= SEVERITY.critical || severityRank(f.severity) > LIMIT[limit];

/**
 * The security gate. Runs inside a transaction: it applies approved acceptances, reopens findings whose acceptance ended
 * and closes those whose fix was re-reviewed. Returns the reasons delivery must wait, each with its remedy, and the
 * findings that block.
 */
export function securityGate(ctx, d, emit, { env = process.env } = {}) {
  const policy = checkPolicy(ctx, d, emit, { env }); const s = withLimits(policy); const now = ctx.now(); const reasons = [];
  for (const v of policy.violations) reasons.push({ code: v.code, text: v.message, remedy: v.remediation });
  applyAcceptances(ctx, d, emit, s);
  let ended = 0;
  for (const f of Object.values(d.security)) {
    if (f.status !== 'accepted' || acceptanceValid(f, s, now)) continue;
    const at = nowIso(now); f.status = f.acceptance?.from === 'fix-review' ? 'fix-review' : 'open'; ended++;
    const last = f.acceptances?.at(-1); if (last && last.approval === f.acceptance?.approval) last.ended = at;
    note(f, at, 'acceptance ended', { approval: f.acceptance?.approval, until: f.acceptance?.until });
    emit('security.acceptance-expired', { summary: `${f.id}: the accepted risk (${f.acceptance?.approval}) ended ${f.acceptance?.until ?? ''}. It is open again and blocks until it is fixed or accepted again` });
  }
  if (ended) planFixTasks(ctx, d, emit, s);
  settleFixReviews(ctx, d, emit);
  const scans = d.meta.securityScans ?? {}; let mark = null; let tree; let auth;
  for (const k of s.scans) {
    const scan = scans[k];
    if (!scan) { reasons.push({ code: 'SCAN_MISSING', text: `The policy requires the ${k} scan, and none is recorded`, remedy: `devpilot security scan --only ${k}` }); continue; }
    if (!scan.complete) reasons.push({ code: 'SCAN_INCOMPLETE', text: `The last ${k} scan (${scan.at}) was incomplete: ${scan.summary}. An incomplete scan is not a clean result`, remedy: `Make the scan complete (see docs/security-scanning.md), then run: devpilot security scan --only ${k}` });
    if (LOCK_KINDS.includes(k) && scan.mark) { mark ??= lockfileMark(ctx.root); if (scan.mark !== mark) reasons.push({ code: 'SCAN_OUTDATED', text: `The lockfiles changed after the last ${k} scan (${scan.at})`, remedy: `devpilot security scan --only ${k}` }); }
    if (CODE_KINDS.includes(k) && scan.mark) { const cur = k === 'auth' ? (auth ??= authMark(ctx.root, ctx.git)) : (tree ??= treeMark(ctx.git)); if (cur !== scan.mark) reasons.push({ code: 'SCAN_OUTDATED', text: `The code${k === 'auth' ? ' or the approved API contract' : ''} changed after the last ${k} scan (${scan.at})`, remedy: `devpilot security scan --only ${k}` }); }
  }
  const pending = new Set(Object.values(d.approvals).filter((a) => a.kind === 'accept-security-risk' && a.status === 'pending').map((a) => a.decision));
  const unsettled = Object.values(d.security).filter((f) => f.status !== 'fixed' && !acceptanceValid(f, s, now) && blocksAt(f, s.maxAllowedSeverity)).sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (a.id < b.id ? -1 : 1));
  // A finding of a scan the policy does not require is reported, not gated: running a scan on request never holds delivery.
  const blocking = unsettled.filter((f) => countsAtGate(f.kind, s)); const advisory = unsettled.filter((f) => !countsAtGate(f.kind, s));
  for (const f of blocking) {
    const review = f.status === 'fix-review' ? `. The scan no longer reports it; it closes after ${f.task ?? 'its fix task'} has an independent re-review by the security reviewer and a regression test${f.closure?.problem ? ` (now: ${f.closure.problem})` : ''}` : f.task ? `. Fix task: ${f.task}` : '';
    reasons.push({ code: f.status === 'fix-review' ? 'FIX_REVIEW' : 'FINDING', finding: f.id, text: `${f.id} [${f.severity}] ${f.title}${review}${pending.has(f.id) ? '. An acceptance is asked for and not answered yet, which is not a fix' : ''}`, remedy: f.status === 'fix-review' ? `Let ${f.task ?? 'the fix task'} finish its reviews; DevPilot closes the finding when they are complete` : f.remediation });
  }
  return { ok: reasons.length === 0, reasons, blocking: blocking.map((f) => f.id), advisory: advisory.map((f) => f.id), settings: s };
}

/**
 * The gate for one delivery route: runs the required built-in scans that are missing or out of date, then holds delivery
 * with one blocker while the gate fails, and resolves the blocker once it passes.
 */
export function deliveryGate(ctx, route, { env = process.env } = {}) {
  try { refreshScans(ctx, { env }); } catch (e) { ctx.store.transact((d, emit) => emit('security.refresh-failed', { summary: `The required built-in scans could not run: ${clip(e.message, 200)}` })); }
  return ctx.store.transact((d, emit) => {
    const g = securityGate(ctx, d, emit, { env });
    // The gate does not depend on the route, and routes to one branch share one blocker (titles are deduplicated): once it
    // passes, every open gate blocker is resolved, whichever route wrote it last.
    const mine = openBlockers(d).filter((b) => b.securityGate);
    if (g.ok) { for (const b of mine) { Object.assign(b, { status: 'resolved', resolution: 'The security policy is met', closedAt: nowIso(ctx.now()) }); emit('blocker.resolved', { summary: `${b.id} resolved: the security policy is met` }); } return g; }
    const b = addBlocker(ctx, d, emit, { kind: 'technical', class: 'security', title: `Delivery to ${route.target} is held by the security policy`, source: 'delivery', evidence: g.reasons.map((r) => `${r.text}. Remedy: ${r.remedy}`).join('\n'), recommended: g.reasons[0].remedy, risks: ['Delivering now would ship a known security problem or break the policy'] });
    b.route = route.id; b.securityGate = true; b.evidence = clip(g.reasons.map((r) => `${r.text}. Remedy: ${r.remedy}`).join('\n'), 2000);
    return g;
  });
}

/** Accepted risks that are still valid, for the description of a pull request: the reviewers see what was accepted. */
export function acceptedRisks(d, now) {
  return Object.values(d.security ?? {}).filter((f) => f.status === 'accepted' && f.acceptance && Date.parse(f.acceptance.until) > now).map((f) => ({ id: f.id, severity: f.severity, title: f.title, until: f.acceptance.until, approval: f.acceptance.approval, reason: f.acceptance.reason }));
}

export function securityText(d, gate) {
  const list = Object.values(d.security ?? {}); const by = (st) => list.filter((f) => f.status === st);
  const scans = d.meta.securityScans ?? {};
  const lines = [`Scans: ${SCAN_KINDS.map((k) => (scans[k] ? `${k} ${scans[k].at.slice(0, 16).replace('T', ' ')}${scans[k].complete ? '' : ' (incomplete)'}` : `${k} never`)).join(', ')}`];
  for (const k of SCAN_KINDS.filter((x) => scans[x] && (!scans[x].complete || /not run|not checked/.test(scans[x].summary)))) lines.push(`  ${k}: ${scans[k].summary}`);
  const moved = by('fixed').filter((f) => f.movedTo).length;
  lines.push(`Findings: ${by('open').length} open, ${by('fix-review').length} waiting for a re-review, ${by('accepted').length} accepted, ${by('fixed').length - moved} fixed${moved ? `, ${moved} continued under a new ID after their line changed` : ''}`);
  const advisory = new Set(gate?.advisory ?? []);
  const state = (f) => (advisory.has(f.id) ? `NOT GATED (the policy does not require the ${f.kind} scan) ` : '') + (f.status === 'accepted' ? `ACCEPTED until ${f.acceptance.until.slice(0, 10)} (${f.acceptance.approval}) ` : f.status === 'fix-review' ? 'NO LONGER REPORTED, waiting for the re-review ' : '');
  for (const f of [...by('open'), ...by('fix-review'), ...by('accepted')].sort((a, b) => severityRank(b.severity) - severityRank(a.severity))) lines.push(`  ${f.id} [${f.severity}] ${state(f)}${f.title}\n    Owner: ${ownerOf(f)}${f.task ? `. Fix task: ${f.task}` : ''}${f.cwe ? `. ${f.cwe}` : ''}\n    Evidence: ${f.evidence}\n    Remedy: ${f.remediation}`);
  if (gate) lines.push(`${gate.ok ? 'Delivery gate: passes' : `Delivery gate: HOLDS delivery\n${gate.reasons.map((r) => `  - ${r.text}\n    Remedy: ${r.remedy}`).join('\n')}`}${gate.advisory?.length ? `\n  ${gate.advisory.length} finding(s) above the limit come from scans the policy does not require, so they do not hold delivery: ${gate.advisory.join(', ')}. Require a scan with policy.security.scans to gate it` : ''}`);
  return lines.join('\n');
}
