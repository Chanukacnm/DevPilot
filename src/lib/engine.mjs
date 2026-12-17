// The engine loop. Everything that does not need a language model happens here: reconciling, testing, verifying,
// committing, delivering and choosing what starts next. advance() is quick and runs in the coordinator's turn.
// run() does the slow parts in one background process and ends as soon as the coordinator has something to start.
import fs from 'node:fs';
import { DevPilotError, fail, hashOf, nowIso } from './util.mjs';
import { leaves } from './plan.mjs';
import { isVerified, move } from './lifecycle.mjs';
import { addFinding, readyToVerify, verificationProblems } from './review.mjs';
import { runChecks, taskSelection } from './testing.mjs';
import { commitTask, findUnexpectedCommits, rebaseOntoHead } from './commit.mjs';
import { takeSnapshot, taskDir } from './workspace.mjs';
import { addBlocker, applyDecision, clearGate, openBlockers, pruneBlockers } from './blockers.mjs';
import { approvalCheck, requestApproval } from './approvals.mjs';
import { ACTIVE, activeWorkers, builderObstacle, candidates, capacity, dispatch, reapWorkers, recordTests } from './workers.mjs';
import { claimCoordinator } from './context.mjs';
import { afterPlanning, dispatchStage, importConfigured, nextStage } from './bootstrap.mjs';
import { restricted } from './activation.mjs';
import { isCapability, scoped } from './spaces.mjs';
import { deliveryDue, deliverOnce } from './delivery.mjs';
import { syncTeam } from './team.mjs';
import { reconcileCapabilities } from './capabilities.mjs';
import { writeDocuments } from './documents.mjs';
import { runnerAlive } from './report.mjs';
import { desktopNotices } from './notify.mjs';

export const running = (d) => (d.meta.run?.state ?? 'running') === 'running';

/** Apply answers the user has given. Each is applied once. */
function applyAnswers(ctx, d, emit) {
  for (const a of Object.values(d.approvals)) {
    if (a.applied || !['approved', 'rejected'].includes(a.status)) continue;
    a.applied = nowIso(ctx.now());
    if (a.kind === 'decision') applyDecision(ctx, d, emit, a.decision);
    if (a.kind === 'gate' && a.status === 'approved') { try { clearGate(ctx, d, emit, a.gate, { approval: a.id, evidence: `Approved by the user in ${a.id}` }); } catch (e) { a.problem = e.message; } }
    if (a.kind === 'commit' && d.commits[a.decision]) d.commits[a.decision].status = a.status === 'approved' ? 'accepted' : 'excluded';
    if (a.kind === 'amend' && a.status === 'approved' && d.prs[a.item]) d.prs[a.item].amend = a.items;
  }
}

function askAboutCommits(ctx, d, emit) {
  if (!ctx.config.delivery.authorized) return;
  for (const c of Object.values(d.commits)) {
    if (c.status !== 'unexpected' || c.asked) continue;
    c.asked = true;
    requestApproval(ctx, d, emit, { kind: 'commit', title: `Include commit ${c.sha.slice(0, 10)} in delivery`, decision: c.sha, binding: c.sha, details: [`"${c.subject}" was not made by DevPilot Flow, so it has not been reviewed`, `Files: ${c.files.slice(0, 10).join(', ')}`, 'Reject to leave it out of pull requests. It stays in your branch either way'] });
  }
}

