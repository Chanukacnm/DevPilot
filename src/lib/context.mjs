// The context every engine function receives, and the coordinator lease.
//
// One Claude Code session coordinates a project at a time. It holds a lease that it renews by working. Every new holder
// gets a higher fencing number, and work started under an older number is refused, so a session that wakes up late
// cannot overwrite what its successor did.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, nowIso, readJson, sha256, shortId } from './util.mjs';
import { configFile, normaliseConfig } from './config.mjs';
import { Git } from './git.mjs';
import { Store } from './store.mjs';
import { interruptSession } from './workers.mjs';

/** The nearest folder above `from` that is set up for DevPilot. */
export function findRoot(from = process.cwd()) {
  let dir = path.resolve(from);
  for (;;) { if (fs.existsSync(configFile(dir))) return dir; const up = path.dirname(dir); if (up === dir) return null; dir = up; }
}

/**
 * The Git folder that a folder's repository shares with its linked worktrees, read from the files only: undefined when no
 * folder above holds a repository, null when it cannot be read. Compared case-insensitively on Windows.
 */
function gitCommon(from) {
  let dir = path.resolve(from);
  for (;;) {
    const g = path.join(dir, '.git'); let st = null;
    try { st = fs.statSync(g); } catch (x) { if (x.code !== 'ENOENT' && x.code !== 'ENOTDIR') return null; }
    if (st) {
      try {
        let gd = g; if (st.isFile()) { const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(g, 'utf8')); if (!m) return null; gd = path.resolve(dir, m[1]); }
        let common = gd; try { common = path.resolve(gd, fs.readFileSync(path.join(gd, 'commondir'), 'utf8').trim()); } catch (x) { if (x.code !== 'ENOENT') return null; }
        const real = fs.realpathSync.native(common); return process.platform === 'win32' ? real.toLowerCase() : real;
      } catch { return null; }
    }
    const up = path.dirname(dir); if (up === dir) return undefined; dir = up;
  }
}

/**
 * The project a folder belongs to: the nearer of the folder with settings and the folder with a saved state. A project whose
 * settings file is gone still has its saved state, also inside another project (PV-13, SS-4, SS-9); noSettings says so.
 * Settings without a saved state below a project with one do not hide that project (SS-11). In the same repository (a
 * plain folder, a linked worktree) the folder is part of the project. A separate repository, or one whose Git folder cannot
 * be read, is named in inside: the project's guards apply there, but nothing there is recorded for it. Setting the folder
 * up as its own project gives it a saved state and ends this.
 */
export function projectRoot(from = process.cwd()) {
  const set = findRoot(from); let dir = path.resolve(from); let saved = null;
  for (;;) { if (['journal.jsonl', 'snapshot.json'].some((f) => fs.existsSync(path.join(dir, '.devpilot', 'state', f)))) { saved = dir; break; } const up = path.dirname(dir); if (up === dir) break; dir = up; }
  if (saved && (!set || saved.length > set.length)) return { root: saved, noSettings: true };
  if (saved && saved.length < set.length) {
    const own = gitCommon(set); const same = own !== null && own === gitCommon(saved);
    return { root: saved, noSettings: !fs.existsSync(configFile(saved)), ...(same ? {} : { inside: set }) };
  }
  return set ? { root: set, noSettings: false } : null;
}
export const settingsMissing = (root) => `The settings file ${path.join(root, '.devpilot', 'config.json')} is missing, but the project's saved state is in ${path.join(root, '.devpilot', 'state')}. Until the file is back, DevPilot records nothing there, and pushes, commits and branch changes are refused in Claude Code. Put it back from Git (git checkout -- .devpilot/config.json) or from a backup.`;

