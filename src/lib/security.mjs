// Security findings of the project and the security gate of delivery.
//
// Three scans produce findings: the dependency audit (supply.mjs), licence denials and secrets in tracked files. Each
// finding has a stable ID made from the tool, the package or rule, and the location, so a re-scan finds the same record.
// For a secret the location is its file and a keyed fingerprint of its value, so another secret in the same place is
// another finding. A finding is resolved only in two ways: a later scan that covers it no longer reports it (evidence of
// a fix), or the user accepted its risk through an approval, for a limited time. A pending acceptance is not a fix, an
// expired one blocks again, and nothing is ever removed: the record and its history stay in the journal.
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { clip, fail, findSecrets, hashOf, nowIso, sha256, toPosix, uniq } from './util.mjs';
import { auditDependencies, checkLicences, findLockfiles, inventory, licencePolicy } from './supply.mjs';
import { requestApproval } from './approvals.mjs';
import { addBlocker, openBlockers } from './blockers.mjs';
import { byUser, checkPolicy, loadPolicies } from './policy.mjs';

export const SCAN_KINDS = ['dependencies', 'licences', 'secrets'];
const SEVERITY = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
// A severity the tool did not give (pip-audit names none) is treated as critical: nothing is guessed in its favour.
export const severityRank = (s) => SEVERITY[s] ?? SEVERITY.critical;
const LIMIT = { high: 3, medium: 2, low: 1, none: -1 };
const DAY = 86_400_000;
const HISTORY = 50;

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

/**
 * Records the result of one scan. New findings are opened, findings seen again are updated, and an earlier finding of
 * this kind that the scan covered but did not report is marked fixed, with the scan as evidence.
 */
export function recordScan(ctx, d, emit, kind, result, { mark = null } = {}) {
  if (!SCAN_KINDS.includes(kind)) fail('USAGE', `Unknown scan "${kind}". Use one of: ${SCAN_KINDS.join(', ')}.`);
  const at = nowIso(ctx.now()); let commit = null; try { commit = ctx.git.head() ?? null; } catch { /* not a repository */ }
  const seen = new Set(); const counts = { found: 0, reopened: 0, fixed: 0 };
  for (const f of result.findings) {
    if (seen.has(f.id)) continue; seen.add(f.id);
    const cur = d.security[f.id];
    if (!cur) { d.security[f.id] = { ...f, status: 'open', firstSeen: at, lastSeen: at, acceptance: null, history: [{ at, event: 'found', commit }] }; counts.found++; emit('security.found', { summary: `${f.id} [${f.severity}] ${f.title}` }); continue; }
    Object.assign(cur, { severity: f.severity, title: f.title, evidence: f.evidence, remediation: f.remediation, subject: f.subject, lastSeen: at });
    if (cur.status === 'fixed') { cur.status = 'open'; cur.acceptance = null; cur.fixedAt = null; note(cur, at, 'reported again', { commit }); counts.reopened++; emit('security.reopened', { summary: `${cur.id} is reported again: ${cur.title}` }); }
  }
  for (const cur of Object.values(d.security)) {
    if (cur.kind !== kind || seen.has(cur.id) || cur.status === 'fixed' || !result.covered.has(cur.scope)) continue;
    cur.status = 'fixed'; cur.fixedAt = at; cur.fixEvidence = `The ${kind} scan of ${at}${commit ? ` at commit ${commit.slice(0, 10)}` : ''} covered it and no longer reports it`;
    note(cur, at, 'fixed', { commit }); counts.fixed++; emit('security.fixed', { summary: `${cur.id} is fixed: ${cur.fixEvidence}` });
  }
  d.meta.securityScans = { ...(d.meta.securityScans ?? {}), [kind]: { kind, at, commit, complete: !!result.complete, mark, summary: clip(result.summary, 500), findings: seen.size } };
  emit('security.scanned', { summary: `${kind} scan: ${seen.size} finding(s), ${counts.found} new, ${counts.fixed} fixed${result.complete ? '' : '. Incomplete: '}${result.complete ? '' : clip(result.summary, 200)}` });
  return { kind, ...counts, findings: seen.size, complete: !!result.complete };
}

