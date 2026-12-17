// Creates one local commit for each verified task, containing exactly the reviewed content and nothing else.
import fs from 'node:fs';
import path from 'node:path';
import { DevPilotError, fail, nowIso, uniq } from './util.mjs';
import { withLock } from './store.mjs';
import { move } from './lifecycle.mjs';
import { secretsIn, verificationProblems } from './review.mjs';
import { closeWorkspace, currentTree, taskDir } from './workspace.mjs';
import { scanText } from './identity.mjs';
import { homeDir, isCapability } from './spaces.mjs';

export const gitLock = (ctx, fn) => withLock(path.join(ctx.store.stateDir, 'git.lock'), fn, { timeoutMs: 120_000, staleMs: 600_000 });

export function commitMessage(ctx, item, snap) {
  const cycles = item.cycle;
  const trailer = ctx.config.commits.trailer.trim();
  return `${item.id}: ${item.title}\n\n${item.objective ? `${item.objective}\n\n` : ''}Reviewed in ${cycles} independent cycle${cycles === 1 ? '' : 's'}.\n\nDevPilot-Task: ${item.id}\nDevPilot-Tree: ${snap.tree}${trailer ? `\n${trailer}` : ''}\n`;
}

/** A commit that was made just before an interruption, so it is adopted instead of made twice. */
function findEarlier(ctx, item, snap) {
  const range = !isCapability(item) && ctx.state.meta.branch?.baseline ? [`${ctx.state.meta.branch.baseline}..HEAD`] : ['-n', '200', 'HEAD'];
  const rows = ctx.git.text(['log', '--format=%H%x1f%(trailers:key=DevPilot-Task,valueonly,separator=%x2C)%x1f%(trailers:key=DevPilot-Tree,valueonly,separator=%x2C)', ...range]).split('\n').filter(Boolean).map((l) => l.split('\x1f'));
  return rows.find(([, task, tree]) => task === item.id && tree === snap.tree)?.[0] ?? null;
}

