// Creates one local commit for each verified task, containing exactly the reviewed content and nothing else. Each commit
// is limited to the task's own files, on the branch that is checked out; on a protected branch only after the user's typed
// approval (branch-policy.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DevPilotError, fail, matchesAny, nowIso, toPosix, uniq } from './util.mjs';
import { withLock } from './store.mjs';
import { isVerified, move } from './lifecycle.mjs';
import { leaves } from './plan.mjs';
import { closeRequest } from './approvals.mjs';
import { addBlocker, openBlockers, resolveBlocker } from './blockers.mjs';
import { secretsIn, verificationProblems } from './review.mjs';
import { closeWorkspace, currentTree, dropDrafts, takeSnapshot, taskDir } from './workspace.mjs';
import { scanText } from './identity.mjs';
import { homeDir, isCapability, scoped } from './spaces.mjs';
import { askBranchApproval, branchWay, commitHold } from './branch-policy.mjs';

export const gitLock = (ctx, fn, { timeoutMs = 120_000 } = {}) => withLock(path.join(ctx.store.stateDir, 'git.lock'), fn, { timeoutMs, staleMs: 600_000, what: 'Git work of DevPilot' });

export function commitMessage(ctx, item, snap) {
  const cycles = item.cycle;
  const trailer = ctx.config.commits.trailer.trim();
  // Git reads the last paragraph as trailers only when every line has the form "Name: value". A plain sentence goes above it.
  const fits = trailer && trailer.split(/\r?\n/).every((l) => /^[A-Za-z][A-Za-z0-9-]*: \S/.test(l));
  return `${item.id}: ${item.title}\n\n${item.objective ? `${item.objective}\n\n` : ''}Reviewed in ${cycles} independent cycle${cycles === 1 ? '' : 's'}.\n\n${trailer && !fits ? `${trailer}\n\n` : ''}DevPilot-Task: ${item.id}\nDevPilot-Tree: ${snap.tree}${fits ? `\n${trailer}` : ''}\n`;
}

/**
 * A commit that was made just before an interruption, so it is adopted instead of made twice. Its real content has to be
 * what was reviewed: the message alone proves nothing, because a commit hook can change files.
 */
function findEarlier(ctx, item, snap) {
  const range = !isCapability(item) && ctx.state.meta.branch?.baseline ? [`${ctx.state.meta.branch.baseline}..HEAD`] : ['-n', '200', 'HEAD'];
  const rows = ctx.git.text(['log', '--format=%H%x1f%(trailers:key=DevPilot-Task,valueonly,separator=%x2C)%x1f%(trailers:key=DevPilot-Tree,valueonly,separator=%x2C)', ...range]).split('\n').filter(Boolean).map((l) => l.split('\x1f'));
  const own = rows.filter(([, task]) => task === item.id); const exact = own.find(([sha]) => sameContent(ctx, snap, sha)); if (exact) return exact[0];
  // DevPilot's own commit of this content, changed afterwards (by a hook, for example): the task waits behind that commit,
  // which is held, and is not committed afresh (T11-a).
  const other = own.find(([sha, , tree]) => tree === snap.tree && !sameContent(ctx, snap, sha));
  if (other) fail('COMMIT_HELD', `${item.id} is verified, but its commit ${other[0].slice(0, 10)} differs from the reviewed content. It waits behind that commit, which is held.`, { sha: other[0], label: ctx.state.commits[other[0]]?.label ?? 'needs-review' });
  return null;
}

/** Does this commit add exactly the reviewed change to its parent, also when it was combined with newer commits? */
export function sameContent(ctx, snap, sha) {
  const parent = ctx.git.resolve(`${sha}^1`); if (!parent) return false;
  const m = ctx.git.mergeTrees(snap.base, parent, snap.commit); return m.clean && m.tree === ctx.git.tree(sha);
}
const mismatch = (item, sha) => fail('COMMIT_MISMATCH', `The commit for ${item.id} differs from the reviewed content. A commit hook may have changed files.`, { sha });

/** The refusal while another branch is checked out. It names the way on, never switching back (T9). */
/** `way` is what the user can do on the checked-out branch (branchWay): adopt it, or check out or merge something else. */
export const wrongBranch = (from, to, way = `To continue on "${to}", run "devpilot branch adopt": it asks for your typed approval`) => `Work started on "${from}", but the project is now on "${to}". ${way}. Verified work waits until then.`;

