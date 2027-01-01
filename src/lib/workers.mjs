// Workers: tickets, capacity, file and resource ownership, and what happens when a worker finishes or disappears.
//
// A ticket is reserved before an agent starts and is the only thing that lets it start. Claude Code's own events then
// tell the engine that the agent started and finished. Nothing is assumed from an agent's silence.
//
// Tasks share the project folder unless the user approved task worktrees (branch-policy.mjs). There a task's file list is
// its lock: tasks whose files overlap run one after the other, and a task whose files are not known exactly runs alone.
import fs from 'node:fs';
import path from 'node:path';
import { clip, fail, matchesAny, nowIso, toPosix, uniq } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { PRIORITY, criticalPath, effectiveDeps, filesConflict, leaves } from './plan.mjs';
import { isVerified, move, readiness, satisfiesDependents } from './lifecycle.mjs';
import { approvalCheck } from './approvals.mjs';
import { UNCHECKED, aboutPerformance, addFinding, findingsOf, foreignEdits, isBlocking, readyToVerify, recordReview, reviewScope, setFinding } from './review.mjs';
import { draftsDir, leftBehind, openWorkspace, takeSnapshot, taskDir } from './workspace.mjs';
import { gitLock } from './commit.mjs';
import { writePacket } from './packets.mjs';
import { prepareSources, useSources } from './context-packages.mjs';
import { GUIDANCE_KEPT, PERMANENT, addBlocker, classifyFailure, openBlockers, resolveBlocker } from './blockers.mjs';
import { modelRequest, valueAt } from './config.mjs';
import { loadPolicies } from './policy.mjs';
import { isCapability, scoped } from './spaces.mjs';
import { restricted } from './activation.mjs';
import { renewLease } from './context.mjs';
import { inspectCapability, matchCapabilities, recordProcedures, recordUse, requestCapability } from './capabilities.mjs';
import { refsOf } from './artifacts.mjs';
import { designOverlap, overlapIndex } from './graph.mjs';
import { proseOnly, runSummary, visualProblems } from './testing.mjs';
import { contractProblems } from './contract.mjs';
import { noticeNewDefault, taskStrategy } from './branch-policy.mjs';

const RESERVED_MINUTES = 10;
export const ACTIVE = new Set(['reserved', 'running']);
export const activeWorkers = (d) => Object.values(d.workers).filter((w) => ACTIVE.has(w.status));
const workerFor = (d, item) => activeWorkers(d).find((w) => w.item === item.id);
const BUILDER_AGENT = { capability: 'capability-builder', builder: 'builder', backend: 'backend-builder', frontend: 'frontend-builder', database: 'database-builder', integration: 'integration-builder', documentation: 'documentation-writer' };

export function capacity(ctx, d) {
  const c = ctx.config.concurrency;
  const active = activeWorkers(d);
  const shared = d.meta.team?.sharedRemaining;
  const limit = Math.max(0, c.maxWorkers - c.externalWorkers);
  // Recovery starts nothing new until the user resumes. Planning stages use this limit too.
  const free = ctx.config.workflow === 'recovery' ? 0 : Math.max(0, Math.min(limit - active.length, shared ?? Infinity));
  return {
    limit, configured: c.maxWorkers, external: c.externalWorkers, active: active.length, free,
    reviewers: active.filter((w) => w.role === 'reviewer').length,
    // Other sessions and machines cannot be counted without team coordination, so this says so instead of showing zero.
    elsewhere: ctx.config.team.enabled && d.meta.team?.at ? d.meta.team.others ?? 0 : 'unknown',
  };
}

/** Tasks that hold files: from assignment until their commit exists. */
export const owners = (d) => leaves(d.items).filter((i) => i.delivery === 'none' && (isVerified(i) || ['assigned', 'in_progress', 'implemented'].includes(i.impl) || (['interrupted', 'failed'].includes(i.impl) && i.base) || i.verification !== 'none'));
export function ownershipConflict(d, item) {
  return owners(d).find((o) => o.id !== item.id && isCapability(o) === isCapability(item) && filesConflict(o.files, item.files)) ?? null;
}
/**
 * The other task that holds this file in the shared folder until its commit exists, or null (T8). The one definition of
 * ownership for the write-time refusal, the snapshots and the checks: a verified task that is not committed keeps its files.
 */
export const ownerOf = (d, item, f) => owners(d).find((o) => o.id !== item.id && isCapability(o) === isCapability(item) && !o.workspace && matchesAny(f, o.files ?? [])) ?? null;
/**
 * Move files from one task to another while the task that holds them has no running agent (T8). Only the user or the
 * coordinating session does this, with "devpilot files reassign"; agents cannot run that command. The uncommitted changes
 * in the files then belong to the receiving task, which reviews and tests them as its own; the giving task is tested and
 * reviewed again without them when they were part of its checked content.
 */
