// Where a task's code lives, and immutable snapshots of it.
//
// shared:   the default. Tasks use the project folder, and file ownership decides which changes belong to which task.
// worktree: each task has its own working copy under .devpilot/worktrees, on a detached commit, so no branch is created.
//           Only after the user's typed approval of task worktrees (branch-policy.mjs). A task that already has a working
//           copy, made by an earlier version or under that approval, keeps it until it is committed.
import fs from 'node:fs';
import path from 'node:path';
import { fail, findSecrets, matchesAny, nowIso, sha256, shortId, toPosix, uniq } from './util.mjs';
import { homeDir } from './spaces.mjs';
import { isVerified } from './lifecycle.mjs';
import { ownerOf } from './workers.mjs';
import { taskStrategy, worktreesAllowed } from './branch-policy.mjs';

const ISOLATION = 'Making a separate working copy needs your approval of task worktrees: devpilot branch allow-worktrees';

const AUTHOR = { GIT_AUTHOR_NAME: 'DevPilot', GIT_AUTHOR_EMAIL: 'snapshots@devpilot.invalid', GIT_COMMITTER_NAME: 'DevPilot', GIT_COMMITTER_EMAIL: 'snapshots@devpilot.invalid' };

export const taskDir = (ctx, item) => (item.workspace ? path.join(ctx.root, item.workspace) : ctx.root);

const slash = (p) => p.split(path.sep).join('/');
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const MADE = '.devpilot-links'; // marks a folder that was put together here and can be taken apart again

/** Where an entry of an installed-packages folder leads when it is one of the project's own packages, or null. */
function ownPackage(home, p) {
  if (!isLink(p)) return null;
  let to; try { to = fs.realpathSync.native(p); } catch { return null; }
  const rel = slash(path.relative(fs.realpathSync.native(home), to));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split('/').includes('node_modules') ? rel : null;
}
/**
 * Share an installed folder with a working copy. When some of its entries are the project's own packages, they have to
 * lead to the packages in the working copy. Otherwise its tests would run against the code in the project folder.
 */
function linkFolder(home, dir, from, to) {
  const entries = fs.readdirSync(from, { withFileTypes: true }); const mine = (p) => ownPackage(home, p);
  const scoped_ = entries.filter((e) => e.isDirectory() && e.name.startsWith('@') && fs.readdirSync(path.join(from, e.name)).some((n) => mine(path.join(from, e.name, n)))).map((e) => e.name);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (!scoped_.length && !entries.some((e) => mine(path.join(from, e.name)))) { fs.symlinkSync(from, to, 'junction'); return; }
  fs.mkdirSync(to); fs.writeFileSync(path.join(to, MADE), '');
  const put = (src, dst) => { const rel = mine(src); if (rel) fs.symlinkSync(path.join(dir, rel), dst, 'junction'); else if (fs.statSync(src, { throwIfNoEntry: false })?.isDirectory()) fs.symlinkSync(fs.realpathSync.native(src), dst, 'junction'); else if (fs.existsSync(src)) fs.copyFileSync(src, dst); };
  for (const e of entries) {
    if (!scoped_.includes(e.name)) { put(path.join(from, e.name), path.join(to, e.name)); continue; }
    fs.mkdirSync(path.join(to, e.name)); for (const n of fs.readdirSync(path.join(from, e.name))) put(path.join(from, e.name, n), path.join(to, e.name, n));
  }
}
/** The configured folders at the top, and the same folders inside the project's packages. */
function sharedFolders(ctx, dir) {
  const inside = ctx.git.at(dir).zlist(['ls-files', '-z', '--', 'package.json', ':(glob)**/package.json']).map((f) => path.posix.dirname(f)).filter((d) => d !== '.');
  return ctx.config.workspace.link.flatMap((name) => [name, ...(name.includes('/') ? [] : inside.map((d) => `${d}/${name}`))]);
}
/** Where the shared folders of a working copy are linked, and the real folder each leads to. */
export function sharedLinks(ctx, dir) {
  const home = homeDir(ctx); const out = [];
  for (const at of sharedFolders(ctx, dir)) { try { out.push({ at, to: fs.realpathSync.native(path.join(home, at)) }); } catch { /* not installed */ } }
  return out;
}
export function linkShared(ctx, dir) {
  const home = homeDir(ctx);
  for (const name of sharedFolders(ctx, dir)) {
    const from = path.join(home, name); const to = path.join(dir, name);
    if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory() || fs.existsSync(to) || isLink(to)) continue;
    linkFolder(home, dir, from, to);
  }
}
/** Remove links before deleting a working copy. Deleting through a link would empty the original folder. */
export function unlinkShared(ctx, dir) {
  const drop = (p) => { if (isLink(p)) { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } } };
  for (const name of sharedFolders(ctx, dir)) {
    const p = path.join(dir, name); drop(p);
    if (!fs.existsSync(path.join(p, MADE))) continue;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); drop(q); if (e.isDirectory() && !e.isSymbolicLink() && e.name.startsWith('@')) { for (const n of fs.readdirSync(q)) drop(path.join(q, n)); } }
    fs.rmSync(p, { recursive: true, force: true });
  }
}

