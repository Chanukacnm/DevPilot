// Blockers and decisions. A blocker stops one task (and whatever depends on it), never the rest of the project.
import { clip, fail, hashOf, nowIso, similar, uniq } from './util.mjs';
import { ancestors, dependencyMap, effectiveDeps, leaves } from './plan.mjs';
import { heldBy, move, isVerified, openGates, satisfiesDependents } from './lifecycle.mjs';
import { approvalCheck, requestApproval } from './approvals.mjs';
import { addFinding, findingsOf, isBlocking } from './review.mjs';

export const openBlockers = (d) => Object.values(d.blockers).filter((b) => b.status === 'open');

/** Tasks that cannot finish until this one does. */
export function dependantsOf(items, id) {
  const deps = dependencyMap(items); const out = new Set(); let grew = true;
  while (grew) { grew = false; for (const [leaf, ds] of deps) if (!out.has(leaf) && leaf !== id && ds.some((x) => x === id || out.has(x))) { out.add(leaf); grew = true; } }
  return [...out];
}

/** Who has to act: the user, the coordinator, a named agent role ("agent:<role>") or an outside party ("external:<who>"). */
const OWNER = /^(?:user|coordinator|agent:[\w-]{1,60}|external:[^\n]{1,120})$/;
const ownerOf = (owner) => { const o = String(owner ?? '').trim(); if (o && !OWNER.test(o)) fail('BAD_OWNER', `"${clip(o, 60)}" is not an owner. Use user, coordinator, agent:<role> or external:<who>.`); return o; };

/** The owner when nobody named one. Approvals, security and files of the user are the user's; engine trouble is the coordinator's. */
export function suggestedOwner(b) {
  if (b.owner) return b.owner;
  if (['decision', 'security'].includes(b.kind) || ['gate', 'import', 'outside', 'workspace'].includes(b.source)) return 'user';
  if (b.kind === 'external') return b.source === 'delivery' ? 'external:the pull request service or its reviewers' : 'user';
  return 'coordinator';
}
/** What waiting costs, when the analysis named nothing more specific. */
export function blockerRisks(b) {
  if (b.risks?.length) return b.risks;
  const out = [];
  if (b.affects?.length) out.push(`${b.affects.length} other task(s) wait while it is open: ${b.affects.slice(0, 5).join(', ')}`);
  if (b.kind === 'security') out.push('Going on without the approval could release a security problem');
  if (b.source === 'delivery') out.push('Verified work is not delivered until it is solved');
  if (b.findings?.length) out.push(`More attempts without guidance are likely to fail the same way (${b.findings.join(', ')})`);
  return out;
}
/** The last time anybody did something about the blocker. */
export const touchedAt = (b) => [b.at, ...(b.history ?? []).map((h) => h.at)].filter(Boolean).sort().at(-1);
/** An open blocker nobody touched for blockers.staleHours. Shown as stale, so it is looked at again instead of waited on. */
export const isStale = (ctx, b) => b.status === 'open' && ctx.now() - Date.parse(touchedAt(b)) > (ctx.config.blockers?.staleHours ?? 24) * 3_600_000;
/** A blocker as it is shown. Records from earlier versions get the same fields. */
export const blockerView = (ctx, b) => ({ ...b, owner: suggestedOwner(b), risks: blockerRisks(b), stale: isStale(ctx, b), touchedAt: touchedAt(b) });

export function addBlocker(ctx, d, emit, { item = null, kind = 'technical', title, evidence = '', source = 'engine', options = [], recommended = '', findings = [], decision = null, codes = [], risks = [], owner = '' }) {
  title = clip(title, 500); const same = openBlockers(d).find((b) => b.item === item && b.title === title);
  if (same) return same;
  const n = (d.meta.blockerSeq ?? 0) + 1; d.meta.blockerSeq = n;
  const at = nowIso(ctx.now());
  const b = { id: `B-${n}`, item, kind, title, evidence: clip(evidence, 2000), source, options, recommended, findings, decision, codes, affects: item && d.items[item] ? dependantsOf(d.items, item) : [], status: 'open', at, history: [{ at, event: 'opened' }] };
  Object.assign(b, { risks: risks.map((r) => clip(r, 500)), owner: ownerOf(owner) }); b.risks = blockerRisks(b); b.owner = suggestedOwner(b);
  d.blockers[b.id] = b;
  // A hold of the user stays theirs. The blocker is open beside it and takes over when the hold is released.
  if (item && d.items[item] && !isVerified(d.items[item]) && !['on_hold', 'deferred'].includes(d.items[item].hold?.kind)) d.items[item].hold = { kind: 'blocked', reason: b.title, blocker: b.id, at };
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
    if (item.hold?.blocker === b.id) item.hold = blockedBy(d, item, at);
    item.guidance = [...(item.guidance ?? []), { at, text: b.resolution, blocker: b.id }].slice(-10);
    Object.assign(item, { lost: 0, lostChecks: 0, failures: 0 });
    for (const f of b.findings) if (d.findings[f]) d.findings[f].attempts = 0;
    // An escalation leaves the task in review. Open findings mean the next step is a fix, not another review.
    if (b.source === 'verification' && item.verification === 'review') reopenForVerification(ctx, d, emit, item, b);
    else if (b.findings.length && item.verification === 'review' && b.findings.some((f) => ['OPEN', 'REOPENED'].includes(d.findings[f]?.status))) move(item, 'verification', 'fixing', `${b.id} resolved`, ctx.now());
  }
  emit('blocker.resolved', { item: b.item, summary: `${b.id} resolved: ${clip(b.resolution, 200)}` });
  return b;
}