export function createContext(root, { session = process.env.CLAUDE_CODE_SESSION_ID || 'terminal', now = () => Date.now(), config = null } = {}) {
  const store = new Store(root, { clock: now });
  let cached = null; let stamp = '';
  const ctx = {
    root: path.resolve(root), store, session, now, git: new Git(path.resolve(root)), fence: null,
    get state() { return store.read(); },
    get config() {
      if (config) return config;
      const st = fs.statSync(configFile(root), { throwIfNoEntry: false }); const mark = st ? `${st.mtimeMs}:${st.size}` : '';
      if (!cached || mark !== stamp) { const raw = readJson(configFile(root), null); if (!raw) fail('NOT_INITIALISED', 'This project is not set up for DevPilot yet. Run /devpilot:start or /devpilot:init.'); cached = normaliseConfig(raw); stamp = mark; }
      return cached;
    },
    /**
     * Renews the lease of this session. Only claimCoordinator, run by the session's own commands, passes identity: other
     * processes of the session, such as a background process that outlived the Claude Code process it was started from,
     * renew the lease without writing their process into it.
     */
    assertCoordinator(d, { identity = false, start } = {}) {
      const c = d.meta.coordinator;
      if (!c || !holds(c, session)) fail('NOT_COORDINATOR', c ? `Another session coordinates this project (last active ${c.renewedAt}).` : 'No session coordinates this project yet. Run "devpilot next".');
      if (c.released) fail('NOT_COORDINATOR', 'The session that coordinated this project has stepped back. Run "devpilot next".');
      if (ctx.fence !== null && c.fence !== ctx.fence) fail('FENCED', 'This process belongs to an earlier coordinator, so its changes are not accepted.');
      // A resumed session may run in a new process: its start time goes with its number. The new process can also have the
      // number of the crashed one, so the start time is compared too, and a lease saved before start times were kept gets
      // one. The caller reads it before the state is locked and passes it in (null when it cannot be read), so no slow read
      // happens under the lock; a caller that checks identity must pass it.
      if (identity) { const me = claudeProcess(); if (me.pid) { if (start === undefined) start = processStart(me.pid); if (me.pid !== c.pid || (start !== null && (!Number.isFinite(c.start) || !sameStart(start, c.start)))) me.start = start; } Object.assign(c, me); } c.renewedAt = nowIso(now()); c.expires = nowIso(now() + ctx.config.continuation.leaseMinutes * 60_000);
    },
  };
  store.check = (s) => { if (copyOf(ctx, s) === 'changed') fail('COPY_CHANGED', CHANGED); };
  return ctx;
}

