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
const LAUNCH = { cmd: /^\/\/?[ck]$/i, sh: /^-\w*c$/, bash: /^-\w*c$/, zsh: /^-\w*c$/, dash: /^-\w*c$/, powershell: /^-(?:c|command|e|ec|enc|encodedcommand)$/i, pwsh: /^-(?:c|command|e|ec|enc|encodedcommand)$/i };
const decoded = (flag, text) => (/^-e/i.test(flag) ? (() => { try { return Buffer.from(text, 'base64').toString('utf16le'); } catch { return ''; } })() : text);
// Another Claude Code session started from a command is a hidden session that nobody coordinates. Every run of Claude
// Code counts as one, unless its first argument is one of these, which do not start a conversation.
const NOT_SESSION = new Set(['-v', '--version', '-h', '--help', 'help', 'doctor', 'mcp', 'plugin', 'plugins', 'config', 'update', 'upgrade', 'install', 'migrate-installer', 'setup-token', 'auth', 'completion']);
/** Claude Code itself: claude, claude.exe and the like, claude-code (also @anthropic-ai/claude-code@latest) and its cli.js. */
const isClaude = (word) => { const parts = String(word).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase().split('/'); const name = parts.at(-1).replace(/(.)@[^@]*$/, '$1').replace(/\.(?:exe|cmd|ps1|bat)$/, '');
  return name === 'claude' || name === 'claude-code' || (/^cli\.m?js$/.test(name) && parts.at(-2) === 'claude-code'); };
// Words that come before the program they run, and their options that take a value.
const PREFIX = new Set(['env', 'exec', 'nohup', 'time', 'command', 'builtin', 'sudo', 'doas', 'nice', 'ionice', 'setsid', 'stdbuf', 'timeout', 'xargs', 'watch', 'call', '.', 'source', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}']);
const VALUED = { timeout: /^-[sk]$/, nice: /^-n$/, xargs: /^-[IndLPsaE]$/, sudo: /^-[ugCDhprtT]$/, env: /^-[uCS]$/, ionice: /^-[cnp]$/, stdbuf: /^-[ioe]$/, watch: /^-[nd]$/ };
// Programs that run another program named after them (npx claude, node cli.js), and ones that run their text as a command.
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'node', 'bun', 'deno', 'npm', 'pnpm', 'yarn']);
const EVAL = new Set(['eval', 'iex', 'invoke-expression', 'start-job', 'start-threadjob', 'invoke-command']);
const START = new Set(['start', 'start-process', 'saps']);

/** Whether a run of Claude Code with these arguments starts a session. */
const sessionArgs = (args) => { const first = args.find((a) => a !== ''); return first === undefined || !NOT_SESSION.has(first.toLowerCase()); };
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
/** Whether one simple command (its words, without separators) runs Claude Code as a session; 'input' when it runs a shell that reads its commands from input. */
function runsSession(ws, depth) {
  for (let i = 0; i < ws.length;) {
    const w = ws[i]; const lw = w.toLowerCase().replace(/\.exe$/, '');
    if (w === '' || /^[A-Za-z_]\w*=/.test(w)) { i++; continue; }
    if (PREFIX.has(lw)) { i++; while (i < ws.length && /^-/.test(ws[i])) { if (VALUED[lw]?.test(ws[i])) i++; i++; } if (lw === 'timeout' && i < ws.length) i++; continue; }
    if (LAUNCH[lw]) { const k = ws.findIndex((x, j) => j > i && LAUNCH[lw].test(x)); if (k < 0) return 'input'; const rest = ws.slice(k + 1).map((x) => decoded(ws[k], x)); return startsSession(rest.join(' '), depth + 1) || runsSession(rest, depth + 1); }
    if (EVAL.has(lw)) return ws.length === i + 1 ? 'input' : startsSession(ws.slice(i + 1).join(' ').replace(/[{}]/g, ' '), depth + 1);
    if (START.has(lw)) { const run = started(ws.slice(i + 1)); return run.length > 0 && runsSession(run, depth + 1); }
    if (RUNNERS.has(lw)) {
      i++; if (/^(?:exec|dlx|x|run)$/.test(ws[i] ?? '')) i++;
      while (i < ws.length && /^-/.test(ws[i])) { if (/^(?:-p|--package|-r|--require|--import|--loader|-e|--eval)$/.test(ws[i])) i++; i++; }
      if (ws[i] === '--') i++; continue;
    }
    return isClaude(w) && sessionArgs(ws.slice(i + 1));
  }
  return false;
}
/** The simple commands of a command: split at ; | & ( ) ` and new lines. A redirection's target is not a command. */
function commands(text) {
  const out = []; let cur = []; let target = false;
  for (const w of words(text)) {
    if (w.sep) { if (/[<>]/.test(w.sep) && !/[;|()`\n]/.test(w.sep)) { target = true; continue; } out.push(cur); cur = []; target = false; continue; }
    if (target) { target = false; continue; }
    cur.push(w.text);
  }
  out.push(cur); return out.filter((c) => c.length);
}
/**
 * A command that starts another Claude Code session: Claude Code run as a program, after a prefix such as env, timeout
 * or xargs, through npx or node, Start-Process or start, inside sh -c, cmd /c, eval or PowerShell (also encoded), with
 * input piped or redirected into it, through a path, quotes, escapes or a variable set in the same command. Claude Code
 * named only as an argument (find . -name claude) does not count.
 */
export function startsSession(command, depth = 0) {
  if (depth > 4) return false;
  const raw = String(command ?? ''); const forms = [raw, raw.replace(/\\(.)/g, '$1')];
  try { forms.push(expand(raw)); } catch { /* the plain forms are still checked */ }
  for (const m of raw.matchAll(/(?:^|\s)-e(?:c|nc|ncodedcommand)?\s+["']?([A-Za-z0-9+/=]{8,})/gi)) forms.push(Buffer.from(m[1], 'base64').toString('utf16le'));
  return forms.some((f) => [f, f.replace(/`/g, '')].some((x) => {
    const list = commands(x); const found = list.map((ws) => runsSession(ws, depth)); if (found.includes(true)) return true;
    // A shell that reads its commands from input (echo "claude -p x" | sh): the text given to it counts as a command.
    return found.includes('input') && list.some((ws) => ws.some((w, i) => (i > 0 || /\s/.test(w)) && startsSession(w, depth + 1)) || (ws.length > 1 && startsSession(ws.slice(1).join(' '), depth + 1)));
  }));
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
