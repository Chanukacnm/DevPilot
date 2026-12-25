// Review findings of the planning stages (requirements, design, architecture and plan reviews).
//
// Every finding a stage reviewer reports, of every severity, gets a stable ID of the form SF-n. The IDs are separate from
// the F-n findings of task reviews: those belong to a task and follow the fix-and-verify states of review.mjs, while a
// stage finding belongs to a planning stage, is judged again by the next round of its review, and has to outlive the
// stages being planned again. One number sequence is used for all stage findings and an ID is never reused.
//
// States:
//   open        reported and not settled. Counts against the review status, and against delivery when it is blocking.
//   reassess    open, but a requirement it names (or the requirements it was raised on) changed. The next round of its
//               review reports it again (back to open) or not (resolved). Still unresolved, never deleted.
//   resolved    settled with evidence: not reported again by a later round, named as corrected by the reviewer, or, for
//               a finding that does not block, closed with evidence through "devpilot findings resolve".
//   superseded  replaced by a later finding that names it in "supersedes". Both stay on record and point to each other.
//   accepted    left open with the user's typed approval (kind accept-stage-findings, typed-only).
//
// A finding blocks when it is unresolved and its effective severity is in review.blocking, or when it is a security
// finding. A security finding (category "security" or "privacy", or strong security wording) is raised to at least review.securityFloor
// (medium when not set) and blocks whatever its severity, so a low security point never stays open without a typed
// acceptance. The records live in d.meta.stageFindings, so planning the stages again (setStages, replan) cannot drop them.
import { clip, fail, hashOf, normal, nowIso, similar, uniq } from './util.mjs';
import { requestApproval } from './approvals.mjs';
import { addBlocker, openBlockers } from './blockers.mjs';

export const ACCEPT_KIND = 'accept-stage-findings';
export const STAGE_FINDING_STATES = Object.freeze(['open', 'reassess', 'resolved', 'superseded', 'accepted']);
/** The status of a review stage. Never "clean" while one of its findings is unresolved. */
export const REVIEW_STATUSES = Object.freeze(['clean', 'changes-requested', 'findings-carried-forward', 'accepted-risk', 'blocked']);
export const reviewStatusText = (s) => ({ clean: 'clean', 'changes-requested': 'changes requested', 'findings-carried-forward': 'findings carried forward', 'accepted-risk': 'accepted risk', blocked: 'blocked' })[s] ?? 'not reviewed yet';
const RANK = { low: 0, medium: 1, high: 2, critical: 3 };
const SEVERITIES = Object.keys(RANK);
const UNRESOLVED = new Set(['open', 'reassess']);
// Only strong terms count as security wording. Words that business requirements use all the time ("authorise a request",
// "permissions of managers", "access") do not: such a finding is a security finding only when the reviewer says so in its
// category.
const SECURITY_WORDS = /\b(?:insecure|idor|gdpr|(?:missing|lacks?|lacking|bypass\w*) (?:an? |any )?(?:authori[sz]ation|authentication|access control)|(?:no|without) (?:an? |any )?(?:authori[sz]ation|authentication|access control) (?:checks?|controls?)|without any (?:authori[sz]ation|authentication|access control)|(?:does not|doesn['’]t|do not|don['’]t) (?:require|check|enforce) (?:any )?(?:authori[sz]ation|authentication|access control)|(?:endpoints?|apis?|routes?|requests?|services?) (?:is |are )?(?:not |un)authenticated|plain[- ]?text https?|(?:logged|stored|sent|kept|saved) (?:in|as) plain[- ]?text|https?,? (?:instead of|not) https|attackers?|security (?:hole|flaw|issue|risk|vulnerability)|vulnerab\w*|(?:sql |command |code )?injection|xss|cross[- ]site|csrf|secrets?|passwords?|credentials?|api keys?|private keys?|(?:access |auth |session |bearer )?tokens? (?:leak\w*|exposed|in (?:the )?(?:logs?|urls?))|leak\w* (?:\w+ )?tokens?|encrypt\w*|unencrypted|privilege escalation|escalat\w* (?:of )?privileges?|authentication bypass|bypass\w* (?:the )?(?:authentication|authori[sz]ation|login)|brute[- ]force|session hijack\w*|remote code execution)\b/i;
const MAX_ROUNDS_DEFAULT = 3;
const MAX_LIST = 200;