/**
 * Record an analysis of an open blocker: risks, who has to act, the options and the recommendation. It changes nothing
 * else, so an analysis never carries out what it recommends. Recording it counts as touching the blocker.
 */
export function analyseBlocker(ctx, d, emit, id, { risks = [], owner = '', options = [], recommended = '', note = '' }) {
  const b = d.blockers[id];
  if (!b) fail('UNKNOWN_BLOCKER', `There is no blocker ${id}.`);
  if (b.status !== 'open') fail('NOT_OPEN', `${id} is ${b.status} already.`);
  if (!risks.length && !owner && !options.length && !recommended && !note) fail('NO_ANALYSIS', 'Give at least one of --risk, --owner, --option, --recommended or --note.');
  if (risks.length) b.risks = risks.map((r) => clip(r, 500));
  if (owner) b.owner = ownerOf(owner);
  if (options.length) b.options = options.map((o) => clip(o, 400));
  if (recommended) b.recommended = clip(recommended, 1000);
  b.history.push({ at: nowIso(ctx.now()), event: 'analysed', ...(note ? { note: clip(note, 1000) } : {}) });
  emit('blocker.analysed', { item: b.item, summary: `${b.id} analysed: ${suggestedOwner(b)} has to act${b.recommended ? `. Recommended: ${clip(b.recommended, 160)}` : ''}` });
  return b;
}

/** The hold an open blocker puts on a task, or none. Used when a blocker is resolved and when the user releases a task. */
export function blockedBy(d, item, at = nowIso()) { const b = openBlockers(d).find((x) => x.item === item.id); return b ? { kind: 'blocked', reason: b.title, blocker: b.id, at } : null; }

/**
 * The final gate refused a task and somebody said how to go on. What needs a change becomes a finding for a fixer, and
 * everything else is checked again. Without this the gate would refuse the same content for the same reason.
 */
function reopenForVerification(ctx, d, emit, item, b) {
  const must = (f) => addFinding(ctx, d, emit, item, { severity: 'high', must: true, category: 'verification', evidence: b.evidence, ...f });
  for (const a of item.acceptance.filter((x) => x.result !== 'MET')) if (!findingsOf(d, item).some((f) => ['OPEN', 'REOPENED'].includes(f.status) && isBlocking(ctx, f) && f.requirement === a.id)) must({ title: `${a.id} is not met`, requirement: a.id, expected: a.text, actual: a.evidence ?? 'No review has confirmed it' });
  if (b.codes.some((c) => ['SECRETS', 'OUTSIDE', 'NO_CHECK', 'MISSING_TESTS'].includes(c))) must({ title: b.title, expected: b.resolution, actual: b.evidence });
  item.retests = 0; const fix = findingsOf(d, item).some((f) => ['OPEN', 'REOPENED'].includes(f.status) && isBlocking(ctx, f));
  move(item, 'verification', fix ? 'fixing' : 'testing', `${b.id} resolved`, ctx.now());
}

/**
 * What each option leads to, in the order of the options. Given as { option, consequence } pairs or as plain texts in the
 * same order. An option nobody described gets an empty text, shown as "not described".
 */