/** Bring the state in line with reality. Cheap, idempotent and safe to run at any time. */
export function reconcile(ctx) {
  return ctx.store.transact((d, emit) => {
    ctx.assertCoordinator(d);
    d.meta.branch ??= { name: ctx.git.branch(), baseline: ctx.git.head(), lastSeen: ctx.git.head(), hold: null };
    d.meta.branch.name ??= ctx.git.branch();
    reapWorkers(ctx, d, emit); applyAnswers(ctx, d, emit); pruneBlockers(ctx, d, emit);
    importConfigured(ctx, d, emit);
    findUnexpectedCommits(ctx, d, emit); askAboutCommits(ctx, d, emit);
    reconcileCapabilities({ ...ctx, state: d }, d, emit);
    if (ctx.config.mode === 'strict') {
      const ok = approvalCheck(ctx, d); const asked = Object.values(d.approvals).filter((a) => a.kind === 'task' && a.status === 'pending').length;
      for (const i of leaves(d.items).filter((x) => x.impl === 'proposed' && !isCapability(x) && !ok(x)).slice(0, Math.max(0, 10 - asked))) if (!Object.values(d.approvals).some((a) => a.kind === 'task' && a.item === i.id && a.binding === i.scope)) requestApproval(ctx, d, emit, { kind: 'task', title: `Implement ${i.id}: ${i.title}`, item: i.id, binding: i.scope, details: i.acceptance.map((x) => `${x.id}: ${x.text}`) });
    }
    const mark = progressMark(d); if (d.meta.progressMark !== mark) { d.meta.progressMark = mark; d.meta.lastProgress = nowIso(ctx.now()); }
  });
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
    if (it.hold || !readyToVerify(ctx, ctx.state, it)) continue;
    const s = scoped(ctx, it); const problems = verificationProblems(s, ctx.state, it); const codes = new Set(problems.map((p) => p.code));
    if (codes.has('APPROVAL') && codes.size === 1) continue; // continues when the changed scope is approved
    ctx.store.transact((d, emit) => {
      ctx.assertCoordinator(d); const item = d.items[it.id];
      if (!readyToVerify(ctx, d, item) || item.snapshot !== it.snapshot) return;
      if (!problems.length) { move(item, 'verification', 'verified', '', ctx.now()); emit('task.verified', { item: item.id, summary: `${item.id} is verified after ${item.cycle} reviews` }); n++; return; }
      if (codes.has('CHANGED')) { takeSnapshot(scoped({ ...ctx, state: d }, item), d, item, 'changed after review'); move(item, 'verification', 'testing', 'the files changed after the last review', ctx.now()); return; }
      if (codes.size === 1 && codes.has('TESTS') && (item.retests ?? 0) < 3) { item.retests = (item.retests ?? 0) + 1; move(item, 'verification', 'testing', 'a check needs a current result', ctx.now()); return; }
      addBlocker(ctx, d, emit, { item: item.id, kind: codes.has('SECRETS') ? 'security' : 'technical', title: `${item.id} cannot be verified: ${problems[0].text}`, evidence: problems.map((p) => p.text).join('\n'), source: 'verification' });
    });
  }
  return n;
}

/** Commit every verified task. A task that conflicts with newer commits goes back to a fixer with the conflict marked. */
export function commitVerified(ctx) {
  const made = [];
  if (!ctx.config.commits.auto || restricted(ctx.state, 'commits')) return made;
  for (const it of leaves(ctx.state.items).filter((i) => isVerified(i) && i.delivery === 'none').sort((a, b) => (a.history.at(-1).at < b.history.at(-1).at ? -1 : 1))) {
    const s = scoped(ctx, it);
    try {
      const sha = commitTask(s, it.id); if (sha) made.push({ item: it.id, sha });
      ctx.store.transact((d, emit) => { for (const b of openBlockers(d)) if (b.source === 'commit' && b.item === it.id) { b.status = 'resolved'; b.resolution = 'Committed'; b.closedAt = nowIso(ctx.now()); emit('blocker.resolved', { item: it.id, summary: `${b.id} no longer applies` }); } });
    } catch (e) {
      if (!(e instanceof DevPilotError)) throw e;
      if (['FENCED', 'NOT_COORDINATOR'].includes(e.code)) throw e;
      if (e.code === 'CONFLICT') {
        const moved = rebaseOntoHead(s, it, e.details);
        ctx.store.transact((d, emit) => {
          const item = d.items[it.id]; item.base = moved.base; item.conflictPatch = moved.patch; move(item, 'verification', 'testing', 'conflict with newer commits', ctx.now());
          takeSnapshot(scoped({ ...ctx, state: d }, item), d, item, 'moved onto newer commits, with conflicts');
          addFinding(ctx, d, emit, item, { severity: 'high', source: 'engine', category: 'conflict', title: `Conflict with newer commits in ${moved.files.join(', ')}`, expected: 'Both changes work together and no conflict markers remain', actual: 'The same lines were changed by another task', evidence: `Earlier version: ${moved.patch}`, file: moved.files[0] });
          move(item, 'verification', 'fixing', 'conflict', ctx.now());
        });
        continue;
      }
      if (e.code === 'NOT_VERIFIED') { ctx.store.transact((d) => { const item = d.items[it.id]; if (isVerified(item)) { const t = takeSnapshot(scoped({ ...ctx, state: d }, item), d, item, 'changed before commit'); move(item, 'verification', 'testing', t.id, ctx.now()); } }); continue; }
      ctx.store.transact((d, emit) => addBlocker(ctx, d, emit, { item: it.id, kind: ['SECRETS', 'IDENTITY'].includes(e.code) ? 'security' : 'technical', title: e.message, source: 'commit' }));
    }
  }
  return made;
}

