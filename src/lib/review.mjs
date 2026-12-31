// The five-cycle review engine and the verification gate.
//
// Cycle 1 covers the whole task. Every later cycle covers only what changed since the snapshot that was reviewed last:
//   delta:    something changed. The reviewer sees that change, the findings it addresses and what it affects.
//   expanded: the change touches a sensitive area, so the files that depend on it are included.
//   confirm:  nothing changed. A short independent check with one focus, reusing valid evidence.
//
// Every cycle, in every mode, also carries one review responsibility (see RESPONSIBILITIES and responsibilityOf): R1
// requirements, R2 architecture, R3 security, R4 performance and edge cases, R5 final integration and acceptance. The mode
// decides what is looked at; the responsibility decides how it is judged. A delta review keeps its changed-file scope and
// judges that change through its responsibility.
//
// Finding states: OPEN -> FIXED -> VERIFIED, or FIXED -> REOPENED when the check fails. OPEN -> DISPUTED -> WITHDRAWN or
// REOPENED. OPEN, REOPENED or DISPUTED -> ACCEPTED_RISK with the user's approval. OPEN, REOPENED, FIXED or DISPUTED ->
// SUPERSEDED when a later review reports a finding that replaces it. A superseded finding stays on record and names its
// replacement in supersededBy; the replacement carries the work from then on.
import { clip, fail, findSecrets, matchesAny, nowIso, similar, uniq } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { move } from './lifecycle.mjs';
import { approvalCheck, earlyExitApproved, requestApproval } from './approvals.mjs';
import { currentTree, openTaskCopy } from './workspace.mjs';
import { latestResult, proseOnly, taskSelection } from './testing.mjs';
import { VISUAL_CATEGORY } from './visual.mjs';
import { relatedWork } from './graph.mjs';
import { refsOf } from './artifacts.mjs';

/** The five review responsibilities. Cycle n carries Rn when five or more cycles are configured. */
export const RESPONSIBILITIES = {
  R1: 'requirements and functional correctness: every requirement and acceptance criterion is implemented and behaves correctly',
  R2: 'architecture and code quality: alignment with the design, maintainability, standards, modularity, reuse and dependency boundaries',
  R3: 'security and data integrity: authentication and authorization, input validation, tenant isolation, secrets and database integrity',
  R4: 'performance and edge cases: performance, concurrency, failure handling, edge cases, resource use and scalability',
  R5: 'final integration and acceptance: cross-layer integration, resolved findings, test evidence, every acceptance criterion and delivery readiness',
};
/** The responsibility texts in order. Kept under its old name for readers of earlier versions. */
export const FOCUS = Object.values(RESPONSIBILITIES);
const IDS = Object.keys(RESPONSIBILITIES);
// With fewer than five cycles, R1 stays first and R5 last, and the others are kept in this order of importance: security is
// never dropped, then performance and edge cases, then architecture. A responsibility that has no cycle of its own is merged
// into the kept cycle before it. So 3 cycles are R1 (+R2), R3 (+R4), R5; 4 cycles are R1 (+R2), R3, R4, R5; 2 cycles are
// R1 (+R2, R3, R4), R5. One cycle is a full review that is also final: R1 covering all five.
const KEEP = ['R1', 'R5', 'R3', 'R4', 'R2'];
/**
 * The responsibility of a review cycle: { responsibility, covers, lens }. covers lists every responsibility the cycle is
 * answerable for (its own and the merged ones), lens is their text. Cycles after the configured number (extra cycles before
 * an escalation) repeat the final responsibility. More than five cycles repeat R1 to R4 before the final R5.
 */