export function reassignFiles(ctx, d, emit, { files = [], from, to, reason } = {}) {
  if (!String(reason ?? '').trim()) fail('NO_REASON', 'Say why the files move: --reason "<why>".');
  const list = uniq(files.map((f) => toPosix(String(f)).replace(/^\.\//, '')).filter(Boolean));
  if (!list.length) fail('NO_FILES', 'Name the files to move.');
  const a = d.items[from]; const b = d.items[to]; const tasks = new Set(leaves(d.items).map((i) => i.id));
  if (!a || !b) fail('UNKNOWN_TASK', `There is no task ${!a ? from : to}.`);
  if (a.id === b.id) fail('SAME_TASK', `${a.id} holds these files already.`);
  if (!tasks.has(a.id) || !tasks.has(b.id)) fail('NOT_A_TASK', 'Only tasks hold files, not the features above them.');
  if (isCapability(a) !== isCapability(b) || a.workspace || b.workspace) fail('OTHER_SPACE', 'Files move only between tasks of the project that work in the shared folder.');
  if (!owners(d).some((o) => o.id === a.id)) fail('NOT_HOLDING', `${a.id} holds no files now.`);
  if (b.delivery !== 'none') fail('COMMITTED', `${b.id} is committed already. Give the files to a task that is not.`);
  const running = activeWorkers(d).find((w) => w.item === a.id);
  if (running) fail('OWNER_RUNNING', `${running.id} is working on ${a.id} now. Move the files after it finished.`);
  for (const f of list) {
    if (!(a.files ?? []).includes(f)) fail(matchesAny(f, a.files ?? []) ? 'BY_PATTERN' : 'NOT_OWNED', matchesAny(f, a.files ?? []) ? `${a.id} holds ${f} through a pattern. Replan the task's files instead.` : `${a.id} does not hold ${f}.`);
    const third = owners(d).find((o) => ![a.id, b.id].includes(o.id) && isCapability(o) === isCapability(a) && !o.workspace && matchesAny(f, o.files ?? []));
    if (third) fail('OWNED_ELSEWHERE', `${third.id} also holds ${f}.`);
  }
  const gone = new Set(list); const drop = (x) => (x ?? []).filter((f) => !gone.has(f));
  a.files = drop(a.files); a.gave = uniq([...(a.gave ?? []), ...list]).slice(-300); if (a.reported) a.reported = drop(a.reported); if (a.edited) a.edited = drop(a.edited);
  b.files = uniq([...(b.files ?? []), ...list]);
  const snap = d.snapshots[a.snapshot]; let again = false;
  if (snap?.files?.some((f) => gone.has(f)) && a.verification !== 'none') {
    takeSnapshot(ctx, d, a, 'a file was reassigned'); if (a.verification !== 'testing') move(a, 'verification', 'testing', 'a file was reassigned', ctx.now()); again = true;
  }
  emit('task.files-reassigned', { item: b.id, from: a.id, to: b.id, files: list, reason: clip(reason, 500), by: ctx.session ?? null, summary: `${list.slice(0, 5).join(', ')} moved from ${a.id} to ${b.id}: ${clip(reason, 200)}. Their uncommitted changes are now part of ${b.id}${again ? `; ${a.id} is checked again without them` : ''}` });
  return { files: list, from: a.id, to: b.id, again };
}
/** The tasks a check wait of this task still waits for: those that hold the files and are not committed yet (DP-037a). */
/** The tasks of a run together and their content: a run together counts only for exactly these snapshots (FO-10). */
export const togetherKey = (d, ids) => uniq(ids).sort().map((id) => `${id}@${d.items[id]?.snapshot ?? ''}`).join(',');
export const checkWaitOf = (d, item) => (item.checkWait && item.checkWait.snapshot === item.snapshot ? item.checkWait.tasks.filter((id) => owners(d).some((o) => o.id === id)) : []);
/** The content a file has for its owner: in the owner's snapshot, else in HEAD; null when it has none ("mode:id"). */
export function ownerContent(ctx, d, owner, f) {
  const snap = owner?.snapshot && d.snapshots[owner.snapshot];
  if (snap?.files?.includes(f)) return ctx.git.blobs(snap.commit, [f]).get(f) ?? null;
  try { return ctx.git.blobs('HEAD', [f]).get(f) ?? null; } catch { return null; }
}
/** The content of a file in the working tree as Git would store it, or null when it does not exist. */
function workingContent(ctx, f) {
  if (!fs.existsSync(path.join(ctx.root, f))) return null;
  try { return ctx.git.text(['hash-object', '--', f]).trim(); } catch { return undefined; }
}
/**
 * An edit in another task's file is undone when the file holds exactly the content it had for its owner again (DP-037c).
 * The engine checks that itself: the finding is closed as verified, and the owner continues.
 */
export function closeStrays(ctx, d, emit) {
  for (const f of Object.values(d.findings)) {
    if (!String(f.key ?? '').startsWith('theirs:') || !SUPERSEDABLE_STRAY.has(f.status) || f.ref === undefined) continue;
    const now = workingContent(ctx, f.file); if (now === undefined) continue;
    if ((f.ref ? f.ref.split(':')[1] : null) !== now) continue;
    setFinding(ctx, f, 'VERIFIED', `${f.file} holds only the content of ${f.owner ?? 'its owner'} again`); f.verification = { result: 'verified', evidence: 'The engine compared the file with the content of its owner', worker: null };
    emit('finding.closed', { item: f.item, summary: `${f.id} is closed: the edit in ${f.file} is undone` });
  }
}
const SUPERSEDABLE_STRAY = new Set(['OPEN', 'REOPENED', 'FIXED', 'DISPUTED']);
/** The file locks of the shared folder: who holds which files, as the screens and docs/branches-and-workers.md describe. */
export const fileLocks = (d) => owners(d).filter((o) => !isCapability(o) && !o.workspace).map((o) => ({ task: o.id, files: o.files ?? [] }));

/**
 * A task whose files are not known exactly: no list, or a pattern whose first folder is itself a pattern ("**", "*.js").
 * In the shared folder it could touch any file, so it runs alone, and nothing else starts while it runs.
 */
export const uncertainFiles = (item) => !item.files?.length || item.files.some((p) => /[*?[{]/.test(String(p).split('/')[0]));
function aloneObstacle(ctx, d, item) {
  if (isCapability(item) || item.workspace || taskStrategy(ctx, d) !== 'shared') return null;
  const here = activeWorkers(d).filter((w) => ['builder', 'fixer'].includes(w.role) && w.item !== item.id).map((w) => d.items[w.item]).filter((o) => o && !isCapability(o) && !o.workspace);
  const wide = here.find(uncertainFiles); if (wide) return `${wide.id} runs alone in the project folder, because its files are not known exactly`;
  return here.length && uncertainFiles(item) ? `its files are not known exactly, so it runs alone in the project folder after ${uniq(here.map((o) => o.id)).join(', ')}` : null;
}
function resourceConflict(ctx, d, item) {
  const holders = owners(d);
  return (item.resources ?? []).find((r) => holders.filter((o) => o.id !== item.id && o.resources?.includes(r)).length >= (ctx.config.concurrency.resources[r] ?? 1)) ?? null;
}

/** Everything that could start now, best first: finish open work, then review, then build along the longest chain. */
export function candidates(ctx, d) {
  const out = []; const all = leaves(d.items); const approved = approvalCheck(ctx, d);
  const held = (i) => { const r = readiness(d, i, { approved }); return ['deferred', 'on_hold', 'blocked', 'approval', 'gate'].includes(r.why) ? r : null; };
  const path_ = criticalPath(d.items, satisfiesDependents);
  const rank = (i) => [PRIORITY[i.priority] ?? 2, -(path_.minutes.get(i.id) ?? 0), i.id];
  const sort = (list) => list.sort((a, b) => { const x = rank(a); const y = rank(b); for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1; return 0; });
  const open = all.filter((i) => !workerFor(d, i));
  // A task whose file holds another task's edit that is not undone yet waits: a fixer or a review would take that edit in (DP-037c).
  const waits = (i) => foreignEdits(d, i).length > 0;
  if (!restricted(d, 'edits')) for (const i of sort(open.filter((x) => x.verification === 'fixing' && !x.inclusion))) if (!held(i) && !waits(i)) out.push({ role: 'fixer', item: i }); // commits DevPilot did not make are never changed by it (T11-a)
  for (const i of sort(open.filter((x) => x.verification === 'review' && !readyToVerify(ctx, d, x)))) if (!held(i) && !waits(i)) out.push({ role: 'reviewer', item: i });
  const build = sort(open.filter((x) => readiness(d, x, { approved, deps: effectiveDeps(d.items, x, all) }).ready)); const own = build.filter((x) => !isCapability(x)); const tools = build.filter(isCapability);
  // New tools are only worth making while project work is left, and they never push project work aside: second place at most.
  if (all.some((x) => !isCapability(x) && !isVerified(x) && x.hold?.kind !== 'deferred')) own.splice(1, 0, ...tools);
  for (const i of own) out.push({ role: 'builder', item: i });
  return out;
}

function agentFor(item, role, scope, screens = []) {
  if (role === 'builder') return BUILDER_AGENT[item.role] ?? 'builder';
  if (role === 'fixer') return 'fixer';
  if (scope.mode === 'full') return 'code-reviewer';
  // The cycle's responsibility (review.mjs responsibilityOf) picks the specialist. A security cycle of a high-risk task, or
  // of a change to a sensitive area, gets the security reviewer; a performance cycle of a task about speed or concurrency
  // gets the performance reviewer. The final cycle of a task that builds approved screens gets the visual reviewer, and an
  // architecture or edge-case cycle of interface work the accessibility reviewer. Records of earlier versions only had a
  // focus text.
  const covers = scope.covers ?? [];
  if (covers.includes('R3') && (scope.securitySensitive ?? item.risk === 'high')) return 'security-reviewer';
  if (!scope.covers && item.risk === 'high' && /security/.test(scope.focus ?? '')) return 'security-reviewer';
  if ((covers.includes('R4') || /concurrency/.test(scope.focus ?? '')) && aboutPerformance(item)) return 'performance-reviewer';
  if (covers.includes('R5') && screens.length) return 'visual-qa';
  if ((covers.includes('R2') || covers.includes('R4')) && item.role === 'frontend') return 'accessibility-reviewer';
  return 'focused-reviewer';
}

/** What the model policy looks at for one piece of work. Only recorded facts: risk, role, files, attempts, review scope. */
function workFacts(ctx, d, { role, agent, item, stage, scope }) {
  const open = item ? findingsOf(d, item).filter((f) => ['OPEN', 'REOPENED'].includes(f.status)) : [];
  return {
    role, agent, stage, risk: item?.risk ?? null, itemRole: item?.role ?? null, files: item?.files ?? [],
    attempts: Math.max(item?.failures ?? 0, ...open.map((f) => f.attempts ?? 0)),
    reviewMode: scope?.mode ?? null, changed: Array.isArray(scope?.files) ? scope.files.length : null, covers: scope?.covers ?? [], securitySensitive: !!scope?.securitySensitive,
  };
}

export function reserve(ctx, d, emit, { role, item = null, stage = null, agent, cycle = null, scope = null }) {
  const n = (d.meta.workerSeq ?? 0) + 1;
  d.meta.workerSeq = n;
  const w = {
    id: `W-${n}`, role, agent, item: item?.id ?? null, stage, cycle, mode: scope?.mode ?? null, snapshot: role === 'reviewer' ? item.snapshot : null, workstream: item?.workstream ?? null, model: modelRequest(ctx.config, workFacts(ctx, d, { role, agent, item, stage, scope })),
    status: 'reserved', session: ctx.session, agentId: null, fence: d.meta.coordinator?.fence ?? 0, createdAt: nowIso(ctx.now()), lastSeen: nowIso(ctx.now()),
  };
  d.workers[w.id] = w;
  const fit = matchCapabilities(ctx, d, emit, item, role); w.capabilities = fit.skills.map((s) => s.id);
  if (fit.agent) Object.assign(w, { profile: fit.agent.id, agent: 'specialist', capabilities: [...w.capabilities, fit.agent.id], tools: fit.agent.tools });
  // Agent permissions of the policy: only the tools it allows for this kind of worker, also within a specialization. The
  // agent of a planning or design stage is reserved as an analyst, and its limit is the policy's "stage" list.
  const kind = stage ? 'stage' : role;
  const allowed = ['builder', 'reviewer', 'fixer', 'analyst', 'stage'].includes(kind) ? valueAt(loadPolicies({ config: ctx.config }).effective, `agents.tools.${kind}`) : undefined;
  if (allowed) Object.assign(w, { tools: w.tools?.length ? w.tools.filter((t) => allowed.includes(t)) : [...allowed], policyTools: [...allowed] });
  // What the packet is written from, so that a packet not started yet can be written again when the task's guidance changes (T10).
  if (item) Object.assign(w, { guidanceRev: item.guidanceRev ?? 0, packetFrom: { scope, fit: { agent: fit.agent ? { id: fit.agent.id, name: fit.agent.name, file: fit.agent.file } : null, skills: fit.skills.map(({ id, name, file }) => ({ id, name, file })) } } });
  Object.assign(w, writePacket(scoped({ ...ctx, state: d }, item), d, w, { item, scope, fit }));
  emit('worker.reserved', { item: item?.id, summary: `${w.id}: ${agent} for ${item?.id ?? stage}${cycle ? `, review ${cycle}` : ''}` });
  return w;
}

/**
 * Why a builder may not start on a ready task right now, or null. Shared by dispatch, the stop hook and the runner.
 * `index` (overlapIndex of d.items) is passed by callers that ask for many tasks of one state, so the plan is read once.
 */
export const builderObstacle = (ctx, d, item, index = null) => obstacleOf(ctx, d, item, index)?.why ?? null;
/** The obstacle, and whether it is a conflict with another task's work (shared files or design elements), which is recorded. */
function obstacleOf(ctx, d, item, index = null) { const why = otherObstacle(ctx, d, item); if (why) return { why }; const c = conflictOf(d, item, index); return c ? { why: c.why, conflict: c } : null; }
/** Another task holds files or design elements this one would change too, and neither waits for the other: wait for it. */
function conflictOf(d, item, index = null) {
  const other = ownershipConflict(d, item); if (other) return { with: other.id, why: `${other.id} is working on the same files` };
  const g = designOverlap(d.items, item, owners(d).filter((o) => isCapability(o) === isCapability(item)), index ?? overlapIndex(d.items));
  return g ? { with: g.task, element: g.element, why: `${g.task} builds ${g.element} too, so they run one after the other` } : null;
}
function otherObstacle(ctx, d, item) {
  if (ctx.config.team.enabled && !isCapability(item)) {
    const claim = d.meta.team?.claims?.[item.id]; const live = claim && Date.parse(claim.expires) > ctx.now();
    if (d.meta.team?.doneElsewhere?.[item.id]) return `${d.meta.team.doneElsewhere[item.id]} has finished it. Pull the newest commits`;
    if (live && claim.developer !== ctx.config.team.developer) return `${claim.developer} is working on it`;
    if (!live) return d.meta.team?.notShared ? 'team claims are not shared while pushing is restricted' : 'not claimed yet';
  }
  if (restricted(d, 'edits')) return 'editing is not possible at the moment';
  const limit = ctx.config.concurrency.workstreams[item.workstream];
  if (limit !== undefined && activeWorkers(d).filter((w) => w.role === 'builder' && w.workstream === item.workstream).length >= limit) return `workstream ${item.workstream} is at its limit`;
  if (isCapability(item) && activeWorkers(d).filter((w) => isCapability(d.items[w.item])).length >= ctx.config.capabilities.maxInProgress) return 'enough capability work is running';
  const res = resourceConflict(ctx, d, item);
  return res ? `${res} is in use` : aloneObstacle(ctx, d, item);
}

/** Choose what starts. `open` prepares the place for a new task and `begin` hands out the ticket. */
function fill(ctx, d, { open, begin, skip = () => {} }) {
  let { free, reviewers } = capacity(ctx, d);
  if (restricted(d, 'agents') || ctx.config.workflow === 'recovery') return;
  // Worked out once for the whole pass: the plan's dependencies do not change while workers are handed out.
  const index = overlapIndex(d.items);
  for (const { item, role } of candidates(ctx, d)) {
    if (free <= 0) { skip(item, 'all workers are busy'); continue; }
    if (role === 'reviewer' && reviewers >= ctx.config.concurrency.reviewers) { skip(item, 'all reviewers are busy'); continue; }
    if (role === 'fixer') { const why = aloneObstacle(ctx, d, item); if (why) { skip(item, why); continue; } }
    if (role === 'builder') {
      const o = obstacleOf(ctx, d, item, index); const why = o?.why ?? open(item); if (why) { skip(item, why, o?.conflict ?? null); continue; }
      move(item, 'impl', 'assigned', '', ctx.now());
    }
    if (role === 'reviewer') reviewers++;
    begin(item, role); free--;
  }
}

export const GIT_BUSY = 'Git work is running (a commit or fetch), so its working copy is made in the next step';
/** Fill the free capacity. Returns the agents to start. */
export function dispatch(ctx) {
  // Making a working copy can take long in a large repository. It happens on a draft first, without holding the state lock.
  const places = new Map(); const draft = ctx.state; let n = 0; let busy = false;
  fill(ctx, draft, {
    open(item) {
      // Commits and tests in the background hold the Git lock for a while. This task then waits for the next step.
      if (busy) { places.set(item.id, { busy: true }); return 'busy'; }
      try { places.set(item.id, { fields: gitLock(ctx, () => openWorkspace(scoped({ ...ctx, state: draft }, item), item), { timeoutMs: 3_000 }) }); } catch (e) { if (e.code === 'LOCKED' && e.details?.lock !== 'State') { busy = true; places.set(item.id, { busy: true }); return 'busy'; } if (e.name !== 'DevPilotError' || ['LOCKED', 'FENCED', 'NOT_COORDINATOR'].includes(e.code)) throw e; places.set(item.id, { error: e }); return e.message; }
      Object.assign(item, places.get(item.id).fields); return null;
    },
    begin(item, role) { draft.workers[`draft-${++n}`] = { id: `draft-${n}`, role, item: item.id, workstream: item.workstream, status: 'reserved' }; },
  });
  // The knowledge and the dependency graph for the packets are read here too, outside the lock: checking the knowledge
  // against its evidence grows with the project.
  const prepared = n ? prepareSources(ctx, draft) : null;
  return ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d); useSources(d, prepared); noticeNewDefault(ctx, d, emit);
    const started = []; const skipped = []; const waiting = new Set();
    fill(ctx, d, {
      // A task that waits for another one's files or design elements says so once, and keeps the reason until it starts.
      skip: (item, why, conflict) => {
        skipped.push({ item: item.id, why }); if (!conflict) return; waiting.add(item.id);
        if (item.waitingOn?.with !== conflict.with || item.waitingOn?.why !== why) { item.waitingOn = { with: conflict.with, why, ...(conflict.element ? { element: conflict.element } : {}), since: nowIso(ctx.now()) }; emit('task.waits', { item: item.id, summary: `${item.id} waits: ${why}` }); }
      },
      open(item) {
        const p = places.get(item.id); if (!p) return 'its working copy is prepared in the next step'; if (p.busy) return GIT_BUSY;
        if (p.error) { const b = addBlocker(ctx, d, emit, { item: item.id, kind: p.error.code === 'DIRTY_FILES' ? 'external' : 'technical', title: p.error.message, source: 'workspace' }); if (p.error.details?.files) b.dirty = p.error.details.files; return p.error.message; }
        Object.assign(item, p.fields); return null;
      },
      begin(item, role) {
        const scope = role === 'reviewer' ? reviewScope(scoped({ ...ctx, state: d }, item), d, item) : null;
        started.push(reserve(ctx, d, emit, { role, item, agent: agentFor(item, role, scope ?? {}, refsOf(d.items, item).screens), cycle: scope?.cycle ?? null, scope }));
      },
    });
    for (const i of leaves(d.items)) if (i.waitingOn && !waiting.has(i.id)) delete i.waitingOn;
    return { started, skipped, capacity: capacity(ctx, d) };
  });
}

// ---- what Claude Code reports ------------------------------------------------------------------------------------------

const MODEL_NAME = /^[\w.[\]:/-]{1,100}$/;
const modelRecord = (m) => (typeof m === 'string' ? { requested: m, tier: null, reason: 'set for this role' } : m) ?? { requested: null, tier: null, reason: 'DevPilot requested no model' };
export const ticketIn = (text) => /DEVPILOT-TICKET:\s*(W-\d{1,7})\b/.exec(String(text ?? ''))?.[1] ?? null;

/** May this agent start? Called before every agent launch while orchestration is active. */
export function launchDecision(ctx, { prompt, agentType, toolUseId, parentAgentId = null, model = undefined }) {
  return ctx.store.transact((d, emit) => {
    const id = ticketIn(prompt);
    if (d.meta.run?.state && d.meta.run.state !== 'running') return { allow: false, reason: d.meta.run.state === 'ready' ? 'DevPilot is set up, but the work was not started. Start it with /devpilot:start or /devpilot:execute.' : `DevPilot is ${d.meta.run.state}. Resume it with /devpilot:resume before starting agents.` };
    if (!id) {
      if (ctx.config.workflow === 'recovery') return { allow: false, reason: 'DevPilot is in recovery. Nothing new starts until the user resumes it with /devpilot:resume.' };
      const cap = capacity(ctx, d);
      if (cap.free <= 0) return { allow: false, reason: `All ${cap.limit} workers are in use. Wait for one to finish.` };
      // Remembered, so that this agent is not taken for a ticket whose launch seemed lost.
      d.meta.untrackedLaunch = { ...d.meta.untrackedLaunch, [String(agentType ?? '').replace(/^devpilot:/, '')]: nowIso(ctx.now()) };
      return { allow: true, untracked: true, parentAgentId };
    }
    const w = d.workers[id];
    if (!w) return { allow: false, reason: `${id} is not a DevPilot ticket. Run "devpilot next" to get current work.` };
    if (w.status !== 'reserved' || w.toolUseId) return { allow: false, reason: `${id} has already been used. Each ticket starts one agent.` };
    const bare = String(agentType ?? '').replace(/^devpilot:/, '');
    if (bare !== w.agent) return { allow: false, reason: `${id} is for the agent devpilot:${w.agent}, not ${agentType || 'the default agent'}.` };
    if (w.fence !== (d.meta.coordinator?.fence ?? 0)) return { allow: false, reason: `${id} was issued by an earlier coordinator. Run "devpilot next".` };
    const same = (t) => String(t ?? '').replace(/<\/?prompt>/g, '').replace(/\s+/g, ' ').trim();
    if (same(prompt) !== same(w.prompt)) return { allow: false, reason: `The prompt for ${id} was changed. Start the agent with exactly this text:\n${w.prompt}` };
    // Guidance given after the packet was written: an agent that has not started reads it at once, under the same ticket and
    // prompt, which names only the packet file (T10). A running agent's packet is never written again.
    const it = w.item ? d.items[w.item] : null;
    if (it && w.packetFrom && (it.guidanceRev ?? 0) !== (w.guidanceRev ?? 0)) refreshPacket(ctx, d, emit, w, it);
    w.toolUseId = toolUseId ?? 'unknown'; w.lastSeen = nowIso(ctx.now());
    // What the coordinator passed to the Agent tool. A request as well: it does not show which model ran.
    if (typeof model === 'string' && MODEL_NAME.test(model)) w.model = { ...modelRecord(w.model), passed: model };
    return { allow: true, ticket: id };
  });
}

/** Write a reserved worker's packet again from what it was written from, with the task's current guidance (T10). */
export function refreshPacket(ctx, d, emit, w, item) {
  const before = w.guidanceRev ?? 0; w.guidanceRev = item.guidanceRev ?? 0;
  const r = writePacket(scoped({ ...ctx, state: d }, item), d, w, { item, scope: w.packetFrom.scope, fit: w.packetFrom.fit });
  w.packet = r.packet; w.packetBytes = r.packetBytes; w.refreshed = (w.refreshed ?? 0) + 1;
  emit('worker.packet-refreshed', { item: item.id, key: `packet-refreshed:${w.id}:${w.guidanceRev}`, summary: `${w.id}: its assignment was written again before the agent started, with the guidance given since (revision ${before} to ${w.guidanceRev}). Same ticket and prompt` });
}
/** What happens to guidance just given to these tasks, for the "devpilot guide" output (T10). */
export function guidanceOutcome(d, items) {
  const out = [];
  for (const item of items) {
    const ws = Object.values(d.workers).filter((w) => w.item === item.id && ACTIVE.has(w.status));
    const waiting = ws.filter((w) => w.status === 'reserved' && !w.toolUseId); const working = ws.filter((w) => !waiting.includes(w));
    if (waiting.length) out.push(`${item.id}: ${waiting.map((w) => w.id).join(', ')} has not started; its assignment is written again with this guidance when it starts`);
    const reviewing = working.filter((w) => w.role === 'reviewer'); const building = working.filter((w) => w.role !== 'reviewer');
    if (building.length) out.push(`${item.id}: ${building.map((w) => w.id).join(', ')} is already working and does not see it; the next agent gets it, and its reviewer is told that it came after the work started`);
    if (reviewing.length) out.push(`${item.id}: ${reviewing.map((w) => w.id).join(', ')} is already reviewing and does not see it; one more review with this guidance follows before the task is verified`);
    const done = item.verification === 'verified' || !!item.commit;
    if (!ws.length) out.push(done ? `${item.id}: it is already verified, so no agent on this task will see this guidance. To change the work, add a task for it: devpilot plan apply` : `${item.id}: the next agent on this task gets it`);
    if (item.guidanceCut) out.push(`${item.id}: the ${GUIDANCE_KEPT} newest guidance entries go to agents; ${item.guidanceCut} older ones were cut (see the journal)`);
  }
  return out.join('\n');
}

/** One line in the log for each ticket whose agent started, also when agents of one type were mixed up at first. */
const logStart = (emit, w) => { if (!w.startLogged) { w.startLogged = true; emit('worker.started', { item: w.item, summary: `${w.id}: ${w.agent} started` }); } };
/**
 * Tie an agent to its ticket. Start events carry no ticket, so agents of one type that start in another order than they
 * were launched are mixed up at first. Claude Code's answer to the launch, the first file an agent touches and the ticket
 * in its result each settle it.
 */
function bind(ctx, d, emit, w, agentId, { exact = false } = {}) {
  if (w.agentId === agentId) { w.bound = true; return true; }
  const other = Object.values(d.workers).find((x) => x !== w && x.agentId === agentId && ACTIVE.has(x.status));
  if (other ? other.agent !== w.agent || other.bound : w.agentId && !exact) return false;
  const mine = { agentId: w.agentId ?? null, status: w.status, startedAt: w.startedAt ?? null, lastSeen: w.lastSeen };
  Object.assign(w, other ? { agentId, status: other.status, startedAt: other.startedAt, lastSeen: other.lastSeen } : { agentId, status: 'running', startedAt: w.startedAt ?? nowIso(ctx.now()), lastSeen: nowIso(ctx.now()) }, { bound: true });
  if (other) Object.assign(other, mine);
  logStart(emit, w); // the launch is often answered before the start event arrives, which then finds the agent known
  const item = d.items[w.item]; if (item && w.role === 'builder' && item.impl === 'assigned') move(item, 'impl', 'in_progress', '', ctx.now());
  return true;
}
/** The launch was answered with the ID of the new agent, which is the exact connection. */
export function agentLaunched(ctx, { toolUseId, agentId }) {
  const known = (d) => Object.values(d.workers).find((x) => x.toolUseId === toolUseId && ACTIVE.has(x.status)); const now = toolUseId && agentId && known(ctx.state);
  if (now && !(now.agentId === agentId && now.bound)) ctx.store.transact((d, emit) => { const w = known(d); if (w) bind(ctx, d, emit, w, agentId, { exact: true }); });
}
/** The launch itself failed or was refused, so the ticket can be used again at once. */
export function launchFailed(ctx, toolUseId) {
  return ctx.store.transact((d, emit) => {
    const w = Object.values(d.workers).find((x) => x.toolUseId === toolUseId && x.status === 'reserved' && !x.agentId); if (!w) return null;
    w.launches = (w.launches ?? 0) + 1; if (w.launches >= 3) { finish(ctx, w, 'expired'); release(ctx, d, emit, w, 'the agent could not be started'); } else Object.assign(w, { toolUseId: null, staleLaunch: null });
    return w.id;
  });
}
/** The first file or command of an agent names the working copy or packet of another ticket of the same type: then that one is its own. */
export function settleAgent(ctx, agentId, text, { packetOnly = false } = {}) {
  const d0 = ctx.state; const w = Object.values(d0.workers).find((x) => x.agentId === agentId && x.status === 'running'); if (!w || w.bound || w.untracked) return w ?? null;
  const t = String(text).replace(/\\+/g, '/').toLowerCase(); const named = (x) => t.includes(`/packets/${x.id}.`.toLowerCase()) || (!packetOnly && x.item && d0.items[x.item]?.workspace && `${t}/`.includes(`/${d0.items[x.item].workspace}/`.toLowerCase()));
  const hits = activeWorkers(d0).filter((x) => x.agent === w.agent && x.toolUseId && !(x.bound && x !== w) && named(x)); if (hits.length !== 1) return w;
  ctx.store.transact((d, emit) => { const x = d.workers[hits[0].id]; if (x && ACTIVE.has(x.status)) bind(ctx, d, emit, x, agentId); });
  return Object.values(ctx.state.workers).find((x) => x.agentId === agentId && x.status === 'running') ?? null;
}

/**
 * An agent started. The event has no prompt, so it is matched to the oldest launched ticket of that type. A launch the
 * reaper gave up on may still start; one that failed, or one after which an agent without a ticket was let through, does not.
 */
export function agentStarted(ctx, { agentId, agentType, model = null }) {
  return ctx.store.transact((d, emit) => {
    if (Object.values(d.workers).some((w) => w.agentId === agentId && ACTIVE.has(w.status))) return null;
    const bare = String(agentType ?? '').replace(/^devpilot:/, '');
    const other = d.meta.untrackedLaunch?.[bare]; const late = (x) => x.staleLaunch && !(other && other >= x.staleLaunch);
    const w = Object.values(d.workers).filter((x) => x.status === 'reserved' && (x.toolUseId || late(x)) && !x.agentId && x.agent === bare).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))[0];
    const at = nowIso(ctx.now());
    if (w) {
      Object.assign(w, { status: 'running', agentId, startedAt: at, lastSeen: at });
      // Only a model that Claude Code itself reports for the started agent is recorded as the one it runs on.
      if (typeof model === 'string' && MODEL_NAME.test(model)) w.model = { ...modelRecord(w.model), reported: model };
      const item = d.items[w.item];
      if (item && w.role === 'builder' && item.impl === 'assigned') move(item, 'impl', 'in_progress', '', ctx.now());
      logStart(emit, w);
      return w.id;
    }
    const n = (d.meta.workerSeq ?? 0) + 1; d.meta.workerSeq = n;
    d.workers[`W-${n}`] = { id: `W-${n}`, role: 'other', agent: agentType || 'agent', item: null, status: 'running', session: ctx.session, agentId, createdAt: at, startedAt: at, lastSeen: at, untracked: true };
    emit('worker.started', { summary: `W-${n}: ${agentType || 'agent'} started outside the plan. It counts towards the worker limit` });
    return `W-${n}`;
  });
}