export const pendingTests = (d) => leaves(d.items).filter((i) => i.verification === 'testing' && !i.hold);
export async function testTask(ctx, id) {
  const it = ctx.state.items[id]; const s = scoped(ctx, it);
  const selection = taskSelection(s, it);
  const results = await runChecks(s, { dir: taskDir(ctx, it), selection, item: it });
  // The content can change while tests run, for example in a shared folder. Then the results belong to older content.
  if (ctx.state.items[id].snapshot !== it.snapshot) return null;
  return recordTests(ctx, id, selection, results);
}

/** One quick pass. Returns what the coordinator has to do now. */
export async function advance(ctx, { takeover = false } = {}) {
  claimCoordinator(ctx, { takeover });
  if (ctx.config.team.enabled) { try { await syncTeam(ctx); } catch (e) { if (e.name !== 'DevPilotError') throw e; ctx.store.transact((d) => { d.meta.team = { ...d.meta.team, error: e.message, sharedRemaining: 0 }; }); } }
  reconcile(ctx); settle(ctx); commitVerified(ctx);
  const d0 = ctx.state; let started = []; let skipped = [];
  if (running(d0)) {
    const stage = nextStage(d0) && !restricted(d0, 'agents') ? ctx.store.transact((d, emit) => { ctx.assertCoordinator(d); return dispatchStage(ctx, d, emit); }) : null;
    if (stage) started.push(stage);
    ctx.store.transact((d, emit) => { afterPlanning(ctx, d, emit); });
    if (ctx.config.mode !== 'advisory') { const r = dispatch(ctx); started = [...started, ...r.started]; skipped = r.skipped; }
    // Tickets handed out earlier but never used are repeated, so an interrupted turn loses nothing.
    const again = Object.values(ctx.state.workers).filter((w) => w.status === 'reserved' && !w.toolUseId && !started.some((s) => s.id === w.id));
    started = [...again, ...started];
  }
  if (started.length) noteIdle(ctx, false); else reportStalled(ctx);
  const d = ctx.state; writeDocuments(ctx);
  return { started, skipped, capacity: capacity(ctx, d), runner: runnerNeeded(ctx, d), ...waiting(ctx, d) };
}

/**
 * Work that should move but does not, with nothing running, nothing to start and nothing asked. That is always a mistake
 * somewhere, so it is reported instead of looking like the end of the work.
 */
export function reportStalled(ctx) {
  const d0 = ctx.state;
  if (!running(d0) || ctx.config.mode === 'advisory' || restricted(d0, 'agents') || restricted(d0, 'commits') || activeWorkers(d0).length || pendingTests(d0).length || startable(ctx, d0).length || Object.values(d0.approvals).some((a) => a.status === 'pending')) return [];
  const approved = approvalCheck(ctx, d0); const stuck = leaves(d0.items).filter((i) => !i.hold && (isVerified(i) ? i.delivery === 'none' && ctx.config.commits.auto : i.verification !== 'none' || ['implemented', 'assigned', 'in_progress'].includes(i.impl)) && approved(i));
  if (!stuck.length) return [];
  return ctx.store.transact((d, emit) => stuck.map((i) => {
    const why = isVerified(i) ? ['it is verified but was not committed'] : verificationProblems(scoped(ctx, i), d, i).map((p) => p.text);
    return addBlocker(ctx, d, emit, { item: i.id, kind: 'technical', title: `${i.id} stopped moving without a known reason`, evidence: `State: ${i.impl}, ${i.verification}, ${i.delivery}, review ${i.cycle}\n${why.join('\n')}`, source: 'stalled' });
  }));
}

/** Is there slow work for the background process, and is nobody doing it? */
export function runnerNeeded(ctx, d = ctx.state) {
  if (!running(d) || runnerAlive(ctx, d)) return false;
  return pendingTests(d).length > 0 || !!deliveryDue(ctx, d, { ignoreTime: true });
}

function waiting(ctx, d) {
  return { approvals: Object.values(d.approvals).filter((a) => a.status === 'pending'), blockers: openBlockers(d), workers: activeWorkers(d), run: d.meta.run ?? { state: 'running' } };
}

