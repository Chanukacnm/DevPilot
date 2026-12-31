// The engine loop. Everything that does not need a language model happens here: reconciling, testing, verifying,
// committing, delivering and choosing what starts next. advance() is quick and runs in the coordinator's turn.
// run() does the slow parts in one background process and ends as soon as the coordinator has something to start.
import fs from 'node:fs';
import path from 'node:path';
import { clip, DevPilotError, fail, hashOf, nowIso, readJson, toPosix, uniq } from './util.mjs';
import { leaves, scopeHash } from './plan.mjs';
import { heldBy, isVerified, move, openGates } from './lifecycle.mjs';
import { UNCHECKED, acceptRisk, addFinding, findingsOf, foreignEdits, openBlocking, readyToVerify, verificationProblems } from './review.mjs';
import { checkTogether, runChecks, taskSelection } from './testing.mjs';
import { adoptCommit, cleanMerge, commitTask, findUnexpectedCommits, gitLock, heldBlocker, holdTask, parentsOf, rebaseOntoHead, routeTargets, sameContent, targetHolds } from './commit.mjs';
import { closeWorkspace, committedElsewhere, dropDrafts, openTaskCopy, restoreWorkspace, takeSnapshot, taskDir } from './workspace.mjs';
import { addBlocker, applyDecision, askAboutGates, blockedBy, checkDecisions, clearGate, openBlockers, openDecidedGates, pruneBlockers, refreshContradictions, removeGate, repairGates, resolveBlocker, supersedeGateRequests } from './blockers.mjs';
import { approvalCheck, closeRequest, requestApproval, scopeApproval } from './approvals.mjs';
import { ACTIVE, activeWorkers, builderObstacle, candidates, capacity, checkWaitOf, togetherKey, closeStrays, completeWorker, dispatch, parseResult, reapWorkers, recordTests, workerLost } from './workers.mjs';
import { claimCoordinator, hostId, processStart } from './context.mjs';
import { PLANNING_STAGES, afterPlanning, applyRejected, applyStage, designGates, dispatchStages, importConfigured, prepareAnalysis, readyStages, useAnalysis } from './bootstrap.mjs';
import { releaseRestriction, restricted } from './activation.mjs';
import { isCapability, scoped } from './spaces.mjs';
import { checkCombined, containsContent, deliveryDue, deliveryEnabled, deliverOnce } from './delivery.mjs';
import { adoptFinished, syncTeam } from './team.mjs';
import { reconcileCapabilities } from './capabilities.mjs';
import { writeDocuments } from './documents.mjs';
import { progress, runnerAlive } from './report.mjs';
import { desktopNotices } from './notify.mjs';
import { autoRefreshKnowledge } from './knowledge.mjs';
import { overlapIndex } from './graph.mjs';
import { applyBranchAnswer, applyAdoption, noticeBranch, notIn } from './branch-policy.mjs';
import { applyDeliveryConfig } from './delivery-config.mjs';
import { askForFixes } from './ci-failures.mjs';

// The stages that study the project or plan: before one starts, the knowledge is brought up to date. Its packet gets the analysis.
const PLANNING = new Set(PLANNING_STAGES);
export const running = (d) => (d.meta.run?.state ?? 'running') === 'running';
/** A project that was set up but not started waits for /devpilot:start or /devpilot:execute, which run "devpilot next". */
const STARTS = 'the user starts the work with /devpilot:start or /devpilot:execute';

/** Apply answers the user has given. Each is applied once. */
function applyAnswers(ctx, d, emit) {
  for (const a of Object.values(d.approvals)) {
    if (a.applied || !['approved', 'rejected'].includes(a.status)) continue;
    a.applied = nowIso(ctx.now());
    if (a.kind === 'decision') applyDecision(ctx, d, emit, a.decision);
    if (a.kind === 'gate' && a.status === 'approved') { try { clearGate(ctx, d, emit, a.gate, { approval: a.id, evidence: `Approved by the user in ${a.id}` }); } catch (e) { a.problem = e.message; } }
    if (a.kind === 'gate-removal' && a.status === 'approved') { try { removeGate(ctx, d, emit, a); } catch (e) { a.problem = e.message; } }
    if (a.kind === 'release-restriction' && a.status === 'approved') { try { releaseRestriction(ctx, d, emit, a); } catch (e) { a.problem = e.message; } }
    if (a.kind === 'scope' && a.status === 'rejected') applyRejected(ctx, d, emit, a);
    if (a.kind === 'design') applyRejected(ctx, d, emit, a); // an approval is recorded on the design versions, a rejection starts a revision
    if (a.kind === 'commit-task' && d.items[a.item]) d.items[a.item].commitAnswer = { status: a.status, snapshot: a.binding };
    if (a.kind === 'commit') answerInclusion(ctx, d, emit, a); // T11-a: an approval starts checks and a review, never delivery
    if (a.kind === 'amend' && a.status === 'approved' && d.prs[a.item]) d.prs[a.item].amend = a.items;
    if (a.kind === 'isolation') applyBranchAnswer(ctx, d, emit, a); // task worktrees: written into the configuration
    if (a.kind === 'branch-adoption') applyAdoption(ctx, d, emit, a); // T9: checked again, then work continues on the checked-out branch
    if (a.kind === 'delivery-config') { applyDeliveryConfig(ctx, d, emit, a); afterPlanning(ctx, d, emit); } // written into the settings; the scope is asked again only for more than its four values
    if (a.kind === 'accept-risk' && a.status === 'approved' && acceptRisk(ctx, d, emit, a)) {
      const item = d.items[a.item];
      for (const b of openBlockers(d)) if (b.findings.includes(a.decision) && b.findings.every((f) => !['OPEN', 'REOPENED', 'DISPUTED'].includes(d.findings[f]?.status))) resolveBlocker(ctx, d, emit, b.id, { resolution: `The user accepted the remaining risk in ${a.id}`, by: 'user' });
      // Nothing is left to fix: the last review looks at the task once more.
      if (item && item.verification === 'fixing' && !openBlocking(ctx, d, item).length) move(item, 'verification', 'review', `risk accepted in ${a.id}`, ctx.now());
    }
  }
}

// ---- commits DevPilot did not make (T11-a) ---------------------------------------------------------------------------------
// An approval to include such commits starts their checks and one independent review of exactly their content, with no
// builder. Only a pass makes them deliverable. Commits a target already holds, and merges that add nothing, need neither.

function askAboutCommits(ctx, d, emit) {
  if (!ctx.config.delivery.authorized) return;
  const waiting = Object.values(d.commits).filter((c) => c.status === 'unexpected' && !c.asked); if (!waiting.length) return;
  let targets = []; try { targets = routeTargets(ctx); } catch { /* no target can be read: every commit is asked about */ }
  const ask = [];
  // A fixed number of Git commands, however many commits wait (BA-1): which of them exist, which of them the work branch
  // holds, and which of those every route's fetched target holds (IR-5). The work branch is read by name, not as HEAD, so
  // another branch checked out for a moment changes nothing.
  const exists = new Set(ctx.git.lines(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: `${waiting.map((c) => c.sha).join('\n')}\n` }).filter((l) => l.endsWith(' commit')).map((l) => l.split(' ')[0]));
  let holds = { inTarget: new Set(), offWork: new Set() }; try { holds = targetHolds(ctx, d, waiting.map((c) => c.sha).filter((x) => exists.has(x))); } catch { /* asked about */ }
  for (const c of waiting) {
    // A commit the work branch no longer holds is not asked about: it is not delivered from it.
    if (!exists.has(c.sha) || holds.offWork.has(c.sha)) continue;
    // Already in every route's target: no change of this branch, so no question, test run or review of its own. It is
    // decided again for the target of each delivery.
    if (holds.inTarget.has(c.sha)) { Object.assign(c, { status: 'in-target', asked: true }); continue; }
    if (c.merge && cleanMerge(ctx, c)) {
      Object.assign(c, { status: 'included', label: 'clean-merge', asked: true });
      emit('commit.clean-merge', { key: `clean-merge:${c.sha}`, summary: `Merge ${c.sha.slice(0, 10)} adds nothing beyond its parents, so it needs no review of its own. The combined checks still run before delivery` });
      continue;
    }
    ask.push(c);
  }
  // Contiguous commits are asked about together, and one test run and one independent review cover them.
  const groups = [];
  for (const c of ask.sort((a, b) => a.n - b.n)) { const g = groups.at(-1); const prev = g?.at(-1); if (prev && !c.merge && !prev.merge && parentsOf(ctx, c)[0] === prev.sha) g.push(c); else groups.push([c]); }
  for (const group of groups) {
    // Commits whose own checks or review found problems, and that this one may correct, are checked again with it.
    // The walk goes back along first parents down to the targets, with one Git command for the group. Commits that are
    // cleared already lie between them and are stepped over: DevPilot's own verified commits, included commits and clean
    // merges are in the range's content and reviewed or checked already, and commits in the target are no change (IR-4).
    const before = []; const p = group[0].merge ? null : parentsOf(ctx, group[0])[0];
    const failedAt = (c) => c?.status === 'held' && c.label === 'evaluation-failed';
    const clearedAt = (c) => !!c && ((c.item && c.status === 'verified') || c.status === 'included' || c.status === 'in-target');
    const chain = p ? ctx.git.lines(['rev-list', '--first-parent', '-n', '1000', p, ...targets.flat().map((t) => `^${t}`)]) : [];
    for (const x of chain) { const c = d.commits[x]; if (failedAt(c)) before.unshift(c); else if (!clearedAt(c)) break; }
    const g = [...before, ...group]; for (const c of g) c.asked = true;
    const shas = g.map((c) => c.sha); const first = shas[0]; const last = shas.at(-1); const tree = ctx.git.tree(last);
    requestApproval(ctx, d, emit, {
      kind: 'commit', title: shas.length === 1 ? `Include commit ${first.slice(0, 10)} in delivery` : `Include ${shas.length} commits, ${first.slice(0, 10)} to ${last.slice(0, 10)}, in delivery`,
      decision: last, binding: `range:${first}:${last}:${tree}`, items: { shas, first, last, tree },
      details: [...g.slice(0, 20).map((c) => `${c.sha.slice(0, 10)} "${c.subject}"${c.status === 'held' ? ' (held: its earlier checks or review found problems)' : ''}. Files: ${c.files.slice(0, 8).join(', ') || 'none'}`), ...(g.length > 20 ? [`And ${g.length - 20} more`] : []),
        'DevPilot did not make these commits. Approving starts their checks and one independent review of exactly this content; they are delivered only if both pass', 'Reject to leave them out of pull requests. They stay in your branch either way'],
    });
  }
}

