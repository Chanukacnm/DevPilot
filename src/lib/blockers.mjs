// Blockers and decisions. A blocker stops one task (and whatever depends on it), never the rest of the project.
// The decision model (shown IDs, states, provenance and the conflict check) is in decisions.mjs; asking, answering through
// approvals and opening what waited for an answer are here.
import { clip, fail, hashOf, nowIso, similar, uniq } from './util.mjs';
import { ancestors, decisionOfGate, dependencyMap, effectiveDeps, leaves, MANDATORY_GATES, scopeHash } from './plan.mjs';
import { heldBy, move, isVerified, openGates, readiness, satisfiesDependents } from './lifecycle.mjs';
import { approvalCheck, closeRequest, requestApproval } from './approvals.mjs';
import { addFinding, findingsOf, isBlocking } from './review.mjs';
import { branchWay } from './branch-policy.mjs';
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
/** A branch blocker saved by 0.2.3, which stored no code and told the user to switch back. */
export const legacyBranch = (x) => !x.code && /^Work started on ".*", but the project is now on /.test(x.title);
/**
 * A branch blocker saved by 0.2.3 says to switch back, which is not the only way. The next pass replaces it (noticeBranch);
 * until then it is shown with what works on the checked-out branch. With no branch checked out, it is shown as saved.
 * A branch that holds every commit DevPilot saw is continued by itself on the next pass (findUnexpectedCommits), so it needs no adoption.
 */
function shownAs(ctx, d, b) {
  const from = d?.meta?.branch?.name; if (b.status !== 'open' || !from || !legacyBranch(b)) return b;
  try {
    const branch = ctx.git?.branch(); if (!branch || branch === from) return b;
    // A branch with no commit yet is not continued by the next pass either (findUnexpectedCommits waits for a HEAD).
    const head = ctx.git.head(); if (!head) return b;
    const seen = d.meta.branch.lastSeen;
    if (!seen || ctx.git.isAncestor(seen, head)) return { ...b, title: clip(`Work started on "${from}". "${branch}" is checked out and holds every commit DevPilot made on "${from}", so work continues on "${branch}" by itself, without an adoption`, 500), recommended: '' };
    const way = branchWay(ctx, d, branch);
    return { ...b, title: clip(`Work started on "${from}", but the project is now on "${branch}". ${way}`, 500), recommended: /devpilot branch adopt/.test(way) ? 'devpilot branch adopt' : b.recommended };
  } catch { return b; }
}
/** A blocker as it is shown. Records from earlier versions get the same fields. affected and alternatives are live. */
export const blockerView = (ctx, saved, d = ctx.state) => {
  const b = shownAs(ctx, d, saved);
  const live = d?.items ? blockerImpact(ctx, d, b) : { affected: b.affected ?? [], alternatives: b.alternatives ?? [] };
  return { ...b, class: blockerClass(b), rootCause: b.rootCause || b.title, choices: b.choices ?? optionChoices(b.options), owner: suggestedOwner(b), risks: blockerRisks(b), risk: blockerRiskLevel(b, live.affected), ...live, stale: isStale(ctx, b), touchedAt: touchedAt(b) };
};

/**
 * Open a blocker. Callers of earlier versions pass kind, title, evidence, plain-text options and so on, and that still works.
 * New fields: class (see BLOCKER_CLASSES; taken from kind when not given), rootCause, options as { option, pros, cons },
 * risk (high, medium or low). affected and alternatives are worked out here and again whenever the blocker is shown.
 * options keeps the plain option texts that the terminal and the dashboard show; choices holds them with pros and cons.
 */
