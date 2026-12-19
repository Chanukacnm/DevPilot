// What a changed requirement reaches: one assessment across the design, the plan, findings, tests, approvals and delivery.
//
// It is worked out from the dependency graph. A requirement that nothing traces to is not taken to affect nothing: every
// task counts as possibly affected and the assessment says that it was widened. The assessment only lists. It changes no
// task, approval or batch; planning again and the gate checks decide what happens to them.
import { clip, nowIso, uniq } from './util.mjs';
import { dependencyGraph, impactOf } from './graph.mjs';
import { leaves } from './plan.mjs';

const LIST = 200; const DESIGN = new Set(['screen', 'component', 'architecture', 'decision', 'entity', 'dto', 'endpoint']);
const DONE = new Set(['committed', 'queued', 'held', 'pr_open', 'merged']);
const bare = (x) => String(x).replace(/^requirement:/, '');
const SECURITY = /\b(?:secur\w*|auth\w*|permission\w*|privacy|personal data|encrypt\w*|password\w*|token\w*|access control)\b/i;

/** Whether an input names a requirement: one the graph defines, or one of the registry. */
export function isRequirement(g, d, x) {
  const id = bare(x); const n = g.nodes.get(`requirement:${id}`);
  return n?.type === 'requirement' || ['requirement', 'acceptance', 'constraint'].includes(d.instructions?.[id]?.type);
}

/**
 * The assessment of a requirement change. `change` is a list of changed IDs, or { added, changed, removed }.
 * Returns what is affected, which approvals need to be given again, the batches waiting for delivery that hold affected
 * work, and the work that is not affected and keeps its evidence.
 */