/** The answer to an "Include commit" request. It is bound to exactly the commits it lists. */
function answerInclusion(ctx, d, emit, a) {
  const shas = a.items?.shas ?? [a.decision]; const recs = shas.map((s) => d.commits[s]);
  if (a.status !== 'approved') { for (const c of recs) if (c && (c.status === 'unexpected' || c.label === 'evaluation-failed')) Object.assign(c, { status: 'excluded' }); return; }
  const head = ctx.git.head(); const waits = (c) => c && (c.status === 'unexpected' || (c.status === 'held' && c.label === 'evaluation-failed'));
  if (recs.some((c) => !waits(c) || !ctx.git.resolve(c.sha) || !ctx.git.isAncestor(c.sha, head)) || (a.items?.tree && ctx.git.tree(shas.at(-1)) !== a.items.tree)) {
    a.problem = 'The commits changed since the request, or are no longer on the branch, so nothing was started. The commits that are there now are asked about again';
    for (const c of recs) if (c?.status === 'unexpected') c.asked = false;
    return;
  }
  startEvaluation(ctx, d, emit, shas, a.id);
}

/** Checks and one independent review of exactly these commits, as a task with no builder (IN-n). */
function startEvaluation(ctx, d, emit, shas, approval) {
  const first = shas[0]; const last = shas.at(-1); const base = ctx.git.resolve(`${first}^1`); const at = nowIso(ctx.now());
  if (!base) { for (const s of shas) if (d.commits[s]) d.commits[s].problem = 'It is the first commit of the repository, so there is nothing to compare it with'; return null; }
  const n = (d.meta.inclusionSeq ?? 0) + 1; d.meta.inclusionSeq = n; const id = `IN-${n}`; const sid = `${id}-S1`;
  const files = ctx.git.changedBetween(base, last).sort();
  d.snapshots[sid] = { id: sid, item: id, n: 1, base, commit: last, tree: ctx.git.tree(last), files, outside: [], label: 'commits to include', at };
  const listed = shas.map((s) => `${s.slice(0, 10)} "${d.commits[s]?.subject ?? ''}"`);
  const item = {
    id, kind: 'task', parent: null, dependsOn: [], requirements: [], files, planned: files, resources: [], tests: [], gates: [], priority: 'high', risk: 'normal', workstream: 'default', role: 'builder',
    title: clip(shas.length === 1 ? `Check commit ${first.slice(0, 10)} before it is delivered` : `Check commits ${first.slice(0, 10)} to ${last.slice(0, 10)} before they are delivered`, 200),
    objective: clip(`Commits DevPilot did not make, which the user asked to include in delivery in ${approval}: ${listed.join(', ')}.`, 2000),
    description: 'Run the checks on exactly this content and review it independently. Nothing is built or changed here: a problem keeps the commits out of delivery until a correcting commit is checked and reviewed together with them.',
    acceptance: [{ id: 'AC-1', text: 'The checks pass on exactly the content of these commits' }, { id: 'AC-2', text: 'An independent review finds no blocking problem in exactly this content' }],
    impl: 'implemented', verification: 'testing', delivery: 'none', activation: 'not_applicable', hold: null, cycle: 0, base, snapshot: sid,
    inclusion: { approval, shas }, history: [{ at, event: 'created', note: `checks and review of ${shas.length} commit(s), approved in ${approval}` }], createdAt: at, source: `inclusion ${approval}`,
  };
  item.scope = scopeHash(item); d.items[id] = item;
  for (const s of shas) {
    const c = d.commits[s]; const was = c.evaluation && d.items[c.evaluation];
    if (was && was.id !== id && !was.inclusion.replacedBy) {
      was.inclusion.replacedBy = id;
      for (const b of openBlockers(d)) if (b.item === was.id) resolveBlocker(ctx, d, emit, b.id, { resolution: `Checked again together with the correction in ${id}`, by: 'engine' });
      was.hold = { kind: 'deferred', reason: `Replaced by ${id}`, at };
    }
    Object.assign(c, { status: 'evaluating', evaluation: id }); delete c.label;
  }
  emit('inclusion.started', { item: id, summary: `${id}: checks and one independent review of ${shas.length} commit(s) DevPilot did not make start now, as approved in ${approval}. They are delivered only if both pass` });
  return id;
}

/** The end of an evaluation: a pass makes the commits deliverable; a problem keeps them held, with one blocker. */
function finishInclusions(ctx, d, emit) {
  for (const i of Object.values(d.items)) {
    if (!i.inclusion || i.inclusion.replacedBy) continue;
    const recs = i.inclusion.shas.map((s) => d.commits[s]).filter((c) => c?.evaluation === i.id);
    if (isVerified(i) && i.delivery === 'none') {
      for (const c of recs) Object.assign(c, { status: 'included', label: 'reviewed' });
      move(i, 'delivery', 'committed', 'its commits are on the branch', ctx.now()); i.commit = i.inclusion.shas.at(-1);
      emit('inclusion.passed', { item: i.id, summary: `${i.id}: the checks and the independent review passed, so ${recs.length} commit(s) can be delivered` });
    } else if (i.verification === 'fixing' && !i.inclusion.failed) {
      i.inclusion.failed = nowIso(ctx.now());
      for (const c of recs) Object.assign(c, { status: 'held', label: 'evaluation-failed' });
      const open = findingsOf(d, i).filter((f) => ['OPEN', 'REOPENED'].includes(f.status));
      addBlocker(ctx, d, emit, { item: i.id, kind: 'technical', source: 'inclusion', findings: open.map((f) => f.id),
        title: `The checks or the review of ${recs.length === 1 ? `commit ${recs[0].sha.slice(0, 10)}` : `${recs.length} commits`} found ${open.length} problem(s)${open.length ? `: ${clip(open.slice(0, 3).map((f) => f.title).join('; '), 300)}` : ''}. They stay out of delivery`,
        recommended: 'Add a commit that corrects them. DevPilot then asks to include the held commits and the correction together, and checks and reviews them again as one range; earlier results are not reused' });
    }
  }
}

/** Saved state of earlier versions: an approval alone made a commit deliverable there. Done once (T11-a criterion 9). */
function migrateCommits(ctx, d, emit) {
  if (d.meta.t11) return; d.meta.t11 = nowIso(ctx.now()); const touched = [];
  for (const c of Object.values(d.commits)) {
    if (c.item || !['accepted', 'unexpected'].includes(c.status)) continue;
    if (Object.values(c.routes ?? {}).some((r) => r?.status === 'merged')) continue; // merged pull requests are left as they were
    let trailer; try { trailer = ctx.git.text(['show', '-s', '--no-show-signature', '--format=%(trailers:key=DevPilot-Task,valueonly)', c.sha]).trim(); } catch { continue; }
    if (trailer) {
      Object.assign(c, { status: 'held', label: 'needs-review', why: 'lines', migrated: true }); touched.push(c.sha);
      for (const a of Object.values(d.approvals)) if (a.status === 'pending' && a.kind === 'commit' && (a.decision === c.sha || a.items?.shas?.includes(c.sha))) closeRequest(ctx, a, 'superseded', { note: `${c.sha.slice(0, 10)} carries DevPilot lines, so it is held for review` });
      heldBlocker(ctx, d, emit, c.sha);
    } else if (c.status === 'accepted') {
      const a = Object.values(d.approvals).filter((x) => x.kind === 'commit' && x.decision === c.sha && x.status === 'approved').at(-1);
      Object.assign(c, { status: 'unexpected', migrated: true }); touched.push(c.sha); startEvaluation(ctx, d, emit, [c.sha], a?.id ?? 'an earlier approval');
    }
  }
  if (!touched.length) return;
  emit('commit.migrated', { summary: `${touched.length} commit(s) that an earlier version would deliver on an approval alone are checked again: commits with DevPilot lines are held for review, and approved ones are tested and reviewed before delivery` });
  for (const p of Object.values(d.prs)) if (p.state === 'open' && (p.commits ?? []).some((s) => touched.includes(s))) emit('pr.notice', { key: `t11-notice:${p.key}`, summary: `The open pull request ${p.url || p.id} holds commit(s) delivered on an approval alone: ${p.commits.filter((s) => touched.includes(s)).map((s) => s.slice(0, 10)).join(', ')}. They are held or checked again now` });
}

/** When commits are not made automatically, each verified task asks for its commit. A commit the user made is recognized. */
function askToCommit(ctx, d, emit) {
  if (ctx.config.commits.auto || ctx.config.mode === 'advisory') return;
  for (const i of leaves(d.items)) {
    // A task whose content is already in commits DevPilot did not verify for it has nothing left to commit (ownershipWaits).
    if (!isVerified(i) || i.delivery !== 'none' || isCapability(i) || i.commitAnswer?.snapshot === i.snapshot || i.contentIn?.commits?.length) continue;
    const snap = d.snapshots[i.snapshot]; if (!snap) continue;
    // A commit by the user counts as the task's commit only when it changes exactly the reviewed files to exactly the reviewed content.
    const last = snap.files.length && snap.base !== ctx.git.head() ? ctx.git.text(['log', '-n', '1', '--format=%H', 'HEAD', '--', snap.files[0]]) : null;
    const sha = last && ctx.git.resolve(`${last}^`) && !ctx.git.changedBetween(snap.commit, last, snap.files).length && [...new Set(ctx.git.changedBetween(`${last}^`, last))].sort().join('\n') === [...snap.files].sort().join('\n') ? last : null;
    if (sha) { move(i, 'delivery', 'committed', `by the user: ${sha.slice(0, 10)}`, ctx.now()); i.commit = sha; d.commits[sha] = { ...d.commits[sha], sha, item: i.id, snapshot: snap.id, files: snap.files, status: 'verified', at: nowIso(ctx.now()), n: d.commits[sha]?.n ?? Object.keys(d.commits).length + 1 }; for (const a of Object.values(d.approvals)) if (a.status === 'pending' && ((a.kind === 'commit-task' && a.item === i.id) || (a.kind === 'commit' && a.decision === sha))) Object.assign(a, { status: 'superseded', closedAt: nowIso(ctx.now()) }); i.closeCopy = true; emit('commit.adopted', { item: i.id, summary: `${i.id} was committed by the user as ${sha.slice(0, 10)}` }); continue; }
    requestApproval(ctx, d, emit, { kind: 'commit-task', title: `Commit ${i.id}: ${i.title}`, item: i.id, binding: i.snapshot, details: [`Reviewed ${i.cycle} times. Files: ${snap.files.slice(0, 12).join(', ')}${snap.files.length > 12 ? ` and ${snap.files.length - 12} more` : ''}`, 'Tasks that build on it wait for this commit'] });
  }
}

