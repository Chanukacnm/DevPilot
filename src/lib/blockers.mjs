// Blockers and decisions. A blocker stops one task (and whatever depends on it), never the rest of the project.
// The decision model (shown IDs, states, provenance and the conflict check) is in decisions.mjs; asking, answering through
// approvals and opening what waited for an answer are here.
import { clip, fail, hashOf, nowIso, similar, uniq } from './util.mjs';
import { ancestors, dependencyMap, effectiveDeps, leaves } from './plan.mjs';
import { heldBy, move, isVerified, openGates, readiness, satisfiesDependents } from './lifecycle.mjs';
import { approvalCheck, requestApproval } from './approvals.mjs';
import { addFinding, findingsOf, isBlocking } from './review.mjs';
import { currentDecision, decisionBasis, decisionConflicts, decisionRecord, decisionRef, decisionState, findDecision, withDecisionIndex } from './decisions.mjs';

export const openBlockers = (d) => Object.values(d.blockers).filter((b) => b.status === 'open');

/** Tasks that cannot finish until this one does. */
export function dependantsOf(items, id) {
  const deps = dependencyMap(items); const out = new Set(); let grew = true;
  while (grew) { grew = false; for (const [leaf, ds] of deps) if (!out.has(leaf) && leaf !== id && ds.some((x) => x === id || out.has(x))) { out.add(leaf); grew = true; } }
  return [...out];
}

/**
 * The class of a blocker. kind stays as it was given, because earlier records and callers use it; class is the taxonomy.
 * Kinds of earlier versions are mapped when read, so no record has to be rewritten:
 *   technical -> technical; decision -> approval (an answer of its owner is missing); security -> security;
 *   external -> approval when the user refused a gate, environment when the user's own files are in the way, else external.
 */
export const BLOCKER_CLASSES = ['technical', 'dependency', 'requirement', 'approval', 'security', 'authentication', 'environment', 'resource', 'external'];
export function blockerClass(b) {
  if (BLOCKER_CLASSES.includes(b.class)) return b.class;
  if (BLOCKER_CLASSES.includes(b.kind) && b.kind !== 'external') return b.kind;
  if (b.kind === 'decision') return 'approval';
  if (b.kind === 'external') return b.source === 'gate' ? 'approval' : b.source === 'workspace' ? 'environment' : 'external';
  return 'technical';
}
/** Classes that another attempt of the same agent does not solve: somebody has to change the machine or the access first. */
export const PERMANENT = new Set(['environment', 'authentication']);
/**
 * The class of a failure, read from its message where it is obvious, or null. Checked in this order, because a message can
 * name more than one thing: resources, access, the machine, then services outside the project.
 */
export function classifyFailure(text) {
  const t = String(text ?? '');
  if (!t.trim()) return null;
  if (/\b(?:ENOSPC|EMFILE|ENFILE|ENOMEM)\b|no space left|disk (?:is )?full|out of memory|too many open files|quota exceeded/i.test(t)) return 'resource';
  if (/\b(?:HTTP|status|code|error)[\s:]*40[13]\b|\b401 Unauthori[sz]ed|\b403 Forbidden|\bunauthori[sz]ed\b|\bforbidden\b|authentication (?:failed|required|error)|authentication_error|invalid (?:api[ _-]?key|token|credentials)|(?:token|credentials?) (?:has |have )?expired|not logged in|login required|permission denied \(publickey/i.test(t)) return 'authentication';
  if (/\bENOENT\b|command not found|is not recognized as an internal or external command|is not recognized as the name of a cmdlet|no such file or directory|\bEACCES\b|executable (?:file )?not found/i.test(t)) return 'environment';
  if (/\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)\b|socket hang up|\b(?:HTTP|status|code|error)[\s:]*5\d\d\b|\b5\d\d (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)|service unavailable|\btimed out\b|\btimeout\b|rate limit/i.test(t)) return 'external';
  return null;
}
/** What usually lies behind a failure of each class, when nobody described the cause. */
const CAUSE = {
  resource: 'The machine ran out of a resource (disk space, memory or open files)',
  authentication: 'Access was refused: credentials are missing, wrong or expired',
  environment: 'A program, file or permission the work needs is missing on this machine',
  external: 'A service outside the project did not answer or failed',
};

