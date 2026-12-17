// The context every engine function receives, and the coordinator lease.
//
// One Claude Code session coordinates a project at a time. It holds a lease that it renews by working. Every new holder
// gets a higher fencing number, and work started under an older number is refused, so a session that wakes up late
// cannot overwrite what its successor did.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, nowIso, readJson, sha256 } from './util.mjs';
import { configFile, normaliseConfig } from './config.mjs';
import { Git } from './git.mjs';
import { Store } from './store.mjs';
import { interruptSession } from './workers.mjs';

/** The nearest folder above `from` that is set up for DevPilot Flow. */
export function findRoot(from = process.cwd()) {
  let dir = path.resolve(from);
  for (;;) { if (fs.existsSync(configFile(dir))) return dir; const up = path.dirname(dir); if (up === dir) return null; dir = up; }
}

export function createContext(root, { session = process.env.CLAUDE_CODE_SESSION_ID || 'terminal', now = () => Date.now(), config = null } = {}) {
  const store = new Store(root, { clock: now });
  let cached = null; let stamp = '';
  const ctx = {
    root: path.resolve(root), store, session, now, git: new Git(path.resolve(root)), fence: null,
    get state() { return store.read(); },
    get config() {
      if (config) return config;
      const st = fs.statSync(configFile(root), { throwIfNoEntry: false }); const mark = st ? `${st.mtimeMs}:${st.size}` : '';
      if (!cached || mark !== stamp) { const raw = readJson(configFile(root), null); if (!raw) fail('NOT_INITIALISED', 'This project is not set up for DevPilot Flow yet. Run /devpilot:start or /devpilot:init.'); cached = normaliseConfig(raw); stamp = mark; }
      return cached;
    },
    assertCoordinator(d) {
      const c = d.meta.coordinator;
      if (!c || c.session !== session) fail('NOT_COORDINATOR', c ? `Another session coordinates this project (last active ${c.renewedAt}).` : 'No session coordinates this project yet. Run "devpilot next".');
      if (ctx.fence !== null && c.fence !== ctx.fence) fail('FENCED', 'This process belongs to an earlier coordinator, so its changes are not accepted.');
      Object.assign(c, claudeProcess()); c.renewedAt = nowIso(now()); c.expires = nowIso(now() + ctx.config.continuation.leaseMinutes * 60_000);
    },
  };
  return ctx;
}

/** The Claude Code process this command belongs to, when it says so. The computer is stored as a hash, not by name. */
function claudeProcess() { const pid = Number(process.env.CLAUDE_PID); return Number.isInteger(pid) && pid > 0 ? { pid, host: sha256(os.hostname()).slice(0, 12) } : {}; }
/** True only when the coordinator ran on this computer and its process no longer exists, for example after a crash. */
function processGone(c) {
  if (!c.pid || c.host !== sha256(os.hostname()).slice(0, 12)) return false;
  try { process.kill(c.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}
export const leaseHeld = (ctx, d) => { const c = d.meta.coordinator; return !!c && !c.released && Date.parse(c.expires) > ctx.now() && !processGone(c); };

/** Become the coordinator, or renew. Taking over a live lease needs the user's explicit choice. */
export function claimCoordinator(ctx, { takeover = false } = {}) {
  return ctx.store.transact((d, emit) => {
    const c = d.meta.coordinator;
    if (c && c.session === ctx.session && !c.released) { ctx.fence ??= c.fence; ctx.assertCoordinator(d); return c; }
    if (leaseHeld(ctx, d) && !takeover) fail('COORDINATED_ELSEWHERE', `Another Claude Code session is coordinating this project (active until ${c.expires}). Use that session, or take over with /devpilot:resume takeover.`);
    const next = { ...claudeProcess(), session: ctx.session, fence: (c?.fence ?? 0) + 1, since: nowIso(ctx.now()), renewedAt: nowIso(ctx.now()), expires: nowIso(ctx.now() + ctx.config.continuation.leaseMinutes * 60_000), previous: c?.session ?? null };
    d.meta.coordinator = next; ctx.fence = next.fence;
    interruptSession(ctx, d, emit, { keep: ctx.session });
    // Tickets of this session that were not started yet carry the old number, so they are handed out again.
    for (const w of Object.values(d.workers)) if (w.status === 'reserved') w.fence = next.fence;
    emit('coordinator.claimed', { summary: `A session became the coordinator (number ${next.fence})` });
    return next;
  });
}

export function releaseCoordinator(ctx, why = 'session ended') {
  return ctx.store.transact((d, emit) => {
    const c = d.meta.coordinator;
    if (!c || c.session !== ctx.session || c.released) return false;
    c.released = true; c.expires = nowIso(ctx.now());
    emit('coordinator.released', { summary: `The coordinator stepped back: ${why}` });
    return true;
  });
}
