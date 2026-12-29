// Safety checks the owner required before R1 is complete: no session or agent changes the branch by command while DevPilot
// runs, and a task in the shared project folder is never moved the way a task's own working copy is.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, makeProject, start, task } from './helpers.mjs';
import { rebaseOntoHead } from '../src/lib/commit.mjs';
import { withLock } from '../src/lib/store.mjs';

const ROOT = path.resolve('.');
// A hook run is bounded, so a hook that does not finish fails its test with the command and its output instead of holding the
// whole test run until CI stops it (once, on one macOS runner, this file printed nothing for 42 minutes).
const hook = (event, input) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), event], { input: JSON.stringify(input), encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: input.cwd, DEVPILOT_MANAGED_DIR: input.cwd } }); assert.ok(!r.error, `the hook (${event}) did not finish in 60 s for: ${String(input?.tool_input?.command ?? input?.prompt ?? '').slice(0, 200)}\n${r.error?.code ?? ''} ${r.stderr ?? ''}`); assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null; };
const decision = (out) => out?.hookSpecificOutput?.permissionDecision ?? 'allowed';
// The refusal of the watchdog, which stops a check of a long command after 8 seconds. A timing test must see the check's
// own answer: a watchdog refusal is also "deny", and would otherwise hide that the check did not finish (main CI, macOS).
const WATCHDOG = /could not be checked in time/;

const CHANGES = ['git branch feature', 'git branch -c main copy', 'git branch -m main other', 'git branch -D main', 'git switch -c feature', 'git switch main', 'git checkout -b feature', 'git checkout main', 'git worktree add ../copy', 'git -C . worktree add ../copy', 'git update-ref refs/heads/feature HEAD', 'git update-ref --no-deref HEAD HEAD~1', 'git symbolic-ref HEAD refs/heads/feature', 'cd src && git branch feature'];
const READS = ['git branch', 'git branch --show-current', 'git branch -a', 'git branch --list', 'git branch -vv | cat', 'git branch 2>/dev/null', 'git status', 'git log --oneline -3', 'git symbolic-ref --short HEAD', 'git worktree list', 'git diff main', 'git rev-parse --abbrev-ref HEAD'];
// Ordinary spellings that independent reviews found getting through: other options of git branch, a branch made by stash,
// fetch, subtree or rebase, every push (also one that deletes or makes a remote branch), an alias given with -c, and the
// checkout commands of the GitHub and GitLab tools. Quotes and escapes that the shell takes out do not hide a command.
const MORE_CHANGES = ['git branch -q tmp', 'git branch --track tmp origin/main', 'git branch -t foo x', 'git branch --no-track foo main', 'git branch --create-reflog foo', 'git branch -- foo', 'git branch -u origin/main', 'git branch --set-upstream-to=origin/main', 'git branch -r -d origin/x', 'git branch 2>/dev/null feature', 'git stash branch tmp', 'git fetch origin main:foo', 'git fetch . HEAD:refs/heads/foo', 'git fetch origin +main:main', 'git fetch origin "refs/heads/*:refs/heads/*"', 'git push origin main', 'git push', 'git push origin --delete feature', 'git push origin -d feature', 'git push origin :feature', 'git push origin HEAD:refs/heads/new', 'git push origin HEAD:newremote', 'git -c alias.sw=switch sw main', 'gh pr checkout 12', 'gh repo set-default owner/repo', 'glab mr checkout 3', 'git subtree split -b foo', 'git subtree split --prefix=lib --branch=foo', 'git rebase main feature', 'git rebase --onto main base feature', 'git checkout -- a.txt',
  '"git" "branch" "x"', 'g\\it switch main', 'git sw""itch main', 'git.exe branch x', '"C:\\Program Files\\Git\\bin\\git.exe" switch main', 'C:\\Git\\bin\\git.exe switch main', 'g`it switch main', 'sh -c "git switch main"', 'bash -lc \'git branch x\'', 'echo x | xargs git branch', 'echo "git switch main" | sh', 'x=$(git branch new)', 'FOO=1 git switch main', 'git status; git switch main', 'git status\ngit switch main', 'git rebase -x "git branch tmp" HEAD~1'];
const MORE_READS = ["git branch --list 'f*'", 'git branch -l "f*"', 'git branch --contains HEAD', 'git branch --merged main', 'git branch --no-merged main', 'git branch --points-at HEAD', 'git branch -a --format="%(refname:short)"', 'git branch -avv', 'git branch -r --sort=-committerdate', 'git branch > branches.txt', 'git branch -a 2>&1 | head', 'git fetch origin', 'git fetch origin main', 'git fetch --prune origin', 'git fetch origin main:refs/remotes/origin/main', 'git fetch origin "+refs/heads/*:refs/remotes/origin/*"', 'git fetch origin v1:refs/tags/v1', 'git checkout-index -a', 'git rebase --continue', 'git rebase main', 'git log --grep="git switch"', 'git commit -m "explain why git checkout was refused"', 'grep -n "git switch" README.md', 'gh pr view 12', 'gh pr list', 'git update-ref refs/devpilot/x HEAD'];

test('while DevPilot runs, the coordinating session cannot create, switch, rename or delete a branch or make a worktree', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const before = git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads');
  const bash = (c, tool = 'Bash') => decision(hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c } }));
  for (const c of CHANGES) assert.equal(bash(c), 'deny', c);
  assert.equal(bash('git switch -c feature', 'PowerShell'), 'deny', 'PowerShell too');
  for (const c of READS) assert.equal(bash(c), 'allowed', c);
  const out = hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: 'Bash', tool_input: { command: 'git checkout -b feature' } });
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /the user creates and checks it out in their own terminal/);
  assert.equal(git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads'), before); assert.equal(git(root, 'branch', '--show-current'), 'main');
});

test('the coordinating session cannot change a branch through other options and commands, and cannot push; reading still works', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const bash = (c, tool = 'Bash') => decision(hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c } }));
  for (const c of MORE_CHANGES) assert.equal(bash(c), 'deny', c);
  for (const c of ['git push origin --delete feature', 'git branch -q tmp', 'gh pr checkout 12']) assert.equal(bash(c, 'PowerShell'), 'deny', `PowerShell: ${c}`);
  for (const c of MORE_READS) assert.equal(bash(c), 'allowed', c);
  for (const c of ['git branch 2>$null', 'git branch -a | Out-String']) assert.equal(bash(c, 'PowerShell'), 'allowed', `PowerShell: ${c}`);
  const push = hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: 'Bash', tool_input: { command: 'git push origin HEAD' } });
  assert.match(push.hookSpecificOutput.permissionDecisionReason, /DevPilot delivers .*its own approved path/); assert.match(push.hookSpecificOutput.permissionDecisionReason, /push .*in your own terminal|in your own terminal.*push/);
  const big = `git status && ${'git branch --list x; '.repeat(400)} echo ${'git '.repeat(5000)}`; const t0 = process.hrtime.bigint(); assert.equal(bash(big), 'allowed'); assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 5000, 'a long command is checked in reasonable time');
});

