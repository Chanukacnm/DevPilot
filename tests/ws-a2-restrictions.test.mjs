// WS-A2, T4: a restriction the user sets is released only by the user's typed approval, and while push or pull requests
// are restricted no path makes, extends or merges a pull request or pushes (DP-028).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { drive, git, makeProject, start, task } from './helpers.mjs';
import * as activation from '../src/lib/activation.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { advance } from '../src/lib/engine.mjs';
import { acceptPlan } from '../src/lib/bootstrap.mjs';
import { createContext } from '../src/lib/context.mjs';
import { createSimulated, simulatedPeople } from '../src/providers/simulated.mjs';
import { amendNow, deliverOnce } from '../src/lib/delivery.mjs';
import { syncTeam } from '../src/lib/team.mjs';
import { requestGateRemoval as requestGateRemovalOf } from '../src/lib/blockers.mjs';
import { statusText } from '../src/lib/report.mjs';

const ROOT = path.resolve('.');
const { restrict, unrestrict, deactivate } = activation;
// Added by T4; looked up when used, so that the tests run (and fail) on the code before it.
const requestRelease = (...a) => activation.requestRestrictionRelease(...a);
const restrictionsOf = (ctx) => ctx.state.meta.activation?.restrictions ?? [];
const pending = (ctx, kind) => Object.values(ctx.state.approvals).filter((a) => a.status === 'pending' && a.kind === kind);
const answer = (ctx, id, source = 'user-prompt') => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source, text: `approve ${id}` }));
const byUser = (ctx, operation = 'push', reason = 'The release is frozen until the audit ends') => restrict(ctx, { operation, owner: 'user', reason });
const hook = (root, command, session = 'session-1') => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool'], { input: JSON.stringify({ cwd: root, session_id: session, tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root, DEVPILOT_HOOK_TEST_DELAY_MS: '' } });
  assert.equal(r.status, 0, r.stderr); const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null; return { decision: out?.permissionDecision ?? 'allowed', reason: out?.permissionDecisionReason ?? '' };
};
const settings = (more = {}) => ({ delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 }, ...more });
function delivering(t, more = {}) {
  let time = Date.now(); const p = makeProject(t, { remote: true, branch: 'feature', settings: settings(more), now: () => time }); const c = { git: p.ctx.git, root: p.root };
  return { ...p, people: simulatedPeople(p.ctx.config.delivery, c), host: createSimulated(p.ctx.config.delivery, c), later: (s = 3600) => { time += s * 1000; } };
}
const remoteSha = (root, branch) => (git(root, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0] || null);

test('T4: a restriction set by the user has an ID, an owner, a reason, a version and a history', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx);
  const [r] = restrictionsOf(ctx);
  assert.equal(r.id, 'R-1'); assert.equal(r.operation, 'push'); assert.equal(r.owner, 'user'); assert.equal(r.reason, 'The release is frozen until the audit ends');
  assert.equal(r.version, 1); assert.ok(r.createdAt && r.createdBy); assert.deepEqual(r.history.map((h) => h.action), ['created']);
  assert.throws(() => restrict(ctx, { operation: 'push', owner: 'user' }), /reason/i, 'a restriction of the user says why');
});

test('T4: neither an agent nor the coordinator releases a restriction of the user; an observation cannot replace it', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx);
  assert.throws(() => unrestrict(ctx, 'push', { evidence: 'Pushing works again' }), (e) => e.code === 'OWNER_RESTRICTION' && /R-1/.test(e.message) && /devpilot restrict release R-1/.test(e.message));
  // The command line refuses it too, for whoever runs it.
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), 'restrict', 'clear', 'push', '--evidence', 'works again'], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  assert.notEqual(cli.status, 0); assert.match(`${cli.stdout}${cli.stderr}`, /R-1/);
  // Recording an observation for the same operation keeps the user's restriction and its release rule.
  restrict(ctx, { operation: 'push', evidence: 'A hook refused git push' });
  const [r] = restrictionsOf(ctx); assert.equal(r.owner, 'user'); assert.equal(r.id, 'R-1');
  assert.throws(() => unrestrict(ctx, 'push', { evidence: 'works again' }), (e) => e.code === 'OWNER_RESTRICTION');
  // An answer through Claude Code's question tool is not typed, so it releases nothing.
  const a = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, 'R-1', { reason: 'The audit ended' }));
  assert.equal(a.kind, 'release-restriction');
  assert.throws(() => answer(ctx, a.id, 'user-question'));
  assert.equal(restrictionsOf(ctx).length, 1);
});