/** Small repairs, so that no task stays in a state that nobody works on. */
/** A task waits for another one only until the files it needs are committed, by that task or by anybody else. */
function endWaits(ctx, d, emit) {
  const waiting = leaves(d.items).filter((i) => i.after?.length && i.afterFiles?.length && i.delivery === 'none'); if (!waiting.length) return;
  let head; try { head = new Set(ctx.git.zlist(['ls-tree', '-r', '-z', '--name-only', 'HEAD']).map(toPosix)); } catch { return; }
  // A tracked file the task needed waits until the change in it is committed too, not only the file (DP-037b).
  const changed = new Set(ctx.git.dirty().map((x) => toPosix(x.file)));
  for (const i of waiting.filter((x) => x.afterFiles.every((f) => head.has(f) && !changed.has(f)) || x.after.every((id) => ['committed', 'merged'].includes(d.items[id]?.delivery)))) { emit('task.waits', { item: i.id, summary: `${i.id} no longer waits: the files it uses are committed` }); i.after = []; i.afterFiles = []; }
}

/**
 * Check waits (DP-037a). A wait ends when no task it waits for still holds files: the checks then run again, and a failure
 * that remains is this task's own finding. Two tasks that wait for each other get one blocker each, and so does a task that
 * waits for one that is on hold, blocked or deferred; those blockers close by themselves when the cause is gone.
 */
/** The commits DevPilot did not make that already hold all of a verified task's content, or [] (ext2 iv). */
function contentInOf(ctx, d, i) {
  const snap = d.snapshots[i.snapshot];
  try {
    if (!snap?.files?.length || ctx.git.head() === snap.base || !containsContent(ctx.git, snap.base, snap.commit, ctx.git.head())) return [];
    return [...new Set(committedElsewhere({ ...ctx, state: d }, i).flatMap((x) => x.commits))];
  } catch { return []; }
}
const WAIT_SOURCES = new Set(['mutual-wait', 'owner-held']);
function ownershipWaits(ctx, d, emit) {
  // A verified task whose whole content is already in commits DevPilot did not make has nothing left to commit (ext2 iv). It
  // is named so, and is not committed; what happens to those commits is decided where they are found.
  for (const i of leaves(d.items).filter((x) => isVerified(x) && x.delivery === 'none' && !x.workspace)) {
    const commits = contentInOf(ctx, d, i); const inside = commits.length > 0;
    // One of them holds exactly the reviewed change: it is the task's commit, whoever made it (T11-a, exactuser).
    const snap = inside ? d.snapshots[i.snapshot] : null;
    const exact = inside && commits.find((sha) => { const c = d.commits[sha]; return (!c || (!c.item && ['unexpected', 'held'].includes(c.status) && c.label !== 'evaluation-failed')) && sameContent(ctx, snap, sha); });
    if (exact) { adoptCommit(ctx, d, emit, i.id, exact, { how: 'its exact reviewed content, in a commit DevPilot had not verified for it' }); continue; }
    // A held commit that holds the content gets its blocker: one that a commit hook changed and that was tested again has none
    // of its own yet, and the task would otherwise wait without a word. A blocker the user already resolved is not raised again.
    if (inside) for (const sha of commits) if (d.commits[sha]?.status === 'held' && !openBlockers(d).some((b) => b.source === 'commit-held' && b.commit === sha)) heldBlocker(ctx, d, emit, sha);
    // The question whether to commit the task ends: nothing of it is left to commit. It is asked again if that changes.
    if (inside) for (const a of Object.values(d.approvals)) if (a.status === 'pending' && a.kind === 'commit-task' && a.item === i.id) closeRequest(ctx, a, 'superseded', { note: `All of ${i.id}'s content is already in ${commits.map((c) => c.slice(0, 10)).join(', ')}; nothing is left to commit` });
    if (inside && i.contentIn?.commits?.join() !== commits.join()) { i.contentIn = { commits, at: nowIso(ctx.now()) }; emit('task.content-in', { item: i.id, commits, summary: `${i.id} is verified, and all of its content is already in ${commits.map((c) => c.slice(0, 10)).join(', ')}, which ${commits.length > 1 ? 'are not commits' : 'is not a commit'} DevPilot verified for it. It is not committed again` }); }
    else if (!inside && i.contentIn) delete i.contentIn;
  }
  // A task whose file holds an edit of a task that is on hold, blocked or deferred would wait for ever: one blocker says so (DP-037c).
  for (const i of leaves(d.items)) {
    const stuck = foreignEdits(d, i).filter((f) => heldBy(d, d.items[f.item]));
    const open = openBlockers(d).find((b) => b.item === i.id && b.source === 'foreign-edit');
    if (stuck.length && !open) addBlocker(ctx, d, emit, { item: i.id, kind: 'technical', source: 'foreign-edit', title: `${stuck.map((f) => f.file).join(', ')} of ${i.id} hold${stuck.length === 1 ? 's' : ''} an edit by ${stuck.map((f) => f.item).join(', ')}, which is held and does not undo it`, options: [`Undo the edit in ${stuck[0].file} yourself, then resolve this; the file is then reviewed as part of ${i.id}`, `Continue ${stuck[0].item}, whose agent undoes it`, `Put ${i.id} on hold too`], recommended: `Undo the edit in ${stuck[0].file} yourself, then resolve this; the file is then reviewed as part of ${i.id}` }).findings = stuck.map((f) => f.id);
    else if (!stuck.length && open && !foreignEdits(d, i).some((f) => (open.findings ?? []).includes(f.id) && heldBy(d, d.items[f.item]))) { resolveQuietly(ctx, d, emit, open, 'The edit is undone, or its task continues'); open.byEngine = true; }
  }
  for (const i of leaves(d.items)) {
    if (!i.checkWait) continue;
    const live = checkWaitOf(d, i);
    if (!live.length) { emit('task.waits', { item: i.id, summary: `${i.id} no longer waits for ${i.checkWait.tasks.join(', ')}; its checks run again` }); delete i.checkWait; continue; }
  }
  // Waits that point at each other, of either kind and through any number of tasks, would last for ever without a word (FO-10).
  const cycles = waitCycles(d); const cycleOf = new Map(cycles.flatMap((c) => c.map((id) => [id, c])));
  for (const c of cycles) {
    const key = togetherKey(d, c); const checking = c.filter((id) => checkWaitOf(d, d.items[id]).some((x) => c.includes(x)));
    // First each task whose check waits runs it once with the files of the others: a failure there is its own finding.
    const ask = checking.filter((id) => d.items[id].checkWait.together?.key !== key);
    for (const id of ask) { const i = d.items[id]; i.checkWait.together = { with: c.filter((x) => x !== id), key, pending: true }; emit('task.waits', { item: id, key: `together:${id}:${key}`, summary: `${c.join(', ')} wait for each other. ${id}'s checks run once more with the files of ${c.filter((x) => x !== id).join(', ')}` }); }
    if (ask.length || checking.some((id) => d.items[id].checkWait.together?.pending)) continue;
    // Waiting only for each other's commits is no stop: such tasks are committed one right after the other (FO-12).
    if (!checking.length) continue;
    // Still waiting after that: the tasks need each other, and the user is told.
    const how = c.map((id) => { const i = d.items[id]; const check = checkWaitOf(d, i).filter((x) => c.includes(x)); const after = isVerified(i) ? (i.after ?? []).filter((x) => c.includes(x)) : []; return [check.length ? `${id}'s checks need the uncommitted files of ${check.join(', ')}` : '', after.length ? `${id} is committed only after ${after.join(', ')}` : ''].filter(Boolean).join(', and '); }).filter(Boolean);
    for (const id of c) {
      const others = c.filter((x) => x !== id); if (openBlockers(d).some((b) => b.item === id && b.source === 'mutual-wait' && (b.tasks ?? []).join() === others.join())) continue;
      addBlocker(ctx, d, emit, { item: id, kind: 'technical', source: 'mutual-wait', title: `${id} and ${others.join(', ')} wait for each other, so none of them goes on: ${clip(how.join('; '), 400)}`, options: [`Combine ${c.join(' and ')} into one task`, `Let one task hold the shared files: devpilot files reassign <file>... --from ${others[0]} --to ${id} --reason "<why>"`, 'Put one of them on hold'], recommended: `Combine ${c.join(' and ')} into one task` }).tasks = others;
    }
  }
  for (const i of leaves(d.items)) {
    if (!i.checkWait) continue;
    for (const id of checkWaitOf(d, i)) {
      const o = d.items[id]; const mutual = cycleOf.get(i.id)?.includes(id); const held = heldBy(d, o);
      const open = (source) => openBlockers(d).some((b) => b.item === i.id && b.source === source && (b.tasks ?? []).includes(id));
      if (!mutual && held && !open('owner-held')) addBlocker(ctx, d, emit, { item: i.id, kind: 'technical', source: 'owner-held', title: `${i.id} waits for ${id}, which is ${String(held.kind).replace('_', ' ')}: ${clip(held.reason ?? '', 160)}. ${id} keeps its files until it is committed or gives them up`, options: [`Continue ${id}`, `Give the files to ${i.id}: devpilot files reassign <file>... --from ${id} --to ${i.id} --reason "<why>"`, `Put ${i.id} on hold too`], recommended: `Continue ${id}` }).tasks = [id];
    }
  }
  for (const b of openBlockers(d).filter((x) => WAIT_SOURCES.has(x.source))) {
    const i = d.items[b.item]; const id = (b.tasks ?? [])[0]; const live = i ? checkWaitOf(d, i) : [];
    // A wait blocker names exactly the tasks of the cycle as it is now; when the cycle changes, a new one says so.
    const still = i && id && (b.source === 'mutual-wait' ? (b.tasks ?? []).join() === (cycleOf.get(i.id) ?? []).filter((x) => x !== i.id).join() : live.includes(id) && !!heldBy(d, d.items[id]));
    if (!still) resolveQuietly(ctx, d, emit, b, b.source === 'mutual-wait' ? (cycleOf.has(i?.id) ? 'The tasks that wait for each other changed' : 'The tasks no longer wait for each other') : `${id} is no longer held, or no longer holds the files`);
  }
}

