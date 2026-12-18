// The five-cycle review engine and the verification gate.
//
// Cycle 1 covers the whole task. Every later cycle covers only what changed since the snapshot that was reviewed last:
//   delta:    something changed. The reviewer sees that change, the findings it addresses and what it affects.
//   expanded: the change touches a sensitive area, so the files that depend on it are included.
//   confirm:  nothing changed. A short independent check with one focus, reusing valid evidence.
//
// Finding states: OPEN -> FIXED -> VERIFIED, or FIXED -> REOPENED when the check fails. OPEN -> DISPUTED -> WITHDRAWN or
// REOPENED. OPEN, REOPENED or DISPUTED -> ACCEPTED_RISK with the user's approval. OPEN, REOPENED, FIXED or DISPUTED ->
// SUPERSEDED when a later review reports a finding that replaces it. A superseded finding stays on record and names its
// replacement in supersededBy; the replacement carries the work from then on.
import { clip, fail, findSecrets, matchesAny, nowIso, similar, uniq } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { move } from './lifecycle.mjs';
import { approvalCheck, earlyExitApproved, requestApproval } from './approvals.mjs';
import { currentTree } from './workspace.mjs';
import { latestResult, taskSelection } from './testing.mjs';

export const FOCUS = ['requirements coverage and correct behaviour', 'security, privacy and permissions', 'error handling, concurrency and regression risk', 'final acceptance of every criterion'];
const OPEN = new Set(['OPEN', 'REOPENED']);
/** Waiting for an independent check: a fix was made, or the fixer showed that the finding is wrong. */
export const UNCHECKED = new Set(['FIXED', 'DISPUTED']);
/** Still being worked on, so a later finding can take its place. */
export const SUPERSEDABLE = new Set(['OPEN', 'REOPENED', 'FIXED', 'DISPUTED']);

export const findingsOf = (d, item) => Object.values(d.findings).filter((f) => f.item === item.id);
/** Failing checks, problems the engine found and unmet criteria always block, whatever the severity setting says. */
export const isBlocking = (ctx, f) => ['test', 'engine'].includes(f.source) || !!f.must || ctx.config.review.blocking.includes(f.severity);
export const openBlocking = (ctx, d, item) => findingsOf(d, item).filter((f) => OPEN.has(f.status) && isBlocking(ctx, f));
export const reviewsOf = (d, item) => Object.values(d.reviews).filter((r) => r.item === item.id && r.round === (item.round ?? 0)).sort((a, b) => a.cycle - b.cycle);

/** Changed files in a sensitive area. Tests and documents about such an area are not the area itself. */
export const sensitiveFiles = (ctx, files) => files.filter((f) => matchesAny(f, ctx.config.review.expandOn) && !/\.(?:md|mdx|rst|txt|adoc)$/i.test(f) && !/(^|\/)(?:tests?|__tests__)\/|[._-](?:test|spec)\.[\w]+$|(^|\/)test_[^/]*\.py$/i.test(f));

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
  if (['test', 'engine'].includes(f.source) || f.must || f.requirement) fail('MUST_BE_FIXED', `${id} is a failing check, a problem of the change itself or an unmet criterion. It has to be corrected.`);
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

