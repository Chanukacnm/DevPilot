// What the sidebar and the dashboard show beside the overview: security findings, team, policies, the audit trail, the
// summary of the dependency graph and the latest test results. Read only: nothing here scans, synchronizes, records or
// approves anything, and each part is null or empty when its feature or its data is absent.
import fs from 'node:fs';
import path from 'node:path';
import { TYPED_ONLY } from '../lib/approvals.mjs';
import { verifyChain } from '../lib/audit.mjs';
import { valueAt } from '../lib/config.mjs';
import { gateSettings, loadPolicies, projectRuleViolations, recordPolicy } from '../lib/policy.mjs';
import { SCAN_KINDS, acceptanceValid, holdsDelivery as countsAtGate, severityRank, withLimits } from '../lib/security.mjs';
import { clip, hashOf } from '../lib/util.mjs';

const text = (x, n = 200) => (typeof x === 'string' ? clip(x, n) : x === null || x === undefined ? null : clip(String(x), n));
const list = (x) => (Array.isArray(x) ? x : []);

/**
 * Does this finding hold delivery now? The same test as the security gate, from the same functions (security.mjs):
 * every finding that is not fixed blocks when its kind counts at the gate and its severity is above the limit, a finding
 * waiting for its re-review included, unless its acceptance is still valid. The gate itself is not called because it runs
 * inside a transaction and changes the state.
 */
const holdsNow = (f, settings, now) => f.status !== 'fixed' && countsAtGate(f, settings) && !acceptanceValid(f, settings, now);

/**
 * Findings that are not fixed, worst first, and the last scan of each kind. "above" means the finding holds delivery under
 * the policy, as the gate counts it; "review" counts findings the scan no longer reports that wait for their re-review,
 * which still hold delivery. `settings` is the gate's settings with the acceptance limits (security.mjs, withLimits).
 */
export function securityView(d, settings, { now = Date.now() } = {}) {
  const all = Object.values(d.security ?? {}); const by = (s) => all.filter((f) => f.status === s).length;
  const s = { ...withLimits({ settings: gateSettings({}), effective: {} }), ...(settings ?? {}) }; const limit = s.maxAllowedSeverity;
  const scans = d.meta?.securityScans ?? {}; const holds = new Set(all.filter((f) => holdsNow(f, s, now)).map((f) => f.id));
  return {
    counts: { open: by('open'), review: by('fix-review'), accepted: by('accepted'), fixed: by('fixed') }, limit, blocking: holds.size,
    // Scans the policy requires that are missing or incomplete hold delivery as well (the gate's SCAN_MISSING and SCAN_INCOMPLETE).
    requiredScans: list(s.scans).map((k) => ({ kind: text(k, 30), missing: !scans[k], incomplete: !!scans[k] && !scans[k].complete })).filter((x) => x.missing || x.incomplete),
    scans: SCAN_KINDS.map((k) => (scans[k] ? { kind: k, at: scans[k].at ?? null, complete: !!scans[k].complete, findings: Number(scans[k].findings) || 0, summary: text(scans[k].summary, 300) } : { kind: k, at: null })),
    findings: all.filter((f) => f.status !== 'fixed').sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (a.id < b.id ? -1 : 1)).slice(0, 50).map((f) => ({
      id: text(f.id, 40), kind: text(f.kind, 30), severity: text(f.severity, 20), title: text(f.title, 200), status: text(f.status, 20), above: holds.has(f.id), task: text(f.task, 40),
      until: f.status === 'accepted' ? text(f.acceptance?.until, 40) : null, approval: f.status === 'accepted' ? text(f.acceptance?.approval, 20) : null, remediation: text(f.remediation, 300) })),
  };
}

/** The team board as the last synchronization saw it. Null when team coordination is off. */
export function teamView(config, d) {
  if (!config?.team?.enabled) return null;
  const t = d.meta?.team ?? null;
  return { synced: t?.at ?? null, developer: text(config.team.developer ?? t?.developer, 40), error: text(t?.error, 300), sharedRemaining: t?.sharedRemaining ?? null, others: t?.others ?? null,
    members: list(t?.members).slice(0, 50).map((m) => ({ developer: text(m.developer, 40), workers: Number(m.workers) || 0, items: list(m.items).slice(0, 20).map((x) => text(x, 40)), active: !!m.active })),
    conflicts: list(t?.conflicts).slice(0, 20).map((x) => text(x, 40)), handedToMe: list(t?.handedToMe).slice(0, 20).map((x) => text(x, 40)) };
}