export function addBlocker(ctx, d, emit, { item = null, kind = 'technical', class: cls = '', title, evidence = '', rootCause = '', source = 'engine', options = [], recommended = '', findings = [], decision = null, codes = [], risks = [], risk = '', owner = '', code = '' }) {
  title = clip(title, 500); const same = openBlockers(d).find((b) => b.item === item && b.title === title);
  if (same) return same;
  const n = (d.meta.blockerSeq ?? 0) + 1; d.meta.blockerSeq = n;
  const at = nowIso(ctx.now()); const choices = optionChoices(options);
  const b = { id: `B-${n}`, item, kind, title, evidence: clip(evidence, 2000), source, options: choices.map((o) => o.option), choices, recommended, findings, decision, codes, affects: item && d.items[item] ? dependantsOf(d.items, item) : [], status: 'open', at, history: [{ at, event: 'opened' }], ...(code ? { code } : {}) };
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
    addGuidance(item, { at, text: b.resolution, blocker: b.id }, emit);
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
    const again = list.find((q) => q.supersedes === old.id && q.status === 'pending');
    if (again) { const given = { context, options, recommended, reason, risks, consequences, authority }; addItems(ctx, d, emit, again, items); return revised(again, given) ? revise(ctx, d, emit, again, given) : again; }
    question ||= old.question; context ||= old.context ?? ''; if (!options.length) options = old.options ?? [];
    if (!consequences.length) consequences = old.consequences ?? []; if (!risks.length) risks = old.risks ?? []; authority ||= old.authority ?? ''; recommended ||= old.recommended ?? '';
  }
  if (!question) fail('USAGE', 'The question is missing.');
  // The question asked again, still open or answered and not replaced, is the same decision. Asking again to change it is not.
  const exact = !old && list.find((q) => q.question === question && ['pending', 'active'].includes(decisionState(d, q)));
  if (exact && decisionState(d, exact) === 'pending' && revised(exact, { context, options, recommended, reason, risks, consequences, authority })) { addItems(ctx, d, emit, exact, items); return revise(ctx, d, emit, exact, { context, options, recommended, reason, risks, consequences, authority }); }
  if (exact) { addItems(ctx, d, emit, exact, items); return exact; }
  // The same question in other words, still open and with the same choices, is asked once. Both wordings are shown, because the
  // answer counts for both. A question that was answered is never taken as the answer to another one.
  const twin = !old && list.find((q) => q.status === 'pending' && !q.supersedes && q.source !== 'registry' && source !== 'registry' && q.sensitive === sensitive && q.options.length > 0 && options.length > 0 && hashOf([...q.options].sort()) === hashOf([...options].sort()) && (q.recommended ?? '') === (recommended ?? '') && similar(q.question, question) > 0.7);
  if (twin) { twin.also = uniq([...(twin.also ?? []), question]); addItems(ctx, d, emit, twin, items); ask(ctx, d, emit, twin); return twin; }
  const n = (d.meta.decisionSeq ?? 0) + 1; d.meta.decisionSeq = n;
  const q = { id: id ?? `D-${n}`, question, context, options, recommended, reason, items, sensitive, source, risks: risks.map((r) => clip(r, 500)), consequences: consequencesOf(options, consequences), authority: clip(String(authority ?? '').trim(), 120) || 'user', status: 'pending', answer: null, at: nowIso(ctx.now()), ...(old ? { supersedes: old.id } : {}) };
  if (d.decisions[q.id]) fail('DUPLICATE_DECISION', `${q.id} already exists.`);
  q.basis = decisionBasis(d, q);
  d.decisions[q.id] = q;
  ask(ctx, d, emit, q);
  return q;
}
/**
 * What a pending question asked again changes. Empty values keep what was asked (a shorter call is not a correction), except
 * where they no longer fit: with new options, a recommendation that is not among them is dropped with its reason, and so is
 * what was said of an option that was removed.
 */
const changesOf = (q, { context, options, recommended, reason, risks, consequences, authority }) => {
  const newOptions = options.length && hashOf(options) !== hashOf(q.options ?? []) ? options : null; const opts = newOptions ?? q.options ?? [];
  const c = {
    ...(context && context !== q.context ? { context } : {}), ...(newOptions ? { options: newOptions } : {}),
    ...(recommended && recommended !== q.recommended ? { recommended } : {}), ...(reason && reason !== q.reason ? { reason } : {}),
    ...(risks.length && hashOf(risks) !== hashOf(q.risks ?? []) ? { risks: risks.map((r) => clip(r, 500)) } : {}),
    ...(authority && clip(String(authority).trim(), 120) !== q.authority ? { authority: clip(String(authority).trim(), 120) } : {}),
  };
  if (newOptions && !recommended && q.recommended && !newOptions.includes(q.recommended)) Object.assign(c, { recommended: '', ...(reason ? {} : { reason: '' }) });
  // A reason given for another recommendation does not go with a new one.
  if (c.recommended && !reason && q.reason) c.reason = '';
  if (consequences.length || newOptions) { const next = consequencesOf(opts, consequences.length ? consequences : (q.consequences ?? []).filter((x) => x && typeof x === 'object')); if (hashOf(next) !== hashOf(q.consequences ?? [])) c.consequences = next; }
  for (const k of ['recommended', 'reason']) if (c[k] === '' && !q[k]) delete c[k];
  return c;
};
const revised = (q, v) => Object.keys(changesOf(q, v)).length > 0;
/**
 * A pending question asked again with another context, recommendation, options, risks or authority (DP-027): the decision
 * keeps its ID and gets a new version, and its request is superseded by one that shows the new text. Nothing was answered
 * yet, so nothing that depends on the answer changes.
 */