export function commitTask(ctx, itemId, { timeoutMs } = {}) {
  return gitLock(ctx, () => {
    const state = ctx.state; ctx.assertCoordinator(state); const item = state.items[itemId];
    ctx.attempt = null;
    if (item.verification !== 'verified' || item.delivery !== 'none') return null;
    const snap = state.snapshots[item.snapshot];
    let sha = findEarlier(ctx, item, snap);
    if (!sha) {
      // What the task was allowed to change: its files, including the ones that joined it after a review of why. A task
      // without a list ran alone, so it has no limit here; the review and the checks looked at all of its files.
      const outside = item.files?.length ? snap.files.filter((x) => !matchesAny(x, item.files)) : [];
      if (outside.length) fail('OUTSIDE_TASK', `${item.id} may not change ${outside.slice(0, 5).join(', ')}: ${outside.length === 1 ? 'it is' : 'they are'} outside the files of the task, so nothing was committed.`, { files: outside });
      // The branch and its holds come first (DP-016b): while they stop the commit, no checks are run again for it.
      const branch = ctx.git.branch();
      if (!branch) fail('DETACHED', 'The project is not on a branch, so verified work cannot be committed.');
      if (!isCapability(item) && branch !== state.meta.branch?.name) fail('WRONG_BRANCH', wrongBranch(state.meta.branch?.name, branch, branchWay(ctx, state, branch)));
      const hold = snap.files.length && !isCapability(item) ? commitHold(ctx, state) : null;
      if (hold) {
        const a = ctx.store.transact((d, emit) => askBranchApproval(ctx, d, emit, 'commit', hold.branch));
        fail('BRANCH_POLICY', `${item.id} is verified but not committed: "${hold.branch}" is ${hold.why === 'target' ? 'the target of pull requests' : 'a protected branch'}. ${a?.status === 'rejected' ? `Committing there was rejected in ${a.id}. Check out your own branch to continue, or ask again: devpilot branch allow-protected` : `Approve committing there by typing: approve ${a?.id ?? 'the request'}. Or check out your own branch: work continues there`}`);
      }
      const problems = verificationProblems(ctx, state, item);
      if (problems.length) fail('NOT_VERIFIED', `${item.id} cannot be committed:\n- ${problems.map((p) => p.text).join('\n- ')}`, problems);
      if (!snap.files.length) sha = ctx.git.head(); // the behaviour already existed and was verified as it is
      else {
        if (secretsIn(ctx, snap).length) fail('SECRETS', `${item.id} adds what looks like a secret.`);
        const message = commitMessage(ctx, item, snap);
        const terms = scanText(ctx, [message, ...ctx.git.added(snap.base, snap.commit).values(), ...snap.files].join('\n'));
        if (terms) fail('IDENTITY', `${item.id} contains ${terms} name(s) from the protected terms list.`);
        // The attempt is saved before Git is asked, so a commit made just before an interruption is recognised by its parent and
        // tree, never by its message alone (T11-a).
        const parent = ctx.git.head(); const expected = snap.base === parent ? snap.tree : ctx.git.mergeTrees(snap.base, parent, snap.commit).tree;
        const attempt = ctx.store.transact((d) => saveAttempt(ctx, d, item, snap, parent, expected));
        try { sha = item.workspace ? commitFromWorktree(ctx, item, snap, message) : commitShared(ctx, item, snap, message, parent); } catch (e) {
          if (e?.code === 'COMMIT_MISMATCH' && !item.workspace && ctx.git.head() !== parent) heldAfterCommit(ctx, item, attempt, parent);
          ctx.store.transact((d) => { const a = d.attempts[attempt]; if (a?.status === 'started') Object.assign(a, { status: 'refused', note: String(e.message).slice(0, 300), endedAt: nowIso(ctx.now()) }); });
          throw e;
        }
        ctx.attempt = attempt;
      }
    }
    ctx.store.transact((d, emit) => {
      const it = d.items[itemId];
      if (it.delivery !== 'none') return;
      move(it, 'delivery', 'committed', sha.slice(0, 10), ctx.now());
      it.commit = sha;
      it.combined = snap.files.length > 0 && ctx.git.tree(sha) !== snap.tree; // merged with newer commits, so it needs combined checks
      if (isCapability(it)) { emit('capability.registered', { item: itemId, summary: `${itemId}: registered as ${sha.slice(0, 10)}` }); return; }
      if (snap.files.length) {
        const attempt = ctx.attempt && d.attempts[ctx.attempt]?.task === itemId ? ctx.attempt : null;
        d.commits[sha] = { ...(d.commits[sha] ?? {}), sha, item: itemId, snapshot: snap.id, files: snap.files, status: 'verified', label: 'exact', ...(attempt ? { attempt } : {}), at: nowIso(ctx.now()), n: numberOf(d, sha) };
        delete d.commits[sha].reverify; delete d.commits[sha].task; delete it.inCommit; delete it.contentIn;
        // Commits a hook added after it are recorded before lastSeen moves past them.
        if (attempt) { recordCommits(ctx, d, emit, ctx.git.lines(['rev-list', '--reverse', `${sha}..HEAD`])); Object.assign(d.attempts[attempt], { status: 'done', commit: sha, actualParent: ctx.git.resolve(`${sha}^1`), actualTree: ctx.git.tree(sha), endedAt: nowIso(ctx.now()) }); }
        settleCommit(ctx, d, emit, itemId, sha);
        d.meta.branch.lastSeen = ctx.git.head();
        emit('commit.created', { item: itemId, key: `commit:${sha}`, summary: `${itemId} committed as ${sha.slice(0, 10)}` });
      } else {
        d.meta.branch.lastSeen = ctx.git.head();
        it.noChange = true;
        move(it, 'delivery', 'queued', 'no change was needed', ctx.now()); move(it, 'delivery', 'merged', 'no change was needed', ctx.now());
        emit('task.already-present', { item: itemId, summary: `${itemId} was already implemented and is now verified` });
      }
    });
    const closed = closeWorkspace(ctx, ctx.state.items[itemId]); dropDrafts(ctx, ctx.state.items[itemId]);
    if (item.workspace && closed.removed) ctx.store.transact((d) => { d.items[itemId].workspace = ''; });
    return sha;
  }, { timeoutMs });
}