function heal(ctx, d, emit) {
  for (const b of openBlockers(d)) if (b.dirty) { const now = new Set(ctx.git.dirty().map((x) => x.file)); if (!b.dirty.some((f) => now.has(f))) resolveQuietly(ctx, d, emit, b, 'The files have no uncommitted changes any more'); }
  // Sent back for fixing, but there is nothing to fix: look again instead of starting one fixer after another.
  for (const i of leaves(d.items)) if (i.verification === 'fixing' && !openBlocking(ctx, d, i).length && !activeWorkers(d).some((w) => w.item === i.id)) move(i, 'verification', findingsOf(d, i).some((f) => UNCHECKED.has(f.status)) ? 'review' : 'testing', 'no open finding is left', ctx.now());
}
function resolveQuietly(ctx, d, emit, b, why) {
  Object.assign(b, { status: 'resolved', resolution: why, closedAt: nowIso(ctx.now()) }); const i = d.items[b.item]; if (i?.hold?.blocker === b.id) i.hold = blockedBy(d, i, nowIso(ctx.now())); // another open blocker keeps its hold
  emit('blocker.resolved', { item: b.item, summary: `${b.id} no longer applies` });
}

/**
 * Results that a hook could not hand over, because the state was locked too long or something failed. They were kept in a
 * file, so that the work of the agent is not lost and its ticket does not stay open.
 */
export function applyInbox(ctx) {
  const dir = path.join(ctx.root, '.devpilot', 'inbox'); let n = 0; let files = []; try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return 0; }
  for (const f of files) {
    const file = path.join(dir, f); let e = null; try { e = readJson(file, null); } catch { /* damaged */ }
    if (e && alive(e.pid)) continue; // its hook is still working on it
    if (e?.agentId) {
      const result = parseResult(e.text); let why = 'its result could not be read';
      try { const r = result ? completeWorker(ctx, result.ticket, result, { runtime: true, agentId: e.agentId, applyStage }) : null; why = r?.accepted || r?.final ? null : r?.reason ?? why; } catch (x) { if (x.code === 'LOCKED') return n; why = x.message; }
      if (why) workerLost(ctx, e.agentId, why);
    }
    fs.rmSync(file, { force: true }); n++;
  }
  return n;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** One task's problem stops that task. Only losing the project, the lease or the state lock stops everything. */
function contained(ctx, id, source, e) {
  if (!(e instanceof DevPilotError) || ['FENCED', 'NOT_COORDINATOR', 'LOCKED', 'JOURNAL_CORRUPT', 'BAD_CONFIG', 'NOT_INITIALISED'].includes(e.code)) throw e;
  ctx.store.transact((d, emit) => addBlocker(ctx, d, emit, { item: id, kind: 'technical', title: e.message, source, code: e.code }));
}
/** A deleted working copy is made again from the last recorded content. */
function ensureWorkspace(ctx, item) {
  if (restoreWorkspace(ctx, item)) ctx.store.transact((d, emit) => emit('workspace.restored', { item: item.id, summary: `The working copy of ${item.id} was missing. It was made again from ${item.snapshot}` }));
}

/** Bring the state in line with reality. Cheap, idempotent and safe to run at any time. */
export function reconcile(ctx) {
  const r = ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d);
    d.meta.branch ??= { name: ctx.git.branch(), baseline: ctx.git.head(), lastSeen: ctx.git.head(), hold: null };
    d.meta.branch.name ??= ctx.git.branch();
    migrateCommits(ctx, d, emit); reapWorkers(ctx, d, emit); endWaits(ctx, d, emit); closeStrays(ctx, d, emit); ownershipWaits(ctx, d, emit); applyAnswers(ctx, d, emit); finishInclusions(ctx, d, emit); designGates(ctx, d, emit); repairGates(ctx, d, emit); supersedeGateRequests(ctx, d, emit); refreshContradictions(ctx, d, emit); openDecidedGates(ctx, d, emit); pruneBlockers(ctx, d, emit); heal(ctx, d, emit);
    importConfigured(ctx, d, emit);
    checkDecisions(ctx, d, emit); // decision conflicts that arise during execution get their blocker now, not at the next planning
    findUnexpectedCommits(ctx, d, emit); noticeBranch(ctx, d, emit); askAboutCommits(ctx, d, emit); askToCommit(ctx, d, emit); askForFixes(ctx, d, emit);
    if (ctx.config.mode !== 'advisory') askAboutGates(ctx, d, emit);
    reconcileCapabilities({ ...ctx, state: d }, d, emit);
    if (ctx.config.mode === 'strict') {
      const ok = approvalCheck(ctx, d); const asked = Object.values(d.approvals).filter((a) => a.kind === 'task' && a.status === 'pending').length;
      for (const i of leaves(d.items).filter((x) => !isVerified(x) && x.hold?.kind !== 'deferred' && !isCapability(x) && !ok(x)).slice(0, Math.max(0, 10 - asked))) if (!Object.values(d.approvals).some((a) => a.kind === 'task' && a.item === i.id && a.binding === i.scope)) requestApproval(ctx, d, emit, { kind: 'task', title: `Implement ${i.id}: ${i.title}`, item: i.id, binding: i.scope, details: i.acceptance.map((x) => `${x.id}: ${x.text}`) });
    }
    const mark = progressMark(d); if (d.meta.progressMark !== mark) { d.meta.progressMark = mark; d.meta.lastProgress = nowIso(ctx.now()); }
  });
  // The working copy of a task the user committed is not needed any more.
  for (const i of Object.values(ctx.state.items).filter((x) => x.closeCopy)) {
    let closed = { removed: false }; try { closed = closeWorkspace(ctx, i); } catch { /* kept, as after a commit that could not remove it */ } dropDrafts(ctx, i);
    ctx.store.transact((d) => { const x = d.items[i.id]; if (!x) return; x.closeCopy = false; if (closed.removed) x.workspace = ''; });
  }
  return r;
}

/** Changes only when real work moved on. Status views, heartbeats and repeated events do not count as progress. */
export const progressMark = (d) => hashOf([
  Object.values(d.items).map((i) => [i.id, i.impl, i.verification, i.delivery, i.cycle, i.snapshot, i.hold?.blocker ?? null]), Object.values(d.findings).map((f) => [f.id, f.status]), Object.keys(d.evidence).length,
  Object.keys(d.commits).length, Object.values(d.prs).map((p) => [p.key, p.state]), Object.values(d.stages).map((s) => [s.id, s.status, s.attempts]), Object.values(d.workers).filter((w) => w.status === 'finished' || w.status === 'running').map((w) => [w.id, w.status]), Object.values(d.approvals).map((a) => [a.id, a.status]), openBlockers(d).map((b) => b.id),
]).slice(0, 16);

/** Final gate for tasks whose last review was clean. */
export function settle(ctx) {
  let n = 0;
  for (const it of leaves(ctx.state.items)) {
    if (heldBy(ctx.state, it) || !readyToVerify(ctx, ctx.state, it) || foreignEdits(ctx.state, it).length) continue; // DP-037c: never re-snapshot while another task's edit is in its file
    let s; let problems; try { s = scoped(ctx, it); ensureWorkspace(s, it); problems = verificationProblems(s, ctx.state, it); } catch (e) { contained(ctx, it.id, 'verification', e); continue; }
    const codes = new Set(problems.map((p) => p.code));
    if (codes.has('APPROVAL') && codes.size === 1) continue; // continues when the changed scope is approved
    ctx.store.transact((d, emit) => {
      ctx.assertCoordinator(d); const item = d.items[it.id];
      if (!readyToVerify(ctx, d, item) || item.snapshot !== it.snapshot) return;
      if (!problems.length) { move(item, 'verification', 'verified', '', ctx.now()); emit('task.verified', { item: item.id, summary: `${item.id} is verified after ${item.cycle} reviews` }); n++; return; }
      if (codes.has('CHANGED')) { takeSnapshot(scoped({ ...ctx, state: d }, item), d, item, 'changed after review'); move(item, 'verification', 'testing', 'the files changed after the last review', ctx.now()); return; }
      if (codes.size === 1 && codes.has('TESTS') && (item.retests ?? 0) < 3) { item.retests = (item.retests ?? 0) + 1; move(item, 'verification', 'testing', 'a check needs a current result', ctx.now()); return; }
      addBlocker(ctx, d, emit, { item: item.id, kind: codes.has('SECRETS') ? 'security' : 'technical', title: `${item.id} cannot be verified: ${problems[0].text}`, evidence: problems.map((p) => p.text).join('\n'), source: 'verification', codes: [...codes] });
    });
  }
  return n;
}

/** Commit every verified task. A task that conflicts with newer commits goes back to a fixer with the conflict marked. */
const mayCommit = (ctx, i) => ctx.config.commits.auto || isCapability(i) || (i.commitAnswer?.status === 'approved' && i.commitAnswer.snapshot === i.snapshot);
/**
 * Tasks this one waits for. Tasks that need each other's files are committed one right after the other, but only when
 * every one of them is ready: a commit of one alone would leave the branch with imports that do not resolve. When one of
 * them is refused at its commit, the others of its group wait for it.
 */