function revise(ctx, d, emit, q, v) {
  const change = changesOf(q, v); const at = nowIso(ctx.now());
  q.history = [...(q.history ?? []), { at, version: q.version ?? 1, changed: Object.keys(change), before: Object.fromEntries(Object.keys(change).map((k) => [k, q[k] ?? null])) }].slice(-20);
  Object.assign(q, change, { version: (q.version ?? 1) + 1, revisedAt: at }); q.basis = decisionBasis(d, q);
  emit('decision.revised', { summary: `${decisionRef(d, q)} was asked again with a changed ${Object.keys(change).join(', ')} (version ${q.version})` });
  const before = q.approval; ask(ctx, d, emit, { ...q, changed: { since: before, what: Object.keys(change) } });
  return q;
}
function addItems(ctx, d, emit, q, items) {
  const more = items.filter((i) => !q.items.includes(i)); q.items = uniq([...q.items, ...more]);
  if (q.applied) for (const i of more) if (d.items[i]) advise(ctx, d.items[i], q, emit);
}
const advise = (ctx, it, q, emit) => addGuidance(it, { at: nowIso(ctx.now()), text: `${q.question} Answer: ${q.answer}`, decision: q.id }, emit);

// ---- guidance for a task (T10) -----------------------------------------------------------------------------------------
/** How many guidance entries go to agents. Older ones are cut, and the cut is recorded: never silently. */
export const GUIDANCE_KEPT = 10;
/**
 * Add one guidance entry to a task. Each entry raises the task's guidance revision, which a worker's packet is written
 * against: a packet not started yet is written again at launch, and a running agent's next reviewer is told (T10).
 */
export function addGuidance(item, entry, emit = null) {
  item.guidanceRev = (item.guidanceRev ?? 0) + 1;
  const all = [...(item.guidance ?? []), { ...entry, rev: item.guidanceRev }];
  const cut = all.slice(0, Math.max(0, all.length - GUIDANCE_KEPT)); item.guidance = all.slice(-GUIDANCE_KEPT);
  if (!cut.length) return;
  item.guidanceCut = (item.guidanceCut ?? 0) + cut.length;
  emit?.('task.guidance-cut', { item: item.id, key: `guidance-cut:${item.id}:${item.guidanceRev}`, summary: `${item.id}: ${GUIDANCE_KEPT} guidance entries go to its agents, so the oldest no longer does: "${clip(cut.map((g) => g.text).join(' / '), 300)}". ${item.guidanceCut} cut in all` });
}
/** Asked through the approval mechanism, so that the answer always comes from the user. */
function ask(ctx, d, emit, { id, question, context, options, recommended, reason, also = [], risks = [], consequences = [], authority = 'user', supersedes = null, version = 1, changed = null }) {
  // Only what was shown is bound. Questions of earlier versions without these fields keep the binding they had.
  const more = risks.length || consequences.some((c) => c.consequence) || authority !== 'user' ? [risks, consequences, authority] : [];
  const old = supersedes ? d.decisions[supersedes] : null;
  const a = requestApproval(ctx, d, emit, {
    kind: 'decision', title: question, decision: id, subject: { kind: 'decision', id, version }, binding: hashOf([question, options, recommended, ...also, ...more, ...(old ? [['supersedes', old.id, old.answer]] : []), ...(version > 1 ? [['version', version, context ?? '']] : [])]),
    details: [...(changed?.what.length ? [`Changed since ${changed.since ?? 'the last version'}: ${changed.what.map((k) => ({ recommended: 'recommendation', authority: 'who may decide' }[k] ?? k)).join(', ')}`] : []), context, ...(old ? [`This replaces ${decisionRef(d, old)} (answered: ${old.answer ?? 'no answer'}). That answer holds until this one is given`] : []), ...also.map((x) => `The answer also counts for: ${x}`), options.length ? `Options: ${options.join(' | ')}` : '', ...consequences.filter((c) => c.consequence).map((c) => `If ${c.option}: ${c.consequence}`), recommended ? `Recommended: ${recommended}${reason ? `. ${reason}` : ''}` : '', risks.length ? `Risks: ${risks.join('; ')}` : '', authority !== 'user' ? `Who may decide: ${authority}. Answer only if you speak for them` : ''].filter(Boolean),
  });
  d.decisions[id].approval = a.id;
}