// The rules checked against the project's files (architecture boundaries, names in fixtures) read every file under their
// folders, and the views are asked for on every update. Their result is kept while the files are the same: the checked-out
// commit, the files Git reports as changed and their sizes and times. A check that took long is repeated at most every
// 30 s even when files change, so a large project is not read again on every update; the view says when it was checked.
const SLOW_MS = 500; const SLOW_EVERY_MS = 30_000;
const rulesCache = { key: null, root: null, value: null, at: 0, tookMs: 0 };
function filesMark(ctx) {
  const git = ctx.git; if (!git?.isRepo()) return 'no-git';
  const changed = git.dirty().map((x) => { let st = null; try { const s = fs.statSync(path.join(ctx.root, x.file)); st = [s.size, s.mtimeMs]; } catch { /* deleted */ } return [x.code, x.file, st]; });
  return hashOf([git.head(), changed]);
}
function fileRuleViolations(ctx, d, effective, clock) {
  const part = { architecture: valueAt(effective, 'architecture') ?? {}, data: valueAt(effective, 'data') ?? {} };
  if (!list(part.architecture.forbiddenImports).length && !list(part.data.fixtureNames).length) return { list: [], checkedAt: null };
  const key = hashOf([ctx.root, part, filesMark(ctx)]); const now = clock();
  const same = rulesCache.root === ctx.root && rulesCache.value;
  if (same && (rulesCache.key === key || (rulesCache.tookMs >= SLOW_MS && now - rulesCache.at < SLOW_EVERY_MS))) return rulesCache.value;
  const t0 = clock(); const found = projectRuleViolations(ctx, d, part);
  Object.assign(rulesCache, { key, root: ctx.root, value: { list: found, checkedAt: new Date(now).toISOString() }, at: now, tookMs: clock() - t0 });
  return rulesCache.value;
}

/**
 * The violations the delivery gate counts (policy.mjs, checkPolicy), worked out without writing anything: the merged
 * policy's own, the project rules (architecture boundaries, fixture names, branch and commit names), and a policy weaker
 * than the recorded one. That last check runs on a copy of the state, so nothing is recorded and no event is written.
 */
export function policyViolations(ctx, d, loaded, { clock = Date.now } = {}) {
  const files = fileRuleViolations(ctx, d, loaded.effective, clock);
  const naming = projectRuleViolations(ctx, d, { naming: valueAt(loaded.effective, 'naming') ?? {} });
  const weaker = ctx?.root && typeof ctx.now === 'function' && d?.meta ? recordPolicy(ctx, { ...d, approvals: d.approvals ?? {}, meta: { ...d.meta } }, () => {}, loaded) : [];
  return { list: [...list(loaded.violations), ...files.list, ...naming, ...weaker], checkedAt: files.checkedAt };
}

/** The policies that apply: which files, the security gate settings, the violations the gate counts, and what the journal recorded. */
export function policyView(ctx, d, { env = process.env, loaded = loadPolicies({ config: ctx?.config ?? null, env }), clock } = {}) {
  const r = loaded; const rec = d.meta?.policy ?? null; const v = policyViolations(ctx, d, r, clock ? { clock } : {});
  return {
    any: !!r.any, organization: r.org ? { file: path.basename(String(r.org.file ?? '')), revision: text(r.org.policy?.revision, 40), readable: !r.org.errors?.length } : null,
    project: r.project ? { revision: text(r.project.policy?.revision, 40) } : null, settings: r.settings,
    violations: v.list.slice(0, 20).map((x) => ({ code: text(x.code, 60), field: text(x.field, 80), message: text(x.message, 400) })), more: Math.max(0, v.list.length - 20), checkedAt: v.checkedAt,
    recorded: rec ? { at: rec.at ?? null, approval: text(rec.approval, 20), current: rec.hash === r.hash } : null,
  };
}

const number = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : null);
/**
 * The latest result of each check, newest first, read from the evidence record the engine writes (testing.mjs, runChecks):
 * the failure class from `failure.class`, flaky from the status FLAKY, a pass on a retry from `outcome`, the number of
 * attempts when the check was retried, and the time all attempts took (`elapsedMs`, or `durationMs` in older records).
 */