const openAfter = (d, x) => (x.after ?? []).filter((id) => d.items[id] && !['committed', 'merged'].includes(d.items[id].delivery));
const reachesTask = (d, from, to, seen = new Set()) => from.id === to.id || (!seen.has(from.id) && (seen.add(from.id), openAfter(d, from).some((id) => reachesTask(d, d.items[id], to, seen))));
/** Two tasks that use each other's files belong to one group. */
const linked = (d, a, b) => a.id !== b.id && reachesTask(d, a, b) && reachesTask(d, b, a);
const waitsFor = (ctx, d, i) => {
  const open = (x) => openAfter(d, x);
  const reaches = (from, to) => reachesTask(d, from, to);
  const ready = (x) => isVerified(x) && x.delivery === 'none' && mayCommit(ctx, x) && !heldBy(d, x) && !openBlockers(d).some((b) => b.item === x.id && b.source === 'commit');
  return open(i).filter((id) => {
    if (!reaches(d.items[id], i)) return true;
    const group = new Set(); const walk = (x) => { if (group.has(x.id) || x.id === i.id) return; group.add(x.id); for (const y of open(x)) if (reaches(d.items[y], i)) walk(d.items[y]); };
    walk(d.items[id]); return [...group].some((g) => !ready(d.items[g]));
  });
};
/** Verified tasks that may be committed now. */
export const toCommit = (ctx, d) => leaves(d.items).filter((i) => isVerified(i) && i.delivery === 'none' && mayCommit(ctx, i) && !heldBy(d, i) && !waitsFor(ctx, d, i).length && !foreignEdits(d, i).length && !i.contentIn && !i.inCommit && !i.inclusion && i.mismatchSnapshot !== i.snapshot);
export function commitVerified(ctx, { quick = false } = {}) {
  const made = []; if (restricted(ctx.state, 'commits')) return made; const wait = quick ? { timeoutMs: 3_000 } : {};
  // With Git busy, a quick pass leaves the commits to the background process, which waits for Git.
  const busy = (e) => { if (!quick || e?.code !== 'LOCKED') return false; ctx.gitBusy = true; return true; };
  for (const it of leaves(ctx.state.items).filter((i) => i.moving)) { try { moveOntoHead(ctx, it.id, null, wait); } catch (e) { if (busy(e)) return made; contained(ctx, it.id, 'commit', e); } } // an earlier run was interrupted here
  // A branch that needs the user's approval holds every task of the project the same way: one refusal per pass is enough.
  const failed = []; let branchHeld = false;
  for (const it of toCommit(ctx, ctx.state).sort((a, b) => (a.history.at(-1).at < b.history.at(-1).at ? -1 : 1))) {
    // When one task of a group could not be committed, the others of the group wait for it too.
    if (failed.some((f) => linked(ctx.state, ctx.state.items[f], ctx.state.items[it.id]))) continue;
    if (branchHeld && !isCapability(it)) continue;
    // Its content may have reached the branch in a commit DevPilot did not make since the last pass: then nothing is committed (FO-2).
    if (!it.workspace && contentInOf(ctx, ctx.state, it).length) { ctx.store.transact((d, emit) => ownershipWaits(ctx, d, emit)); continue; }
    try {
      const sha = commitTask(scoped(ctx, it), it.id, wait); if (sha) made.push({ item: it.id, sha });
      if (openBlockers(ctx.state).some((b) => b.source === 'commit' && b.item === it.id)) ctx.store.transact((d, emit) => { for (const b of openBlockers(d)) if (b.source === 'commit' && b.item === it.id) resolveQuietly(ctx, d, emit, b, 'Committed'); });
    } catch (e) {
      if (!(e instanceof DevPilotError)) throw e;
      if (busy(e)) break;
      failed.push(it.id); if (e.code === 'BRANCH_POLICY' && !isCapability(it)) {
        branchHeld = true; // an earlier refusal may name an approval that was answered since: only the newest one stays open
        ctx.store.transact((d, emit) => { for (const b of openBlockers(d)) if (b.source === 'commit' && b.title !== clip(e.message, 500) && b.title.startsWith(`${b.item} is verified but not committed: `)) resolveQuietly(ctx, d, emit, b, 'Replaced by the newest state of the branch approval'); });
      }
      // A commit that differs from the reviewed content is recorded and holds the task, or the task is verified again (T11-a).
      if (e.code === 'COMMIT_HELD') { ctx.store.transact((d, emit) => { const i = d.items[it.id]; if (e.details?.sha && isVerified(i) && i.delivery === 'none') holdTask(d, emit, i, e.details.sha, e.details.label ?? 'needs-review', ctx.now()); }); continue; }
      if (e.code === 'COMMIT_REVERIFY') continue;
      if (e.code === 'CONFLICT') { try { moveOntoHead(ctx, it.id, e.details, wait); } catch (x) { if (busy(x)) break; contained(ctx, it.id, 'commit', x); } continue; }
      // A commit hook that formats files is normal. What it made is reviewed like any other change, and then committed.
      if (e.code === 'NOT_VERIFIED' || (e.code === 'COMMIT_MISMATCH' && (it.hookRounds ?? 0) < 2)) {
        const why = e.code === 'NOT_VERIFIED' ? 'changed before commit' : 'changed by a commit hook';
        ctx.store.transact((d, emit) => {
          const item = d.items[it.id]; if (!isVerified(item)) return; const before = item.snapshot;
          takeSnapshot(scoped({ ...ctx, state: d }, item), d, item, why);
          if (e.code === 'COMMIT_MISMATCH') {
            item.hookRounds = (item.hookRounds ?? 0) + 1;
            // The task's files do not have what the hook changed: the same commit is not tried again until they change (T11-a).
            if (item.snapshot === before) { item.mismatchSnapshot = item.snapshot; addBlocker(ctx, d, emit, { item: it.id, kind: 'technical', source: 'commit', code: 'COMMIT_MISMATCH', title: `${it.id} was not committed: a commit hook changed its commit, and the task's files do not have that change. Nothing was committed or undone`, recommended: 'Keep commit hooks from changing commits, or make the same change in the task files. The commit is not tried again until the files change' }); return; }
          }
          move(item, 'verification', 'testing', why, ctx.now());
        });
        continue;
      }
      if (['SECRETS', 'IDENTITY'].includes(e.code)) ctx.store.transact((d, emit) => addBlocker(ctx, d, emit, { item: it.id, kind: 'security', title: e.message, source: 'commit' })); else contained(ctx, it.id, 'commit', e);
    }
  }
  return made;
}

/** Move a task onto the newest commit. The intention is saved first, so an interruption is finished and not repeated. */
function moveOntoHead(ctx, id, to = null, { timeoutMs } = {}) {
  gitLock(ctx, () => {
    const it = ctx.state.items[id]; const s = scoped(ctx, it);
    if (!it.moving) {
      if (!to || !isVerified(it) || it.delivery !== 'none' || s.git.head() !== to.head) return; // somebody else was faster: look again in the next pass
      ctx.store.transact((d) => { ctx.assertCoordinator(d); d.items[id].moving = to; });
    }
    const moved = rebaseOntoHead(s, it, it.moving ?? to);
    ctx.store.transact((d, emit) => {
      ctx.assertCoordinator(d); const item = d.items[id]; item.base = moved.base; item.conflictPatch = moved.patch; item.moving = null; if (!isVerified(item)) return;
      move(item, 'verification', 'testing', 'conflict with newer commits', ctx.now());
      takeSnapshot(scoped({ ...ctx, state: d }, item), d, item, 'moved onto newer commits, with conflicts');
      addFinding(ctx, d, emit, item, { severity: 'high', source: 'engine', category: 'conflict', title: `Conflict with newer commits in ${moved.files.join(', ')}`, expected: 'Both changes work together and no conflict markers remain', actual: 'The same lines were changed by another task', evidence: `Earlier version: ${moved.patch}`, file: moved.files[0] });
      move(item, 'verification', 'fixing', 'conflict', ctx.now());
    });
  }, { timeoutMs });
}

/** Commits that were combined with newer ones: each task was right alone, so the branch is checked once with both. */
const toCombine = (d) => leaves(d.items).filter((i) => i.combined && i.commit && !isCapability(i));
const brokenBranch = (ctx, d) => openBlockers(d).filter((b) => b.source === 'combined' && b.head !== ctx.git.head());
export async function checkBranch(ctx) {
  const d0 = ctx.state; const list = toCombine(d0); const open = brokenBranch(ctx, d0); if (!list.length && !open.length) return false;
  const head = ctx.git.head(); const from = [...list.map((i) => d0.snapshots[i.snapshot].base), ...open.map((b) => b.base)].reduce((a, b) => (ctx.git.isAncestor(a, b) ? a : b));
  let r; try { r = await checkCombined(ctx, { base: from, head, purpose: 'branch', scope: 'affected' }); } catch (e) { contained(ctx, (list.at(-1) ?? { id: open[0].item }).id, 'combined', e); r = null; }
  ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d); for (const i of list) d.items[i.id].combined = null; if (!r) { for (const b of open) d.blockers[b.id].head = head; return; }
    if (!r.failed.length) { for (const b of open) resolveQuietly(ctx, d, emit, d.blockers[b.id], 'The checks pass on the branch now'); return; }
    const names = r.failed.map((f) => f.unit).slice(0, 5).join(', '); const b = open.length ? d.blockers[open[0].id] : addBlocker(ctx, d, emit, { item: list.at(-1).id, kind: 'technical', title: `The tasks work alone, but together these checks fail on the branch: ${names}`, evidence: r.failed.map((f) => `${f.unit}: .devpilot/evidence/${f.evidence}.log`).join('\n'), source: 'combined', recommended: 'Add a task that corrects it. The checks run again with its commit' });
    b.head = head; b.base = from;
  });
  return true;
}

