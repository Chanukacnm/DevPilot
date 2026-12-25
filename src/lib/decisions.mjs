// The decision model: one record for each question the user answers, read the same way by the command line, the status
// service (and so the dashboard and the VS Code extension), DECISIONS.md and the agents' prompts.
//
// IDs. A decision is asked through an approval request, and the approval ID (A-n) is the decision's only shown ID: it is what
// the user types ("approve A-n"), so every interface and every prompt names the decision by it. The state keeps the record
// under its own key (D-n, from the decision counter, or an ID an agent gave), and that key is shown beside it as the "earlier
// ID", because versions up to 0.2.3 showed it and older documents and journals use it. An open question that is asked again
// in other words gets a new approval; the approvals it had before stay aliases. findDecision accepts any of these IDs.
//
// States. pending (asked, not answered), active (answered), rejected (turned down without an answer) and superseded (a later
// decision that names it in `supersedes` was answered). A decision is changed only by asking again with `supersedes`, and the
// old answer holds until the new one is given. The state is worked out from the records, so nothing has to be migrated.
import { clip, hashOf, normal, uniq } from './util.mjs';

const APPROVAL_ID = /^A-\d{1,9}$/;
/** IDs of the kind requirement registries use (FR-1, NFR-2.1, REQ-001, SEC-3). Only those in the registry count. */
const REFERENCE = /\b[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]+){0,3}-?\d+(?:\.\d+)*\b/g;

const records = (d) => Object.values(d?.decisions ?? {});
const minute = (iso) => (iso ? `${String(iso).slice(0, 16).replace('T', ' ')} UTC` : '');
/** The words of a question, for comparing two questions: case, punctuation and spacing do not count. */
const words = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The ID a decision is shown and answered by: its approval ID, or its own key when it was never asked through an approval. */
export const decisionRef = (d, q) => (typeof q?.approval === 'string' && APPROVAL_ID.test(q.approval) ? q.approval : q?.id ?? null);

// Lookups over every approval or every decision, made once for a whole pass instead of once for each decision: inside
// withDecisionIndex(d, fn) the helpers below read an index of that state; outside it they scan as before. The results are
// the same either way. fn must not change the decisions or approvals of d, and must not be async.
let scope = null;
function buildIndex(d) {
  const asked = new Map(); const superseder = new Map(); const byApproval = new Map();
  for (const a of Object.values(d?.approvals ?? {})) if (a.kind === 'decision') { const l = asked.get(a.decision); if (l) l.push(a.id); else asked.set(a.decision, [a.id]); }
  for (const x of records(d)) {
    if (x.status === 'approved' && x.supersedes !== undefined && x.id !== x.supersedes && !superseder.has(x.supersedes)) superseder.set(x.supersedes, x);
    if (!byApproval.has(x.approval)) byApproval.set(x.approval, x);
  }
  return { d, asked, superseder, byApproval };
}
const indexed = (d) => (scope && scope.d === d ? scope : null);
/** Runs fn with the decision lookups of d indexed once. Nested calls for the same state share the index. */
export function withDecisionIndex(d, fn) {
  if (!d || indexed(d)) return fn();
  const before = scope; scope = buildIndex(d);
  try { return fn(); } finally { scope = before; }
}

/** Every other ID the decision has had: its key in the state, then earlier approvals of the same question. */
export function decisionAliases(d, q) {
  const ref = decisionRef(d, q); const ix = indexed(d);
  const asked = ix ? ix.asked.get(q.id) ?? [] : Object.values(d?.approvals ?? {}).filter((a) => a.kind === 'decision' && a.decision === q.id).map((a) => a.id);
  return uniq([q.id, ...asked]).filter((x) => x && x !== ref);
}

/** The decision an ID names: its key (D-n), its approval ID (A-n), or an earlier approval of the same question. */
export function findDecision(d, ref) {
  const r = String(ref ?? '').trim(); if (!r || !d?.decisions) return null;
  if (Object.hasOwn(d.decisions, r)) return d.decisions[r];
  const a = d.approvals?.[r]; if (a?.kind === 'decision' && Object.hasOwn(d.decisions, a.decision ?? '')) return d.decisions[a.decision];
  const ix = indexed(d); if (ix) return ix.byApproval.get(r) ?? null;
  return records(d).find((q) => q.approval === r) ?? null;
}