/** Runs the scans and records them. The dependency audit uses the project's own tools (see supply.mjs). */
export async function runScans(ctx, { kinds = SCAN_KINDS, audit = {}, env = process.env } = {}) {
  const loaded = loadPolicies({ config: ctx.config, env }); const out = [];
  const results = {};
  const mark = lockfileMark(ctx.root);
  if (kinds.includes('dependencies')) results.dependencies = dependencyFindings(await auditDependencies(ctx.root, audit));
  if (kinds.includes('licences')) { const inv = inventory(ctx.root); results.licences = licenceFindings(checkLicences(inv, licenceRules(ctx.config, loaded.settings)), inv); }
  if (kinds.includes('secrets')) results.secrets = secretFindings(ctx.root, ctx.git);
  ctx.store.transact((d, emit) => { for (const [k, r] of Object.entries(results)) out.push(recordScan(ctx, d, emit, k, r, { mark: k === 'secrets' ? null : mark })); });
  return out;
}

// ---- risk acceptance ---------------------------------------------------------------------------------------------------

/**
 * Asks the user to accept the risk of one finding for a number of days. Anyone may ask; only the user's answer counts,
 * and only within the policy's limits.
 */
export function askToAcceptSecurityRisk(ctx, d, emit, id, { reason = '', days = null } = {}, { env = process.env } = {}) {
  const f = d.security[id] ?? fail('UNKNOWN_FINDING', `There is no security finding ${id}.`);
  if (f.status === 'fixed') fail('NOT_OPEN', `${id} is fixed, so there is no risk to accept.`);
  const s = loadPolicies({ config: ctx.config, env }).settings;
  if (!s.allowRiskAcceptance) fail('NOT_ALLOWED', `The policy does not allow accepting security risks (policy.security.allowRiskAcceptance is false). Fix ${id} instead: ${f.remediation}`);
  if (!String(reason).trim()) fail('NO_REASON', 'Say why the risk is acceptable for now (--reason).');
  const n = Number(days ?? s.maxAcceptanceDays);
  if (!Number.isInteger(n) || n < 1 || n > s.maxAcceptanceDays) fail('BAD_DAYS', `--days must be a whole number from 1 to ${s.maxAcceptanceDays}, the policy's limit.`);
  return requestApproval(ctx, d, emit, { kind: 'accept-security-risk', title: `Accept the security risk of ${id} for ${n} day(s): ${clip(f.title, 120)}`, decision: id, binding: `${id}:${f.severity}:${n}`, items: { finding: id, days: n, reason: clip(reason, 500) },
    details: [`Severity ${f.severity}. ${clip(f.evidence, 200)}`, `Remedy: ${clip(f.remediation, 200)}`, `Reason: ${clip(reason, 300)}`, `It counts for ${n} day(s) from the approval. Then it blocks delivery again until it is fixed or accepted again`] });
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
    const days = Math.min(a.items.days, settings.maxAcceptanceDays); const from = Date.parse(a.closedAt ?? a.securityApplied);
    f.acceptance = { approval: a.id, reason: a.items.reason, severity: f.severity, at: nowIso(from), until: nowIso(from + days * DAY), days, by: 'user', evidence: a.evidence?.hash ?? null };
    f.status = 'accepted'; note(f, a.securityApplied, 'risk accepted', { approval: a.id, until: f.acceptance.until });
    emit('security.accepted', { summary: `${f.id}: the user accepted the risk until ${f.acceptance.until} (${a.id})` });
  }
}

/** Is an acceptance valid now? It ends at its expiry, at the policy's current limit, or when the severity rose. */
function acceptanceValid(f, settings, now) {
  const a = f.acceptance; if (!a || f.status !== 'accepted' || !settings.allowRiskAcceptance) return false;
  const until = Math.min(Date.parse(a.until), Date.parse(a.at) + settings.maxAcceptanceDays * DAY);
  return now < until && severityRank(f.severity) <= severityRank(a.severity);
}