// Found by the re-review (RH-1 to RH-11): a command run inside quotes or a here-document, line continuations, gh commands
// that delete or write branches, settings that run commands, bisect, and spellings that name git another way.
const RH_DENY = [['Bash', 'x="$(git checkout -b feature)"'], ['Bash', 'echo "$(git switch main)"'], ['Bash', 'echo "`git switch main`"'], ['Bash', 'git commit -m "$(git checkout -b x)"'], ['Bash', 'echo hi > "$(git switch main)"'], ['Bash', 'bash <<< "git switch main"'], ['Bash', 'cat <<EOF | sh\ngit switch main\nEOF'], ['Bash', 'bash <<EOF\ngit branch tmp\nEOF'], ['Bash', 'git commit -F- <<EOF\nmessage $(git switch main)\nEOF'], ['Bash', 'echo "$(echo "$(git switch main)")"'],
  ['PowerShell', 'Write-Output "$(git checkout -b feature)"'], ['PowerShell', 'git branch `\n  -D feature'], ['PowerShell', 'git `\n  switch main'], ['PowerShell', 'git fetch origin `\n  main:foo'], ['PowerShell', 'git -C . `\r\n checkout -b x'], ['PowerShell', 'git ^\nswitch main'],
  ['Bash', 'gh pr merge 12 --squash --delete-branch'], ['Bash', 'gh pr merge 12 -d'], ['Bash', 'gh pr merge 12 -sd'], ['Bash', 'glab mr merge 3 --remove-source-branch'], ['Bash', 'gh api -X DELETE repos/o/r/git/refs/heads/x'], ['Bash', 'gh api repos/o/r/git/refs -f ref=refs/heads/new -f sha=abc'], ['Bash', 'gh api --method=PATCH repos/o/r/git/refs/heads/main -F force=true'], ['Bash', 'gh api repos/o/r/branches/main/rename -f new_name=x'], ['Bash', 'gh api graphql -f query="mutation { createRef(input: {}) { clientMutationId } }"'], ['Bash', 'gh co 12'],
  ['Bash', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.sw GIT_CONFIG_VALUE_0=switch git sw main'], ['Bash', "git -c core.pager='git switch main' log -1"], ['Bash', 'GIT_PAGER="git switch main" git log -1'], ['Bash', 'git -c core.fsmonitor="git switch main" status'], ['Bash', 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=include.path GIT_CONFIG_VALUE_0=x; git status'], ['Bash', 'git --config-env=core.pager=PAGERCMD log'],
  ['Bash', 'git bisect start HEAD HEAD~3'], ['Bash', 'git bisect good'], ['Bash', 'git symbolic-ref refs/heads/x refs/heads/main'], ['Bash', 'git --attr-source HEAD switch main'], ['Bash', "$'git' switch main"], ['Bash', "$'\\x67it' switch main"], ['Bash', 'git-switch main'], ['Bash', '/usr/lib/git-core/git-checkout -b x']];
const RH_ALLOW = [['Bash', 'x="$(git branch --show-current)"'], ['Bash', 'echo "$(git rev-parse HEAD)"'], ['Bash', "echo '$(git switch main)'"], ['Bash', "git commit -m \"$(cat <<'EOF'\nExplain why git switch is refused (and when).\nSteps:\n1) git checkout is refused\nEOF\n)\""], ['Bash', "cat <<'EOF' > notes.txt\ngit switch main\nEOF"], ['Bash', 'bash <<< "git status"'], ['PowerShell', 'Write-Output "$(git branch --show-current)"'], ['PowerShell', 'git log `\n  --oneline -3'],
  ['Bash', 'gh pr merge 12 --squash'], ['Bash', 'gh api repos/o/r/git/refs/heads/main'], ['Bash', 'gh api repos/o/r/pulls -f title=x'], ['Bash', 'git -c core.pager=cat log -1'], ['Bash', 'GIT_PAGER=cat git log -1'], ['Bash', 'git bisect log'], ['Bash', 'git switch --help'], ['Bash', 'git checkout -h'], ['Bash', "echo $'git switch main'"]];

test('the re-review\'s bypasses are refused for the coordinating session and an untracked agent, and their harmless forms are allowed', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c, extra = {}) => decision(hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra }));
  for (const [tool, c] of RH_DENY) assert.equal(run(tool, c), 'deny', `${tool}: ${c}`);
  for (const [tool, c] of RH_ALLOW) assert.equal(run(tool, c), 'allowed', `${tool}: ${c}`);
  for (const [tool, c] of RH_DENY.filter((_, i) => i % 3 === 0)) assert.equal(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' }), 'deny', `Explore ${tool}: ${c}`);
  // Monitor runs shell commands too, so the hook is started for it and checks its command.
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json'), 'utf8')); assert.ok(hooks.hooks.PreToolUse[0].matcher.split('|').includes('Monitor'));
  assert.equal(run('Monitor', 'git checkout -b feature'), 'deny'); assert.equal(run('Monitor', 'git switch main', { agent_id: 'explore-1', agent_type: 'Explore' }), 'deny'); assert.equal(run('Monitor', 'git log --oneline -3'), 'allowed');
});

test('DevPilot\'s own agents may search text that names git commands, and a long option list is checked quickly', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (c) => decision(hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: 'Bash', agent_id: 'ours-1', agent_type: 'devpilot:builder', tool_input: { command: c } }));
  for (const c of ['grep -n "git switch" README.md', 'grep -rn "git checkout" docs', 'echo "git switch main"', 'git switch --help', 'git status', 'git diff HEAD']) assert.equal(run(c), 'allowed', c);
  for (const c of ['git commit -m x', 'git -c user.name=x commit -m y', 'echo x && git reset --hard', 'git stash', 'git -C . push origin main', 'git config user.name x', 'git apply --index p.diff', 'x="$(git checkout -b feature)"', 'gh pr merge 1 -d', 'echo "$(git commit -m x)"']) assert.equal(run(c), 'deny', c);
  const big = `git${' -c -x=1'.repeat(24)} !`; const t0 = Date.now(); run(big); assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms; the earlier pattern needed over 30 s`);
});

// Second re-review (B1 to B5, N2 to N9, T3). Where the reading of a command is not certain (blocks, substitutions outside
// quotes, comments, here-documents without their exact end line, commands run by a shell or a program) and the command
// names git or gh with a word that changes a branch, it is refused; reading commands and plain text stay allowed.
const B_DENY = [['PowerShell', 'git commit -m "a"; if ($?) {git push}'], ['PowerShell', 'git branch --merged | %{git branch -d $_}'], ['PowerShell', 'try {git checkout -b x} catch {}'], ['PowerShell', '$out=git push 2>&1'], ['PowerShell', 'Start-Job {git push}'], ['Bash', '{ git push; }'],
  ['Bash', 'git -C $(pwd) push origin main'], ['Bash', 'git -C $(git rev-parse --show-toplevel) checkout -b foo'], ['Bash', 'git --git-dir=$(pwd)/.git push'], ['Bash', 'git -C `pwd` push'], ['Bash', 'git fetch origin $(git branch --show-current):backup'], ['PowerShell', 'git -C (Get-Location) push'],
  ['Bash', "git log --oneline -3 # what's new\ngit checkout -b foo"], ['Bash', 'echo "x" # don\'t stop\ngit checkout -b x'], ['Bash', '# user\'s repo\necho "a"\necho "it\'s"\ngit push\necho "done"'], ['PowerShell', "git log -1 # what's new\ngit push"],
  ['Bash', "git commit -m \"$(cat <<'EOF'\nmsg\nEOF)\" && git push"], ['Bash', 'x=$((1<<3))\ngit checkout -b foo'], ['Bash', 'head -c $((1 << 20)) /dev/zero > f\ngit push'], ['Bash', "cat <<'EOF'\nnever ends\ngit push"],
  ['Bash', 'git subtree push --prefix=dist origin gh-pages'], ['Bash', 'gh repo create foo --private --source=. --push'], ['Bash', 'gh issue develop 12 --checkout'], ['Bash', 'git flow feature start x'], ['Bash', 'git lfs push origin main'], ['Bash', 'gh pr update-branch 12'], ['Bash', 'gh repo sync'], ['Bash', 'glab mr create --push'],
  ['PowerShell', "$env:GIT_PAGER='git switch main'; git log"], ['PowerShell', 'Start-Process git -ArgumentList "push origin main"'], ['Bash', 'cmd="git push origin main"; eval "$cmd"'], ['Bash', "python - <<'EOF'\nimport subprocess; subprocess.run('git checkout -b x', shell=True)\nEOF"], ['Bash', "cat > r.sh <<'EOF'\ngit checkout -b x\nEOF\nchmod +x r.sh && ./r.sh"], ['Bash', 'git config alias.sw switch && git sw main'], ['Bash', 'git {switch,} main'],
  ['PowerShell', "@'\ngit branch -D x\n'@ | iex"], ['PowerShell', "$c = @'\ngit branch -D x\n'@; iex $c"],
  ['Bash', "cat > r.sh <<'EOF'\ngit checkout -b x\nEOF\nbash r.sh"], ['Bash', "cat > r.sh <<'EOF'\ngit push\nEOF\nsource r.sh"], ['Bash', "cat > r.py <<'EOF'\nimport os; os.system('git switch main')\nEOF\npython r.py"]];
const B_ALLOW = [['PowerShell', 'if (Test-Path .git) { git branch --show-current }'], ['PowerShell', 'git add -A; if ($?) {git status}'], ['Bash', 'git -C $(pwd) status'], ['Bash', 'BRANCH=$(git branch --show-current)'], ['Bash', 'git branch --show-current # current branch'], ['Bash', 'git branch -a   # list all'],
  ['Bash', "git commit -m \"$(cat <<'EOF'\nRefuse git push and git checkout -b (as the owner asked).\nEOF\n)\""], ['Bash', 'x=$((1<<3))\ngit status'], ['Bash', 'git subtree split --prefix=lib'], ['Bash', 'gh repo create foo --private'], ['Bash', 'gh issue develop 12 --list'], ['Bash', 'git lfs ls-files'],
  ['PowerShell', "$env:GIT_PAGER='cat'; git log -1"], ['PowerShell', 'Write-Host "`n--- git branch ---`n"; git branch'], ['Bash', 'grep -rn "git push" src/cmd'], ['Bash', 'source .venv/bin/activate && git commit -m "Refuse git push"'], ['Bash', 'gh api -X PUT repos/o/r/branches/main/protection -f x=y'],
  ['Bash', 'grep -n "git switch" README.md'], ['Bash', 'rg "git checkout" docs'], ['Bash', 'echo "git push is refused"'], ['PowerShell', 'Select-String -Pattern "git push" -Path README.md'], ['Bash', 'git commit -m "simple text naming git checkout"'], ['Bash', 'git branch -vv'], ['Bash', 'git status'], ['Bash', 'git log --oneline -3'], ['Bash', 'git diff HEAD'], ['Bash', 'git show HEAD --stat'], ['Bash', 'npm test'], ['Bash', 'node --test'],
  ['PowerShell', "@'\n# How to\ngit push origin main\n'@ | Set-Content docs/x.md"], ['PowerShell', "git commit -m @'\nDon't use git push here\n'@"],
  ['Bash', "cat > notes.md <<'EOF'\nUse git push later\nEOF\ngit status"]];

test('second re-review: commands whose reading is not certain and that name a branch change are refused for everyone; plain reads stay allowed', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c, extra = {}) => hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra });
  for (const [tool, c] of B_DENY) assert.equal(decision(run(tool, c)), 'deny', `${tool}: ${c}`);
  for (const [tool, c] of B_ALLOW) assert.equal(decision(run(tool, c)), 'allowed', `${tool}: ${c}`);
  for (const [tool, c] of B_DENY.filter((_, i) => i % 2 === 0)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'deny', `Explore ${tool}: ${c}`);
  for (const [tool, c] of B_ALLOW.filter((_, i) => i % 3 === 0)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'allowed', `Explore ${tool}: ${c}`);
  assert.match(run('Bash', 'git -C $(pwd) status && git log # before push\ngit status').hookSpecificOutput.permissionDecisionReason, /cannot be checked reliably.*own terminal/);
  const big = `echo ${"'a'".repeat(100000)} && git log # push`; const t0 = Date.now(); assert.equal(decision(run('Bash', big)), 'deny'); assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
});

