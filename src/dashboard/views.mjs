// What the sidebar and the dashboard show beside the overview: security findings, team, policies, the audit trail, the
// summary of the dependency graph and the latest test results. Read only: nothing here scans, synchronizes, records or
// approves anything, and each part is null or empty when its feature or its data is absent.
import fs from 'node:fs';
import path from 'node:path';
import { TYPED_ONLY } from '../lib/approvals.mjs';
import { verifyChain } from '../lib/audit.mjs';
import { loadPolicies } from '../lib/policy.mjs';
import { SCAN_KINDS, blocksAt, severityRank } from '../lib/security.mjs';
import { clip } from '../lib/util.mjs';

const text = (x, n = 200) => (typeof x === 'string' ? clip(x, n) : x === null || x === undefined ? null : clip(String(x), n));
const list = (x) => (Array.isArray(x) ? x : []);

/** Open and accepted findings, worst first, and the last scan of each kind. "above" means above the policy's limit. */
export function securityView(d, settings) {
  const all = Object.values(d.security ?? {}); const by = (s) => all.filter((f) => f.status === s).length; const limit = settings?.maxAllowedSeverity ?? 'medium';
  const scans = d.meta?.securityScans ?? {};
  return {
    counts: { open: by('open'), accepted: by('accepted'), fixed: by('fixed') }, limit,
    scans: SCAN_KINDS.map((k) => (scans[k] ? { kind: k, at: scans[k].at ?? null, complete: !!scans[k].complete, findings: Number(scans[k].findings) || 0, summary: text(scans[k].summary, 300) } : { kind: k, at: null })),
    findings: all.filter((f) => f.status !== 'fixed').sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (a.id < b.id ? -1 : 1)).slice(0, 50).map((f) => ({
      id: text(f.id, 40), kind: text(f.kind, 30), severity: text(f.severity, 20), title: text(f.title, 200), status: text(f.status, 20), above: f.status === 'open' && blocksAt(f, limit),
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

/** The policies that apply: which files, the security gate settings, the violations, and what the journal recorded. */
export function policyView(config, d, { env = process.env } = {}) {
  const r = loadPolicies({ config, env }); const rec = d.meta?.policy ?? null;
  return {
    any: !!r.any, organization: r.org ? { file: path.basename(String(r.org.file ?? '')), revision: text(r.org.policy?.revision, 40), readable: !r.org.errors?.length } : null,
    project: r.project ? { revision: text(r.project.policy?.revision, 40) } : null, settings: r.settings,
    violations: list(r.violations).slice(0, 20).map((v) => ({ code: text(v.code, 60), field: text(v.field, 80), message: text(v.message, 400) })),
    recorded: rec ? { at: rec.at ?? null, approval: text(rec.approval, 20), current: rec.hash === r.hash } : null,
  };
}

/** The latest result of each check, newest first. Flaky marks and failure classes are passed on where a result has them. */
export function testsView(d) {
  const newest = new Map(); for (const e of Object.values(d.evidence ?? {})) if (!newest.has(e.unit) || newest.get(e.unit).n < e.n) newest.set(e.unit, e);
  return [...newest.values()].sort((a, b) => b.n - a.n).slice(0, 50).map((e) => ({
    unit: text(e.unit, 80), state: text(e.state ?? e.status, 30), item: text(e.item, 40), at: e.endedAt ?? null, counts: e.counts ? { passed: Number(e.counts.passed) || 0, failed: Number(e.counts.failed) || 0 } : null,
    ...(e.flaky !== undefined ? { flaky: !!e.flaky } : {}), ...(typeof e.failureClass === 'string' ? { failureClass: text(e.failureClass, 40) } : {}), ...(typeof e.class === 'string' ? { failureClass: text(e.class, 40) } : {}),
  }));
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
  const policies = part(() => policyView(ctx.config, d, { env }));
  return {
    typedOnly: Object.keys(TYPED_ONLY), security: part(() => securityView(d, policies.settings)), team: part(() => teamView(ctx.config, d)), policies,
    audit: part(() => auditView(ctx)), graph: part(() => graphSummary(graph)), tests: part(() => testsView(d)),
  };
}