test('T4: the typed release of the user works, keeps the history and lets the operation run again', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx);
  assert.throws(() => ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, 'R-1', {})), /reason/i);
  const a = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, 'push', { reason: 'The audit ended' }));
  assert.match(a.details.join('\n'), /The release is frozen until the audit ends/); assert.match(a.details.join('\n'), /The audit ended/);
  answer(ctx, a.id); await advance(ctx);
  assert.equal(restrictionsOf(ctx).length, 0, ctx.state.approvals[a.id].problem ?? '');
  assert.equal(activation.restricted(ctx.state, 'push'), null);
  const old = (ctx.state.meta.activation.restrictionHistory ?? []).find((h) => h.id === 'R-1');
  assert.equal(old?.status, 'released'); assert.match(old?.releasedBy ?? '', new RegExp(a.id));
  assert.ok(ctx.store.recent(100).some((e) => e.type === 'activation.restored' && /R-1/.test(e.summary)));
  // The next restriction takes a new ID.
  byUser(ctx, 'pull-requests', 'No pull requests during the freeze'); assert.equal(restrictionsOf(ctx)[0].id, 'R-2');
});

test('T4: an approval for an earlier version of the restriction releases nothing and says why', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx);
  const a = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, 'R-1', { reason: 'The audit ended' }));
  // A repeated --by-user changes nothing the request shows (W4-5), so it does not make the request stale.
  byUser(ctx, 'push', 'Frozen until the second audit ends too'); assert.equal(restrictionsOf(ctx)[0].version, 1);
  // Any other change to the record (a later version of it, or an edited record) does.
  ctx.store.transact((d) => { const r = d.meta.activation.restrictions[0]; r.version = 2; r.reason = 'Frozen until the second audit ends too'; });
  answer(ctx, a.id); await advance(ctx);
  assert.equal(restrictionsOf(ctx).length, 1, 'still restricted');
  assert.match(ctx.state.approvals[a.id].problem ?? '', /R-1 changed after/);
});

test('T4: an observed restriction is still cleared with evidence, and only with it', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  restrict(ctx, { operation: 'commits', evidence: 'A hook refused: no commits today' });
  const [r] = restrictionsOf(ctx); assert.equal(r.owner, 'observed'); assert.equal(r.id, 'R-1');
  assert.throws(() => unrestrict(ctx, 'commits'), (e) => e.code === 'NO_EVIDENCE');
  unrestrict(ctx, 'commits', { evidence: 'The hook allows commits again' });
  assert.equal(restrictionsOf(ctx).length, 0);
  const old = (ctx.state.meta.activation.restrictionHistory ?? []).find((h) => h.id === 'R-1');
  assert.equal(old?.status, 'cleared'); assert.equal(old?.clearEvidence, 'The hook allows commits again');
});

test('T4: restrictions survive a restart, a replan and a change of mode, and one saved by 0.2.3 is read as an observation', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx);
  ctx.store.transact((d, emit) => acceptPlan(ctx, d, emit, { items: [task('T1'), task('T2')] }, [], { strict: false }));
  assert.equal(restrictionsOf(ctx).length, 1, 'after a replan');
  deactivate(ctx); activation.activate(ctx, { env: { CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') } });
  assert.equal(restrictionsOf(ctx).length, 1, 'after a change of mode'); assert.equal(ctx.state.meta.activation.mode, 'CONFLICT_RESTRICTED');
  const again = createContext(root, { session: 'session-2' }); await advance(again);
  assert.equal(again.state.meta.activation.restrictions[0].owner, 'user', 'after a restart');
  // A record as 0.2.3 saved it.
  again.store.transact((d) => { d.meta.activation.restrictions = [{ operation: 'pull-requests', evidence: 'The service refused', source: 'coordinator', at: '2026-12-01T00:00:00.000Z' }]; delete d.meta.activation.restrictionSeq; });
  assert.throws(() => unrestrict(again, 'pull-requests'), (e) => e.code === 'NO_EVIDENCE');
  unrestrict(again, 'pull-requests', { evidence: 'The service accepts pull requests again' });
  const old = again.state.meta.activation.restrictionHistory.at(-1); assert.equal(old.owner, 'observed'); assert.match(old.id, /^R-\d+$/);
});

test('T4: while push is restricted local commits continue, and nothing is pushed or opened', async (t) => {
  const { root, ctx } = delivering(t, { commits: { auto: true } }); start(ctx, [task('T1')]);
  byUser(ctx);
  await drive(ctx);
  assert.equal(ctx.state.items.T1.delivery, 'committed', 'the task is committed locally');
  assert.equal(Object.keys(ctx.state.prs).length, 0); assert.equal(remoteSha(root, 'feature'), null, 'nothing was pushed');
});

test('T4: an interrupted delivery whose branch is pushed already opens no pull request while pull requests are restricted', async (t) => {
  const { root, ctx, host } = delivering(t, { commits: { auto: true } });
  ctx.store.transact((d) => { d.routes.main = { id: 'main', active: null, seq: 0, failures: 0, nextTry: '2999-01-01T00:00:00.000Z', error: null, hold: null }; });
  start(ctx, [task('T1')]); await drive(ctx);
  const head = ctx.git.head(); git(root, 'push', '-q', 'origin', `${head}:refs/heads/feature`);
  // The intention as a run saves it just before creating the pull request, after the push.
  ctx.store.transact((d) => { d.routes.main.nextTry = null; d.prs['main#1'] = { key: 'main#1', route: 'main', state: 'creating', branch: 'feature', target: 'main', base: git(root, 'rev-parse', 'origin/main'), head, pushes: true, commits: [], items: ['T1'], title: 'T1', body: 'T1' }; });
  restrict(ctx, { operation: 'pull-requests', owner: 'user', reason: 'No pull requests during the freeze' });
  const r = await deliverOnce(ctx, { provider: host });
  assert.equal((await host.findPullRequests({ source: 'feature', target: 'main', state: 'all' })).length, 0, JSON.stringify(r));
  assert.equal(ctx.state.prs['main#1'].state, 'creating', 'the intention waits');
});

test('T4: an open pull request is not extended while push or pull requests are restricted', async (t) => {
  const { root, ctx, people, later } = delivering(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]); await drive(ctx);
  people.review('1', 'changes_requested'); later(); await drive(ctx);
  const rec = Object.values(ctx.state.prs)[0]; const before = remoteSha(root, rec.branch);
  for (const operation of ['pull-requests', 'push']) {
    restrict(ctx, { operation, owner: 'user', reason: 'Frozen' });
    await assert.rejects(amendNow(ctx, rec.key, ['T2']), (e) => e.code === 'RESTRICTED' && /R-\d/.test(e.message));
    assert.equal(remoteSha(root, rec.branch), before, 'nothing was pushed');
    const a = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, operation, { reason: 'Done' })); answer(ctx, a.id); await advance(ctx);
  }
});

