// T11-a: an approval never replaces review. Every commit on the branch is recorded with what it is, by parent and tree;
// only content bound to reviewed content is delivered; commits DevPilot did not make are tested and reviewed after the user
// asks to include them; commits a target already holds need nothing of their own. Synthetic projects, real Git hooks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { approveAll, defaults, drive, git, makeProject, read, start, task, write } from './helpers.mjs';
import { simulatedPeople } from '../src/providers/simulated.mjs';
import { requestApproval } from '../src/lib/approvals.mjs';
import { reconcile } from '../src/lib/engine.mjs';
import { effective } from '../src/lib/lifecycle.mjs';

let time = Date.now();
const settings = (more = {}) => ({ delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, ...more });
function setup(t, { more = {}, files = {}, before = null } = {}) {
  const p = makeProject(t, { remote: true, settings: settings(more), now: () => time, files: { 'package.json': '{"name":"sample","type":"module","private":true,"version":"1.0.0"}\n', ...files } });
  git(p.root, 'checkout', '-q', '-b', 'feature'); before?.(p.root);
  return { ...p, people: simulatedPeople(p.ctx.config.delivery, { git: p.ctx.git, root: p.root }) };
}
/** A Git hook of the project. It runs once per commit: the commits it makes itself do not run it again. */
const hook = (root, name, body) => fs.writeFileSync(path.join(root, '.git/hooks', name), `#!/bin/sh\n[ -n "$SYN" ] && exit 0\nSYN=1; export SYN\n${body}\n`, { mode: 0o755 });
const AMEND = 'git commit --amend --no-edit -q';
const go = async (ctx, agents = {}, rounds = 40) => { time += 3600e3; await drive(ctx, agents, { rounds }); };
const commits = (ctx) => Object.values(ctx.state.commits);
const pending = (ctx) => Object.values(ctx.state.approvals).filter((a) => a.kind === 'commit' && a.status === 'pending');
const heldBlockers = (ctx) => Object.values(ctx.state.blockers).filter((b) => b.source === 'commit-held');
const pushed = (root) => git(root, 'ls-remote', 'origin', 'feature');
const own = (root, file, text, message) => { write(root, file, text); git(root, 'add', file); git(root, 'commit', '-q', '-m', message); return git(root, 'rev-parse', 'HEAD'); };
/** An interruption between `git commit` and saving its record: the state is as it was just before the commit was recorded. */
function interrupt(ctx, id) {
  ctx.store.transact((d) => {
    const a = Object.values(d.attempts).filter((x) => x.task === id).at(-1);
    for (const [sha, c] of Object.entries(d.commits)) if (c.attempt === a.id || c.item === id) delete d.commits[sha];
    for (const b of Object.values(d.blockers)) if (b.source === 'commit-held') delete d.blockers[b.id];
    const it = d.items[id]; it.delivery = 'none'; delete it.commit; delete it.inCommit; Object.assign(a, { status: 'started' }); delete a.commit;
    d.meta.branch.lastSeen = a.parent;
  });
}
const T2pkg = task('T2', { files: ['package.json', 'src/t2.mjs', 'tests/t2.test.mjs'] });
const withPkg = (a) => { const r = defaults.builder(a); if (a.item.id !== 'T2') return r; const p = JSON.parse(read(a.dir, 'package.json')); p.description = 'T2 work'; write(a.dir, 'package.json', `${JSON.stringify(p)}\n`); return r; };

test('findingaccept: a hook that sweeps another task\'s file into a commit cannot deliver it, also when every commit request is approved', async (t) => {
  const { root, ctx, people } = setup(t); hook(root, 'post-commit', `git add package.json; ${AMEND}`);
  start(ctx, [task('T1'), T2pkg]); let t2reviews = 0;
  const agents = { builder: withPkg, fixer: () => null, reviewer: (a) => { const r = defaults.reviewer(a); if (a.item.id === 'T2') { t2reviews++; r.verdict = 'changes_requested'; r.findings = [{ severity: 'high', title: 'package.json: wrong description', expected: 'x', actual: 'y', evidence: 'package.json:1', file: 'package.json', line: 1, requirement: 'AC-1' }]; } return r; } };
  await go(ctx, agents); approveAll(ctx); await go(ctx, agents);
  const t1 = ctx.state.items.T1; const c = ctx.state.commits[t1.inCommit?.sha ?? ''];
  assert.equal(c?.status, 'held', JSON.stringify(commits(ctx))); assert.equal(c.label, 'hook-changed'); assert.equal(t1.delivery, 'none');
  assert.equal(pushed(root), '', 'nothing reached the remote'); assert.equal(people.list().length, 0);
  assert.equal(heldBlockers(ctx).length, 1); assert.ok(t2reviews > 0);
});