const consequencesOf = (options, given = []) => options.map((option, i) => {
  const c = given.find((x) => x && typeof x === 'object' && x.option === option) ?? (typeof given[i] === 'string' ? { consequence: given[i] } : null);
  return { option, consequence: clip(c?.consequence ?? '', 1000) };
});
/** A decision as it is shown: with defaults for records of earlier versions and the live state of every affected task. */
export function decisionView(d, q) {
  const gated = Object.values(d.items).filter((it) => (it.gates ?? []).some((g) => g.decision === q.id)).map((it) => it.id);
  const affected = uniq([...(q.items ?? []), ...gated]).map((id) => {
    const it = d.items[id]; if (!it) return { item: id, missing: true };
    const gate = (it.gates ?? []).find((g) => g.decision === q.id);
    return { item: id, implementation: it.impl, verification: it.verification, delivery: it.delivery, ...(gate ? { gate: gate.status } : {}), guided: !!q.applied && (q.items ?? []).includes(id) };
  });
  return { ...q, risks: q.risks ?? [], consequences: q.consequences ?? consequencesOf(q.options ?? []), authority: q.authority || 'user', approvalEvidence: q.approvalEvidence ?? null, affected };
}

export function addDecision(ctx, d, emit, { id = null, question, context = '', options = [], recommended = '', reason = '', items = [], sensitive = false, source = 'coordinator', risks = [], consequences = [], authority = '' }) {
  const list = Object.values(d.decisions); const exact = list.find((q) => q.question === question && ['pending', 'approved'].includes(q.status)); if (exact) { addItems(ctx, d, exact, items); return exact; }
  // The same question in other words, still open and with the same choices, is asked once. Both wordings are shown, because the
  // answer counts for both. A question that was answered is never taken as the answer to another one.
  const twin = list.find((q) => q.status === 'pending' && q.source !== 'registry' && source !== 'registry' && q.sensitive === sensitive && q.options.length > 0 && options.length > 0 && hashOf([...q.options].sort()) === hashOf([...options].sort()) && (q.recommended ?? '') === (recommended ?? '') && similar(q.question, question) > 0.7);
  if (twin) { twin.also = uniq([...(twin.also ?? []), question]); addItems(ctx, d, twin, items); ask(ctx, d, emit, twin); return twin; }
  const n = (d.meta.decisionSeq ?? 0) + 1; d.meta.decisionSeq = n;
  const q = { id: id ?? `D-${n}`, question, context, options, recommended, reason, items, sensitive, source, risks: risks.map((r) => clip(r, 500)), consequences: consequencesOf(options, consequences), authority: clip(String(authority ?? '').trim(), 120) || 'user', status: 'pending', answer: null, at: nowIso(ctx.now()) };
  if (d.decisions[q.id]) fail('DUPLICATE_DECISION', `${q.id} already exists.`);
  d.decisions[q.id] = q;
  ask(ctx, d, emit, q);
  return q;
}
function addItems(ctx, d, q, items) {
  const more = items.filter((i) => !q.items.includes(i)); q.items = uniq([...q.items, ...more]);
  if (q.applied) for (const i of more) if (d.items[i]) advise(ctx, d.items[i], q);
}
const advise = (ctx, it, q) => { it.guidance = [...(it.guidance ?? []), { at: nowIso(ctx.now()), text: `${q.question} Answer: ${q.answer}`, decision: q.id }].slice(-10); };
/** Asked through the approval mechanism, so that the answer always comes from the user. */
function ask(ctx, d, emit, { id, question, context, options, recommended, reason, also = [], risks = [], consequences = [], authority = 'user' }) {
  // Only what was shown is bound. Questions of earlier versions without these fields keep the binding they had.
  const more = risks.length || consequences.some((c) => c.consequence) || authority !== 'user' ? [risks, consequences, authority] : [];
  const a = requestApproval(ctx, d, emit, {
    kind: 'decision', title: question, decision: id, binding: hashOf([question, options, recommended, ...also, ...more]),
    details: [context, ...also.map((x) => `The answer also counts for: ${x}`), options.length ? `Options: ${options.join(' | ')}` : '', ...consequences.filter((c) => c.consequence).map((c) => `If ${c.option}: ${c.consequence}`), recommended ? `Recommended: ${recommended}${reason ? `. ${reason}` : ''}` : '', risks.length ? `Risks: ${risks.join('; ')}` : '', authority !== 'user' ? `Who may decide: ${authority}. Answer only if you speak for them` : ''].filter(Boolean),
  });
  d.decisions[id].approval = a.id;
}

/** Open the gates and blockers that were waiting for a decision. */
export function applyDecision(ctx, d, emit, id) {
  const q = d.decisions[id];
  if (!q || q.status !== 'approved' || q.applied) return;
  q.applied = nowIso(ctx.now());
  for (const it of Object.values(d.items)) {
    if (q.items.includes(it.id)) advise(ctx, it, q);
  }
  openDecidedGates(ctx, d);
  for (const b of openBlockers(d)) if (b.decision === id) resolveBlocker(ctx, d, emit, b.id, { resolution: `${id}: ${q.answer}`, by: 'user' });
}