test('T4: while push or pull requests are restricted, the hook refuses making or merging a pull request in every session', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  const writes = ['gh pr create --head feature --title x --body y', 'gh pr merge 3 --squash', 'gh pr ready 3', 'gh api repos/o/r/pulls -f title=x -f head=f -f base=main', 'gh api -X PUT repos/o/r/pulls/3/merge', 'glab mr create --push=false --title x', 'glab mr merge 3', 'gh pr view 3 && gh pr merge 3'];
  const reads = ['gh pr view 3', 'gh pr list', 'gh api repos/o/r/pulls', 'git commit -m x'];
  // Without a restriction these stay as they are.
  for (const c of writes.slice(0, 2)) assert.equal(hook(root, c).decision, 'allowed', c);
  for (const operation of ['push', 'pull-requests']) {
    restrict(ctx, { operation, owner: 'user', reason: 'Frozen until the audit ends' });
    for (const session of ['session-1', 'other-session']) {
      for (const c of writes) { const h = hook(root, c, session); assert.equal(h.decision, 'deny', `${operation} ${session}: ${c}`); assert.match(h.reason, /R-\d/, c); }
      for (const c of reads) assert.equal(hook(root, c, session).decision, 'allowed', `${operation} ${session}: ${c}`);
    }
    const id = restrictionsOf(ctx)[0].id; const a = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, id, { reason: 'Done' })); answer(ctx, a.id);
    ctx.store.transact((d, emit) => activation.releaseRestriction(ctx, d, emit, d.approvals[a.id]));
  }
  // A push stays refused as before (R1), restricted or not.
  assert.equal(hook(root, 'git push origin feature').decision, 'deny');
});