/** The answered decision that replaced this one, or null. */
export const supersederOf = (d, q) => { const ix = indexed(d); if (ix) return ix.superseder.get(q.id) ?? null; return records(d).find((x) => x.id !== q.id && x.supersedes === q.id && x.status === 'approved') ?? null; };

/** The decision that holds now for an ID: the one it names, or the latest answered decision that replaced it. */
export function currentDecision(d, ref) {
  let q = findDecision(d, ref);
  for (let i = 0; q && i < 50; i++) { const next = supersederOf(d, q); if (!next) break; q = next; }
  return q;
}

/** pending, active, rejected or superseded. */
export function decisionState(d, q) {
  if (supersederOf(d, q)) return 'superseded';
  return { approved: 'active', pending: 'pending', rejected: 'rejected' }[q.status] ?? String(q.status ?? 'pending');
}

/**
 * Who decided, when, and how. A decision answered through an approval names the approval and how the user gave it: typed at
 * the start of a prompt or chosen in a question dialog, and the people who signed it where the policy needs approval roles.
 * A record of an earlier version without that evidence says so instead of inventing it.
 */
export function decisionProvenance(d, q) {
  const asked = { by: q.source || 'coordinator', at: q.at ?? null };
  const a = d?.approvals?.[q.approvalEvidence?.approval ?? q.approval] ?? null;
  const e = q.approvalEvidence ?? (a?.evidence && ['approved', 'rejected'].includes(a.status) ? { approval: a.id, answer: a.status, source: a.evidence.source, session: a.evidence.session ?? null, at: a.closedAt ?? null } : null);
  if (q.status === 'pending') return { asked, by: null, at: null, approval: decisionRef(d, q), how: 'not answered yet', text: `asked by ${asked.by}${asked.at ? ` ${minute(asked.at)}` : ''}` };
  if (!e) return { asked, by: null, at: q.answeredAt ?? null, approval: null, how: 'recorded', text: 'recorded by an earlier version of DevPilot, with no typed approval on record' };
  const signed = (a?.signatures ?? []).filter((s) => s.binding === a.binding).map((s) => `${clip(s.by?.email ?? s.by?.name ?? s.by?.developer ?? 'an unknown person', 80)}${s.roles?.length ? ` (${s.roles.join(', ')})` : ''}`);
  const verb = e.answer === 'rejected' ? 'reject' : 'approve';
  const own = q.status === 'approved' && (e.answer === 'rejected' || (q.answer && q.answer !== q.recommended && q.answer !== 'approved'));
  const how = e.source === 'user-prompt' ? `typed "${verb} ${e.approval}"${own ? ' with their own answer' : ''}` : `chose an answer to ${e.approval} in a question dialog`;
  const by = signed.length ? signed.join(', ') : 'the user';
  return { asked, by, at: e.at ?? null, approval: e.approval, how, text: `${by} ${how}${e.at ? `, ${minute(e.at)}` : ''}` };
}

/** One decision as every interface shows it. `id` is the shown ID; `key` is the record's key in the state. */
export function decisionRecord(d, q) { return withDecisionIndex(d, () => recordOf(d, q)); }
function recordOf(d, q) {
  const next = supersederOf(d, q); const before = q.supersedes ? d.decisions?.[q.supersedes] : null;
  const aliases = decisionAliases(d, q);
  return {
    id: decisionRef(d, q), key: q.id, alias: aliases[0] ?? null, aliases, state: decisionState(d, q), status: q.status,
    question: q.question, also: q.also ?? [], answer: q.answer ?? null, recommended: q.recommended ?? '', reason: q.reason ?? '', options: q.options ?? [], source: q.source ?? null,
    supersedes: before ? decisionRef(d, before) : q.supersedes ?? null, supersededBy: next ? decisionRef(d, next) : null, provenance: decisionProvenance(d, q),
  };
}