/** Work a coordinator could start right now. The stop hook and the background process both ask this. */
export function startable(ctx, d = ctx.state) {
  if (!running(d) || restricted(d, 'agents')) return [];
  const free = capacity(ctx, d).free; const reserved = Object.values(d.workers).filter((w) => w.status === 'reserved' && !w.toolUseId).map((w) => ({ id: w.item ?? w.stage, role: w.role }));
  if (free <= 0) return reserved;
  const out = [...reserved]; const s = nextStage(d); if (s && s.attempts < 3) out.push({ id: s.id, role: 'stage' });
  if (ctx.config.mode !== 'advisory') {
    // Uses the same rules as dispatch, on a copy, so "ready" always means it would really start.
    const reviewers = capacity(ctx, d).reviewers; let r = reviewers;
    for (const c of candidates(ctx, d)) { if (c.role === 'reviewer' && r++ >= ctx.config.concurrency.reviewers) continue; if (c.role === 'builder' && builderObstacle(ctx, d, c.item)) continue; out.push({ id: c.item.id, role: c.role }); }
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
  ctx.store.transact((d) => {
    ctx.assertCoordinator(d);
    if (runnerAlive(ctx, d) && d.meta.runner.pid !== process.pid) fail('RUNNER_ACTIVE', 'The background process is already running.');
    d.meta.runner = { pid: process.pid, at: nowIso(ctx.now()), since: nowIso(ctx.now()) };
  });
  ctx.fence ??= ctx.state.meta.coordinator.fence;
  const beat = setInterval(() => { try { ctx.store.transact((d) => { if (d.meta.runner?.pid === process.pid) { ctx.assertCoordinator(d); d.meta.runner.at = nowIso(ctx.now()); } }); } catch { /* the next beat tries again */ } }, 45_000); beat.unref?.();
  const before = new Set(Object.values(ctx.state.approvals).filter((a) => a.status === 'pending').map((a) => a.id)); const blocked = new Set(openBlockers(ctx.state).map((b) => b.id));
  try {
    for (let seen = -1, full = 0; ;) {
      if (signal?.aborted) return 'stopped';
      const size = fs.statSync(ctx.store.journalFile).size; const nothingNew = size === seen && Date.now() - full < 60_000 && !deliveryDue(ctx, ctx.state);
      if (nothingNew) { await sleep(2000); continue; }
      full = Date.now();
      if (!running(ctx.state)) return ctx.state.meta.run.state;
      reconcile(ctx); settle(ctx); for (const c of commitVerified(ctx)) log(`${c.item} committed (${c.sha.slice(0, 10)})`);
      const tests = pendingTests(ctx.state);
      if (tests.length) {
        // Testing goes on while agents are started: hand control back first if there is free capacity.
        await Promise.all(tests.slice(0, Math.max(1, ctx.config.concurrency.testRunners)).map(async (t) => { const r = await testTask(ctx, t.id); log(`${t.id} tested: ${r?.next ?? 'content changed, again'}`); }));
        settle(ctx); commitVerified(ctx);
        if (startable(ctx).length) return 'work is ready';
        continue;
      }
      if (startable(ctx).length) return 'work is ready';
      const due = deliveryDue(ctx, ctx.state);
      if (due) { const r = await deliverOnce(ctx, { provider, log }); if (r.changed) continue; }
      reportStalled(ctx); const d = ctx.state;
      const news = [...Object.values(d.approvals).filter((a) => a.status === 'pending' && !before.has(a.id)).map((a) => a.id), ...openBlockers(d).filter((b) => !blocked.has(b.id)).map((b) => b.id)];
      if (news.length) return `needs attention: ${news.join(', ')}`;
      const agents = Object.values(d.workers).some((w) => ACTIVE.has(w.status)); const prs = !!deliveryDue(ctx, d, { ignoreTime: true });
      if (!agents && !prs) return 'nothing left to do';
      if (!watch) return agents ? 'waiting for agents' : 'waiting for a pull request';
      desktopNotices(ctx);
      seen = fs.statSync(ctx.store.journalFile).size; // agents finishing and answers from the user arrive as new entries
    }
  } finally {
    clearInterval(beat); desktopNotices(ctx);
    ctx.store.transact((d) => { if (d.meta.runner?.pid === process.pid) d.meta.runner = null; });
  }
}

export function setRun(ctx, state, reason = '') {
  return ctx.store.transact((d, emit) => {
    const at = nowIso(ctx.now()); if (d.meta.run?.state === state) return d.meta.run;
    d.meta.run = { state, reason, since: at }; emit(`run.${state}`, { summary: state === 'running' ? 'Work continues' : `Work is ${state}${reason ? `: ${reason}` : ''}` });
    return d.meta.run;
  });
}