test('T4: the VS Code extension runs no command that pushes or delivers', () => {
  const src = ['extension.js', ...fs.readdirSync(path.join(ROOT, 'extensions/vscode/lib')).map((f) => `lib/${f}`)].filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(ROOT, 'extensions/vscode', f), 'utf8')).join('\n');
  const called = [...src.matchAll(/cliToOutput\(\[\s*'([a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(called.length >= 5, called.join(','));
  for (const c of called) assert.ok(['pause', 'dashboard', 'impact', 'show', 'config', 'doctor'].includes(c), `the extension runs "devpilot ${c}"`);
  assert.doesNotMatch(src, /\b(?:cliToOutput|cli)\(\s*\[\s*['"`](?:push|delivery|restrict|branch|gate|commit)['"`]/, 'no push, delivery, restriction, branch, gate or commit command');
  assert.doesNotMatch(src, /spawn\(\s*['"`](?:git|gh|glab)['"`]/);
});

// ---- Re-review W2-T4 (W4-2 to W4-6) ----------------------------------------------------------------------------------
const prompt = (root, text, session = 'session-1') => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'user-prompt'], { input: JSON.stringify({ cwd: root, session_id: session, prompt: text }), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
  assert.equal(r.status, 0, r.stderr); return r.stdout;
};

test('W4-2: stepping back does not release a restriction of the user, and the user can still release it while DevPilot is off', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests'); byUser(ctx, 'push');
  deactivate(ctx); assert.notEqual(ctx.store.read().meta.activation?.status, 'ACTIVE');
  for (const c of ['gh pr create --head feature --title x --body y', 'gh pr merge 3 --squash', 'git push origin feature', 'git -c x=y push', 'g=git; $g push']) {
    const h = hook(root, c); assert.equal(h.decision, 'deny', c); assert.match(h.reason, /devpilot restrict release R-\d .*works while DevPilot is off too/, c);
  }
  for (const c of ['gh pr view 3', 'git status', 'git commit -m x']) assert.equal(hook(root, c).decision, 'allowed', c);
  // The user releases both while DevPilot is off: the typed answer takes effect in the prompt hook, without the engine.
  for (const id of ['R-1', 'R-2']) { const q = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, id, { reason: 'The audit ended' })); prompt(root, `approve ${q.id}`); }
  const after = ctx.store.read(); assert.deepEqual(after.meta.activation.restrictions ?? [], []); assert.deepEqual(after.meta.activation.restrictionHistory.map((r) => [r.id, r.status]), [['R-1', 'released'], ['R-2', 'released']]);
  assert.equal(hook(root, 'gh pr create --head feature --title x --body y').decision, 'allowed', 'while off and released, DevPilot no longer stops it');
});

test('W4-3: while delivery is restricted, Azure DevOps, other glab forms, graphql from a file or with a mutation, and web requests to pull requests are refused', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests');
  const writes = ['az repos pr create --source-branch f --target-branch main', 'az repos pr update --id 3 --status completed', 'az repos pr update --id 3 --auto-complete true', 'az devops invoke --area git --resource pullrequests --http-method POST',
    'glab mr accept 3', 'glab mr update 3 --ready', 'glab mr for 5', 'gh api graphql --input q.json', 'gh api graphql -F query=@q.graphql', "gh api graphql -f query='mutation { enqueuePullRequest(input: {}) { clientMutationId } }'",
    "curl -X POST https://api.github.com/repos/o/r/pulls -d '{}'", 'curl -X PUT https://api.github.com/repos/o/r/pulls/3/merge', "curl https://api.github.com/repos/o/r/pulls --data '{}'", "Invoke-RestMethod -Method Post -Uri https://api.github.com/repos/o/r/pulls -Body '{}'",
    'curl -X $M https://api.github.com/repos/o/r/pulls', 'gh pr edit 3 --base main'];
  for (const c of writes) { const h = hook(root, c); assert.equal(h.decision, 'deny', c); assert.match(h.reason, /R-1.*MCP tools or web requests it does not recognise/, c); }
  const reads = ['curl https://api.github.com/repos/o/r/pulls', "gh api graphql -f query='query { viewer { login } }'", 'az repos pr list', 'glab mr list', 'Invoke-RestMethod https://api.github.com/repos/o/r/pulls', 'curl -X GET https://dev.azure.com/o/p/_apis/git/repositories/r/pullrequests'];
  for (const c of reads) assert.equal(hook(root, c).decision, 'allowed', c);
});

test('W4-4: while pushing is restricted the team branch is read, never pushed, and the status says that claims are not shared', async (t) => {
  const { ctx } = makeProject(t, { remote: true, settings: { capabilities: { enabled: false }, team: { enabled: true, developer: 'ann' } } }); start(ctx, [task('T1'), task('T2')]);
  const branch = ctx.config.team.branch; const before = remoteSha(ctx.root, branch);
  byUser(ctx, 'push');
  await syncTeam(ctx);
  assert.equal(remoteSha(ctx.root, branch), before, 'nothing was pushed to the team branch');
  const team = ctx.store.read().meta.team; assert.match(team.notShared, /not shared while R-1 \(push, set by the user/); assert.deepEqual(Object.keys(team.claims), [], 'no new task is claimed');
  assert.match(statusText(createContext(ctx.root, { session: 'session-1' })), /Team claims are not shared while R-1/);
});

test('W4-5: a second --by-user never replaces the reason the user set, and the request says how it was set', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests', 'Frozen until the audit ends');
  byUser(ctx, 'pull-requests', 'agent wrote this');
  const [r] = restrictionsOf(ctx); assert.equal(r.reason, 'Frozen until the audit ends'); assert.equal(r.version, 1); assert.equal(r.history.at(-1).action, 'repeated'); assert.equal(r.history.at(-1).note, 'agent wrote this');
  const q = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, r.id, { reason: 'Done' }));
  assert.ok(q.details.includes('Set with devpilot restrict --by-user in session session-1: Frozen until the audit ends'), q.details.join(' | '));
  assert.ok(!q.details.some((x) => /agent wrote this|You set it/.test(x)));
});

test('W4-6: the status names a restriction of the user with its ID and reason, also while DevPilot is off', (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'push', 'Frozen until the audit ends');
  assert.match(statusText(createContext(ctx.root, { session: 'session-1' })), /Not available: push \(R-1, set by the user: Frozen until the audit ends\)/);
  deactivate(ctx);
  assert.match(statusText(createContext(ctx.root, { session: 'session-1' })), /Not available: push \(R-1, set by the user: Frozen until the audit ends\)/);
});

// ---- Second re-review W2-T4 (W4-8 to W4-10) --------------------------------------------------------------------------
const hookAs = (root, command, { tool = 'Bash', agent = false, session = 'session-1' } = {}) => {
  const input = { cwd: root, session_id: session, tool_name: tool, tool_input: { command }, ...(agent ? { agent_id: 'ours-1', agent_type: 'general-purpose' } : {}) };
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool'], { input: JSON.stringify(input), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
  assert.equal(r.status, 0, r.stderr); const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null; return out?.permissionDecision ?? 'allowed';
};

test('W4-8: while DevPilot is off, no session started from a command can type the release, and only the session that stepped back takes it', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests'); deactivate(ctx);
  const q = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, 'R-1', { reason: 'x' }));
  for (const tool of ['Bash', 'PowerShell']) for (const agent of [false, true]) for (const c of [`claude -p "approve ${q.id}"`, `echo "approve ${q.id}" | claude`]) assert.equal(hookAs(root, c, { tool, agent }), 'deny', `${tool} ${agent ? 'agent' : 'coordinator'}: ${c}`);
  // What such a session would send: another session ID. Nothing is released.
  assert.match(prompt(root, `approve ${q.id}`, 'session-new'), /only the release of a restriction is taken, in the session that turned DevPilot off/);
  assert.equal(ctx.store.read().meta.activation.restrictions.length, 1); assert.equal(ctx.store.read().approvals[q.id].status, 'pending');
  // The user's own typed release in the session that stepped back still works.
  prompt(root, `approve ${q.id}`, ctx.session); assert.deepEqual(ctx.store.read().meta.activation.restrictions, []);
});