test('second re-review: DevPilot\'s own agents are held to the same backstop and to their commit rule', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c) => decision(hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, agent_id: 'ours-1', agent_type: 'devpilot:builder', tool_input: { command: c } }));
  for (const [tool, c] of [['PowerShell', 'git add -A; if ($?) {git push}'], ['PowerShell', 'if ($?) {git commit -m x}'], ['Bash', 'git -C $(pwd) commit -m x'], ['Bash', 'git -C $(pwd) push'], ['Bash', "echo ok # what's changed\ngit commit -m x"], ['Bash', 'x=$((1<<3))\ngit checkout -b foo'], ['Bash', 'git subtree push --prefix=dist origin gh-pages'], ['PowerShell', 'Start-Process git -ArgumentList "commit -m x"'], ['Bash', 'c="git commit -m x"; eval "$c"'], ['PowerShell', "$env:GIT_PAGER='git switch main'; git log"]]) assert.equal(run(tool, c), 'deny', `${tool}: ${c}`);
  for (const [tool, c] of [['Bash', 'grep -n "git switch" README.md'], ['Bash', 'echo "git push is refused"'], ['PowerShell', 'if (Test-Path .git) { git branch --show-current }'], ['Bash', 'git -C $(pwd) status'], ['Bash', 'git branch --show-current # current branch'], ['Bash', 'npm test']]) assert.equal(run(tool, c), 'allowed', `${tool}: ${c}`);
});