export function requirementImpact(ctx, d, change, { knowledge = null, graph = null } = {}) {
  const c = Array.isArray(change) ? { added: [], changed: change.map(bare), removed: [] } : { added: (change.added ?? []).map(bare), changed: (change.changed ?? []).map(bare), removed: (change.removed ?? []).map(bare) };
  const g = graph ?? dependencyGraph({ ...ctx, state: d }, { state: d, knowledge }); const items = d.items ?? {};
  const traced = (id) => (g.in.get(`requirement:${id}`) ?? []).some((e) => e.type === 'implements');
  const asked = uniq([...c.changed, ...c.removed]); const mapped = asked.filter(traced); const unmapped = asked.filter((id) => !traced(id));
  const r = impactOf(g, mapped.map((id) => `requirement:${id}`), { allowWiden: false }); const hit = new Map(r.nodes.map((n) => [n.id, n]));
  const notes = [];
  if (unmapped.length) notes.push(`Nothing in the design or the plan traces to ${unmapped.join(', ')}, so no work can be ruled out: every task counts as possibly affected`);
  if (g.incomplete.length) notes.push(...g.incomplete.map((x) => `The graph is incomplete: ${x}`));
  if (c.added.length) notes.push(`New: ${c.added.join(', ')}. Nothing is built for ${c.added.length > 1 ? 'them' : 'it'} yet; planning adds the tasks`);
  // Tasks: traced ones with the chain that reaches them, then (when a requirement is not traced) all others as possibly affected.
  const all = leaves(items); const affected = new Map();
  for (const it of all) {
    const n = hit.get(`task:${it.id}`); const direct = (it.requirements ?? []).filter((x) => asked.includes(x));
    if (n || direct.length) affected.set(it.id, { id: it.id, title: clip(it.title, 120), how: direct.length ? `builds ${direct.join(', ')}` : 'through the design it builds', reason: n ? n.path.map((p) => p.replace(/^[a-z]+:/, '')).join(' <- ') : `names ${direct.join(', ')}`, traced: true });
  }
  if (unmapped.length) for (const it of all) if (!affected.has(it.id) && !it.deferred) affected.set(it.id, { id: it.id, title: clip(it.title, 120), how: 'possibly: the requirement is not traced', reason: `${unmapped.join(', ')} is not traced to any work`, traced: false });
  const state = (it) => (it.deferred || it.hold?.kind === 'deferred' ? 'deferred' : DONE.has(it.delivery) || it.verification === 'verified' ? 'done' : 'pending');
  const tasks = [...affected.values()].map((t) => ({ ...t, state: state(items[t.id]), delivery: items[t.id].delivery ?? 'none', verification: items[t.id].verification ?? 'none' }));
  const ids = new Set(tasks.map((t) => t.id));
  // Design elements and the recorded artifact versions that define them, with the requirements document itself.
  const design = r.nodes.filter((n) => DESIGN.has(n.type)).map((n) => ({ id: n.id.replace(/^[a-z]+:/, ''), type: n.type, label: clip(n.label, 120) }));
  const arts = new Map();
  for (const n of r.nodes.filter((x) => DESIGN.has(x.type) || x.type === 'requirement')) for (const e of g.out.get(n.id) ?? []) if (e.type === 'defined-in') { const a = g.nodes.get(e.to); if (a) arts.set(e.to, { artifact: a.artifact ?? e.to.slice(9), version: a.v ?? null, status: a.status ?? null, because: n.id.replace(/^[a-z]+:/, '') }); }
  const artifacts = [...arts.values()].sort((a, b) => (`${a.artifact}${a.version}` < `${b.artifact}${b.version}` ? -1 : 1));
  // Findings of affected tasks. Open ones are checked against the new requirement; closed ones keep their evidence.
  const findings = Object.values(d.findings ?? {}).filter((f) => ids.has(f.item) || hit.has(`finding:${f.id}`)).map((f) => ({ id: f.id, item: f.item ?? null, status: f.status, severity: f.severity ?? null, action: ['OPEN', 'REOPENED', 'DISPUTED', 'FIXED'].includes(f.status) ? 'check against the changed requirement' : f.status === 'ACCEPTED_RISK' ? 'the accepted risk is looked at again' : 'evidence kept; checked again with its task' }));
  const tests = new Map();
  for (const t of tasks) for (const p of items[t.id].tests ?? []) tests.set(p, uniq([...(tests.get(p) ?? []), t.id]));
  for (const n of r.nodes.filter((x) => x.type === 'test')) { const p = n.id.slice(5); if (!tests.has(p)) tests.set(p, []); }
  // Approvals given for what changed. They are listed for renewal here; the gates ask for them.
  const approvals = []; const artKeys = new Set(artifacts.map((a) => `${a.artifact}@${a.version}`));
  for (const a of Object.values(d.approvals ?? {})) {
    if (!['approved', 'pending'].includes(a.status)) continue; let why = null;
    if (a.kind === 'design' && Object.entries(a.items?.artifacts ?? {}).some(([id, v]) => artKeys.has(`${id}@${v}`))) why = 'it approved a design version the changed requirement reaches';
    else if (a.kind === 'scope' && a.status === 'approved' && (tasks.length || c.added.length || c.removed.length)) why = 'it approved the scope, which the change alters';
    else if (['task', 'commit-task'].includes(a.kind) && ids.has(a.item)) why = `it was given for ${a.item}, which is affected`;
    else if (a.kind === 'accept-risk' && findings.some((f) => f.id === a.decision)) why = `it accepted the risk of ${a.decision}, whose task is affected`;
    else if (a.kind === 'deployment' && a.status === 'approved' && tasks.some((t) => t.state === 'done')) why = 'it authorized a deployment that includes affected work';
    if (why) approvals.push({ id: a.id, kind: a.kind, status: a.status, title: clip(a.title, 120), why });
  }
  // Delivery: pull requests that are being made or are open with affected work, and affected commits waiting in the queue.
  const pullRequests = Object.values(d.prs ?? {}).filter((p) => ['creating', 'open'].includes(p.state) && (p.items ?? []).some((i) => ids.has(i))).map((p) => ({ key: p.key, url: p.url ?? null, route: p.route ?? null, items: (p.items ?? []).filter((i) => ids.has(i)) }));
  const queued = tasks.filter((t) => ['committed', 'queued', 'held'].includes(t.delivery)).map((t) => ({ item: t.id, delivery: t.delivery }));
  const kept = all.filter((it) => !ids.has(it.id)).map((it) => it.id);
  const security = asked.concat(c.added).some((id) => /^SEC-/.test(id) || SECURITY.test(d.instructions?.[id]?.text ?? '') || SECURITY.test(g.nodes.get(`requirement:${id}`)?.label ?? ''));
  if (security) notes.push('The change concerns security: the security review of the affected tasks has to be done again');
  const cap = (l) => l.slice(0, LIST);
  return {
    requirements: c, mapped, unmapped, scope: unmapped.length ? 'widened' : 'exact', security, notes,
    artifacts: cap(artifacts), design: cap(design), tasks: { done: cap(tasks.filter((t) => t.state === 'done')), pending: cap(tasks.filter((t) => t.state === 'pending')), deferred: cap(tasks.filter((t) => t.state === 'deferred')), count: tasks.length },
    findings: cap(findings), tests: cap([...tests].map(([test, by]) => ({ test, tasks: by }))), approvals: cap(approvals), batches: { pullRequests: cap(pullRequests), queued: cap(queued) },
    unaffected: { count: kept.length, tasks: kept.slice(0, 50) },
  };
}