const cloneFiles = new WeakMap();
const cloneFile = (ctx) => { if (cloneFiles.has(ctx)) return cloneFiles.get(ctx); const f = cloneFileOf(ctx); cloneFiles.set(ctx, f); return f; };
const cloneFileOf = (ctx) => { const dir = path.join(ctx.root, '.git'); return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? path.join(dir, 'devpilot-id') : path.resolve(ctx.root, ctx.git.text(['rev-parse', '--git-path', 'devpilot-id'])); };
/** Ties the saved state to this copy of the repository. The ID lies in the Git folder, which is never cloned or committed. */
/** This folder on this computer, as a hash: tells a state whose ID file was removed from one that came with a clone (SS-12). */
const placeOf = (root) => { let r = path.resolve(root); try { r = fs.realpathSync.native(r); } catch { /* as given */ } return sha256(`${os.hostname()}\n${process.platform === 'win32' ? r.toLowerCase() : r}`).slice(0, 24); };
/** A state saved before SS-12 learns its folder the next time it is used as this copy's own. */
export function markPlace(ctx, state = ctx.state) {
  if (!state?.meta?.copy || state.meta.place || copyOf(ctx, state) !== 'own') return;
  // A held lock is not waited for: the next use tries again (SS-15).
  const was = ctx.store.lockWaitMs; ctx.store.lockWaitMs = 200;
  try { ctx.store.transact((d) => { d.meta.place ??= placeOf(ctx.root); }); } catch (e) { if (e?.code !== 'LOCKED') throw e; } finally { ctx.store.lockWaitMs = was; }
}
export function markOwnState(ctx, d) { d.meta.copy = shortId(16); d.meta.place = placeOf(ctx.root); const f = cloneFile(ctx); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${d.meta.copy}\n`); }
/** The ID in the Git folder: null when there is no such file (or no repository); an empty or unreadable file still counts as one. */
const cloneId = (ctx) => { let f; try { f = cloneFile(ctx); } catch { return fs.existsSync(path.join(ctx.root, '.git')) ? '' : null; /* a repository whose Git folder cannot be found (SS-6) */ } try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { return ['ENOENT', 'ENOTDIR'].includes(e.code) ? null : ''; } };
/** State that another copy of the repository saved, or that has no copy ID, is not this copy's: its approvals do not count. */
export function foreignState(ctx) { return copyOf(ctx) !== 'own'; }
/**
 * Whose the saved state is. The ID file in the Git folder decides. "own": it carries this copy's ID. "foreign": this copy has
 * no ID file, so it never had a state of its own; the state came with the repository, for example a colleague's clone with
 * a committed .devpilot/state, and it is ignored. "changed": this copy had a state of its own, and the saved state does not
 * carry its ID (it was replaced, or its ID was taken out), so work stops until the user looks (PV-13). Deleting both the
 * ID file and the state's ID still looks foreign. A state that knows its folder (SS-12) is not foreign in that folder on this
 * computer: there a removed ID file means the ID was taken out.
 */
export function copyOf(ctx, state = ctx.state) { const id = cloneId(ctx); const own = state?.meta?.copy; return own && own === id ? 'own' : id !== null || (state?.meta?.place && state.meta.place === placeOf(ctx.root)) ? 'changed' : 'foreign'; }
export const CHANGED = 'This copy of the project had a saved state of its own, and the saved state now in .devpilot does not carry its ID, so DevPilot changes nothing until you look. Run "devpilot doctor" in your own terminal. If the state was replaced on purpose, put the earlier one back from a backup, or delete .devpilot/state and set the project up again with /devpilot:start.';
export const FOREIGN = 'The saved state in .devpilot did not come from this copy of the project, so its approvals and settings do not count here. Look at it, delete .devpilot/state and set the project up again with /devpilot:start.';

/** This computer, stored as a hash, not by name. A process number means something only on the computer that gave it. */
export const hostId = () => sha256(os.hostname()).slice(0, 12);
/** The Claude Code process this command belongs to, when it says so. */
function claudeProcess() { const pid = Number(process.env.CLAUDE_PID); return Number.isInteger(pid) && pid > 0 ? { pid, host: hostId() } : {}; }
const starts = new Map();
/** How long a start time read for another process is used again. */
export const START_CACHE_MS = 5_000;
const START_CACHE_MAX = 256;
/**
 * When a process started, in milliseconds since 1970 (UTC), or null where that cannot be read. After a crash its number
 * may go to another program; the start time tells the two apart. A start time read for another process is used again for
 * a few seconds only, so a long-running process such as the dashboard sees that a number went to a new program.
 * This process's own start time is kept, since it cannot change. A read can take seconds on Windows, so an entry counts
 * from the moment its read finished. `clock` (real time, not the project clock) is for tests.
 */
export function processStart(pid, { clock = Date.now } = {}) {
  const hit = starts.get(pid);
  if (hit) {
    const age = clock() - hit.at; const own = pid === process.pid && hit.v !== null;
    if (own || (age >= 0 && age < START_CACHE_MS)) return hit.v;
  }
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
  let v = null;
  try {
    if (process.platform === 'linux') {
      const ticks = Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[19]);
      const boot = Number(/^btime (\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1]);
      v = boot * 1000 + ticks * 10; // the kernel counts 100 ticks a second on the usual builds
    } else if (process.platform !== 'win32') {
      // The date is written in the language of the system; in the C locale it is one that Date.parse reads.
      v = Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } }).trim());
    }
    else {
      // Local time with its offset in minutes, such as 20261218113745.286188+330.
      try { const m = /CreationDate=(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{3})\d*([+-]\d+)/.exec(run('wmic', ['process', 'where', `processid=${pid}`, 'get', 'CreationDate', '/value']));
        v = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) - Number(m[8]) * 60_000 : null; }
      catch { v = Number(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[long][Math]::Floor((Get-Process -Id ${pid}).StartTime.ToUniversalTime().Subtract([datetime]'1970-01-01').TotalMilliseconds)`]).trim()); }
    }
  } catch { v = null; }
  v = Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
  starts.delete(pid);
  if (starts.size >= START_CACHE_MAX) starts.delete(starts.keys().next().value); // the one read longest ago
  starts.set(pid, { v, at: clock() }); return v;
}
/** Two start times of one process, read in different ways, differ by less than this. */
export const sameStart = (a, b) => !Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) < 2000;
/** Whether the coordinator's process still runs: true or false on the computer it ran on, null where it cannot be seen. */
function processRuns(c) {
  if (!c.pid || c.host !== hostId()) return null;
  try { process.kill(c.pid, 0); } catch (e) { return e.code === 'ESRCH' ? false : e.code === 'EPERM' ? true : null; }
  // The number runs, but a process that started at another time is not the coordinator's.
  if (c.start && !sameStart(processStart(c.pid), c.start)) return false;
  return true;
}
/**
 * A session whose process runs keeps the lease however long it has been quiet: its agents may work for a long time, and
 * taking over would interrupt them. A crashed one loses it at once, also when a later program got its process number.
 * Only where the process cannot be seen does it expire.
 */