export const securityFloor = (config) => (SEVERITIES.includes(config?.review?.securityFloor) ? config.review.securityFloor : 'medium');
/** Review rounds a stage may use since its last round that requested no changes, or since your guidance, counted across replans. */
export const maxRounds = (config) => (Number.isInteger(config?.review?.maxRoundsPerStage) && config.review.maxRoundsPerStage > 0 ? config.review.maxRoundsPerStage : MAX_ROUNDS_DEFAULT);

/** The stored records, in the order they were opened. Read only: a state without any stage finding gives an empty list. */
export function stageFindings(d) {
  const items = d?.meta?.stageFindings?.items; if (!items || typeof items !== 'object') return [];
  return Object.values(items).filter((f) => f && typeof f.id === 'string').sort((a, b) => num(a.id) - num(b.id));
}
const num = (id) => Number(String(id).slice(3)) || 0;
export const stageFinding = (d, id) => d?.meta?.stageFindings?.items?.[id] ?? null;
export const isUnresolved = (f) => UNRESOLVED.has(f?.status);
export const unresolvedStageFindings = (d) => stageFindings(d).filter(isUnresolved);
/** The severity that counts: what the reviewer gave, raised to the security floor for a security finding. */
export const effectiveSeverity = (f) => f?.effective ?? f?.severity ?? 'low';
export const blockingStageFinding = (ctx, f) => isUnresolved(f) && (!!f.security || (ctx.config?.review?.blocking ?? ['critical', 'high', 'medium']).includes(effectiveSeverity(f)));
export const openBlockingStageFindings = (ctx, d) => stageFindings(d).filter((f) => blockingStageFinding(ctx, f));
/** The review stage that judges a finding now: the one that raised it, or the review of the stage it was carried to. */
export const judgedBy = (f) => f.reviewBy ?? f.review;

function box(d) {
  d.meta.stageFindings ??= { seq: 0, items: {} };
  d.meta.stageFindings.items ??= {}; d.meta.stageFindings.seq ??= 0;
  return d.meta.stageFindings;
}
function setStatus(ctx, f, status, note) {
  if (f.status === status) return;
  f.status = status; f.history = [...(f.history ?? []), { at: nowIso(ctx.now()), status, ...(note ? { note: clip(note, 500) } : {}) }].slice(-50);
}
function settle(ctx, f, status, resolution) {
  setStatus(ctx, f, status, resolution.evidence);
  f.resolution = { at: nowIso(ctx.now()), ...resolution, evidence: clip(resolution.evidence ?? '', 1000) };
}
const isSecurity = (g) => /secur|privacy/i.test(String(g.category ?? '')) || SECURITY_WORDS.test(`${g.title ?? ''} ${g.expected ?? ''} ${g.actual ?? ''}`);
function severityOf(ctx, g) {
  const security = isSecurity(g); const floor = securityFloor(ctx.config); const given = SEVERITIES.includes(g.severity) ? g.severity : 'low';
  const effective = security && RANK[given] < RANK[floor] ? floor : given;
  return { severity: given, effective, security, escalated: effective !== given ? { from: given, to: effective, why: `A security finding counts as at least ${floor} (review.securityFloor)` } : null };
}
/** Requirement IDs a text names, such as FR-2 or SEC-1. DevPilot's own IDs (findings, approvals, design parts) are not. */
const refsOf = (text) => uniq(String(text ?? '').match(/\b[A-Z]{1,5}-\d{1,5}\b/g) ?? []).filter((x) => !/^(?:SF|F|A|B|D|W|T|E|S|C|API|ADR)-/.test(x));

/**
 * Checks the references of a review result before anything changes, so a wrong ID refuses the whole result: "id" of a
 * finding must name an unresolved or accepted finding this review judges, and "supersedes" and "resolved" must name
 * findings of it. A finding cannot be reported again and replaced or resolved in the same round.
 */