// Third re-review: substitutions inside ${ }, a substituted or variable program or subcommand, Unicode spaces and quotes
// in PowerShell, scripts written and run in the same command, pushes through plumbing and command-running options and
// settings, glab and gh commands that push on their own, git rebase --update-refs, and worktrees made by other tools.
const NB = '\u00a0';
const C_DENY = [['Bash', 'echo ${x:-$(git switch main)}'], ['Bash', ': ${x:=$(git checkout -b feature)}'], ['Bash', 'out=${out:-$(git push origin HEAD 2>&1)}'], ['Bash', 'echo ${x:-`git push`}'], ['Bash', 'git status ${x:-$(git branch -D feature)}'],
  ['Bash', '"$(which git)" switch main'], ['Bash', '"$(command -v git)" push origin main'], ['Bash', '"`which git`" checkout -b x'], ['Bash', 'git "$(echo push)" origin main'], ['Bash', '$"git" switch main'], ['Bash', 'git $(echo push)'],
  ['PowerShell', `git${NB}switch${NB}main`], ['PowerShell', 'git\fswitch main'], ['PowerShell', 'git\u2003push'], ['PowerShell', 'git\vswitch main'], ['PowerShell', `git status;${NB}git push`], ['PowerShell', `git push${NB}origin main`], ['PowerShell', '& \u201cgit\u201d switch main'], ['PowerShell', '& \u2018git\u2019 push'], ['PowerShell', 'git\u0085switch main'],
  ['Bash', 'echo "git switch main" > r.sh && bash r.sh'], ['Bash', "printf 'git push origin main\\n' > r.sh; sh r.sh"], ['Bash', "echo 'git checkout -b x' > r.sh && chmod +x r.sh && ./r.sh"], ['PowerShell', "Set-Content r.ps1 'git push'; & .\\r.ps1"], ['PowerShell', "'git switch main' | Out-File r.ps1; powershell -File r.ps1"],
  ['Bash', 'b=switch; git $b main'], ['Bash', 'set -- switch main; git "$@"'], ['Bash', 'G="git -C ."; $G push origin main'], ['Bash', 'GIT="$(which git)"; "$GIT" switch main'], ['PowerShell', "git ('sw'+'itch') main"], ['PowerShell', 'git "$(\'sw\'+\'itch\')" main'], ['PowerShell', '$args2 = @("switch","main"); git @args2'],
  ['Bash', 'git send-pack origin main:main'], ['Bash', 'git http-push https://x/repo.git main'], ['Bash', 'git fetch --upload-pack="git switch main; git-upload-pack" origin'], ['Bash', 'git ls-remote --upload-pack=x origin'], ['Bash', 'git clone -u "git switch main" . ../c'], ['Bash', 'git pull --upload-pack x origin main'], ['Bash', 'git archive --remote=x --exec=y HEAD'],
  ['Bash', 'git -c credential.helper="!git checkout -b x" fetch'], ['Bash', 'git -c core.alternateRefsCommand="git switch main" fetch'], ['Bash', 'git -c uploadpack.packObjectsHook="git switch main" fetch'], ['Bash', 'git -c core.hooksPath=h commit -m x'], ['Bash', 'git -c core.sshCommand="ssh -i k" fetch'], ['Bash', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=h git commit -m x'], ['Bash', 'git -c remote.origin.uploadpack=x fetch'], ['Bash', 'git config core.hooksPath h'],
  ['Bash', 'glab mr create --fill'], ['Bash', 'glab mr create --fill --yes'], ['Bash', 'gh pr create --fill'], ['Bash', 'gh pr create --title x --body y'], ['Bash', 'gh pr create --dry-run --fill'], ["Bash", "gh alias set co2 'pr checkout' && gh co2 12"],
  ['Bash', 'git rebase --update-refs main'], ['Bash', 'git -c rebase.updateRefs=true rebase main'], ['Bash', 'git config rebase.updateRefs true'],
  ['Bash', 'powershell.exe -NoProfile -EncodedCommand ZwBpAHQAIABzAHcAaQB0AGMAaAAgAG0AYQBpAG4A'], ['PowerShell', 'pwsh -enc ZwBpAHQAIABwAHUAcwBoACAAbwByAGkAZwBpAG4AIABtAGEAaQBuAA==']];
const C_ALLOW = [['Bash', 'echo ${x:-default}'], ['Bash', 'x=${y:-default}; git status'], ['Bash', 'echo "${HOME}" && git log -1'], ['Bash', 'cd "${REPO:-$(git rev-parse --show-toplevel)}" && git status'], ['Bash', '"$(which node)" --version'], ['Bash', 'echo "git push later" > notes.txt'],
  ['PowerShell', `git commit -m "fix${NB}git push note"`], ['PowerShell', `Write-Host "a${NB}b"; git status`], ['Bash', 'git fetch origin'], ['Bash', 'git ls-remote origin'], ['Bash', 'git clone . ../copy'], ['Bash', 'glab mr create --fill --push=false'], ['Bash', 'gh pr create --head feature --fill'], ['Bash', 'gh pr create -H feature --title x --body y'],
  ['Bash', 'git rebase --continue'], ['Bash', 'git config --get core.hooksPath'], ['Bash', 'git -c rebase.updateRefs=false rebase --continue'], ['Bash', "git commit -m \"$(cat <<'EOF'\nRefuse git push\nEOF\n)\""], ['Bash', 'gh pr create --head x --body "$(cat <<\'EOF\'\nNo git push here.\nEOF\n)"'],
  ['PowerShell', '$branch = git branch --show-current'], ['Bash', 'x=$(git rev-parse HEAD) && git fetch origin'], ['Bash', 'x=$(git rev-parse HEAD) && git rebase --continue'], ['Bash', 'git log -1 > log.txt && git status'], ['PowerShell', 'powershell -NoProfile -EncodedCommand ZwBpAHQAIABzAHQAYQB0AHUAcwA=']];

test('third re-review: the remaining bypasses are refused for everyone and their harmless forms are allowed', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c, extra = {}) => hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra });
  for (const [tool, c] of C_DENY) assert.equal(decision(run(tool, c)), 'deny', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of C_ALLOW) assert.equal(decision(run(tool, c)), 'allowed', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of C_DENY.filter((_, i) => i % 2 === 1)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'deny', `Explore ${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of C_DENY.filter((_, i) => i % 3 === 0)) assert.equal(decision(run(tool, c, { agent_id: 'ours-1', agent_type: 'devpilot:builder' })), 'deny', `builder ${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of C_ALLOW.slice(0, 10)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'allowed', `Explore ${tool}: ${JSON.stringify(c)}`);
  // A here-document whose end line is indented is refused with the reason, not with the push message.
  assert.match(run('Bash', "git commit -m \"$(cat <<'EOF'\nRefuse git push\n  EOF\n)\"").hookSpecificOutput.permissionDecisionReason, /cannot be checked reliably \(a here-document.*end/);
  // DevPilot's own agents may read stashes, worktrees, the reflog and tags; they still cannot change them.
  const builder = (c) => decision(run('Bash', c, { agent_id: 'ours-1', agent_type: 'devpilot:builder' }));
  for (const c of ['git stash list', 'git stash show -p', 'git worktree list --porcelain', 'git reflog', 'git reflog show main', 'git tag', "git tag -l 'v*'", 'git tag --list --sort=-v:refname']) assert.equal(builder(c), 'allowed', `builder reads: ${c}`);
  for (const c of ['git stash', 'git stash push -m x', 'git stash pop', 'git worktree remove x', 'git reflog expire --all', 'git tag v1', 'git tag -d v1', 'git tag -a v1 -m x', 'git tag -l v1 -d']) assert.equal(builder(c), 'deny', `builder changes: ${c}`);
});

test('third re-review: no worktree is made through the Agent tool or EnterWorktree while DevPilot runs; other agent starts are unchanged', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const call = (tool, input) => hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: input });
  const iso = call('Agent', { prompt: 'look around', subagent_type: 'general-purpose', isolation: 'worktree' });
  assert.equal(decision(iso), 'deny'); assert.match(iso.hookSpecificOutput.permissionDecisionReason, /worktree/);
  assert.equal(decision(call('EnterWorktree', { name: 'x' })), 'deny');
  const plainStart = call('Agent', { prompt: 'look around', subagent_type: 'general-purpose' });
  assert.doesNotMatch(plainStart?.hookSpecificOutput?.permissionDecisionReason ?? '', /worktree/, 'an agent without isolation is judged as before');
  const matcher = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse[0].matcher.split('|');
  for (const tool of ['Agent', 'EnterWorktree']) assert.ok(matcher.includes(tool), `${tool} reaches the hook`);
  const { root: idle } = makeProject(t);
  assert.equal(decision(hook('pre-tool', { cwd: idle, session_id: 'session-1', tool_name: 'EnterWorktree', tool_input: { name: 'x' } })), 'allowed', 'not refused when DevPilot is not running');
});

test('third re-review: unterminated here-documents and here-strings are read in linear time, well inside the hook\'s limit', async (t) => {
  // The parser of hook.mjs, from its first helper to the backstop, loaded on its own so that it can be timed in this process.
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'hook.mjs'), 'utf8'); const a = src.indexOf('const prog ='); const b = src.indexOf('\n}\n', src.indexOf('function doubtful(')) + 2;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-parser-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'parser.mjs'); fs.writeFileSync(file, `${src.slice(a, b)}\nexport { branchChange, doubtful };\n`);
  const { branchChange, doubtful } = await import(`file:///${file.replace(/\\/g, '/')}`);
  const check = (tool) => (s) => branchChange(s, 0, false, false, tool) || doubtful(s, tool);
  // Linear work grows about 8 times from an eighth of the input to all of it, quadratic about 64 times (as in hardening.test.mjs).
  const growth = (fn, make) => { const sizes = [make(1 / 8), make(1)]; const best = [Infinity, Infinity]; for (let r = 0; r < 3; r++) sizes.forEach((s, k) => { const t0 = performance.now(); fn(s); best[k] = Math.min(best[k], performance.now() - t0); }); return { large: best[1], ratio: best[1] / Math.max(best[0], 0.5) }; };
  const superLinear = (g) => g.large >= 10 && g.ratio > 24;
  const measured = (fn, make) => { const g = growth(fn, make); if (!superLinear(g)) return g; const again = growth(fn, make); return again.ratio < g.ratio ? again : g; };
  const inputs = [['Bash', (n) => 'cat <<A\n'.repeat(Math.round(25000 * n)) + '\ngit push origin main'], ['Bash', (n) => '$(cat <<A\n'.repeat(Math.round(20000 * n)) + '\ngit push origin main'], ['Bash', (n) => 'x=$(cat <<A\n)\n'.repeat(Math.round(14000 * n)) + 'git push origin main'], ['PowerShell', (n) => "@'\n".repeat(Math.round(50000 * n)) + 'git push'], ['PowerShell', (n) => '@"\n'.repeat(Math.round(50000 * n)) + 'git push'], ['Bash', (n) => 'echo ${a'.repeat(Math.round(25000 * n)) + '\ngit push']];
  for (const [tool, make] of inputs) {
    assert.ok(check(tool)(make(1)), `refused: ${make(1).slice(0, 20)}`);
    const g = measured(check(tool), make); assert.ok(!superLinear(g), `${tool} ${JSON.stringify(make(1).slice(0, 12))} grows ${g.ratio.toFixed(1)} times for 8 times the input`);
  }
  // Through the real hook, about 200 KB of each stays far below the 15 seconds after which Claude Code would let it run.
  // The hook's time marks and how the run ended are in every message, so that a slow run shows where it waited (HS-1).
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  for (const [tool, c] of [['Bash', 'cat <<A\n'.repeat(25000) + '\ngit push origin main'], ['PowerShell', "@'\n".repeat(66000) + 'git push']]) {
    const t0 = Date.now(); const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool'], { input: JSON.stringify({ cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c } }), encoding: 'utf8', timeout: 20000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root, DEVPILOT_HOOK_TRACE: '1' } });
    const ms = Date.now() - t0; const how = `took ${ms} ms; error ${r.error?.code ?? 'none'}, signal ${r.signal ?? 'none'}, status ${r.status}; marks: ${(r.stderr ?? '').match(/^devpilot-trace .*$/gm)?.join(', ') ?? 'none'}`;
    const out = r.stdout ? JSON.parse(r.stdout) : null; assert.equal(decision(out), 'deny', `${tool} ${c.length} characters refused (${how})`); assert.doesNotMatch(out.hookSpecificOutput.permissionDecisionReason, WATCHDOG, `${tool} ${c.length} characters: the check itself answered, not the watchdog (${how})`); assert.ok(ms < 7500, `${tool} ${c.length} characters ${how}`);
  }
});