export function responsibilityOf(cycle, cycles, { performance = false, special = null } = {}) {
  const n = Math.max(1, cycles | 0); const c = Math.max(1, cycle | 0);
  let own; let covers;
  if (n === 1 && c === 1) { own = 'R1'; covers = [...IDS]; }
  // After the one review of the default, a review follows a correction or is a specialist's: it looks at the change, the
  // findings it addresses and the security of the correction. `special` names the specialist this review is for (each one
  // in turn, specialistsOf), and the responsibilities it covers pick that reviewer (workers.mjs agentFor).
  // With two reviews the same applies to each specialist still needed (AR-6).
  else if (n === 1 || special) { own = 'R5'; covers = special === 'performance' ? ['R1', 'R4', 'R5'] : special === 'visual' ? ['R1', 'R5'] : ['R1', 'R3', 'R5']; }
  // With two reviews the second, last one also covers security, and performance for a task about speed (AR-1).
  else if (c >= n) { own = 'R5'; covers = n === 2 ? ['R3', ...(performance ? ['R4'] : []), 'R5'] : ['R5']; }
  else if (n >= 5) { own = IDS[(c - 1) % 4]; covers = [own]; }
  else {
    const kept = IDS.filter((r) => KEEP.slice(0, n).includes(r)); own = kept[c - 1];
    // The dropped ones that come after this cycle's responsibility and before the next kept one.
    const next = kept[c] ?? 'R6'; covers = IDS.filter((r) => r === own || (!kept.includes(r) && r > own && r < next));
  }
  return { responsibility: own, covers, lens: covers.map((r) => `${r} ${RESPONSIBILITIES[r]}`).join('; ') };
}
const OPEN = new Set(['OPEN', 'REOPENED']);
/** Waiting for an independent check: a fix was made, or the fixer showed that the finding is wrong. */
export const UNCHECKED = new Set(['FIXED', 'DISPUTED']);
/** Still being worked on, so a later finding can take its place. */
export const SUPERSEDABLE = new Set(['OPEN', 'REOPENED', 'FIXED', 'DISPUTED']);

export const findingsOf = (d, item) => Object.values(d.findings).filter((f) => f.item === item.id);
/**
 * Edits another task made in this task's files and has not undone yet (DP-037c): its theirs:<file> findings that are still
 * being worked on. While there are any, this task is not fixed, reviewed, verified or committed, so the edit is never taken
 * into it. Findings the user let through in a resolved foreign-edit blocker are not counted: their content is reviewed as
 * part of this task.
 */
export function foreignEdits(d, item) {
  if (item.workspace) return [];
  const accepted = new Set(Object.values(d.blockers ?? {}).filter((b) => b.item === item.id && b.source === 'foreign-edit' && b.status === 'resolved' && !b.byEngine).flatMap((b) => b.findings ?? []));
  return Object.values(d.findings).filter((f) => f.item !== item.id && String(f.key ?? '').startsWith('theirs:') && SUPERSEDABLE.has(f.status) && !accepted.has(f.id) && (f.owner ? f.owner === item.id : matchesAny(f.file ?? '', item.files ?? [])));
}
/**
 * Failing checks and problems the engine found are corrected, never accepted. The exception is a visual difference that
 * is not must-fix (within three times the threshold of its check): the severity setting decides about it, and the user
 * may accept its risk.
 */
export const correctedOnly = (f) => ['test', 'engine'].includes(f.source) && !(f.category === VISUAL_CATEGORY && !f.must);
/** Failing checks, problems the engine found and unmet criteria always block, whatever the severity setting says. */
export const isBlocking = (ctx, f) => correctedOnly(f) || !!f.must || ctx.config.review.blocking.includes(f.severity);
export const openBlocking = (ctx, d, item) => findingsOf(d, item).filter((f) => OPEN.has(f.status) && isBlocking(ctx, f));
export const reviewsOf = (d, item) => Object.values(d.reviews).filter((r) => r.item === item.id && r.round === (item.round ?? 0)).sort((a, b) => a.cycle - b.cycle);

/** Changed files in a sensitive area. Tests and documents about such an area are not the area itself. */
/**
 * A task whose own words are about speed, load, resources or concurrency gets a performance reviewer for its performance
 * and edge-case cycle. "index" counts as the index of a database, except where the words say that it is a file, a module
 * or a page.
 */
export const aboutPerformance = (item) => /\b(?:performance|latency|throughput|scalab\w*|scal(?:e|ing) to|memory|cpu|slow\w*|faster|response times?|load times?|under load|caching|cache[ds]?|n\+1|pagination|indexes|(?<![/\\])index(?!\.\w|[ -](?:modules?|pages?|files?|routes?|views?|screens?|components?|templates?|barrels?|scripts?|exports?|entry|entries)\b(?! by\b))|timeouts?|concurren\w*|race conditions?|deadlocks?|parallel\w*)\b/i
  .test([item.title, item.objective, item.description, ...(item.acceptance ?? []).map((a) => a.text)].filter(Boolean).join(' '));
