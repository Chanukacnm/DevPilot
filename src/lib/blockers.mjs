// Blockers and decisions. A blocker stops one task (and whatever depends on it), never the rest of the project.
import { clip, fail, hashOf, nowIso, similar } from './util.mjs';
import { dependencyMap, leaves } from './plan.mjs';
import { move, isVerified } from './lifecycle.mjs';
import { requestApproval } from './approvals.mjs';

export const openBlockers = (d) => Object.values(d.blockers).filter((b) => b.status === 'open');

/** Tasks that cannot finish until this one does. */
export function dependantsOf(items, id) {
  const deps = dependencyMap(items); const out = new Set(); let grew = true;
  while (grew) { grew = false; for (const [leaf, ds] of deps) if (!out.has(leaf) && leaf !== id && ds.some((x) => x === id || out.has(x))) { out.add(leaf); grew = true; } }
  return [...out];
}

export function addBlocker(ctx, d, emit, { item = null, kind = 'technical', title, evidence = '', source = 'engine', options = [], recommended = '', findings = [], decision = null }) {
  const same = openBlockers(d).find((b) => b.item === item && b.title === title);
  if (same) return same;
  const n = (d.meta.blockerSeq ?? 0) + 1; d.meta.blockerSeq = n;
  const at = nowIso(ctx.now());
  const b = { id: `B-${n}`, item, kind, title: clip(title, 500), evidence: clip(evidence, 2000), source, options, recommended, findings, decision, affects: item && d.items[item] ? dependantsOf(d.items, item) : [], status: 'open', at, history: [{ at, event: 'opened' }] };
  d.blockers[b.id] = b;
  if (item && d.items[item] && !isVerified(d.items[item])) d.items[item].hold = { kind: 'blocked', reason: b.title, blocker: b.id, at };
  emit('blocker.opened', { item, summary: `${b.id}: ${b.title}` });
  return b;
}

/** Close a blocker. Guidance is passed on to the next worker, and the attempts of its findings start again. */
export function resolveBlocker(ctx, d, emit, id, { resolution, evidence = '', by = 'coordinator' }) {
  const b = d.blockers[id];
  if (!b) fail('UNKNOWN_BLOCKER', `There is no blocker ${id}.`);
  if (b.status !== 'open') return b;
  if (!resolution) fail('NO_RESOLUTION', 'Say how the blocker was resolved.');
  const at = nowIso(ctx.now());
  Object.assign(b, { status: 'resolved', resolution: clip(resolution, 2000), resolutionEvidence: clip(evidence, 2000), by, closedAt: at });
  b.history.push({ at, event: 'resolved', note: b.resolution });
  const item = d.items[b.item];
  if (item) {
    const other = openBlockers(d).find((x) => x.item === item.id);
    if (item.hold?.blocker === b.id) item.hold = other ? { kind: 'blocked', reason: other.title, blocker: other.id, at } : null;
    item.guidance = [...(item.guidance ?? []), { at, text: b.resolution, blocker: b.id }].slice(-10);
    Object.assign(item, { lost: 0, lostChecks: 0, failures: 0 });
    for (const f of b.findings) if (d.findings[f]) d.findings[f].attempts = 0;
    // An escalation leaves the task in review. Open findings mean the next step is a fix, not another review.
    if (b.findings.length && item.verification === 'review' && b.findings.some((f) => ['OPEN', 'REOPENED'].includes(d.findings[f]?.status))) move(item, 'verification', 'fixing', `${b.id} resolved`, ctx.now());
  }
  emit('blocker.resolved', { item: b.item, summary: `${b.id} resolved: ${clip(b.resolution, 200)}` });
  return b;
}