/** Open the gates and blockers that were waiting for a decision. */
export function applyDecision(ctx, d, emit, id) {
  const q = d.decisions[id];
  if (!q || q.status !== 'approved' || q.applied) return;
  q.applied = nowIso(ctx.now());
  for (const it of Object.values(d.items)) {
    if (q.items.includes(it.id)) advise(ctx, it, q, emit);
  }
  openDecidedGates(ctx, d, emit);
  refreshContradictions(ctx, d, emit);
  for (const b of openBlockers(d)) if (b.decision && findDecision(d, b.decision)?.id === q.id) resolveBlocker(ctx, d, emit, b.id, { resolution: `${decisionRef(d, q)}: ${q.answer}`, by: 'user' });
}

/**
 * Pending requests whose text names an option of a decision in force that was not chosen, and not the answer, are flagged
 * (DP-027): the views show the contradiction next to the request. The notes are worked out again whenever a decision is
 * answered or replaced and on each engine step, so a note goes once the request and the answer agree. They read words, not
 * meaning, so a request that says the same in other words is not found. A request first asked after the answer is not
 * flagged; one that replaces an earlier request counts from when the first was asked.
 */
export function refreshContradictions(ctx, d, emit) {
  const answered = Object.values(d.decisions).filter((q) => decisionState(d, q) === 'active' && q.answer);
  const firstAsked = (a) => { let x = a; for (let i = 0; i < 50 && x?.replaces && d.approvals[x.replaces]; i++) x = d.approvals[x.replaces]; return x?.requestedAt ?? a.requestedAt; };
  for (const a of Object.values(d.approvals)) {
    if (a.status !== 'pending' || a.kind === 'decision') continue;
    const text = [a.title, ...(a.details ?? [])].join(' \n ').toLowerCase(); const since = firstAsked(a); let note = null;
    for (const q of answered) {
      if (since > (q.answeredAt ?? '9')) continue;
      const answer = String(q.answer).toLowerCase(); if (text.includes(answer)) continue;
      const hit = (q.options ?? []).find((o) => o.length >= 4 && !answer.includes(o.toLowerCase()) && !o.toLowerCase().includes(answer) && text.includes(o.toLowerCase()));
      if (hit) { note = { decision: decisionRef(d, q), option: hit, answer: q.answer }; break; }
    }
    const was = a.contradicts; const same = was && note && was.decision === note.decision && was.option === note.option && was.answer === note.answer;
    if (same || (!was && !note)) continue;
    if (note) { a.contradicts = { ...note, at: nowIso(ctx.now()) }; emit('approval.contradiction', { summary: `${a.id} names "${clip(note.option, 60)}", but ${note.decision} was answered: ${clip(note.answer, 80)}` }); } else { delete a.contradicts; emit('approval.contradiction', { summary: `${a.id} no longer contradicts ${was.decision}` }); }
  }
}

/**
 * A gate that waits for a decision opens when the decision was made, also when the gate was added later. The gate may name
 * the decision by its A-n or its D-n; a decision that was replaced counts with the answer of the one that replaced it.
 * The gate remembers which decision and answer cleared it. When the question is asked again and answered differently, the
 * gate reopens once: its earlier state goes to the gate history, and the new answer clears it (DP-026, DP-031). The same
 * answer given again changes nothing, and nothing is ever asked as a separate gate approval.
 */