export function touchWorker(ctx, agentId) {
  const w = Object.values(ctx.state.workers).find((x) => x.agentId === agentId && x.status === 'running');
  if (!w || ctx.now() - Date.parse(w.lastSeen) < 60_000) return; // at most one write a minute for each worker
  ctx.store.transact((d) => { const x = d.workers[w.id]; if (!x) return; x.lastSeen = nowIso(ctx.now()); renewLease(ctx, d, x.session); });
}

/** Find the result in an agent's last message: a JSON block that names its ticket. */
export function parseResult(text) {
  const s = String(text ?? ''); const blocks = [...s.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n\s*```/g)].map((m) => m[1]);
  const open = s.indexOf('{'); if (open >= 0) blocks.push(s.slice(open, s.lastIndexOf('}') + 1));
  for (const b of blocks.reverse()) { try { const v = JSON.parse(b); if (v && typeof v === 'object' && /^W-\d+$/.test(v.ticket ?? '')) return v; } catch { /* not the result block */ } }
  return null;
}

function finish(ctx, w, status, note) { w.status = status; w.endedAt = nowIso(ctx.now()); w.lastSeen = w.endedAt; if (note) w.note = clip(note, 600); }

/** Put a task back where it can be picked up again after its worker was lost. Work already written is kept. */
function release(ctx, d, emit, w, why) {
  const item = d.items[w.item];
  if (item && w.role === 'builder' && ['assigned', 'in_progress'].includes(item.impl)) {
    item.lost = (item.lost ?? 0) + 1;
    move(item, 'impl', 'interrupted', why, ctx.now());
    // A worker that stopped because access or a program is missing stops the next one the same way: blocked at once.
    const cls = classifyFailure(why);
    if (item.lost >= 3 || PERMANENT.has(cls)) addBlocker(ctx, d, emit, { item: item.id, kind: 'technical', ...(cls ? { class: cls } : {}), title: item.lost >= 3 ? `${item.lost} workers stopped before finishing ${item.id}` : `A worker stopped before finishing ${item.id}: ${clip(why, 200)}`, evidence: clip(why, 2000), source: 'worker' });
  }
  if (item && w.role !== 'builder') {
    item.lostChecks = (item.lostChecks ?? 0) + 1;
    if (item.lostChecks >= 5) addBlocker(ctx, d, emit, { item: item.id, kind: 'technical', title: `${item.lostChecks} ${w.role}s in a row returned no usable result for ${item.id}`, source: 'worker' });
  }
  if (w.stage && d.stages[w.stage]?.status === 'running' && d.stages[w.stage].worker === w.id) { d.stages[w.stage].status = 'pending'; d.stages[w.stage].attempts = (d.stages[w.stage].attempts ?? 0) + 1; }
  emit('worker.interrupted', { item: w.item, summary: `${w.id}: ${why}` });
}

export function reapWorkers(ctx, d, emit) {
  const now = ctx.now(); let n = 0;
  for (const w of activeWorkers(d)) {
    const quiet = (now - Date.parse(w.lastSeen)) / 60_000;
    // Launched, but no agent appeared: the launch was refused or cancelled. The ticket can be used again.
    if (w.status === 'reserved' && w.toolUseId && quiet > 3 && (w.launches ?? 0) < 2) { Object.assign(w, { toolUseId: null, staleLaunch: nowIso(now), launches: (w.launches ?? 0) + 1, lastSeen: nowIso(now) }); n++; }
    else if (w.status === 'reserved' && quiet > RESERVED_MINUTES) { finish(ctx, w, 'expired'); release(ctx, d, emit, w, 'the agent was never started'); n++; }
    else if (w.status === 'running' && quiet > ctx.config.concurrency.timeoutMinutes) { finish(ctx, w, 'interrupted'); w.failed = true; release(ctx, d, emit, w, `no sign of life for ${Math.round(quiet)} minutes`); n++; }
  }
  // A stage marked running without a live agent (its record ended, or a crash lost it) is put back like a lost agent's stage.
  for (const s of Object.values(d.stages ?? {})) if (s.status === 'running' && !activeWorkers(d).some((w) => w.id === s.worker && w.stage === s.id)) { Object.assign(s, { status: 'pending', attempts: (s.attempts ?? 0) + 1, worker: null }); emit('stage.recovered', { summary: `${s.title ?? s.id} had no live agent and starts again` }); n++; }
  return n;
}

/** After a restart, agents of the earlier session no longer exist. */
export function interruptSession(ctx, d, emit, { why = 'the session that started it has ended', keep = null } = {}) {
  for (const w of activeWorkers(d)) {
    if (keep && w.session === keep) continue;
    finish(ctx, w, 'interrupted'); release(ctx, d, emit, w, why); }
}

/**
 * Accept a result. `runtime` is true only when it came from Claude Code's own "agent finished" event.
 * A refused result is returned as { accepted: false, reason }, so the agent can be asked to correct it.
 */
export function completeWorker(ctx, ticket, result, { runtime = false, agentId = null, applyStage = null } = {}) {
  return ctx.store.transact((d, emit) => {
    const w = d.workers[ticket];
    if (!w) return { accepted: false, reason: `There is no ticket ${ticket}.` };
    if (w.status === 'finished') return { accepted: true, repeated: true, next: w.next };
    if (!ACTIVE.has(w.status)) return { accepted: false, final: true, reason: `${ticket} is ${w.status}. Its work has been handed on.` };
    if (agentId && !bind(ctx, d, emit, w, agentId)) return { accepted: false, reason: `${ticket} belongs to a different agent.` };
    const c = scoped({ ...ctx, state: d }, d.items[w.item]);
    let next;
    try {
      if (w.stage) next = applyStage(c, d, emit, w, result);
      else if (w.role === 'reviewer') next = recordReview(c, d, emit, d.items[w.item], w, result, { runtime, agentId: w.agentId });
      else next = recordWork(c, d, emit, d.items[w.item], w, result);
    } catch (e) {
      if (e.name !== 'DevPilotError') throw e;
      if (e.code === 'STALE_REVIEW') { finish(ctx, w, 'discarded', e.message); emit('worker.discarded', { item: w.item, summary: `${w.id}: ${e.message}` }); return { accepted: false, final: true, reason: e.message }; }
      return { accepted: false, reason: e.message };
    }
    const item = d.items[w.item];
    if (item && w.role !== 'reviewer' && !w.stage) {
      recordUse(ctx, d, emit, w, result, result.status === 'completed');
      if (result.status === 'completed') recordProcedures(ctx, d, emit, item, w, result);
      for (const r of (result.capabilities ?? []).slice(0, 5)) requestCapability(ctx, d, emit, r, { item, worker: w });
    }
    if (item && w.role !== 'builder') item.lostChecks = 0;
    w.next = next?.next ?? null; w.summary = clip(result.summary, 600); w.runtime = runtime;
    finish(ctx, w, 'finished');
    emit('worker.finished', { item: w.item, summary: `${w.id}: ${w.agent} finished` });
    if (next?.next === 'escalate') escalate(ctx, d, emit, item, next);
    return { accepted: true, next: next?.next ?? null };
  });
}

/** An agent ended without a usable result. */
export function workerLost(ctx, agentId, why) {
  return ctx.store.transact((d, emit) => {
    const w = Object.values(d.workers).find((x) => x.agentId === agentId && ACTIVE.has(x.status));
    if (!w) return null;
    if (w.untracked) { finish(ctx, w, 'finished'); return w.id; }
    finish(ctx, w, 'interrupted', why); w.failed = true; release(ctx, d, emit, w, why);
    return w.id;
  });
}

/** The files an agent says it changed, as paths inside its working folder. Only used to notice files that Git ignores. */
function named(ctx, item, result) {
  const dir = taskDir(ctx, item);
  return [...(result.files ?? []), ...(result.fixes ?? []).flatMap((x) => x.files ?? [])].map((f) => toPosix(path.relative(dir, path.resolve(dir, String(f))))).filter((f) => f && !f.startsWith('..') && !path.isAbsolute(f)).slice(0, 300);
}

function recordWork(ctx, d, emit, item, w, result) {
  const errors = validate(loadSchema('work-result'), result);
  if (errors.length) fail('BAD_RESULT', `The result is not valid:\n- ${errors.join('\n- ')}`);
  const at = ctx.now();
  for (const t of result.discovered ?? []) d.meta.discovered = [...(d.meta.discovered ?? []), { item: item.id, text: clip(t, 500), at: nowIso(at) }].slice(-100);
  if (w.role === 'builder') {
    if (['blocked', 'failed'].includes(result.status)) {
      item.failures = (item.failures ?? 0) + 1;
      if (item.impl === 'assigned') move(item, 'impl', 'in_progress', '', at);
      move(item, 'impl', result.status === 'failed' ? 'failed' : 'interrupted', clip(result.summary, 200), at);
      // A permanent failure (a missing program, refused access) is not retried: another attempt fails the same way.
      const cls = classifyFailure([...(result.blockers ?? []), result.summary].join('\n'));
      if (result.status === 'blocked' || item.failures >= 3 || PERMANENT.has(cls)) addBlocker(ctx, d, emit, { item: item.id, kind: 'technical', ...(cls ? { class: cls } : {}), title: clip((result.blockers ?? [])[0] ?? result.summary, 400), evidence: result.summary, source: w.id });
      return { next: 'blocked' };
    }
    if (isCapability(item)) {
      const cap = d.capabilities[item.capability]; const bad = inspectCapability(ctx, path.join(ctx.root, item.workspace, cap.slug), cap);
      if (bad.length) fail('UNSAFE_CAPABILITY', `This cannot be accepted yet:\n- ${bad.join('\n- ')}`);
    }
    if (result.status === 'partial') fail('PARTIAL', 'The work is only partly done. Finish it, or report it as blocked with the reason.');
    item.reported = named(ctx, item, result);
    const snap = takeSnapshot(ctx, d, item, `built by ${w.id}`); noteLeftBehind(ctx, d, emit, item);
    acceptOutside(ctx, d, emit, item, snap, w, result); missingChanges(ctx, d, emit, item, snap, result);
    if (item.impl === 'assigned') move(item, 'impl', 'in_progress', '', at);
    move(item, 'impl', 'implemented', `${snap.files.length} file(s)`, at);
    move(item, 'verification', 'testing', '', at);
    return { next: 'test' };
  }
  // Fixer. What changed is measured from snapshots; the report only explains it. An undone edit in another task's file was
  // checked by the engine first, because it is outside this task's snapshot (DP-037c).
  closeStrays(ctx, d, emit);
  const open = findingsOf(d, item).filter((f) => ['OPEN', 'REOPENED'].includes(f.status) && isBlocking(ctx, f));
  const reported = new Map((result.fixes ?? []).map((f) => [f.finding, f]));
  // A fixer that could not go on says why; that reason is kept rather than asking for a report on every finding.
  const stopped = ['blocked', 'failed'].includes(result.status);
  const unknown = open.filter((f) => !reported.has(f.id));
  if (unknown.length && !stopped) fail('INCOMPLETE_FIX', `Report on every open finding. Missing: ${unknown.map((f) => f.id).join(', ')}.`);
  const before = d.snapshots[item.snapshot];
  item.reported = uniq([...(item.reported ?? []), ...named(ctx, item, result)]).slice(-300);
  const snap = takeSnapshot(ctx, d, item, `fixed by ${w.id}`); noteLeftBehind(ctx, d, emit, item);
  const changed = snap.tree !== before.tree;
  acceptOutside(ctx, d, emit, item, snap, w, result); missingChanges(ctx, d, emit, item, snap, result);
  const delta = changed ? ctx.git.changedBetween(before.commit, snap.commit) : [];
  for (const f of open) {
    const r = reported.get(f.id) ?? { result: 'not_fixed', explanation: clip(result.summary, 500), unreported: true }; f.attempts += 1;
    f.fixes = [...(f.fixes ?? []), { worker: w.id, from: before.id, to: snap.id, files: delta, result: r.result, explanation: r.explanation }];
    if (r.result === 'fixed' && changed) setFinding(ctx, f, 'FIXED', r.explanation);
    // "This finding is wrong" is settled once by an independent reviewer, not by asking the next fixer the same thing.
    else if (r.result === 'not_fixed' && !stopped && !r.unreported && f.source === 'review' && !f.disputed && r.explanation?.trim()) { f.disputed = w.id; setFinding(ctx, f, 'DISPUTED', r.explanation); }
  }
  if (result.status === 'blocked') {
    const cls = classifyFailure([...(result.blockers ?? []), result.summary].join('\n'));
    addBlocker(ctx, d, emit, { item: item.id, kind: 'technical', ...(cls ? { class: cls } : {}), title: clip((result.blockers ?? [])[0] ?? result.summary, 400), evidence: result.summary, source: w.id });
    return { next: 'blocked' };
  }
  const stuck = open.filter((f) => !UNCHECKED.has(f.status) && f.attempts >= ctx.config.review.attemptsPerFinding);
  if (stuck.length) return { next: 'escalate', reason: `${stuck.map((f) => f.id).join(', ')} could not be fixed in ${ctx.config.review.attemptsPerFinding} attempts${stopped ? `: ${clip(result.summary, 300)}` : ''}`, findings: stuck.map((f) => f.id) };
  if (!changed) {
    // A finding shared with another task (FO-11) may be fixed by that task: the check runs again, with the other task's files,
    // instead of asking this fixer once more. The attempt still counts, so a shared finding nobody fixes still escalates.
    if (open.some((f) => f.source === 'test' && f.joint?.length)) { move(item, 'verification', 'testing', 'a finding shared with another task: checked again', at); return { next: 'test' }; }
    if (!open.length || !open.every((f) => UNCHECKED.has(f.status))) return { next: 'fix' };
    move(item, 'verification', 'review', 'a finding is disputed', at); return { next: 'review' };
  }
  move(item, 'verification', 'testing', '', at);
  return { next: 'test' };
}

/**
 * Files changed outside the task's own list join it, and the reviewer checks why. In the shared folder that is not safe when
 * another task holds them, because both changes would mix. Separate working copies are merged later, with conflicts shown.
 */
function acceptOutside(ctx, d, emit, item, snap, w = null, result = {}) {
  // In the shared folder a file another task owns is never taken into this task's snapshot (workspace.mjs). When the agent
  // named it, it edited that task's file: a finding asks it to undo exactly its own edits there.
  // Named in the result, or changed by the agent's shell commands while their owner had no agent running (DP-037c). The finding
  // keeps the owner and the content the file had for it, so the engine can see when the edit is undone (closeStrays).
  const theirs = item.workspace ? [] : uniq([...(item.reported ?? []), ...(item.edited ?? [])]).filter((f) => !matchesAny(f, item.files) && !snap.outside.includes(f) && ownerOf(d, item, f));
  const open = new Set(findingsOf(d, item).filter((x) => ['OPEN', 'REOPENED', 'FIXED', 'DISPUTED'].includes(x.status)).map((x) => x.key));
  if (theirs.length && item.edited) item.edited = item.edited.filter((f) => !theirs.includes(f));
  for (const f of theirs) if (!open.has(`theirs:${f}`)) { const o = ownerOf(d, item, f); addFinding(ctx, d, emit, item, { key: `theirs:${f}`, owner: o.id, ref: ownerContent(ctx, d, o, f), severity: 'high', source: 'engine', category: 'scope', file: f, title: `Changed files that belong to another task: ${f}`, expected: 'Only files owned by this task change', actual: `${f} belongs to ${o.id}, which is working in the same folder`, correction: `Undo only your own edits in ${f}, never by restoring it from Git, and do not name it in your result. If this task needs a change there, say so in your summary`, evidence: `Snapshot ${snap.id}` }); }
  if (!snap.outside.length) return;
  const clash = snap.outside.filter((f) => owners(d).some((o) => o.id !== item.id && isCapability(o) === isCapability(item) && filesConflict(o.files, [f])));
  if (clash.length && !item.workspace) {
    addFinding(ctx, d, emit, item, { severity: 'high', source: 'engine', category: 'scope', title: `Changed files that belong to another task: ${clash.slice(0, 5).join(', ')}`, expected: 'Only files owned by this task change', actual: clash.join(', '), evidence: `Snapshot ${snap.id}` });
    return;
  }
  snap.outsideAccepted = true;
  item.files = uniq([...item.files, ...snap.outside]);
  // Why each file joined, from the agent's own words: a fixer's explanation of the fix that names it, else its summary (T8).
  const why = (f) => clip((result.fixes ?? []).filter((x) => (x.files ?? []).some((n) => toPosix(String(n)).endsWith(f))).map((x) => x.explanation).filter(Boolean).join('; ') || result.summary || '', 500);
  const at = nowIso(ctx.now());
  item.joined = [...(item.joined ?? []), ...snap.outside.map((file) => ({ file, reason: why(file), worker: w?.id ?? null, snapshot: snap.id, at }))].slice(-300);
  emit('task.files-added', { item: item.id, files: snap.outside, reasons: Object.fromEntries(snap.outside.map((f) => [f, why(f)])), worker: w?.id ?? null, snapshot: snap.id, summary: `${item.id} also changed ${snap.outside.slice(0, 5).join(', ')}. The reviewer will check why` });
}

/**
 * A file the agent's result names as changed whose change is not in the recorded content (ext2 iii): the task is not verified
 * while it is missing, and a blocker names it. Files another task holds get their own finding, and ignored files theirs from
 * the checks. The blocker closes by itself when a later snapshot holds the files.
 */
function missingChanges(ctx, d, emit, item, snap, result) {
  if (item.workspace) return;
  const ignored = (f) => { try { return ctx.git.zlist(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', f]).length > 0; } catch { return false; } };
  // Not missing: a file an earlier snapshot of the task changed and that is restored now (the restoring is the change), and a
  // file that already has a finding of its own (the user's draft in it, another task's, left out).
  const before = new Set(Object.values(d.snapshots).filter((x) => x.item === item.id).flatMap((x) => x.files ?? []));
  const known = new Set(findingsOf(d, item).filter((x) => SUPERSEDABLE_STRAY.has(x.status) && /^(?:mixed|unnamed|theirs|outside|ignored):/.test(x.key ?? '')).map((x) => x.key.replace(/^[a-z]+:/, '')));
  const missing = named(ctx, item, result).filter((f) => !f.startsWith('.devpilot/') && !snap.files.includes(f) && !before.has(f) && !known.has(f) && !ownerOf(d, item, f) && !ignored(f));
  const open = openBlockers(d).filter((b) => b.item === item.id && b.source === 'missing-change');
  if (!missing.length) { for (const b of open) resolveBlocker(ctx, d, emit, b.id, { resolution: 'The named files are part of the task now', by: 'engine' }); return; }
  if (open.some((b) => b.files?.join() === missing.join())) return;
  addBlocker(ctx, d, emit, { item: item.id, kind: 'technical', source: 'missing-change', title: `${item.id} names ${missing.slice(0, 5).join(', ')} as changed, but the recorded content does not hold that change`, evidence: `Snapshot ${snap.id}`, options: ['Make or restore the change; the task is checked again', 'The file is not needed: continue without it', 'Put the task on hold'], recommended: 'Make or restore the change; the task is checked again' }).files = missing;
}

function noteLeftBehind(ctx, d, emit, item) {
  const { mixed, unnamed, others } = leftBehind(scoped({ ...ctx, state: d }, item), item); const open = new Set(findingsOf(d, item).filter((f) => ['OPEN', 'REOPENED', 'DISPUTED', 'ACCEPTED_RISK'].includes(f.status)).map((f) => f.key));
  for (const f of mixed) if (!open.has(`mixed:${f}`)) addFinding(ctx, d, emit, item, { key: `mixed:${f}`, severity: 'high', title: `${f} holds uncommitted changes of the user from before the task`, file: f, expected: 'The task commits only its own work', actual: 'The file mixes the user\'s earlier changes with this task\'s change, so it is not committed', correction: `Undo only your own edits in ${f}, never by restoring it from Git, or do the work in another file. ${fs.existsSync(path.join(draftsDir(ctx, item), f)) ? `A copy of the user's draft is kept in .devpilot/drafts/${item.id}` : 'There is no copy of the user\'s draft, so keep every line that is not yours'}`, evidence: 'Content at the start of the task' });
  for (const f of unnamed) if (!open.has(`unnamed:${f}`)) addFinding(ctx, d, emit, item, { key: `unnamed:${f}`, severity: 'high', title: `${f} was edited by the task's agent, but the result does not name it`, file: f, expected: 'Every file the change needs is named and committed', actual: 'It is left out of the commit, so the commit may not work without it', correction: `If your change needs ${f}, name it in "files" of your result. Otherwise undo your edits to it`, evidence: 'git status of the project folder' });
  // Changed, but not by the agent's own edits: probably the user's. Left out of the commit, and the user is told.
  const left = others.filter((f) => !(item.leftOut ?? []).includes(f));
  if (left.length) { item.leftOut = uniq([...(item.leftOut ?? []), ...left]).slice(-100); emit('task.left-out', { item: item.id, summary: `${item.id} is committed without ${left.slice(0, 5).join(', ')}: changed while it ran, but not by its agent. Commit it yourself if it belongs to the change` }); }
}

export function escalate(ctx, d, emit, item, { reason, findings = [], options = ['Give guidance and continue fixing', 'Change the approach or split the task', 'Put the task on hold'] }) {
  addBlocker(ctx, d, emit, {
    item: item.id, kind: 'technical', title: `${item.id}: ${reason}`, source: 'review', findings,
    options, recommended: options[0],
  });
}

/** Turn test results into the next step. Failures become findings with stable IDs, and passing runs close them. */
export function recordTests(ctx, itemId, selection, results) {
  return ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d); const item = d.items[itemId]; const at = nowIso(ctx.now());
    if (item.verification !== 'testing') return { next: null };
    // A visual difference becomes one finding per screen and width; the failed check it explains needs no finding of its own.
    const visual = visualProblems(d, item, results);
    const failed = results.filter((r) => !['PASSED', 'VALID_REUSED'].includes(r.status) && !visual.covers.has(r.unit));
    // A check that fails while it reaches another task's uncommitted file waits for that task instead of becoming a finding (DP-037a).
    // When this task and the tasks it waits for wait for each other, the check ran again with their files (checkTogether).
    // Failing there too, the missing files do not explain it: it is this task's finding. Passing there, they wait (FO-4, FO-10).
    const foreign = failed.length ? selection.foreign?.(failed.map((r) => r.unit)) ?? [] : [];
    const peers = new Set(selection.togetherWith ?? []);
    const mutualOnly = (u) => selection.together?.[u]?.status === 'FAILED' && foreign.filter((w) => w.unit === u).every((w) => peers.has(w.owner));
    // The tasks in that wait whose own checks failed too share the finding: the result alone does not say whose files are
    // wrong (FO-11). Each fixer is told so, and the tasks are tested together again after the fixes.
    const jointPeers = [...peers].filter((id) => { const p = d.items[id]; return p && p.verification === 'testing' && checkWaitOf(d, p).length > 0; });
    const jointNote = (u) => { const t = selection.together[u]; return `Run together with the files of ${t.with.join(', ')}, it fails too (${t.evidence}), so their missing files do not explain it.${jointPeers.length ? ` The checks of ${jointPeers.join(', ')} fail on their own as well, so the cause may be in their files or in this task's: change only what is wrong in this task's files, and say so when nothing is` : ''}`; };
    const waiting = foreign.filter((w) => !mutualOnly(w.unit)); const waitUnits = new Set(waiting.map((w) => w.unit));
    // A check that loads a file of the user that Git does not have cannot pass in a check copy: the user is asked to commit the
    // file (the blocker below), and the check runs again then. It is not the task's finding.
    const userFiles = selection.outside?.user ?? [];
    const needsUser = (u) => { if (!userFiles.length) return false; const s = selection.selected.find((x) => x.unit.id === u); const c = s && (selection.sharedGraph ?? selection.graph).closure(s.unit); return !!c && (c.uncertain || userFiles.some((f) => c.files.has(f) || c.present?.has(f))); };
    const bad = failed.filter((r) => !waitUnits.has(r.unit) && !(selection.copy && needsUser(r.unit)));
    const problems = [
      ...visual.problems,
      // Routes the task serves against the approved API contract. Only checked for a supported framework.
      ...contractProblems(ctx, d, item, selection),
      ...bad.map((r) => ({ key: `test:${r.unit}`, severity: 'high', title: `${r.unit}: ${r.note ?? 'the check fails'}`, expected: 'The check passes', actual: r.note ?? `The check ended with status ${r.status}`, evidence: `${r.evidence}: .devpilot/evidence/${r.evidence}.log`, tests: [r.unit], ...(mutualOnly(r.unit) ? { correction: jointNote(r.unit), ...(jointPeers.length ? { joint: jointPeers } : {}) } : selection.copy ? { correction: 'The check ran in a check copy that holds only the committed files and this task\'s own files (and the folders of workspace.link). Ignored or untracked files, such as a local .env, are not there: if the check needs one, it fails there as it would on another computer' } : {}) })),
      ...selection.missing.map((m) => ({ key: `missing:${m}`, severity: 'high', title: `Required test ${m} does not exist`, expected: `${m} exists and passes`, actual: 'No such test was found', evidence: 'Test discovery' })),
      ...(selection.outside?.own ?? []).map((f) => ({ key: `outside:${f}`, severity: 'high', title: `${f} is used by the change but is not part of it`, expected: 'Every new file the change needs is part of its commit', actual: 'It exists only in the working folder, so the commit would not work for anybody else', correction: 'Name it in the files of your result if it belongs to the task, or stop using it', evidence: 'Imports of the changed files' })),
      ...(selection.ignored ?? []).map((f) => ({ key: `ignored:${f}`, severity: 'high', title: `${f} is left out by an ignore rule`, expected: 'Every file the task needs is part of the commit', actual: 'Git ignores it, so it would be missing for everybody else', correction: 'Move it to a place that is not ignored, or add an exception to .gitignore. Delete it if it is not needed', evidence: 'git ls-files --ignored' })),
      // Commits DevPilot did not make that no check covers are judged by their review; the combined checks still run (T11-a).
      // A change of documentation only needs no check: it is recorded as such (item.testing.notNeeded), never as passed.
      ...(!selection.selected.length && item.role !== 'documentation' && !item.inclusion && d.snapshots[item.snapshot].files.length && !proseOnly(d.snapshots[item.snapshot].files) ? [{ key: 'uncovered', severity: 'high', title: 'No test or check covers this change', expected: 'At least one automated check exercises the change', actual: 'Impact analysis found none', evidence: 'Test selection' }] : []),
    ];
    // Files of the user that the change needs: the user commits them, then the task is checked again.
    // In a check copy another task's tracked change was not there. The commit does not need it when a check that passed there
    // loads the importing file; otherwise the task is still committed after that task (DP-037b, FO-6).
    const passed = results.filter((r) => ['PASSED', 'VALID_REUSED'].includes(r.status)).map((r) => selection.selected.find((s) => s.unit.id === r.unit)).filter(Boolean);
    // Only what the check imports counts: a file it merely names (a path it reads, for example) is not loaded.
    const imported = (start) => { const seen = new Set(); const queue = [start]; while (queue.length) { const x = queue.pop(); if (seen.has(x)) continue; seen.add(x); queue.push(...(selection.graph.direct(x).imports ?? [])); } return seen; };
    const loaded = (from) => passed.some((s) => s.unit.file && imported(toPosix(s.unit.file)).has(from));
    const waits = (selection.outside?.waits ?? []).filter((w) => !(selection.copy && w.tracked && loaded(w.from)));
    const theirs = selection.outside?.user ?? []; item.after = uniq(waits.map((w) => w.task)); item.afterFiles = uniq(waits.map((w) => w.file));
    if (item.after.length) emit('task.waits', { item: item.id, summary: `${item.id} is committed after ${item.after.join(', ')}: it uses ${waits.map((w) => w.file).slice(0, 3).join(', ')}` });
    if (theirs.length && !problems.length) {
      const b = addBlocker(ctx, d, emit, { item: item.id, kind: 'decision', source: 'outside', title: `${item.id} uses ${theirs.slice(0, 3).join(', ')}, which Git does not have and its agent did not write`, evidence: 'Test selection: imports of the change', options: ['Commit the file yourself; the task is then checked again', 'Put the task on hold'], recommended: 'Commit the file yourself; the task is then checked again' });
      b.files = theirs; return { next: 'blocked' };
    }
    const mine = findingsOf(d, item).filter((f) => f.source === 'test');
    // The finding of a check is made or closed after its run was recorded, so the run is linked to it here.
    const link = (f) => { const r = results.find((x) => `test:${x.unit}` === f.key || String(f.key ?? '').startsWith(`visual:${x.unit}:`)); const e = r && d.evidence[r.evidence]; if (e?.item === item.id) e.findings = uniq([...(e.findings ?? []), f.id]); };
    // A risk the user accepted stays accepted: it is not closed as verified, and it is raised again only when it grew.
    for (const f of mine) if (!problems.some((p) => p.key === f.key) && !['VERIFIED', 'ACCEPTED_RISK'].includes(f.status)) { setFinding(ctx, f, 'VERIFIED', 'The check passes now'); link(f); }
    for (const p of problems) {
      let f = mine.find((x) => x.key === p.key);
      if (f) { setFinding(ctx, f, f.status === 'OPEN' ? 'OPEN' : 'REOPENED', p.actual); f.evidence = p.evidence; f.title = p.title; if (p.measured) Object.assign(f, { severity: p.severity, must: p.must, measured: p.measured, actual: p.actual, correction: p.correction }); }
      else f = addFinding(ctx, d, emit, item, { category: 'tests', ...p, source: 'test' });
      link(f);
    }
    // FO-11: each task in the wait whose own check failed gets the same finding, and goes to its fixer instead of waiting.
    const togetherFailed = failed.map((r) => r.unit).filter(mutualOnly);
    if (togetherFailed.length) for (const id of jointPeers) {
      // The peer's own waiting checks are its finding, with the evidence of the run together.
      const p = d.items[id]; const t = selection.together[togetherFailed[0]]; const ev = togetherFailed.map((u) => selection.together[u].evidence).join(', ');
      for (const u of p.checkWait.units ?? []) {
        const key = `test:${u}`; const prior = findingsOf(d, p).find((f) => f.source === 'test' && f.key === key);
        const fields = { title: `${u}: fails, and ${item.id}'s check fails together with this task's files too`, actual: `It fails in this task's check copy, where ${item.id}'s files are missing. Run with both tasks' files, ${togetherFailed.join(', ')} of ${item.id} fails as well (${ev})`, evidence: `${t.evidence}: .devpilot/evidence/${t.evidence}.log`, correction: `The checks of this task and of ${item.id} fail, also with both tasks' files, so the cause may be in this task's files or in ${item.id}'s: change only what is wrong in this task's files, and say so when nothing is`, joint: [item.id] };
        if (prior) { setFinding(ctx, prior, prior.status === 'OPEN' ? 'OPEN' : 'REOPENED', fields.actual); Object.assign(prior, fields); }
        else addFinding(ctx, d, emit, p, { category: 'tests', key, severity: 'high', expected: 'The check passes', tests: [u], ...fields, source: 'test' });
      }
      delete p.checkWait; move(p, 'verification', 'fixing', `its check and ${item.id}'s fail together`, ctx.now());
    }
    if (waiting.length) {
      const tasks = uniq(waiting.map((w) => w.owner)); const files = uniq(waiting.map((w) => w.file)); const was = item.checkWait;
      // A run together is remembered for exactly these snapshots: the engine asks for one again only when one of them changes.
      const together = selection.togetherWith ? { with: selection.togetherWith, key: togetherKey(d, [item.id, ...selection.togetherWith]) } : was?.snapshot === item.snapshot && was.together ? { ...was.together } : null;
      item.checkWait = { tasks, files: files.slice(0, 50), units: [...waitUnits].slice(0, 50), snapshot: item.snapshot, since: was?.snapshot === item.snapshot ? was.since : at, ...(together ? { together: { with: together.with, key: together.key } } : {}) };
      if (!was || was.snapshot !== item.snapshot || was.tasks.join() !== tasks.join()) emit('task.waits', { item: item.id, tasks, files, summary: `${item.id} waits for ${tasks.join(', ')}: ${[...waitUnits].slice(0, 3).join(', ')} fail${waitUnits.size === 1 ? 's' : ''} while ${files.slice(0, 3).join(', ')} hold${files.length === 1 ? 's' : ''} uncommitted changes of ${tasks.join(', ')}. Checked again when ${tasks.length === 1 ? 'it is' : 'they are'} committed or give the files up` });
    } else delete item.checkWait;
    const cost = runSummary(d, results);
    item.testing = { at, failedRerun: cost.failedRerun, avoidedMs: cost.avoidedMs, ...(!selection.selected.length && proseOnly(d.snapshots[item.snapshot]?.files ?? []) ? { notNeeded: 'documentation only: no check needed' } : {}), selected: selection.selected.length, total: selection.total, executed: results.filter((r) => r.status !== 'VALID_REUSED').length, reused: results.filter((r) => r.status === 'VALID_REUSED').length, avoided: selection.total - selection.selected.length, selectionMs: selection.selectionMs, results: results.map((r) => ({ unit: r.unit, status: r.status, evidence: r.evidence, why: waitUnits.has(r.unit) ? `waits for ${uniq(waiting.filter((w) => w.unit === r.unit).map((w) => w.owner)).join(', ')}` : r.why ?? r.reason })) };
    const t = d.meta.testTotals ?? { executed: 0, reused: 0, avoided: 0, ms: 0 };
    d.meta.testTotals = { executed: t.executed + item.testing.executed, reused: t.reused + item.testing.reused, avoided: t.avoided + item.testing.avoided, ms: t.ms + results.reduce((s, r) => s + (r.durationMs ?? 0), 0) };
    emit('task.tested', { item: item.id, summary: `${item.id}: ${item.testing.notNeeded ?? cost.text}, ${problems.length} problem(s)` });
    // Before the first review, failures go to the reviewer too, so one fix round can cover everything.
    // A visual difference within three times the threshold blocks only when the severity setting says so. One that does not
    // block is not sent to a fixer (who would have nothing to fix); the reviewers and the user see it.
    const blocking = problems.filter((p) => isBlocking(ctx, { source: 'test', ...p }));
    // A task never goes to review while a check waits: it stays in testing until the wait ends, unless something else needs fixing.
    if (waiting.length && !blocking.length) return { next: 'wait' };
    if (!waiting.length && (!blocking.length || item.cycle === 0)) { move(item, 'verification', 'review', '', ctx.now()); return { next: 'review' }; }
    const stuck = findingsOf(d, item).filter((f) => f.source === 'test' && ['OPEN', 'REOPENED'].includes(f.status) && isBlocking(ctx, f) && f.attempts >= ctx.config.review.attemptsPerFinding);
    move(item, 'verification', 'fixing', `${blocking.length} failing check(s)`, ctx.now());
    if (stuck.length) { escalate(ctx, d, emit, item, { reason: `${stuck.map((f) => f.id).join(', ')} still fail after ${ctx.config.review.attemptsPerFinding} attempts`, findings: stuck.map((f) => f.id) }); return { next: 'escalate' }; }
    return { next: 'fix' };
  });
}