export const leaseHeld = (ctx, d) => { const c = d.meta.coordinator; if (!c || c.released) return false; const runs = processRuns(c); return runs ?? Date.parse(c.expires) > ctx.now(); };
/** Agents of the coordinating session at work show that it is still there, so they renew its lease too. */
export function renewLease(ctx, d, session) {
  const c = d.meta.coordinator; if (!c || c.released || c.session !== session) return;
  c.renewedAt = nowIso(ctx.now()); c.expires = nowIso(ctx.now() + ctx.config.continuation.leaseMinutes * 60_000);
}

const holds = (c, session) => c.session === session || (c.earlier ?? []).includes(session);
export const isCoordinator = (ctx, d = ctx.state) => { const c = d.meta.coordinator; return !!c && c.session === ctx.session && !c.released; };
/**
 * After "/clear" the same Claude Code process goes on under a new session ID. It keeps its lease, its agents and its runner.
 * The same process means the same number and start time: a new program that got the number of a crashed coordinator is
 * another session. Where the start time cannot be read, the number decides, as before start times were kept.
 */
export function continueSession(ctx) {
  const me = claudeProcess(); const number = (c) => c && !c.released && c.session !== ctx.session && c.pid && c.pid === me.pid && c.host === me.host;
  if (!number(ctx.state.meta.coordinator)) return false;
  // The start time is read only when the number matches, and before the state is locked.
  const start = processStart(me.pid); const same = (c) => number(c) && sameStart(start, c.start);
  if (!same(ctx.state.meta.coordinator)) return false;
  return ctx.store.transact((d, emit) => {
    const c = d.meta.coordinator; if (!same(c)) return false;
    c.earlier = [...(c.earlier ?? []), c.session].slice(-20); for (const w of Object.values(d.workers)) if (w.session === c.session) w.session = ctx.session;
    d.meta.coordinatedSince = keepSince({ ...d.meta.coordinatedSince, [ctx.session]: d.meta.coordinatedSince?.[c.session] ?? c.since });
    c.session = ctx.session; emit('coordinator.continued', { summary: 'The conversation was cleared. The same session goes on coordinating' }); return true;
  });
}

/** When each session first coordinated the project (W4-14), the latest 50. */
const keepSince = (m) => Object.fromEntries(Object.entries(m).filter(([, v]) => v).slice(-50));
/** Become the coordinator, or renew. Taking over a live lease needs the user's explicit choice. */
export function claimCoordinator(ctx, { takeover = false } = {}) {
  continueSession(ctx);
  const me = claudeProcess(); if (me.pid) me.start = processStart(me.pid);
  return ctx.store.transact((d, emit) => {
    const c = d.meta.coordinator;
    if (c && c.session === ctx.session && !c.released) { ctx.fence ??= c.fence; ctx.assertCoordinator(d, { identity: true, start: me.start }); return c; }
    if (leaseHeld(ctx, d) && !takeover) fail('COORDINATED_ELSEWHERE', `Another Claude Code session is coordinating this project (last active ${c.renewedAt}). Use that session, or take over with /devpilot:resume takeover.`);
    const next = { ...me, session: ctx.session, fence: (c?.fence ?? 0) + 1, since: nowIso(ctx.now()), renewedAt: nowIso(ctx.now()), expires: nowIso(ctx.now() + ctx.config.continuation.leaseMinutes * 60_000), previous: c?.session ?? null };
    d.meta.coordinator = next; ctx.fence = next.fence;
    d.meta.coordinatedSince = keepSince({ ...d.meta.coordinatedSince, [ctx.session]: d.meta.coordinatedSince?.[ctx.session] ?? next.since });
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