export function checkRoundRefs(d, s, result) {
  const mine = new Map(stageFindings(d).filter((f) => judgedBy(f) === s.id).map((f) => [f.id, f]));
  const errors = []; const seen = new Set(); const replaced = new Set();
  for (const g of result.findings ?? []) {
    if (g.id) { const f = mine.get(g.id); if (!f) errors.push(`${g.id} is not a finding of the ${s.title}`); else if (!isUnresolved(f) && f.status !== 'accepted') errors.push(`${g.id} is ${f.status}, so it cannot be reported again under its ID. Report it as a new finding`); if (seen.has(g.id)) errors.push(`${g.id} is reported twice`); seen.add(g.id); }
    for (const x of g.supersedes ?? []) { if (!mine.has(x)) errors.push(`${x} in "supersedes" is not a finding of the ${s.title}`); if (x !== g.id) replaced.add(x); }
  }
  for (const x of replaced) if (seen.has(x)) errors.push(`${x} is both reported again and superseded`);
  for (const r of result.resolved ?? []) if (!mine.has(r.id)) errors.push(`${r.id} in "resolved" is not a finding of the ${s.title}`); else if (seen.has(r.id)) errors.push(`${r.id} is both reported again and named as resolved`);
  if (errors.length) fail('BAD_RESULT', `The review result names findings it cannot:\n- ${errors.join('\n- ')}`);
}

/**
 * Records one round of a stage review. Every finding is kept with an ID: one that repeats an unresolved finding of this
 * review (by its "id", or by a title of the same meaning) keeps that ID and gets the round in its history. An unresolved
 * finding of this review that the round neither repeats nor names is resolved, with the round as evidence.
 * Returns { round, ids (one per given finding), unresolved, blocking } for the findings this review judges.
 */