test('W4-9: while DevPilot is off, a branch command or an allowed push placed first hides no push or pull request', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests'); byUser(ctx, 'push'); deactivate(ctx);
  const both = ['git switch f && git push origin f', 'git branch x; git push origin x', 'git checkout -b f && gh pr create --head f -t x -b y', 'gh pr checkout 3 && gh pr merge 3', 'git worktree add ../c; git push',
    'bash -c "git switch f && git push origin f"', 'git switch f; bash -c "gh pr merge 3"'];
  for (const c of both) for (const tool of ['Bash', 'PowerShell']) assert.equal(hookAs(root, c, { tool }), 'deny', `${tool}: ${c}`);
  for (const c of ['git switch f', 'git branch x', 'git checkout -b f']) assert.equal(hookAs(root, c), 'allowed', c);
  // Only pull requests restricted: a push is allowed, and hides nothing after it.
  const q = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, 'R-2', { reason: 'Pushing is fine again' })); prompt(root, `approve ${q.id}`, ctx.session);
  assert.equal(restrictionsOf({ state: ctx.store.read() }).map((r) => r.operation).join(), 'pull-requests');
  for (const c of ['git push; gh pr merge 3', 'git push origin f && gh pr create --head f -t x -b y']) assert.equal(hookAs(root, c), 'deny', c);
  assert.equal(hookAs(root, 'git push origin f'), 'allowed');
});

test('W4-10: combined curl options, shortened PowerShell parameters, an address in a variable and az rest are read; curl -f stays a read', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests');
  const P = 'https://api.github.com/repos/o/r/pulls';
  for (const c of [`curl -sX PUT ${P}/3/merge`, `curl -sXPUT ${P}/3/merge`, `curl -sSLX PUT ${P}/3/merge`, `curl -sd @b ${P}`, `irm -Method:Post ${P}`, `irm ${P} -Me Put`, `U=${P}; curl -X POST $U`, `az rest --method post --uri https://dev.azure.com/o/p/_apis/git/repositories/r/pullrequests --body @b`,
    // Each address on its own (W4-15): a variable in any of them counts, also next to a plain one.
    'curl -X POST $U https://example.com', 'curl -X POST $U -e https://example.com -d @b', 'curl -X POST "https://api.github.com$P" -d @b', 'curl -X POST https://api.github.com/repos/o/r/$KIND -d @b', 'irm -Uri $U -Method Post'])
    assert.equal(hookAs(root, c), 'deny', c);
  for (const c of [`curl -f ${P}`, `curl -fsSL ${P}`, `irm ${P}`, `U=${P}; curl $U`, 'az rest --uri https://dev.azure.com/o/p/_apis/git/repositories/r/pullrequests', 'curl -H "Authorization: Bearer $TOKEN" -d @b.json https://example.com/api/items', 'curl -d "$BODY" https://example.com/api/items', 'curl -o "$OUT" https://example.com/x']) assert.equal(hookAs(root, c), 'allowed', c);
});

