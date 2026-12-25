// Branch continuity (BR-1). DevPilot works on the branch that is checked out and never creates, switches, renames or
// deletes a branch by itself. Committing or pushing on a protected branch, or on the target of a delivery route, needs the
// user's typed approval, and so do task worktrees for parallel agents. Approvals are kept in the saved state with the
// branch they name; the policy itself (branch.protected, branch.allowWorktrees) is in the configuration. Both survive
// restarts, resuming and planning again. See docs/branches-and-workers.md.
import fs from 'node:fs';
import path from 'node:path';
import { fail, matchesAny, nowIso, readJson, uniq } from './util.mjs';
import { requestApproval } from './approvals.mjs';
import { configFile, saveConfig } from './config.mjs';

/** Always protected, whatever the configuration says. branch.protected adds names or patterns. */
export const PROTECTED = Object.freeze(['main', 'master', 'develop']);
export const protectedBranches = (config) => uniq([...PROTECTED, ...(config.branch?.protected ?? [])]);
export const targetsOf = (config) => uniq((config.delivery?.routes ?? []).map((r) => r.target));

/** Why committing or pushing on this branch needs an approval: it is a route's target, or protected. Null when neither. */
export function guardOf(config, branch) {
  if (!branch) return null;
  if (targetsOf(config).includes(branch)) return 'target';
  return protectedBranches(config).some((p) => p === branch || matchesAny(branch, p)) ? 'protected' : null;
}
const guardText = (why, branch) => (why === 'target' ? `"${branch}" is the target of pull requests` : `"${branch}" is a protected branch`);

/** The newest answer for this action on this branch; a push approval counts only for the remote it names. */
const latest = (d, action, branch, remote = null) => Object.values(d.approvals ?? {}).filter((a) => a.kind === 'protected-branch' && a.items?.action === action && a.items?.branch === branch && (action !== 'push' || a.items?.remote === remote) && a.status !== 'superseded').sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2))).at(-1) ?? null;
export const branchAllowed = (d, action, branch, remote = null) => latest(d, action, branch, remote)?.status === 'approved';
/** Only its own typed protected-branch approval allows commits on a guarded branch. The scope approval never does. */
export const commitAllowed = (d, branch) => branchAllowed(d, 'commit', branch);

/**
 * Why verified work cannot be committed on the checked-out branch now, or null. Pure: it asks nothing. Generated
 * capabilities live in DevPilot's own repository, so they are never held.
 */
export function commitHold(ctx, d = ctx.state) {
  if (ctx.space === 'capabilities') return null;
  const branch = ctx.git.branch(); const why = guardOf(ctx.config, branch);
  if (!why || commitAllowed(d, branch)) return null;
  return { branch, why, approval: latest(d, 'commit', branch) };
}

const TEXT = {
  commit: (branch, why) => ({
    title: `Commit verified work directly on "${branch}"`,
    details: [`Warning: ${guardText(why, branch)}. Each verified task would be committed straight onto it, with no pull request in between`, 'DevPilot never creates or switches branches. To keep it off this branch, create and check out your own branch: work continues there', `Approve to allow commits on "${branch}" in this project. Reject to keep verified work uncommitted in the working folder; to ask again: devpilot branch allow-protected`],
  }),
  push: (branch, why, remote) => ({
    title: `Push "${branch}" to ${remote}`,
    details: [`Warning: ${guardText(why, branch)}. Pull requests would come from it, and pushing updates ${remote}/${branch} directly`, 'Only new commits are added. Nothing is force-pushed or rewritten', `Approve to allow pushing "${branch}" in this project. Reject to keep the commits on this computer`],
  }),
};

/**
 * Ask for the typed approval of committing or pushing on a guarded branch. Returns null when it is not needed or already
 * given, else the request. A rejected request is not asked again by itself; `force` (devpilot branch allow-protected) asks again.
 */