/**
 * The specialist reviews the standard cycles gave a task, which the default of one review keeps (AR-3): security for a
 * high-risk task or a change to a sensitive area, performance for a task about speed, the visual review for a task that
 * builds approved screens. Accessibility reviews come only with three or more reviews (review.minReviews), as configuration.md says.
 */
export function specialistsOf(ctx, d, item) {
  return [
    ...(item.risk === 'high' || sensitiveFiles(ctx, d.snapshots?.[item.snapshot]?.files ?? []).length > 0 ? ['security'] : []),
    ...(aboutPerformance(item) ? ['performance'] : []),
    ...(refsOf(d.items, item).screens?.length ? ['visual'] : []),
  ];
}
const SPECIALIST_AGENT = { 'security-reviewer': 'security', 'performance-reviewer': 'performance', 'visual-qa': 'visual' };
const VISUAL_FILES = /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte)$/i;
/**
 * The specialists that still have to review the task, in the order security, performance, visual (AR-5). Worked out from
 * the recorded reviews, never from the review number: a specialist is needed until its last review of the task passed,
 * and again when a finding it reported was corrected after that, or when a later change touches its area (sensitive files
 * for security, interface files for the visual review). A correction outside its area does not call it again.
 */
export function specialistsLeft(ctx, d, item) {
  const wanted = specialistsOf(ctx, d, item); if (!wanted.length) return [];
  const done = reviewsOf(d, item); const snap = d.snapshots?.[item.snapshot];
  const by = (r) => SPECIALIST_AGENT[r.agent ?? d.workers?.[r.worker]?.agent] ?? null;
  return wanted.filter((who) => {
    const mine = done.filter((r) => by(r) === who); const last = mine.at(-1);
    if (!last || last.verdict !== 'pass') return true;
    // A finding that does not block stays open by design, so it does not call the specialist again (AR-7).
    const workers = new Set(mine.map((r) => r.worker));
    if (findingsOf(d, item).some((f) => workers.has(f.worker) && ((OPEN.has(f.status) && isBlocking(ctx, f)) || UNCHECKED.has(f.status) || (f.verification?.cycle ?? 0) > last.cycle))) return true;
    const then = d.snapshots?.[last.snapshot];
    if (!snap || !then || then.tree === snap.tree) return false;
    if (who === 'performance') return false;
    const files = then.base === snap.base ? ctx.git.changedBetween(then.commit, snap.commit) : (snap.files ?? []);
    return who === 'security' ? sensitiveFiles(ctx, files).length > 0 : files.some((x) => VISUAL_FILES.test(x));
  });
}
/**
 * The independent reviews a task needs before it is verified. With three or more (review.minReviews) that number. Below
 * three, the minimum and every specialist still needed: the reviews done, then one for each specialist left, or one for a
 * correction not reviewed yet.
 */
export function reviewsNeeded(ctx, d, item) {
  if (item.inclusion) return 1; // commits DevPilot did not make get one independent review of exactly their content (T11-a)
  const min = ctx.config.review.minReviews; if (min >= 3) return min;
  const left = specialistsLeft(ctx, d, item).length; const done = item.cycle ?? 0;
  if (!done) return Math.max(min, 1 + left);
  const last = reviewsOf(d, item).at(-1); const fresh = !!last && last.snapshot === item.snapshot && last.verdict === 'pass';
  return Math.max(min, done + (left || (fresh ? 0 : 1)));
}
const reviewsText = (n) => (n > 1 ? ` (at least ${n})` : '');
export const sensitiveFiles = (ctx, files) => files.filter((f) => matchesAny(f, ctx.config.review.expandOn, { nocase: true }) && !/\.(?:md|mdx|rst|txt|adoc)$/i.test(f) && !/(^|\/)(?:tests?|__tests__)\/|[._-](?:test|spec)\.[\w]+$|(^|\/)test_[^/]*\.py$/i.test(f));