export function recordReviewRound(ctx, d, emit, s, result, { target = null } = {}) {
  checkRoundRefs(d, s, result);
  const b = box(d); const at = nowIso(ctx.now()); const round = s.round;
  const candidates = stageFindings(d).filter((f) => judgedBy(f) === s.id && isUnresolved(f));
  const accepted = stageFindings(d).filter((f) => judgedBy(f) === s.id && f.status === 'accepted');
  const matched = new Set(); const ids = []; const byId = new Set(); // byId: findings named by their ID in this round
  // Findings named by their ID come first, so that a second report of the same finding by its title in the same round is
  // seen as the same finding (re-review RS-4), not as a new one, and its round is not counted twice.
  const reported = [...(result.findings ?? [])].sort((a, b) => (b.id ? 1 : 0) - (a.id ? 1 : 0));
  const titles = new Map(stageFindings(d).map((f) => [f.id, f.title])); // the titles as they were before this round
  for (const g of reported) {
    // A report without an ID repeats a finding of this round when that finding was named by its ID and the titles have the
    // same meaning, or when the title is exactly the same. Two findings that only look alike stay two.
    const same = (x) => String(x).trim().toLowerCase() === String(g.title ?? '').trim().toLowerCase();
    const twice = g.id ? (matched.has(g.id) ? b.items[g.id] : null) : [...matched].map((x) => b.items[x]).find((c) => c && [c.title, titles.get(c.id) ?? ''].some((x) => same(x) || (byId.has(c.id) && similar(x, g.title ?? '') >= 0.6)));
    if (twice) {
      const worse = severityOf(ctx, g); if (isUnresolved(twice) && RANK[worse.effective] > RANK[twice.effective]) Object.assign(twice, worse);
      emit('stage-finding.repeated', { summary: `${twice.id} was reported twice in round ${round} of the ${s.title}; counted once${isUnresolved(twice) ? `, as ${twice.effective}` : ''}` });
      continue;
    }
    let f = g.id ? b.items[g.id] : candidates.find((c) => !matched.has(c.id) && similar(c.title, g.title ?? '') >= 0.6);
    if (!f && !g.id) f = accepted.find((c) => !matched.has(c.id) && similar(c.title, g.title ?? '') >= 0.6) ?? null;
    const sev = severityOf(ctx, g); const text = { title: clip(g.title, 300), expected: clip(g.expected ?? '', 1500), actual: clip(g.actual ?? '', 1500), correction: clip(g.correction ?? '', 2000), category: clip(g.category ?? '', 60) };
    if (f?.status === 'accepted') {
      // A finding the user accepted that is reported again (by its ID or by a title of the same meaning) stays accepted,
      // unless it is now worse than what was accepted: a higher effective severity, newly a security finding, or other
      // expected or actual text. Then it is open again, and only a new typed acceptance settles it.
      f.rounds = [...(f.rounds ?? []), { round, at, severity: sev.severity, verdict: result.verdict ?? null }].slice(-50);
      const change = acceptanceChange(f, sev, text);
      if (!change) emit('stage-finding.repeated', { summary: `${f.id} was reported again in round ${round}; the user accepted it in ${f.acceptedIn}` });
      else {
        const was = f.acceptedIn ?? f.resolution?.approval ?? 'an earlier approval';
        Object.assign(f, text, sev, { requirements: refsOf(`${g.title} ${g.expected} ${g.actual}`) });
        setStatus(ctx, f, 'open', `Open again in round ${round} of the ${s.title}: the user accepted it in ${was}, and it is reported again with ${change}. A new typed acceptance is needed`);
        f.reopened = [...(f.reopened ?? []), { at, round, acceptedIn: was, accepted: f.acceptedAs ?? null, change }].slice(-20);
        delete f.acceptedIn; delete f.acceptedAs; f.resolution = null;
        emit('stage-finding.reopened', { summary: `${f.id} (${f.effective}) is open again after round ${round} of the ${s.title}: accepted in ${was}, now reported with ${change}` });
      }
    } else if (f && !matched.has(f.id)) {
      const was = f.status; Object.assign(f, text, sev, { requirements: refsOf(`${g.title} ${g.expected} ${g.actual}`) });
      f.rounds = [...(f.rounds ?? []), { round, at, severity: sev.severity, verdict: result.verdict ?? null }].slice(-50);
      if (was === 'reassess') setStatus(ctx, f, 'open', `Reported again in round ${round} of the ${s.title}`);
      emit('stage-finding.repeated', { summary: `${f.id} (${f.effective}) is still open after round ${round} of the ${s.title}: ${clip(f.title, 120)}` });
    } else {
      b.seq += 1; const id = `SF-${b.seq}`;
      f = { id, stage: target?.id ?? s.reviews ?? s.id, stageTitle: target?.title ?? '', review: s.id, reviewBy: s.id, owner: target?.agent ?? null, ...text, ...sev, requirements: refsOf(`${g.title} ${g.expected} ${g.actual}`), status: 'open', openedAt: at, openedRound: round, rounds: [{ round, at, severity: sev.severity, verdict: result.verdict ?? null }], history: [{ at, status: 'open', note: `Reported in round ${round} of the ${s.title}` }], resolution: null };
      b.items[id] = f;
      emit('stage-finding.opened', { summary: `${id} (${f.effective}${f.escalated ? `, raised from ${f.escalated.from} as a security finding` : ''}) from the ${s.title}, round ${round}: ${clip(f.title, 120)}` });
    }
    matched.add(f.id); ids.push(f.id); if (g.id) byId.add(f.id);
    for (const x of g.supersedes ?? []) { const old = b.items[x]; if (!old || old.id === f.id || !isUnresolved(old)) continue; settle(ctx, old, 'superseded', { how: 'superseded', by: 'reviewer', evidence: `Replaced by ${f.id} in round ${round}: ${clip(f.title, 200)}` }); old.supersededBy = f.id; f.supersedes = uniq([...(f.supersedes ?? []), old.id]); matched.add(old.id); emit('stage-finding.superseded', { summary: `${old.id} is replaced by ${f.id}` }); }
  }
  for (const r of result.resolved ?? []) { const f = b.items[r.id]; if (!f || matched.has(f.id) || !isUnresolved(f)) continue; settle(ctx, f, 'resolved', { how: 'reported-resolved', by: 'reviewer', round, evidence: r.evidence || `Named as corrected in round ${round} of the ${s.title}` }); matched.add(f.id); emit('stage-finding.resolved', { summary: `${f.id} is resolved: the ${s.title} named it corrected in round ${round}` }); }
  for (const f of candidates) if (!matched.has(f.id) && isUnresolved(f)) { settle(ctx, f, 'resolved', { how: 'not-repeated', by: 'reviewer', round, evidence: `Not reported again in round ${round} of the ${s.title}` }); emit('stage-finding.resolved', { summary: `${f.id} is resolved: not reported again in round ${round} of the ${s.title}` }); }
  trim(b);
  const mine = stageFindings(d).filter((f) => judgedBy(f) === s.id);
  return { round, ids, unresolved: mine.filter(isUnresolved), blocking: mine.filter((f) => blockingStageFinding(ctx, f)) };
}
/**
 * What makes a repeat of an accepted finding worse than what the user accepted, as words for its history, or '' when
 * nothing does. A record accepted by an earlier version without acceptedAs is compared with its own fields, which a
 * repeat never changed while it was accepted.
 */
