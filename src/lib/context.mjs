// The context every engine function receives, and the coordinator lease.
//
// One Claude Code session coordinates a project at a time. It holds a lease that it renews by working. Every new holder
// gets a higher fencing number, and work started under an older number is refused, so a session that wakes up late
// cannot overwrite what its successor did.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, nowIso, readJson, sha256, shortId } from './util.mjs';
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
      if (!c || !holds(c, session)) fail('NOT_COORDINATOR', c ? `Another session coordinates this project (last active ${c.renewedAt}).` : 'No session coordinates this project yet. Run "devpilot next".');
      if (c.released) fail('NOT_COORDINATOR', 'The session that coordinated this project has stepped back. Run "devpilot next".');
      if (ctx.fence !== null && c.fence !== ctx.fence) fail('FENCED', 'This process belongs to an earlier coordinator, so its changes are not accepted.');
      Object.assign(c, claudeProcess()); c.renewedAt = nowIso(now()); c.expires = nowIso(now() + ctx.config.continuation.leaseMinutes * 60_000);
    },
  };
  return ctx;
}

const cloneFile = (ctx) => { const dir = path.join(ctx.root, '.git'); return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? path.join(dir, 'devpilot-id') : path.resolve(ctx.root, ctx.git.text(['rev-parse', '--git-path', 'devpilot-id'])); };
/** Ties the saved state to this copy of the repository. The ID lies in the Git folder, which is never cloned or committed. */
export function markOwnState(ctx, d) { d.meta.copy = shortId(16); const f = cloneFile(ctx); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${d.meta.copy}\n`); }
const cloneId = (ctx) => { try { return fs.readFileSync(cloneFile(ctx), 'utf8').trim(); } catch { return null; } };
/**
 * State saved by a version without the copy ID. It is taken as this copy's own only when Git never carried it and the
 * repository is older than the state: a clone or a new repository around unpacked files is younger than state it received.
 */
export function legacyState(ctx) {
  if (ctx.state.meta.copy || cloneId(ctx) !== null) return false;
  const git = (args) => { try { return ctx.git.text(args); } catch { return 'unknown'; } };
  if (git(['ls-files', '--', ':(icase).devpilot/state']) !== '' || git(['log', '--all', '-1', '--format=%H', '--', ':(icase).devpilot/state']) !== '') return false;
  let born = NaN; try { const dir = path.resolve(ctx.root, git(['rev-parse', '--git-common-dir'])); const s = fs.statSync(path.join(dir, 'description'), { throwIfNoEntry: false }); born = Math.min(fs.statSync(dir).birthtimeMs || Infinity, s?.mtimeMs ?? Infinity); } catch { /* unknown */ }
  const made = Date.parse(ctx.state.meta.createdAt ?? '');
  return Number.isFinite(born) && Number.isFinite(made) && born < made;
}
/** With `adopt`, used by the commands that take up the project, earlier state of this copy becomes its own. */
export function foreignState(ctx, { adopt = false } = {}) {
  const own = ctx.state.meta.copy; const here = cloneId(ctx);
  if (!own && adopt && ctx.store && legacyState(ctx)) { ctx.store.transact((d, emit) => { if (!d.meta.copy) { markOwnState(ctx, d); emit('state.adopted', { summary: 'State saved by an earlier version now belongs to this copy of the project' }); } }); return false; }
  return !own || own !== here;
}
export const FOREIGN = 'The saved state in .devpilot did not come from this copy of the project, so its approvals and settings do not count here. Look at it, delete .devpilot/state and set the project up again with /devpilot:start.';

/** The Claude Code process this command belongs to, when it says so. The computer is stored as a hash, not by name. */
function claudeProcess() { const pid = Number(process.env.CLAUDE_PID); return Number.isInteger(pid) && pid > 0 ? { pid, host: sha256(os.hostname()).slice(0, 12) } : {}; }
/** True only when the coordinator ran on this computer and its process no longer exists, for example after a crash. */
function processGone(c) {
  if (!c.pid || c.host !== sha256(os.hostname()).slice(0, 12)) return false;
  try { process.kill(c.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}
export const leaseHeld = (ctx, d) => { const c = d.meta.coordinator; return !!c && !c.released && Date.parse(c.expires) > ctx.now() && !processGone(c); };

const holds = (c, session) => c.session === session || (c.earlier ?? []).includes(session);
export const isCoordinator = (ctx, d = ctx.state) => { const c = d.meta.coordinator; return !!c && c.session === ctx.session && !c.released; };
/** After "/clear" the same Claude Code process goes on under a new session ID. It keeps its lease, its agents and its runner. */
export function continueSession(ctx) {
  const me = claudeProcess(); const same = (c) => c && !c.released && c.session !== ctx.session && c.pid && c.pid === me.pid && c.host === me.host;
  if (!same(ctx.state.meta.coordinator)) return false;
  return ctx.store.transact((d, emit) => {
    const c = d.meta.coordinator; if (!same(c)) return false;
    c.earlier = [...(c.earlier ?? []), c.session].slice(-20); for (const w of Object.values(d.workers)) if (w.session === c.session) w.session = ctx.session;
    c.session = ctx.session; emit('coordinator.continued', { summary: 'The conversation was cleared. The same session goes on coordinating' }); return true;
  });
}

/** Become the coordinator, or renew. Taking over a live lease needs the user's explicit choice. */
export function claimCoordinator(ctx, { takeover = false } = {}) {
  continueSession(ctx);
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