test('amend-accept: an approval of a commit a hook changed starts nothing and delivers nothing', async (t) => {
  const { root, ctx, people } = setup(t); hook(root, 'post-commit', `echo x > extra.txt; git add extra.txt; ${AMEND}`);
  start(ctx, [task('T1')]); await go(ctx);
  const sha = ctx.state.items.T1.inCommit?.sha; assert.ok(sha, JSON.stringify(ctx.state.items.T1));
  assert.equal(pending(ctx).length, 0, 'no question is asked about DevPilot\'s own changed commit');
  ctx.store.transact((d, emit) => requestApproval(ctx, d, emit, { kind: 'commit', title: `Include commit ${sha.slice(0, 10)} in delivery`, decision: sha, binding: sha }));
  approveAll(ctx); await go(ctx);
  assert.equal(ctx.state.commits[sha].status, 'held'); assert.ok(!Object.values(ctx.state.items).some((i) => i.inclusion), 'no evaluation was started');
  assert.equal(people.list().length, 0); assert.equal(pushed(root), '');
});

test("cross-accept: another task's file taken in by a hook stays that task's, in its snapshot with the commit named, and the commit is held", async (t) => {
  const { root, ctx } = setup(t); hook(root, 'post-commit', `git add package.json; ${AMEND}`);
  start(ctx, [task('T1'), T2pkg]);
  await go(ctx, { builder: (a) => (a.item.id === 'T2' ? (withPkg(a), null) : defaults.builder(a)) }); // T2 is still being built
  const held = ctx.state.items.T1.inCommit?.sha; assert.ok(held); assert.equal(ctx.state.commits[held].label, 'hook-changed');
  const t2 = ctx.state.items.T2; assert.notEqual(t2.verification, 'verified');
  assert.equal(git(root, 'status', '--porcelain', '--', 'package.json'), '', "T2's change is in T1's commit now");
});

test('case 4: a commit whose message a hook extended, made just before an interruption, is adopted as the task\'s by parent and tree', async (t) => {
  const { root, ctx, people } = setup(t); hook(root, 'post-commit', `git commit --amend -q -m "$(git log -1 --format=%B)" -m "Built-By: the build"`);
  start(ctx, [task('T1')]); await go(ctx); const final = git(root, 'rev-parse', 'HEAD');
  assert.equal(ctx.state.items.T1.commit, final); interrupt(ctx, 'T1'); await go(ctx);
  assert.equal(ctx.state.items.T1.commit, final); assert.equal(ctx.state.commits[final].status, 'verified');
  assert.equal(heldBlockers(ctx).length, 0); assert.equal(pending(ctx).length, 0); assert.ok(people.list().some((p) => p.head === final || people.list().length));
});

test('case 6 and killafter: a commit a hook changed just before an interruption is recorded, labelled and held, with one blocker and no question', async (t) => {
  const { root, ctx, people } = setup(t); hook(root, 'post-commit', `sed 's/"version":"1.0.0"/"version":"1.0.1"/' package.json > package.json.new && mv package.json.new package.json; git add package.json; ${AMEND}; git tag v1.0.1`);
  start(ctx, [task('T1')]); await go(ctx); const sha = git(root, 'rev-parse', 'HEAD');
  interrupt(ctx, 'T1'); await go(ctx); await go(ctx);
  assert.equal(ctx.state.commits[sha]?.status, 'held'); assert.equal(ctx.state.commits[sha].label, 'hook-changed'); assert.equal(ctx.state.items.T1.inCommit?.sha, sha);
  assert.equal(heldBlockers(ctx).length, 1); assert.equal(pending(ctx).length, 0); assert.equal(people.list().length, 0);
  assert.equal(git(root, 'tag', '--points-at', sha), 'v1.0.1', 'the tag stays as it is'); assert.equal(git(root, 'rev-list', '--count', 'main..HEAD'), '1', 'no commit was added or undone');
});

test("case 9: a hook's extra commits are recorded as added by a hook; DevPilot's own commits are never called foreign", async (t) => {
  const { root, ctx } = setup(t); hook(root, 'post-commit', 'echo x >> notes.txt; git add notes.txt; git commit -q -m "hook notes"');
  start(ctx, [task('T1'), task('T2'), task('T3')]); await go(ctx);
  for (const id of ['T1', 'T2', 'T3']) { const c = ctx.state.commits[ctx.state.items[id].commit]; assert.equal(c?.status, 'verified', id); assert.equal(c.item, id); }
  const added = commits(ctx).filter((c) => c.label === 'hook-added'); assert.ok(added.length >= 1); for (const c of added) assert.equal(c.status, 'held');
  assert.equal(pending(ctx).length, 0, 'no question about any of them');
  for (const sha of git(root, 'rev-list', 'main..HEAD').split('\n')) assert.ok(ctx.state.commits[sha], `${sha} is recorded`);
});