export function openDecidedGates(ctx, d, emit = () => {}) {
  for (const it of Object.values(d.items)) for (const g of it.gates ?? []) {
    if (g.kind !== 'decision') continue;
    const q = currentDecision(d, g.decision); if (!q) continue; // repairGates holds a gate whose decision cannot be found
    const live = decisionState(d, q) === 'active'; const answer = q.answer ?? null;
    if (g.status === 'cleared') {
      if (g.clearedBy === undefined) {
        // Cleared by an earlier version: the decision it was cleared with is the one it names, or the one its evidence names
        // ("A-1: Redis"). If that one was replaced since, the gate reopens once with history and is cleared with the answer in
        // force. If neither names a decision, nothing is guessed: the gate counts as cleared by the decision in force when it
        // was first read, which only an answer changed after that reopens.
        const named = findDecision(d, /^\s*([AD]-[\w-]+):/.exec(String(g.evidence ?? ''))?.[1]) ?? findDecision(d, g.decision);
        if (!live) continue;
        if (!named || named.id === q.id) { Object.assign(g, { clearedBy: q.id, answer }); continue; }
        g.clearedBy = named.id; g.answer = named.answer ?? null;
      }
      if (!live || g.clearedBy === q.id) continue;
      if ((g.answer ?? null) === answer) { g.clearedBy = q.id; continue; }
      const at = nowIso(ctx.now());
      it.gateHistory = [...(it.gateHistory ?? []), { ...g, status: 'superseded', reason: `${decisionRef(d, q)} changed the answer to: ${clip(answer ?? 'approved', 200)}`, source: 'decision', at }].slice(-100);
      emit('gate.reopened', { item: it.id, summary: `${g.id} reopened: ${decisionRef(d, q)} changed the answer` });
      Object.assign(g, { status: 'open', evidence: '' });
    }
    if (live) Object.assign(g, { status: 'cleared', evidence: `${decisionRef(d, q)}: ${answer ?? 'approved'}`, at: nowIso(ctx.now()), clearedBy: q.id, answer });
  }
}

/**
 * Decision gates saved by an earlier version may name their decision only in the title, or not at all (DP-031). Each is
 * repaired once, with a journal event, when its title names exactly one answered decision. Otherwise one blocker holds it
 * and says how to fix the plan; it is never asked as a separate gate approval. The blocker closes when the gate is fixed.
 */