// ---- Third re-review W2-T4 (W4-11, W4-12) ----------------------------------------------------------------------------
test('W4-11: while DevPilot is off, no session started from a command gives a typed approval, and the user answers after turning it on', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1', { gates: [{ kind: 'security-approval', title: 'Security sign-off' }] })], { approve: false });
  const scope = Object.values(ctx.state.approvals).find((a) => a.kind === 'scope' && a.status === 'pending'); assert.ok(scope, 'the scope waits for the user');
  const removal = ctx.store.transact((d, emit) => requestGateRemovalOf(ctx, d, emit, 'T1-G1', { reason: 'Not needed' }));
  deactivate(ctx);
  for (const tool of ['Bash', 'PowerShell']) for (const agent of [false, true]) assert.equal(hookAs(root, `claude -p "approve ${scope.id}"`, { tool, agent }), 'deny', `${tool} ${agent}`);
  for (const id of [scope.id, removal.id]) assert.match(prompt(root, `approve ${id}`, 'session-new'), /DevPilot is off for this project/);
  activation.activate(ctx);
  for (const id of [scope.id, removal.id]) assert.equal(ctx.store.read().approvals[id].status, 'pending', `${id} is still pending after activate`);
  prompt(root, `approve ${scope.id}`, ctx.session); assert.equal(ctx.store.read().approvals[scope.id].status, 'approved', 'the user answers in the coordinating session');
});

test('W4-12: a second deactivate keeps the session that stepped back, a terminal never counts, and a restriction on commits is covered too', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'commits', 'No commits until the review'); deactivate(ctx);
  const again = createContext(ctx.root, { session: 'terminal' }); deactivate(again);
  assert.equal(ctx.store.read().meta.activation.offBy, ctx.session, 'the second deactivate does not change it');
  const q = ctx.store.transact((d, emit) => requestRelease(ctx, d, emit, 'R-1', { reason: 'Review done' }));
  assert.equal(hookAs(root, `claude -p "approve ${q.id}"`), 'deny');
  for (const s of ['session-new', 'terminal']) assert.match(prompt(root, `approve ${q.id}`, s), /not recorded/);
  assert.equal(ctx.store.read().meta.activation.restrictions.length, 1);
  prompt(root, `approve ${q.id}`, ctx.session); assert.deepEqual(ctx.store.read().meta.activation.restrictions, []);
});

// ---- Review of the W4-15 follow-up (W4-16, W4-17) ---------------------------------------------------------------------
test('W4-16, W4-17: each web request program is read with its own options; values of known options are no addresses, unknown ones still are', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests');
  const P = 'https://api.github.com/repos/o/r/pulls';
  const deny = [
    // HTTPie's --form, --json, -f and -j take no value (W4-16), also shortened.
    'http --form $U title=x', 'http --json $U title=x', 'http -f $U title=x', 'http -j $U title=x', 'http --for $U title=x', `http POST ${P} title=x`, `http ${P} title=x`,
    'curl --json @b $U', 'wget -b $U --post-data=x', 'wget --post-data=x -i urls.txt', 'wget -e method=POST $U',
    // A substitution in backticks, and an option unknown to the hook, leave the address unreadable.
    'curl -X POST `cat url`', 'curl --not-an-option "$U" -d @b https://example.com/api',
    // A shortened name is read with and without the next word as its value (W4-18), so its value may be the address.
    'curl --cac "$CA" -d @b https://example.com/api',
  ];
  const wrong = [];
  for (const c of deny) if (hookAs(root, c) !== 'deny') wrong.push(`allowed: ${c}`);
  // In PowerShell: an expression as the address, and Windows PowerShell's curl, which is Invoke-WebRequest.
  for (const c of ['irm -Method Post ($b + "/pulls")', 'curl -Method Post -Uri $u', 'wget -Me Put $u -Body x']) if (hookAs(root, c, { tool: 'PowerShell' }) !== 'deny') wrong.push(`allowed in PowerShell: ${c}`);
  const allowed = [
    'curl --cacert "$CA" -d @b https://example.com/api', 'curl --proxy "$PX" -d @b https://example.com/api', 'curl --connect-timeout "$T" -d @b https://example.com/api',
    'wget --post-data=x -O "$OUT" https://example.com/api', 'curl -b cookies.txt $U',
    'http -a "$A" POST https://example.com/api title=x', 'http POST https://example.com/api "Authorization:Bearer $T" title=x', 'http $U', 'http GET $U X-Token:$T',
  ];
  for (const c of allowed) if (hookAs(root, c) !== 'allowed') wrong.push(`refused: ${c}`);
  for (const c of ['irm -Method Post -He $h https://example.com/api', 'irm -Method Post -WebSession $s https://example.com/api', 'irm -Method Post -Proxy $p https://example.com/api', `irm ${P}`]) if (hookAs(root, c, { tool: 'PowerShell' }) !== 'allowed') wrong.push(`refused in PowerShell: ${c}`);
  assert.deepEqual(wrong, []);
});