const contentOf = (dir, f) => { try { const p = path.join(dir, f); return fs.lstatSync(p).isFile() ? sha256(fs.readFileSync(p)).slice(0, 24) : 'other'; } catch { return 'gone'; } };
const outsideState = (f) => !f.startsWith('.devpilot/');

// In the shared folder a shell command can change files as well. The changed files are noted before the command and
// compared after it; what differs counts as the agent's. A user editing the same files at that moment is not told apart.
const shellNote = (ctx, key) => path.join(ctx.root, '.devpilot', 'tmp', `shell-${String(key).replace(/[^\w-]/g, '_').slice(0, 120)}.json`);
// Large files are compared by size and time only, so that the hook stays quick.
const signature = (dir, f) => { try { const s = fs.lstatSync(path.join(dir, f)); return s.isFile() && s.size > 8 * 1024 * 1024 ? `${s.size}:${s.mtimeMs}` : contentOf(dir, f); } catch { return 'gone'; } };
const changedNow = (ctx) => Object.fromEntries(ctx.git.dirty().map((x) => x.file).filter(outsideState).slice(0, 2000).map((f) => [f, signature(ctx.root, f)]));
export function shellBefore(ctx, key) { const p = shellNote(ctx, key); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(changedNow(ctx))); }
/** Files the command changed or made, or null when nothing was noted before it. */
export function shellAfter(ctx, key) {
  const p = shellNote(ctx, key); let before;
  try { before = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } finally { fs.rmSync(p, { force: true }); }
  const now = changedNow(ctx); return Object.keys(now).filter((f) => now[f] !== before[f]);
}

/** Copies of the user's uncommitted files as they were when a task started in the shared folder, so that none is lost. */
export const draftsDir = (ctx, item) => path.join(ctx.root, '.devpilot', 'drafts', item.id);
// Only text files of up to 1 MB, 20 MB in all, and none that holds what looks like a secret. Removed when the task is done.
function keepDrafts(ctx, item, files) {
  let room = 20 * 1024 * 1024;
  for (const f of files.slice(0, 2000)) {
    try {
      const p = path.join(ctx.root, f); const s = fs.lstatSync(p, { throwIfNoEntry: false }); if (!s?.isFile() || s.size > 1024 * 1024 || s.size > room) continue;
      const text = fs.readFileSync(p); if (text.includes(0) || findSecrets(text.toString('utf8')).length) continue;
      room -= s.size; const to = path.join(draftsDir(ctx, item), f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, text);
    } catch { /* held by another program: no copy, and the finding says so */ }
  }
}
export function dropDrafts(ctx, item) { try { fs.rmSync(draftsDir(ctx, item), { recursive: true, force: true }); } catch { /* removed next time */ } }

