// Task state. Implementation, verification, delivery and activation are separate facts, because "done" means something
// different in each. effective() turns them into the one label that every screen shows.
import { fail, nowIso } from './util.mjs';
import { ancestors, effectiveDeps, featureLayers, isFeature, leaves } from './plan.mjs';

const MOVES = {
  impl: {
    proposed: ['ready', 'assigned', 'implemented'],
    ready: ['assigned', 'proposed', 'implemented'],
    assigned: ['in_progress', 'implemented', 'ready', 'interrupted', 'failed'],
    in_progress: ['implemented', 'interrupted', 'failed', 'ready'],
    implemented: ['assigned', 'proposed', 'ready'],
    interrupted: ['assigned', 'ready', 'implemented'],
    failed: ['assigned', 'ready'],
  },
  verification: {
    none: ['testing', 'review'],
    testing: ['review', 'fixing', 'none'],
    review: ['testing', 'fixing', 'verified', 'none'],
    fixing: ['testing', 'review', 'none'],
    verified: ['testing', 'none'],
  },
  delivery: {
    none: ['committed'],
    committed: ['queued', 'held', 'none'],
    queued: ['pr_open', 'committed', 'merged', 'held'],
    held: ['queued', 'committed', 'pr_open', 'merged'],
    pr_open: ['merged', 'queued', 'held'],
    merged: ['none'],
  },
  activation: { not_applicable: ['gated'], gated: ['approved', 'not_applicable'], approved: ['active', 'gated', 'not_applicable'], active: ['gated'] }, // gated → not_applicable: the user removed the last production gate
};

export function move(item, dimension, to, reason = '', now = Date.now()) {
  const from = item[dimension];
  if (from === to) return false;
  if (!MOVES[dimension]?.[from]?.includes(to)) fail('BAD_TRANSITION', `${item.id}: ${dimension} cannot go from "${from}" to "${to}".`);
  item[dimension] = to;
  item.history = [...(item.history ?? []), { at: nowIso(now), event: `${dimension}: ${from} → ${to}`, ...(reason ? { note: reason } : {}) }].slice(-200);
  return true;
}

export const isVerified = (i) => i.verification === 'verified';
/** A dependency is met once its code is verified and committed, because that is what dependants build on. */
// A verified task whose content is already in the branch through a commit DevPilot did not make counts too (ext2 iv, FO-2).
export const satisfiesDependents = (i) => isVerified(i) && (i.delivery !== 'none' || !!i.contentIn?.commits?.length);

const WAITS_ONLY_LATER = new Set(['qa', 'live-integration', 'uat', 'release', 'production']); // these hold acceptance, release and activation, never implementation

/**
 * The phases of a task in order. Implementation, technical verification and delivery always apply. Quality assurance, a test against
 * live services, acceptance by people, release readiness and production apply when the plan gives the task a gate of that kind.
 */
export function phases(item) {
  const gate = (kind) => { const gs = (item.gates ?? []).filter((g) => g.kind === kind); return !gs.length ? 'not_applicable' : gs.every((g) => g.status === 'cleared') ? 'done' : 'waiting'; };
  return [
    { phase: 'implementation', status: item.impl === 'implemented' ? 'done' : item.impl },
    { phase: 'technical verification', status: isVerified(item) ? 'done' : item.verification },
    { phase: 'quality assurance', status: gate('qa') },
    { phase: 'live integration', status: gate('live-integration') },
    { phase: 'user acceptance', status: gate('uat') },
    { phase: 'delivery', status: item.delivery === 'merged' ? 'done' : item.delivery },
    { phase: 'release readiness', status: gate('release') },
    { phase: 'production', status: item.activation === 'active' ? 'done' : item.activation },
  ];
}
export function openGates(state, item) {
  const out = [];
  for (const n of ancestors(state.items, item)) {
    for (const g of n.gates ?? []) {
      if (WAITS_ONLY_LATER.has(g.kind) || g.status === 'cleared') continue;
      out.push({ ...g, item: n.id });
    }
  }
  return out;
}