// ---- Review of the W4-16/W4-17 correction (W4-18 to W4-20), through the hook ----------------------------------------
test('W4-18 to W4-20: flags before the method, several requests, xargs, splatting and PowerShell expressions, read through the hook', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests');
  const U = 'https://api.github.com/repos/o/r/pulls'; const wrong = [];
  const check = (want, list, tool = 'Bash') => { for (const c of list) if (hookAs(root, c, { tool }) !== want) wrong.push(`${want === 'deny' ? 'allowed' : 'refused'} (${tool}): ${c}`); };
  check('deny', [`curl --netrc -X PUT ${U}/3/merge`, `curl --ssl -X PUT ${U}/3/merge`, `curl --parallel -X PUT ${U}/3/merge`, `curl --head -X PUT ${U}/3/merge`, `curl --ftp-ssl-ccc -X PUT ${U}/3/merge`, 'curl -X POST --netrc $U', 'curl -d @b --ssl $U', `curl --compressed -X PUT ${U}/3/merge`, `curl -n -X PUT ${U}/3/merge`,
    `curl -X POST ${U} -d @b --next -X GET https://example.com`, `curl -X PUT ${U}/3/merge -: -X GET https://example.com`, `curl https://example.com --next -X PUT ${U}/3/merge`,
    `echo ${U}/3/merge | xargs curl -X PUT`, 'echo $U | xargs curl -X POST', 'powershell -Command "curl -Method Post -Uri $u"']);
  check('deny', ['irm @p', 'irm -Method Post @p', 'irm -Method Post -Uri ("$b" + "/pulls") -Body $x', 'irm -Method Post ($b + "/pulls")', 'curl.exe --netrc -X PUT $u', `irm -Method: Post ${U}`], 'PowerShell');
  check('allowed', ['curl -d "$(cat b.json)" https://example.com/api', '(curl -d x https://example.com/api)', 'curl -X POST https://example.com/api -d x | jq ".[]"', 'for i in 1 2; do curl -d x https://example.com/api; done', 'curl -d "$B" https://example.com/api > "$OUT"', 'curl --netrc $U', 'if curl -sf https://example.com/h; then curl -X POST https://example.com/api; fi']);
  check('allowed', ['irm -Method Post https://example.com/api -Body @{title="x"}', 'irm -Method Post https://example.com/api -Headers @{Authorization="Bearer $t"} -Body $b', 'irm -Method Post https://example.com/api -Body ($b | ConvertTo-Json)', '$r = irm -Method Post https://example.com/api -Body $b; $r.id', 'curl.exe -X POST -H "A: $t" https://example.com/api', 'curl.exe -d "$b" https://example.com/api', '(irm -Method Post https://example.com/api -Body $b).id'], 'PowerShell');
  assert.deepEqual(wrong, []);
});

// ---- W4-23: PowerShell parameters after a group belong to the same request --------------------------------------------
test('W4-23: in PowerShell, parameters after ( ) or @{ } still belong to the web request; a group with nothing after it changes nothing', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests');
  const U = 'https://api.github.com/repos/o/r/pulls'; const wrong = [];
  const check = (want, list) => { for (const c of list) if (hookAs(root, c, { tool: 'PowerShell' }) !== want) wrong.push(`${want === 'deny' ? 'allowed' : 'refused'}: ${c}`); };
  check('deny', ['irm -Uri:("$b" + "/pulls") -Method Post', 'irm -Uri ("$b" + "/pulls") -Method Post', 'irm ("$b" + "/pulls") -Method Post -Body $x', `irm -Headers @{a="b"} -Method Post -Uri ${U}`, `irm ("${U}") -Method Post`, `irm -Headers (hdr) -Uri ${U} -Method Post`,
    `irm -Headers @{a="b"} -Body (Get-Content b.json) -Method Post -Uri ${U}`,
    // W4-24: the address right after the group.
    `irm -Headers @{a="b"} ${U} -Method Post`, `irm -Headers (hdr) ${U} -Method Post -Body $x`, 'irm -Headers @{a="b"} "$b/pulls" -Method Post']);
  check('allowed', [`irm -Headers @{a="b"} ${U}`, 'irm -Headers @{a="b"} https://example.com/api -Method Post -Body $x', 'irm -Headers (hdr) -Method Post https://example.com/api; Get-ChildItem -Path $x', `irm -Headers @{a="b"} -Uri ${U}`, 'irm -Method Post https://example.com/api -Headers @{Authorization="Bearer $t"} -Body $b', 'irm -Headers @{a="b"} -Method Post -Uri https://example.com/api', 'irm -Method Post https://example.com/api -Body @{title="x"}', '(irm -Method Post https://example.com/api -Body $b).id', 'irm -Method Post https://example.com/api -Body ($b | ConvertTo-Json)']);
  assert.deepEqual(wrong, []);
});