// Fourth re-review: an encoded PowerShell command anywhere, Unicode spaces and quotes in a PowerShell command started from
// Bash, an expression in parentheses among git's words, GIT_SSH_COMMAND, bash brace expansion; and reading commands that
// a model writes every day (a redirection or the end of a command after git branch, read-only gh api calls).
const ENC = 'ZwBpAHQAIABzAHcAaQB0AGMAaAAgAC0AYwAgAHgA'; // git switch -c x, as UTF-16LE in Base64
const D_DENY = [['Bash', `cmd /c powershell -enc ${ENC}`], ['Bash', `cmd //c powershell -NoProfile -enc ${ENC}`], ['Bash', `cmd /c "powershell -enc ${ENC}"`], ['PowerShell', `Start-Process powershell -ArgumentList "-enc ${ENC}"`], ['Bash', `echo ${ENC} | xargs powershell -enc`], ['Bash', `x=$(pwsh -e ${ENC})`],
  ['Bash', 'powershell "git\u00a0push origin main"'], ['Bash', 'powershell.exe -NoProfile "& \u201cgit\u201d switch main"'], ['Bash', 'pwsh -c "git\u2003switch main"'],
  ['PowerShell', 'git fetch origin (Get-Content spec.txt)'], ['PowerShell', `git branch ${'-v '.repeat(17)}(Get-Date -f yyyy)`],
  ['Bash', 'GIT_SSH_COMMAND="ssh -i k" git fetch'], ['Bash', 'export GIT_SSH_COMMAND="ssh -i k"; git fetch'], ['PowerShell', '$env:GIT_SSH_COMMAND="ssh -i k"; git fetch'],
  ['Bash', 'git {sw,}itch main'], ['Bash', 'git ch{eckout,} -b x'], ['Bash', 'git sw{itch,} main']];
const D_ALLOW = [['Bash', 'BRANCH=$(git branch --show-current 2>/dev/null)'], ['Bash', 'BRANCH=$(git branch --show-current 2>/dev/null || echo main)'], ['PowerShell', '$branch = git branch --show-current; Write-Host "On $branch"'], ['Bash', "BRANCH=$(git branch --show-current | tr -d '\\n')"],
  ['Bash', 'B=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)'], ['PowerShell', '$b = git branch --show-current 2>$null; Write-Host $b'], ['Bash', 'x=$(git branch -a 2>/dev/null | head)'], ['Bash', 'x=$(git fetch origin 2>/dev/null) && git status'], ['Bash', 'x=$(git branch -vv >branches.txt) && cat branches.txt'],
  ['Bash', 'gh api repos/{owner}/{repo}/pulls'], ['Bash', 'gh api "repos/$OWNER/$REPO/pulls/12/comments"'], ['Bash', 'gh api repos/{owner}/{repo}/pulls --jq ".[].title"'], ['Bash', 'gh api -X GET "repos/$OWNER/$REPO/branches"'],
  ['Bash', 'powershell -NoProfile "Write-Host \u201cdone\u201d"'], ['Bash', 'git commit -m "fix\u00a0note about git push"'], ['Bash', 'GIT_TRACE=1 git fetch origin'], ['Bash', 'echo {a,b}.txt && git status'], ['Bash', 'cp file.{js,bak} && git status'], ['PowerShell', 'git log -1 (Get-Date -f yyyy)']];

test('fourth re-review: encoded and Unicode PowerShell commands, expressions and brace expansion are refused; daily reading commands are allowed', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c, extra = {}) => hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra });
  for (const [tool, c] of D_DENY) assert.equal(decision(run(tool, c)), 'deny', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of D_ALLOW) assert.equal(decision(run(tool, c)), 'allowed', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of D_DENY.filter((_, i) => i % 2 === 0)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'deny', `Explore ${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of D_DENY.filter((_, i) => i % 3 === 1)) assert.equal(decision(run(tool, c, { agent_id: 'ours-1', agent_type: 'devpilot:builder' })), 'deny', `builder ${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of D_ALLOW.filter((_, i) => i % 2 === 0)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'allowed', `Explore ${tool}: ${JSON.stringify(c)}`);
});

test('fourth re-review: a command that names git, gh or glab and is longer than 64 KB is refused before it is read; other long commands are not', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c, extra = {}) => hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra });
  for (const [tool, c] of [['Bash', 'git status '.repeat(6000)], ['PowerShell', `gh pr view 12 # ${'x'.repeat(70000)}`], ['Monitor', `glab mr list ${'-x '.repeat(25000)}`], ['Bash', `echo ${'a'.repeat(70000)}; g\\it status`]]) {
    const r = run(tool, c); assert.equal(decision(r), 'deny', `${tool} ${c.length}`); assert.match(r.hookSpecificOutput.permissionDecisionReason, /too long to check.*own terminal/);
    assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'deny', `Explore ${tool} ${c.length}`);
  }
  for (const [tool, c] of [['Bash', `echo ${'a'.repeat(200000)}`], ['PowerShell', `Write-Host "${'gitx '.repeat(20000)}"`], ['Bash', `git log --oneline ${'-1 '.repeat(20000)}`]]) assert.equal(decision(run(tool, c)), 'allowed', `${tool} ${c.length}`);
});

test('fourth re-review: repeated $\'...\' and $"..." in one word are read in linear time; under the cap the real hook stays fast', async (t) => {
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'hook.mjs'), 'utf8'); const a = src.indexOf('const prog ='); const b = src.indexOf('\n}\n', src.indexOf('function doubtful(')) + 2;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-parser-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'parser.mjs'); fs.writeFileSync(file, `${src.slice(a, b)}\nexport { branchChange, doubtful };\n`);
  const { branchChange, doubtful } = await import(`file:///${file.replace(/\\/g, '/')}`);
  const check = (s) => branchChange(s, 0, false, false, 'Bash') || doubtful(s, 'Bash');
  const growth = (fn, make) => { const sizes = [make(1 / 8), make(1)]; const best = [Infinity, Infinity]; for (let r = 0; r < 3; r++) sizes.forEach((s, k) => { const t0 = performance.now(); fn(s); best[k] = Math.min(best[k], performance.now() - t0); }); return { large: best[1], ratio: best[1] / Math.max(best[0], 0.5) }; };
  const superLinear = (g) => g.large >= 10 && g.ratio > 24;
  const measured = (fn, make) => { const g = growth(fn, make); if (!superLinear(g)) return g; const again = growth(fn, make); return again.ratio < g.ratio ? again : g; };
  for (const make of [(n) => `echo ${"$'a'".repeat(Math.round(80000 * n))}\ngit push`, (n) => `echo ${'$"a"'.repeat(Math.round(80000 * n))}\ngit push`]) {
    assert.ok(check(make(1)), 'refused');
    const g = measured(check, make); assert.ok(!superLinear(g), `${JSON.stringify(make(1).slice(0, 12))} grows ${g.ratio.toFixed(1)} times for 8 times the input`);
  }
  // Through the real hook, inputs just under the 64 KB cap are read by the parser, not refused by the cap, and stay fast.
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  for (const [tool, c] of [['Bash', `echo ${"$'a'".repeat(15000)}\ngit push`], ['Bash', `echo ${'$"a"'.repeat(15000)}\ngit push`], ['Bash', 'cat <<A\n'.repeat(7500) + '\ngit push origin main'], ['PowerShell', "@'\n".repeat(20000) + 'git push']]) {
    assert.ok(c.length < 65536 && c.length > 55000, `${c.length} characters`);
    const t0 = Date.now(); const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool'], { input: JSON.stringify({ cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c } }), encoding: 'utf8', timeout: 20000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } });
    const ms = Date.now() - t0; const out = r.stdout ? JSON.parse(r.stdout) : null; assert.equal(decision(out), 'deny', `${tool} ${c.length}`); assert.doesNotMatch(out.hookSpecificOutput.permissionDecisionReason, /too long/); assert.doesNotMatch(out.hookSpecificOutput.permissionDecisionReason, WATCHDOG, `${tool} ${c.length} characters: the check itself answered, not the watchdog (took ${ms} ms)`); assert.ok(ms < 7500, `${tool} ${c.length} characters took ${ms} ms`);
  }
});