function acceptanceChange(f, sev, text) {
  const was = f.acceptedAs ?? { effective: effectiveSeverity(f), security: !!f.security, expected: f.expected ?? '', actual: f.actual ?? '' };
  const out = [];
  if ((RANK[sev.effective] ?? 0) > (RANK[was.effective] ?? 0)) out.push(`a higher severity (${was.effective} when accepted, ${sev.effective} now)`);
  if (sev.security && !was.security) out.push('security wording or the security category');
  for (const k of ['expected', 'actual']) if (changedText(was[k], text[k])) out.push(`other ${k} text`);
  return out.join(', ');
}
/** Two texts that do not say the same: a new text that is not empty, and not of the same meaning (as titles are matched). */
const changedText = (before, now) => !!String(now ?? '').trim() && normal(String(before ?? '')) !== normal(String(now)) && similar(before ?? '', now) < 0.6;
/** Settled findings beyond the limit are dropped oldest first. Unresolved and accepted ones are never dropped. */
function trim(b) {
  const all = Object.values(b.items); if (all.length <= MAX_LIST) return;
  for (const f of all.filter((x) => !isUnresolved(x) && x.status !== 'accepted').sort((x, y) => num(x.id) - num(y.id)).slice(0, all.length - MAX_LIST)) delete b.items[f.id];
}

/** The status of a review stage from its findings: never "clean" while one is unresolved. Null before its first round. */
export function reviewStatus(ctx, d, s) {
  if (!s?.reviews) return null;
  if (s.status === 'blocked') return 'blocked';
  const mine = stageFindings(d).filter((f) => f.review === s.id || judgedBy(f) === s.id);
  if (mine.some((f) => blockingStageFinding(ctx, f))) return 'changes-requested';
  if (mine.some(isUnresolved)) return 'findings-carried-forward';
  if (s.status !== 'done') return null; // waiting for its next round, with nothing open
  return s.accepted || mine.some((f) => f.status === 'accepted') ? 'accepted-risk' : 'clean';
}

/**
 * Requirements changed. An unresolved finding that names a changed, added or removed requirement, or one raised on the
 * requirements without naming any, is marked "reassess". Nothing is deleted. Returns the IDs marked.
 */
export function markReassess(ctx, d, emit, { added = [], changed = [], removed = [] } = {}) {
  const ids = new Set([...added, ...changed, ...removed]); if (!ids.size) return [];
  const out = [];
  for (const f of unresolvedStageFindings(d)) {
    const hit = (f.requirements ?? []).filter((r) => ids.has(r));
    if (!hit.length && !((f.requirements ?? []).length === 0 && f.stage === 'requirements')) continue;
    f.reassess = { at: nowIso(ctx.now()), requirements: hit, reason: hit.length ? `${hit.join(', ')} changed` : 'The requirements it was raised on changed' };
    setStatus(ctx, f, 'reassess', f.reassess.reason); out.push(f.id);
  }
  if (out.length) emit('stage-finding.reassess', { summary: `${out.length} stage finding(s) to reassess after the requirement change: ${out.join(', ')}` });
  return out;
}

/**
 * Carries unresolved findings forward to a later stage without planning anything again: the stage named, or the next
 * planning stage that is not done. Its packet lists them, and the review of that stage judges them from then on. With
 * every planning stage done, they go along to implementation and are settled by evidence or a typed acceptance.
 */