export function repairGates(ctx, d, emit) {
  const found = new Map();
  for (const it of Object.values(d.items)) for (const g of it.gates ?? []) {
    if (g.kind !== 'decision' || g.status === 'cleared') continue;
    const key = `${it.id}:${g.id}`;
    if (g.decision && findDecision(d, g.decision)) continue;
    // A reference to a question not asked yet keeps the task waiting; it is named in one blocker until the question exists.
    const r = g.decision ? { error: (id) => `${id} waits for ${clip(String(g.decision), 40)}, which has not been asked. The task waits until a decision with that ID is asked and answered. If the ID is wrong, only the user removes the gate: devpilot gate remove ${id} --reason "<why>"` } : decisionOfGate(d, { title: g.title });
    if (r.decision) { for (const a of Object.values(d.approvals)) if (a.status === 'pending' && a.kind === 'gate' && a.gate === g.id) Object.assign(a, { status: 'superseded', closedAt: nowIso(ctx.now()), note: `${g.id} is cleared by the answer of ${r.decision}` }); g.decision = r.decision; emit('gate.repaired', { item: it.id, summary: `${g.id}: waits for ${r.decision}, which its title names` }); continue; }
    found.set(key, true);
    // A gate request an earlier version made for this gate would only confuse: the gate is answered by its decision.
    for (const a of Object.values(d.approvals)) if (a.status === 'pending' && a.kind === 'gate' && a.gate === g.id) Object.assign(a, { status: 'superseded', closedAt: nowIso(ctx.now()), note: `${g.id} is a decision gate: it is cleared by the answer of its decision` });
    if (Object.values(d.blockers).some((b) => b.gateRef === key && b.status === 'open')) continue;
    const b = addBlocker(ctx, d, emit, { item: it.id, kind: 'decision', class: 'requirement', source: 'gate', owner: 'user', title: g.decision ? `${g.id} waits for ${clip(String(g.decision), 40)}, which has not been asked` : `${g.id} waits for a decision it does not name: ${clip(g.title ?? '', 200)}`, evidence: r.error(g.id), rootCause: 'A plan of an earlier version named the decision only in words', options: g.decision ? [`Ask the decision ${clip(String(g.decision), 40)} and answer it`, `If the ID is wrong: devpilot gate remove ${g.id} --reason "<why>" (only the user approves it)`] : [`Revise the plan so that ${g.id} keeps its title and has "decision": the D-n it waits for`, 'Ask the question with devpilot decision add, then revise the plan'] });
    b.gateRef = key;
  }
  for (const b of openBlockers(d)) if (b.gateRef && !found.has(b.gateRef)) resolveBlocker(ctx, d, emit, b.id, { resolution: 'The gate names its decision now, or it is no longer in the plan', by: 'engine' });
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
      // A decision gate waits for its decision and is never asked as a gate of its own (DP-026).
      const q = g.kind === 'decision' ? currentDecision(d, g.decision) : null; if (g.kind === 'decision' && (!q || q.status === 'pending')) continue;
      const before = q ? d.approvals[q.approval] : Object.values(d.approvals).filter((a) => a.kind === 'gate' && a.gate === g.id && a.binding === gateBinding(d.items[g.item], g)).at(-1);
      if (before?.status === 'rejected') { if (!before.reported) { before.reported = true; addBlocker(ctx, d, emit, { item: it.id, kind: 'external', title: `The user said no to: ${g.title}`, evidence: before.note || `Rejected in ${before.id}`, options: ['Change the plan so that this is not needed', 'Leave the task out'], source: 'gate' }); } } else if (before?.status !== 'pending' && before?.status !== 'withdrawn') requestGate(ctx, d, emit, g.id);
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
    if (approval !== null && approval !== undefined && approval !== '') {
      if (g.kind === 'decision') fail('DECISION_GATE', `${gateId} is cleared by the answer of its decision, not by a gate approval.`);
      const a = Object.hasOwn(d.approvals, approval) ? d.approvals[approval] : null;
      const why = !a ? `there is no approval ${clip(String(approval), 40)}` : a.status !== 'approved' ? `${a.id} is ${a.status}, not approved` : a.kind !== 'gate' || a.gate !== gateId ? `${a.id} was not asked for ${gateId}` : a.binding !== gateBinding(it, g) ? `${a.id} was asked for ${gateId} as it was before ("${clip(a.title ?? '', 120)}"); the gate is now "${clip(g.title ?? '', 120)}"` : '';
      if (why) fail('STALE_APPROVAL', `${gateId} stays open: ${why}. Ask again with: devpilot gate request ${gateId}`);
    } else if (BY_USER.has(g.kind)) fail('NEEDS_USER', `${gateId} can only be cleared by the user. Ask with: devpilot gate request ${gateId}`);
    else if (!evidence) fail('NO_EVIDENCE', `Give the evidence that ${gateId} is met.`);
    if (g.kind === 'production' && it.activation === 'gated' && !it.gates.some((x) => x.id !== g.id && x.kind === 'production' && x.status !== 'cleared')) move(it, 'activation', 'approved', gateId, ctx.now());
    Object.assign(g, { status: 'cleared', evidence: clip(evidence ?? `Approved in ${approval}`, 1000), at: nowIso(ctx.now()) });
    emit('gate.cleared', { item: it.id, summary: `${gateId}: ${g.title}` });
    return g;
  }
  return fail('UNKNOWN_GATE', `There is no gate ${gateId}.`);
}
const BY_USER = new Set(['security-approval', 'uat', 'release', 'production', 'decision']);
export const gateBinding = (it, g) => hashOf(['gate', g.id, g.kind, g.title, it.scope]);
/**
 * A pending gate or gate removal request whose gate changed (it was renamed, retyped or its task changed) or no longer exists
 * is superseded (DP-027): no orphan request stays, and an answer to it would clear nothing anyway (T2-a). Run on each tick.
 */