export function heldBy(state, item) {
  for (const n of ancestors(state.items, item)) if (n.hold) return { ...n.hold, item: n.id };
  return null;
}

const STARTABLE = new Set(['proposed', 'ready', 'interrupted', 'failed']);
/** The single answer to "can this start?". The scheduler, status, dashboard and stop hook all use it. */
export function readiness(state, item, { approved = () => true, deps = null } = {}) {
  if (isVerified(item)) return { ready: false, why: 'verified' };
  const hold = heldBy(state, item);
  if (hold) return { ready: false, why: hold.kind, detail: hold.reason, on: [hold.item] };
  const gates = openGates(state, item);
  if (gates.length) return { ready: false, why: 'gate', detail: gates.map((g) => g.title).join('; '), gates };
  if (!approved(item)) return { ready: false, why: 'approval', detail: 'Waiting for approval' };
  const waiting = (deps ?? effectiveDeps(state.items, item)).filter((d) => !state.items[d] || !satisfiesDependents(state.items[d]));
  if (waiting.length) return { ready: false, why: 'dependency', detail: `Waiting for ${waiting.slice(0, 5).join(', ')}${waiting.length > 5 ? ` and ${waiting.length - 5} more` : ''}`, on: waiting };
  if (!STARTABLE.has(item.impl)) return { ready: false, why: 'started' };
  return { ready: true, why: 'ready' };
}

export const LABEL = {
  deferred: 'Deferred', on_hold: 'On hold', blocked: 'Blocked', approval: 'Awaiting approval', gate: 'Blocked', dependency: 'Waiting for dependencies', ready: 'Ready',
  assigned: 'Assigned', in_progress: 'In progress', testing: 'Testing', fixing: 'Bug fixing', verified: 'Ready for commit', committed: 'Committed', queued: 'Queued for delivery',
  held: 'Delivery on hold', pr_open: 'PR open', merged: 'Completed', failed: 'Failed', interrupted: 'Interrupted',
};

/** What the commit that holds a verified task's content waits for, by what is recorded of it (VF-1). */
// Ordered from the least cleared: with several commits, the one that holds the task back longest is named.
const IN_COMMIT = { held: 'which is held', unexpected: 'which DevPilot did not make and has not checked or reviewed yet', none: 'which DevPilot has not checked or reviewed yet', evaluating: 'whose checks and review are running', excluded: 'which is left out of pull requests', included: 'which is included in delivery', 'in-target': 'which the target branch already holds', verified: 'which is verified' };
const ORDER = Object.keys(IN_COMMIT);
export function inCommitText(state, shas) {
  const statusOf = (sha) => (IN_COMMIT[state?.commits?.[sha]?.status] ? state.commits[sha].status : 'none');
  const sha = [...shas].sort((a, b) => ORDER.indexOf(statusOf(a)) - ORDER.indexOf(statusOf(b)))[0]; const status = statusOf(sha);
  const blocker = status === 'held' && Object.values(state?.blockers ?? {}).some((b) => b.status === 'open' && b.source === 'commit-held' && b.commit === sha);
  const where = shas.length > 1 ? `${shas.length} commits; commit ${sha.slice(0, 10)}` : `commit ${sha.slice(0, 10)}`;
  return `Verified; its content is in ${where}, ${IN_COMMIT[status]}${blocker ? '; see its blocker' : ''}`;
}