// ---- the gate ----------------------------------------------------------------------------------------------------------

/** Does this finding block at the given limit? Critical findings always do. */
export const blocksAt = (f, limit) => severityRank(f.severity) >= SEVERITY.critical || severityRank(f.severity) > LIMIT[limit];

/**
 * The security gate. Runs inside a transaction: it applies approved acceptances and records expired ones. Returns the
 * reasons delivery must wait, each with its remedy, and the findings that block.
 */
export function securityGate(ctx, d, emit, { env = process.env } = {}) {
  const policy = checkPolicy(ctx, d, emit, { env }); const s = policy.settings; const now = ctx.now(); const reasons = [];
  for (const v of policy.violations) reasons.push({ code: v.code, text: v.message, remedy: v.remediation });
  applyAcceptances(ctx, d, emit, s);
  for (const f of Object.values(d.security)) {
    if (f.status !== 'accepted' || acceptanceValid(f, s, now)) continue;
    const at = nowIso(now); f.status = 'open'; note(f, at, 'acceptance ended', { approval: f.acceptance?.approval, until: f.acceptance?.until });
    emit('security.acceptance-expired', { summary: `${f.id}: the accepted risk (${f.acceptance?.approval}) ended ${f.acceptance?.until ?? ''}. It blocks again until it is fixed or accepted again` });
  }
  const scans = d.meta.securityScans ?? {}; let mark = null;
  for (const k of s.scans) {
    const scan = scans[k];
    if (!scan) { reasons.push({ code: 'SCAN_MISSING', text: `The policy requires the ${k} scan, and none is recorded`, remedy: `devpilot security scan --only ${k}` }); continue; }
    if (!scan.complete) reasons.push({ code: 'SCAN_INCOMPLETE', text: `The last ${k} scan (${scan.at}) was incomplete: ${scan.summary}. An incomplete scan is not a clean result`, remedy: `Make the scan complete (see docs/security-scanning.md), then run: devpilot security scan --only ${k}` });
    if (k !== 'secrets' && scan.mark) { mark ??= lockfileMark(ctx.root); if (scan.mark !== mark) reasons.push({ code: 'SCAN_OUTDATED', text: `The lockfiles changed after the last ${k} scan (${scan.at})`, remedy: `devpilot security scan --only ${k}` }); }
  }
  const pending = new Set(Object.values(d.approvals).filter((a) => a.kind === 'accept-security-risk' && a.status === 'pending').map((a) => a.decision));
  const blocking = Object.values(d.security).filter((f) => f.status !== 'fixed' && !acceptanceValid(f, s, now) && blocksAt(f, s.maxAllowedSeverity)).sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (a.id < b.id ? -1 : 1));
  for (const f of blocking) reasons.push({ code: 'FINDING', finding: f.id, text: `${f.id} [${f.severity}] ${f.title}${pending.has(f.id) ? '. An acceptance is asked for and not answered yet, which is not a fix' : ''}`, remedy: f.remediation });
  return { ok: reasons.length === 0, reasons, blocking: blocking.map((f) => f.id), settings: s };
}

/** The gate for one delivery route: holds delivery with one blocker while it fails, and resolves the blocker once it passes. */
export function deliveryGate(ctx, route, { env = process.env } = {}) {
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
  lines.push(`Findings: ${by('open').length} open, ${by('accepted').length} accepted, ${by('fixed').length} fixed`);
  for (const f of [...by('open'), ...by('accepted')].sort((a, b) => severityRank(b.severity) - severityRank(a.severity))) lines.push(`  ${f.id} [${f.severity}] ${f.status === 'accepted' ? `ACCEPTED until ${f.acceptance.until.slice(0, 10)} (${f.acceptance.approval}) ` : ''}${f.title}\n    Evidence: ${f.evidence}\n    Remedy: ${f.remediation}`);
  if (gate) lines.push(gate.ok ? 'Delivery gate: passes' : `Delivery gate: HOLDS delivery\n${gate.reasons.map((r) => `  - ${r.text}\n    Remedy: ${r.remedy}`).join('\n')}`);
  return lines.join('\n');
}