export function addFinding(ctx, d, emit, item, f) {
  // A reviewer who reports a risk the user accepted again does not start the fixing over.
  if ((f.source ?? 'review') === 'review') { const same = findingsOf(d, item).find((x) => x.status === 'ACCEPTED_RISK' && (x.file ?? '') === (f.file ?? '') && similar(x.title, f.title ?? '') >= 0.6); if (same) { emit('finding.repeated', { item: item.id, summary: `${same.id} was reported again; the user accepted it` }); return same; } }
  const n = (d.meta.findingSeq ?? 0) + 1;
  d.meta.findingSeq = n;
  const rec = { id: `F-${n}`, item: item.id, cycle: item.cycle, source: 'review', file: '', line: 0, category: '', requirement: '', correction: '', tests: [], ...f, status: 'OPEN', attempts: 0, openedIn: item.snapshot, openedAt: nowIso(ctx.now()), history: [{ at: nowIso(ctx.now()), status: 'OPEN' }] };
  d.findings[rec.id] = rec;
  emit('finding.opened', { item: item.id, summary: `${rec.id} (${rec.severity}): ${clip(rec.title, 140)}` });
  return rec;
}
export function setFinding(ctx, f, status, note = '') {
  // A replaced finding is closed for good. Its replacement carries the work.
  if (f.status === status || f.status === 'SUPERSEDED') return;
  f.status = status;
  f.history.push({ at: nowIso(ctx.now()), status, ...(note ? { note: clip(note, 500) } : {}) });
}

/**
 * The user may accept the remaining risk of a review finding, with a reason. A failing check, a problem found by the engine
 * and an unmet acceptance criterion are corrected instead: accepting them would make the verification meaningless.
 */
export function askToAcceptRisk(ctx, d, emit, id, reason) {
  const f = d.findings[id]; if (!f) fail('UNKNOWN_FINDING', `There is no finding ${id}.`);
  if (!OPEN.has(f.status) && f.status !== 'DISPUTED') fail('NOT_OPEN', `${id} is ${f.status.toLowerCase()}, so there is no risk to accept.`);
  if (correctedOnly(f) || f.must || f.requirement) fail('MUST_BE_FIXED', `${id} is a failing check, a problem of the change itself or an unmet criterion. It has to be corrected.`);
  if (!String(reason ?? '').trim()) fail('NO_REASON', 'Say why the remaining risk is acceptable (--reason).');
  return requestApproval(ctx, d, emit, { kind: 'accept-risk', title: `Accept the remaining risk of ${id}: ${clip(f.title, 120)}`, item: f.item, decision: id, binding: `${id}:${f.history.length}`, details: [`Severity ${f.severity}. ${clip(f.actual || f.title, 200)}`, `Reason: ${clip(reason, 300)}`, 'The finding stays on record as accepted risk, and the task can be verified without its correction'] });
}
/** Applied once the user approved. Only a finding that has not changed since the question is accepted. */
export function acceptRisk(ctx, d, emit, a) {
  const f = d.findings[a.decision]; if (!f || `${f.id}:${f.history.length}` !== a.binding || !(OPEN.has(f.status) || f.status === 'DISPUTED')) { a.problem = `${a.decision} changed after the question, so nothing was accepted. Ask again if the risk is still acceptable`; emit('finding.not-accepted', { item: f?.item, summary: `${a.id}: ${a.problem}` }); return false; }
  setFinding(ctx, f, 'ACCEPTED_RISK', `Accepted by the user in ${a.id}`); f.acceptedIn = a.id;
  emit('finding.accepted', { item: f.item, summary: `${f.id}: the user accepted the remaining risk (${a.id})` });
  return true;
}

/** Close a finding because a later one replaces it. Both stay on record and point to each other. */
export function supersede(ctx, d, emit, f, by) {
  if (!SUPERSEDABLE.has(f.status)) fail('NOT_OPEN', `${f.id} is ${f.status.toLowerCase()}, so there is nothing to replace.`);
  setFinding(ctx, f, 'SUPERSEDED', `Replaced by ${by.id}`); f.supersededBy = by.id; by.supersedes = uniq([...(by.supersedes ?? []), f.id]);
  emit('finding.superseded', { item: f.item, summary: `${f.id} is replaced by ${by.id}: ${clip(by.title, 120)}` });
}

/**
 * Which earlier findings the new ones of a review replace, as a map from the old ID to the index of the new finding.
 * Checked before anything changes, so a wrong claim refuses the whole result.
 */