/** Prepare the place a task is built in. Returns the fields to store on the task. */
export function openWorkspace(ctx, item) {
  const base = ctx.git.head(); const opened = nowIso(ctx.now());
  if (!base) fail('NO_COMMITS', 'The repository needs at least one commit before implementation can start.');
  const rel = path.posix.join('.devpilot', 'worktrees', item.id);
  const dir = path.join(ctx.root, rel);
  // A working copy that exists is used as it is, whatever the strategy is now: it may hold the task's work.
  if (item.workspace && item.base && fs.existsSync(path.join(ctx.root, item.workspace, '.git'))) return { workspace: item.workspace, base: item.base, opened: item.opened ?? opened };
  if (item.workspace && item.snapshot && restoreWorkspace(ctx, item)) return { workspace: rel, base: item.base, opened: item.opened ?? opened };
  if (taskStrategy(ctx) === 'shared') {
    // A working copy that was assigned but recorded nothing, and is gone, holds nothing to keep: the task moves to the
    // project folder. A folder in its place that is not a working copy may hold someone's files, so it stops the task.
    if (item.workspace && fs.existsSync(path.join(ctx.root, item.workspace))) fail('WORKSPACE_IN_USE', `${item.workspace} exists but is not a working copy any more. Move it away, then try again.`);
    if (item.base && !item.workspace) return { workspace: '', base: item.base, opened: item.opened ?? opened, before: item.before ?? {} };
    const dirty = ctx.git.dirty().map((d) => d.file).filter(outsideState); const mine = dirty.filter((f) => matchesAny(f, item.files));
    if (mine.length) fail('DIRTY_FILES', `${item.id} needs files that have uncommitted changes: ${mine.slice(0, 5).join(', ')}. Commit or stash them, so that your changes and the task do not mix. Work continues by itself then.`, { files: mine });
    keepDrafts(ctx, item, dirty);
    return { workspace: '', base, opened, before: Object.fromEntries(dirty.slice(0, 2000).map((f) => [f, signature(ctx.root, f)])) };
  }
  if (fs.existsSync(dir)) {
    const at = fs.existsSync(path.join(dir, '.git')) ? ctx.git.at(dir).head() : null;
    if (!at || changedFiles(ctx, { ...item, workspace: rel, base: at, snapshot: null }).length) fail('WORKSPACE_IN_USE', `${rel} already exists and holds work that is not recorded. Move it away, then try again.`);
    if (at === base) { linkShared(ctx, dir); return { workspace: rel, base, opened }; } // prepared a moment ago
    removeDir(ctx, dir);
  }
  addWorktree(ctx, dir, base);
  return { workspace: rel, base, opened };
}

/** The only place a worktree is made: on a detached commit, and only while task worktrees are allowed. */
function addWorktree(ctx, dir, base) {
  if (!worktreesAllowed(ctx)) fail('ISOLATION_NEEDED', ISOLATION);
  ctx.git.run(['worktree', 'prune']);
  ctx.git.run(['worktree', 'add', '--detach', '--quiet', dir, base], { allow: ['add'] });
  linkShared(ctx, dir);
}

/** A working copy that was deleted by hand is made again from the last snapshot. Returns false when nothing was missing. */
export function restoreWorkspace(ctx, item) {
  const dir = item.workspace && path.join(ctx.root, item.workspace); const snap = item.snapshot && ctx.state.snapshots[item.snapshot];
  if (!dir || fs.existsSync(path.join(dir, '.git')) || !snap || isVerified(item)) return false;
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) fail('WORKSPACE_IN_USE', `${item.workspace} is damaged and still holds files. Move it away, then try again. The last recorded content is safe.`);
  if (!worktreesAllowed(ctx)) fail('ISOLATION_NEEDED', `The working copy of ${item.id} is missing. Its last recorded content is safe in ${item.snapshot}. ${ISOLATION}`);
  addWorktree(ctx, dir, item.base); ctx.git.at(dir).run(['read-tree', '-u', '--reset', snap.tree]);
  return true;
}

function removeDir(ctx, dir) {
  unlinkShared(ctx, dir);
  ctx.git.run(['worktree', 'remove', '--force', dir], { allow: ['--force'] });
}