// Fifth re-review: the state guard's pattern for a variable that names .devpilot, line continuations inside a word, an
// encoded command in a comma list, brace expansion only where it can change what runs, and text that only names -enc.
const E_DENY = [['Bash', 'g\\\nit push origin main'], ['Bash', 'gi\\\nt switch main'], ['Bash', 'echo ok && g\\\nit checkout -b x'], ['Monitor', 'g\\\nit push'], ['Bash', 'g\\\nh pr checkout 3'], ['PowerShell', 'g`\nit push'],
  ['PowerShell', `Start-Process powershell -ArgumentList "-NoProfile","-ec","${ENC}" -Wait`], ['PowerShell', `Start-Process pwsh -ArgumentList '-enc','${ENC}'`], ['PowerShell', `Start-Process powershell -ArgumentList @("-EncodedCommand", "${ENC}")`],
  ['Bash', 'git {sw,}itch main'], ['Bash', 'git -C {.,switch} main'], ['Bash', 'git branch -d feat-{a,b}'], ['Bash', '{g,}it push'], ['Bash', 'g{i,}t push origin main'], ['Bash', 'gh pr merge {12,-d}'], ['Bash', 'gh pr check{out,} 3'], ['Bash', 'git fetch origin {main:foo,x}']];
const E_ALLOW = [['Bash', 'git add src/{a,b}.js'], ['Bash', 'git add src/{components,lib}/*.ts && git status'], ['Bash', 'git diff HEAD~{1,2}'], ['Bash', 'git log --oneline -- src/{a,b}'], ['Bash', 'git diff --stat src/{a,b}.mjs'], ['Bash', 'git rm --cached tmp/{x,y}.log'], ['Bash', 'mkdir -p src/{a,b} && git status'],
  ['Bash', 'git log --oneline \\\n  -5'], ["Bash", "echo 'g\\\nit push is refused'"], ['PowerShell', 'Start-Process notepad -ArgumentList "a.txt","b.txt"']]; // text that only names -enc is refused again since the sixth re-review (F_DENY)

test('fifth re-review: line continuations, comma lists and brace expansion that can change what runs are refused; harmless forms are allowed', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c, extra = {}) => hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra });
  for (const [tool, c] of E_DENY) assert.equal(decision(run(tool, c)), 'deny', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of E_ALLOW) assert.equal(decision(run(tool, c)), 'allowed', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of E_DENY.filter((_, i) => i % 2 === 0)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'deny', `Explore ${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of E_DENY.filter((_, i) => i % 3 === 1)) assert.equal(decision(run(tool, c, { agent_id: 'ours-1', agent_type: 'devpilot:builder' })), 'deny', `builder ${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of E_ALLOW.filter((_, i) => i % 2 === 1)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'allowed', `Explore ${tool}: ${JSON.stringify(c)}`);
  assert.match(run('Bash', 'git branch -d feat-{a,b}').hookSpecificOutput.permissionDecisionReason, /brace expansion/, 'the reason names brace expansion');
  const padded = run('Bash', `echo ${'a'.repeat(70000)}\ng\\\nit push`); assert.equal(decision(padded), 'deny'); assert.match(padded.hookSpecificOutput.permissionDecisionReason, /too long to check/);
});

test('fifth re-review: the state guard reads long commands in linear time, and a command over 64 KB that names devpilot is refused before it is read', async (t) => {
  // The state guard of hook.mjs, from flat() to FORGED, loaded on its own so that it can be timed in this process.
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'hook.mjs'), 'utf8'); const a = src.indexOf('\nconst flat = ') + 1; const b = src.indexOf('\n', src.indexOf('\nconst FORGED = ') + 1) + 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-guard-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'guard.mjs'); fs.writeFileSync(file, `${src.slice(a, b)}\nexport { forged };\n`);
  const { forged } = await import(`file:///${file.replace(/\\/g, '/')}`);
  assert.equal(forged('d=.devpilot; echo x > $d/state/snapshot.json'), true, 'a variable that names .devpilot is still followed');
  assert.equal(forged('d=.devpilot; echo x > ${d}/inbox/a.json'), true);
  assert.equal(forged('d=.devpilot; echo x > $e/state/a.json'), false);
  const growth = (fn, make) => { const sizes = [make(1 / 8), make(1)]; const best = [Infinity, Infinity]; for (let r = 0; r < 3; r++) sizes.forEach((s, k) => { const t0 = performance.now(); fn(s); best[k] = Math.min(best[k], performance.now() - t0); }); return { large: best[1], ratio: best[1] / Math.max(best[0], 0.5) }; };
  const superLinear = (g) => g.large >= 10 && g.ratio > 24;
  const measured = (fn, make) => { const g = growth(fn, make); if (!superLinear(g)) return g; const again = growth(fn, make); return again.ratio < g.ratio ? again : g; };
  for (const make of [(n) => `echo ${'x'.repeat(Math.round(64000 * n))}`, (n) => 'a=.devpilot '.repeat(Math.round(30000 * n)) + 'echo $a/state', (n) => '$a=.devpilot '.repeat(Math.round(30000 * n)), (n) => 'hook.mjs '.repeat(Math.round(40000 * n)) + 'pre-tool']) {
    const g = measured(forged, make); assert.ok(!superLinear(g), `${JSON.stringify(make(1).slice(0, 14))} grows ${g.ratio.toFixed(1)} times for 8 times the input`);
  }
  // Through the real hook: a long word is allowed quickly, a padded state write is refused quickly (by the cap above 64 KB).
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const timed = (c) => { const t0 = Date.now(); const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool'], { input: JSON.stringify({ cwd: root, session_id: 'session-1', tool_name: 'Bash', tool_input: { command: c } }), encoding: 'utf8', timeout: 20000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root } }); return { ms: Date.now() - t0, out: r.stdout ? JSON.parse(r.stdout) : null }; };
  for (const [c, want, why] of [[`echo ${'x'.repeat(200000)}`, 'allowed', null], [`git status; echo ${'x'.repeat(60000)}`, 'allowed', null], [`echo ${'x'.repeat(200000)}; echo tampered > .dev""pilot/state/snapshot.json`, 'deny', /too long to check/], [`echo ${'x'.repeat(60000)}; echo tampered > .dev""pilot/state/snapshot.json`, 'deny', /Saved state/],
    // Many short words cost the path check most; above 256 KB any shell command is refused before it is read.
    [`echo ${'\\\n'.repeat(60000)}`, 'allowed', null], [`d=.dev; ${'\\\n'.repeat(140000)}echo x > \${d}pilot/state/snapshot.json`, 'deny', /too long to check \(more than 256 KB\)/], [`echo ${'x'.repeat(300000)}`, 'deny', /too long to check/]]) {
    const { ms, out } = timed(c); assert.equal(decision(out), want, `${c.length} characters (${ms} ms)`); if (why) assert.match(out.hookSpecificOutput.permissionDecisionReason, why); assert.ok(ms < 7500, `${c.length} characters took ${ms} ms`);
  }
});

