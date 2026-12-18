// Which paths a shell command reaches. Used by the hook to keep agents and the model away from the saved state.
import fs from 'node:fs';
import path from 'node:path';

const MOVES = new Set(['cd', 'pushd', 'chdir', 'set-location', 'push-location', 'sl']);
// Commands that only look. With them, a pattern or the folder .devpilot itself is harmless; the saved state is not read either.
const LOOKS = new Set(['ls', 'dir', 'du', 'tree', 'stat', 'wc', 'find', 'grep', 'rg', 'head', 'tail', 'cat', 'type', 'less', 'file', 'get-childitem', 'gci', 'get-content', 'gc', 'get-item', 'test-path', 'resolve-path', 'pwd', 'echo']);
const win = process.platform === 'win32';
const low = (p) => (win ? p.toLowerCase() : p);
/** "/c/Users" in Git Bash is "C:/Users". Windows also drops dots and spaces at the end of a folder name. */
const native = (w) => { let p = w.replace(/\\/g, '/'); if (win) { p = p.replace(/^\/([a-z])(?=\/|$)/i, '$1:').split('/').map((s) => (/^\.+$/.test(s) ? s : s.replace(/[. ]+$/, ''))).join('/'); } return p; };
/** Words of a command. Quoted and unquoted parts next to each other make one word, as in the shell: .dev""pilot is .devpilot. */
const words = (command) => [...String(command ?? '').matchAll(/([;|&()<>`\n]+)|((?:"[^"]*"|'[^']*'|[^\s;|&()<>`"']+)+)/g)]
  .map((m) => (m[1] ? { sep: m[1] } : { text: m[2].replace(/\$(?=["'])/g, '').replace(/"([^"]*)"|'([^']*)'/g, (x, a, b) => a ?? b).replace(/\^/g, '') }));
/** Variables set in the same command (d=.dev; ... ${d}pilot) put in where they are used. Others stay as they are. */
const expand = (command) => { const vars = {}; for (const m of String(command).matchAll(/(?:^|[\s;&|(])\$?(\w+)\s*=\s*("[^"]*"|'[^']*'|[^\s;&|)]*)/g)) vars[m[1].toLowerCase()] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  return Object.keys(vars).length ? String(command).replace(/\$\{(\w+)\}|\$(\w+)/g, (x, a, b) => vars[(a ?? b).toLowerCase()] ?? x) : String(command); };
/** Windows short names such as DEVPIL~1 stand for the long name. The part of the path that exists is looked up. */
export function longName(p) {
  if (!win || !/~\d/.test(p)) return p;
  let head = p; const rest = [];
  for (;;) { try { return path.join(fs.realpathSync.native(head), ...rest.reverse()); } catch { const up = path.dirname(head); if (up === head) return p; rest.push(path.basename(head)); head = up; } }
}
/** The file Windows really opens: dots and spaces at the end of a name are dropped, short names stand for long ones. */
export const fullPath = (p) => (win ? longName(path.resolve(p).split(/[\\/]/).map((s, i) => (i === 0 || /^\.+$/.test(s) ? s : s.replace(/[. ]+$/, ''))).join(path.sep)) : path.resolve(p));
// Programs that run the command in their argument. That command is checked as well, from the same folder.
const LAUNCH = { cmd: /^\/\/?[ck]$/i, sh: /^-\w*c$/, bash: /^-\w*c$/, zsh: /^-\w*c$/, dash: /^-\w*c$/, ksh: /^-\w*c$/, fish: /^-\w*c$/, csh: /^-\w*c$/, tcsh: /^-\w*c$/, script: /^-\w*c$/, powershell: /^-(?:c|com\w*|e|ec|en\w*)$/i, pwsh: /^-(?:c|com\w*|e|ec|en\w*)$/i };
const decoded = (flag, text) => (/^-e/i.test(flag) ? (() => { try { return Buffer.from(text, 'base64').toString('utf16le'); } catch { return ''; } })() : text);
// Another Claude Code session started from a command is a hidden session that nobody coordinates. Two checks find one,
// and either is enough. The first reads the text: Claude Code's name followed by a flag that starts a session in the same
// part of the command, also inside quotes, so a command that only mentions such a call is refused too. The second follows
// the command: every run of Claude Code is a session, unless its arguments only ask for one of the subcommands below.
// Both take time in proportion to the length of the command; past a limit of work, nesting or time, a command counts.
const FLAG = /^(?:-(?!-)(?=[cdhnprvw]*[pcr])[cdhnprvw]+|--(?:print|resume|continue|session-id|fork-session|bg|background))(?:=.*)?$/i;
const NAME = /(?:^|[\s({=\\/$"'`@&])(?:claude(?:\.(?:exe|cmd|ps1|bat))?|claude-code(?:@[\w.^~-]+)?|claude-code[\\/]cli\.m?js|claude[\\/]versions[\\/][\w.-]+)(?=$|[\s"')}`])/i;
// Subcommands of Claude Code (claude --help) that start no session and act on no other session, and flags that take no value before them.
const NOT_SESSION = new Set(['-v', '--version', '-h', '--help', 'doctor', 'mcp', 'plugin', 'plugins', 'auth', 'auto-mode', 'setup-token', 'install', 'update', 'upgrade', 'import']);
const PLAIN = new Set(['--debug', '--verbose']);
/** A program's name without folder and extension: C:\x\node.exe is node. */
const base = (word) => String(word).replace(/\\/g, '/').replace(/\/+$/, '').split('/').at(-1).toLowerCase().replace(/\.(?:exe|cmd|ps1|bat)$/, '');
/** A path to a program, also one with spaces in its folders: C:/Program Files/x/claude.exe. */
const isPath = (word) => /^(?:[A-Za-z]:[\\/]|[\\/]|\.{1,2}[\\/]|~[\\/])/.test(word) && !/\s/.test(base(word));
/** Claude Code itself: claude, claude.exe and the like, claude-code (also @anthropic-ai/claude-code@latest), its cli.js, a native build in claude/versions. */
const isClaude = (word) => { const parts = String(word).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase().split('/'); const name = parts.at(-1).replace(/(.)@[^@]*$/, '$1').replace(/\.(?:exe|cmd|ps1|bat)$/, '');
  return name === 'claude' || name === 'claude-code' || (/^cli\.m?js$/.test(name) && parts.at(-2) === 'claude-code') || (parts.at(-2) === 'versions' && parts.at(-3) === 'claude'); };
// Words that come before the program they run, and their options that take a value.
const PREFIX = new Set(['env', 'exec', 'nohup', 'time', 'command', 'builtin', 'sudo', 'doas', 'nice', 'ionice', 'setsid', 'stdbuf', 'timeout', 'xargs', 'watch', 'call', '.', 'source', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'wsl', 'winpty', 'flock', 'parallel', 'chronic', 'unbuffer', 'caffeinate', 'nocorrect', 'noglob', 'busybox']);
const VALUED = { timeout: /^(?:-[sk]|--signal|--kill-after)$/, nice: /^-n$/, xargs: /^-[IndLPsaE]$/, sudo: /^-[ugCDhprtT]$/, env: /^-[uC]$/, ionice: /^-[cnp]$/, stdbuf: /^-[ioe]$/, watch: /^-[nd]$/, exec: /^-a$/, wsl: /^(?:-d|-u|--cd|--distribution|--user)$/, flock: /^-w$/, parallel: /^-[jS]$/ };
const EVAL = new Set(['eval', 'iex', 'invoke-expression']);
const START = new Set(['start', 'start-process', 'saps']);
const over = (budget, depth) => depth > 6 || ++budget.n > 2000 || performance.now() - budget.t0 > 1500;

/** Whether a run of Claude Code with these arguments starts a session or acts on another one. */
const sessionArgs = (args) => {
  const all = args.filter((a) => a !== ''); const end = all.indexOf('--'); const list = end < 0 ? all : all.slice(0, end); // after -- the words belong to another program
  if (list.some((a) => FLAG.test(a))) return true;
  let k = 0; while (PLAIN.has(list[k])) k++;
  const sub = list[k]?.toLowerCase(); if (list.length === 0 || !NOT_SESSION.has(sub)) return true;
  return (sub === 'plugin' || sub === 'plugins') && list[k + 1]?.toLowerCase() === 'eval'; // plugin eval runs sessions
};
/** The first session flag after Claude Code's name, in one part of a command (between ; & | and new lines). */
function textSession(text) {
  for (const part of text.split(/[;&|\n]+/)) {
    const m = NAME.exec(part); if (!m) continue;
    const words = part.slice(m.index + m[0].length).replace(/["'`(){}]/g, ' ').split(/[\s,=]+/);
    for (const w of words) { if (w === '--') break; if (FLAG.test(w)) return true; }
  }
  return false;
}
/** What runs inside $( ) and backticks, also within double quotes, with parentheses inside counted. */
function inner(text) {
  const out = [];
  for (let i = text.indexOf('$('); i >= 0; i = text.indexOf('$(', i + 2)) { let d = 1; let j = i + 2; for (; j < text.length && d > 0; j++) { if (text[j] === '(') d++; else if (text[j] === ')') d--; } out.push(text.slice(i + 2, d === 0 ? j - 1 : j)); }
  for (const m of text.matchAll(/`([^`]*)`/g)) out.push(m[1]);
  return out;
}
/** Here-documents: their text is taken out of the command, and kept to be checked when a shell reads it. */
function heredocs(text) {
  const bodies = []; let out = ''; let rest = String(text);
  for (;;) {
    const m = /(?<!<)<<(?!<)(-?)\s*(["']?)([A-Za-z_][\w-]*)\2/.exec(rest); if (!m) break;
    const nl = rest.indexOf('\n', m.index + m[0].length); if (nl < 0) break;
    const end = new RegExp(String.raw`\n${m[1] ? '\\t*' : ''}${m[3]}[ \t]*(?:\n|$)`).exec(rest.slice(nl));
    const stop = end ? nl + end.index : rest.length; bodies.push(rest.slice(nl + 1, stop));
    out += `${rest.slice(0, m.index)}<<< \u0000${bodies.length - 1}${rest.slice(m.index + m[0].length, nl + 1)}`; rest = end ? rest.slice(stop + end[0].length - (end[0].endsWith('\n') ? 1 : 0)) : '';
  }
  return { text: out + rest, bodies };
}
/** Start-Process (and cmd's start): the program and its arguments, from -FilePath and -ArgumentList or by position. */
function started(ws) {
  let program = null; const args = [];
  for (let i = 0; i < ws.length; i++) {
    const x = ws[i]; const lx = x.toLowerCase();
    if (x === '') continue;
    if (/^-/.test(x)) {
      if (/^-(?:nonew\w*|n|wa\w*|passt\w*|usenew\w*|loadu\w*)$/.test(lx)) continue;
      if (/^-a/.test(lx)) { args.push(...String(ws[++i] ?? '').split(/[\s,]+/)); continue; }
      if (/^-(?:f\w*|path|pspath)$/.test(lx)) { program = ws[++i] ?? null; continue; }
      i++; continue;
    }
    if (/^\//.test(x)) { if (/^\/d$/i.test(x)) i++; continue; }
    if (program === null || (!isClaude(program) && isClaude(x))) { if (program !== null) args.length = 0; program = x; } else args.push(...x.split(/[\s,]+/));
  }
  return program === null ? [] : [program, ...args];
}
/**
 * Whether one simple command (its words, without separators) runs Claude Code as a session: true, false, or 'input'
 * when it runs a shell that reads its commands from input.
 */
function runsSession(ws, budget, depth) {
  if (over(budget, depth)) return true;
  for (let i = 0; i < ws.length;) {
    const w = ws[i]; const lw = base(w);
    if (w === '' || /^[A-Za-z_]\w*=/.test(w)) { i++; continue; }
    if (ws[i + 1] === '=') { i += 2; continue; } // PowerShell: $x = ...
    if (/\s/.test(w) && !isPath(w)) return startsSession(w, budget, depth + 1);
    if (lw === 'command' && ws.slice(i + 1).some((x) => /^-[vV]$/.test(x))) return false; // command -v only looks the program up
    if (lw === 'env') { const k = ws.findIndex((x, j) => j > i && /^(?:-S|--split-string)(?:=|$)/.test(x)); if (k > 0) { const v = ws[k].includes('=') ? ws[k].replace(/^[^=]*=/, '') : ws[k + 1] ?? ''; if (startsSession(v, budget, depth + 1)) return true; } }
    if (PREFIX.has(lw)) {
      i++; while (i < ws.length && /^-/.test(ws[i])) { if (VALUED[lw]?.test(ws[i])) i++; i++; }
      if (lw === 'timeout' && i < ws.length) i++; if (lw === 'flock' && i < ws.length) i++; if (lw === 'wsl' && /^(?:-e|--exec)$/.test(ws[i] ?? '')) i++; continue;
    }
    if (LAUNCH[lw]) {
      const k = ws.findIndex((x, j) => j > i && LAUNCH[lw].test(x)); const args = ws.slice(i + 1);
      if (k < 0) {
        if (lw === 'powershell' && !args.some((x) => /^-f(?:ile)?$/i.test(x))) { const cmd = args.filter((x) => !/^-/.test(x)); if (cmd.length) return startsSession(cmd.join(' '), budget, depth + 1); } // Windows PowerShell runs its arguments as a command
        if (args.some((x) => /^-\w*s$/.test(x) || x === '-')) return 'input'; // sh -s: commands from input, arguments after them
        return args.some((x) => !/^[-/]/.test(x)) ? false : 'input'; // a script file is not seen; no script means input
      }
      let rest = ws.slice(k + 1); if (rest[0] === '--') rest = rest.slice(1); rest = rest.map((x) => decoded(ws[k], x));
      if (rest.length === 0 || (rest.length === 1 && rest[0] === '-')) return 'input';
      return startsSession(rest.join(' '), budget, depth + 1) || runsSession(rest, budget, depth + 1);
    }
    if (lw === 'ssh') { // ssh [options] host command: the command runs on that host
      i++; while (i < ws.length && /^-/.test(ws[i])) { if (/^-[pilFJLRDbcEemOQSWwo]$/.test(ws[i])) i++; i++; }
      const rest = ws.slice(i + 1); return rest.length > 0 && (startsSession(rest.join(' '), budget, depth + 1) || runsSession(rest, budget, depth + 1));
    }
    if (lw === 'git') { const k = ws.findIndex((x, j) => j > i && /^(?:-x|--exec)(?:=|$)/.test(x)); return k > 0 && startsSession(ws[k].includes('=') ? ws[k].replace(/^[^=]*=/, '') : ws[k + 1] ?? '', budget, depth + 1); } // git rebase -x runs a command
    if (lw === 'tmux' || lw === 'screen') return ws.slice(i + 1).some((x) => /\s/.test(x) && startsSession(x, budget, depth + 1)) || runsSession(ws.slice(i + 1).filter((x) => !/^-|^(?:new-session|new-window|split-window|new|neww|splitw)$/.test(x)), budget, depth + 1);
    if (EVAL.has(lw)) { const rest = ws.slice(i + 1).filter((x) => !/^-c(?:ommand)?$/i.test(x)); return rest.length ? startsSession(rest.join(' '), budget, depth + 1) : 'input'; }
    if (START.has(lw)) { const run = started(ws.slice(i + 1)); return run.length > 0 && runsSession(run, budget, depth + 1); }
    if (['npx', 'bunx', 'pnpx', 'node', 'bun', 'deno', 'npm', 'pnpm', 'yarn'].includes(lw)) {
      i++; const skip = () => { while (i < ws.length && /^-/.test(ws[i])) { if (/^(?:-c|--call)$/.test(ws[i]) && lw !== 'node') return true; if (/^(?:-p|--package|-r|--require|--import|--loader|--experimental-loader|-e|--eval|--title|-C|--conditions|--prefix|-w|--workspace|--filter|--cwd)$/.test(ws[i])) i++; i++; } return false; };
      if (skip()) return startsSession(ws[i + 1] ?? '', budget, depth + 1);
      if (lw === 'npm') { if (!/^(?:exec|x)$/.test(ws[i] ?? '')) return false; i++; } // npm run and others run the project's scripts
      else if (/^(?:exec|dlx|x|run)$/.test(ws[i] ?? '') && lw !== 'node') i++;
      if (skip()) return startsSession(ws[i + 1] ?? '', budget, depth + 1);
      if (ws[i] === '--') i++; continue;
    }
    return isClaude(w) && sessionArgs(ws.slice(i + 1));
  }
  return false;
}
/**
 * The simple commands of a command, split at ; | & ( ) { } ` and new lines, each with whether input is piped into it.
 * A redirection's target is not a command, but text given as input (<<< and here-documents) is one, piped into its command.
 */
function commands(text, bodies) {
  const out = []; let cur = { ws: [], piped: false }; let target = null;
  const close = (sep) => { if (cur.ws.length) out.push(cur); cur = { ws: [], piped: sep === '|' }; };
  for (const w of words(String(text).replace(/[{}]/g, '\n'))) {
    if (w.sep) { if (/[<>]/.test(w.sep) && !/[;|()`\n]/.test(w.sep)) { target = w.sep.includes('<<<') ? 'text' : 'skip'; continue; } close(w.sep.replace(/\s/g, '')); target = null; continue; }
    if (target) { if (target === 'text') { const n = /^\u0000(\d+)$/.exec(w.text); out.push({ ws: [n ? bodies[Number(n[1])] : w.text], piped: false, input: true }); cur.piped = true; } target = null; continue; }
    cur.ws.push(w.text);
  }
  close(''); return out;
}
/**
 * A command that starts another Claude Code session: Claude Code's name with a session flag in the text, or Claude Code
 * run as a program, after a prefix such as env, timeout or xargs, through npx or node, Start-Process or start, inside
 * sh -c, cmd /c, eval, a script block, $( ) or PowerShell (also encoded), with input piped or redirected into it, through
 * a path, quotes, escapes or a variable set in the same command; also text piped or given into a shell.
 */
export function startsSession(command, budget = { n: 0, t0: performance.now() }, depth = 0) {
  if (depth > 6) return true;
  const raw = String(command ?? ''); const forms = [raw, raw.replace(/\\(.)/g, '$1')];
  try { forms.push(expand(raw)); } catch { /* the plain forms are still checked */ }
  for (const m of raw.matchAll(/(?:^|\s)-e\w*\s+["']?([A-Za-z0-9+/=]{8,})/gi)) forms.push(Buffer.from(m[1], 'base64').toString('utf16le'));
  // Without Claude Code's name in any form (quotes, carets and escapes taken out) there is nothing to find.
  if (!forms.some((f) => /claude/i.test(f.replace(/["'`^\\]/g, '')))) return false;
  if (over(budget, depth)) return true;
  return forms.some((f) => {
    const { text, bodies } = heredocs(f);
    if (textSession(text) || textSession(text.replace(/["'`]/g, ''))) return true;
    if (inner(f).some((c) => c.trim() && startsSession(c, budget, depth + 1))) return true;
    const list = commands(text, bodies); const found = list.map((c) => !c.input && runsSession(c.ws, budget, depth)); if (found.includes(true)) return true;
    // A shell that reads its commands from input (echo "claude x" | sh, bash <<< "..."): what is piped into it counts as a command.
    return found.some((r, at) => {
      if (r !== 'input') return false;
      for (let k = at; list[k].piped && k > 0; k--) { const ws = list[k - 1].ws; if (ws.some((w, i) => (i > 0 || /\s/.test(w)) && startsSession(w, budget, depth + 1)) || (ws.length > 1 && startsSession(ws.slice(1).join(' '), budget, depth + 1))) return true; }
      return false;
    });
  });
}

/**
 * Paths in a command that lead into the saved state, worked out from the folder the command runs in, after each "cd"
 * and "-C". Patterns are not expanded: a command that may change something and names .devpilot itself, its working copy
 * folder or a pattern there, counts as reaching the state. So do the copy ID files in the Git folder.
 */
export function reachesState(command, cwd, root, depth = 0, agent = false) {
  // In bash a backslash escapes the next letter (st\ate is state); on Windows it separates folders. Both readings count.
  if (depth === 0 && /\\/.test(String(command)) && reachesState(String(command).replace(/\\(.)/g, '$1'), cwd, root, 1, agent)) return true;
  if (depth === 0 && /\$/.test(String(command))) { const x = expand(command); if (x !== String(command) && reachesState(x, cwd, root, 1, agent)) return true; }
  // "git clean -x" deletes ignored files, and the saved state is one of them.
  for (const m of String(command).matchAll(/\bgit(?:\.exe)?["']?\b[^;&|\n]*?\bclean\b([^;&|\n]*)/gi)) if (/(?:^|\s)-[a-wyz]*x/i.test(m[1])) return true;
  const home = low(path.resolve(root, '.devpilot')); const git = low(path.resolve(root, '.git'));
  const list = words(command);
  // Read-only when every command in it only looks or changes folder, and nothing is redirected into a file. Output sent
  // to the null device or joined with another stream (2>/dev/null, 2>nul, 2>&1) writes no file.
  const quiet = String(command).replace(/\d*>>?\s*(?:\/dev\/null|nul|\$null)(?=$|[\s;|&)])|\d*>&\d+/gi, ' ');
  const firsts = []; let start = true; for (const w of words(quiet)) { if (w.sep) { start = true; continue; } if (start) { firsts.push(w.text.toLowerCase().replace(/\.exe$/, '')); start = false; } }
  // Options that make a looking command write or run something: find -fls, tree -o, rg --pre.
  const reads = !/>/.test(quiet) && firsts.every((f) => LOOKS.has(f) || MOVES.has(f)) && !/\s-(?:exec|execdir|delete|ok|okdir|fprint\w*|fls)\b|\s--pre(?:-glob)?\b/i.test(String(command)) && !(firsts.includes('tree') && /\s-o\b/.test(String(command)));
  let here = path.resolve(cwd ?? root); let move = false; let into = false; let shell = null; let flag = null;
  for (const w of list) {
    if (w.sep) { move = false; shell = null; flag = null; continue; }
    if (flag !== null) { const inner = decoded(flag, w.text); flag = null; shell = null; if (depth < 3 && reachesState(inner, here, root, depth + 1, agent)) return true; continue; }
    if (shell && LAUNCH[shell].test(w.text)) { flag = w.text; continue; }
    const name = w.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, ''); shell = LAUNCH[name] ? name : shell && w.text.startsWith('-') ? shell : null;
    let word = w.text.replace(/^--?[\w-]+[=:](?=.)/, '').replace(/^\w+=(?=.)/, '').replace(/^\d*>+/, ''); if (!word) continue;
    if (MOVES.has(word.toLowerCase()) || word === '-C') { move = true; into = word !== '-C'; continue; } // -C: the folder is worked in
    if (move && word.startsWith('-')) continue;
    const inHome = path.relative(home, low(here)); const within = !inHome.startsWith('..') && !path.isAbsolute(inHome); // after "cd .devpilot" every word may be a path in it
    if (!move && !within && !/[\\/]/.test(word) && !/^\.\.?$/.test(word) && !/\.devpilot|devpilot-|~\d/i.test(word)) continue;
    word = native(word); const to = low(longName(path.resolve(here, word))); const target = move && into; if (move) { here = to; move = false; }
    // The copy ID: without it the saved state no longer counts as this copy's.
    const inGit = path.relative(git, to); if (!reads && !inGit.startsWith('..') && !path.isAbsolute(inGit) && /^devpilot|[*?[\]{]/i.test(path.basename(to))) return true;
    const rel = path.relative(home, to); if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const [first = '', second = ''] = rel.split(/[\\/]/);
    if (/^(?:state|inbox)$/i.test(first)) return true;
    if (reads || target) continue;
    // An agent writes in .devpilot only in working copies and planning documents, never in the settings.
    if (agent && !/^(?:worktrees|docs)$/i.test(first)) return true;
    if (/[*?[\]{]/.test(first) || first === '' || (/^worktrees$/i.test(first) && (!second || /[*?[\]{]/.test(second)))) return true;
  }
  return false;
}
