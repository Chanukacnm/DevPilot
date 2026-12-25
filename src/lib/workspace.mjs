// Where a task's code lives, and immutable snapshots of it.
//
// shared:   the default. Tasks use the project folder, and file ownership decides which changes belong to which task.
// worktree: each task has its own working copy under .devpilot/worktrees, on a detached commit, so no branch is created.
//           Only after the user's typed approval of task worktrees (branch-policy.mjs). A task that already has a working
//           copy, made by an earlier version or under that approval, keeps it until it is committed.
import fs from 'node:fs';
import path from 'node:path';
import { fail, findSecrets, matchesAny, nowIso, sha256, uniq } from './util.mjs';
import { homeDir, isCapability } from './spaces.mjs';
import { isVerified } from './lifecycle.mjs';
import { ACTIVE, owners } from './workers.mjs';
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

/** Make a check copy of a commit. Returns its folder. Copies left behind by a process that ended are removed first. */
export function openCheckCopy(ctx, commit) {
  const top = checksRoot(ctx); fs.mkdirSync(top, { recursive: true });
  for (const name of fs.readdirSync(top)) { const pid = Number(name.split('-').at(-1)); if (pid && pid !== process.pid && !alive(pid)) closeCheckCopy(ctx, path.join(top, name)); }
  const dir = path.join(top, `${commit.slice(0, 10)}-${process.pid}`);
  if (fs.existsSync(dir)) closeCheckCopy(ctx, dir);
  fs.mkdirSync(dir, { recursive: true });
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

/** Delete a check copy. Shared links are removed first, so the folders they lead to stay untouched. */
export function closeCheckCopy(ctx, dir) {
  if (!fs.existsSync(dir)) return;
  try { unlinkShared(ctx, dir); } catch { /* its files are gone already */ }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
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
  const known = item.snapshot ? ctx.state.snapshots[item.snapshot]?.files ?? [] : [];
  return uniq([...dirty.filter((f) => outsideState(f) && (matchesAny(f, item.files) || strayed(ctx, item, f))), ...known]).sort();
}

/**
 * In the shared folder: a file that is not on the task's list joins it only when its agent named it in its result. A file
 * that changed for another reason may be the user's, so it is never taken. Files the task needs but left out are found by
 * the test selection (imports that are not part of the commit).
 */
function strayed(ctx, item, f) {
  if (!item.opened || !(item.reported ?? []).includes(f) || item.before?.[f] !== undefined) return false;
  return !ownedByBusy(ctx, item, f);
}
function ownedByBusy(ctx, item, f) {
  const d = ctx.state; const busy = (o) => Object.values(d.workers).some((w) => w.item === o.id && ['builder', 'fixer'].includes(w.role) && (ACTIVE.has(w.status) || w.endedAt >= item.opened));
  return owners(d).some((o) => o.id !== item.id && isCapability(o) === isCapability(item) && matchesAny(f, o.files) && busy(o));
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
    if (!outsideState(f) || matchesAny(f, item.files) || ownedByBusy(ctx, item, f)) continue;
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
  const snap = { id, item: item.id, n, base: item.base, commit, tree, files: real, outside: real.filter((f) => !matchesAny(f, item.files)), label, at: nowIso(ctx.now()) };
  draft.snapshots[id] = snap;
  item.snapshot = id;
  return snap;
}
export const snapshotAuthor = AUTHOR;