function replacements(ctx, d, item, findings) {
  const out = new Map(); const mine = new Map(findingsOf(d, item).map((f) => [f.id, f]));
  findings.forEach((n, i) => {
    for (const id of n.supersedes ?? []) {
      const f = mine.get(id);
      if (!f) fail('BAD_RESULT', `${id} is not a finding of ${item.id}, so it cannot be replaced.`);
      if (!SUPERSEDABLE.has(f.status)) fail('BAD_RESULT', `${id} is ${f.status.toLowerCase()}, so there is nothing to replace.`);
      // A failing check or a problem the engine found closes when the check passes, not because a reviewer says so.
      if (f.source !== 'review') fail('BAD_RESULT', `${id} comes from a check or the engine. It closes when the problem is gone, not by a new finding.`);
      if (isBlocking(ctx, f) && !isBlocking(ctx, n)) fail('BAD_RESULT', `${id} blocks the task, so the finding that replaces it must block it too.`);
      if (out.has(id)) fail('BAD_RESULT', `${id} is replaced by more than one finding.`);
      out.set(id, i);
    }
  });
  return out;
}

/**
 * What the next review has to look at. Calculated from snapshots, never from what an agent says it changed.
 * responsibility, covers and lens say how it is judged (every mode). focus keeps its earlier meaning for the packet: the
 * single thing a confirmation checks, or what the final standard cycle confirms; null otherwise.
 * securitySensitive: the task is high risk or its changed files touch a sensitive area, so a security cycle needs the
 * security reviewer.
 */
export function reviewScope(ctx, d, item) {
  const snap = d.snapshots[item.snapshot];
  const cycle = item.cycle + 1; const cycles = ctx.config.review.minReviews; const needed = reviewsNeeded(ctx, d, item);
  const done = reviewsOf(d, item); const last = done.at(-1);
  const pending = findingsOf(d, item).filter((f) => UNCHECKED.has(f.status));
  const special = cycles < 3 && cycle > 1 ? (specialistsLeft(ctx, d, item)[0] ?? null) : null;
  const r = responsibilityOf(cycle, cycles, { performance: aboutPerformance(item), special }); const final = cycle >= needed ? r.lens : null;
  const securitySensitive = item.risk === 'high' || sensitiveFiles(ctx, snap.files ?? []).length > 0;
  const lens = { ...r, securitySensitive };
  if (!last) return { cycle, mode: 'full', from: item.base, to: snap.commit, files: snap.files, pending, focus: null, ...lens };
  const prev = d.snapshots[last.snapshot];
  if (prev.tree === snap.tree) return { cycle, mode: 'confirm', from: prev.commit, to: snap.commit, files: [], pending, focus: r.lens, ...lens };
  // related: other tasks the dependency graph says the change may affect. It adds to the scope and never replaces files.
  if (prev.base !== snap.base) return { cycle, mode: 'expanded', from: snap.base, to: snap.commit, files: snap.files, pending, sensitive: [], moved: true, focus: final, ...lens, related: relatedWork(ctx, d, item, snap.files ?? []) };
  const files = ctx.git.changedBetween(prev.commit, snap.commit);
  const sensitive = sensitiveFiles(ctx, files);
  // A change the graph cannot map widens the review: an unknown mapping is never read as "nothing else affected".
  const related = relatedWork(ctx, d, item, files); const unmapped = related.scope !== 'exact' ? (related.widened ?? []).map((w) => `${w.input}: ${w.why}`).slice(0, 5) : [];
  return { cycle, mode: sensitive.length || item.risk === 'high' || unmapped.length ? 'expanded' : 'delta', from: prev.commit, to: snap.commit, files, pending, sensitive, focus: final, ...lens, securitySensitive: securitySensitive || sensitive.length > 0, related, ...(unmapped.length ? { unmapped } : {}) };
}