/** What the next review has to look at. Calculated from snapshots, never from what an agent says it changed. */
export function reviewScope(ctx, d, item) {
  const snap = d.snapshots[item.snapshot];
  const cycle = item.cycle + 1;
  const done = reviewsOf(d, item); const last = done.at(-1);
  const pending = findingsOf(d, item).filter((f) => UNCHECKED.has(f.status));
  if (!last) return { cycle, mode: 'full', from: item.base, to: snap.commit, files: snap.files, pending, focus: null };
  const prev = d.snapshots[last.snapshot];
  if (prev.tree === snap.tree) return { cycle, mode: 'confirm', from: prev.commit, to: snap.commit, files: [], pending, focus: FOCUS[Math.max(0, cycle - 2) % FOCUS.length] };
  if (prev.base !== snap.base) return { cycle, mode: 'expanded', from: snap.base, to: snap.commit, files: snap.files, pending, sensitive: [], moved: true, focus: cycle >= ctx.config.review.cycles ? FOCUS.at(-1) : null };
  const files = ctx.git.changedBetween(prev.commit, snap.commit);
  const sensitive = sensitiveFiles(ctx, files);
  return { cycle, mode: sensitive.length || item.risk === 'high' ? 'expanded' : 'delta', from: prev.commit, to: snap.commit, files, pending, sensitive, focus: cycle >= ctx.config.review.cycles ? FOCUS.at(-1) : null };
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
  const final = scope.cycle >= ctx.config.review.cycles || earlyExitApproved(ctx, d);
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
  const dimension = worker.agent === 'security-reviewer' || /security/.test(scope.focus ?? '') ? 'security' : null;
  const created = result.findings.map(({ supersedes, ...f }) => addFinding(ctx, d, emit, item, { ...f, ...(dimension && !f.dimension ? { dimension } : {}), cycle: scope.cycle, worker: worker.id }));
  // Before the criteria are counted, so a criterion that only the replaced finding covered is not left without one.
  for (const [id, i] of replaced) if (d.findings[id] !== created[i]) supersede(ctx, d, emit, d.findings[id], created[i]);
  for (const a of item.acceptance) {
    const r = answered.get(a.id);
    if (!r) continue;
    Object.assign(a, { result: r.result, evidence: r.evidence, cycle: scope.cycle });
    const open = findingsOf(d, item).some((f) => OPEN.has(f.status) && isBlocking(ctx, f) && f.requirement === a.id);
    if (r.result !== 'MET' && !open && !blockingNew.some((f) => f.requirement === a.id)) {
      created.push(addFinding(ctx, d, emit, item, { severity: 'high', must: true, title: `${a.id} is ${r.result.toLowerCase().replace('_', ' ')}`, category: 'requirements', requirement: a.id, expected: a.text, actual: r.evidence, evidence: r.evidence, cycle: scope.cycle, worker: worker.id }));
    }
  }
  const id = `${item.id}-R${item.round ? `${item.round}.` : ''}${scope.cycle}`;
  const open = openBlocking(ctx, d, item);
  d.reviews[id] = {
    id, item: item.id, round: item.round ?? 0, cycle: scope.cycle, mode: scope.mode, focus: scope.focus, snapshot: item.snapshot, from: scope.from, to: scope.to, files: scope.files, worker: worker.id, agentId: agentId ?? null, runtime: !!runtime,
    verdict: open.length ? 'changes_requested' : 'pass', stated: result.verdict, summary: result.summary, findings: created.map((f) => f.id), verified: pending.filter((f) => f.status === 'VERIFIED').map((f) => f.id), reopened: reopened.map((f) => f.id), superseded: [...replaced.keys()],
    packetBytes: worker.packetBytes ?? null, startedAt: worker.startedAt ?? worker.createdAt, at,
  };
  emit('review.finished', { item: item.id, summary: `Review ${scope.cycle}/${ctx.config.review.cycles} (${scope.mode}): ${open.length ? `${open.length} finding(s) to fix` : 'clean'}` });

  if (open.length) {
    const limit = ctx.config.review.cycles + ctx.config.review.extraCycles;
    if (scope.cycle >= limit) return { next: 'escalate', reason: `${open.length} finding(s) are still open after ${scope.cycle} review cycles`, findings: open.map((f) => f.id) };
    const stuck = open.filter((f) => f.attempts >= ctx.config.review.attemptsPerFinding);
    if (stuck.length) return { next: 'escalate', reason: `${stuck.map((f) => f.id).join(', ')} could not be fixed in ${ctx.config.review.attemptsPerFinding} attempts`, findings: stuck.map((f) => f.id) };
    move(item, 'verification', 'fixing', `review ${scope.cycle}`, ctx.now());
    return { next: 'fix', findings: open.map((f) => f.id) };
  }
  return { next: final ? 'verify' : 'review' };
}

/** The last review was the final one, it was clean and it covered exactly the current content. */
export function readyToVerify(ctx, d, item) {
  if (item.verification !== 'review') return false;
  const last = reviewsOf(d, item).at(-1);
  return !!last && last.snapshot === item.snapshot && last.verdict === 'pass' && (item.cycle >= ctx.config.review.cycles || earlyExitApproved(ctx, d)) && !findingsOf(d, item).some((f) => UNCHECKED.has(f.status) || (OPEN.has(f.status) && isBlocking(ctx, f)));
}

/** Everything that must be true before a task counts as verified. Returns the reasons it is not, as { code, text }. */
export function verificationProblems(ctx, d, item) {
  const out = []; const add = (code, text) => out.push({ code, text }); const snap = d.snapshots[item.snapshot];
  if (!snap) return [{ code: 'NO_SNAPSHOT', text: 'There is no snapshot of the work' }];
  const done = reviewsOf(d, item);
  if (item.cycle < ctx.config.review.cycles && !earlyExitApproved(ctx, d)) add('CYCLES', `Only ${item.cycle} of ${ctx.config.review.cycles} review cycles are complete`);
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
  if (snap.outside.length && !snap.outsideAccepted) add('OUTSIDE', `Files outside the task were changed: ${snap.outside.slice(0, 5).join(', ')}`);
  const secrets = secretsIn(ctx, snap);
  if (secrets.length) add('SECRETS', `Possible secrets were added: ${secrets.map((s) => `${s.kind} in ${s.file}`).join(', ')}`);
  if (snap.files.length || item.tests.length) {
    const sel = taskSelection({ ...ctx, state: d }, item);
    const invalid = sel.selected.filter((s) => s.action !== 'reuse' && latestResult(d, s.unit, s.fingerprint)?.status !== 'PASSED');
    if (invalid.length) add('TESTS', `Checks have no valid passing result: ${invalid.slice(0, 5).map((s) => s.unit.id).join(', ')}`);
    if (sel.missing.length) add('MISSING_TESTS', `Required tests do not exist: ${sel.missing.join(', ')}`);
    if (!sel.selected.length && item.role !== 'documentation') add('NO_CHECK', 'No check covers this change');
  }
  return out;
}

export function secretsIn(ctx, snap) {
  return [...ctx.git.added(snap.base, snap.commit)].flatMap(([file, text]) => findSecrets(text).map((s) => ({ file, kind: s.kind })));
}