test('formatter: a pre-commit hook that formats only the task\'s file is verified again, and that commit becomes the task\'s', async (t) => {
  const { root, ctx, people } = setup(t); hook(root, 'pre-commit', "[ -f src/t1.mjs ] && echo '// formatted' >> src/t1.mjs && git add src/t1.mjs; exit 0");
  start(ctx, [task('T1')]); let reviews = 0; await go(ctx, { reviewer: (a) => { reviews++; return defaults.reviewer(a); } });
  const t1 = ctx.state.items.T1; assert.equal(t1.delivery === 'committed' || t1.delivery === 'pr_open', true, JSON.stringify(t1.history.slice(-6)));
  assert.match(git(root, 'show', `${t1.commit}:src/t1.mjs`), /\/\/ formatted/); assert.equal(git(root, 'rev-list', '--count', 'main..HEAD'), '1');
  assert.ok(reviews >= 2, 'reviewed again'); assert.equal(heldBlockers(ctx).filter((b) => b.status === 'open').length, 0); assert.equal(pending(ctx).length, 0);
  assert.ok(people.list().length >= 1);
});

test('VF-1 follow-up: held commits that a formatter hook changed and that hold the task\'s content each say why, so the task does not wait silently', async (t) => {
  const { root, ctx, people } = setup(t, { more: { commits: { auto: false } } });
  hook(root, 'pre-commit', "[ -f src/t1.mjs ] && echo '// formatted' >> src/t1.mjs && git add src/t1.mjs; exit 0");
  start(ctx, [task('T1')]);
  // The second review, the one after the hook, asks for a note: the content verified again then differs from the hook's commit.
  let reviews = 0;
  const agents = { reviewer: (a) => { reviews++; const r = defaults.reviewer(a); if (reviews === 2) { r.verdict = 'changes_requested'; r.findings = [{ severity: 'medium', title: 'src/t1.mjs: add a note', expected: 'a note', actual: 'none', evidence: 'src/t1.mjs:1' }]; } return r; },
    fixer: (a) => { fs.appendFileSync(path.join(a.dir, 'src/t1.mjs'), '// note\n'); return defaults.fixer(a); } };
  await go(ctx, agents); approveAll(ctx); await go(ctx, agents);
  const first = commits(ctx).find((c) => c.status === 'held' && c.reverify === 'T1'); assert.ok(first, JSON.stringify(commits(ctx)));
  approveAll(ctx); await go(ctx, agents);
  const t1 = ctx.state.items.T1; assert.equal(t1.verification, 'verified'); assert.equal(t1.delivery, 'none');
  assert.ok(t1.contentIn?.commits?.includes(first.sha), JSON.stringify(t1));
  for (const sha of t1.contentIn.commits) {
    assert.equal(ctx.state.commits[sha].status, 'held');
    assert.ok(heldBlockers(ctx).some((b) => b.status === 'open' && b.commit === sha), `${sha.slice(0, 10)} has an open blocker that says why it is held`);
  }
  assert.match(effective(ctx.state, t1).label, /which is held; see its blocker$/);
  assert.match(heldBlockers(ctx).find((b) => b.commit === first.sha).title, /T1 was tested and reviewed again, and its content now differs from that commit/);
  // Nothing of T1 is left to commit: no request to commit it stays open, and none is asked on the next pass.
  const askCommit = () => Object.values(ctx.state.approvals).filter((a) => a.status === 'pending' && a.kind === 'commit-task' && a.item === 'T1');
  assert.deepEqual(askCommit().map((a) => a.title), []);
  await go(ctx, agents); assert.deepEqual(askCommit().map((a) => a.title), []);
  assert.equal(pushed(root), '', 'nothing reached the remote'); assert.equal(people.list().length, 0);
});

test('unchanged mismatch: a hook that changes every commit gives one commit, one record and one blocker, however many passes follow', async (t) => {
  const { root, ctx } = setup(t); hook(root, 'post-commit', `date +%N > stamp.txt; git add stamp.txt; ${AMEND}`);
  start(ctx, [task('T1')]); await go(ctx); await go(ctx); await go(ctx);
  assert.equal(git(root, 'rev-list', '--count', 'main..HEAD'), '1'); assert.equal(Object.values(ctx.state.attempts).filter((a) => a.task === 'T1').length, 1);
  assert.equal(heldBlockers(ctx).length, 1);
});

