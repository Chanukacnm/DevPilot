// DP-004a: a path argument that names a folder or file called "claude" is not a run of Claude Code, while every real run,
// and every mention of a session flag in quotes, is still refused. The harmless cases were refused before the correction.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeProject, start, task } from './helpers.mjs';
import { startsSession } from '../src/lib/guard.mjs';

const ROOT = path.resolve('.');
const hook = (input) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks/hook.mjs'), 'pre-tool'], { input: JSON.stringify(input), encoding: 'utf8', timeout: 60000, env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: input.cwd, DEVPILOT_MANAGED_DIR: input.cwd } });
  assert.equal(r.status, 0, r.stderr); const o = r.stdout ? JSON.parse(r.stdout) : null; return o?.hookSpecificOutput?.permissionDecision ?? 'allowed';
};
// A synthetic temporary folder named claude, as Windows and Git Bash write it.
const W = 'C:\\Users\\u\\AppData\\Local\\Temp\\claude'; const F = '/c/Users/u/AppData/Local/Temp/claude';
const HARMLESS = [
  `cp ${F}/s/1/scratchpad/a.txt ${F}/s/1/scratchpad/b.txt`, `cp "${W}\\s\\1\\scratchpad\\a.txt" "${W}\\s\\1\\scratchpad\\b.txt"`, 'cat .claude/settings.json', 'cp claude claude.bak',
  `ls ${F} -r`, `cp ${F} /d/bak -r`, `cp "${F}" /d/bak -rp`, `cp ${F}/s/a.txt ${F} -p`, `du ${F} -c`, `chmod ${F} -R`, 'ls ~/.local/share/claude -r',
  `Get-ChildItem ${W} -r`, `gci ${W} -r -Filter *.txt`, `Remove-Item ${W} -r -Force`, `Copy-Item ${W} D:\\bak -r`, `Copy-Item ${W}\\claude.exe D:\\bak -r`,
  // Several parts that only read or list.
  `ls ${F} -r; du ${F} -c`, `gci ${W} -r; Get-Content ${W}\\a.txt -Tail 5`,
];
const CONTROLS = ['claude -p x', 'C:/x/claude.exe -p x', 'npx claude -p x', 'echo x | claude', `${F}/s/claude -p x`, `${W}\\s\\claude -p x`, `"${W}\\claude.exe" -p x`, `& "${W}\\claude.exe" -p x`, 'cl""aude -p', 'claude', 'claude --resume',
  'sh -c "claude -p x"', 'Start-Process claude -ArgumentList "-p x"', 'npx @anthropic-ai/claude-code -p x', `cd ${F} && ./claude -p x`, `pkexec ${F}/claude -p x`, `strace ${F}/claude -p x`,
  `python -c "import os; os.system('${F}/claude -p x')"`, `echo "${F}/claude -p x" | sh`, `ls ${F}; ${F}/claude -p x`];
// A file program next to a real run, a substitution, a redirection or a comment, and a quoted mention, stay refused.
const NEAR = ['ls "$( claude -p )"', 'ls `claude -p`', 'ls x -r && claude -p', 'cp a b; claude --resume', 'ls x | claude', 'ls <(claude -p)', 'cp "a; claude -p" b', 'gci x -r | % { claude -p }',
  'ls "claude -p"', "cat 'claude --resume'", 'cat notes # claude -p', `ls ${F} -r\n${F}/claude -p`, 'cp x y & claude -p x', 'type claude -p > out', 'rm -rf x $(claude -p)', 'cat x | sh -c "claude -p"',
  'cp claude -p x && "claude" -p', 'xargs claude -p', 'find . -exec claude -p {} ;', 'grep -r "claude -p" docs', 'git commit -m "do not run claude -p here"', `cp ${F} /d -r ;claude -c`, 'Copy-Item x y -r; & "C:\\x\\claude.exe" -p',
  // A program name redefined or replaced in the same command (W4-1): a carriage return, alias, hash, a copied, linked or own program, Set-Alias.
  'ls .\rclaude -p x', 'shopt -s expand_aliases\nalias ls=env\nls claude -p x', 'hash -p /usr/bin/env ls; ls claude -p x', 'cp /usr/bin/env ./touch && ./touch claude -p x', 'Set-Alias touch Start-Process; touch claude -p',
  './ls claude -p x', 'ln -s /usr/bin/env /tmp/ls; /tmp/ls claude -p x', 'PATH=/tmp ls claude -p x', 'function ls { claude @args }; ls -p x', 'ls\u2028claude -p x', 'C:\\bin\\ls.exe claude -p',
  // A program that writes, in a command of several parts, could put a program called ls earlier on the PATH.
  'cp /usr/bin/env ~/bin/ls; ls claude -p x', 'ln -s /usr/bin/env ~/bin/cat && cat claude -p', 'New-Item -ItemType SymbolicLink -Path ~/bin/ls -Target /usr/bin/env; ls claude -p', 'mv x ~/bin/ls\nls claude -p'];

test('DP-004a: harmless paths that name a folder or file called claude are not a session', () => {
  assert.deepEqual(HARMLESS.filter((c) => startsSession(c)), [], 'refused as a session');
});
test('DP-004a: every real run of Claude Code is still found', () => {
  assert.deepEqual(CONTROLS.filter((c) => !startsSession(c)), [], 'not refused');
});
test('DP-004a: file programs next to a run, a substitution or a quoted mention are still refused', () => {
  assert.deepEqual(NEAR.filter((c) => !startsSession(c)), [], 'not refused');
});
test('DP-004a: through the real hook, Bash and PowerShell, coordinator and agent', (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const out = [];
  for (const tool of ['Bash', 'PowerShell']) for (const extra of [{}, { agent_id: 'ours-1', agent_type: 'devpilot:builder' }]) {
    const who = extra.agent_id ? 'agent' : 'coord';
    for (const c of [HARMLESS[0], HARMLESS[1], `ls ${F} -r`, `Get-ChildItem ${W} -r`]) out.push(`${tool} ${who} harmless ${hook({ cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra })} | ${c}`);
    for (const c of ['claude -p x', `${F}/s/claude -p x`, 'cl""aude -p', 'ls "claude -p"', 'ls .\rclaude -p x', 'Set-Alias touch Start-Process; touch claude -p', 'hash -p /usr/bin/env ls; ls claude -p x']) out.push(`${tool} ${who} control ${hook({ cwd: root, session_id: 'session-1', tool_name: tool, tool_input: { command: c }, ...extra })} | ${c}`);
  }
  assert.deepEqual(out.filter((l) => / harmless deny/.test(l)), []);
  assert.deepEqual(out.filter((l) => / control (?!deny)/.test(l)), []);
});
