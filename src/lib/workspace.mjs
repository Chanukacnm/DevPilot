// Where a task's code lives, and immutable snapshots of it.
//
// worktree: each task has its own working copy under .devpilot/worktrees, on a detached commit, so no branch is created.
// shared:   tasks use the project folder, and file ownership decides which changes belong to which task.
import fs from 'node:fs';
import path from 'node:path';
import { fail, matchesAny, nowIso, uniq } from './util.mjs';
import { homeDir } from './spaces.mjs';

const AUTHOR = { GIT_AUTHOR_NAME: 'DevPilot Flow', GIT_AUTHOR_EMAIL: 'snapshots@devpilot.invalid', GIT_COMMITTER_NAME: 'DevPilot Flow', GIT_COMMITTER_EMAIL: 'snapshots@devpilot.invalid' };

export const taskDir = (ctx, item) => (item.workspace ? path.join(ctx.root, item.workspace) : ctx.root);

function linkShared(ctx, dir) {
  for (const name of ctx.config.workspace.link) {
    const from = path.join(homeDir(ctx), name); const to = path.join(dir, name);
    if (!fs.existsSync(from) || fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.symlinkSync(from, to, 'junction');
  }
}
/** Remove links before deleting a working copy. Deleting through a junction would empty the original folder. */
function unlinkShared(ctx, dir) {
  for (const name of ctx.config.workspace.link) {
    const p = path.join(dir, name);
    let st; try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink()) { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } }
  }
}

/** Prepare the place a task is built in. Returns the fields to store on the task. */
export function openWorkspace(ctx, item) {
  const base = ctx.git.head();
  if (!base) fail('NO_COMMITS', 'The repository needs at least one commit before implementation can start.');
  if (ctx.config.workspace.strategy === 'shared') return { workspace: '', base: item.base ?? base };
  const rel = path.posix.join('.devpilot', 'worktrees', item.id);
  const dir = path.join(ctx.root, rel);
  if (item.workspace && item.base && fs.existsSync(path.join(dir, '.git'))) return { workspace: rel, base: item.base };
  if (fs.existsSync(dir)) {
    if (fs.existsSync(path.join(dir, '.git')) && !changedFiles(ctx, { ...item, workspace: rel, base: ctx.git.at(dir).head() }).length) removeDir(ctx, dir);
    else fail('WORKSPACE_IN_USE', `${rel} already exists and holds work that is not recorded. Move it away, then try again.`);
  }
  ctx.git.run(['worktree', 'prune']);
  ctx.git.run(['worktree', 'add', '--detach', '--quiet', dir, base]);
  linkShared(ctx, dir);
  return { workspace: rel, base };
}

function removeDir(ctx, dir) {
  unlinkShared(ctx, dir);
  ctx.git.run(['worktree', 'remove', '--force', dir], { allow: ['--force'] });
}

/** Ignored files that Git would delete without a trace. Build output and caches listed in workspace.disposable are fine to lose. */
function ignoredFiles(ctx, dir) {
  const git = ctx.git.at(dir); const skip = [...ctx.config.workspace.link, ...ctx.config.workspace.disposable];
  return git.zlist(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']).map((f) => f.replace(/\/$/, '')).filter((f) => !skip.some((s) => f === s || f.startsWith(`${s}/`) || f.split('/').includes(s) || matchesAny(f, s)));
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
    const committed = git.head() === item.base ? [] : git.changedBetween(item.base, 'HEAD');
    return uniq([...dirty, ...committed]).filter((f) => !ctx.config.workspace.link.some((l) => f === l || f.startsWith(`${l}/`))).sort();
  }
  const known = item.snapshot ? ctx.state.snapshots[item.snapshot]?.files ?? [] : [];
  return uniq([...dirty.filter((f) => !f.startsWith('.devpilot/') && matchesAny(f, item.files)), ...known]).sort();
}

export function currentTree(ctx, item) {
  const files = changedFiles(ctx, item);
  return { files, tree: ctx.git.at(taskDir(ctx, item)).treeFrom(item.base, files) };
}

/** Record the task's exact content. The private ref keeps it from being cleaned up and is never pushed. */
export function takeSnapshot(ctx, draft, item, label) {
  const { files, tree } = currentTree(ctx, item);
  const last = item.snapshot && draft.snapshots[item.snapshot];
  if (last && last.tree === tree) return last;
  const n = Object.values(draft.snapshots).filter((s) => s.item === item.id).length + 1;
  const id = `${item.id}-S${n}`;
  const commit = ctx.git.commitTree(tree, [item.base], `Snapshot ${id}: ${label}\n`, AUTHOR);
  ctx.git.run(['update-ref', `refs/devpilot/snapshots/${item.id}/${n}`, commit]);
  const real = files.filter((f) => ctx.git.changedBetween(item.base, commit, [f]).length);
  const snap = { id, item: item.id, n, base: item.base, commit, tree, files: real, outside: real.filter((f) => !matchesAny(f, item.files)), label, at: nowIso(ctx.now()) };
  draft.snapshots[id] = snap;
  item.snapshot = id;
  return snap;
}
export const snapshotAuthor = AUTHOR;
