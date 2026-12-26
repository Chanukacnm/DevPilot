// Creates one local commit for each verified task, containing exactly the reviewed content and nothing else. Each commit
// is limited to the task's own files, on the branch that is checked out; on a protected branch only after the user's typed
// approval (branch-policy.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DevPilotError, fail, matchesAny, nowIso, toPosix, uniq } from './util.mjs';
import { withLock } from './store.mjs';
import { move } from './lifecycle.mjs';
import { secretsIn, verificationProblems } from './review.mjs';
import { closeWorkspace, currentTree, dropDrafts, taskDir } from './workspace.mjs';
import { scanText } from './identity.mjs';
import { homeDir, isCapability } from './spaces.mjs';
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
  const other = own.find(([sha, , tree]) => tree === snap.tree && !sameContent(ctx, snap, sha)); if (other) mismatch(item, other[0]);
  return null;
}

/** Does this commit add exactly the reviewed change to its parent, also when it was combined with newer commits? */
function sameContent(ctx, snap, sha) {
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
        sha = item.workspace ? commitFromWorktree(ctx, item, snap, message) : commitShared(ctx, item, snap, message);
      }
    }
    ctx.store.transact((d, emit) => {
      const it = d.items[itemId];
      if (it.delivery !== 'none') return;
      move(it, 'delivery', 'committed', sha.slice(0, 10), ctx.now());
      it.commit = sha;
      it.combined = snap.files.length > 0 && ctx.git.tree(sha) !== snap.tree; // merged with newer commits, so it needs combined checks
      if (isCapability(it)) { emit('capability.registered', { item: itemId, summary: `${itemId}: registered as ${sha.slice(0, 10)}` }); return; }
      d.meta.branch.lastSeen = ctx.git.head();
      if (snap.files.length) {
        d.commits[sha] = { sha, item: itemId, snapshot: snap.id, files: snap.files, status: 'verified', at: nowIso(ctx.now()), n: Object.keys(d.commits).length + 1 };
        emit('commit.created', { item: itemId, key: `commit:${sha}`, summary: `${itemId} committed as ${sha.slice(0, 10)}` });
      } else {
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

function commitShared(ctx, item, snap, message) {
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
  const sha = git.head();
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
const RANGE_HEAD = /^\n?\x1e([0-9a-f]{40,64})\x1f([0-9a-f ]*)\x1f([^\x1f]*)\x1f([\s\S]*)\x1f$/;
/** What one commit says, read on its own: for a commit the range could not read (BA-7). */
function oneCommit(ctx, sha) {
  const [parents, task, ...subject] = ctx.git.text(['show', '-s', '--no-show-signature', '--format=%P%n%(trailers:key=DevPilot-Task,valueonly,separator=%x2C)%n%s', sha]).split('\n');
  return { sha, parents: parents.split(' ').filter(Boolean), task: task.trim(), subject: subject.join(' '), files: uniq(ctx.git.zlist(['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--root', '-z', sha])) };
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
  const text = ctx.git.text(['log', '--no-show-signature', '--reverse', '--no-renames', '-m', '--root', '--name-only', '-z', '--format=%x1e%H%x1f%P%x1f%(trailers:key=DevPilot-Task,valueonly,separator=%x2C)%x1f%s%x1f', ...revs]);
  for (const part of text.split('\0')) {
    const h = RANGE_HEAD.exec(part);
    if (h) { cur = read.get(h[1]) ?? { sha: h[1], parents: h[2].split(' ').filter(Boolean), task: h[3].trim(), subject: h[4], files: new Set() }; read.set(h[1], cur); afterHead = true; continue; }
    const file = afterHead && part.startsWith('\n') ? part.slice(1) : part; afterHead = false; /* the file list starts on a new line after the header */
    if (file && cur) cur.files.add(file);
  }
  const out = new Map();
  for (const sha of ctx.git.lines(['rev-list', '--reverse', ...revs])) { const c = read.get(sha); out.set(sha, c ? { ...c, files: [...c.files] } : oneCommit(ctx, sha)); }
  return out;
}

/**
 * Remember commits that DevPilot did not make. They are never changed or undone, only kept out of delivery until the user
 * decides. `known` holds what rangeCommits read about them, so that no further Git command is needed per commit.
 */
export function registerForeign(ctx, d, emit, list, known = null) {
  const out = [];
  for (const sha of list) {
    if (d.commits[sha]) continue;
    const k = known?.get(sha);
    const [parents, ...subject] = k ? [k.parents.join(' '), k.subject] : ctx.git.text(['show', '-s', '--no-show-signature', '--format=%P%n%s', sha]).split('\n');
    const files = k ? k.files : uniq(ctx.git.zlist(['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--root', '-z', sha]));
    d.commits[sha] = { sha, item: null, files, subject: subject.join(' '), merge: parents.split(' ').filter(Boolean).length > 1, status: 'unexpected', at: nowIso(ctx.now()), n: Object.keys(d.commits).length + 1 };
    out.push(sha);
    emit('commit.unexpected', { key: `unexpected:${sha}`, summary: `Commit ${sha.slice(0, 10)} was not made by DevPilot. It is kept out of delivery until you decide` });
  }
  return out;
}

/** A commit of DevPilot's own for a verified task, interrupted before it was recorded: findEarlier takes it up. `task` is its trailer when already read. */
export function ownInterrupted(ctx, d, sha, task = ctx.git.text(['show', '-s', '--no-show-signature', '--format=%(trailers:key=DevPilot-Task,valueonly)', sha]).trim()) {
  return !!task && d.items[task]?.verification === 'verified' && d.items[task].delivery === 'none';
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
    b.lastSeen = head;
    return [];
  }
  const out = [];
  const rows = rangeCommits(ctx, [`${b.lastSeen}..${head}`]);
  for (const [sha, c] of rows) {
    if (d.commits[sha]) continue;
    if (ownInterrupted(ctx, d, sha, c.task)) continue;
    out.push(...registerForeign(ctx, d, emit, [sha], rows));
  }
  b.lastSeen = head;
  return out;
}