/**
 * Without pull requests nothing would run all checks on the committed result. Test selection cannot see every way a test
 * uses a file, so when the work is quiet every check must hold once on the branch as it is: a result made in a check copy is
 * reused while what the analysis found for it is unchanged, unless tests.deliveryEvidence is "tree" (selectChecks).
 */
/** Names of the failing tests in a check's saved output, in the forms common runners print. Empty when none is recognised. */
export function failingTests(ctx, f) {
  let text = ''; try { text = f.evidence ? fs.readFileSync(path.join(ctx.root, '.devpilot', 'evidence', `${f.evidence}.log`), 'utf8') : ''; } catch { /* no output kept */ }
  const names = new Set();
  // Only the name counts, not the message after it: a time or a path in a message changes from run to run.
  for (const m of text.matchAll(/^\s*(?:not ok \d+ - |✖ |● |FAILED |FAIL: |--- FAIL: |\[FAIL\] |\d+\) )(.+?)\s*(?:\(\d[\d.]*m?s\))?\s*$/gmu)) {
    const name = m[1].trim().replace(/^(\S+::\S+)\s+-\s.*$/, '$1').replace(/:$/, '');
    if (!/^(?:failing tests:?|tests?\b.*\bfailed\b)$/i.test(name)) names.add(name.slice(0, 200));
  }
  // A check that names no test, such as a linter or a build: its output lines stand for it, without numbers and paths of
  // temporary folders, so that a moved line or another run does not count as a new failure but a new message does.
  if (!names.size) for (const l of text.split(/\r?\n/)) if (l.trim()) names.add(`output: ${l.replace(/[A-Za-z]:[\\/][^\s:'"]*|\/tmp\/[^\s:'"]*/g, '<path>').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  return [...names].sort().slice(0, 300);
}

/** The commits of the project's own tasks. Those of generated skills and agents are in a repository of their own. */
const taskCommits = (d) => uniq(leaves(d.items).filter((i) => !isCapability(i)).map((i) => i.commit).filter(Boolean)).sort();
const coveredBy = (ctx, d, head) => { const all = taskCommits(d); const out = new Set(notIn(ctx, all.map((sha) => ({ sha })), head).map((c) => c.sha)); return { of: hashOf(all), commits: all.filter((c) => !out.has(c)) }; };

export async function checkWhole(ctx) {
  const d0 = ctx.state; const head = ctx.git.head(); const base = d0.meta.branch?.baseline;
  if (deliveryEnabled(ctx, d0) || ctx.config.tests.deliveryScope !== 'all' || !base || !head || head === base) {
    // A blocker of this check ends when the check no longer applies; delivery or the user's choice decides then.
    if (openBlockers(d0).some((b) => b.source === 'whole')) ctx.store.transact((d, emit) => { for (const b of openBlockers(d)) if (b.source === 'whole') resolveQuietly(ctx, d, emit, b, 'The check of the whole branch no longer applies'); });
    return false;
  }
  const last = d0.meta.wholeChecked;
  if (last?.head === head && last.commits) {
    // A task whose content was already in the branch gets its commit without a new one: only what the run covered is worked out again.
    if (last.of !== hashOf(taskCommits(d0))) { const now = coveredBy(ctx, d0, head); ctx.store.transact((d) => { ctx.assertCoordinator(d); if (d.meta.wholeChecked?.head === head) Object.assign(d.meta.wholeChecked, now); }); }
    return false;
  }
  if (activeWorkers(d0).length || pendingTests(d0).length || !Object.values(d0.commits).some((c) => c.item && !isCapability(d0.items[c.item] ?? {}))) return false;
  if (!ctx.config.tests.units.length && !ctx.config.tests.discover.length) return false;
  let r; try { r = await checkCombined(ctx, { base, head, purpose: 'branch', scope: 'delivery' }); } catch (e) { r = { failed: [{ unit: 'checks', evidence: null, note: e.message }] }; }
  // Checks that already failed before the work started are not this work's fault. They are reported, not blamed on a task.
  // A check counts as failing as before only when the same tests fail in it; a new failure in the same file is the work's.
  let before = d0.meta.baselineFailed && !Array.isArray(d0.meta.baselineFailed) ? d0.meta.baselineFailed : null;
  if (r.failed.length && !before) { try { before = Object.fromEntries((await checkCombined(ctx, { base, head: base, purpose: 'baseline', scope: 'delivery' })).failed.map((f) => [f.unit, failingTests(ctx, f)])); } catch { before = null; } } // unknown: nothing is excused
  const same = (f) => { const was = before?.[f.unit]; if (!was) return false; const now = failingTests(ctx, f); return now.length ? now.every((n) => was.includes(n)) : !was.length; };
  const already = r.failed.filter(same); r.failed = r.failed.filter((f) => !same(f));
  const covered = coveredBy(ctx, d0, head);
  ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d); if (before) d.meta.baselineFailed = before; d.meta.wholeChecked = { head, at: nowIso(ctx.now()), failed: r.failed.map((f) => f.unit), alreadyFailing: already.map((f) => f.unit),
      // What the run covered, for the readiness record: how many checks, and the task commits in the checked branch.
      checks: r.results?.length ?? 0, ...(r.executed != null ? { executed: r.executed } : {}), ...covered };
    if (already.length) emit('branch.checked', { summary: `Still failing as before the work started: ${already.map((f) => f.unit).slice(0, 5).join(', ')}` });
    const open = openBlockers(d).find((b) => b.source === 'whole');
    if (!r.failed.length) { if (open) resolveQuietly(ctx, d, emit, open, 'All checks pass on the branch now'); emit('branch.checked', { summary: `All ${r.results?.length ?? 0} checks pass on the branch` }); return; }
    if (open) { open.head = head; return; }
    const last = Object.values(d.commits).filter((c) => c.item).sort((a, b) => b.n - a.n)[0];
    addBlocker(ctx, d, emit, { item: last?.item, kind: 'technical', title: `Checks fail on the committed branch: ${r.failed.map((f) => f.unit).slice(0, 5).join(', ')}`, evidence: r.failed.map((f) => (f.evidence ? `${f.unit}: .devpilot/evidence/${f.evidence}.log` : `${f.unit}: ${f.note}`)).join('\n'), source: 'whole', recommended: 'Add a task that corrects it. The checks run again with its commit' }).head = head;
  });
  return true;
}

export const pendingTests = (d) => leaves(d.items).filter((i) => i.verification === 'testing' && !heldBy(d, i) && (!checkWaitOf(d, i).length || i.checkWait.together?.pending));

/**
 * Groups of tasks whose waits lead from each back to itself: a check that waits for another task's uncommitted files
 * (checkWait), or a commit after another task (after). Each group has at least two tasks (FO-10).
 */
function waitCycles(d) {
  const open = (o) => o && !['committed', 'merged'].includes(o.delivery);
  const next = new Map();
  // Only a verified task waits for a commit; until then its `after` says only in which order it will be committed.
  for (const i of leaves(d.items)) if (open(i)) { const to = [...new Set([...checkWaitOf(d, i), ...(isVerified(i) && i.delivery === 'none' ? i.after ?? [] : [])])].filter((x) => x !== i.id && open(d.items[x])); if (to.length) next.set(i.id, to); }
  const reach = (from) => { const seen = new Set(); const stack = [...(next.get(from) ?? [])]; while (stack.length) { const x = stack.pop(); if (seen.has(x)) continue; seen.add(x); stack.push(...(next.get(x) ?? [])); } return seen; };
  const reaches = new Map([...next.keys()].map((id) => [id, reach(id)])); const done = new Set(); const out = [];
  for (const id of [...next.keys()].sort()) {
    if (done.has(id) || !reaches.get(id).has(id)) continue;
    const c = [...next.keys()].filter((x) => x === id || (reaches.get(id).has(x) && reaches.get(x)?.has(id))).sort(); c.forEach((x) => done.add(x)); out.push(c);
  }
  return out;
}
export async function testTask(ctx, id) {
  const it = ctx.state.items[id]; const s = scoped(ctx, it); ensureWorkspace(s, it);
  // In the shared folder the checks run on exactly the content the task is committed with (ext2 ii). The copy stays until the
  // results are recorded, because recording reads the selection's files.
  if (!it.workspace && (s.state.snapshots[it.snapshot]?.files?.length ?? 0) > 0) {
    const copy = openTaskCopy(s, it);
    try {
      const selection = taskSelection(s, it, { complete: true, copy });
      // Commits DevPilot did not make get a fresh run: earlier results are not reused for them (T11-a).
      const results = await runChecks(s, { dir: copy.dir, selection, item: it, force: !!it.inclusion, clean: true });
      if (ctx.state.items[id].snapshot !== it.snapshot) return null;
      await checkTogether(s, it, selection, results); // two tasks that wait for each other (FO-4)
      if (ctx.state.items[id].snapshot !== it.snapshot) return null;
      return recordTests(ctx, id, selection, results);
    } finally { copy.close(); }
  }
  const selection = taskSelection(s, it, { complete: true });
  let results = await runChecks(s, { dir: taskDir(ctx, it), selection, item: it });
  // Usually another task changed a shared file and the next try is quiet. When it never is, the check itself writes to the project.
  const unsettled = results.some((r) => r.status === 'CHANGED');
  const tries = unsettled || it.unsettled ? ctx.store.transact((d) => { const x = d.items[id]; return (x.unsettled = unsettled ? (x.unsettled ?? 0) + 1 : 0); }) : 0;
  if (unsettled && tries < 4) return null;
  // The content can change while tests run, for example in a shared folder. Then the results belong to older content.
  if (ctx.state.items[id].snapshot !== it.snapshot) return null;
  return recordTests(ctx, id, selection, results);
}

/** One quick pass. Returns what the coordinator has to do now. */
export async function advance(ctx, { takeover = false } = {}) {
  claimCoordinator(ctx, { takeover });
  if (ctx.state.meta.run?.state === 'ready') setRun(ctx, 'running');
  if (ctx.config.team.enabled && scopeApproval(ctx).current.length) { try { await syncTeam(ctx); } catch (e) { if (e.name !== 'DevPilotError') throw e; ctx.store.transact((d) => { d.meta.team = { ...d.meta.team, error: e.message, sharedRemaining: 0 }; }); } adoptFinished(ctx); }
  applyInbox(ctx);
  reconcile(ctx); settle(ctx); commitVerified(ctx, { quick: true });
  const d0 = ctx.state; let started = []; let skipped = [];
  if (running(d0)) {
    // Before a stage that studies the project or plans, the knowledge is brought up to date (bounded, never failing).
    // Then every stage that is ready starts, within the worker limit: one at a time in the sequential lifecycle.
    const ready = !restricted(d0, 'agents') ? readyStages(d0) : [];
    const studies = ready.find((x) => PLANNING.has(x.id));
    if (studies && capacity(ctx, d0).free > 0) autoRefreshKnowledge(ctx, { trigger: `before ${studies.id}` });
    // Their analysis of the project is read before the lock is taken, as dispatch does for the packets of tasks.
    const analysed = studies && capacity(ctx, d0).free > 0 ? prepareAnalysis(ctx) : null;
    const stages = ready.length ? ctx.store.transact((d, emit) => { ctx.assertCoordinator(d); useAnalysis(d, analysed); return dispatchStages(ctx, d, emit); }) : [];
    started.push(...stages);
    ctx.store.transact((d, emit) => { afterPlanning(ctx, d, emit); });
    if (ctx.config.mode !== 'advisory') { const r = dispatch(ctx); started = [...started, ...r.started]; skipped = r.skipped; }
    // Tickets handed out earlier but never used are repeated, so an interrupted turn loses nothing.
    const again = Object.values(ctx.state.workers).filter((w) => w.status === 'reserved' && !w.toolUseId && !started.some((s) => s.id === w.id));
    started = [...again, ...started];
  }
  if (started.length) noteIdle(ctx, false); else reportStalled(ctx);
  // Agents that never report back are noticed by the background process, so one is wanted as long as agents work.
  recordWakeups(ctx); writeDocuments(ctx);
  // The runner asked for now counts as starting for a while, so neither the next "devpilot next" nor the stop hook asks for a
  // second one before the first has written its record (DP-005). Each question is shown in full once for each change of it.
  const runner = runnerNeeded(ctx, ctx.state); const shownKey = (a) => hashOf([ctx.session, a.title, a.details ?? [], a.binding ?? null, a.decision ?? null]);
  const unseen = Object.values(ctx.state.approvals).filter((a) => a.status === 'pending' && ctx.state.meta.shown?.[a.id] !== shownKey(a)).map((a) => a.id);
  if (runner || unseen.length) ctx.store.transact((x) => { if (runner) x.meta.runnerAsked = { at: nowIso(ctx.now()) }; x.meta.shown ??= {}; for (const id of unseen) if (x.approvals[id]) x.meta.shown[id] = shownKey(x.approvals[id]); });
  const d = ctx.state;
  return { started, skipped, capacity: capacity(ctx, d), runner, ...waiting(ctx, d), unseen };
}

/**
 * Work that should move but does not, with nothing running, nothing to start and nothing asked. That is always a mistake
 * somewhere, so it is reported instead of looking like the end of the work.
 */
export function reportStalled(ctx) {
  const d0 = ctx.state;
  if (ctx.gitBusy || !running(d0) || ctx.config.mode === 'advisory' || restricted(d0, 'agents') || restricted(d0, 'commits') || activeWorkers(d0).length || pendingTests(d0).length || startable(ctx, d0).length || Object.values(d0.approvals).some((a) => a.status === 'pending')) return [];
  const approved = approvalCheck(ctx, d0); const stuck = leaves(d0.items).filter((i) => !heldBy(d0, i) && !waitsFor(ctx, d0, i).length && !checkWaitOf(d0, i).length && !i.contentIn && !i.inCommit && !i.inclusion?.failed && !i.inclusion?.replacedBy && !openGates(d0, i).length && !openBlockers(d0).some((b) => b.item === i.id) && (isVerified(i) ? i.delivery === 'none' && ctx.config.commits.auto && !i.inclusion : i.verification !== 'none' || ['implemented', 'assigned', 'in_progress'].includes(i.impl)) && approved(i));
  if (!stuck.length) return [];
  return ctx.store.transact((d, emit) => stuck.map((i) => {
    const why = isVerified(i) ? [waitsFor(ctx, d, i).length ? `it waits for ${waitsFor(ctx, d, i).join(', ')} to be committed, because it uses files of ${waitsFor(ctx, d, i).length > 1 ? 'them' : 'it'}` : 'it is verified but was not committed'] : verificationProblems(scoped(ctx, i), d, i).map((p) => p.text);
    return addBlocker(ctx, d, emit, { item: i.id, kind: 'technical', title: `${i.id} stopped moving without a known reason`, evidence: `State: ${i.impl}, ${i.verification}, ${i.delivery}, review ${i.cycle}\n${why.join('\n')}`, source: 'stalled' });
  }));
}

/** Tests, combined checks or delivery that wait for the background process. */
export const slowWork = (ctx, d) => pendingTests(d).length > 0 || (!restricted(d, 'commits') && toCommit(ctx, d).some((i) => !openBlockers(d).some((b) => b.item === i.id && b.source === 'commit'))) || toCombine(d).length > 0 || brokenBranch(ctx, d).length > 0 || !!deliveryDue(ctx, d, { ignoreTime: true });
/** A runner asked for less than this long ago is taken as starting: its process may take a while to write its record. */
const RUNNER_GRACE_MS = 120_000;
// A dead runner's record does not count as a runner (CG-5). Once the stop hook has reminded, and no agent works whose end would
// wake the session, the runner is asked for again: otherwise nothing would, if it failed before writing its record (CG-4).
export const runnerStarting = (ctx, d = ctx.state) => !!d.meta.runnerAsked?.at && !runnerAlive(ctx, d) && ctx.now() - Date.parse(d.meta.runnerAsked.at) < RUNNER_GRACE_MS
  && !(d.meta.runnerAsked.reminded && !Object.values(d.workers).some((w) => ACTIVE.has(w.status)));
/**
 * Is there something for the background process, and is nobody doing it? It also watches over agents that went
 * silent. With `grace: false`, a runner that is starting does not count as doing it.
 */
export function runnerNeeded(ctx, d = ctx.state, { grace = true } = {}) {
  if (!running(d) || runnerAlive(ctx, d) || (grace && runnerStarting(ctx, d))) return false;
  return slowWork(ctx, d) || activeWorkers(d).length > 0;
}

function waiting(ctx, d) {
  return { approvals: Object.values(d.approvals).filter((a) => a.status === 'pending'), blockers: openBlockers(d), workers: activeWorkers(d), run: d.meta.run ?? { state: 'running' } };
}

/**
 * What the work waits for, one entry per kind of wait. `what` is the text the stop hook and status show, `endsWhen` the
 * event that ends the wait. Entries with wait: false say that nothing is awaited; they are not kept as records.
 */
export function wakeConditions(ctx, d = ctx.state) {
  const all = activeWorkers(d); const w = all.filter((x) => x.status === 'running').length; const launched = all.filter((x) => x.status === 'reserved' && x.toolUseId).length; const handed = all.length - w - launched;
  const a = Object.values(d.approvals).filter((x) => x.status === 'pending'); const p = progress(ctx, d); const out = []; const add = (key, what, endsWhen, refs = []) => out.push({ key, what, endsWhen, refs, wait: true });
  if (d.meta.run?.state === 'ready') add('run', 'the user, because the project is set up but the work was not started', STARTS);
  else if (!running(d)) add('run', `the user, because work is ${d.meta.run.state}${d.meta.run.reason ? ` (${d.meta.run.reason})` : ''}`, 'the user resumes the work with /devpilot:resume');
  const c = d.meta.continuation; if (c?.stoppedAt && c.mark === progressMark(d)) add('no-progress', 'a change, because the last automatic continuations made no progress', 'a task, review, check or approval moves on, or the user asks to continue');
  if (w) add('agents', `${w} agent(s) working`, 'an agent finishes, or goes silent and is taken back', all.filter((x) => x.status === 'running').map((x) => x.id));
  if (launched) add('launched', `${launched} agent(s) launched and about to start`, 'the agents report their first step');
  if (handed) add('handed', `${handed} agent(s) handed out but not started: run "devpilot next" and start them`, 'the coordinator starts the agents');
  if (runnerAlive(ctx, d) && slowWork(ctx, d)) add('background', 'tests or delivery in the background', 'the background process finishes a test run, a commit or a delivery step');
  else if (runnerStarting(ctx, d)) add('starting', 'the background process, which was just started', 'it writes its record, or two minutes pass without one');
  if (a.length) add('approval', `your answer to ${a.map((x) => x.id).join(', ')}`, 'the user answers', a.map((x) => x.id));
  const blockers = openBlockers(d); if (blockers.length) add('blockers', `${blockers.length} blocker(s)`, 'the blockers are resolved', blockers.map((b) => b.id));
  const list = leaves(d.items); const no = Object.values(d.approvals).filter((x) => x.kind === 'scope').at(-1);
  if (no?.status === 'rejected') add('scope', `a changed plan, because the user rejected ${no.id}${no.note ? ` ("${no.note}")` : ''}. Ask what should be different`, 'the user approves a changed plan', [no.id]);
  const withdrawn = (g) => Object.values(d.approvals).filter((x) => x.kind === 'gate' && x.gate === g.id).at(-1)?.status === 'withdrawn';
  const gates = [...new Set(list.filter((i) => !isVerified(i) && !heldBy(d, i)).flatMap((i) => openGates(d, i)).map((g) => `${g.id} (${g.title}${withdrawn(g) ? `; its request was withdrawn, ask again: devpilot gate request ${g.id}` : ''})`))]; if (gates.length && !a.length && !w) add('gates', `gates: ${gates.slice(0, 5).join(', ')}`, 'the gates are cleared');
  const own = list.filter((i) => isVerified(i) && i.delivery === 'none' && i.commitAnswer?.status === 'rejected').map((i) => i.id); if (own.length && !p.finished) add('declined-commit', `a commit of ${own.join(', ')}, which the user declined`, 'the user commits the work or agrees to the commit', own);
  const prs = Object.values(d.prs).filter((x) => x.state === 'open'); if (prs.length) add('pull-request', `pull request(s) ${prs.map((x) => x.id ?? x.key).join(', ')} to be merged`, 'a pull request is merged or closed', prs.map((x) => x.key));
  const ready = startable(ctx, d).length; if (!w && !handed && ready) out.unshift({ key: 'ready', what: `nothing: ${ready} task(s) can start. Run "devpilot next"`, wait: false });
  if (!out.length) out.push(p.finished ? { key: 'finished', what: 'nothing: all approved work is finished', wait: false } : p.total ? { key: 'unknown', what: 'nothing can start yet', endsWhen: 'the state changes', refs: [], wait: true } : { key: 'goal', what: 'a goal or a plan', endsWhen: 'the user gives a goal or a plan', refs: [], wait: true });
  return out;
}

/**
 * Keeps each wake-up condition as a record in the state: what is awaited, since when and what ends it. A condition
 * that holds on keeps the time it began; one that no longer holds is marked as ended. A restart reads them back.
 */
export function syncWakeups(ctx, d) {
  const at = nowIso(ctx.now()); const live = wakeConditions(ctx, d).filter((c) => c.wait); d.wakeups ??= {};
  for (const c of live) {
    const r = d.wakeups[c.key]; const facts = { what: c.what, endsWhen: c.endsWhen, refs: c.refs };
    if (r?.status === 'waiting') Object.assign(r, facts); else d.wakeups[c.key] = { id: c.key, ...facts, since: at, status: 'waiting' };
  }
  for (const r of Object.values(d.wakeups)) if (r.status === 'waiting' && !live.some((c) => c.key === r.id)) Object.assign(r, { status: 'ended', endedAt: at });
}
export const recordWakeups = (ctx) => ctx.store.transact((d) => syncWakeups(ctx, d));

/** A checkpoint keeps the time, the commit and why it was taken. The wake-up records are brought up to date with it. */
export function saveCheckpoint(ctx, what, summary) {
  ctx.store.transact((d, emit) => { d.meta.checkpoint = { at: nowIso(ctx.now()), session: ctx.session, head: ctx.git.head(), what }; syncWakeups(ctx, d); emit('checkpoint.saved', { summary }); });
}

/** Work a coordinator could start right now. The stop hook and the background process both ask this. */
export function startable(ctx, d = ctx.state) {
  if (!running(d) || restricted(d, 'agents')) return [];
  const free = capacity(ctx, d).free; const reserved = Object.values(d.workers).filter((w) => w.status === 'reserved' && !w.toolUseId).map((w) => ({ id: w.item ?? w.stage, role: w.role }));
  if (free <= 0) return reserved;
  const out = [...reserved]; for (const s of readyStages(d)) if (s.attempts < 3) out.push({ id: s.id, role: 'stage' });
  if (ctx.config.mode !== 'advisory') {
    // Uses the same rules as dispatch, on a copy, so "ready" always means it would really start.
    const reviewers = capacity(ctx, d).reviewers; let r = reviewers; const index = overlapIndex(d.items);
    for (const c of candidates(ctx, d)) { if (c.role === 'reviewer' && r++ >= ctx.config.concurrency.reviewers) continue; if (c.role === 'builder' && builderObstacle(ctx, d, c.item, index)) continue; out.push({ id: c.item.id, role: c.role }); }
  }
  return out.slice(0, free + reserved.length);
}

export function noteIdle(ctx, idle) {
  ctx.store.transact((d) => {
    const m = { ...d.meta.metrics };
    if (idle && !m.idleSince) m.idleSince = nowIso(ctx.now());
    else if (!idle && m.idleSince) { m.idleMs = (m.idleMs ?? 0) + Math.max(0, ctx.now() - Date.parse(m.idleSince)); m.idleSince = null; } else return;
    d.meta.metrics = m;
  });
}

/**
 * The background process. Ends when the coordinator is needed, when nothing is left, or when it is paused or replaced.
 * Returns why it ended.
 */
export async function run(ctx, { provider = null, signal = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, watch = true } = {}) {
  const me = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  ctx.store.transact((d) => {
    ctx.assertCoordinator(d);
    if (runnerAlive(ctx, d) && d.meta.runner.pid !== process.pid) fail('RUNNER_ACTIVE', 'The background process is already running.');
    ctx.fence ??= d.meta.coordinator.fence; delete d.meta.runnerAsked; d.meta.runner = { pid: process.pid, start: processStart(process.pid), host: hostId(), id: me, fence: d.meta.coordinator.fence, at: nowIso(ctx.now()), since: nowIso(ctx.now()) };
  });
  const beat = setInterval(() => { try { ctx.store.transact((d) => { if (d.meta.runner?.id === me) { ctx.assertCoordinator(d); d.meta.runner.at = nowIso(ctx.now()); } }); } catch { /* the next beat tries again */ } }, 45_000); beat.unref?.();
  const before = new Set(Object.values(ctx.state.approvals).filter((a) => a.status === 'pending').map((a) => a.id)); const blocked = new Set(openBlockers(ctx.state).map((b) => b.id));
  // News that came while agents worked: it still ends the process once no agent works, if it still waits for the user.
  const deferred = new Set();
  try {
    for (let seen = -1, full = 0; ;) {
      if (signal?.aborted) return 'stopped';
      const size = fs.statSync(ctx.store.journalFile).size; const nothingNew = size === seen && Date.now() - full < 60_000 && !deliveryDue(ctx, ctx.state);
      if (nothingNew) { await sleep(2000); continue; }
      full = Date.now();
      const ended = over(ctx, me); if (ended) return ended;
      applyInbox(ctx); reconcile(ctx); settle(ctx); for (const c of commitVerified(ctx)) log(`${c.item} committed (${c.sha.slice(0, 10)})`);
      const tests = pendingTests(ctx.state);
      if (tests.length) {
        // Testing goes on while agents are started: hand control back first if there is free capacity.
        await Promise.all(tests.slice(0, Math.max(1, ctx.config.concurrency.testRunners)).map(async (t) => {
          let r; try { r = await testTask(ctx, t.id); } catch (e) { contained(ctx, t.id, 'testing', e); log(`${t.id}: ${e.message}`); return; }
          log(`${t.id} tested: ${r?.next ?? 'content changed, again'}`); if (!r) await sleep(3000); // somebody is still writing in the same folder
        }));
        if (over(ctx, me)) continue;
        settle(ctx); commitVerified(ctx);
        if (startable(ctx).length) return 'work is ready';
        continue;
      }
      if (await checkBranch(ctx)) { if (startable(ctx).length) return 'work is ready'; continue; }
      if (!startable(ctx).length && await checkWhole(ctx)) continue;
      if (startable(ctx).length) {
        // Claude Code wakes the coordinator itself when an agent finishes. Only when nothing happens then is it called from here.
        const last = Math.max(0, ...Object.values(ctx.state.workers).map((w) => Date.parse(w.endedAt ?? 0) || 0));
        if (!watch || ctx.now() - last > 60_000) return 'work is ready';
        recordWakeups(ctx); seen = fs.statSync(ctx.store.journalFile).size; continue;
      }
      const due = deliveryDue(ctx, ctx.state);
      if (due) { const r = await deliverOnce(ctx, { provider, log }); if (r.changed) continue; }
      reportStalled(ctx); const d = ctx.state;
      const news = [...Object.values(d.approvals).filter((a) => a.status === 'pending' && !before.has(a.id)).map((a) => a.id), ...openBlockers(d).filter((b) => !blocked.has(b.id)).map((b) => b.id)];
      const agents = Object.values(d.workers).some((w) => ACTIVE.has(w.status)); const prs = !!deliveryDue(ctx, d, { ignoreTime: true });
      // A new question or blocker ends the background process unless agents work. While they do it keeps watching over them
      // (DP-005): the user gets a notice, and "devpilot next" shows the question when the next agent finishes. A pull request
      // that is followed is no reason to go on: no agent's end would wake the session to show the question (CG-1).
      const stillWaiting = [...deferred].filter((id) => (d.approvals[id] ? d.approvals[id].status === 'pending' : openBlockers(d).some((b) => b.id === id)));
      if ((news.length || stillWaiting.length) && (!watch || !agents)) return `needs attention: ${[...stillWaiting, ...news].join(', ')}`;
      if (news.length) {
        for (const id of news) { (d.approvals[id] ? before : blocked).add(id); deferred.add(id); }
        log(`Needs the user, while other work goes on: ${news.join(', ')}`);
      }
      if (!agents && !prs) return 'nothing left to do';
      if (!watch) return agents ? 'waiting for agents' : 'waiting for a pull request';
      desktopNotices(ctx);
      recordWakeups(ctx); seen = fs.statSync(ctx.store.journalFile).size; // agents finishing and answers from the user arrive as new entries
    }
  } finally {
    clearInterval(beat); desktopNotices(ctx);
    ctx.store.transact((d) => { if (d.meta.runner?.id === me) { d.meta.runner = null; syncWakeups(ctx, d); } });
  }
}

/** Why the background process has to end, or null: paused, turned off, replaced, or the session has stepped back. */
function over(ctx, me) {
  const d = ctx.state; if (!running(d)) return d.meta.run.state;
  if (d.meta.activation?.status === 'INACTIVE') return 'DevPilot was turned off for this project';
  if (d.meta.runner?.id !== me) return 'another background process took over';
  const c = d.meta.coordinator; return !c || c.released || c.fence !== ctx.fence ? 'another session took over, or this one has ended' : null;
}

export function setRun(ctx, state, reason = '') {
  return ctx.store.transact((d, emit) => {
    const at = nowIso(ctx.now()); if (d.meta.run?.state === state) return d.meta.run;
    d.meta.run = { state, reason, since: at }; syncWakeups(ctx, d); emit(`run.${state}`, { summary: state === 'running' ? 'Work continues' : `Work is ${state}${reason ? `: ${reason}` : ''}` });
    return d.meta.run;
  });
}