export function supersedeGateRequests(ctx, d, emit) {
  for (const a of Object.values(d.approvals)) {
    if (a.status !== 'pending' || !['gate', 'gate-removal'].includes(a.kind) || !a.gate) continue;
    const it = Object.values(d.items).find((x) => x.gates?.some((g) => g.id === a.gate)); const g = it?.gates.find((x) => x.id === a.gate);
    if (g && a.kind === 'gate' && g.status === 'cleared') { closeRequest(ctx, a, 'superseded', { note: `${a.gate} was cleared another way: ${clip(g.evidence ?? '', 200)}` }); emit('approval.superseded', { summary: `${a.id} is superseded: ${a.gate} was cleared another way` }); continue; }
    const then = a.subject?.binding ?? (a.kind === 'gate' ? a.binding : null); if (g && (then === null || then === gateBinding(it, g))) continue;
    closeRequest(ctx, a, 'superseded', { note: g ? `${a.gate} changed after ${a.id} was asked` : `${a.gate} no longer exists` });
    emit('approval.superseded', { summary: `${a.id} is superseded: ${g ? `${a.gate} changed after it was asked. Ask again if it is still needed: devpilot gate ${a.kind === 'gate' ? 'request' : 'remove'} ${a.gate}` : `${a.gate} no longer exists`}` });
  }
}

export function requestGate(ctx, d, emit, gateId) {
  const it = Object.values(d.items).find((x) => x.gates?.some((g) => g.id === gateId));
  if (!it) fail('UNKNOWN_GATE', `There is no gate ${gateId}.`);
  const g = it.gates.find((x) => x.id === gateId);
  if (g.kind === 'decision') { const q = currentDecision(d, g.decision); fail('DECISION_GATE', `${gateId} waits for ${q ? decisionRef(d, q) : 'a decision'} and clears when it is answered${q?.status === 'pending' ? `: approve ${q.approval} <your answer>` : ''}.`); }
  return requestApproval(ctx, d, emit, { kind: 'gate', title: g.title, details: [`${it.id}: ${it.title}`, `Type: ${g.kind}`], binding: gateBinding(it, g), item: it.id, gate: gateId, subject: { kind: 'gate', id: gateId, binding: gateBinding(it, g) } });
}

/**
 * Ask the user to remove a gate (DP-032). Only the user's typed approval of this request removes it: a plan approval never
 * removes a gate that only the user clears. The request names the gate as it is now and the reason, so a gate that changes
 * afterwards is not removed by it.
 */
