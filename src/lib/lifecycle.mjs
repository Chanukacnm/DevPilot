// Task state. Implementation, verification, delivery and activation are separate facts, because "done" means something
// different in each. effective() turns them into the one label that every screen shows.
import { fail, nowIso } from './util.mjs';
import { ancestors, effectiveDeps, leaves } from './plan.mjs';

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
  activation: { not_applicable: ['gated'], gated: ['approved'], approved: ['active', 'gated'], active: ['gated'] },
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
export const satisfiesDependents = (i) => isVerified(i) && i.delivery !== 'none';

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

/** One label and one group per task. group is one of: completed, verified, active, ready, waiting, blocked, failed, deferred. */
export function effective(state, item, opts) {
  if (isVerified(item)) {
    const key = item.delivery === 'none' ? 'verified' : item.delivery;
    return { key, label: LABEL[key], group: item.delivery === 'merged' ? 'completed' : 'verified' };
  }
  const r = readiness(state, item, opts);
  if (['deferred', 'on_hold', 'blocked'].includes(r.why)) return { key: r.why, label: LABEL[r.why], group: r.why === 'deferred' ? 'deferred' : 'blocked', detail: r.detail };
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
