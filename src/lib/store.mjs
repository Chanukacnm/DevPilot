// Project state: an append-only journal plus an atomic snapshot.
//
// Every change goes through transact(). It takes a lock, loads the latest state, lets the caller change a draft, and
// records what changed as one journal entry per event. The journal is the source of truth: the snapshot is only a
// faster way to load it and can always be rebuilt. Entries are hash-chained, so edits and gaps are detectable.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clone, fail, nowIso, readJson, redactDeep, sha256, shortId, sleepSync, writeFileAtomic } from './util.mjs';

export const SCHEMA_VERSION = 1;
// Each entry of a collection is written to the journal on its own when it changes, so data that changes often belongs in
// a collection rather than in one meta object. A state from before a collection existed gets it empty when it is loaded.
const COLLECTIONS = ['items', 'findings', 'reviews', 'attempts', 'snapshots', 'workers', 'evidence', 'runs', 'decisions', 'blockers', 'approvals', 'commits', 'prs', 'routes', 'sources', 'instructions', 'notifications', 'stages', 'sessions', 'capabilities', 'patterns', 'wakeups', 'security', 'ciFailures', 'migrations'];
const LOCK_STALE_MS = 30_000; // for owners that cannot be checked, for example on another computer
const LOCK_REUSED_MS = 600_000; // after this the process number must belong to another program

export const emptyState = () => ({ schema: SCHEMA_VERSION, meta: {}, ...Object.fromEntries(COLLECTIONS.map((c) => [c, {}])) });

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Whether a lock record may be taken: its process is gone here, or it is older than any holder could be. */
function isStale(owner, age, staleMs) {
  if (!owner) return age > 2_000; // being written, or left half-written by a killed process
  return owner.host === os.hostname() ? !alive(owner.pid) || age > Math.max(staleMs, LOCK_REUSED_MS) : age > staleMs;
}
/** The lock's owner and age. The age is -1 when there is no lock. */
function lockRecord(file) {
  let age; try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { return { age: -1, owner: null }; }
  let owner = null; try { owner = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* being written or removed */ }
  return { age, owner };
}
const tokenOf = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).token; } catch { return undefined; } };

/**
 * Remove a stale lock file. An owner may release its lock and end between the reading of its record and the check of its
 * process, so the record is read once more after the check: only a record that is still there once its process is gone
 * is abandoned. A lock that turns out to be another one after all is put back, never deleted.
 */
function removeStale(file, grave, staleMs) {
  const { owner, age } = lockRecord(file); const token = owner?.token;
  if (age < 0 || !isStale(owner, age, staleMs) || tokenOf(file) !== token) return;
  try { fs.renameSync(file, grave); } catch { return; } // already gone
  if (tokenOf(grave) === token) { fs.rmSync(grave, { force: true }); return; }
  try { fs.linkSync(grave, file); fs.rmSync(grave, { force: true }); } catch { /* yet another owner exists: the moved lock stays beside it as a .stale file */ }
}

/**
 * Take over a stale lock. Only one waiter at a time may do it: it holds the "<lock>.steal" marker, made with "wx", and
 * judges the lock again under it. Without the marker, two waiters could each judge the same dead lock, and the second
 * would remove the lock the first had just taken. Returns false when another waiter is taking it over.
 */
function takeOver(file, token, staleMs) {
  const steal = `${file}.steal`;
  try { fs.writeFileSync(steal, JSON.stringify({ pid: process.pid, host: os.hostname(), token }), { flag: 'wx' }); } catch {
    // A waiter killed during a takeover leaves its marker. A takeover lasts milliseconds, so an old marker is removed.
    removeStale(steal, `${steal}.${token}.stale`, Math.min(staleMs, 10_000));
    return false;
  }
  try { removeStale(file, `${file}.${token}.stale`, staleMs); } finally {
    if (tokenOf(steal) === token) fs.rmSync(steal, { force: true });
  }
  return true;
}

