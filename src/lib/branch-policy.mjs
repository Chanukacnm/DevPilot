// Branch continuity (BR-1). DevPilot works on the branch that is checked out and never creates, switches, renames or
// deletes a branch by itself. Committing or pushing on a protected branch, or on the target of a delivery route, needs the
// user's typed approval, and so do task worktrees for parallel agents. Approvals are kept in the saved state with the
// branch they name; the policy itself (branch.protected, branch.allowWorktrees) is in the configuration. Both survive
// restarts, resuming and planning again. See docs/branches-and-workers.md.
import fs from 'node:fs';
import path from 'node:path';
import { clip, fail, matchesAny, nowIso, readJson, uniq } from './util.mjs';
import { requestApproval } from './approvals.mjs';
import { addBlocker, legacyBranch, openBlockers, resolveBlocker } from './blockers.mjs';
import { rangeCommits, recordCommits } from './commit.mjs';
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
    continued: d.meta.branch?.continued ?? null, adopted: d.meta.branch?.adoptions?.at(-1) ?? null, diverged: active && d.meta.branch?.name && active !== d.meta.branch.name ? { working: d.meta.branch.name, active, ...(continuesItself(ctx, d, active) ? { continues: true, way: continuesText(ctx, d, active) } : { continues: false, way: branchWay(ctx, d, active) }) } : null,
  };
}

/** The lines `devpilot status` and `devpilot branch` print. */
export function branchText(v) {
  const targets = uniq(v.targets.map((t) => t.target));
  return [
    `Branch: ${v.active ?? 'none (detached HEAD)'}${v.guard ? ` (${v.guard === 'target' ? 'a pull request target' : 'protected'}; commits: ${v.commits}${targets.length ? `; pushes: ${v.guard === 'target' ? 'never' : v.pushes}` : ''})` : ''}`,
    `Pull request target: ${targets.length ? targets.join(', ') : 'none (delivery has no route)'}`,
    ...(v.diverged?.continues ? [v.diverged.way] : v.diverged ? [`Work belongs to "${v.diverged.working}", not to "${v.diverged.active}": verified work waits. ${v.diverged.way ?? `To continue on "${v.diverged.active}": devpilot branch adopt`}`] : []),
    ...(v.adopted && v.adopted.to === v.working ? [`Adopted from "${v.adopted.from}" in ${v.adopted.approval}`] : v.continued && v.continued.to === v.working ? [`Continued from "${v.continued.from}", which this branch holds`] : []),
  ];
}

// ---- adopting the checked-out branch (T9) ----------------------------------------------------------------------------

