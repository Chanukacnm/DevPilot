// BR-1 in DevPilot's own Git layer: every engine, CLI and delivery path goes through Git.run, which refuses to create,
// switch, rename, copy, move or delete a branch, and makes a worktree only when the caller says the user approved it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { git, makeProject } from './helpers.mjs';
import { Git } from '../src/lib/git.mjs';

const refused = (fn) => assert.throws(fn, (e) => e.code === 'GIT_POLICY' || e.code === 'GIT_FLAG' || e.code === 'GIT_VERB');

test('the Git layer refuses branch changes and unapproved worktrees, and leaves every branch and HEAD as they were', (t) => {
  const { root } = makeProject(t); const g = new Git(root);
  const refs = () => git(root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const before = refs(); const head = git(root, 'rev-parse', 'HEAD');
  for (const args of [['branch', 'feature'], ['branch', '-c', 'main', 'copy'], ['branch', '-m', 'main', 'other'], ['branch', '-D', 'main'], ['branch', '--force', 'main', 'HEAD'], ['update-ref', 'refs/heads/feature', head], ['symbolic-ref', 'HEAD', 'refs/heads/feature'], ['worktree', 'add', '--detach', '../copy', head], ['checkout', '-b', 'feature'], ['switch', '-c', 'feature']]) refused(() => g.run(args));
  assert.equal(refs(), before); assert.equal(git(root, 'branch', '--show-current'), 'main'); assert.equal(git(root, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
  // Reading is allowed.
  assert.match(g.run(['branch', '--show-current']).out, /main/); assert.equal(g.branch(), 'main'); g.run(['branch', '--list']); g.run(['symbolic-ref', '--short', '-q', 'HEAD']);
  // DevPilot's own refs outside refs/heads are not branches.
  g.run(['update-ref', 'refs/devpilot/snapshots/T1/1', head]); assert.equal(git(root, 'rev-parse', 'refs/devpilot/snapshots/T1/1'), head);
});