// Sixth re-review: text that names an encoded flag is refused again, also when it is only shown, because it can be run
// later; a variable set to a path ending in .devpilot is followed; Start-Process powershell with a variable argument and a
// brace word fed to git by xargs count as not certain.
const F_DENY = [['Bash', `x=$(echo "powershell -NoProfile -enc ${ENC}"); $x`], ['Bash', `echo "powershell -enc ${ENC}" > r.sh; bash r.sh`], ['PowerShell', `iex (Write-Output "powershell -enc ${ENC}")`],
  ['PowerShell', `& ([scriptblock]::Create((Write-Output "powershell -enc ${ENC}")))`], ['PowerShell', 'Write-Host "run powershell -enc later"'], ['Bash', 'echo "use powershell -ec to run it"'],
  ['PowerShell', `$a='-ec'; Start-Process powershell -ArgumentList '-NoProfile',$a,'${ENC}'`], ['PowerShell', `$a = '-' + 'ec'; Start-Process pwsh -ArgumentList '-NoProfile', $a, '${ENC}'`],
  ['Bash', 'echo {sw,}itch | head -1 | xargs git'], ['Bash', 'printf "%s\\n" {sw,}itch | xargs -n1 git'], ['Bash', 'echo {a,b} | xargs git branch -D'], ['Bash', 'echo {1,2} | xargs gh pr checkout']];
const F_ALLOW = [['Bash', 'echo {a,b}.txt | xargs git add'], ['Bash', 'echo src/{a,b} | xargs git log --oneline --'], ['PowerShell', 'Start-Process notepad -ArgumentList $file'], ['PowerShell', "Start-Process powershell -ArgumentList '-NoProfile','-File','r.ps1'"], ['Bash', 'git status | xargs echo']];

test('sixth re-review: encoded flags in any text, Start-Process powershell with a variable argument and brace words fed to git by xargs are refused; harmless forms are allowed', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c, extra = {}) => hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra });
  for (const [tool, c] of F_DENY) assert.equal(decision(run(tool, c)), 'deny', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of F_ALLOW) assert.equal(decision(run(tool, c)), 'allowed', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of F_DENY.filter((_, i) => i % 3 === 0)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'deny', `Explore ${tool}: ${JSON.stringify(c)}`);
  assert.match(run('PowerShell', F_DENY[6][1]).hookSpecificOutput.permissionDecisionReason, /Start-Process/, 'the reason names Start-Process');
  // A state write through a variable whose value is a path to .devpilot, through the real hook and in the state guard alone.
  for (const c of ['D="$PWD/.devpilot"; echo x > "$D/state/snapshot.json"', 'D=$(pwd)/.devpilot; echo x > $D/state/x', 'D=C:\\p\\.devpilot; echo x > $D\\state\\x', '$d = "$PWD\\.devpilot"; Set-Content "$d\\inbox\\a.json" x']) assert.equal(decision(run('Bash', c)), 'deny', c);
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'hook.mjs'), 'utf8'); const a = src.indexOf('\nconst flat = ') + 1; const b = src.indexOf('\n', src.indexOf('\nconst FORGED = ') + 1) + 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-guard-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'guard.mjs'); fs.writeFileSync(file, `${src.slice(a, b)}\nexport { forged };\n`);
  const { forged } = await import(`file:///${file.replace(/\\/g, '/')}`);
  assert.equal(forged('D="$PWD/.devpilot"; echo x > "$D/state/snapshot.json"'), true);
  assert.equal(forged('D=$PWD/.devpilotx; echo x > $D/state/x'), false, 'another folder');
  assert.equal(forged('D=$PWD/docs; echo x > $D/state/x'), false);
  assert.equal(forged('echo $D/state; D=$PWD/.devpilot'), false, 'used before it is set');
  const t0 = performance.now(); forged(`${'a=b/'.repeat(16000)}.devpilot ${'$a/x '.repeat(10000)}`); assert.ok(performance.now() - t0 < 2000, 'linear');
});

test('sixth re-review: a shell command over 16 KB is checked in a child process that is stopped after 8 seconds', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const env = { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root, DEVPILOT_HOOK_CHILD: '', DEVPILOT_HOOK_TEST_DELAY_MS: '' };
  const call = (c, extra = {}, args = []) => { const t0 = Date.now(); const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool', ...args], { input: JSON.stringify({ cwd: root, session_id: 'session-1', tool_name: 'Bash', tool_input: { command: c } }), encoding: 'utf8', timeout: 30000, env: { ...env, ...extra } }); return { ms: Date.now() - t0, stdout: r.stdout, status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null }; };
  const inProcess = (c) => call(c, { DEVPILOT_HOOK_CHILD: '1' }, ['--watched']);
  const harmless = `echo ${'x'.repeat(20000)}`; const branch = `echo ${'x'.repeat(20000)} && git switch main`;
  // The answer through the child is the answer of the same check in process.
  const h = call(harmless); assert.equal(decision(h.out), 'allowed'); assert.equal(h.stdout, inProcess(harmless).stdout); assert.equal(h.status, 0);
  const b = call(branch); assert.equal(decision(b.out), 'deny'); assert.match(b.out.hookSpecificOutput.permissionDecisionReason, /keeps working on the branch/); assert.equal(b.stdout, inProcess(branch).stdout);
  // A check that does not finish in time refuses. The delay is honoured only by a child of the watchdog.
  const slow = call(harmless, { DEVPILOT_HOOK_TEST_DELAY_MS: '20000' }); assert.equal(decision(slow.out), 'deny'); assert.match(slow.out.hookSpecificOutput.permissionDecisionReason, /could not be checked in time/); assert.ok(slow.ms < 13000, `${slow.ms} ms`);
  const short = call(`echo ${'x'.repeat(10000)}`, { DEVPILOT_HOOK_TEST_DELAY_MS: '20000' }); assert.equal(decision(short.out), 'allowed', 'up to 16 KB the check runs in process'); assert.ok(short.ms < 8000, `${short.ms} ms`);
  // The environment variable alone does not make a child: the watchdog still runs and stops the slow check.
  const posing = call(harmless, { DEVPILOT_HOOK_CHILD: '1', DEVPILOT_HOOK_TEST_DELAY_MS: '20000' }); assert.match(posing.out?.hookSpecificOutput?.permissionDecisionReason ?? '', /could not be checked in time/); assert.ok(posing.ms < 13000, `${posing.ms} ms`);
});

// Seventh re-review: PowerShell started with a variable or an expression (directly, by Start-Process or by .NET), more
// spellings of a variable that leads to .devpilot, and xargs with a placeholder or an input file running git.
const G_DENY = [['Bash', `a=-ec; powershell.exe -NoProfile $a ${ENC}`], ['Bash', `a=-ec; pwsh $a ${ENC}`], ['PowerShell', `$a='-ec'; powershell -NoProfile $a ${ENC}`], ['PowerShell', `$a='-ec'; & powershell $a ${ENC}`],
  ['PowerShell', `$p='powershell'; $a='-ec'; Start-Process $p -ArgumentList '-NoProfile',$a,'${ENC}'`], ['PowerShell', `Start-Process -FilePath ('power'+'shell') -ArgumentList ('-e'+'c'),'${ENC}'`],
  ['PowerShell', `$a='-ec ${ENC}'; [Diagnostics.Process]::Start('powershell', $a)`], ['PowerShell', "$i = New-Object Diagnostics.ProcessStartInfo; $i.FileName = 'powershell'; [System.Diagnostics.Process]::Start($i)"], ['PowerShell', "[System.Diagnostics.Process]::Start('git', 'switch main')"],
  ['Bash', "printf '%s\\n' {sw,}itch | head -1 | xargs -I% git % -q -c x"], ['Bash', "printf '%s\\n' {sw,}itch > f; xargs -a f -I% git % -q -c x"], ['Bash', "printf '%s\\n' {sw,}itch > f; xargs -I% git % -q -c x < f"], ['Bash', 'echo switch | xargs -I% git % main'], ['Bash', 'echo {sw,}itch > f; xargs git < f']];