/** Git is in the middle of a merge, rebase, cherry-pick or revert: no branch is adopted then. */
const midOperation = (ctx) => (ctx.git.try(['rev-parse', ...['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].flatMap((n) => ['--git-path', n])]) ?? '').split('\n').some((p) => p && fs.existsSync(path.resolve(ctx.root, p)));
/** Commits DevPilot made that are not merged yet: each must be in the adopted branch. */
const ownUnmerged = (d) => Object.values(d.commits ?? {}).filter((c) => c.item && c.status === 'verified' && d.items[c.item]?.delivery !== 'merged');
/** Those of the listed commits ({ sha }) that `head` does not hold: one rev-list for all, and one check each only when one of them is gone (BA-9). */
export function notIn(ctx, list, head) {
  if (!list.length) return [];
  const r = ctx.git.run(['rev-list', '--stdin'], { input: `${list.map((c) => c.sha).join('\n')}\n^${head}\n`, ok: true });
  if (r.code !== 0) return list.filter((c) => !ctx.git.isAncestor(c.sha, head));
  const out = new Set(r.out.split('\n')); return list.filter((c) => out.has(c.sha));
}

/**
 * Why the checked-out branch cannot be adopted now, or null. `want` is the binding of the request: the same saved state,
 * the branch it named and its HEAD. Checked when asked and again when the answer is applied.
 */
export function adoptionProblem(ctx, d, want = null) {
  const branch = ctx.git.branch(); const head = ctx.git.head(); const from = d.meta.branch?.name;
  if (!d.meta.copy) return { code: 'COPY', text: 'The saved state has no ID of this copy of the project' };
  if (!branch) return { code: 'DETACHED', text: 'No branch is checked out (detached HEAD)' };
  if (midOperation(ctx)) return { code: 'IN_PROGRESS', text: 'A merge, rebase, cherry-pick or revert is in progress. Finish or abort it first' };
  if (want && (want.repo !== d.meta.copy || want.from !== from)) return { code: 'SUPERSEDED', text: 'The saved state changed since the request' };
  if (want && (want.branch !== branch || want.head !== head)) return { code: 'SUPERSEDED', text: `The checked-out branch or its HEAD changed since the request ("${want.branch}" at ${String(want.head).slice(0, 10)}, now "${branch}" at ${String(head).slice(0, 10)})` };
  if (branch === from) return { code: 'SAME', text: `Work already belongs to "${branch}"` };
  if (guardOf(ctx.config, branch) === 'target') return { code: 'TARGET', text: `"${branch}" is the target of pull requests. Check out your own branch to continue` };
  if (Object.values(d.prs ?? {}).some((p) => p.state === 'creating')) return { code: 'PR_CREATING', text: 'A pull request is being created. Adopt after it is created' };
  const range = adoptionRange(ctx, d);
  if (range.lost && !range.ends.length) return { code: 'UNKNOWN', text: `DevPilot cannot tell which commits on "${branch}" it did not make: the last commit it saw (${range.lost.slice(0, 10)}) is no longer in the repository, and neither the starting point nor a pull request target can be found` };
  const missing = notIn(ctx, ownUnmerged(d), head);
  if (missing.length) return { code: 'HISTORY', text: `"${branch}" does not hold ${missing.length} commit(s) DevPilot made and has not delivered (${missing.slice(0, 3).map((c) => c.sha.slice(0, 10)).join(', ')}). Its history is incompatible` };
  return null;
}

/**
 * Where the commits that DevPilot did not make start: after the last commit it saw, its starting point and the pull request
 * targets, whichever of them still resolve. Commits already in a target need no decision. When the last commit it saw is
 * gone (cleaned up after a rewrite), the others still give a range (BA-2).
 */
function adoptionRange(ctx, d) {
  const b = d.meta.branch ?? {}; const remote = ctx.config.delivery?.remote || 'origin';
  const seen = b.lastSeen ? ctx.git.resolve(b.lastSeen) : null;
  // "Already in the target" means the target on the remote: a commit only on the local target is still counted (BA-8).
  const targets = targetsOf(ctx.config).map((t) => ctx.git.resolve(`refs/remotes/${remote}/${t}`) ?? ctx.git.resolve(`refs/heads/${t}`));
  const ends = uniq([seen, b.baseline ? ctx.git.resolve(b.baseline) : null, ...targets].filter(Boolean));
  return { seen, lost: b.lastSeen && !seen ? b.lastSeen : null, ends };
}
/** The commits on the checked-out branch that DevPilot did not make, classified as findUnexpectedCommits does. One git log. */
function foreignOnBranch(ctx, d, head) {
  const range = adoptionRange(ctx, d);
  if (!range.ends.length || (!d.meta.branch?.lastSeen && !range.seen)) return { ...range, rows: new Map(), theirs: [] };
  const rows = rangeCommits(ctx, [head, ...range.ends.map((e) => `^${e}`)]);
  // Every unrecorded commit is recorded with what it is (T11-a): DevPilot's own interrupted commit is adopted when it is exact.
  return { ...range, rows, theirs: [...rows.values()].filter((c) => !d.commits?.[c.sha]).map((c) => c.sha) };
}

/** Another branch than the one work belongs to, which holds the last commit DevPilot saw: the next pass goes on there (findUnexpectedCommits). */
function holdsSeen(ctx, d, branch) {
  const b = d.meta.branch; if (!branch || !b?.name || branch === b.name) return false;
  try { const head = ctx.git.head(); return !!head && (!b.lastSeen || ctx.git.isAncestor(b.lastSeen, head)); } catch { return false; }
}
/**
 * Work continues by itself on the checked-out branch, so no adoption is needed. Of a pull request target this is said only
 * when the user allowed commits there; otherwise branchWay names the better way.
 */
export const continuesItself = (ctx, d, branch = ctx.git.branch()) => (guardOf(ctx.config, branch) !== 'target' || commitAllowed(d, branch)) && holdsSeen(ctx, d, branch);
export function continuesText(ctx, d, branch) {
  const guard = guardOf(ctx.config, branch);
  const more = guard === 'target' ? '. You allowed commits there, but it is the target of pull requests and never pushed: to deliver, check out your own branch' : guard && !commitAllowed(d, branch) ? '. The branch is protected, so commits there need your typed approval' : '';
  return `"${branch}" holds the last commit DevPilot saw on "${d.meta.branch.name}", so work continues on "${branch}" by itself, without an adoption${more}`;
}

/**
 * What the user can do while another branch than the one work belongs to is checked out (BA-4): adopt it, or, where an
 * adoption would be refused, check out their own branch or merge the work into this one. Used by the blocker, the commit
 * refusal, doctor and status, so that none of them names a command that is then refused.
 */
export function branchWay(ctx, d, branch = ctx.git.branch()) {
  const from = d.meta.branch?.name; let p;
  try { p = adoptionProblem(ctx, d); } catch { p = null; }
  if (p?.code === 'DETACHED') return `Check out "${from}", or a branch that holds its work, to continue`;
  const target = guardOf(ctx.config, branch) === 'target'; /* also while a merge is in progress: an adoption is refused there either way */
  if (target && holdsSeen(ctx, d, branch)) return `"${branch}" is the target of pull requests, so commits there need your typed approval and it is never pushed. Check out your own branch to continue without that`;
  if (target) return `"${branch}" is the target of pull requests, so work does not continue there. Check out your own branch to continue`;
  if (p?.code === 'HISTORY') return `"${branch}" does not hold the commits DevPilot made on "${from}" and has not delivered. Merge "${from}" into "${branch}" yourself, and work then continues`;
  if (p && p.code !== 'SAME') return `${p.text}. Then, to continue on "${branch}", run "devpilot branch adopt": it asks for your typed approval`;
  return `To continue on "${branch}", run "devpilot branch adopt": it asks for your typed approval`;
}

/**
 * Ask the user to continue DevPilot's work on the checked-out branch: a typed-only request bound to the saved state, the
 * branch work belongs to, the checked-out branch and its HEAD. Nothing changes until the answer is applied.
 */
export function requestAdoption(ctx, d, emit, { service = null } = {}) {
  const problem = adoptionProblem(ctx, d); if (problem) fail(`ADOPT_${problem.code}`, `${problem.text}.`);
  const branch = ctx.git.branch(); const head = ctx.git.head(); const from = d.meta.branch?.name; const b = d.meta.branch ?? {};
  const { seen, lost, theirs } = foreignOnBranch(ctx, d, head);
  const base = seen ? ctx.git.mergeBase(seen, head) : null;
  const prs = Object.values(d.prs ?? {}).filter((p) => ['open', 'creating'].includes(p.state));
  const history = lost ? [`The last commit DevPilot saw on "${from}" (${lost.slice(0, 10)}) is no longer in the repository. Commits on "${branch}" are counted from the starting point and the pull request targets instead`]
    : seen && !base ? [`"${branch}" shares no history with "${from}"`] : [];
  const hold = b.hold ? [`Delivery is on hold: ${b.hold.reason}. The adoption clears this hold`] : [];
  const onService = service === null ? [] : service.error ? [`Pull requests on the service could not be checked: ${service.error}`]
    : service.prs.length ? [`Pull requests already open on the service from "${branch}": ${service.prs.map((p) => `#${p.id} to "${p.target}"`).join(', ')}. DevPilot does not change them`] : [`No pull request is open on the service from "${branch}"`];
  const protectedNote = guardOf(ctx.config, branch) === 'protected' ? [`"${branch}" is a protected branch: commits there still need their own typed approval (devpilot branch allow-protected)`] : [];
  return requestApproval(ctx, d, emit, {
    kind: 'branch-adoption', title: `Continue DevPilot's work on "${branch}" instead of "${from}"`, decision: 'adopt',
    binding: `adopt:${d.meta.copy}:${from}:${branch}:${head}`, items: { repo: d.meta.copy, from, branch, head },
    details: [
      `Work started on "${from}". "${branch}" is checked out now, at ${head.slice(0, 10)}${base ? `; they meet at ${base.slice(0, 10)}` : ''}`,
      ...history,
      theirs.length ? `${theirs.length} commit(s) on "${branch}" were not made by DevPilot (${theirs.slice(0, 5).map((s) => s.slice(0, 10)).join(', ')}${theirs.length > 5 ? ', ...' : ''}). They are kept out of delivery until you decide about each` : `"${branch}" has no commits DevPilot did not make`,
      prs.length ? `Pull requests of this project: ${prs.map((p) => `${p.key ?? p.id} (${p.state})`).join(', ')}` : 'No pull request of this project is open',
      ...onService,
      ...hold,
      ...protectedNote,
      'DevPilot creates and switches no branch. Verified work is checked again before it is committed on the adopted branch',
      `Approve to continue on "${branch}". Reject to leave it as it is: commits wait while "${branch}" is checked out`,
    ],
  });
}

/**
 * Apply an approved adoption once. Every check runs again first; when the branch or its HEAD moved, the request is
 * superseded and has to be asked again. Then one transaction records the adoption, keeps the commits on the branch that
 * DevPilot did not make out of delivery, and resolves only the branch blockers.
 */
export function applyAdoption(ctx, d, emit, a) {
  if (a.kind !== 'branch-adoption' || a.status !== 'approved') return;
  let problem; let found;
  try { problem = adoptionProblem(ctx, d, a.items); if (!problem) found = foreignOnBranch(ctx, d, a.items.head); } catch (e) {
    if (e?.code !== 'GIT_FAILED') throw e;
    problem = { code: 'GIT', text: `Git could not read the branch (${String(e.message).slice(0, 200)})` };
  }
  if (problem) {
    a.problem = problem.text; if (problem.code === 'SUPERSEDED') a.status = 'superseded';
    emit('branch.adoption-refused', { key: `adoption-refused:${a.id}`, summary: `${a.id} was not applied: ${problem.text}.${problem.code === 'SUPERSEDED' ? ' Ask again: devpilot branch adopt' : ''}` });
    return;
  }
  const b = d.meta.branch; const { from, branch, head } = a.items; const at = nowIso(ctx.now());
  // Classified as findUnexpectedCommits does: DevPilot's own interrupted commit is not foreign.
  if (found.theirs.length) recordCommits(ctx, d, emit, found.theirs, found.rows);
  b.adoptions = [...(b.adoptions ?? []), { from, to: branch, head, lastSeen: b.lastSeen ?? null, approval: a.id, at }];
  Object.assign(b, { name: branch, lastSeen: head, hold: null, diverged: null });
  emit('branch.adopted', { key: `adopted:${a.id}`, summary: `Work continues on "${branch}" (was "${from}"), approved in ${a.id}. Verified work is checked again before its commit` });
  for (const x of openBlockers(d)) if (BRANCH_CODES.has(x.code) || legacyBranch(x)) resolveBlocker(ctx, d, emit, x.id, { resolution: `The branch was adopted in ${a.id}`, by: 'user' });
}
const BRANCH_CODES = new Set(['WRONG_BRANCH', 'BRANCH_DIVERGED']);

/**
 * The branch notices of each pass: a diverged branch gets one blocker that names the command, before more work is done;
 * when work belongs to the checked-out branch again, the branch blockers close.
 */
export function noticeBranch(ctx, d, emit) {
  const b = d.meta.branch; if (!b) return;
  const branch = ctx.git.branch();
  if (branch === b.name) {
    for (const x of openBlockers(d)) if (BRANCH_CODES.has(x.code) || legacyBranch(x)) resolveBlocker(ctx, d, emit, x.id, { resolution: `Work continues on "${branch}"`, by: 'coordinator' });
    if (b.diverged) b.diverged = null;
    return;
  }
  // A refusal of a commit names the branch that was checked out then; on another branch it is out of date.
  for (const x of openBlockers(d)) if (x.code === 'WRONG_BRANCH' && !x.title.includes(`now on "${branch}"`)) resolveBlocker(ctx, d, emit, x.id, { resolution: `"${branch ?? 'no branch'}" is checked out now`, by: 'coordinator' });
  // One saved by 0.2.3 says to switch back, which is not the only way: it is replaced by one that names what works here.
  // With no branch checked out no notice replaces it, so it stays: verified work waits, and it says so.
  if (branch) for (const x of openBlockers(d)) if (legacyBranch(x)) resolveBlocker(ctx, d, emit, x.id, { resolution: `Replaced by a notice that says what works on "${branch ?? 'no branch'}": ${branchWay(ctx, d, branch)}`, by: 'coordinator' });
  const v = b.diverged; if (!v || v.branch !== branch) return;
  const mine = v.blocker ? d.blockers[v.blocker] : null;
  // The user resolved the blocker for this branch at this HEAD: it is not opened again until the branch moves (BA-6).
  if (mine && mine.status !== 'open' && mine.by !== 'coordinator' && v.dismissed?.blocker !== mine.id) v.dismissed = { blocker: mine.id, head: v.head };
  const way = branchWay(ctx, d, branch);
  const title = clip(`"${branch}" is checked out, but it does not hold the work DevPilot committed on "${b.name}". Verified work is not committed there. ${way}`, 500); /* as addBlocker keeps it */
  for (const x of openBlockers(d)) if (x.code === 'BRANCH_DIVERGED' && x.title !== title) resolveBlocker(ctx, d, emit, x.id, { resolution: `Replaced: "${branch}" is checked out now`, by: 'coordinator' });
  if (v.dismissed?.head === v.head) return;
  const x = addBlocker(ctx, d, emit, { kind: 'technical', source: 'branch', code: 'BRANCH_DIVERGED', title, recommended: /devpilot branch adopt/.test(way) ? 'devpilot branch adopt' : '' });
  if (v.blocker !== x.id) v.blocker = x.id;
}