export function addDecision(ctx, d, emit, { id = null, question, context = '', options = [], recommended = '', reason = '', items = [], sensitive = false, source = 'coordinator' }) {
  const same = Object.values(d.decisions).find((q) => q.question === question && q.status === 'pending') ?? Object.values(d.decisions).find((q) => ['pending', 'approved'].includes(q.status) && q.source !== 'registry' && source !== 'registry' && similar(q.question, question) > 0.6); // asked already in other words
  if (same) return same;
  const n = (d.meta.decisionSeq ?? 0) + 1; d.meta.decisionSeq = n;
  const q = { id: id ?? `D-${n}`, question, context, options, recommended, reason, items, sensitive, source, status: 'pending', answer: null, at: nowIso(ctx.now()) };
  if (d.decisions[q.id]) fail('DUPLICATE_DECISION', `${q.id} already exists.`);
  d.decisions[q.id] = q;
  // Asked through the approval mechanism, so that the answer always comes from the user.
  const a = requestApproval(ctx, d, emit, {
    kind: 'decision', title: question, decision: q.id, binding: hashOf([question, options, recommended]),
    details: [context, options.length ? `Options: ${options.join(' | ')}` : '', recommended ? `Recommended: ${recommended}${reason ? `. ${reason}` : ''}` : ''].filter(Boolean),
  });
  q.approval = a.id;
  return q;
}

/** Open the gates and blockers that were waiting for a decision. */
export function applyDecision(ctx, d, emit, id) {
  const q = d.decisions[id];
  if (!q || q.status !== 'approved' || q.applied) return;
  q.applied = nowIso(ctx.now());
  for (const it of Object.values(d.items)) {
    for (const g of it.gates ?? []) if (g.decision === id && g.kind === 'decision' && g.status !== 'cleared') Object.assign(g, { status: 'cleared', evidence: `${id}: ${q.answer ?? 'approved'}`, at: q.applied });
    if (q.items.includes(it.id)) it.guidance = [...(it.guidance ?? []), { at: q.applied, text: `${q.question} Answer: ${q.answer}`, decision: id }].slice(-10);
  }
  for (const b of openBlockers(d)) if (b.decision === id) resolveBlocker(ctx, d, emit, b.id, { resolution: `${id}: ${q.answer}`, by: 'user' });
}

/** Clear a gate that needs outside evidence. Security and production gates can only be cleared by a user approval. */
export function clearGate(ctx, d, emit, gateId, { evidence, approval = null }) {
  for (const it of Object.values(d.items)) {
    const g = it.gates?.find((x) => x.id === gateId);
    if (!g) continue;
    if (g.status === 'cleared') return g;
    if (['security-approval', 'production', 'decision'].includes(g.kind)) {
      const a = d.approvals[approval];
      if (!a || a.status !== 'approved' || a.binding !== gateBinding(it, g)) fail('NEEDS_USER', `${gateId} can only be cleared by the user. Ask with: devpilot gate request ${gateId}`);
    } else if (!evidence) fail('NO_EVIDENCE', `Give the evidence that ${gateId} is met.`);
    Object.assign(g, { status: 'cleared', evidence: clip(evidence ?? `Approved in ${approval}`, 1000), at: nowIso(ctx.now()) });
    emit('gate.cleared', { item: it.id, summary: `${gateId}: ${g.title}` });
    return g;
  }
  return fail('UNKNOWN_GATE', `There is no gate ${gateId}.`);
}
export const gateBinding = (it, g) => hashOf(['gate', g.id, g.kind, g.title, it.scope]);
export function requestGate(ctx, d, emit, gateId) {
  const it = Object.values(d.items).find((x) => x.gates?.some((g) => g.id === gateId));
  if (!it) fail('UNKNOWN_GATE', `There is no gate ${gateId}.`);
  const g = it.gates.find((x) => x.id === gateId);
  const a = requestApproval(ctx, d, emit, { kind: 'gate', title: g.title, details: [`${it.id}: ${it.title}`, `Type: ${g.kind}`], binding: gateBinding(it, g), item: it.id });
  a.gate = gateId;
  return a;
}

/** A blocker is worth attention only while something still waits for it. */
export function pruneBlockers(ctx, d, emit) {
  const live = new Set(leaves(d.items).filter((i) => !isVerified(i)).map((i) => i.id));
  for (const b of openBlockers(d)) if (b.item && d.items[b.item] && !live.has(b.item) && !['delivery', 'commit'].includes(b.source)) { Object.assign(b, { status: 'resolved', resolution: 'The task is finished or no longer exists', closedAt: nowIso(ctx.now()) }); emit('blocker.resolved', { item: b.item, summary: `${b.id} no longer applies` }); }
}