test('copied trailer: a commit with DevPilot lines that is not reviewed content is held, never taken as the task\'s commit', async (t) => {
  const { root, ctx, people } = setup(t, { more: { commits: { auto: false } } }); start(ctx, [task('T1')]); await go(ctx);
  const snap = ctx.state.snapshots[ctx.state.items.T1.snapshot];
  write(root, 'src/t1.mjs', "export const t1 = () => 'not what was reviewed';\n"); git(root, 'add', 'src/t1.mjs');
  git(root, 'commit', '-q', '-m', 'T1: copied', '-m', `DevPilot-Task: T1\nDevPilot-Tree: ${snap.tree}`); const sha = git(root, 'rev-parse', 'HEAD');
  await go(ctx); const c = ctx.state.commits[sha];
  assert.equal(c.status, 'held'); assert.equal(c.label, 'needs-review'); assert.notEqual(ctx.state.items.T1.commit, sha);
  assert.ok(!pending(ctx).some((a) => (a.items?.shas ?? [a.decision]).includes(sha))); assert.equal(people.list().length, 0);
});

test('before: commits made before DevPilot started are asked about in one request, and delivered only after their checks and review pass', async (t) => {
  const { root, ctx, people } = setup(t, { before: (r) => { for (let i = 1; i <= 5; i++) own(r, `notes/n${i}.md`, `note ${i}\n`, `Note ${i}`); } });
  start(ctx, [task('T1')]); await go(ctx);
  const asks = pending(ctx); assert.equal(asks.length, 1, JSON.stringify(asks.map((a) => a.title))); assert.equal(asks[0].items.shas.length, 5);
  assert.equal(people.list().length, 0); approveAll(ctx); await go(ctx);
  const ev = Object.values(ctx.state.items).find((i) => i.inclusion); assert.ok(ev); assert.equal(ev.verification, 'verified');
  for (const sha of asks[0].items.shas) assert.equal(ctx.state.commits[sha].status, 'included');
  const pr = people.list()[0]; assert.ok(pr, 'delivered after the pass');
  assert.match(pr.body, /## Commits/); assert.match(pr.body, /T1: made by DevPilot with exactly its reviewed content/); assert.match(pr.body, /not made by DevPilot; its checks and an independent review passed/);
  assert.doesNotMatch(pr.body, /Not reviewed by DevPilot/);
});

test('range after a correction: a review problem holds the range; the correction is checked and reviewed together with it, with fresh results', async (t) => {
  const { root, ctx, people } = setup(t);
  const testFile = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { x } from '../src/x.mjs';\ntest('x', () => assert.equal(x, 1));\n";
  own(root, 'src/x.mjs', 'export const x = 1;\n', 'Add x'); own(root, 'tests/x.test.mjs', testFile, 'Test x');
  start(ctx, [task('T1')]); let first = true;
  const agents = { reviewer: (a) => { const r = defaults.reviewer(a); if (a.item.inclusion && first) { first = false; r.verdict = 'changes_requested'; r.findings = [{ severity: 'high', title: 'x needs a comment', expected: 'a comment', actual: 'none', evidence: 'src/x.mjs:1', file: 'src/x.mjs', line: 1, requirement: 'AC-2' }]; } return r; } };
  await go(ctx, agents); assert.equal(pending(ctx)[0].items.shas.length, 2); approveAll(ctx); await go(ctx, agents);
  const ev1 = Object.values(ctx.state.items).find((i) => i.inclusion); assert.ok(ev1.inclusion.failed);
  const held = ev1.inclusion.shas; for (const s of held) { assert.equal(ctx.state.commits[s].status, 'held'); assert.equal(ctx.state.commits[s].label, 'evaluation-failed'); }
  assert.equal(people.list().length, 0); assert.ok(Object.values(ctx.state.blockers).some((b) => b.source === 'inclusion' && b.status === 'open'));
  const fix = own(root, 'docs/x.md', 'x is one.\n', 'Explain x');
  await go(ctx, agents); const ask = pending(ctx); assert.equal(ask.length, 1); assert.deepEqual(ask[0].items.shas, [...held, fix]);
  approveAll(ctx); await go(ctx, agents);
  const ev2 = Object.values(ctx.state.items).find((i) => i.inclusion && i.id !== ev1.id); assert.equal(ev2.verification, 'verified'); assert.equal(ctx.state.items[ev1.id].inclusion.replacedBy, ev2.id);
  for (const s of [...held, fix]) assert.equal(ctx.state.commits[s].status, 'included');
  assert.equal(ev2.testing.reused, 0, 'earlier results are not reused'); assert.ok(Object.values(ctx.state.evidence).some((e) => e.item === ev2.id && e.unit === 'tests/x.test.mjs'));
  assert.ok(people.list().length >= 1);
});

test('a commit added after a range was approved needs its own request; the earlier approval does not cover it', async (t) => {
  const { root, ctx } = setup(t); const a = own(root, 'notes/a.md', 'a\n', 'Note a'); start(ctx, [task('T1')]);
  await go(ctx); approveAll(ctx); await go(ctx); assert.equal(ctx.state.commits[a].status, 'included');
  const b = own(root, 'notes/b.md', 'b\n', 'Note b'); await go(ctx);
  assert.equal(ctx.state.commits[b].status, 'unexpected'); assert.deepEqual(pending(ctx).map((x) => x.items.shas), [[b]]);
});

test('mergemain: commits the target already holds, and a merge that adds nothing, need no request of their own', async (t) => {
  const { root, ctx } = setup(t); start(ctx, [task('T1')]); await go(ctx);
  git(root, 'checkout', '-q', 'main'); const theirs = []; for (let i = 1; i <= 5; i++) theirs.push(own(root, `team/c${i}.md`, `${i}\n`, `Colleague ${i}`));
  git(root, 'push', '-q', 'origin', 'main'); git(root, 'checkout', '-q', 'feature'); git(root, 'merge', '-q', '--no-edit', 'origin/main'); const merge = git(root, 'rev-parse', 'HEAD');
  await go(ctx);
  assert.equal(pending(ctx).length, 0, JSON.stringify(pending(ctx).map((a) => a.title)));
  for (const s of theirs) assert.equal(ctx.state.commits[s]?.status, 'in-target', s);
  assert.equal(ctx.state.commits[merge].status, 'included'); assert.equal(ctx.state.commits[merge].label, 'clean-merge');
});

test('a merge commit with a change of its own is asked about, alone', async (t) => {
  const { root, ctx } = setup(t); start(ctx, [task('T1')]); await go(ctx);
  git(root, 'checkout', '-q', 'main'); own(root, 'team/c1.md', '1\n', 'Colleague'); git(root, 'push', '-q', 'origin', 'main'); git(root, 'checkout', '-q', 'feature');
  git(root, 'merge', '-q', '--no-commit', '--no-ff', 'origin/main'); write(root, 'team/extra.md', 'mine\n'); git(root, 'add', 'team/extra.md'); git(root, 'commit', '-q', '--no-edit'); const merge = git(root, 'rev-parse', 'HEAD');
  await go(ctx); assert.deepEqual(pending(ctx).map((a) => a.items.shas), [[merge]]);
});

test('a commit an adoption left unrecorded is recorded and asked about before delivery, instead of holding it without a reason', async (t) => {
  const { root, ctx, people } = setup(t); const x = own(root, 'notes/x.md', 'x\n', 'Note x'); start(ctx, [task('T1')]);
  ctx.store.transact((d) => { d.meta.branch ??= { name: 'feature', baseline: x, hold: null }; d.meta.branch.lastSeen = x; d.meta.branch.baseline = x; }); // as if x were in some target at the adoption
  await go(ctx);
  assert.equal(ctx.state.commits[x]?.status, 'unexpected'); assert.deepEqual(pending(ctx).map((a) => a.items.shas), [[x]]); assert.equal(people.list().length, 0);
});

test('useramend: a task commit the user only rewords keeps its task under the new ID', async (t) => {
  const { root, ctx } = setup(t, { more: { delivery: { provider: 'simulated', authorized: false, routes: [{ id: 'main', target: 'main' }] } } });
  start(ctx, [task('T1')]); await go(ctx); const old = ctx.state.items.T1.commit;
  git(root, 'commit', '--amend', '-q', '-m', 'T1: reworded by me'); const now = git(root, 'rev-parse', 'HEAD'); reconcile(ctx);
  assert.equal(ctx.state.items.T1.commit, now); assert.equal(ctx.state.commits[now].status, 'verified'); assert.equal(ctx.state.commits[now].item, 'T1'); assert.equal(ctx.state.commits[old].status, 'replaced');
});

test('exactuser: with commits made by the user, an exact commit of the reviewed files is the task\'s commit without an attempt', async (t) => {
  const { root, ctx } = setup(t, { more: { commits: { auto: false } } }); start(ctx, [task('T1')]); await go(ctx);
  const snap = ctx.state.snapshots[ctx.state.items.T1.snapshot]; git(root, 'add', ...snap.files); git(root, 'commit', '-q', '-m', 'mine'); const sha = git(root, 'rev-parse', 'HEAD');
  await go(ctx); assert.equal(ctx.state.items.T1.commit, sha); assert.equal(ctx.state.commits[sha].status, 'verified');
  assert.equal(Object.values(ctx.state.attempts).filter((a) => a.task === 'T1').length, 0);
});

test('migration: records of an earlier version that an approval alone made deliverable are held or tested and reviewed first', async (t) => {
  const { root, ctx } = setup(t); start(ctx, [task('T1')]); await go(ctx);
  const plain = own(root, 'notes/p.md', 'p\n', 'Plain'); write(root, 'notes/q.md', 'q\n'); git(root, 'add', 'notes/q.md'); git(root, 'commit', '-q', '-m', 'Lines', '-m', 'DevPilot-Task: T9'); const lines = git(root, 'rev-parse', 'HEAD');
  ctx.store.transact((d) => {
    d.meta.branch = { name: 'feature', baseline: lines, lastSeen: lines, hold: null }; delete d.meta.t11;
    for (const [sha, subject] of [[plain, 'Plain'], [lines, 'Lines']]) d.commits[sha] = { sha, item: null, files: [], subject, status: 'accepted', at: new Date().toISOString(), n: Object.keys(d.commits).length + 1 };
  });
  reconcile(ctx);
  assert.equal(ctx.state.commits[lines].status, 'held'); assert.equal(ctx.state.commits[lines].label, 'needs-review');
  assert.equal(ctx.state.commits[plain].status, 'evaluating'); const ev = ctx.state.items[ctx.state.commits[plain].evaluation]; assert.ok(ev?.inclusion);
  assert.ok(ctx.state.meta.t11);
});

// ---- review of tree 13800284: IR-1 to IR-6 ---------------------------------------------------------------------------------
const status = (ctx, sha) => ctx.state.commits[sha]?.status ?? null;
const asked = (ctx) => pending(ctx).map((a) => (a.items?.shas ?? [a.decision]).map((s) => ctx.state.commits[s]?.subject ?? s));
const openHeld = (ctx) => heldBlockers(ctx).filter((b) => b.status === 'open');

test('IR-1: an interrupted delivery of an earlier version is not pushed while a commit in it waits for its checks and review', async (t) => {
  const { root, ctx, people } = setup(t); const mine = own(root, 'notes/p.md', 'p\n', 'Plain'); start(ctx, [task('T1')]); await go(ctx);
  const base = git(root, 'rev-parse', 'main'); assert.equal(pushed(root), '');
  ctx.store.transact((d) => {
    delete d.meta.t11; d.commits[mine].status = 'accepted'; for (const a of Object.values(d.approvals)) if (a.kind === 'commit') Object.assign(a, { status: 'approved', applied: true });
    if (d.routes.main) Object.assign(d.routes.main, { stuck: null, nextTry: null });
    d.prs['main-1'] = { key: 'main-1', route: 'main', branch: 'feature', target: 'main', base, head: mine, commits: [mine], items: [], pushes: true, title: 'Plain', body: 'x', state: 'creating', review: 'none', checks: 'none', createdAt: new Date().toISOString() };
  });
  await go(ctx, { reviewer: () => null });
  assert.equal(status(ctx, mine), 'evaluating');
  assert.ok(!pushed(root).includes(mine), 'the commit whose review is not done is not pushed');
  assert.deepEqual(people.list().filter((p) => p.state === 'open'), []);
  assert.ok(!ctx.state.prs['main-1'], 'the intention was dropped: nothing of it had been pushed');
});

test('IR-2: commits the target holds get no hold, also with DevPilot lines or a file of an unfinished task, and a clean merge of them is included', async (t) => {
  const { root, ctx } = setup(t); start(ctx, [task('T1'), task('T2')]);
  const agents = { builder: (a) => (a.item.id === 'T2' ? null : defaults.builder(a)) }; await go(ctx, agents);
  git(root, 'checkout', '-q', 'main'); write(root, 'team/x.md', 'x\n'); git(root, 'add', 'team/x.md'); git(root, 'commit', '-q', '-m', 'T7: colleague', '-m', 'DevPilot-Task: T7\nDevPilot-Tree: 1234'); const lines = git(root, 'rev-parse', 'HEAD');
  const f = ctx.state.items.T2.files[0]; const owned = own(root, f.includes('*') ? 'src/t2.mjs' : f, '// team\n', 'Colleague touches T2'); const plain = own(root, 'team/y.md', 'y\n', 'Colleague plain');
  git(root, 'push', '-q', 'origin', 'main'); git(root, 'checkout', '-q', 'feature'); git(root, 'merge', '-q', '--no-edit', 'origin/main'); const merge = git(root, 'rev-parse', 'HEAD'); await go(ctx, agents);
  assert.equal(ctx.state.items.T2.impl, 'in_progress');
  for (const sha of [lines, owned, plain]) assert.equal(status(ctx, sha), 'in-target');
  assert.equal(status(ctx, merge), 'included'); assert.equal(ctx.state.commits[merge].label, 'clean-merge');
  assert.deepEqual(openHeld(ctx), []); assert.deepEqual(asked(ctx), []);
});

test('IR-3: after a formatter hook, the user\'s next commit is asked about, not taken for one the hook added', async (t) => {
  const { root, ctx } = setup(t); hook(root, 'pre-commit', "[ -f src/t1.mjs ] && ! grep -q formatted src/t1.mjs && echo '// formatted' >> src/t1.mjs && git add src/t1.mjs; exit 0");
  start(ctx, [task('T1')]); await go(ctx); const t1 = ctx.state.items.T1; assert.equal(ctx.state.commits[t1.commit]?.label, 'exact');
  write(root, 'notes/a.md', 'a\n'); git(root, 'add', 'notes/a.md'); git(root, 'commit', '-q', '-m', 'My note', '--only', '--', 'notes/a.md'); const mine = git(root, 'rev-parse', 'HEAD');
  assert.equal(git(root, 'rev-parse', `${mine}^`), t1.commit);
  await go(ctx);
  assert.equal(status(ctx, mine), 'unexpected'); assert.equal(ctx.state.commits[mine].label, undefined);
  assert.deepEqual(asked(ctx), [['My note']]); assert.deepEqual(openHeld(ctx), []);
});

test('IR-4: a failed range is offered again with its correction when a commit that passed lies between them', async (t) => {
  const { root, ctx, people } = setup(t); const a = own(root, 'notes/a.md', 'a\n', 'A'); start(ctx, [task('T1')]);
  let bad = true; const agents = { reviewer: (x) => { const r = defaults.reviewer(x); if (x.item.inclusion?.shas.includes(a) && bad) { bad = false; r.verdict = 'changes_requested'; r.findings = [{ severity: 'high', title: 'A is wrong', expected: 'x', actual: 'y', evidence: 'notes/a.md:1', file: 'notes/a.md', line: 1, requirement: 'AC-2' }]; } return r; } };
  await go(ctx, agents); approveAll(ctx); reconcile(ctx); assert.equal(status(ctx, a), 'evaluating');
  const b = own(root, 'notes/b.md', 'b\n', 'B'); await go(ctx, agents); assert.deepEqual(asked(ctx), [['B']]); assert.equal(ctx.state.commits[a].label, 'evaluation-failed');
  approveAll(ctx); await go(ctx, agents); assert.equal(status(ctx, b), 'included');
  const c = own(root, 'notes/a.md', 'a corrected\n', 'C corrects A'); await go(ctx, agents);
  assert.deepEqual(asked(ctx), [['A', 'C corrects A']]);
  approveAll(ctx); await go(ctx, agents);
  for (const sha of [a, b, c]) assert.equal(status(ctx, sha), 'included');
  assert.ok(people.list().length >= 1);
});

test('IR-5: a commit is in the target only when the work branch and the fetched target hold it, and is decided again for each target', async (t) => {
  // r3: answered while another branch is checked out. The answer is refused; the commit is asked about again, not called in the target.
  await t.test('another branch checked out', async (tt) => {
    const { root, ctx } = setup(tt); const mine = own(root, 'notes/a.md', 'a\n', 'My note'); start(ctx, [task('T1')]); await go(ctx);
    assert.equal(status(ctx, mine), 'unexpected');
    git(root, 'checkout', '-q', '-b', 'look', 'main'); approveAll(ctx); await go(ctx); assert.equal(status(ctx, mine), 'unexpected');
    git(root, 'checkout', '-q', 'feature'); await go(ctx); approveAll(ctx); await go(ctx); assert.equal(status(ctx, mine), 'included');
  });
  // r8: a commit only in the local target is not in the target; it is asked about and then delivered.
  await t.test('local target only', async (tt) => {
    const { root, ctx, people } = setup(tt); git(root, 'checkout', '-q', 'main'); const mine = own(root, 'notes/l.md', 'l\n', 'Local main only'); git(root, 'checkout', '-q', 'feature'); git(root, 'merge', '-q', '--ff-only', 'main');
    for (const r of git(root, 'for-each-ref', '--format=%(refname)', 'refs/remotes').split('\n').filter(Boolean)) git(root, 'update-ref', '-d', r);
    start(ctx, [task('T1')]); await go(ctx); assert.notEqual(status(ctx, mine), 'in-target'); approveAll(ctx); await go(ctx);
    assert.equal(status(ctx, mine), 'included'); assert.ok(people.list().length >= 1);
  });
  // r6: in main, then the route's target changes to release, which lacks it: asked about before it goes there.
  await t.test('route target changed', async (tt) => {
    const { root, ctx, people } = setup(tt); git(root, 'push', '-q', 'origin', 'main:release'); git(root, 'fetch', '-q', 'origin'); start(ctx, [task('T1'), task('T2')]);
    const agents = { builder: (a) => (a.item.id === 'T2' ? null : defaults.builder(a)) }; await go(ctx, agents);
    git(root, 'checkout', '-q', 'main'); const team = own(root, 'team/y.md', 'y\n', 'Colleague'); git(root, 'push', '-q', 'origin', 'main'); git(root, 'checkout', '-q', 'feature'); git(root, 'merge', '-q', '--no-edit', 'origin/main'); await go(ctx, agents);
    assert.equal(status(ctx, team), 'in-target');
    ctx.config.delivery.routes = [{ ...ctx.config.delivery.routes[0], id: 'release', target: 'release' }];
    for (const p of people.list()) try { people.close?.(p.id); } catch { /* reported */ }
    // A changed route needs the scope approved again; the new route's delivery then reads its own target.
    await go(ctx, agents); assert.deepEqual(Object.values(ctx.state.approvals).filter((x) => x.status === 'pending').map((x) => x.kind), ['scope']);
    approveAll(ctx); for (let n = 0; n < 3 && status(ctx, team) === 'in-target'; n++) await go(ctx, agents);
    assert.equal(status(ctx, team), 'unexpected'); assert.ok(asked(ctx).some((s) => s.includes('Colleague')));
    approveAll(ctx); await go(ctx, agents); assert.equal(status(ctx, team), 'included');
  });
});

test('IR-6: an attempt that stopped before Git made its commit does not claim the user\'s next commit of other files', async (t) => {
  const { root, ctx } = setup(t, { more: { commits: { auto: false } } }); start(ctx, [task('T1')]); await go(ctx);
  const snap = ctx.state.snapshots[ctx.state.items.T1.snapshot]; const parent = git(root, 'rev-parse', 'HEAD');
  ctx.store.transact((d) => { d.meta.attemptSeq = 1; d.attempts['AT-1'] = { id: 'AT-1', repo: d.meta.copy ?? null, task: 'T1', snapshot: snap.id, parent, tree: snap.tree, evidence: [], authorization: 'commits.auto', status: 'started', at: new Date().toISOString() }; });
  const mine = own(root, 'notes/a.md', 'a\n', 'My note'); await go(ctx);
  assert.equal(status(ctx, mine), 'unexpected'); assert.equal(ctx.state.attempts['AT-1'].status, 'not-made');
  assert.equal(ctx.state.items.T1.inCommit, undefined); assert.deepEqual(openHeld(ctx), []);
  assert.ok(asked(ctx).some((s) => s.includes('My note')));
});

// ---- review of tree 5b07dee8: IR-7 and IR-8 -------------------------------------------------------------------------------
test('IR-7: a hook that replaces the task\'s commit with one of another file holds the task with one blocker; nothing is committed again', async (t) => {
  const { root, ctx } = setup(t); hook(root, 'post-commit', 'git reset -q --soft HEAD~1; echo x >> notes.txt; git add notes.txt; git commit -q --only -m "hook notes" -- notes.txt');
  start(ctx, [task('T1')]); const count = () => git(root, 'log', '--format=%s', 'main..HEAD').split('\n').filter(Boolean).length; const seen = [];
  for (let n = 1; n <= 4; n++) { await go(ctx, {}, 3); seen.push(count()); }
  assert.deepEqual(seen, [1, 1, 1, 1], 'one commit, made by the hook, however many passes follow');
  assert.equal(ctx.state.items.T1.delivery, 'none'); assert.equal(ctx.state.items.T1.inCommit?.label, 'origin-uncertain');
  assert.equal(openHeld(ctx).length, 1); assert.ok(!Object.values(ctx.state.attempts).some((a) => a.status === 'not-made'));
});

test('IR-8: with a promotion route, commits already in the first route\'s target get no request and no hold', async (t) => {
  const { root, ctx } = setup(t, { more: { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'dev', target: 'dev' }, { id: 'main', source: 'dev', target: 'main' }] } } });
  git(root, 'push', '-q', 'origin', 'main:dev'); git(root, 'fetch', '-q', 'origin'); start(ctx, [task('T1'), task('T2')]);
  const agents = { builder: (a) => (a.item.id === 'T2' ? null : defaults.builder(a)) }; await go(ctx, agents);
  git(root, 'checkout', '-q', '-b', 'devwork', 'origin/dev'); const plain = own(root, 'team/y.md', 'y\n', 'Colleague plain');
  write(root, 'team/x.md', 'x\n'); git(root, 'add', 'team/x.md'); git(root, 'commit', '-q', '-m', 'T7: colleague', '-m', 'DevPilot-Task: T7'); const lines = git(root, 'rev-parse', 'HEAD');
  const owned = own(root, 'src/t2.mjs', '// team\n', 'Colleague touches T2');
  git(root, 'push', '-q', 'origin', 'devwork:dev'); git(root, 'fetch', '-q', 'origin'); git(root, 'checkout', '-q', 'feature'); git(root, 'merge', '-q', '--no-edit', 'origin/dev'); const merge = git(root, 'rev-parse', 'HEAD'); await go(ctx, agents);
  for (const sha of [plain, lines, owned]) assert.equal(status(ctx, sha), 'in-target');
  assert.equal(status(ctx, merge), 'included'); assert.equal(ctx.state.commits[merge].label, 'clean-merge');
  assert.deepEqual(openHeld(ctx), []); assert.deepEqual(asked(ctx), []);
});