/** Who has to act: the user, the coordinator, a named agent role ("agent:<role>") or an outside party ("external:<who>"). */
const OWNER = /^(?:user|coordinator|agent:[\w-]{1,60}|external:[^\n]{1,120})$/;
const ownerOf = (owner) => { const o = String(owner ?? '').trim(); if (o && !OWNER.test(o)) fail('BAD_OWNER', `"${clip(o, 60)}" is not an owner. Use user, coordinator, agent:<role> or external:<who>.`); return o; };

/** The owner when nobody named one. Approvals, security and files of the user are the user's; engine trouble is the coordinator's. */
export function suggestedOwner(b) {
  if (b.owner) return b.owner;
  if (['decision', 'security'].includes(b.kind) || ['gate', 'import', 'outside', 'workspace'].includes(b.source)) return 'user';
  if (b.kind === 'external') return b.source === 'delivery' ? 'external:the pull request service or its reviewers' : 'user';
  // Classes of this version: access, the machine, approvals and requirements are the user's to sort out.
  const c = blockerClass(b);
  if (['approval', 'requirement', 'security', 'authentication', 'environment', 'resource', 'external'].includes(c)) return 'user';
  return 'coordinator';
}
/** How much waiting on the blocker costs: high, medium or low. */
export function blockerRiskLevel(b, affected = b.affected ?? [b.item, ...(b.affects ?? [])].filter(Boolean)) {
  if (['high', 'medium', 'low'].includes(b.risk)) return b.risk;
  if (['security', 'authentication'].includes(blockerClass(b))) return 'high';
  return affected.length > 1 || b.source === 'delivery' ? 'medium' : 'low';
}
/** Options as { option, pros, cons }. Plain texts of earlier versions become options without pros and cons. */
export const optionChoices = (options = []) => options.map((o) => (o && typeof o === 'object' ? { option: clip(String(o.option ?? ''), 400), pros: (Array.isArray(o.pros) ? o.pros : o.pros ? [o.pros] : []).map((x) => clip(String(x), 300)), cons: (Array.isArray(o.cons) ? o.cons : o.cons ? [o.cons] : []).map((x) => clip(String(x), 300)) } : { option: clip(String(o), 400), pros: [], cons: [] })).filter((o) => o.option);
/**
 * The tasks a blocker affects and the tasks that can go on without it, from the dependency map. affected is the blocked
 * task and every task that depends on it, directly or not. alternatives are tasks outside that set that could start now.
 */