/** Every decision, in the order they were asked. */
export const decisionRecords = (d) => withDecisionIndex(d, () => records(d).map((q) => recordOf(d, q)));

/** The shown ID for a key or an ID, or the text itself when no decision has it (guidance of a removed decision, for example). */
export const decisionLabel = (d, ref) => { const q = findDecision(d, ref); return q ? decisionRef(d, q) : String(ref ?? ''); };

/**
 * The assumptions as they stand: those of the preparation documents that are finished now, in stage order. A document that
 * is written again (after a replan, or a review that sent it back) has none until it is finished, and then has only its new
 * ones, so assumptions are replaced instead of piling up. State of a version without assumptions per stage keeps its list.
 */
export function currentAssumptions(d) {
  const stages = Object.values(d?.stages ?? {}).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (!stages.some((s) => Array.isArray(s.assumptions))) return (Array.isArray(d?.meta?.assumptions) ? d.meta.assumptions : []).map((text) => ({ text: String(text), stage: null, title: null }));
  const out = []; const seen = new Set();
  for (const s of stages) if (s.status === 'done' && Array.isArray(s.assumptions)) for (const a of s.assumptions) { const text = String(a ?? '').trim(); const k = normal(text); if (text && !seen.has(k)) { seen.add(k); out.push({ text: clip(text, 1000), stage: s.id, title: s.title ?? s.id }); } }
  return out.slice(0, 200);
}

/** The registry entries a decision names, from its wording, options and answer. Its own IDs are never taken for one. */
function namedEntries(d, q) {
  const own = new Set([decisionRef(d, q), ...decisionAliases(d, q)]);
  const text = [q.question, ...(q.also ?? []), q.context, ...(q.options ?? []), q.recommended, q.answer].filter((x) => typeof x === 'string').join('\n');
  return uniq(text.match(REFERENCE) ?? []).filter((id) => !own.has(id) && Object.hasOwn(d.instructions ?? {}, id)).map((id) => d.instructions[id]);
}

/** The texts of the registry entries a decision names, recorded when it is asked so that a later change can be found. */
export const decisionBasis = (d, q) => namedEntries(d, q).filter((r) => r.status !== 'removed').slice(0, 20).map((r) => ({ id: r.id, hash: hashOf(normal(r.text)), text: clip(r.text, 300) }));

/**
 * Where the requirements and the decisions no longer agree. Deterministic, and each conflict says why:
 * - REQUIREMENT_REMOVED: an open or active decision names a registry entry that its source no longer contains;
 * - REQUIREMENT_CHANGED: it names an entry whose text changed after it was asked (against the text recorded then) or, for a
 *   record without that text, after it was answered;
 * - SAME_QUESTION: two active decisions answer the same question (the same words, ignoring case and punctuation) differently.
 * Limits: it reads IDs and wording, not meaning. A decision that never names a requirement ID, a requirement that contradicts
 * an answer in other words, and two differently worded questions about the same thing are not found.
 */