/** One label and one group per task. group is one of: completed, verified, active, ready, waiting, blocked, failed, deferred. */
export function effective(state, item, opts) {
  if (isVerified(item)) {
    if (item.delivery === 'none' && item.inCommit?.sha) return { key: 'verified', label: inCommitText(state, [item.inCommit.sha]), group: 'verified' };
    if (item.delivery === 'none' && item.contentIn?.commits?.length) return { key: 'verified', label: inCommitText(state, item.contentIn.commits), group: 'verified' };
    const key = item.delivery === 'none' ? 'verified' : item.delivery;
    return { key, label: LABEL[key], group: item.delivery === 'merged' ? 'completed' : 'verified' };
  }
  const r = readiness(state, item, opts);
  if (['deferred', 'on_hold', 'blocked'].includes(r.why)) return { key: r.why, label: LABEL[r.why], group: r.why === 'deferred' ? 'deferred' : 'blocked', detail: r.detail };
  // A check that fails on another task's uncommitted files waits for that task (DP-037a).
  if (item.verification === 'testing' && item.checkWait && item.checkWait.snapshot === item.snapshot && item.checkWait.tasks?.length) return { key: 'testing', label: `Waits for ${item.checkWait.tasks.join(', ')}`, group: 'waiting', detail: `checks run again when ${item.checkWait.tasks.length > 1 ? 'they are' : 'it is'} committed: ${item.checkWait.files.slice(0, 3).join(', ')}` };
  if (item.verification === 'testing') return { key: 'testing', label: item.cycle ? 'Re-testing' : LABEL.testing, group: 'active' };
  if (item.verification === 'fixing') return { key: 'fixing', label: LABEL.fixing, group: 'active', detail: `after review ${item.cycle}` };
  if (item.verification === 'review') return { key: 'review', label: `Review ${item.cycle + 1}`, group: 'active' };
  if (item.impl === 'assigned' || item.impl === 'in_progress') return { key: item.impl, label: LABEL[item.impl], group: 'active' };
  if (r.why === 'gate') return { key: 'gate', label: LABEL.gate, group: 'blocked', detail: r.detail };
  if (r.why === 'approval') return { key: 'approval', label: LABEL.approval, group: 'waiting', detail: r.detail };
  if (r.why === 'dependency') return { key: 'dependency', label: LABEL.dependency, group: 'waiting', detail: r.detail };
  if (item.impl === 'failed') return { key: 'failed', label: LABEL.failed, group: 'failed' };
  if (item.impl === 'interrupted') return { key: 'interrupted', label: LABEL.interrupted, group: 'ready' };
  if (item.impl === 'implemented') return { key: 'testing', label: 'Implemented, not tested yet', group: 'active' };
  return { key: 'ready', label: LABEL.ready, group: 'ready' };
}

export function rows(state, opts = {}) {
  const all = leaves(state.items);
  return all.map((item) => ({ item, e: effective(state, item, { ...opts, deps: effectiveDeps(state.items, item, all) }) }));
}

// ---- features ----------------------------------------------------------------------------------------------------------

const left = (state, x) => x.deferred === true || x.cancelled === true || ['deferred', 'cancelled'].includes(heldBy(state, x)?.kind);
/** The pull request a task was delivered in last: an open or merged one. */
const prOf = (state, id) => Object.values(state.prs ?? {}).filter((p) => (p.items ?? []).includes(id) && !['creating', 'closed'].includes(p.state)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).at(-1) ?? null;
const few = (ids) => `${ids.slice(0, 6).join(', ')}${ids.length > 6 ? ` and ${ids.length - 6} more` : ''}`;

/**
 * A feature in separate states, each from its own records and never one from another. Implementation is complete only
 * when every layer the feature names has a task and every task below it is verified. Acceptance comes from the
 * user-acceptance gates, the pull request approval from provider data (`live` says whether the provider is a real one),
 * the merge from delivery, and production readiness from the release and production gates after the merge.
 */