// ---- W4-25: an assignment after a group is a statement of its own ----------------------------------------------------
test('W4-25: in PowerShell, an assignment after a request that ends in a group is not read as part of that request', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests');
  const U = 'https://api.github.com/repos/o/r/pulls'; const O = 'https://example.com/api'; const wrong = [];
  const check = (want, list) => { for (const c of list) if (hookAs(root, c, { tool: 'PowerShell' }) !== want) wrong.push(`${want === 'deny' ? 'allowed' : 'refused'}: ${c}`); };
  check('allowed', [`$p = irm -Uri ${U} -Headers @{a="b"}; $r = irm -Method Post ${O} -Body $x`, `$p = irm -Uri ${U} -Headers (hdr)\n$r = irm -Method Post -Uri ${O} -Body $p`, `$p = irm -Uri ${U} -Headers @{a="b"}; $r=irm -Method Post ${O} -Body $x`,
    `$p = irm -Uri ${U} -Headers @{a="b"}; $n += 1`, `$p = irm -Uri ${U} -Headers @{a="b"}; \${r} = irm -Method Post ${O}`, `irm -Uri ${U} -Headers @{a="b"} | % { $_.id }`, `$p = irm -Uri ${U} -Headers @{a="b"}; $x = 1`, `$h = @{a="b"}; irm -Uri ${U} -Headers $h; $r = irm -Method Post ${O} -Body $x`]);
  check('deny', [`irm -Headers @{a="b"} $u -Method Post`, `irm -Headers @{a="b"} api.github.com/repos/o/r/pulls -Method Post`, `irm -Headers @{a="b"} '${U}' -Method Post`, `irm -Headers @{a="b"} ($b + "/pulls") -Method Post`, `irm -Headers @{a="b"} -ContentType x ${U} -Method Post`, `irm -Method Post -Headers @{a="b"} ${U}`,
    `$p = irm -Uri ${O} -Headers @{a="b"}; $r = irm -Method Post ${U} -Body $x`, `$r = irm -Headers @{a="b"} -Method Post -Uri ${U}`]);
  assert.deepEqual(wrong, []);
});

// ---- W4-26: only an assigned web request stands apart; "$u=1" after a group is an argument -----------------------------
test('W4-26: in PowerShell, a word like $u=1 after a group is an argument of the request, and only an assigned request stands apart', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  byUser(ctx, 'pull-requests');
  const U = 'https://api.github.com/repos/o/r/pulls'; const O = 'https://example.com/api'; const wrong = [];
  const check = (want, list) => { for (const c of list) if (hookAs(root, c, { tool: 'PowerShell' }) !== want) wrong.push(`${want === 'deny' ? 'allowed' : 'refused'}: ${c}`); };
  check('deny', ['irm -Headers @{a="b"} $u=1 -Method Post', 'irm -Headers @{a="b"} $u+=1 -Method Post', 'irm -Headers @{a="b"} $u?=1 -Method Post', 'irm -Headers @{a="b"} "$u =1" -Method Post', 'irm -Headers @{a="b"} $u =1 -Method Post', 'irm -Headers @{a="b"} ${u}=1 -Method Post', 'irm -Headers @{a="b"} $env:U=1 -Method Post', 'irm -Headers (hdr) $u=1 -Method Post -Body $x',
    'irm -Headers @{a="b"} $u=irm -Method Post', 'irm -Headers @{a="b"} $u = irm -Method Post']);
  check('allowed', [`$p = irm -Uri ${U} -Headers @{a="b"}; $r.body = irm -Method Post ${O} -Body $x`, `$p = irm -Uri ${U} -Headers @{a="b"}; $r["x"] = irm -Method Post ${O} -Body $x`, `$p = irm -Uri ${U} -Headers @{a="b"}; $r ??= irm -Method Post ${O} -Body $x`]);
  assert.deepEqual(wrong, []);
});