export function commitTask(ctx, itemId) {
  return gitLock(ctx, () => {
    const state = ctx.state; ctx.assertCoordinator(state); const item = state.items[itemId];
    if (item.verification !== 'verified' || item.delivery !== 'none') return null;
    const snap = state.snapshots[item.snapshot];
    let sha = findEarlier(ctx, item, snap);
    if (!sha) {
      const problems = verificationProblems(ctx, state, item);
      if (problems.length) fail('NOT_VERIFIED', `${item.id} cannot be committed:\n- ${problems.map((p) => p.text).join('\n- ')}`, problems);
      const branch = ctx.git.branch();
      if (!branch) fail('DETACHED', 'The project is not on a branch, so verified work cannot be committed.');
      if (!isCapability(item) && branch !== state.meta.branch?.name) fail('WRONG_BRANCH', `Work started on "${state.meta.branch?.name}", but the project is now on "${branch}". Switch back to continue.`);
      if (!snap.files.length) sha = ctx.git.head(); // the behaviour already existed and was verified as it is
      else {
        if (secretsIn(ctx, snap).length) fail('SECRETS', `${item.id} adds what looks like a secret.`);
        const message = commitMessage(ctx, item, snap);
        const terms = scanText(ctx, `${message}\n${ctx.git.diff(snap.base, snap.commit)}\n${snap.files.join('\n')}`);
        if (terms) fail('IDENTITY', `${item.id} contains ${terms} name(s) from the protected terms list.`);
        sha = item.workspace ? commitFromWorktree(ctx, item, snap, message) : commitShared(ctx, snap, message);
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
    const closed = closeWorkspace(ctx, ctx.state.items[itemId]);
    if (item.workspace && closed.removed) ctx.store.transact((d) => { d.items[itemId].workspace = ''; });
    return sha;
  });
}

function commitShared(ctx, snap, message) {
  const git = ctx.git;
  const foreign = git.staged().filter((f) => snap.files.includes(f));
  const present = snap.files.filter((f) => fs.existsSync(path.join(homeDir(ctx), f)));
  if (present.length) git.run(['add', '--', ...present]);
  // --only commits these paths and leaves anything else the user has staged exactly as it is.
  git.run(['commit', '--quiet', '--only', '-F', '-', '--', ...snap.files], { input: message });
  const sha = git.head();
  if (git.changedBetween(snap.commit, sha, snap.files).length) fail('COMMIT_MISMATCH', `Commit ${sha.slice(0, 10)} differs from the reviewed content. A commit hook may have changed files. Delivery is on hold.`, { sha, foreign });
  return sha;
}

function commitFromWorktree(ctx, item, snap, message) {
  const wt = ctx.git.at(taskDir(ctx, item));
  let c = wt.head();
  if (c === item.base) {
    const gone = snap.files.filter((f) => !fs.existsSync(path.join(wt.cwd, f)));
    const here = snap.files.filter((f) => !gone.includes(f));
    if (here.length) wt.run(['add', '--', ...here]);
    if (gone.length) wt.run(['add', '-u', '--', ...gone]);
    wt.run(['commit', '--quiet', '-F', '-'], { input: message }); // project commit hooks run here
    c = wt.head();
  }
  if (ctx.git.tree(c) !== snap.tree) fail('COMMIT_MISMATCH', `The commit for ${item.id} differs from the reviewed content. A commit hook may have changed files.`);
  const head = ctx.git.head(); let target = c;
  if (head !== item.base) {
    const m = ctx.git.mergeTrees(item.base, head, c);
    if (!m.clean) throw new DevPilotError('CONFLICT', `${item.id} conflicts with newer commits in ${m.conflicts.join(', ')}.`, { conflicts: m.conflicts, tree: m.tree, head });
    target = ctx.git.commitTree(m.tree, [head], message);
  }
  const r = ctx.git.run(['merge', '--ff-only', '--quiet', target], { ok: true });
  if (r.code !== 0) fail('BRANCH_BUSY', `${item.id} is verified, but the project folder has uncommitted changes in the same files. Commit or move them, and it will be retried. (${r.err.split('\n')[0]})`);
  return target;
}

/** After a conflict: move the task onto the newest commit, with the conflicts marked in its working copy for a fixer. */
export function rebaseOntoHead(ctx, item, details) {
  const dir = taskDir(ctx, item);
  const wt = ctx.git.at(dir);
  const patch = path.join(ctx.root, '.devpilot', 'packets', `${item.id}-before-conflict.diff`);
  const snap = ctx.state.snapshots[item.snapshot];
  fs.mkdirSync(path.dirname(patch), { recursive: true });
  fs.writeFileSync(patch, ctx.git.diff(snap.base, snap.commit));
  if (currentTree(ctx, item).tree !== snap.tree) fail('WORKSPACE_IN_USE', `The working copy of ${item.id} has changes that were not recorded.`);
  // The old content is safe in its snapshot. Point the detached working copy at the new base and write the merged tree.
  wt.run(['update-ref', '--no-deref', 'HEAD', details.head]);
  wt.run(['read-tree', '-u', '--reset', details.tree]);
  return { base: details.head, patch: path.posix.join('.devpilot', 'packets', path.basename(patch)), files: uniq(details.conflicts) };
}

/** Notice commits that the engine did not make. They are never changed or undone, only kept out of delivery. */
export function findUnexpectedCommits(ctx, d, emit) {
  const b = d.meta.branch; const head = ctx.git.head();
  if (!b || !head || head === b.lastSeen) return [];
  if (ctx.git.branch() !== b.name) return [];
  if (b.lastSeen && !ctx.git.isAncestor(b.lastSeen, head)) {
    if (emit('commit.history-changed', { key: `history:${head}`, summary: `The history of ${b.name} was changed outside DevPilot Flow. Delivery is on hold` })) b.hold = { reason: 'The branch history was changed outside DevPilot Flow', at: nowIso(ctx.now()), head };
    b.lastSeen = head;
    return [];
  }
  const out = [];
  for (const sha of ctx.git.lines(['rev-list', '--reverse', `${b.lastSeen}..${head}`])) {
    if (d.commits[sha]) continue;
    const [parents, ...subject] = ctx.git.text(['show', '-s', '--format=%P%n%s', sha]).split('\n');
    const task = ctx.git.text(['show', '-s', '--format=%(trailers:key=DevPilot-Task,valueonly)', sha]).trim();
    if (task && d.items[task]?.verification === 'verified' && d.items[task].delivery === 'none') continue; // ours, interrupted before it was recorded
    d.commits[sha] = { sha, item: null, files: ctx.git.zlist(['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '-z', sha]), subject: subject.join(' '), merge: parents.split(' ').length > 1, status: 'unexpected', at: nowIso(ctx.now()), n: Object.keys(d.commits).length + 1 };
    out.push(sha);
    emit('commit.unexpected', { key: `unexpected:${sha}`, summary: `Commit ${sha.slice(0, 10)} was not made by DevPilot Flow. It is kept out of delivery until you decide` });
  }
  b.lastSeen = head;
  return out;
}