/** A gate that waits for a decision opens when the decision was made, also when the gate was added later. */
export function openDecidedGates(ctx, d) {
  for (const it of Object.values(d.items)) for (const g of it.gates ?? []) { const q = d.decisions[g.decision]; if (g.kind === 'decision' && g.status !== 'cleared' && q?.status === 'approved') Object.assign(g, { status: 'cleared', evidence: `${q.id}: ${q.answer ?? 'approved'}`, at: nowIso(ctx.now()) }); }
}

/** Ask the user to open gates when nothing else holds the task back. A refusal is reported once, because only a new plan or answer helps. */
export function askAboutGates(ctx, d, emit) {
  const approved = approvalCheck(ctx, d); const all = leaves(d.items);
  for (const it of all) {
    if (isVerified(it) || heldBy(d, it) || !approved(it) || effectiveDeps(d.items, it, all).some((x) => !d.items[x] || !satisfiesDependents(d.items[x]))) continue;
    for (const g of openGates(d, it)) {
      const q = g.kind === 'decision' ? d.decisions[g.decision] : null; if (q?.status === 'pending') continue;
      const before = q ? d.approvals[q.approval] : Object.values(d.approvals).filter((a) => a.kind === 'gate' && a.gate === g.id && a.binding === gateBinding(d.items[g.item], g)).at(-1);
      if (before?.status === 'rejected') { if (!before.reported) { before.reported = true; addBlocker(ctx, d, emit, { item: it.id, kind: 'external', title: `The user said no to: ${g.title}`, evidence: before.note || `Rejected in ${before.id}`, options: ['Change the plan so that this is not needed', 'Leave the task out'], source: 'gate' }); } } else if (before?.status !== 'pending') requestGate(ctx, d, emit, g.id);
    }
  }
}

/** Clear a gate that needs outside evidence. Security, acceptance, release and production gates can only be cleared by a user approval. */
export function clearGate(ctx, d, emit, gateId, { evidence, approval = null }) {
  for (const it of Object.values(d.items)) {
    const g = it.gates?.find((x) => x.id === gateId);
    if (!g) continue;
    if (g.status === 'cleared') return g;
    if (BY_USER.has(g.kind)) {
      const a = d.approvals[approval];
      if (!a || a.status !== 'approved' || a.binding !== gateBinding(it, g)) fail('NEEDS_USER', `${gateId} can only be cleared by the user. Ask with: devpilot gate request ${gateId}`);
    } else if (!evidence) fail('NO_EVIDENCE', `Give the evidence that ${gateId} is met.`);
    Object.assign(g, { status: 'cleared', evidence: clip(evidence ?? `Approved in ${approval}`, 1000), at: nowIso(ctx.now()) });
    if (g.kind === 'production' && it.activation === 'gated' && !it.gates.some((x) => x.kind === 'production' && x.status !== 'cleared')) move(it, 'activation', 'approved', gateId, ctx.now());
    emit('gate.cleared', { item: it.id, summary: `${gateId}: ${g.title}` });
    return g;
  }
  return fail('UNKNOWN_GATE', `There is no gate ${gateId}.`);
}
const BY_USER = new Set(['security-approval', 'uat', 'release', 'production', 'decision']);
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
  // A file of the user that a task needs: once it is committed, the task is checked again.
  for (const b of openBlockers(d)) if (b.source === 'outside' && b.files?.length && ctx.git && b.files.every((f) => { try { return ctx.git.text(['ls-tree', '--name-only', 'HEAD', '--', f]) !== ''; } catch { return false; } })) resolveBlocker(ctx, d, emit, b.id, { resolution: `${b.files.join(', ')} is committed now`, by: 'engine' });
  // A story, or a task that was split, is live as long as one of its parts is.
  const live = new Set(leaves(d.items).filter((i) => !isVerified(i)).flatMap((i) => ancestors(d.items, i).map((n) => n.id)));
  for (const b of openBlockers(d)) if (b.item && d.items[b.item] && !live.has(b.item) && !['delivery', 'commit', 'combined', 'whole'].includes(b.source)) { Object.assign(b, { status: 'resolved', resolution: 'The task is finished or no longer exists', closedAt: nowIso(ctx.now()) }); if (d.items[b.item].hold?.blocker === b.id) d.items[b.item].hold = blockedBy(d, d.items[b.item]); emit('blocker.resolved', { item: b.item, summary: `${b.id} no longer applies` }); }
}