export function decisionConflicts(d) { return withDecisionIndex(d, () => conflictsOf(d)); }
function conflictsOf(d) {
  const live = records(d).filter((q) => ['pending', 'active'].includes(decisionState(d, q)));
  const out = [];
  for (const q of live) {
    const ref = decisionRef(d, q); const basis = new Map((q.basis ?? []).map((b) => [b.id, b])); const asked = clip(q.question, 160);
    for (const r of namedEntries(d, q)) {
      if (r.status === 'removed') {
        out.push({ code: 'REQUIREMENT_REMOVED', decision: ref, decisions: [ref], requirement: r.id, key: hashOf(['removed', q.id, r.id, r.removedAt ?? '']), message: `${ref} ("${asked}") names ${r.id}, which the requirements no longer contain${r.removedAt ? ` (removed ${minute(r.removedAt)})` : ''}`, options: [`Ask again with the current requirements: devpilot decision add --supersedes ${ref}`, `Keep ${ref}: resolve this blocker with the reason it still holds`] });
        continue;
      }
      const b = basis.get(r.id); const now = hashOf(normal(r.text));
      let then = null;
      if (b) { if (b.hash !== now) then = b.text; } else {
        const since = q.status === 'pending' ? q.at : q.approvalEvidence?.at ?? q.answeredAt ?? null;
        const change = since ? (r.history ?? []).find((h) => h.at > since) : null; if (change) then = change.text;
      }
      if (then !== null) out.push({ code: 'REQUIREMENT_CHANGED', decision: ref, decisions: [ref], requirement: r.id, key: hashOf(['changed', q.id, r.id, now]), message: `${ref} ("${asked}") was ${q.status === 'pending' ? 'asked' : 'decided'} against an earlier text of ${r.id}: "${clip(then, 200)}". It now says: "${clip(r.text, 200)}"`, options: [`Ask again with the current requirements: devpilot decision add --supersedes ${ref}`, `Keep ${ref}: resolve this blocker with the reason it still holds`] });
    }
  }
  const groups = new Map();
  for (const q of live.filter((x) => decisionState(d, x) === 'active')) for (const w of uniq([q.question, ...(q.also ?? [])].map(words)).filter(Boolean)) groups.set(w, [...(groups.get(w) ?? []), q]);
  const reported = new Set();
  for (const qs of groups.values()) {
    const list = uniq(qs); if (list.length < 2 || uniq(list.map((q) => words(q.answer))).length < 2) continue;
    const refs = list.map((q) => decisionRef(d, q)); const k = refs.join(' '); if (reported.has(k)) continue; reported.add(k);
    out.push({ code: 'SAME_QUESTION', decision: refs[0], decisions: refs, requirement: null, key: hashOf(['same', list.map((q) => [q.id, q.answer])]), message: `${refs.join(' and ')} answer the same question ("${clip(list[0].question, 160)}") differently: ${list.map((q) => `${decisionRef(d, q)} "${clip(q.answer, 80)}"`).join(', ')}`, options: [...refs.map((r) => `Keep the other answer and replace ${r}: devpilot decision add --supersedes ${r}`)] });
  }
  return out;
}

/**
 * The decisions as the agents' prompts list them: by the shown ID, with the state, and the conflicts after them. Superseded
 * decisions are left out, so an agent never builds on an answer that was replaced. A conflict that was settled is left out
 * too: its blocker (checkDecisions in blockers.mjs) was resolved by the user or the coordinator, for example "Keep A-n".
 */
export function decisionLines(d) { return withDecisionIndex(d, () => linesOf(d)); }
/** The keys of conflicts whose blocker someone other than the engine resolved. checkDecisions does not raise them again either. */
export const settledConflicts = (d) => new Set(Object.values(d?.blockers ?? {}).filter((b) => b.source === 'decisions' && b.conflict && b.status !== 'open' && b.by !== 'engine').map((b) => b.conflict));
function linesOf(d) {
  const lines = [];
  for (const q of records(d)) {
    const s = decisionState(d, q); const ref = decisionRef(d, q); if (s === 'superseded') continue;
    const text = `${q.question}${q.supersedes ? ` (replaces ${decisionLabel(d, q.supersedes)})` : ''}`;
    if (s === 'active') lines.push(`- ${ref} (active): ${text} Answer: ${q.answer}`);
    else if (s === 'pending') lines.push(`- ${ref} (waiting for the user): ${text} Not answered yet. Recommended: ${q.recommended}`);
    else lines.push(`- ${ref} (${s}): ${text} No answer was given. Do not assume one`);
  }
  if (!lines.length) return lines;
  const settled = settledConflicts(d);
  for (const c of decisionConflicts(d)) if (!settled.has(c.key)) lines.push(`Conflict: ${c.message}`);
  lines.push('Name a decision by the ID shown here, also in a gate of the plan: {"kind": "decision", "title": "<what waits for it>", "decision": "<that ID>"}.');
  return lines;
}