export function blockerImpact(ctx, d, b) {
  const affected = b.item && d.items[b.item] ? [b.item, ...dependantsOf(d.items, b.item)] : [];
  const out = new Set(affected); const approved = approvalCheck(ctx, d); const all = leaves(d.items);
  const alternatives = all.filter((i) => !out.has(i.id) && readiness(d, i, { approved, deps: effectiveDeps(d.items, i, all) }).ready).map((i) => i.id);
  return { affected, alternatives };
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
/** A blocker as it is shown. Records from earlier versions get the same fields. affected and alternatives are live. */
export const blockerView = (ctx, b, d = ctx.state) => {
  const live = d?.items ? blockerImpact(ctx, d, b) : { affected: b.affected ?? [], alternatives: b.alternatives ?? [] };
  return { ...b, class: blockerClass(b), rootCause: b.rootCause || b.title, choices: b.choices ?? optionChoices(b.options), owner: suggestedOwner(b), risks: blockerRisks(b), risk: blockerRiskLevel(b, live.affected), ...live, stale: isStale(ctx, b), touchedAt: touchedAt(b) };
};

/**
 * Open a blocker. Callers of earlier versions pass kind, title, evidence, plain-text options and so on, and that still works.
 * New fields: class (see BLOCKER_CLASSES; taken from kind when not given), rootCause, options as { option, pros, cons },
 * risk (high, medium or low). affected and alternatives are worked out here and again whenever the blocker is shown.
 * options keeps the plain option texts that the terminal and the dashboard show; choices holds them with pros and cons.
 */
export function addBlocker(ctx, d, emit, { item = null, kind = 'technical', class: cls = '', title, evidence = '', rootCause = '', source = 'engine', options = [], recommended = '', findings = [], decision = null, codes = [], risks = [], risk = '', owner = '' }) {
  title = clip(title, 500); const same = openBlockers(d).find((b) => b.item === item && b.title === title);
  if (same) return same;
  const n = (d.meta.blockerSeq ?? 0) + 1; d.meta.blockerSeq = n;
  const at = nowIso(ctx.now()); const choices = optionChoices(options);
  const b = { id: `B-${n}`, item, kind, title, evidence: clip(evidence, 2000), source, options: choices.map((o) => o.option), choices, recommended, findings, decision, codes, affects: item && d.items[item] ? dependantsOf(d.items, item) : [], status: 'open', at, history: [{ at, event: 'opened' }] };
  b.class = blockerClass({ ...b, class: cls }); b.rootCause = clip(rootCause || (cls && CAUSE[b.class]) || title, 1000);
  Object.assign(b, blockerImpact(ctx, d, b));
  Object.assign(b, { risks: risks.map((r) => clip(r, 500)), owner: ownerOf(owner) }); b.risks = blockerRisks(b); b.owner = suggestedOwner(b); b.risk = blockerRiskLevel({ ...b, risk }, b.affected);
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
export function analyseBlocker(ctx, d, emit, id, { risks = [], owner = '', options = [], recommended = '', note = '', rootCause = '', class: cls = '', risk = '' }) {
  const b = d.blockers[id];
  if (!b) fail('UNKNOWN_BLOCKER', `There is no blocker ${id}.`);
  if (b.status !== 'open') fail('NOT_OPEN', `${id} is ${b.status} already.`);
  if (!risks.length && !owner && !options.length && !recommended && !note && !rootCause && !cls && !risk) fail('NO_ANALYSIS', 'Give at least one of --risk, --owner, --option, --recommended or --note.');
  if (cls && !BLOCKER_CLASSES.includes(cls)) fail('BAD_CLASS', `"${clip(cls, 40)}" is not a blocker class. Use one of: ${BLOCKER_CLASSES.join(', ')}.`);
  if (risk && !['high', 'medium', 'low'].includes(risk)) fail('BAD_RISK', 'The risk is high, medium or low.');
  if (risks.length) b.risks = risks.map((r) => clip(r, 500));
  if (owner) b.owner = ownerOf(owner);
  if (options.length) { b.choices = optionChoices(options); b.options = b.choices.map((o) => o.option); }
  if (rootCause) b.rootCause = clip(rootCause, 1000);
  if (cls) b.class = cls;
  if (risk) b.risk = risk;
  if (recommended) b.recommended = clip(recommended, 1000);
  b.history.push({ at: nowIso(ctx.now()), event: 'analysed', ...(note ? { note: clip(note, 1000) } : {}) });
  emit('blocker.analysed', { item: b.item, summary: `${b.id} analysed: ${suggestedOwner(b)} has to act${b.recommended ? `. Recommended: ${clip(b.recommended, 160)}` : ''}` });
  return b;
}

/**
 * The hold an open blocker puts on a task, or none. Used when a blocker is resolved and when the user releases a task. As
 * in addBlocker, a verified task is never held: what still stands in its way (a commit refused for its branch, for example)
 * is retried with every pass, and a hold would keep it back after that is settled.
 */
export function blockedBy(d, item, at = nowIso()) { if (isVerified(item)) return null; const b = openBlockers(d).find((x) => x.item === item.id); return b ? { kind: 'blocked', reason: b.title, blocker: b.id, at } : null; }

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
/**
 * A decision as it is shown: the record of the decision model (see decisions.mjs: `id` is the shown A-n, `key` and `alias`
 * the key in the state, `state` active, pending, rejected or superseded, and the provenance), with defaults for records of
 * earlier versions and the live state of every affected task.
 */
export function decisionView(d, q) {
  const names = (g) => !!g.decision && findDecision(d, g.decision)?.id === q.id;
  const gated = Object.values(d.items).filter((it) => (it.gates ?? []).some(names)).map((it) => it.id);
  const affected = uniq([...(q.items ?? []), ...gated]).map((id) => {
    const it = d.items[id]; if (!it) return { item: id, missing: true };
    const gate = (it.gates ?? []).find(names);
    return { item: id, implementation: it.impl, verification: it.verification, delivery: it.delivery, ...(gate ? { gate: gate.status } : {}), guided: !!q.applied && (q.items ?? []).includes(id) };
  });
  return { ...q, ...decisionRecord(d, q), risks: q.risks ?? [], consequences: q.consequences ?? consequencesOf(q.options ?? []), authority: q.authority || 'user', approvalEvidence: q.approvalEvidence ?? null, affected };
}
/** Every decision as decisionView shows it, with the decision lookups indexed once for all of them (decisions.mjs). */
export const decisionViews = (d) => withDecisionIndex(d, () => Object.values(d.decisions ?? {}).map((q) => decisionView(d, q)));

/**
 * Ask the user a question. `supersedes` (an A-n or D-n of an answered decision) asks it again to change the answer: the
 * question, options, consequences and risks of the old one are used where none are given, and the old answer holds until
 * the new question is answered. The registry entries the question names are recorded with their text, so that a later
 * change of the requirements is found (decisionConflicts).
 */
export function addDecision(ctx, d, emit, { id = null, question = '', context = '', options = [], recommended = '', reason = '', items = [], sensitive = false, source = 'coordinator', risks = [], consequences = [], authority = '', supersedes = '' }) {
  const list = Object.values(d.decisions);
  const old = supersedes ? findDecision(d, supersedes) : null;
  if (supersedes) {
    if (!old) fail('UNKNOWN_DECISION', `There is no decision ${clip(supersedes, 40)}.`);
    const s = decisionState(d, old); const ref = decisionRef(d, old);
    if (s === 'superseded') { const now = decisionRef(d, currentDecision(d, old.id)); fail('SUPERSEDED', `${ref} was replaced by ${now} already. Ask again with --supersedes ${now}.`); }
    if (s === 'pending') fail('NOT_DECIDED', `${ref} is not answered yet. Answer it instead: approve ${ref} <your answer>`);
    const again = list.find((q) => q.supersedes === old.id && q.status === 'pending'); if (again) { addItems(ctx, d, again, items); return again; }
    question ||= old.question; context ||= old.context ?? ''; if (!options.length) options = old.options ?? [];
    if (!consequences.length) consequences = old.consequences ?? []; if (!risks.length) risks = old.risks ?? []; authority ||= old.authority ?? ''; recommended ||= old.recommended ?? '';
  }
  if (!question) fail('USAGE', 'The question is missing.');
  // The question asked again, still open or answered and not replaced, is the same decision. Asking again to change it is not.
  const exact = !old && list.find((q) => q.question === question && ['pending', 'active'].includes(decisionState(d, q))); if (exact) { addItems(ctx, d, exact, items); return exact; }
  // The same question in other words, still open and with the same choices, is asked once. Both wordings are shown, because the
  // answer counts for both. A question that was answered is never taken as the answer to another one.
  const twin = !old && list.find((q) => q.status === 'pending' && !q.supersedes && q.source !== 'registry' && source !== 'registry' && q.sensitive === sensitive && q.options.length > 0 && options.length > 0 && hashOf([...q.options].sort()) === hashOf([...options].sort()) && (q.recommended ?? '') === (recommended ?? '') && similar(q.question, question) > 0.7);
  if (twin) { twin.also = uniq([...(twin.also ?? []), question]); addItems(ctx, d, twin, items); ask(ctx, d, emit, twin); return twin; }
  const n = (d.meta.decisionSeq ?? 0) + 1; d.meta.decisionSeq = n;
  const q = { id: id ?? `D-${n}`, question, context, options, recommended, reason, items, sensitive, source, risks: risks.map((r) => clip(r, 500)), consequences: consequencesOf(options, consequences), authority: clip(String(authority ?? '').trim(), 120) || 'user', status: 'pending', answer: null, at: nowIso(ctx.now()), ...(old ? { supersedes: old.id } : {}) };
  if (d.decisions[q.id]) fail('DUPLICATE_DECISION', `${q.id} already exists.`);
  q.basis = decisionBasis(d, q);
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
function ask(ctx, d, emit, { id, question, context, options, recommended, reason, also = [], risks = [], consequences = [], authority = 'user', supersedes = null }) {
  // Only what was shown is bound. Questions of earlier versions without these fields keep the binding they had.
  const more = risks.length || consequences.some((c) => c.consequence) || authority !== 'user' ? [risks, consequences, authority] : [];
  const old = supersedes ? d.decisions[supersedes] : null;
  const a = requestApproval(ctx, d, emit, {
    kind: 'decision', title: question, decision: id, binding: hashOf([question, options, recommended, ...also, ...more, ...(old ? [['supersedes', old.id, old.answer]] : [])]),
    details: [context, ...(old ? [`This replaces ${decisionRef(d, old)} (answered: ${old.answer ?? 'no answer'}). That answer holds until this one is given`] : []), ...also.map((x) => `The answer also counts for: ${x}`), options.length ? `Options: ${options.join(' | ')}` : '', ...consequences.filter((c) => c.consequence).map((c) => `If ${c.option}: ${c.consequence}`), recommended ? `Recommended: ${recommended}${reason ? `. ${reason}` : ''}` : '', risks.length ? `Risks: ${risks.join('; ')}` : '', authority !== 'user' ? `Who may decide: ${authority}. Answer only if you speak for them` : ''].filter(Boolean),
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
  for (const b of openBlockers(d)) if (b.decision && findDecision(d, b.decision)?.id === q.id) resolveBlocker(ctx, d, emit, b.id, { resolution: `${decisionRef(d, q)}: ${q.answer}`, by: 'user' });
}

/**
 * A gate that waits for a decision opens when the decision was made, also when the gate was added later. The gate may name
 * the decision by its A-n or its D-n; a decision that was replaced counts with the answer of the one that replaced it.
 */
export function openDecidedGates(ctx, d) {
  for (const it of Object.values(d.items)) for (const g of it.gates ?? []) { if (g.kind !== 'decision' || g.status === 'cleared') continue; const q = currentDecision(d, g.decision); if (q && decisionState(d, q) === 'active') Object.assign(g, { status: 'cleared', evidence: `${decisionRef(d, q)}: ${q.answer ?? 'approved'}`, at: nowIso(ctx.now()) }); }
}

/**
 * Before planning: the conflicts between the requirements and the decisions (decisionConflicts) each become one blocker for
 * the user, with the command to ask again. A conflict is raised once: a blocker the user or the coordinator resolved stays
 * resolved, and a blocker whose conflict went away is closed. Returns the conflicts found. It never stops planning by itself;
 * the planner sees the same conflicts in its list of decisions (decisionLines).
 */
export function checkDecisions(ctx, d, emit) {
  const found = decisionConflicts(d); const keys = new Set(found.map((c) => c.key));
  const mine = Object.values(d.blockers).filter((b) => b.source === 'decisions' && b.conflict);
  for (const b of mine) if (b.status === 'open' && !keys.has(b.conflict)) resolveBlocker(ctx, d, emit, b.id, { resolution: 'The requirements and the decisions agree again', by: 'engine' });
  for (const c of found) {
    if (mine.some((b) => b.conflict === c.key && (b.status === 'open' || b.by !== 'engine'))) continue;
    const b = addBlocker(ctx, d, emit, { kind: 'decision', class: 'requirement', source: 'decisions', owner: 'user', title: `Decision conflict: ${c.message}`, evidence: c.message, rootCause: c.code === 'SAME_QUESTION' ? 'Two answers to one question are both in force' : 'The requirements changed after the decision was made', options: c.options, recommended: c.options[0] });
    b.conflict = c.key; b.decisions = c.decisions;
  }
  return found;
}

/** Ask the user to open gates when nothing else holds the task back. A refusal is reported once, because only a new plan or answer helps. */
export function askAboutGates(ctx, d, emit) {
  const approved = approvalCheck(ctx, d); const all = leaves(d.items);
  for (const it of all) {
    if (isVerified(it) || heldBy(d, it) || !approved(it) || effectiveDeps(d.items, it, all).some((x) => !d.items[x] || !satisfiesDependents(d.items[x]))) continue;
    for (const g of openGates(d, it)) {
      const q = g.kind === 'decision' ? currentDecision(d, g.decision) : null; if (q?.status === 'pending') continue;
      const before = q ? d.approvals[q.approval] : Object.values(d.approvals).filter((a) => a.kind === 'gate' && a.gate === g.id && a.binding === gateBinding(d.items[g.item], g)).at(-1);
      if (before?.status === 'rejected') { if (!before.reported) { before.reported = true; addBlocker(ctx, d, emit, { item: it.id, kind: 'external', title: `The user said no to: ${g.title}`, evidence: before.note || `Rejected in ${before.id}`, options: ['Change the plan so that this is not needed', 'Leave the task out'], source: 'gate' }); } } else if (before?.status !== 'pending') requestGate(ctx, d, emit, g.id);
    }
  }
}

/**
 * Clear a gate that needs outside evidence. Security, acceptance, release and production gates can only be cleared by a user
 * approval. An approval, whatever the kind of gate, counts only when it is approved and was asked for this gate as it is now:
 * the request of a gate that was renamed or changed since clears nothing (DP-027).
 */
export function clearGate(ctx, d, emit, gateId, { evidence, approval = null }) {
  for (const it of Object.values(d.items)) {
    const g = it.gates?.find((x) => x.id === gateId);
    if (!g) continue;
    if (g.status === 'cleared') return g;
    if (approval !== null) {
      const a = Object.hasOwn(d.approvals, approval) ? d.approvals[approval] : null;
      const why = !a ? `there is no approval ${clip(String(approval), 40)}` : a.status !== 'approved' ? `${a.id} is ${a.status}, not approved` : a.kind !== 'gate' || a.gate !== gateId ? `${a.id} was not asked for ${gateId}` : a.binding !== gateBinding(it, g) ? `${a.id} was asked for ${gateId} as it was before ("${clip(a.title ?? '', 120)}"); the gate is now "${clip(g.title ?? '', 120)}"` : '';
      if (why) fail('STALE_APPROVAL', `${gateId} stays open: ${why}. Ask again with: devpilot gate request ${gateId}`);
    } else if (BY_USER.has(g.kind)) fail('NEEDS_USER', `${gateId} can only be cleared by the user. Ask with: devpilot gate request ${gateId}`);
    else if (!evidence) fail('NO_EVIDENCE', `Give the evidence that ${gateId} is met.`);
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