export function askBranchApproval(ctx, d, emit, action, branch = ctx.git.branch(), { force = false } = {}) {
  const why = guardOf(ctx.config, branch); if (!why) return null;
  // A pull request target is never pushed, whatever is approved, so asking would allow nothing.
  if (action === 'push' && why === 'target') fail('BRANCH_POLICY', `"${branch}" is the target of pull requests and is never pushed by DevPilot, so there is nothing to approve. Check out your own branch to deliver from it.`);
  const remote = action === 'push' ? ctx.config.delivery.remote : null;
  const last = latest(d, action, branch, remote);
  if (last?.status === 'approved') return null;
  if (last?.status === 'pending' || (last?.status === 'rejected' && !force)) return last;
  const t = TEXT[action](branch, why, ctx.config.delivery.remote);
  return requestApproval(ctx, d, emit, { kind: 'protected-branch', title: t.title, details: t.details, binding: remote ? `${action}:${branch}@${remote}` : `${action}:${branch}`, decision: action, items: { action, branch, why, ...(remote ? { remote } : {}) } });
}

/**
 * When the checked-out branch is guarded, the scope approval carries a warning, and committing there is asked at the same
 * time as a separate typed protected-branch approval. Approving the scope alone never allows commits on that branch.
 * Returns the warning and the branch request, or null.
 */
export function scopeBranch(ctx, d, emit) {
  if (ctx.config.mode === 'advisory' || ctx.space === 'capabilities' || !ctx.config.commits.auto) return null;
  const branch = ctx.git.branch(); const why = guardOf(ctx.config, branch); if (!why) return null;
  const ask = askBranchApproval(ctx, d, emit, 'commit', branch);
  const state = !ask ? 'is already approved' : ask.status === 'rejected' ? `was rejected in ${ask.id}` : `is asked separately in ${ask.id}`;
  return { branch, approval: ask?.id ?? null, text: `Warning: ${guardText(why, branch)}. Approving the scope does not allow commits on it: committing verified tasks directly on "${branch}" needs its own typed approval, which ${state}. DevPilot never creates or switches branches: to keep work off "${branch}", create and check out your own branch, then start again` };
}

// ---- task worktrees ----------------------------------------------------------------------------------------------------

const isolationOf = (d) => Object.values(d.approvals ?? {}).filter((a) => a.kind === 'isolation' && a.status !== 'superseded').sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2))).at(-1) ?? null;
/**
 * Separate working copies for tasks: only with the typed approval in the state, branch.allowWorktrees and
 * workspace.strategy "worktree" in the configuration. DevPilot's own capability repository always uses them.
 */
export function worktreesAllowed(ctx, d = ctx.state) {
  if (ctx.space === 'capabilities') return true;
  return ctx.config.workspace.strategy === 'worktree' && ctx.config.branch?.allowWorktrees === true && isolationOf(d)?.status === 'approved';
}
export const taskStrategy = (ctx, d = ctx.state) => (worktreesAllowed(ctx, d) ? 'worktree' : 'shared');

export function requestIsolation(ctx, d, emit) {
  const last = isolationOf(d); if (last?.status === 'approved' || last?.status === 'pending') return last;
  return requestApproval(ctx, d, emit, {
    kind: 'isolation', title: 'Allow separate working copies (task worktrees) for parallel agents', binding: 'isolation', decision: 'isolation',
    details: ['Each new task gets its own Git worktree in .devpilot/worktrees, on a detached commit. No branch is created', 'Without this, tasks share the project folder: tasks whose files overlap, or whose files are not known exactly, run one after the other', 'Recorded in the saved state and in the configuration (workspace.strategy worktree, branch.allowWorktrees true). Set branch.allowWorktrees to false to stop it'],
  });
}