export function featureState(state, feature, { live = false } = {}) {
  const { tasks, layers } = featureLayers(state.items, feature, leaves(state.items));
  const active = tasks.filter((x) => !left(state, x)); const ids = new Set(active.map((x) => x.id));
  const perLayer = layers.map((l) => { const t = l.tasks.filter((id) => ids.has(id)); return { layer: l.layer, tasks: t, verified: t.filter((id) => isVerified(state.items[id])).length }; });
  const missing = perLayer.filter((l) => !l.tasks.length).map((l) => l.layer); const unverified = active.filter((x) => !isVerified(x)).map((x) => x.id);
  const implementation = !active.length ? { status: 'incomplete', reason: 'no task below the feature is in scope' } : missing.length ? { status: 'incomplete', reason: `no task builds the layer(s) ${missing.join(', ')}` } : unverified.length ? { status: 'incomplete', reason: `not verified yet: ${few(unverified)}` } : { status: 'complete', reason: `every layer has a task and all ${active.length} task(s) are verified` };
  const ph = [feature, ...active].map(phases); const of = (name) => ph.map((p) => p.find((x) => x.phase === name).status);
  const uat = of('user acceptance');
  const acceptance = uat.every((x) => x === 'not_applicable') ? { status: 'not-requested', reason: 'no user acceptance gate is planned for the feature or its tasks' } : uat.some((x) => x === 'waiting') ? { status: 'waiting', reason: 'a user acceptance gate is not cleared' } : { status: 'accepted', reason: 'every user acceptance gate is cleared' };
  const prs = active.map((x) => ({ id: x.id, pr: prOf(state, x.id) })); const without = prs.filter((x) => !x.pr).map((x) => x.id);
  const approvedPr = (p) => p.state === 'merged' || p.review === 'approved';
  const prApproval = !live ? { status: 'unknown', reason: 'no real pull request provider reported reviews' } : !active.length || without.length ? { status: 'not-requested', reason: without.length ? `not in a pull request: ${few(without)}` : 'no task in scope' } : prs.every((x) => approvedPr(x.pr)) ? { status: 'approved', reason: 'every pull request of the feature is approved or merged' } : { status: 'waiting', reason: `not approved: ${few(prs.filter((x) => !approvedPr(x.pr)).map((x) => x.id))}` };
  const unmerged = active.filter((x) => x.delivery !== 'merged').map((x) => x.id);
  const merge = active.length && !unmerged.length ? { status: 'merged', reason: 'every task of the feature is merged' } : { status: 'not-merged', reason: active.length ? `not merged: ${few(unmerged)}` : 'no task in scope' };
  const later = [...of('release readiness'), ...of('production')];
  const production = merge.status !== 'merged' ? { status: 'not-ready', reason: 'the feature is not merged' } : later.some((x) => x !== 'not_applicable' && x !== 'done') ? { status: 'waiting', reason: 'a release or production gate is not cleared' } : later.every((x) => x === 'not_applicable') ? { status: 'not-assessed', reason: 'no release or production gate is planned. See: devpilot readiness' } : { status: 'ready', reason: 'every release and production gate is cleared' };
  return { id: feature.id, title: feature.title, layers: perLayer, missing, tasks: active.map((x) => x.id), excluded: tasks.length - active.length, states: { implementation, acceptance, prApproval, merge, production } };
}
/** Every feature of the plan that is not deferred or cancelled itself. */
export const featureStates = (state, opts) => Object.values(state.items ?? {}).filter((f) => isFeature(f) && !left(state, f)).map((f) => featureState(state, f, opts));

export function featureText(list) {
  if (!list.length) return 'Features: the plan has none. A story with "feature": true and its "layers" is one';
  const title = { implementation: 'implementation', acceptance: 'acceptance', prApproval: 'PR approval', merge: 'merge', production: 'production readiness' };
  return list.map((f) => [`${f.id} ${f.title}`, `  Layers: ${f.layers.map((l) => `${l.layer} ${l.tasks.length ? `${l.verified} of ${l.tasks.length} verified` : 'NO TASK'}`).join(', ') || 'none named'}`,
    ...Object.entries(f.states).map(([k, s]) => `  ${title[k]}: ${s.status}. ${s.reason}`)].join('\n')).join('\n');
}