/**
 * Cross-process lock. It is not taken from a process that still runs here for LOCK_REUSED_MS: after that its number may
 * belong to another program, because process numbers are reused.
 */
export function withLock(file, fn, { timeoutMs = 15_000, staleMs = LOCK_STALE_MS, what = 'State' } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = `${process.pid}-${shortId(6)}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), token, at: Date.now() }));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      const { owner, age } = lockRecord(file);
      if (isStale(owner, age, staleMs) && takeOver(file, token, staleMs)) continue;
      if (Date.now() > deadline) fail('LOCKED', `${what} is locked by process ${owner?.pid ?? 'unknown'}. Try again shortly.`, { lock: what });
      sleepSync(8 + Math.floor(Math.random() * 20));
    }
  }
  try { return fn(); } finally {
    try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.rmSync(file, { force: true }); } catch { /* already released */ }
  }
}

function diffState(before, after) {
  const patch = {};
  for (const c of ['meta', ...COLLECTIONS]) {
    const a = before[c] ?? {}; const b = after[c] ?? {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(k in b)) patch[`${c}/${k}`] = null;
      else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) { b[k] = redactDeep(b[k]); patch[`${c}/${k}`] = b[k]; } // what looks like a secret is never stored
    }
  }
  return patch;
}
export function applyPatch(state, patch) {
  for (const [key, value] of Object.entries(patch)) {
    const cut = key.indexOf('/'); const c = key.slice(0, cut); const k = key.slice(cut + 1);
    if (['__proto__', 'constructor', 'prototype'].includes(k) || (c !== 'meta' && !COLLECTIONS.includes(c))) continue;
    state[c] ??= {};
    if (value === null) delete state[c][k]; else state[c][k] = value;
  }
  return state;
}
const chain = (prev, body) => sha256(`${prev}\n${JSON.stringify(body)}`);

/**
 * Check the hash chain of journal entries (null stands for a line that could not be read). Each entry's hash covers the
 * hash before it and its own content, and newer entries also name that earlier hash as `prev`, so an edited entry and a
 * removed, added or moved one are told apart. Entries before the first hashed one come from a version that recorded no
 * hashes: they are not covered, and the chain starts at the first hashed entry. Nothing is changed or repaired here.
 */
export function checkChain(entries) {
  const breaks = []; let expected = ''; let firstHashed = null; let hashed = 0; let seq = 0;
  entries.forEach((e, i) => {
    const at = { index: i + 1, seq: e?.seq ?? null };
    if (!e || typeof e !== 'object') { breaks.push({ ...at, kind: 'unreadable', reason: `Line ${i + 1} of the journal cannot be read` }); expected = null; seq = null; return; }
    if (seq !== null && e.seq !== seq + 1) breaks.push({ ...at, kind: 'sequence', reason: `Sequence jumps from ${seq} to ${e.seq}` });
    seq = Number.isInteger(e.seq) ? e.seq : null;
    if (typeof e.hash !== 'string') {
      if (firstHashed !== null) breaks.push({ ...at, kind: 'unhashed', reason: `Entry ${e.seq} has no hash, but the chain started at entry ${firstHashed}` });
      return;
    }
    if (firstHashed === null) firstHashed = e.seq;
    hashed++;
    const { hash, ...body } = e; const prev = typeof e.prev === 'string' ? e.prev : expected;
    if (prev === null || chain(prev, body) !== hash) breaks.push({ ...at, kind: 'content', reason: `Entry ${e.seq} does not match its hash` });
    else if (expected !== null && prev !== expected) breaks.push({ ...at, kind: 'link', reason: expected === '' && firstHashed === e.seq ? `Entry ${e.seq} refers to an earlier entry that is not in the journal` : `Entry ${e.seq} does not follow the entry before it: an entry was removed, added or moved` });
    expected = hash;
  });
  return { hashed, firstHashed, head: expected || null, breaks };
}

export class Store {
  constructor(root, { dir = '.devpilot', clock = () => Date.now() } = {}) {
    this.root = path.resolve(root);
    this.dir = path.join(this.root, dir);
    this.stateDir = path.join(this.dir, 'state');
    this.journalFile = path.join(this.stateDir, 'journal.jsonl');
    this.snapshotFile = path.join(this.stateDir, 'snapshot.json');
    this.lockFile = path.join(this.stateDir, 'state.lock');
    this.clock = clock;
    this.lockWaitMs = 15_000;
  }

  get exists() { return fs.existsSync(this.journalFile) || fs.existsSync(this.snapshotFile); }

  /** Journal entries. A torn final line is what a crash during an append leaves behind, so it is dropped and reported. */
  readJournal(fromOffset = 0, { tolerant = false } = {}) {
    let buf;
    try {
      const fd = fs.openSync(this.journalFile, 'r');
      try { const size = fs.fstatSync(fd).size; buf = Buffer.alloc(Math.max(0, size - fromOffset)); fs.readSync(fd, buf, 0, buf.length, fromOffset); } finally { fs.closeSync(fd); }
    } catch (e) { if (e.code === 'ENOENT') return { entries: [], end: 0, torn: false }; throw e; }
    const lastBreak = buf.lastIndexOf(10);
    const torn = lastBreak !== buf.length - 1 && buf.length > 0;
    const entries = [];
    const text = buf.subarray(0, lastBreak + 1).toString('utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { entries.push(JSON.parse(line)); } catch { if (tolerant) { entries.push(null); continue; } fail('JOURNAL_CORRUPT', `The state journal has an unreadable entry after sequence ${entries.at(-1)?.seq ?? '(start)'}. Continue from the last snapshot with: devpilot doctor --restore-snapshot (the damaged journal is kept)`); }
    }
    return { entries, end: fromOffset + lastBreak + 1, torn };
  }

  load() {
    let snap = null;
    try { snap = readJson(this.snapshotFile, null); } catch { snap = null; } // rebuilt from the journal below
    if (snap && snap.schema > SCHEMA_VERSION) fail('SCHEMA_NEWER', `This project was written by a newer version of DevPilot (schema ${snap.schema}). Update the plugin.`);
    const size = fs.existsSync(this.journalFile) ? fs.statSync(this.journalFile).size : 0;
    if (snap && snap.offset > size) fail('JOURNAL_CORRUPT', 'The state journal is missing or shorter than it was, so nothing was changed. Put the file back from a backup, or continue from the last snapshot with: devpilot doctor --restore-snapshot');
    const base = snap ?? { seq: 0, hash: '', offset: 0, state: emptyState() };
    const { entries, end, torn } = this.readJournal(base.offset);
    const state = { ...emptyState(), ...base.state };
    let { seq } = base; let hash = base.hash ?? ''; // a journal from before hashes were recorded starts its chain at ''
    for (const e of entries) { applyPatch(state, e.patch ?? {}); seq = e.seq; hash = e.hash ?? hash; }
    return { state, seq, hash, offset: end || base.offset, torn };
  }

  read() { return this.load().state; }

  /**
   * For a caller that has to decide something even when the state cannot be loaded (the hook, PV-13): the last checked
   * state, with stopped saying why it could not be loaded. Only the entries before the first unreadable one count, and a
   * snapshot of a newer schema is taken as it is. Nothing is changed on it: read() and transact() still refuse.
   */
  loadAny() {
    try { return this.load(); } catch (e) {
      let snap = null; try { snap = readJson(this.snapshotFile, null); } catch { snap = null; }
      const base = snap?.state && typeof snap.state === 'object' ? snap : { seq: 0, offset: 0, state: emptyState() };
      const state = { ...emptyState(), ...base.state }; let seq = Number(base.seq) || 0;
      if (!(snap?.schema > SCHEMA_VERSION)) {
        try { for (const x of this.readJournal(Number(base.offset) || 0, { tolerant: true }).entries) { if (!x) break; applyPatch(state, x.patch ?? {}); seq = x.seq; } } catch { /* the snapshot alone */ }
      }
      return { state, seq, stopped: { code: e.code ?? 'UNREADABLE', message: e.message, unread: this.unreadSays(seq) } };
    }
  }

  /** Whether the journal text after entry seq, readable or not, speaks of activation, restrictions or approvals. */
  unreadSays(seq) {
    let text; try { text = fs.readFileSync(this.journalFile, 'utf8'); } catch { return true; }
    // A journal shorter than the snapshot counts has lost its end, and nobody can tell what was in it.
    let snap = null; try { snap = readJson(this.snapshotFile, null); } catch { snap = null; } if (snap && Number(snap.offset) > Buffer.byteLength(text)) return true;
    return text.split('\n').some((l) => { if (!l) return false; try { const x = JSON.parse(l); if (Number(x?.seq) <= seq) return false; } catch { /* not readable: its text counts */ } return /activation|restriction|approvals\//i.test(l); });
  }

  /**
   * Change state. fn receives a draft and an emit(type, info) function. Each event may carry a `key`: an event whose key
   * was already recorded is refused by emit (returns false), which makes retried operations harmless.
   */
  transact(fn, { actor = 'engine' } = {}) {
    return withLock(this.lockFile, () => {
      const cur = this.load();
      // A state that is not this copy's own is not changed (the context sets the check). A new state has nothing to check yet.
      if (cur.seq > 0) this.check?.(cur.state);
      if (cur.torn) fs.truncateSync(this.journalFile, cur.offset);
      const draft = clone(cur.state);
      draft.meta.keys ??= {};
      const events = [];
      const emit = (type, info = {}) => {
        if (info.key) { if (draft.meta.keys[info.key]) return false; draft.meta.keys[info.key] = 1; }
        events.push({ type, ...info });
        return true;
      };
      const result = fn(draft, emit);
      if (result && typeof result.then === 'function') fail('ASYNC_TRANSACTION', 'A state transaction must be synchronous.');
      // An entry set to null is an entry that is gone, in the snapshot as much as in the journal.
      for (const c of Object.values(draft)) for (const k of Object.keys(c)) if (c[k] === null || c[k] === undefined) delete c[k];
      const patch = diffState(cur.state, draft);
      if (!events.length && !Object.keys(patch).length) return result;
      if (!events.length) events.push({ type: 'state.updated' });
      // The hash of the last entry comes from the snapshot or the few entries after it, so an append stays O(1).
      let { seq, hash } = cur; let out = '';
      events.forEach((ev, i) => {
        const body = { seq: ++seq, ts: nowIso(this.clock()), actor, ...redactDeep(ev), patch: i === events.length - 1 ? patch : {}, prev: hash };
        hash = chain(hash, body);
        out += `${JSON.stringify({ ...body, hash })}\n`;
      });
      fs.mkdirSync(this.stateDir, { recursive: true });
      const fd = fs.openSync(this.journalFile, 'a');
      try { fs.writeFileSync(fd, out); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      const offset = fs.statSync(this.journalFile).size;
      writeFileAtomic(this.snapshotFile, JSON.stringify({ schema: SCHEMA_VERSION, seq, hash, offset, state: draft }));
      return result;
    }, { timeoutMs: this.lockWaitMs });
  }

  /**
   * The journal was lost, but the snapshot is readable. The person decides to go on from it. The damaged journal is kept.
   * A journal that is whole is never replaced: it may hold entries newer than the snapshot, which a restore would discard.
   */
  restoreFromSnapshot() {
    return withLock(this.lockFile, () => {
      const v = this.verify();
      if (v.ok) fail('NOTHING_TO_RESTORE', 'The journal is whole, so there is nothing to restore. Nothing was changed.');
      if (v.repairable) fail('NOTHING_TO_RESTORE', 'The journal is whole, so nothing is restored from the snapshot. Nothing was changed. Rebuild the snapshot from the journal with: devpilot doctor --repair');
      const snap = readJson(this.snapshotFile, null); if (!snap?.state) fail('NO_SNAPSHOT', 'There is no readable snapshot.');
      if (fs.existsSync(this.journalFile)) fs.renameSync(this.journalFile, `${this.journalFile}.damaged-${Date.now()}`);
      fs.renameSync(this.snapshotFile, `${this.snapshotFile}.used-${Date.now()}`);
      const body = { seq: 1, ts: nowIso(this.clock()), actor: 'user', type: 'state.restored', summary: 'The journal was lost. Work continues from the last snapshot', patch: diffState(emptyState(), snap.state), prev: '' }; const hash = chain('', body);
      fs.writeFileSync(this.journalFile, `${JSON.stringify({ ...body, hash })}\n`); const l = this.load();
      writeFileAtomic(this.snapshotFile, JSON.stringify({ schema: SCHEMA_VERSION, seq: l.seq, hash: l.hash, offset: l.offset, state: l.state })); return l.seq;
    });
  }

  /** Recompute the hash chain from the start. Entries from before hashes were recorded are accepted (see checkChain). */
  verify() {
    let read; try { read = this.readJournal(0); } catch (e) { return { ok: false, entries: 0, problems: [e.message], repairable: false }; }
    const { entries, torn } = read;
    const problems = checkChain(entries).breaks.map((b) => b.reason);
    const state = emptyState();
    for (const e of entries) applyPatch(state, e.patch ?? {});
    if (torn) problems.push('The last entry was cut off by an interruption (recovered automatically on the next change)');
    // Rebuilding the snapshot is safe only from a journal that is whole and not shorter than before: then nothing is lost.
    const whole = problems.every((p) => p.startsWith('The last entry was cut off'));
    let live; try { live = this.load(); } catch (e) { problems.push(e.message); return { ok: false, entries: entries.length, problems, repairable: false }; }
    if (!problems.length && JSON.stringify(sortTop(live.state)) !== JSON.stringify(sortTop({ ...emptyState(), ...state }))) problems.push('The snapshot does not match the journal');
    return { ok: problems.length === 0, entries: entries.length, problems, ...(problems.length ? { repairable: whole } : {}) };
  }

  rebuildSnapshot() {
    const v = this.verify(); if (!v.ok && !v.repairable) fail('NOT_REPAIRABLE', 'The journal is not whole, so a snapshot rebuilt from it would lose work. Continue from the last snapshot with: devpilot doctor --restore-snapshot');
    return withLock(this.lockFile, () => { const kept = `${this.snapshotFile}.before-repair-${Date.now()}`; if (fs.existsSync(this.snapshotFile)) fs.renameSync(this.snapshotFile, kept); let l; try { l = this.load(); } catch (e) { if (fs.existsSync(kept)) fs.renameSync(kept, this.snapshotFile); throw e; } writeFileAtomic(this.snapshotFile, JSON.stringify({ schema: SCHEMA_VERSION, seq: l.seq, hash: l.hash, offset: l.offset, state: l.state })); return l.seq; });
  }

  recent(limit = 30) {
    let size; try { size = fs.statSync(this.journalFile).size; } catch { return []; }
    let from = Math.max(0, size - 512 * 1024);
    if (from > 0) { const fd = fs.openSync(this.journalFile, 'r'); try { const b = Buffer.alloc(size - from); fs.readSync(fd, b, 0, b.length, from); const nl = b.indexOf(10); if (nl < 0) return []; from += nl + 1; } finally { fs.closeSync(fd); } }
    return this.readJournal(from).entries.filter((e) => e.type !== 'state.updated').slice(-limit).map(({ patch, hash, prev, ...e }) => e);
  }
}
const sortTop = (s) => Object.fromEntries(Object.keys(s).sort().map((k) => [k, s[k] && typeof s[k] === 'object' ? Object.fromEntries(Object.entries(s[k]).sort(([a], [b]) => (a < b ? -1 : 1))) : s[k]]));