/** An approved isolation request is written into the configuration once, so that the choice is visible and kept there. */
export function applyBranchAnswer(ctx, d, emit, a) {
  if (a.kind !== 'isolation' || a.status !== 'approved') return;
  const raw = readJson(configFile(ctx.root), {});
  raw.workspace = { ...raw.workspace, strategy: 'worktree' }; raw.branch = { ...raw.branch, allowWorktrees: true };
  saveConfig(ctx.root, raw);
  // This process goes on with the new values too. Neither key changes the policy fingerprint (config.mjs): the isolation
  // approval just given is what allows the working copies, so the scope approval stays valid.
  ctx.config.workspace.strategy = 'worktree'; ctx.config.branch = { ...ctx.config.branch, allowWorktrees: true };
  emit('branch.worktrees', { summary: `Task worktrees are allowed (${a.id}). New tasks get a working copy of their own in .devpilot/worktrees` });
}

/** Tasks that still use a separate working copy made by an earlier version, or under an earlier approval. */
export const existingCopies = (ctx, d) => Object.values(d.items ?? {}).filter((i) => i.workspace && i.space !== 'capabilities' && i.delivery === 'none').map((i) => i.id).sort();

/** A project that used task worktrees is told once that new tasks run in the project folder now. */
export function noticeNewDefault(ctx, d, emit) {
  if (d.meta.branchPolicy?.worktreeNotice || worktreesAllowed(ctx, d)) return;
  const copies = existingCopies(ctx, d); let folders = [];
  try { folders = fs.readdirSync(path.join(ctx.root, '.devpilot', 'worktrees'), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('_')).map((e) => e.name); } catch { /* none */ }
  if (!copies.length && !folders.length) return;
  d.meta.branchPolicy = { ...d.meta.branchPolicy, worktreeNotice: { at: nowIso(ctx.now()), tasks: copies } };
  emit('branch.policy', { summary: `New tasks now run in the project folder, and tasks whose files overlap run one after the other. ${copies.length ? `${copies.join(', ')} keep${copies.length === 1 ? 's' : ''} its working copy until committed. ` : ''}To give new tasks separate working copies again: devpilot branch allow-worktrees` });
}

/** What the screens show: the checked-out branch and the pull request targets, separately, and what needs an approval. */
export function branchView(ctx, d = ctx.state) {
  const active = ctx.git.branch(); const guard = guardOf(ctx.config, active);
  const state = (action) => (!active ? 'detached' : !guard ? 'not protected' : action === 'push' && guard === 'target' ? 'never pushed (pull request target)' : (action === 'commit' ? commitAllowed(d, active) : branchAllowed(d, action, active, ctx.config.delivery.remote)) ? 'allowed' : latest(d, action, active, action === 'push' ? ctx.config.delivery.remote : null)?.status === 'rejected' ? 'rejected' : 'needs approval');
  const iso = isolationOf(d);
  return {
    active, working: d.meta.branch?.name ?? null, detached: !active, policy: 'continue-current',
    targets: (ctx.config.delivery?.routes ?? []).map((r) => ({ route: r.id, target: r.target, source: r.source || active })),
    protected: protectedBranches(ctx.config), guard, commits: state('commit'), pushes: state('push'),
    worktrees: { strategy: taskStrategy(ctx, d), allowed: worktreesAllowed(ctx, d), approval: iso?.status === 'approved' ? iso.id : null, requested: iso?.status === 'pending' ? iso.id : null, existing: existingCopies(ctx, d) },
    notice: d.meta.branchPolicy?.worktreeNotice ?? null,
  };
}

/** The lines `devpilot status` and `devpilot branch` print. */
export function branchText(v) {
  const targets = uniq(v.targets.map((t) => t.target));
  return [
    `Branch: ${v.active ?? 'none (detached HEAD)'}${v.guard ? ` (${v.guard === 'target' ? 'a pull request target' : 'protected'}; commits: ${v.commits}${targets.length ? `; pushes: ${v.guard === 'target' ? 'never' : v.pushes}` : ''})` : ''}`,
    `Pull request target: ${targets.length ? targets.join(', ') : 'none (delivery has no route)'}`,
  ];
}