/** Record a finished review. Incomplete or inconsistent results are refused, so the cycle has to be done properly. */
export function recordReview(ctx, d, emit, item, worker, result, { runtime, agentId }) {
  const errors = validate(loadSchema('review-result'), result);
  if (errors.length) fail('BAD_RESULT', `The review result is not valid:\n- ${errors.join('\n- ')}`);
  if (item.verification !== 'review') fail('NOT_IN_REVIEW', `${item.id} is not waiting for a review.`);
  if (worker.cycle !== item.cycle + 1) fail('STALE_REVIEW', `${worker.id} belongs to cycle ${worker.cycle}, but ${item.id} is on cycle ${item.cycle + 1}.`);
  if (worker.snapshot !== item.snapshot) fail('STALE_REVIEW', `${item.id} changed while ${worker.id} was reviewing it.`);
  if (ctx.config.review.requireRuntimeEvidence && !runtime) fail('NO_RUNTIME_EVIDENCE', 'A review counts only when Claude Code reports that the reviewer finished. It cannot be entered by hand.');
  const authors = Object.values(d.workers).filter((w) => w.item === item.id && ['builder', 'fixer'].includes(w.role) && w.agentId).map((w) => w.agentId);
  if (agentId && authors.includes(agentId)) fail('NOT_INDEPENDENT', 'The agent that wrote this code cannot review it.');

  const scope = reviewScope(ctx, d, item);
  const twice = (list) => list.filter((x, i) => list.indexOf(x) !== i); const double = [...twice(result.acceptance.map((a) => a.id)), ...twice((result.verified ?? []).map((v) => v.finding))];
  if (double.length) fail('BAD_RESULT', `Give one answer for each ID. Answered more than once: ${[...new Set(double)].join(', ')}.`);
  const known = new Set(item.acceptance.map((a) => a.id));
  const answered = new Map(result.acceptance.filter((a) => known.has(a.id)).map((a) => [a.id, a]));
  const final = scope.cycle >= reviewsNeeded(ctx, d, item) || earlyExitApproved(ctx, d);
  if (scope.mode === 'full' || final) {
    const missing = [...known].filter((k) => !answered.has(k));
    if (missing.length) fail('INCOMPLETE_REVIEW', `This cycle must report on every acceptance criterion. Missing: ${missing.join(', ')}.`);
  }
  const checked = new Map((result.verified ?? []).map((v) => [v.finding, v]));
  const replaced = replacements(ctx, d, item, result.findings);
  const both = scope.pending.filter((f) => checked.has(f.id) && replaced.has(f.id));
  if (both.length) fail('BAD_RESULT', `A fix is either checked or replaced by a new finding, not both: ${both.map((f) => f.id).join(', ')}.`);
  // A fix that a new finding replaces needs no separate answer.
  const pending = scope.pending.filter((f) => !replaced.has(f.id));
  const unanswered = pending.filter((f) => !checked.has(f.id));
  if (unanswered.length) fail('INCOMPLETE_REVIEW', `Every fixed finding must be checked individually. Missing: ${unanswered.map((f) => f.id).join(', ')}.`);
  const wrong = pending.filter((f) => checked.get(f.id).result === 'withdrawn' && f.status !== 'DISPUTED');
  if (wrong.length) fail('BAD_RESULT', `Only a disputed finding can be withdrawn. Say "verified" or "reopened" for: ${wrong.map((f) => f.id).join(', ')}.`);
  // A focused cycle may leave a criterion unanswered. The last answer stands then, and the final cycle asks for all of them.
  if (scope.mode !== 'full' && !final) for (const [k, a] of answered) if (['NOT_VERIFIED', 'BLOCKED'].includes(a.result)) answered.delete(k);
  const blockingNew = result.findings.filter((f) => isBlocking(ctx, f));
  const notMet = [...answered.values()].filter((a) => a.result !== 'MET');
  const reopened = pending.filter((f) => checked.get(f.id).result === 'reopened');
  if (result.verdict === 'changes_requested' && !result.findings.length && !reopened.length && !notMet.length) fail('INCOMPLETE_REVIEW', 'Changes were requested without a finding that says what is wrong.');

  item.cycle = scope.cycle;
  const at = nowIso(ctx.now());
  for (const f of pending) {
    const v = checked.get(f.id);
    setFinding(ctx, f, v.result === 'reopened' ? 'REOPENED' : f.status === 'DISPUTED' ? 'WITHDRAWN' : 'VERIFIED', v.evidence);
    // The independent check shows the criterion is met after all, unless this review says something else about it.
    const a = f.status === 'WITHDRAWN' && item.acceptance.find((x) => x.id === f.requirement); if (a && !answered.has(a.id)) Object.assign(a, { result: 'MET', evidence: v.evidence, cycle: scope.cycle });
    f.verification = { cycle: scope.cycle, result: v.result, evidence: v.evidence, worker: worker.id };
  }
  // A finding of a cycle about security, or of the security reviewer, is a security finding whatever its title says.
  const dimension = worker.agent === 'security-reviewer' || scope.responsibility === 'R3' ? 'security' : null;
  // Each finding keeps the responsibility of the cycle that raised it.
  const created = result.findings.map(({ supersedes, ...f }) => addFinding(ctx, d, emit, item, { ...f, ...(dimension && !f.dimension ? { dimension } : {}), cycle: scope.cycle, responsibility: scope.responsibility, worker: worker.id }));
  // Before the criteria are counted, so a criterion that only the replaced finding covered is not left without one.
  for (const [id, i] of replaced) if (d.findings[id] !== created[i]) supersede(ctx, d, emit, d.findings[id], created[i]);
  for (const a of item.acceptance) {
    const r = answered.get(a.id);
    if (!r) continue;
    Object.assign(a, { result: r.result, evidence: r.evidence, cycle: scope.cycle });
    const open = findingsOf(d, item).some((f) => OPEN.has(f.status) && isBlocking(ctx, f) && f.requirement === a.id);
    if (r.result !== 'MET' && !open && !blockingNew.some((f) => f.requirement === a.id)) {
      created.push(addFinding(ctx, d, emit, item, { severity: 'high', must: true, title: `${a.id} is ${r.result.toLowerCase().replace('_', ' ')}`, category: 'requirements', requirement: a.id, expected: a.text, actual: r.evidence, evidence: r.evidence, cycle: scope.cycle, responsibility: scope.responsibility, worker: worker.id }));
    }
  }
  const id = `${item.id}-R${item.round ? `${item.round}.` : ''}${scope.cycle}`;
  const open = openBlocking(ctx, d, item);
  d.reviews[id] = {
    id, item: item.id, round: item.round ?? 0, cycle: scope.cycle, mode: scope.mode, agent: worker.agent ?? null, responsibility: scope.responsibility, covers: scope.covers, focus: scope.lens, snapshot: item.snapshot, from: scope.from, to: scope.to, files: scope.files, worker: worker.id, agentId: agentId ?? null, runtime: !!runtime,
    verdict: open.length ? 'changes_requested' : 'pass', stated: result.verdict, summary: result.summary, findings: created.map((f) => f.id), verified: pending.filter((f) => f.status === 'VERIFIED').map((f) => f.id), reopened: reopened.map((f) => f.id), superseded: [...replaced.keys()],
    packetBytes: worker.packetBytes ?? null, guidanceRev: worker.guidanceRev ?? null, startedAt: worker.startedAt ?? worker.createdAt, at,
  };
  emit('review.finished', { item: item.id, summary: `Review ${scope.cycle}${reviewsText(reviewsNeeded(ctx, d, item))} (${scope.mode}, ${scope.responsibility}): ${open.length ? `${open.length} finding(s) to fix` : 'clean'}` });

  if (open.length) {
    const limit = ctx.config.review.maxRounds;
    if (scope.cycle >= limit) return { next: 'escalate', reason: `${open.length} finding(s) are still open after ${scope.cycle} review cycles`, findings: open.map((f) => f.id) };
    const stuck = open.filter((f) => f.attempts >= ctx.config.review.attemptsPerFinding);
    if (stuck.length) return { next: 'escalate', reason: `${stuck.map((f) => f.id).join(', ')} could not be fixed in ${ctx.config.review.attemptsPerFinding} attempts`, findings: stuck.map((f) => f.id) };
    move(item, 'verification', 'fixing', `review ${scope.cycle}`, ctx.now());
    return { next: 'fix', findings: open.map((f) => f.id) };
  }
  // Clean reviews that still do not finish the task are bounded by the same limit, so a task never reviews without end (AR-7).
  if (!final && scope.cycle >= ctx.config.review.maxRounds) return { next: 'escalate', reason: `${scope.cycle} review cycle${scope.cycle === 1 ? '' : 's'} ran and the task still needs another review`, findings: [], options: ['Allow another review', 'Change the approach or split the task', 'Put the task on hold'] };
  return { next: final ? 'verify' : 'review' };
}