export function requestGateRemoval(ctx, d, emit, gateId, { reason = '' } = {}) {
  const it = Object.values(d.items).find((x) => x.gates?.some((g) => g.id === gateId));
  if (!it) fail('UNKNOWN_GATE', `There is no gate ${gateId}.`);
  const g = it.gates.find((x) => x.id === gateId); const why = clip(String(reason ?? '').trim(), 500);
  if (!why) fail('USAGE', `Say why ${gateId} is removed: devpilot gate remove ${gateId} --reason "<why>"`);
  const a = requestApproval(ctx, d, emit, { kind: 'gate-removal', title: `Remove gate ${gateId} of ${it.id}: ${g.title}`, binding: removalBinding(it, g, why), item: it.id, gate: gateId, subject: { kind: 'gate', id: gateId, binding: gateBinding(it, g) }, details: [`${it.id}: ${it.title}`, `Type: ${g.kind}`, `${MANDATORY_GATES.has(g.kind) ? 'Only you clear this gate. ' : ''}It is ${g.status} now`, `Reason: ${why}`, 'Approving removes the gate. It stays in the gate history. The task changes, so its scope is approved again, and any other removal for this task that was asked before this one is answered must be asked again'] });
  Object.assign(a, { gate: gateId, reason: why });
  return a;
}
const removalBinding = (it, g, why) => hashOf(['gate-removal', g.id, gateBinding(it, g), why]);
/** Carry out an approved gate removal. A request for the gate as it was before clears nothing and says why. */
export function removeGate(ctx, d, emit, a) {
  const it = Object.values(d.items).find((x) => x.gates?.some((g) => g.id === a.gate)); const g = it?.gates.find((x) => x.id === a.gate);
  if (!g) fail('UNKNOWN_GATE', `${a.gate} is no longer in the plan, so ${a.id} removed nothing.`);
  if (a.status !== 'approved' || a.binding !== removalBinding(it, g, a.reason ?? '')) fail('STALE_APPROVAL', `${a.gate} changed after ${a.id} was asked, so it was not removed. Ask again with: devpilot gate remove ${a.gate} --reason "<why>"`);
  const at = nowIso(ctx.now());
  // Activation follows the production gates that remain: none, all cleared, or one still open. A task already active stays
  // so. Changed first: nothing is half done if it is refused.
  if (g.kind === 'production' && it.activation !== 'active') {
    const left = it.gates.filter((x) => x.kind === 'production' && x.id !== g.id);
    const to = !left.length ? 'not_applicable' : left.every((x) => x.status === 'cleared') ? 'approved' : 'gated';
    if (it.activation !== to && !(it.activation === 'not_applicable' && to === 'approved')) move(it, 'activation', to, `${g.id} removed in ${a.id}`, ctx.now());
  }
  it.gates = it.gates.filter((x) => x.id !== g.id);
  it.gateHistory = [...(it.gateHistory ?? []), { ...g, status: 'obsolete', reason: a.reason, source: `Removed by the user in ${a.id}`, at }].slice(-100);
  it.scope = scopeHash(it); it.history = [...(it.history ?? []), { at, event: 'gate removed', note: `${g.id} in ${a.id}` }];
  emit('gate.removed', { item: it.id, summary: `${g.id} removed in ${a.id}: ${clip(a.reason ?? '', 200)}` });
  return g;
}
/** A gate as every view shows it: its state, and the decision or approval that answers it. */
export function gateView(d, g) {
  if (g.kind === 'decision') { const q = currentDecision(d, g.decision); return { id: g.id, kind: g.kind, title: g.title, status: g.status, decision: q ? decisionRef(d, q) : null, approval: q?.approval ?? null }; }
  const asked = Object.values(d.approvals).filter((a) => a.kind === 'gate' && a.gate === g.id).at(-1);
  return { id: g.id, kind: g.kind, title: g.title, status: g.status, decision: null, approval: asked?.id ?? null };
}

/** A blocker is worth attention only while something still waits for it. */
export function pruneBlockers(ctx, d, emit) {
  // A file of the user that a task needs: once it is committed, the task is checked again.
  for (const b of openBlockers(d)) if (b.source === 'outside' && b.files?.length && ctx.git && b.files.every((f) => { try { return ctx.git.text(['ls-tree', '--name-only', 'HEAD', '--', f]) !== ''; } catch { return false; } })) resolveBlocker(ctx, d, emit, b.id, { resolution: `${b.files.join(', ')} is committed now`, by: 'engine' });
  // A change the result named that the content did not hold: once a later snapshot of the task holds it, the task goes on (ext2 iii).
  for (const b of openBlockers(d)) if (b.source === 'missing-change' && b.files?.length && b.files.every((f) => d.snapshots[d.items[b.item]?.snapshot]?.files?.includes(f))) resolveBlocker(ctx, d, emit, b.id, { resolution: `${b.files.join(', ')} ${b.files.length === 1 ? 'is' : 'are'} part of the task now` });
  // A story, or a task that was split, is live as long as one of its parts is. A verified task's blocker about what holds
  // its commit (a wait for another task, a held commit) is closed where that is decided (FO-10).
  const live = new Set(leaves(d.items).filter((i) => !isVerified(i)).flatMap((i) => ancestors(d.items, i).map((n) => n.id)));
  for (const b of openBlockers(d)) if (b.item && d.items[b.item] && !live.has(b.item) && !['delivery', 'commit', 'combined', 'whole', 'mutual-wait', 'commit-held'].includes(b.source)) { Object.assign(b, { status: 'resolved', resolution: 'The task is finished or no longer exists', closedAt: nowIso(ctx.now()) }); if (d.items[b.item].hold?.blocker === b.id) d.items[b.item].hold = blockedBy(d, d.items[b.item]); emit('blocker.resolved', { item: b.item, summary: `${b.id} no longer applies` }); }
}