// ---- check copies ------------------------------------------------------------------------------------------------------
// The checks of a combined result run on exactly its committed content, away from uncommitted files. A check copy is a
// small repository of its own in .devpilot/checks: it borrows the objects of the project's repository (an alternates
// file), has a detached HEAD and no branch, and is not registered as a worktree. It is deleted after the checks.
const checksRoot = (ctx) => path.join(ctx.root, '.devpilot', 'checks');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The check copies this process has open. One it could not delete (a process still uses it) is removed by a later clean-up. */
const OPEN_COPIES = new Set();
/** Make a check copy of a commit. Returns its folder. Copies left behind by a process that ended are removed first. */
export function openCheckCopy(ctx, commit) {
  const top = checksRoot(ctx); fs.mkdirSync(top, { recursive: true });
  // <commit>-<process>-<id>: each call has its own copy, so two checks of the same commit in one process do not remove each
  // other's (T8). A copy of a process that ended is removed; older names end in the process ID.
  // A copy of this process that is no longer open is one it could not delete before (FO-5).
  for (const name of fs.readdirSync(top)) { const dir = path.join(top, name); const pid = Number(/^[^-]+-(\d+)(?:-[^-]+)?$/.exec(name)?.[1]); if (pid && (pid === process.pid ? !OPEN_COPIES.has(dir) : !alive(pid))) closeCheckCopy(ctx, dir); }
  const dir = path.join(top, `${commit.slice(0, 10)}-${process.pid}-${shortId(4).replace(/[^a-z0-9]/gi, 'x')}`);
  if (fs.existsSync(dir)) closeCheckCopy(ctx, dir);
  fs.mkdirSync(dir, { recursive: true }); OPEN_COPIES.add(dir);
  const git = ctx.git.at(dir); git.run(['init', '--quiet']);
  const objects = path.resolve(ctx.root, ctx.git.text(['rev-parse', '--git-common-dir']), 'objects');
  fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${slash(objects)}\n`);
  // Line endings are written the way the project's own checkout writes them.
  for (const key of ['core.autocrlf', 'core.eol', 'core.symlinks']) { const v = ctx.git.try(['config', '--get', key]); if (v) git.run(['config', key, v]); }
  git.run(['update-ref', '--no-deref', 'HEAD', commit]);
  git.run(['read-tree', '-u', '--reset', commit]);
  linkShared(ctx, dir);
  return dir;
}

/**
 * The content a task in the shared folder is committed with (ext2 ii): HEAD with the task's snapshot files as whole files,
 * which is what its commit holds. Its checks run on exactly this, never on other tasks' uncommitted files.
 */
export function commitContent(ctx, item) {
  const snap = ctx.state.snapshots[item.snapshot]; const head = ctx.git.head();
  if (item.inclusion) return { commit: snap.commit, tree: snap.tree }; // commits to include are checked exactly as they are (T11-a)
  if (head === snap.base) return { commit: snap.commit, tree: snap.tree };
  const blobs = ctx.git.blobs(snap.commit, snap.files); const gone = snap.files.filter((f) => !blobs.has(f));
  const tree = ctx.git.withIndex((env) => {
    ctx.git.run(['read-tree', head], { env });
    if (gone.length) ctx.git.run(['update-index', '--force-remove', '-z', '--stdin'], { env, input: `${gone.join('\0')}\0` });
    const info = [...blobs].map(([f, v]) => { const [mode, id] = v.split(':'); return `${mode} ${id}\t${f}`; });
    if (info.length) ctx.git.run(['update-index', '-z', '--index-info'], { env, input: `${info.join('\0')}\0` });
    return ctx.git.text(['write-tree'], { env });
  });
  return { tree, commit: ctx.git.commitTree(tree, [head], `Check copy of ${snap.id}\n`, AUTHOR) };
}
/**
 * The content `item` is committed with, with the snapshot files of `others` added as whole files: what their commits hold
 * together. A check that fails for two tasks that each wait for the other runs once on this (FO-4).
 */
export function combinedContent(ctx, item, others) {
  const own = commitContent(ctx, item);
  const tree = ctx.git.withIndex((env) => {
    ctx.git.run(['read-tree', own.tree], { env });
    for (const o of others) {
      const snap = ctx.state.snapshots[o.snapshot]; const blobs = ctx.git.blobs(snap.commit, snap.files); const gone = snap.files.filter((f) => !blobs.has(f));
      if (gone.length) ctx.git.run(['update-index', '--force-remove', '-z', '--stdin'], { env, input: `${gone.join('\0')}\0` });
      const info = [...blobs].map(([f, v]) => { const [mode, id] = v.split(':'); return `${mode} ${id}\t${f}`; });
      if (info.length) ctx.git.run(['update-index', '-z', '--index-info'], { env, input: `${info.join('\0')}\0` });
    }
    return ctx.git.text(['write-tree'], { env });
  });
  return { tree, commit: ctx.git.commitTree(tree, [ctx.git.head()], `Check copy of ${item.snapshot} with ${others.map((o) => o.snapshot).join(', ')}\n`, AUTHOR) };
}
/** A check copy of the content the task is committed with. close() removes it. */
export function openTaskCopy(ctx, item) {
  const c = commitContent(ctx, item); const dir = openCheckCopy(ctx, c.commit);
  return { ...c, dir, close: () => closeCheckCopy(ctx, dir) };
}

/**
 * Delete a check copy. Shared links are removed first, so the folders they lead to stay untouched. A copy that cannot be
 * deleted now (on Windows, a process a check left running may still use it) is left for a later clean-up: the check's
 * result stands, and nothing is thrown (FO-5). Returns whether it is gone.
 */
export function closeCheckCopy(ctx, dir) {
  OPEN_COPIES.delete(dir);
  if (!fs.existsSync(dir)) return true;
  try { unlinkShared(ctx, dir); } catch { /* its files are gone already */ }
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); return true; } catch { return false; }
}

/** Ignored files that Git would delete without a trace. Build output and caches listed in workspace.disposable are fine to lose. */
function ignoredFiles(ctx, dir) {
  const git = ctx.git.at(dir); const skip = [...ctx.config.workspace.link, ...ctx.config.workspace.disposable];
  return git.zlist(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).map((f) => f.replace(/\/$/, '')).filter((f) => !skip.some((s) => f === s || f.startsWith(`${s}/`) || f.split('/').includes(s) || matchesAny(f, s)));
}

/**
 * Files a task needs that Git leaves out because of an ignore rule: ones its agent named, ones on its own list that are not
 * build output, and ones its code imports. Without this they would be missing in the commit and nobody would notice.
 */
export function leftOut(ctx, item, imported = []) {
  const dir = taskDir(ctx, item); const git = ctx.git.at(dir); const waste = ctx.config.workspace.disposable; const links = ctx.config.workspace.link;
  const built = (f) => waste.some((s) => f.split('/').includes(s) || matchesAny(path.posix.basename(f), s));
  const wanted = uniq([...(item.reported ?? []), ...imported]).filter((f) => fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.isFile());
  const list = (...more) => git.zlist(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', ...more], { env: { GIT_LITERAL_PATHSPECS: '1' } }); const linked = (f) => links.some((l) => f.split('/').includes(l));
  const top = list('--directory').filter((f) => outsideState(f) && !linked(f) && !built(f.replace(/\/$/, ''))); const folders = top.filter((f) => f.endsWith('/'));
  const listed = [...top.filter((f) => !f.endsWith('/')), ...(folders.length ? list('--', ...folders.slice(0, 200)) : [])].filter((f) => !built(f) && matchesAny(f, item.files));
  return uniq([...listed, ...(wanted.length ? list('--', ...wanted) : [])]).filter((f) => outsideState(f) && !linked(f) && item.before?.[f] === undefined).sort();
}

/** Remove a working copy, but only when its content is exactly what was committed. Otherwise it is kept. */
export function closeWorkspace(ctx, item) {
  if (!item.workspace) return { removed: false };
  const dir = path.join(ctx.root, item.workspace);
  if (!fs.existsSync(dir)) return { removed: true };
  const snap = item.snapshot && ctx.state.snapshots[item.snapshot];
  if (!snap || currentTree(ctx, item).tree !== snap.tree) return { removed: false, reason: 'The working copy has changes that were not reviewed' };
  const kept = ignoredFiles(ctx, dir);
  if (kept.length) return { removed: false, reason: `The working copy holds ignored files that are not stored anywhere else: ${kept.slice(0, 5).join(', ')}` };
  try { removeDir(ctx, dir); return { removed: true }; } catch (e) { return { removed: false, reason: e.message }; }
}

/** Files this task has changed since its base. */
export function changedFiles(ctx, item) {
  const git = ctx.git.at(taskDir(ctx, item));
  const dirty = git.dirty().map((d) => d.file);
  if (item.workspace) {
    const committed = git.head() === item.base ? [] : git.changedBetween(item.base, 'HEAD'); const links = ctx.config.workspace.link;
    return uniq([...dirty, ...committed]).filter((f) => !links.some((l) => f === l || f.startsWith(`${l}/`) || (!l.includes('/') && f.split('/').includes(l)))).sort();
  }
  // Files the task gave to another task (devpilot files reassign) are no longer carried over from its last snapshot (T8).
  const known = (item.snapshot ? ctx.state.snapshots[item.snapshot]?.files ?? [] : []).filter((f) => !(item.gave ?? []).includes(f) || matchesAny(f, item.files));
  return uniq([...dirty.filter((f) => outsideState(f) && (matchesAny(f, item.files) || strayed(ctx, item, f))), ...known, ...committedElsewhere(ctx, item).map((x) => x.file)]).sort();
}

/**
 * Files of the task that a commit DevPilot did not make for another verified task changed since the task began (ext2 iv):
 * the user's own commit, for example. They stay in the task's snapshot, so the reviewer sees them as part of the task.
 * The task's own interrupted commit (its trailer) counts too. Returns [{ file, commits }].
 */
export function committedElsewhere(ctx, item) {
  if (item.workspace || !item.base || !(item.files ?? []).length) return [];
  let head; try { head = ctx.git.head(); } catch { return []; }
  if (!head || head === item.base) return [];
  let files; try { files = ctx.git.changedBetween(item.base, 'HEAD').filter((f) => matchesAny(f, item.files) && outsideState(f)); } catch { return []; }
  if (!files.length) return [];
  const others = new Set(Object.values(ctx.state.commits ?? {}).filter((c) => c.item && c.item !== item.id && c.status === 'verified').map((c) => c.sha));
  const out = new Map();
  const text = ctx.git.text(['log', '--no-show-signature', '--no-renames', '--format=%x1e%H%x1f%(trailers:key=DevPilot-Task,valueonly,separator=%x2C)', '--name-only', `${item.base}..HEAD`, '--', ...files]);
  for (const rec of text.split('\x1e').slice(1)) {
    const [first, ...names] = rec.split('\n'); const [sha] = first.split('\x1f');
    if (others.has(sha)) continue;
    for (const f of names.map((n) => toPosix(n.trim())).filter((n) => files.includes(n))) out.set(f, [...(out.get(f) ?? []), sha]);
  }
  return [...out].map(([file, commits]) => ({ file, commits }));
}

/**
 * In the shared folder: a file that is not on the task's list joins it only when its agent named it in its result. A file
 * that changed for another reason may be the user's, so it is never taken. Files the task needs but left out are found by
 * the test selection (imports that are not part of the commit).
 */
function strayed(ctx, item, f) {
  if (!item.opened || !(item.reported ?? []).includes(f) || item.before?.[f] !== undefined) return false;
  // A file another task holds until its commit exists is never taken, also when that task is idle or verified (T8).
  return !ownerOf(ctx.state, item, f);
}

/**
 * In the shared folder: files that changed while the task ran but are not part of it. `mixed` were named by the agent but
 * hold the user's earlier changes too; `unnamed` are tracked files the agent edited but did not name; `others` changed
 * without the agent editing them, so they may be the user's. None is committed: the first two become findings for the
 * agent, the last a notice for the user.
 */
export function leftBehind(ctx, item) {
  if (item.workspace || !item.opened) return { mixed: [], unnamed: [], others: [] };
  const mixed = []; const unnamed = []; const others = [];
  for (const { file: f, code } of ctx.git.dirty()) {
    if (!outsideState(f) || matchesAny(f, item.files) || ownerOf(ctx.state, item, f)) continue;
    const was = item.before?.[f]; if (was !== undefined && was === signature(ctx.root, f)) continue;
    const edited = (item.edited ?? []).includes(f);
    if ((item.reported ?? []).includes(f) || (edited && was !== undefined)) { if (was !== undefined) mixed.push(f); } else if (code !== '??' && was === undefined) (edited ? unnamed : others).push(f);
  }
  return { mixed: mixed.sort(), unnamed: unnamed.sort(), others: others.sort() };
}

export function currentTree(ctx, item) {
  const files = changedFiles(ctx, item);
  return { files, tree: ctx.git.at(taskDir(ctx, item)).treeFrom(item.base, files) };
}

/** Record the task's exact content. The private ref keeps it from being cleaned up and is never pushed. */
export function takeSnapshot(ctx, draft, item, label) {
  const { tree } = currentTree(ctx, item);
  const last = item.snapshot && draft.snapshots[item.snapshot];
  if (last && last.tree === tree) return last;
  const n = Object.values(draft.snapshots).filter((s) => s.item === item.id).length + 1;
  const id = `${item.id}-S${n}`;
  const commit = ctx.git.commitTree(tree, [item.base], `Snapshot ${id}: ${label}\n`, AUTHOR);
  ctx.git.run(['update-ref', `refs/devpilot/snapshots/${item.id}/${n}`, commit]);
  const real = ctx.git.changedBetween(item.base, commit).sort();
  const elsewhere = committedElsewhere(ctx, item).filter((x) => real.includes(x.file));
  const snap = { id, item: item.id, n, base: item.base, commit, tree, files: real, outside: real.filter((f) => !matchesAny(f, item.files)), ...(elsewhere.length ? { elsewhere } : {}), label, at: nowIso(ctx.now()) };
  draft.snapshots[id] = snap;
  item.snapshot = id;
  return snap;
}
export const snapshotAuthor = AUTHOR;