/** File names go in through a file, because a command line is limited, and literally, because "[id]" is also a pattern. */
function withList(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-commit-')); const list = path.join(dir, 'files'); fs.writeFileSync(list, files.map((f) => `${f}\0`).join(''));
  try { return fn([`--pathspec-from-file=${list}`, '--pathspec-file-nul'], (text) => { const f = path.join(dir, 'message'); fs.writeFileSync(f, text); return f; }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const LITERAL = { env: { GIT_LITERAL_PATHSPECS: '1' } };

function commitShared(ctx, item, snap, message, parent = ctx.git.head()) {
  const git = ctx.git; const present = snap.files.filter((f) => isFile(path.join(homeDir(ctx), f)));
  // How the index held these files before, so that a refused commit (a hook of the project, for example) leaves it as it was.
  const wanted = new Set(snap.files); const before = new Map();
  if (wanted.size) for (const e of git.zlist(['ls-files', '-s', '-z'], LITERAL)) { const m = /^(\d+) ([0-9a-f]+) \d+\t(.*)$/s.exec(e); if (m && wanted.has(toPosix(m[3]))) before.set(toPosix(m[3]), [m[1], m[2]]); }
  try {
    if (present.length) withList(present, (list) => git.run(['add', ...list], LITERAL));
    // --only commits these paths and leaves anything else the user has staged exactly as it is.
    withList(snap.files, (list, text) => git.run(['commit', '--quiet', '--only', '-F', text(message), ...list], LITERAL));
  } catch (e) {
    for (const f of snap.files) { try { const was = before.get(f); git.run(was ? ['update-index', '--cacheinfo', `${was[0]},${was[1]},${f}`] : ['update-index', '--force-remove', '--', f], LITERAL); } catch { /* left as it is */ } }
    throw e;
  }
  // A hook may add commits after it: the task's commit is the first one on top of the parent.
  const sha = git.lines(['rev-list', '--reverse', '--first-parent', `${parent}..HEAD`])[0] ?? git.head();
  if (!sameContent(ctx, snap, sha)) mismatch(item, sha);
  return sha;
}
const isFile = (p) => { try { return !fs.lstatSync(p).isDirectory() || fs.existsSync(path.join(p, '.git')); } catch { return false; } };

/**
 * The commit is made in the working copy, so that the project's own commit hooks run. Commits that an agent or a tool made
 * there are not used: the copy goes back to its starting commit first, with its files as they are.
 */
function commitFromWorktree(ctx, item, snap, message) {
  const wt = ctx.git.at(taskDir(ctx, item)); const back = () => { wt.run(['update-ref', '--no-deref', 'HEAD', item.base]); wt.run(['read-tree', item.base]); };
  let c = wt.head(); const made = c !== item.base && ctx.git.resolve(`${c}^1`) === item.base && ctx.git.tree(c) === snap.tree && ctx.git.text(['show', '-s', '--format=%B', c]).includes(`DevPilot-Tree: ${snap.tree}`);
  if (!made) {
    back(); const here = snap.files.filter((f) => isFile(path.join(wt.cwd, f))); const gone = snap.files.filter((f) => !here.includes(f));
    if (gone.length) withList(gone, (list) => wt.run(['add', '-u', ...list], LITERAL));
    if (here.length) withList(here, (list) => wt.run(['add', ...list], LITERAL));
    withList([], (_, text) => wt.run(['commit', '--quiet', '-F', text(message)]));
    c = wt.head();
    if (ctx.git.tree(c) !== snap.tree) { back(); mismatch(item, c); }
  }
  const head = ctx.git.head(); let target = c;
  if (head !== item.base) {
    const m = ctx.git.mergeTrees(item.base, head, c);
    if (!m.clean) throw new DevPilotError('CONFLICT', `${item.id} conflicts with newer commits in ${m.conflicts.join(', ')}.`, { conflicts: m.conflicts, tree: m.tree, head });
    target = ctx.git.commitTree(m.tree, [head], message);
  }
  const r = ctx.git.run(['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', target], { ok: true });
  if (r.code !== 0) fail('BRANCH_BUSY', `${item.id} is verified, but the project folder has uncommitted or ignored files in the same place. Commit or move them, and it will be retried. (${r.err.split('\n')[0]})`);
  return target;
}

/**
 * After a conflict: move the task onto the newest commit, with the conflicts marked in its working copy for a fixer. The
 * intention (`to`) was saved before, so this can be repeated after an interruption at any point.
 */
export function rebaseOntoHead(ctx, item, to) {
  // Only a task's own detached working copy is moved. In the shared project folder this would repoint the user's checked-out
  // branch (BR-1), so it is refused: a shared task never gets here, because its commit is made with --only on the branch.
  if (!item.workspace) fail('SHARED_TASK', `${item.id} works in the project folder, so it is not moved onto newer commits. Nothing was changed.`);
  const dir = taskDir(ctx, item); const wt = ctx.git.at(dir); const snap = ctx.state.snapshots[item.snapshot];
  const patch = path.join(ctx.root, '.devpilot', 'packets', `${item.id}-before-conflict.diff`);
  if (wt.head() !== to.head || currentTree(ctx, { ...item, base: to.head, snapshot: null }).tree !== to.tree) {
    fs.mkdirSync(path.dirname(patch), { recursive: true }); fs.writeFileSync(patch, ctx.git.diff(snap.base, snap.commit));
    if (currentTree(ctx, item).tree !== snap.tree) fail('WORKSPACE_IN_USE', `The working copy of ${item.id} has changes that were not recorded.`);
    // The old content is safe in its snapshot. Point the detached working copy at the new base and write the merged tree.
    wt.run(['update-ref', '--no-deref', 'HEAD', to.head]);
    wt.run(['read-tree', '-u', '--reset', to.tree]);
  }
  return { base: to.head, patch: path.posix.join('.devpilot', 'packets', path.basename(patch)), files: uniq(to.conflicts) };
}

/** The header of a commit in rangeCommits: hash, parents, task trailer, then the subject, which may hold any character. */
const RANGE_HEAD = /^\n?\x1e([0-9a-f]{40,64})\x1f([0-9a-f ]*)\x1f([0-9a-f]*)\x1f([^\x1f]*)\x1f([\s\S]*)\x1f$/;
/** What one commit says, read on its own: for a commit the range could not read (BA-7). */
function oneCommit(ctx, sha) {
  const [parents, tree, task, ...subject] = ctx.git.text(['show', '-s', '--no-show-signature', '--format=%P%n%T%n%(trailers:key=DevPilot-Task,valueonly,separator=%x2C)%n%s', sha]).split('\n');
  return { sha, parents: parents.split(' ').filter(Boolean), tree, task: task.trim(), subject: subject.join(' '), lines: hasDevPilotLines(ctx, sha), files: uniq(ctx.git.zlist(['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--root', '-z', sha])) };
}
/**
 * The commits of a range, oldest first, read with one git log: parents, subject, DevPilot-Task trailer and the files each
 * one changes (a merge's against each of its parents, as diff-tree -m lists them). Reading them one by one took several
 * Git commands per commit, inside the state lock (BA-1). `revs` are git log revisions, such as "a..b" or "b ^a ^c".
 * rev-list gives the commits of the same range: one that the log could not be read for, whatever its subject or the
 * user's log settings print, is read on its own, so that none is passed over (BA-7). The result is in rev-list's order.
 */
export function rangeCommits(ctx, revs) {
  const read = new Map(); let cur = null; let afterHead = false;
  const text = ctx.git.text(['log', '--no-show-signature', '--reverse', '--no-renames', '-m', '--root', '--name-only', '-z', '--format=%x1e%H%x1f%P%x1f%T%x1f%(trailers:key=DevPilot-Task,valueonly,separator=%x2C)%x1f%s%x1f', ...revs]);
  for (const part of text.split('\0')) {
    const h = RANGE_HEAD.exec(part);
    if (h) { cur = read.get(h[1]) ?? { sha: h[1], parents: h[2].split(' ').filter(Boolean), tree: h[3], task: h[4].trim(), subject: h[5], files: new Set() }; read.set(h[1], cur); afterHead = true; continue; }
    const file = afterHead && part.startsWith('\n') ? part.slice(1) : part; afterHead = false; /* the file list starts on a new line after the header */
    if (file && cur) cur.files.add(file);
  }
  // Which of them have DevPilot lines anywhere in the message (T11-a): one more command for the whole range.
  const lines = read.size ? new Set(ctx.git.lines(['log', '--no-show-signature', '--format=%H', '--regexp-ignore-case', '-E', '--grep=^DevPilot-[A-Za-z-]+:', ...revs])) : new Set();
  const out = new Map();
  for (const sha of ctx.git.lines(['rev-list', '--reverse', ...revs])) { const c = read.get(sha); out.set(sha, c ? { ...c, lines: lines.has(sha), files: [...c.files] } : oneCommit(ctx, sha)); }
  return out;
}

// ---- what each new commit is (T11-a) -------------------------------------------------------------------------------------
// Every commit on the branch is recorded with what it is before lastSeen moves past it. Parent and tree decide; DevPilot
// lines in the message are only extra evidence. Only an exact match with reviewed content is a task's commit; everything
// else is held out of delivery. Nothing is reset, reverted, amended or rewritten here.

const DEVPILOT_LINE = /^DevPilot-[A-Za-z-]+:/im;
const hasDevPilotLines = (ctx, sha) => DEVPILOT_LINE.test(ctx.git.text(['show', '-s', '--no-show-signature', '--format=%B', sha]));
/** A commit keeps the number it was first recorded with. */
const numberOf = (d, sha) => d.commits[sha]?.n ?? Object.keys(d.commits).length + 1;
export const HELD_LABELS = Object.freeze({ 'hook-changed': 'changed by a commit hook', 'hook-added': 'added by a commit hook', 'needs-review': 'needs review', 'origin-uncertain': 'origin uncertain', 'evaluation-failed': 'its checks or review found problems' });

/** The attempt record, saved before `git commit`: what is expected and on whose authority. Returns its ID. */
function saveAttempt(ctx, d, item, snap, parent, tree) {
  const n = (d.meta.attemptSeq ?? 0) + 1; d.meta.attemptSeq = n; const id = `AT-${n}`;
  const evidence = Object.values(d.evidence ?? {}).filter((e) => e.item === item.id && e.cycle === item.cycle).map((e) => e.id).slice(-50);
  const authorization = ctx.config.commits.auto ? 'commits.auto' : item.commitAnswer?.status === 'approved' ? Object.values(d.approvals).filter((a) => a.kind === 'commit-task' && a.item === item.id && a.status === 'approved').at(-1)?.id ?? 'commit approval' : 'none';
  d.attempts[id] = { id, repo: d.meta.copy ?? null, task: item.id, snapshot: snap.id, parent, tree, evidence, authorization, status: 'started', at: nowIso(ctx.now()) };
  return id;
}

/** The verified, uncommitted task whose snapshot changes exactly these files to exactly this content, or null. */
function exactTask(ctx, d, sha, files) {
  const key = [...files].sort().join('\0');
  for (const i of leaves(d.items)) {
    if (!isVerified(i) || i.delivery !== 'none' || isCapability(i) || i.inclusion) continue;
    const snap = d.snapshots[i.snapshot]; if (!snap?.files?.length || [...snap.files].sort().join('\0') !== key) continue;
    if (sameContent(ctx, snap, sha)) return i;
  }
  return null;
}
/** A task that has started and is not committed, holding one of these files (T8). */
function unfinishedOwner(d, files) {
  const open = leaves(d.items).filter((i) => !isCapability(i) && !i.inclusion && i.delivery === 'none' && !['proposed', 'ready'].includes(i.impl) && i.cancelled !== true);
  for (const f of files) { const o = open.find((i) => matchesAny(f, i.files ?? [])); if (o) return { item: o.id, file: f }; }
  return null;
}

// ---- what a route's target holds (T11-a) --------------------------------------------------------------------------------

/**
 * Every route's target as last read from the remote: DevPilot's own fetched reference and the remote-tracking one, either
 * of which may be the newer. A branch of this computer only is never taken for a target, and when one route's target
 * cannot be read, no commit counts as being in every target (IR-5). One list of references for each target.
 */
export function routeTargets(ctx) {
  const remote = ctx.config.delivery?.remote || 'origin';
  // A route that passes on another route's target (its source is that target) takes nothing from the work branch, so its
  // target does not decide whether a commit of the branch is new (IR-8). Delivery still decides again for each route.
  const routes = ctx.config.delivery?.routes ?? []; const relay = (r) => !!r.source && routes.some((x) => x.id !== r.id && x.target === r.source);
  const names = [...new Set(routes.filter((r) => !relay(r)).map((r) => r.target).filter(Boolean))];
  const refs = names.map((t) => [ctx.git.resolve(`refs/devpilot/fetched/${t}`), ctx.git.resolve(`refs/remotes/${remote}/${t}`)].filter(Boolean));
  return refs.every((r) => r.length) ? refs : [];
}
/**
 * Which of these existing commits the work branch holds, and which of those every route's target holds too, with a fixed
 * number of Git commands however many commits there are (BA-1): one rev-list for the work branch and one for each target.
 * Only commits the work branch holds can be in the target for delivery (IR-5).
 */
export function targetHolds(ctx, d, shas) {
  const none = { inTarget: new Set(), offWork: new Set() }; if (!shas.length) return none;
  const work = d.meta.branch?.name ? ctx.git.resolve(`refs/heads/${d.meta.branch.name}`) : null; if (!work) return { ...none, offWork: new Set(shas) };
  const outside = (refs) => new Set(ctx.git.lines(['rev-list', '--stdin'], { input: `${shas.join('\n')}\n${refs.map((r) => `^${r}`).join('\n')}\n` }));
  const offWork = outside([work]); let targets = []; try { targets = routeTargets(ctx); } catch { /* no target can be read: none holds a commit */ }
  if (!targets.length) return { ...none, offWork };
  const off = targets.map(outside);
  return { offWork, inTarget: new Set(shas.filter((x) => !offWork.has(x) && off.every((o) => !o.has(x)))) };
}
export const parentsOf = (ctx, c) => c.parents ?? ctx.git.text(['show', '-s', '--no-show-signature', '--format=%P', c.sha]).split(' ').filter(Boolean);
/** A merge whose tree is the clean merge of its parents adds nothing of its own. */
export function cleanMerge(ctx, c) {
  const ps = parentsOf(ctx, c); if (ps.length !== 2) return false;
  const base = ctx.git.mergeBase(ps[0], ps[1]); if (!base) return false;
  const m = ctx.git.mergeTrees(base, ps[0], ps[1]); return m.clean && m.tree === (c.tree || ctx.git.tree(c.sha));
}

/**
 * What one new commit is: exact (a task's commit), in the target, a clean merge, one of the held labels, or unexpected (not
 * made by DevPilot). The order is the approved one: attempt, hook-added, exact, in the target, clean merge, DevPilot lines,
 * a file of an unfinished task (IR-2). `pass` holds the attempts classified in this recording pass.
 */
function classify(ctx, d, sha, k, { inTarget = new Set(), pass = new Set(), live = null } = {}) {
  const parent = k.parents[0] ?? null; const tree = k.tree || ctx.git.tree(sha); const lines = () => k.lines ?? hasDevPilotLines(ctx, sha);
  const a = Object.values(d.attempts ?? {}).filter((x) => x.status === 'started' && x.parent === parent && (!x.repo || x.repo === d.meta.copy) && d.items[x.task]).at(-1);
  // An attempt that stopped before Git made its commit does not claim the next commit on that parent: a commit with no
  // DevPilot lines that changes none of the attempt's files is not its commit, and the attempt is closed as not made (IR-6).
  // The attempt of a commit DevPilot is making right now (`live`) is never closed so: a hook that replaced its commit with
  // one of other files must hold the task, or the task would be committed again on every pass (IR-7).
  const notMine = a && a.id !== live && tree !== a.tree && !lines() && !k.files.some((f) => (d.snapshots[a.snapshot]?.files ?? []).includes(f));
  if (notMine) Object.assign(a, { status: 'not-made', endedAt: nowIso(ctx.now()), note: `${sha.slice(0, 10)} on the same parent is not this commit` });
  if (a && !notMine) return tree === a.tree ? { label: 'exact', task: a.task, attempt: a.id } : { label: lines() ? 'hook-changed' : 'origin-uncertain', task: a.task, attempt: a.id };
  // Only during DevPilot's commit, or in the pass that records it, is a commit on top of it taken for one a hook added (IR-3).
  const up = parent ? d.commits[parent] : null; const upAttempt = up?.attempt ? d.attempts?.[up.attempt] : null;
  if (upAttempt && (upAttempt.status === 'started' || pass.has(upAttempt.id)) && !lines()) return { label: 'hook-added', task: upAttempt.task, attempt: upAttempt.id };
  const exact = exactTask(ctx, d, sha, k.files);
  if (exact) return { label: 'exact', task: exact.id };
  if (inTarget.has(sha)) return { label: 'in-target' };
  if (k.parents.length > 1 && cleanMerge(ctx, { ...k, sha, tree })) return { label: 'clean-merge' };
  if (lines()) {
    // DevPilot's own commit of a task, changed afterwards, still names the reviewed tree: that task waits for its review.
    const t = k.task ? d.items[k.task] : null; const snap = t ? d.snapshots[t.snapshot] : null;
    const mine = !!snap && isVerified(t) && t.delivery === 'none' && ctx.git.text(['show', '-s', '--no-show-signature', '--format=%(trailers:key=DevPilot-Tree,valueonly)', sha]).trim() === snap.tree;
    return { label: 'needs-review', task: mine ? t.id : null, why: mine ? 'changed' : 'lines' };
  }
  const owned = unfinishedOwner(d, k.files);
  if (owned) return { label: 'needs-review', why: 'owned', owner: owned.item, file: owned.file };
  return { label: 'unexpected' };
}

/**
 * Record new commits with what they are (T11-a). An exact commit becomes its task's; a commit DevPilot did not make waits
 * for the user's decision; anything else is held, with one blocker that says why. `known` holds what rangeCommits read.
 * Returns the commits recorded as not DevPilot's.
 */
export function recordCommits(ctx, d, emit, list, known = null, { live = null } = {}) {
  const out = []; const pass = new Set(); const fresh = list.filter((sha) => !d.commits[sha]);
  let inTarget = new Set(); try { ({ inTarget } = targetHolds(ctx, d, fresh)); } catch { /* the targets cannot be read: no commit counts as in them */ }
  for (const sha of fresh) {
    if (d.commits[sha]) continue;
    const k = known?.get(sha) ?? oneCommit(ctx, sha);
    const c = classify(ctx, d, sha, k, { inTarget, pass, live }); if (c.attempt) pass.add(c.attempt);
    if (c.attempt && d.attempts[c.attempt].status === 'started' && c.label !== 'hook-added') Object.assign(d.attempts[c.attempt], { status: c.label === 'exact' ? 'resumed' : 'mismatch', commit: sha, actualParent: k.parents[0] ?? null, actualTree: k.tree || ctx.git.tree(sha), endedAt: nowIso(ctx.now()) });
    if (c.label === 'exact') { adoptCommit(ctx, d, emit, c.task, sha, { attempt: c.attempt ?? null, how: c.attempt ? 'made before an interruption' : 'its exact reviewed content' }); continue; }
    const base = { sha, item: null, files: k.files, subject: k.subject, merge: k.parents.length > 1, parents: k.parents, at: nowIso(ctx.now()), n: numberOf(d, sha) };
    out.push(sha);
    // Already in every route's target: no change of this branch, so no hold, question, test run or review of its own. It is
    // decided again for the target of each delivery (IR-5).
    if (c.label === 'in-target') { d.commits[sha] = { ...base, status: 'in-target', asked: true }; continue; }
    if (c.label === 'clean-merge') {
      d.commits[sha] = { ...base, status: 'included', label: 'clean-merge', asked: true };
      emit('commit.clean-merge', { key: `clean-merge:${sha}`, summary: `Merge ${sha.slice(0, 10)} adds nothing beyond its parents, so it needs no review of its own. The combined checks still run before delivery` });
      continue;
    }
    if (c.label === 'unexpected') {
      d.commits[sha] = { ...base, status: 'unexpected' };
      emit('commit.unexpected', { key: `unexpected:${sha}`, summary: `Commit ${sha.slice(0, 10)} was not made by DevPilot. It is kept out of delivery until it is tested and reviewed` });
      continue;
    }
    d.commits[sha] = { ...base, status: 'held', label: c.label, task: c.task ?? c.owner ?? null, ...(c.why ? { why: c.why } : {}), ...(c.attempt ? { attempt: c.attempt } : {}) };
    const t = c.task ? d.items[c.task] : null;
    // A hook that changed only the task's own files, with the same change in the working folder, is a formatter: the task is
    // tested and reviewed again, and the commit becomes its commit when it then matches exactly.
    if (c.label === 'hook-changed' && t && t.delivery === 'none' && formatterOnly(ctx, d, t, sha, d.attempts[c.attempt].tree) && reverify(ctx, d, emit, t, sha)) continue;
    if (t && t.delivery === 'none' && c.label !== 'hook-added') holdTask(d, emit, t, sha, c.label, ctx.now());
    heldBlocker(ctx, d, emit, sha);
  }
  return out;
}
/** Kept for callers of earlier versions: commits that DevPilot did not make are recorded with what they are. */
export const registerForeign = recordCommits;

function formatterOnly(ctx, d, item, sha, expected) {
  const snap = d.snapshots[item.snapshot]; if (!snap || item.workspace) return false;
  const changed = ctx.git.changedBetween(expected, sha); if (!changed.length || !changed.every((f) => snap.files.includes(f))) return false;
  const blobs = ctx.git.blobs(sha, changed);
  return changed.every((f) => { const want = blobs.get(f); const have = isFile(path.join(homeDir(ctx), f)) ? ctx.git.try(['hash-object', '--', f]) : null; return want ? !!have && want.endsWith(`:${have}`) : !have; });
}
function reverify(ctx, d, emit, item, sha) {
  const before = item.snapshot; takeSnapshot(scoped({ ...ctx, state: d }, item), d, item, 'changed by a commit hook');
  if (item.snapshot === before) return false; // the same content again: no retry
  d.commits[sha].reverify = item.id;
  move(item, 'verification', 'testing', 'changed by a commit hook', ctx.now());
  emit('commit.reverify', { item: item.id, key: `reverify:${sha}`, summary: `${item.id}: a commit hook changed only its own files in ${sha.slice(0, 10)}, and the working folder has the same change. It is tested and reviewed again; the commit becomes ${item.id}'s only if it then matches exactly` });
  return true;
}
/** The task waits, named, behind the held commit that holds its content. It is neither committed afresh nor delivered. */
export function holdTask(d, emit, item, sha, label, now) {
  if (item.inCommit?.sha === sha) return;
  item.inCommit = { sha, label, at: nowIso(now) };
  emit('task.in-commit', { item: item.id, key: `in-commit:${item.id}:${sha}`, summary: `${item.id} is verified; its content is in commit ${sha.slice(0, 10)} (${HELD_LABELS[label] ?? label})${d.commits[sha]?.status === 'held' ? ', which is held' : ''}. It is not committed again` });
}
export function heldBlocker(ctx, d, emit, sha) {
  const c = d.commits[sha]; if (Object.values(d.blockers).some((b) => b.source === 'commit-held' && b.commit === sha)) return;
  const id = sha.slice(0, 10); const files = c.files.slice(0, 5).join(', ') || 'no files'; const snap = c.task && d.items[c.task] ? d.snapshots[d.items[c.task].snapshot] : null;
  const title = {
    'hook-changed': c.reverify && c.task && d.items[c.task] && isVerified(d.items[c.task]) ? `A commit hook changed ${c.task}'s commit ${id} (${files}). ${c.task} was tested and reviewed again, and its content now differs from that commit.${snap ? ` Reviewed content: ${snap.tree.slice(0, 10)}.` : ''} Nothing was undone` : `${c.task}'s commit ${id} differs from its reviewed content (${files}): a commit hook changed it.${snap ? ` Reviewed content: ${snap.tree.slice(0, 10)}.` : ''} Nothing was undone`,
    'origin-uncertain': `Commit ${id} took the place of ${c.task}'s commit with other content (${files}) and has no DevPilot lines, so where it came from is uncertain. Nothing was undone`,
    'hook-added': `Commit ${id} ("${clipText(c.subject)}") was added during ${c.task}'s commit, most likely by a commit hook (${files})`,
    'needs-review': c.why === 'owned' ? `Commit ${id} ("${clipText(c.subject)}") changes ${c.files.filter((f) => matchesAny(f, d.items[c.task]?.files ?? [])).slice(0, 5).join(', ') || files} of ${c.task}, which is not committed yet. ${c.task}'s review covers that content; the commit itself is held` : c.why === 'changed' ? `${c.task}'s commit ${id} differs from its reviewed content (${files}). Nothing was undone` : `Commit ${id} ("${clipText(c.subject)}") has DevPilot lines, but its content is not content DevPilot reviewed (${files})`,
  }[c.label] ?? `Commit ${id} is held: ${HELD_LABELS[c.label] ?? c.label}`;
  const b = addBlocker(ctx, d, emit, { item: c.task && d.items[c.task] && isVerified(d.items[c.task]) ? c.task : null, kind: 'technical', source: 'commit-held', title,
    evidence: `${sha}: ${HELD_LABELS[c.label] ?? c.label}${c.attempt ? `, attempt ${c.attempt}` : ''}`,
    recommended: 'The commit is held: it is not delivered, and later work on this branch waits behind it, because DevPilot never rewrites history or goes around a commit. A review of its actual content comes in a later version. To avoid this, keep commit hooks from changing or adding commits, for example by moving that work to your release step' });
  b.commit = sha;
}
const clipText = (t) => String(t ?? '').slice(0, 80);

/** Make `sha` the commit of a verified task: it holds exactly the reviewed content. */
export function adoptCommit(ctx, d, emit, itemId, sha, { attempt = null, how = '' } = {}) {
  const it = d.items[itemId]; const snap = d.snapshots[it.snapshot];
  move(it, 'delivery', 'committed', sha.slice(0, 10), ctx.now()); it.commit = sha; it.combined = ctx.git.tree(sha) !== snap.tree; delete it.inCommit; delete it.contentIn;
  it.closeCopy = true; // its working copy and drafts are removed after this pass, as after a commit DevPilot made
  d.commits[sha] = { ...(d.commits[sha] ?? {}), sha, item: itemId, snapshot: snap.id, files: snap.files, status: 'verified', label: 'exact', ...(attempt ? { attempt } : {}), at: nowIso(ctx.now()), n: numberOf(d, sha) };
  for (const k of ['reverify', 'task', 'why', 'asked']) delete d.commits[sha][k];
  settleCommit(ctx, d, emit, itemId, sha);
  emit('commit.created', { item: itemId, key: `commit:${sha}`, summary: `${itemId} committed as ${sha.slice(0, 10)}${how ? `, ${how}` : ''}` });
}
/** What is left open about a commit that is now a task's: questions about it and its held blocker. */
function settleCommit(ctx, d, emit, itemId, sha) {
  const why = `${sha.slice(0, 10)} is ${itemId}'s commit with exactly its reviewed content`;
  // The question whether to commit the task ends too: its commit exists, also when the user made it.
  for (const a of Object.values(d.approvals)) if (a.status === 'pending' && ((a.kind === 'commit' && (a.decision === sha || a.items?.shas?.includes(sha))) || (a.kind === 'commit-task' && a.item === itemId))) closeRequest(ctx, a, 'superseded', { note: why });
  for (const b of openBlockers(d)) if (b.source === 'commit-held' && b.commit === sha) resolveBlocker(ctx, d, emit, b.id, { resolution: why, by: 'engine' });
}

/** After a commit hook changed DevPilot's commit: record it and what the hook added, then hold or verify again. */
function heldAfterCommit(ctx, item, attempt, parent) {
  ctx.store.transact((d, emit) => {
    // The attempt is live here: a first commit that is not the task's holds the task, unless the task's exact commit is in the
    // range too, and then that one is the task's commit (IR-7).
    const range = ctx.git.lines(['rev-list', '--reverse', '--topo-order', `${parent}..HEAD`]); const want = d.attempts[attempt]?.tree;
    recordCommits(ctx, d, emit, range, null, { live: range.some((x) => ctx.git.tree(x) === want) ? null : attempt });
    d.meta.branch.lastSeen = ctx.git.head();
  });
  const it = ctx.state.items[item.id];
  if (it.verification !== 'verified') fail('COMMIT_REVERIFY', `${item.id}: a commit hook changed its own files; it is tested and reviewed again.`);
  fail('COMMIT_HELD', `${item.id} is verified, but its commit differs from the reviewed content. It waits behind that commit, which is held.`, { sha: it.inCommit?.sha ?? null, label: it.inCommit?.label ?? 'hook-changed' });
}

/** A task commit that was only reworded (same parent, same tree) keeps its task under its new ID. */
function rebindReworded(ctx, d, emit, rows, head) {
  const gone = Object.values(d.commits).filter((c) => c.item && c.status === 'verified' && !ctx.git.isAncestor(c.sha, head));
  for (const [sha, k] of rows) {
    if (d.commits[sha]) continue;
    const tree = ctx.git.tree(sha);
    const old = gone.find((c) => ctx.git.resolve(`${c.sha}^1`) === (k.parents[0] ?? null) && ctx.git.tree(c.sha) === tree); if (!old) continue;
    d.commits[sha] = { ...old, sha, replaces: old.sha, at: nowIso(ctx.now()) }; d.commits[old.sha] = { ...old, status: 'replaced', replacedBy: sha };
    const it = d.items[old.item]; if (it?.commit === old.sha) it.commit = sha;
    emit('commit.reworded', { item: old.item, key: `reworded:${sha}`, summary: `${old.item}'s commit ${old.sha.slice(0, 10)} was reworded as ${sha.slice(0, 10)}: same parent and content, so it stays ${old.item}'s commit` });
  }
}

export function findUnexpectedCommits(ctx, d, emit) {
  const b = d.meta.branch; const head = ctx.git.head();
  if (!b || !head) return [];
  const branch = ctx.git.branch();
  if (branch !== b.name) {
    // The user checked out another branch, often a new one at the same commit ("check out your own branch"). When it holds
    // everything DevPilot committed, work simply continues there. This is checked before anything else, so a branch made at
    // the same commit counts too.
    if (!branch || (b.lastSeen && !ctx.git.isAncestor(b.lastSeen, head))) {
      // A branch that does not hold DevPilot's work: noticeBranch keeps one blocker for it on every visit (BA-3); the event
      // is told once for each branch and HEAD. What the blocker learned (its ID, the user's dismissal) stays for that branch.
      if (branch) {
        const same = b.diverged?.branch === branch;
        if (!same || b.diverged.head !== head) b.diverged = { ...(same ? b.diverged : {}), branch, head, at: same ? b.diverged.at : nowIso(ctx.now()) };
        const key = `diverged:${branch}:${head}`; /* the advice is worked out only for an event that is told (BA-9) */
        if (!d.meta.keys?.[key]) emit('branch.diverged', { key, summary: `"${branch}" is checked out, but it does not hold the work DevPilot committed on "${b.name}". Commits wait. ${branchWay(ctx, d, branch)}` });
      }
      return [];
    }
    emit('branch.continued', { key: `continued:${branch}:${head}`, summary: `Work continues on "${branch}", which you checked out. It holds every commit made on "${b.name}"` });
    b.continued = { from: b.name, to: branch, head, at: nowIso(ctx.now()) }; b.name = branch;
  }
  if (head === b.lastSeen) return [];
  if (b.lastSeen && !ctx.git.isAncestor(b.lastSeen, head)) {
    if (emit('commit.history-changed', { key: `history:${head}`, summary: `The history of ${b.name} was changed outside DevPilot. Delivery is on hold` })) b.hold = { reason: 'The branch history was changed outside DevPilot', at: nowIso(ctx.now()), head };
    // Every commit since the histories parted is recorded before lastSeen moves; a task commit that was only reworded keeps
    // its task under its new ID (T11-a).
    const base = ctx.git.mergeBase(b.lastSeen, head); const out = [];
    if (base) { const rows = rangeCommits(ctx, [`${base}..${head}`]); rebindReworded(ctx, d, emit, rows, head); out.push(...recordCommits(ctx, d, emit, [...rows.keys()], rows)); }
    b.lastSeen = head;
    return out;
  }
  // Every new commit is recorded with what it is before lastSeen moves past it (T11-a).
  const rows = rangeCommits(ctx, [`${b.lastSeen}..${head}`]);
  const out = recordCommits(ctx, d, emit, [...rows.keys()], rows);
  b.lastSeen = head;
  return out;
}