export function carryStageFindings(ctx, d, emit, ids = [], { to = null } = {}) {
  const list = ids.length ? ids.map((id) => stageFinding(d, id) ?? fail('UNKNOWN_FINDING', `There is no stage finding ${id}.`)) : unresolvedStageFindings(d);
  for (const f of list) if (!isUnresolved(f)) fail('NOT_OPEN', `${f.id} is ${f.status}, so there is nothing to carry forward.`);
  if (!list.length) fail('NOTHING_OPEN', 'No stage finding is open.');
  const stages = Object.values(d.stages ?? {}).sort((a, b) => a.order - b.order);
  const dest = to ? d.stages[to] ?? fail('UNKNOWN_STAGE', `There is no planning stage ${to}.`) : stages.find((x) => !x.reviews && !['done', 'skipped'].includes(x.status)) ?? null;
  if (dest?.reviews) fail('USAGE', 'Carry findings to a stage that writes a document, not to a review.');
  const review = dest ? stages.find((x) => x.reviews === dest.id) ?? stages.find((x) => x.reviews && x.order > dest.order) ?? null : null;
  const at = nowIso(ctx.now());
  for (const f of list) {
    f.owner = dest?.agent ?? 'implementation'; f.carriedTo = dest?.id ?? 'implementation'; f.reviewBy = review?.id ?? null;
    f.carried = [...(f.carried ?? []), { at, to: f.carriedTo, review: f.reviewBy }].slice(-20);
    f.history = [...(f.history ?? []), { at, status: f.status, note: `Carried forward to ${dest?.title ?? 'implementation'}` }].slice(-50);
  }
  emit('stage-finding.carried', { summary: `${list.length} stage finding(s) carried forward to ${dest?.title ?? 'implementation'} without planning again: ${list.map((f) => f.id).join(', ')}` });
  return { to: dest?.id ?? 'implementation', findings: list.map((f) => f.id) };
}

/**
 * Closes a finding that does not block, with evidence. A blocking one is settled only by its review or a typed acceptance.
 * `by` records who closed it: "cli" for "devpilot findings resolve", which the coordinator runs, so it is never taken for
 * the user's own answer.
 */
export function resolveStageFinding(ctx, d, emit, id, { evidence = '', by = 'cli' } = {}) {
  const f = stageFinding(d, id); if (!f) fail('UNKNOWN_FINDING', `There is no stage finding ${id}.`);
  if (!isUnresolved(f)) fail('NOT_OPEN', `${id} is ${f.status} already.`);
  if (!String(evidence).trim()) fail('NO_EVIDENCE', 'Say what shows that it is resolved (--evidence).');
  if (blockingStageFinding(ctx, f)) fail('BLOCKING', `${id} is a blocking ${f.security ? 'security ' : ''}finding. The next round of its review settles it, or you accept it with a typed approval: devpilot findings accept ${id} --reason "..."`);
  settle(ctx, f, 'resolved', { how: 'evidence', by: clip(by, 40), evidence });
  emit('stage-finding.resolved', { summary: `${id} is resolved with evidence: ${clip(evidence, 160)}` });
  return f;
}

// An acceptance is bound to what was shown: a finding whose state, severity or text changed afterwards is asked again.
const versionOf = (f) => (f ? [f.status, f.effective ?? f.severity, f.title, f.expected, f.actual, (f.history ?? []).length] : null);
const bindingOf = (d, ids, extra) => hashOf({ ids, versions: ids.map((id) => versionOf(stageFinding(d, id))), ...extra });
/**
 * Asks the user to accept unresolved stage findings: named ones, or (advance) every unresolved finding of a blocked review
 * so the stages after it can start. Only a typed "approve A-n" answers it (TYPED_ONLY in approvals.mjs).
 */