export function testsView(d) {
  const newest = new Map(); for (const e of Object.values(d.evidence ?? {})) if (!newest.has(e.unit) || newest.get(e.unit).n < e.n) newest.set(e.unit, e);
  return [...newest.values()].sort((a, b) => b.n - a.n).slice(0, 50).map((e) => {
    const failure = e.failure && typeof e.failure === 'object' ? e.failure : null;
    return {
      unit: text(e.unit, 80), state: text(e.state ?? e.status, 30), item: text(e.item, 40), at: e.endedAt ?? null, counts: e.counts ? { passed: Number(e.counts.passed) || 0, failed: Number(e.counts.failed) || 0 } : null,
      flaky: e.status === 'FLAKY' || e.state === 'FLAKY', outcome: text(e.outcome, 30), failureClass: text(failure?.class, 40), failureReason: text(failure?.reason, 300),
      attempts: Array.isArray(e.attempts) ? e.attempts.length : null, elapsedMs: number(e.elapsedMs) ?? number(e.durationMs),
    };
  });
}

/** The graph without its nodes and edges: counts, gaps, conflicts and what a design revision asks to re-check. */
export function graphSummary(g) {
  if (!g || g.error) return g?.error ? { error: text(g.error, 300) } : null;
  const k = g.knowledge;
  return { builtAt: g.builtAt ?? null, summary: g.summary ?? { nodes: {}, edges: {} }, incomplete: list(g.incomplete).slice(0, 20).map((x) => text(x, 300)), truncated: !!g.truncated,
    conflicts: list(g.conflicts).slice(0, 20).map((c) => ({ tasks: list(c.tasks).slice(0, 10).map((x) => text(x, 40)), shared: text(c.shared, 200) })),
    recheck: Object.values(g.recheck ?? {}).filter((r) => r?.artifacts).slice(0, 10).map((r) => ({ gate: text(r.gate, 40), approvals: list(r.approvals).slice(0, 20).map((x) => text(x, 20)), tasks: list(r.tasks).slice(0, 50).map((t) => ({ id: text(t.id, 40), reason: text(t.reason, 300) })), artifacts: list(r.artifacts).slice(0, 10).map((a) => ({ id: text(a.id, 40), from: a.from, to: a.to, changed: list(a.changed).length })) })),
    knowledge: k ? { version: k.version ?? 0, builtAt: k.builtAt ?? null, facts: Number(k.facts) || 0, stale: list(k.stale).length, outdated: list(k.outdated).slice(0, 20).map((x) => text(x, 60)), missing: !!k.missing, damaged: text(k.damaged, 200) } : null };
}

const auditCache = { mark: null, value: null };
/** The hash chain of the journal, checked again only when the journal changed. */
export function auditView(ctx) {
  let mark = 'none'; try { const st = fs.statSync(ctx.store.journalFile); mark = `${st.size}:${st.mtimeMs}:${ctx.store.journalFile}`; } catch { /* no journal yet */ }
  if (auditCache.mark !== mark) {
    let value; try { const r = verifyChain(ctx.store); value = { ok: r.ok, entries: r.entries, hashed: r.hashed, head: typeof r.head === 'string' ? r.head.slice(0, 16) : null, breaks: list(r.breaks).length, torn: !!r.torn }; } catch (e) { value = { error: text(e.message, 300) }; }
    auditCache.mark = mark; auditCache.value = value;
  }
  return auditCache.value;
}

/** Everything above in one answer for /api/views. `graph` is the dashboard's cached graph data, or null. */
export function extraViews(ctx, { graph = null, env = process.env } = {}) {
  let d; try { d = ctx.state; } catch (e) { return { error: text(e.message, 300) }; }
  const part = (f) => { try { return f(); } catch (e) { return { error: text(e.message, 300) }; } };
  let loaded = null; const policies = part(() => { loaded = loadPolicies({ config: ctx.config ?? null, env }); return policyView(ctx, d, { env, loaded }); });
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now();
  return {
    typedOnly: Object.keys(TYPED_ONLY), security: part(() => securityView(d, loaded ? withLimits(loaded) : null, { now })), team: part(() => teamView(ctx.config, d)), policies,
    audit: part(() => auditView(ctx)), graph: part(() => graphSummary(graph)), tests: part(() => testsView(d)),
  };
}