/** The last review was the final one, it was clean and it covered exactly the current content. */
export function readyToVerify(ctx, d, item) {
  if (item.verification !== 'review') return false;
  const last = reviewsOf(d, item).at(-1);
  // Guidance given after the last review's assignment was written: one more review sees it before the task is verified (CG-3).
  if (last && typeof last.guidanceRev === 'number' && last.guidanceRev < (item.guidanceRev ?? 0)) return false;
  return !!last && last.snapshot === item.snapshot && last.verdict === 'pass' && (item.cycle >= reviewsNeeded(ctx, d, item) || earlyExitApproved(ctx, d)) && !findingsOf(d, item).some((f) => UNCHECKED.has(f.status) || (OPEN.has(f.status) && isBlocking(ctx, f)));
}

/** Everything that must be true before a task counts as verified. Returns the reasons it is not, as { code, text }. */
export function verificationProblems(ctx, d, item) {
  const out = []; const add = (code, text) => out.push({ code, text }); const snap = d.snapshots[item.snapshot];
  if (!snap) return [{ code: 'NO_SNAPSHOT', text: 'There is no snapshot of the work' }];
  const done = reviewsOf(d, item);
  const needed = reviewsNeeded(ctx, d, item); if (item.cycle < needed && !earlyExitApproved(ctx, d)) add('CYCLES', `Only ${item.cycle} of the ${needed} required independent reviews are complete`);
  if (done.at(-1)?.snapshot !== item.snapshot) add('UNREVIEWED', 'The latest content has not been reviewed');
  if (ctx.config.review.requireRuntimeEvidence && done.some((r) => !r.runtime)) add('NO_RUNTIME_EVIDENCE', 'A review has no runtime evidence');
  const open = openBlocking(ctx, d, item);
  if (open.length) add('OPEN_FINDINGS', `Findings are still open: ${open.map((f) => f.id).join(', ')}`);
  const waiting = findingsOf(d, item).filter((f) => UNCHECKED.has(f.status));
  if (waiting.length) add('UNCHECKED_FIXES', `Fixes have not been checked: ${waiting.map((f) => f.id).join(', ')}`);
  const unmet = item.acceptance.filter((a) => a.result !== 'MET');
  if (unmet.length) add('ACCEPTANCE', `Acceptance criteria are not met: ${unmet.map((a) => a.id).join(', ')}`);
  if (!approvalCheck(ctx, d)(item)) add('APPROVAL', 'The scope approval does not cover this task any more');
  if (currentTree({ ...ctx, state: d }, item).tree !== snap.tree) add('CHANGED', 'The files changed after the last review');
  const absent = Object.values(d.blockers ?? {}).filter((b) => b.item === item.id && b.source === 'missing-change' && b.status === 'open'); if (absent.length) add('MISSING_CHANGE', `Named as changed, but not in the content: ${uniq(absent.flatMap((b) => b.files ?? [])).join(', ')}`);
  const foreign = foreignEdits(d, item); if (foreign.length) add('FOREIGN', `${uniq(foreign.map((f) => f.file)).join(', ')} hold${foreign.length === 1 ? 's' : ''} an edit by ${uniq(foreign.map((f) => f.item)).join(', ')} that is not undone yet (${foreign.map((f) => f.id).join(', ')})`);
  if (snap.outside.length && !snap.outsideAccepted) add('OUTSIDE', `Files outside the task were changed: ${snap.outside.slice(0, 5).join(', ')}`);
  const secrets = secretsIn(ctx, snap);
  if (secrets.length) add('SECRETS', `Possible secrets were added: ${secrets.map((s) => `${s.kind} in ${s.file}`).join(', ')}`);
  if (snap.files.length || item.tests.length) {
    // In the shared folder the results must be for exactly the content the task is committed with (ext2 ii): HEAD and its files.
    const scopedCtx = { ...ctx, state: d }; const copy = item.workspace || snap.files.length === 0 ? null : openTaskCopy(scopedCtx, item);
    let sel; try { sel = taskSelection(scopedCtx, item, { copy }); } finally { copy?.close(); }
    const invalid = sel.selected.filter((s) => s.action !== 'reuse' && latestResult(d, s.unit, s.fingerprint)?.status !== 'PASSED');
    if (invalid.length) add('TESTS', `Checks have no valid passing result: ${invalid.slice(0, 5).map((s) => s.unit.id).join(', ')}`);
    if (sel.missing.length) add('MISSING_TESTS', `Required tests do not exist: ${sel.missing.join(', ')}`);
    if (!sel.selected.length && item.role !== 'documentation' && !item.inclusion && !proseOnly(snap.files)) add('NO_CHECK', 'No check covers this change');
  }
  return out;
}

export function secretsIn(ctx, snap) {
  return [...ctx.git.added(snap.base, snap.commit)].flatMap(([file, text]) => findSecrets(text).map((s) => ({ file, kind: s.kind })));
}