export function askToAcceptStageFindings(ctx, d, emit, ids = [], { reason = '', stage = null } = {}) {
  const s = stage ? d.stages[stage] : null; if (stage && !s?.reviews) fail('USAGE', 'Only the remaining findings of a review stage can be accepted.');
  const list = s ? stageFindings(d).filter((f) => judgedBy(f) === s.id && isUnresolved(f)) : ids.map((id) => stageFinding(d, id) ?? fail('UNKNOWN_FINDING', `There is no stage finding ${id}.`));
  if (!s && !list.length) fail('USAGE', 'Name the stage findings to accept, for example: devpilot findings accept SF-3 --reason "..."');
  for (const f of list) if (!isUnresolved(f)) fail('NOT_OPEN', `${f.id} is ${f.status}, so there is nothing to accept.`);
  if (!s && !String(reason).trim()) fail('NO_REASON', 'Say why the remaining risk is acceptable (--reason).');
  const found = list.map((f) => f.id); const security = list.some((f) => f.security);
  const review = s?.id ?? uniq(list.map(judgedBy).filter(Boolean))[0] ?? null;
  const binding = bindingOf(d, found, s ? { stage: s.id, round: s.round ?? 0 } : {});
  const details = [...list.slice(0, 20).map((f) => `${f.id} (${effectiveSeverity(f)}${f.security ? ', security' : ''}${f.status === 'reassess' ? ', to reassess' : ''}): ${clip(f.title, 160)}`),
    ...(s ? [`${s.title} is blocked after ${(s.round ?? 0) - (s.roundBase ?? 0)} round(s). Approving lets the stages after it start${found.length ? ' with these findings open as accepted risk' : ' without another round of review'}`] : []),
    ...(reason ? [`Reason: ${clip(reason, 300)}`] : []), 'The findings stay on record as accepted risk. Only your typed answer counts'];
  return requestApproval(ctx, d, emit, { kind: 'accept-stage-findings', title: s ? `Accept the remaining findings of the ${s.title} and go on` : `Accept the risk of ${found.join(', ')}`, details, binding, decision: s ? `stage:${s.id}` : found.join(','), items: { findings: found, stage: s?.id ?? null, advance: !!s, round: s?.round ?? null, security, review, reason: clip(reason, 500) } });
}

/**
 * Applies approved acceptances once: a finding that has not changed since the question becomes accepted. Returns the
 * approvals applied now, so the caller can let a blocked stage go on.
 */
export function applyStageAcceptances(ctx, d, emit) {
  const out = [];
  for (const a of Object.values(d.approvals ?? {})) {
    if (a.kind !== ACCEPT_KIND || a.stageApplied || !['approved', 'rejected'].includes(a.status)) continue;
    a.stageApplied = nowIso(ctx.now()); if (a.status !== 'approved') continue;
    const ids = a.items?.findings ?? []; const s = a.items?.stage ? d.stages?.[a.items.stage] : null;
    const same = bindingOf(d, ids, a.items?.stage ? { stage: a.items.stage, round: s?.round ?? 0 } : {}) === a.binding;
    if (!same) { a.problem = 'The findings changed after the question, so nothing was accepted. Ask again if the risk is still acceptable'; emit('stage-finding.not-accepted', { summary: `${a.id}: ${a.problem}` }); continue; }
    for (const id of ids) { const f = stageFinding(d, id); if (!f || !isUnresolved(f)) continue; settle(ctx, f, 'accepted', { how: 'accepted', by: 'user', approval: a.id, evidence: `Accepted by the user in ${a.id}${a.items?.reason ? `: ${a.items.reason}` : ''}` }); f.acceptedIn = a.id; f.acceptedAs = { approval: a.id, severity: f.severity ?? 'low', effective: effectiveSeverity(f), security: !!f.security, expected: f.expected ?? '', actual: f.actual ?? '' }; }
    emit('stage-finding.accepted', { summary: `${a.id}: the user accepted ${ids.length ? ids.join(', ') : 'going on without another review round'}` });
    out.push(a);
  }
  return out;
}

/**
 * The delivery gate: delivery waits while a blocking stage finding is unresolved. Keeps one blocker for the route, updated
 * when the findings change, and resolves it once nothing blocks. It reads approvals and never applies them: the user's
 * typed acceptances are applied by the engine on its next pass (settleStageFindings), so none is used up here.
 */