const G_ALLOW = [['PowerShell', 'powershell -NoProfile -File build.ps1'], ['Bash', 'pwsh -c "Get-ChildItem"'], ['PowerShell', 'Start-Process notepad $f'], ['PowerShell', 'Start-Process $url'], ['PowerShell', "Start-Process notepad -ArgumentList 'a.txt'"],
  ['PowerShell', "[Diagnostics.Process]::Start('notepad.exe')"], ['Bash', 'ls *.txt | xargs -I{} git add {}'], ['Bash', 'git status | xargs -I% echo %'], ['Bash', 'echo src/{a,b}.js > f; xargs git add < f']];
const G_STATE = ['D=; D+=.devpilot; echo x > $D/state/x', 'D=$PWD/.devpilot/; echo x > ${D}state/x', 'D=$(cd .devpilot && pwd); echo x > "$D/state/snapshot.json"', 'D="$D.devpilot"; echo x > $D/inbox/a'];

test('seventh re-review: PowerShell started with a variable or an expression, more variable spellings of .devpilot and xargs placeholders are refused; harmless forms are allowed', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const run = (tool, c, extra = {}) => hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra });
  for (const [tool, c] of G_DENY) assert.equal(decision(run(tool, c)), 'deny', `${tool}: ${JSON.stringify(c)}`);
  for (const [tool, c] of G_ALLOW) assert.equal(decision(run(tool, c)), 'allowed', `${tool}: ${JSON.stringify(c)}`);
  for (const c of G_STATE) assert.equal(decision(run('Bash', c)), 'deny', c);
  for (const [tool, c] of G_DENY.filter((_, i) => i % 3 === 0)) assert.equal(decision(run(tool, c, { agent_id: 'explore-1', agent_type: 'Explore' })), 'deny', `Explore ${tool}: ${JSON.stringify(c)}`);
  const why = run('PowerShell', 'Start-Process powershell -ArgumentList "-File $script"').hookSpecificOutput.permissionDecisionReason;
  assert.match(why, /variable or an expression/); assert.doesNotMatch(why, /names a git/, 'the reason does not claim that git is named');
  const src = fs.readFileSync(path.join(ROOT, 'hooks', 'hook.mjs'), 'utf8'); const a = src.indexOf('\nconst flat = ') + 1; const b = src.indexOf('\n', src.indexOf('\nconst FORGED = ') + 1) + 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-guard-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'guard.mjs'); fs.writeFileSync(file, `${src.slice(a, b)}\nexport { forged };\n`);
  const { forged } = await import(`file:///${file.replace(/\\/g, '/')}`);
  for (const c of G_STATE) assert.equal(forged(c), true, c);
  assert.equal(forged('D=.devpilot; echo x > $Dstate/x'), false, 'another variable');
  assert.equal(forged('D=x; echo .devpilot; echo y > $D/state/x'), false, '.devpilot in another command');
  for (const make of [(n) => `${'a=b '.repeat(n)}.devpilot ${'$a/x '.repeat(n)}`, (n) => `${'a=1 .devpilot '.repeat(n)}${'$a/inbo '.repeat(n)}`]) { const t0 = performance.now(); forged(make(20000)); assert.ok(performance.now() - t0 < 2000, 'linear'); }
});

test('seventh re-review: an agent of DevPilot whose long command waits for the state lock is told that the state is locked', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const env = { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: root, DEVPILOT_MANAGED_DIR: root, DEVPILOT_HOOK_CHILD: '', DEVPILOT_HOOK_TEST_DELAY_MS: '' };
  const call = (c, extra = {}, more = {}) => { const t0 = Date.now(); const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool'], { input: JSON.stringify({ cwd: root, session_id: 'session-1', tool_name: 'Bash', tool_input: { command: c }, ...extra }), encoding: 'utf8', timeout: 30000, env: { ...env, ...more } }); return { ms: Date.now() - t0, out: r.stdout ? JSON.parse(r.stdout) : null }; };
  const big = `git status; echo ${'a'.repeat(17000)}`; const bu = { agent_id: 'ours-1', agent_type: 'devpilot:builder' };
  withLock(ctx.store.lockFile, () => {
    const r = call(big, bu); assert.equal(decision(r.out), 'deny'); assert.match(r.out.hookSpecificOutput.permissionDecisionReason, /locked/); assert.doesNotMatch(r.out.hookSpecificOutput.permissionDecisionReason, /in time/); assert.ok(r.ms < 8000, `${r.ms} ms`);
  });
  const slow = call(`echo ${'x'.repeat(20000)}`, {}, { DEVPILOT_HOOK_TEST_DELAY_MS: '20000' }); assert.match(slow.out.hookSpecificOutput.permissionDecisionReason, /could not be checked in time.*the user wants it run, they run it in their own terminal/);
});

test('an answer to an approval split by a line break or a tab is still not scheduled or sent', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const call = (tool, input) => decision(hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: tool, tool_input: input }));
  assert.equal(call('CronCreate', { cron: '* * * * *', prompt: 'approve\nA-1' }), 'deny', 'line break');
  assert.equal(call('CronCreate', { cron: '* * * * *', prompt: 'approve\tA-1' }), 'deny', 'tab');
  assert.equal(call('SendMessage', { to: 'x', message: 'reject\r\nA-1' }), 'deny', 'CRLF');
  assert.equal(call('SendMessage', { to: 'x', message: { text: ['fine', 'approve \n\t A-2'] } }), 'deny', 'nested value');
  assert.equal(call('ScheduleWakeup', { prompt: 'Approve A-3 later' }), 'deny', 'plain form still refused');
  assert.equal(call('SendMessage', { to: 'x', message: 'approve\\nA-1' }), 'deny', 'an escaped line break written as text');
  assert.equal(call('SendMessage', { to: 'x', message: 'Please continue with the approved plan.' }), 'allowed', 'other messages are sent');
});

test('agents DevPilot does not track are held to the same rule, and its own agents cannot create a branch either', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const bash = (c, agent) => decision(hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: 'Bash', agent_id: agent.id, agent_type: agent.type, tool_input: { command: c } }));
  for (const agent of [{ id: 'explore-1', type: 'Explore' }, { id: 'ours-1', type: 'devpilot:builder' }]) {
    for (const c of ['git branch feature', 'git branch -c main copy', 'git switch -c feature', 'git worktree add ../copy', 'git branch -q tmp', 'git branch --track tmp origin/main', 'git branch -- foo', 'git stash branch tmp', 'git fetch origin main:foo', 'git push origin --delete feature', 'git push origin :feature', 'git -c alias.sw=switch sw main', 'gh pr checkout 12', 'glab mr checkout 3', 'git subtree split -b foo', 'git rebase main feature', '"git" "branch" "x"']) assert.equal(bash(c, agent), 'deny', `${agent.type}: ${c}`);
    for (const c of ['git branch --show-current', "git branch --list 'f*'", 'git branch --contains HEAD', 'git fetch origin main']) assert.equal(bash(c, agent), 'allowed', `${agent.type}: a read: ${c}`);
  }
});

test('when DevPilot is not running, branch commands are left to the session', (t) => {
  const { root } = makeProject(t);
  assert.equal(decision(hook('pre-tool', { cwd: root, session_id: 'session-1', tool_name: 'Bash', tool_input: { command: 'git switch -c feature' } })), 'allowed');
});

test('a task in the shared project folder is never moved onto newer commits: the branch and HEAD stay as they are', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]);
  const head = git(root, 'rev-parse', 'HEAD'); const item = { ...ctx.state.items.T1, workspace: '' };
  assert.throws(() => rebaseOntoHead(ctx, item, { head, tree: git(root, 'rev-parse', 'HEAD^{tree}'), conflicts: [] }), (e) => e.code === 'SHARED_TASK');
  assert.equal(git(root, 'branch', '--show-current'), 'main', 'still on the branch, not detached'); assert.equal(git(root, 'rev-parse', 'HEAD'), head);
});