/** The assessment in a few ids, as the journal keeps it. */
export const compactImpact = (a, at) => ({
  at, requirements: a.requirements, scope: a.scope, unmapped: a.unmapped, security: a.security, artifacts: a.artifacts.slice(0, 30).map((x) => `${x.artifact}@v${x.version}`),
  tasks: { done: a.tasks.done.slice(0, 50).map((t) => t.id), pending: a.tasks.pending.slice(0, 50).map((t) => t.id), count: a.tasks.count }, findings: a.findings.slice(0, 50).map((f) => f.id), tests: a.tests.slice(0, 50).map((t) => t.test),
  approvals: a.approvals.slice(0, 30).map((x) => ({ id: x.id, kind: x.kind, why: x.why })), batches: { pullRequests: a.batches.pullRequests.slice(0, 20).map((p) => p.key), queued: a.batches.queued.slice(0, 50).map((q) => q.item) }, unaffected: a.unaffected.count,
});
const summaryOf = (a) => `Impact of the requirement change (${[...a.requirements.changed, ...a.requirements.removed, ...a.requirements.added].slice(0, 6).join(', ')}): ${a.tasks.done.length} done and ${a.tasks.pending.length} pending task(s) affected, ${a.findings.length} finding(s), ${a.tests.length} test(s), ${a.approvals.length} approval(s) to renew, ${a.batches.pullRequests.length + a.batches.queued.length} delivery item(s); ${a.unaffected.count} task(s) unaffected and kept${a.scope === 'widened' ? '. Widened: not every requirement is traced' : ''}`;

/** Work out the assessment and record it in the journal. Never throws: an assessment that fails is recorded as failed and widened. */
export function recordRequirementImpact(ctx, d, emit, change, opts = {}) {
  const at = nowIso(ctx.now?.() ?? Date.now()); let compact;
  try { const a = requirementImpact(ctx, d, change, opts); compact = compactImpact(a, at); emit('requirements.impact', { summary: summaryOf(a), assessment: compact }); }
  catch (e) { compact = { at, error: clip(e.message, 300), scope: 'widened' }; emit('requirements.impact', { summary: `The impact of the requirement change could not be worked out (${clip(e.message, 200)}). Every task counts as possibly affected`, assessment: compact }); }
  return compact;
}

/** Record an assessment made outside the engine (devpilot impact) in the journal. Returns false when the state was busy. */
export function journalImpact(ctx, a) {
  try { ctx.store.transact((d, emit) => { emit('requirements.impact', { summary: summaryOf(a), assessment: compactImpact(a, nowIso(ctx.now?.() ?? Date.now())), source: 'command' }); }); return true; } catch { return false; }
}

export function requirementImpactText(a) {
  const ids = (l, f = (x) => x.id) => (l.length ? l.map(f).join(', ') : 'none');
  const rows = (title, l, f) => (l.length ? [`${title}:`, ...l.slice(0, 40).map((x) => `  ${f(x)}`), ...(l.length > 40 ? [`  ... and ${l.length - 40} more`] : [])] : [`${title}: none`]);
  const c = a.requirements;
  return [
    `Requirement change: ${[c.changed.length ? `changed ${c.changed.join(', ')}` : '', c.removed.length ? `removed ${c.removed.join(', ')}` : '', c.added.length ? `added ${c.added.join(', ')}` : ''].filter(Boolean).join('; ')} (scope ${a.scope})`,
    ...a.notes.map((n) => `Note: ${n}`),
    ...rows('Artifacts', a.artifacts, (x) => `${x.artifact} version ${x.version ?? '?'} (${x.status ?? 'unknown'}), through ${x.because}`),
    `Design elements: ${ids(a.design)}`,
    ...rows('Done tasks to check again', a.tasks.done, (t) => `${t.id} ${t.title}: ${t.how} (${t.reason})`),
    ...rows('Pending tasks to replan', a.tasks.pending, (t) => `${t.id} ${t.title}: ${t.how} (${t.reason})`),
    ...rows('Findings', a.findings, (f) => `${f.id} (${f.status}${f.item ? `, ${f.item}` : ''}): ${f.action}`),
    `Tests to run again: ${ids(a.tests, (t) => t.test)}`,
    ...rows('Approvals to renew', a.approvals, (x) => `${x.id} (${x.kind}, ${x.status}): ${x.why}`),
    ...rows('Pending delivery', [...a.batches.pullRequests.map((p) => ({ t: `pull request ${p.url ?? p.key}: ${p.items.join(', ')}` })), ...a.batches.queued.map((q) => ({ t: `${q.item} waits for delivery (${q.delivery})` }))], (x) => x.t),
    `Unaffected and kept with their evidence: ${a.unaffected.count} task(s)${a.unaffected.tasks.length ? ` (${a.unaffected.tasks.join(', ')}${a.unaffected.count > a.unaffected.tasks.length ? ', ...' : ''})` : ''}`,
    'Nothing was changed. Planning again and the gates decide what is redone and asked again.',
  ].join('\n');
}