export function stageFindingsGate(ctx, route) {
  return ctx.store.transact((d, emit) => {
    const open = openBlockingStageFindings(ctx, d); const mine = openBlockers(d).filter((b) => b.stageFindingsGate && (!route || b.route === route.id));
    if (!open.length) { for (const b of mine) { Object.assign(b, { status: 'resolved', resolution: 'No blocking stage finding is open', closedAt: nowIso(ctx.now()) }); emit('blocker.resolved', { summary: `${b.id} resolved: no blocking stage finding is open` }); } return { ok: true, open: [] }; }
    const ids = open.map((f) => f.id); const remedy = `Let the stage reviews settle them, or accept them with your typed approval: devpilot findings accept ${ids.join(' ')} --reason "..."`;
    const title = clip(`Delivery${route ? ` to ${route.target}` : ''} is held by ${open.length} blocking review finding(s) of planning stages`, 500); const evidence = clip(open.slice(0, 20).map(lineOf).join('\n'), 2000);
    const had = mine.find((x) => (x.route ?? null) === (route?.id ?? null));
    if (had) {
      if (had.title !== title || had.evidence !== evidence) { Object.assign(had, { title, evidence, recommended: remedy, rootCause: title }); had.history = [...(had.history ?? []), { at: nowIso(ctx.now()), event: 'updated', note: `Now held by ${ids.join(', ')}` }].slice(-50); emit('blocker.updated', { summary: `${had.id}: ${title}` }); }
      return { ok: false, open: ids, reasons: [{ code: 'STAGE_FINDINGS', text: `${open.length} blocking stage finding(s) are open: ${ids.join(', ')}`, remedy }] };
    }
    const b = addBlocker(ctx, d, emit, { kind: 'technical', title, source: 'delivery', evidence, recommended: remedy, risks: ['A requirement, design or plan problem that a review found reaches the target branch unresolved'] });
    if (route) b.route = route.id; b.stageFindingsGate = true;
    return { ok: false, open: ids, reasons: [{ code: 'STAGE_FINDINGS', text: `${open.length} blocking stage finding(s) are open: ${ids.join(', ')}`, remedy }] };
  });
}
export const lineOf = (f) => `${f.id} (${effectiveSeverity(f)}${f.security ? ', security' : ''}, ${f.status}${f.stageTitle || f.stage ? `, ${f.stageTitle || f.stage}` : ''}): ${clip(f.title, 200)}`;

/** For the status service, the CLI, the dashboard and the VS Code extension: one view, counted the same everywhere. */
export function stageFindingsView(ctx, d) {
  const all = stageFindings(d); const un = all.filter(isUnresolved); const blocking = un.filter((f) => blockingStageFinding(ctx, f));
  const byStatus = Object.fromEntries(STAGE_FINDING_STATES.map((k) => [k, all.filter((f) => f.status === k).length]));
  const byStage = {}; for (const f of un) byStage[f.stage] = (byStage[f.stage] ?? 0) + 1;
  const reviews = Object.values(d.stages ?? {}).filter((s) => s.reviews).sort((a, b) => a.order - b.order).map((s) => ({ stage: s.id, title: s.title, status: reviewStatus(ctx, d, s), round: s.round ?? s.results?.length ?? 0 }));
  return {
    total: all.length, open: un.length, blocking: blocking.length, security: un.filter((f) => f.security).length, byStatus, byStage, reviews,
    list: un.map((f) => ({ id: f.id, stage: f.stage, stageTitle: f.stageTitle ?? '', review: f.review, severity: f.severity, effective: effectiveSeverity(f), security: !!f.security, blocking: blockingStageFinding(ctx, f), status: f.status, title: clip(f.title, 300), owner: f.owner ?? null, openedRound: f.openedRound ?? null, rounds: (f.rounds ?? []).map((r) => r.round), carriedTo: f.carriedTo ?? null })),
  };
}
/** The status lines of the CLI, from stageFindingsView. Empty when there is nothing to say. */
export function stageFindingsText(v) {
  const lines = []; if (!v) return '';
  const reviewed = v.reviews.filter((r) => r.status); if (reviewed.length) lines.push(`Stage reviews: ${reviewed.map((r) => `${r.title} ${reviewStatusText(r.status)}`).join('; ')}`);
  if (v.open) lines.push(`Stage findings: ${v.open} open, ${v.blocking} blocking${v.security ? `, ${v.security} security` : ''}\n${v.list.slice(0, 12).map((f) => `  ${f.id} (${f.effective}${f.security ? ', security' : ''}${f.blocking ? ', blocking' : ''}${f.status === 'reassess' ? ', to reassess' : ''}) ${f.stageTitle || f.stage}: ${f.title}`).join('\n')}${v.list.length > 12 ? `\n  and ${v.list.length - 12} more: devpilot findings` : ''}`);
  return lines.join('\n');
}
