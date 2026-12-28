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
  let size = String(command).length; const grow = (x, v) => { size += v.length - x.length; if (size > 1048576) throw new RangeError('expansion too long'); return v; };
  return Object.keys(vars).length ? String(command).replace(/\$\{(\w+)\}|\$(\w+)/g, (x, a, b) => { const v = vars[(a ?? b).toLowerCase()]; return v === undefined ? x : grow(x, v); }) : String(command); };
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
// and either is enough. The first reads the whole text, here-documents included: Claude Code's name followed by a flag
// that starts a session in the same part of the command, also inside quotes, so a command that only mentions such a call
// is refused too. The second follows the command: every run of Claude Code is a session, unless its arguments only ask
// for one of the subcommands below. Both take time in proportion to the length of the command; past a limit of work,
// nesting or time, a command that names Claude Code counts as one.
const FLAG = /^(?:-(?!-)(?=[cdhnprvw]*[pcr])[cdhnprvw]+|--(?:print|resume|continue|session-id|fork-session|bg|background))(?:=.*)?$/i;
// Text piped into Claude Code, with no argument or with an option: echo x | claude, ... | claude --model m (as 0.2.2 read it).
const PIPED = /\|\s*(?:[^\s;&|]*[\\/])?(?:claude(?:\.(?:exe|cmd|ps1|bat))?|claude-code)(?=\s*$|\s*[;&|)\n]|\s+-(?!-?(?:v|version|h|help)(?:\s|$|[;&|)"'])))/i;
const NAME = /(?:^|[\s({=\\/$"'`@&])(?:claude(?:\.(?:exe|cmd|ps1|bat))?|claude-code(?:@[\w.^~-]+)?|claude-code[\\/]cli\.m?js|claude[\\/]versions[\\/][\w.-]+)(?=$|[\s"')}`])/i;
// Subcommands of Claude Code (claude --help) that start no session and act on no other session, and flags that take no value before them.
const NOT_SESSION = new Set(['-v', '--version', '-h', '--help', 'doctor', 'mcp', 'plugin', 'plugins', 'auth', 'auto-mode', 'setup-token', 'install', 'update', 'upgrade', 'import']);
const PLAIN = new Set(['--debug', '--verbose']);
/** A program's name without folder and extension: C:\x\node.exe is node. */
const base = (word) => String(word).replace(/\\/g, '/').replace(/\/+$/, '').split('/').at(-1).toLowerCase().replace(/\.(?:exe|cmd|ps1|bat)$/, '');
/** A path to a program, also one with spaces in its folders: C:/Program Files/x/claude.exe. */
const isPath = (word) => /^(?:[A-Za-z]:[\\/]|[\\/]|\.{1,2}[\\/]|~[\\/]|\$\{?[\w:]+\}?[\\/]|%\w+%[\\/])/.test(word) && !/\s/.test(base(word));
/** Claude Code itself: claude, claude.exe and the like, claude-code (also @anthropic-ai/claude-code@latest), its cli.js, a native build in claude/versions. */
const isClaude = (word) => { const parts = String(word).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase().split('/'); const name = parts.at(-1).replace(/(.)@[^@]*$/, '$1').replace(/\.(?:exe|cmd|ps1|bat)$/, '');
  return name === 'claude' || name === 'claude-code' || (/^cli\.m?js$/.test(name) && parts.at(-2) === 'claude-code') || (parts.at(-2) === 'versions' && parts.at(-3) === 'claude'); };
// Words that come before the program they run, and their options that take a value.
const PREFIX = new Set(['env', 'exec', 'nohup', 'time', 'command', 'builtin', 'sudo', 'doas', 'nice', 'ionice', 'setsid', 'stdbuf', 'timeout', 'xargs', 'watch', 'call', '.', 'source', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'wsl', 'winpty', 'flock', 'parallel', 'chronic', 'unbuffer', 'caffeinate', 'nocorrect', 'noglob', 'busybox']);
const VALUED = { timeout: /^(?:-[sk]|--signal|--kill-after)$/, nice: /^-n$/, xargs: /^-[IndLPsaE]$/, sudo: /^-[ugCDhprtT]$/, env: /^-[uC]$/, ionice: /^-[cnp]$/, stdbuf: /^-[ioe]$/, watch: /^-[nd]$/, exec: /^-a$/, wsl: /^(?:-d|-u|--cd|--distribution|--user)$/, flock: /^-w$/, parallel: /^-[jS]$/ };
const EVAL = new Set(['eval', 'iex', 'invoke-expression']);
const START = new Set(['start', 'start-process', 'saps']);
const over = (budget, depth) => depth > 6 || ++budget.n > 20000 || performance.now() - budget.t0 > 1500;

/** Whether a run of Claude Code with these arguments starts a session or acts on another one. */
const sessionArgs = (args) => {
  const all = args.filter((a) => a !== ''); const end = all.indexOf('--'); const list = end < 0 ? all : all.slice(0, end); // after -- the words belong to another program
  if (list.some((a) => FLAG.test(a))) return true;
  let k = 0; while (PLAIN.has(list[k])) k++;
  const sub = list[k]?.toLowerCase(); if (list.length === 0 || !NOT_SESSION.has(sub)) return true;
  return (sub === 'plugin' || sub === 'plugins') && list[k + 1]?.toLowerCase() === 'eval'; // plugin eval runs sessions
};
// Programs that only list, read, copy, move or delete the files named in their arguments, and never run them.
const FILES = new Set(['ls', 'dir', 'du', 'tree', 'stat', 'wc', 'cat', 'type', 'head', 'tail', 'cp', 'mv', 'rm', 'rmdir', 'mkdir', 'touch', 'chmod', 'chown', 'ln', 'copy', 'move', 'del', 'erase',
  'get-childitem', 'gci', 'get-item', 'gi', 'get-content', 'gc', 'test-path', 'resolve-path', 'remove-item', 'ri', 'copy-item', 'cpi', 'move-item', 'mi', 'new-item', 'ni', 'rename-item', 'rni']);
/**
 * A part such as ls /tmp/claude -r or Copy-Item C:\x\claude D:\bak -r: a program from FILES by its bare name, followed only
 * by plain words, none of them quoted with a space inside, and no substitution, grouping, redirection or comment.
 */
const filesOnly = (part, list = FILES) => {
  const s = part.trim(); if (!s || /[$`(){}<>#]/.test(s) || /["']/.test(s.replace(/"[^"\s]*"|'[^'\s]*'/g, 'x'))) return false;
  return list.has(s.split(/[ \t]+/)[0].toLowerCase());
};
// Of FILES, the programs that only read or list. A program that writes (cp, mv, ln, New-Item and the like) could put a
// program called ls earlier on the PATH, so a command of several parts keeps the exemption only with these.
const READS = new Set(['ls', 'dir', 'du', 'tree', 'stat', 'wc', 'cat', 'type', 'head', 'tail', 'get-childitem', 'gci', 'get-item', 'gi', 'get-content', 'gc', 'test-path', 'resolve-path']);
/**
 * A command whose every part is filesOnly names files and folders: Claude Code's name there is a path, and the flag after it
 * belongs to that program. No part can then redefine a program name (alias, Set-Alias, hash, function, PATH=, a copied or
 * linked program, a script by path), and a command with any other control character (a carriage return ends a line in
 * PowerShell) or a character outside ASCII is read as before. A mention in quotes ("claude -p") is still one, and the
 * second check still follows every command. With several parts, each must only read or list. Aliases from the user's
 * profile, or a program put earlier on the PATH by an earlier, separate command, are not seen.
 */
const onlyFiles = (text) => { if (/[^\t\n\x20-\x7e]/.test(text)) return false; const parts = text.split(/[;&|\n]+/).filter((p) => p.trim()); return parts.length === 1 ? filesOnly(parts[0]) : parts.every((p) => filesOnly(p, READS)); };
/** The first session flag after Claude Code's name, in one part of a command (between ; & | and new lines). */
function textSession(text) {
  if (PIPED.test(text)) return true;
  if (onlyFiles(text)) return false;
  for (const part of text.split(/[;&|\n]+/)) {
    let rest = part;
    for (;;) { // after -- the words belong to another program, which may be Claude Code again
      const m = NAME.exec(rest); if (!m) break;
      const words = rest.slice(m.index + m[0].length).replace(/["'`(){}]/g, ' ').split(/[\s,=]+/); const stop = words.indexOf('--');
      if ((stop < 0 ? words : words.slice(0, stop)).some((w) => FLAG.test(w))) return true;
      if (stop < 0) break; rest = words.slice(stop + 1).join(' ');
    }
  }
  return false;
}
/**
 * What runs inside $( ) and backticks, outermost only, and whether it stands where a command runs. As in the shell, they
 * count outside quotes and within double quotes, not within single quotes or when escaped. Without ticks, only $( ) counts.
 * In a here-document body (body), quotes and # are plain letters outside $( ).
 */
function inner(text, ticks = true, body = false) {
  const s = String(text); const out = []; const stack = []; let open = 0; let st = -1; let tick = -1;
  const atCommand = (i) => { let p = i - 1; while (p >= 0 && /[\s"']/.test(s[p])) p--; return p < 0 || /[;&|\n({]/.test(s[p]); };
  // Contexts on the stack: '$' a substitution, '(' a parenthesis inside one, '"' double quotes. Outside them nothing nests.
  for (let i = 0; i < s.length; i++) {
    const c = s[i]; const top = stack[stack.length - 1];
    if (c === '\\') { i++; continue; }
    if (tick >= 0) { if (c === '`') { if (open === 0) out.push({ text: s.slice(tick + 1, i), command: atCommand(tick) }); tick = -1; } continue; }
    if (c === '$' && s[i + 1] === '(') { if (open++ === 0) st = i; stack.push('$'); i++; continue; }
    if (c === '`' && (ticks || open > 0)) { tick = i; continue; }
    if (top === '"') { if (c === '"') stack.pop(); continue; }
    if (body && open === 0) continue;
    if (c === "'") { if (s[i - 1] === '$') { let k = i + 1; while (k < s.length && s[k] !== "'") k += s[k] === '\\' ? 2 : 1; i = k; } else { const e = s.indexOf("'", i + 1); i = e < 0 ? s.length : e; } continue; }
    if (c === '"') { stack.push('"'); continue; }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e; continue; }
    if (open === 0) continue;
    if (c === '(') stack.push('(');
    else if (c === ')') { if (stack.pop() === '$' && --open === 0) out.push({ text: s.slice(st + 2, i), command: atCommand(st) }); }
  }
  if (open > 0) out.push({ text: s.slice(st + 2), command: atCommand(st) });
  if (tick >= 0 && open === 0) out.push({ text: s.slice(tick + 1), command: atCommand(tick) });
  return out;
}
/** What a command substitution prints, when it only prints text: cat of a here-document, echo, printf. */
function printed(sub) {
  const { text, bodies } = heredocs(sub); const list = commands(text, bodies); const first = list.find((c) => !c.input); const prog = base(first?.ws[0] ?? '');
  if (['cat', 'type', 'get-content', 'gc', 'tee', 'more'].includes(prog)) return list.find((c) => c.input)?.ws[0] ?? null;
  return ['echo', 'printf', 'write-output', 'write-host'].includes(prog) ? first.ws.slice(1).join(' ') : null;
}
/**
 * Here-documents: their text is taken out of the command for the second check, and kept to be checked when a shell
 * reads it. Only a << outside quotes and comments counts, and only when its end line exists; otherwise nothing is taken out.
 */
function heredocs(text) {
  const s = String(text); const bodies = []; const quotes = []; const spans = []; let out = ''; let from = 0; let q = null; let index = null;
  // Each line's start, by its text (and by its text without leading tabs, for <<-), built once: finding an end line is quick.
  const lines = () => { if (index) return index; index = [new Map(), new Map()]; for (let p = 0; ;) { const e = s.indexOf('\n', p); const line = s.slice(p, e < 0 ? s.length : e).replace(/[ \t]+$/, '');
    for (const [k, key] of [[0, line], [1, line.replace(/^\t+/, '')]]) { if (!index[k].has(key)) index[k].set(key, []); index[k].get(key).push(p); } if (e < 0) break; p = e + 1; } return index; };
  // Where the command line from k ends: the first new line outside quotes (a quoted argument can span lines; the body
  // starts after it). Remembered, so that several << on one line are read once.
  let seen = [-1, -1, -1]; const lineEnd = (k) => {
    if (k >= seen[0] && k <= seen[1]) return seen[2]; let q2 = null; let p = k;
    for (; p < s.length; p++) { const c = s[p]; if (q2) { if (c === q2) q2 = null; else if (c === '\\' && q2 === '"') p++; continue; } if (c === '\\') { p++; continue; } if (c === "'" || c === '"') q2 = c; else if (c === '\n') break; else if (c === '#' && /[\s;&|(]/.test(s[p - 1])) { const e = s.indexOf('\n', p); p = e < 0 ? s.length : e; break; } }
    seen = p >= s.length ? [k, s.length, -1] : [k, p, p]; return seen[2];
  };
  const after = (list, at) => { let lo = 0; let hi = list.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] > at) hi = mid; else lo = mid + 1; } return list[lo]; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; else if (c === '\\' && q === '"') i++; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) { const nl = s.indexOf('\n', i); if (nl < 0) break; i = nl; continue; }
    if (c === '(' && s[i + 1] === '(') { // arithmetic: its << is a shift; without its end nothing more is taken out
      let d = 0; let k = i; for (; k < s.length; k++) { if (s[k] === '(') d++; else if (s[k] === ')' && --d === 0) break; }
      if (k >= s.length) break; i = k; continue;
    }
    if (c !== '<' || s[i + 1] !== '<' || s[i + 2] === '<' || s[i - 1] === '<') continue;
    let k = i + 2; const dash = s[k] === '-'; if (dash) k++; while (s[k] === ' ' || s[k] === '\t') k++;
    let delim = ''; const quoted = /["'\\]/.test(s.slice(k, s.slice(k).search(/[\s;&|<>()]|$/) + k));
    while (k < s.length && !/[\s;&|<>()]/.test(s[k])) {
      if (s[k] === "'" || s[k] === '"') { const e = s.indexOf(s[k], k + 1); if (e < 0) { k = s.length; break; } delim += s.slice(k + 1, e); k = e + 1; } else if (s[k] === '\\') { delim += s[k + 1] ?? ''; k += 2; } else delim += s[k++];
    }
    const nl = lineEnd(k); if (!/^[A-Za-z_][\w-]*$/.test(delim) || nl < 0) { i += 1; continue; }
    const start = after(lines()[dash ? 1 : 0].get(delim) ?? [], nl); if (start === undefined) { i += 1; continue; }
    const e = s.indexOf('\n', start); const end = e < 0 ? s.length : e;
    bodies.push(s.slice(nl + 1, start - 1)); quotes.push(quoted); spans.push([s.slice(k, nl + 1), s.slice(i, end)]); out += `${s.slice(from, i)}<<< \u0000${bodies.length - 1}${s.slice(k, nl + 1)}`;
    from = end; i = from - 1;
  }
  bodies.quoted = quotes;
  // A part of the text (what runs in $( ), for one) with its here-documents put back as they were written.
  bodies.restore = (t) => {
    if (!spans.length) return t; let r = ''; let at = 0;
    for (const m of t.matchAll(/<<< \u0000(\d+)/g)) { const x = spans[m[1]]; if (m.index < at || !x || !t.startsWith(x[0], m.index + m[0].length)) continue; r += t.slice(at, m.index) + x[1]; at = m.index + m[0].length + x[0].length; }
    return r + t.slice(at);
  };
  return { text: out + s.slice(from), bodies };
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
    if (/\s/.test(w) && !isPath(w) && !isClaude(w)) return startsSession(w, budget, depth + 1);
    if (lw === 'command' && ws.slice(i + 1).some((x) => /^-[vV]$/.test(x))) return false; // command -v only looks the program up
    if (lw === 'env') { const k = ws.findIndex((x, j) => j > i && /^(?:-S|--split-string)(?:=|$)/.test(x)); if (k > 0) { const v = ws[k].includes('=') ? ws[k].replace(/^[^=]*=/, '') : ws[k + 1] ?? ''; if (startsSession(v, budget, depth + 1)) return true; } }
    if (PREFIX.has(lw)) {
      i++; while (i < ws.length && /^-/.test(ws[i])) { if (VALUED[lw]?.test(ws[i])) i++; i++; }
      if (lw === 'timeout' && i < ws.length) i++; if (lw === 'flock' && i < ws.length) i++; if (lw === 'wsl' && /^(?:-e|--exec)$/.test(ws[i] ?? '')) i++; continue;
    }
    if (LAUNCH[lw]) {
      const k = ws.findIndex((x, j) => j > i && LAUNCH[lw].test(x)); const ps = lw === 'powershell' || lw === 'pwsh';
      if (k < 0) {
        const args = []; // the words that are not options or their values
        for (let j = i + 1; j < ws.length; j++) { const x = ws[j]; if (/^[-+]/.test(x) && x !== '-') { if (ps ? /^-(?:w\w*|ex\w*|v\w*|psc\w*|o\w*|inp\w*|conf\w*|cus\w*|set\w*)$/i.test(x) : /^[-+][oO]$/.test(x)) j++; continue; } args.push(x); }
        if (ps && ws.slice(i + 1).some((x) => /^-f(?:ile)?$/i.test(x))) return false; // a script file is not seen
        if (lw === 'powershell' && args.length) return startsSession(args.join(' '), budget, depth + 1); // Windows PowerShell runs its arguments as a command
        if (ws.slice(i + 1).some((x) => /^-\w*s$/.test(x)) || /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(args[0] ?? '')) return 'input'; // sh -s: commands from input, arguments after them
        return args.length ? false : 'input'; // a script file is not seen; no script means input
      }
      let rest = ws.slice(k + 1); if (rest[0] === '--') rest = rest.slice(1); rest = rest.map((x) => decoded(ws[k], x));
      if (rest.length === 0 || (rest.length === 1 && rest[0] === '-')) return 'input';
      return startsSession(rest.join(' '), budget, depth + 1) || runsSession(rest, budget, depth + 1);
    }
    if (lw === 'ssh') { // ssh [options] host command: the command runs on that host
      i++; while (i < ws.length && /^-/.test(ws[i])) { if (/^-[pilFJLRDbcEemOQSWwo]$/.test(ws[i])) i++; i++; }
      const rest = ws.slice(i + 1); return rest.length > 0 && (startsSession(rest.join(' '), budget, depth + 1) || runsSession(rest, budget, depth + 1));
    }
    if (lw === 'find') { // find ... -exec program args ; runs the program for each file
      for (let k = i + 1; k < ws.length; k++) { if (!/^-(?:exec|execdir|ok|okdir)$/i.test(ws[k])) continue; let e = k + 1; while (e < ws.length && !/^(?:\\?;|\+)$/.test(ws[e])) e++; if (runsSession(ws.slice(k + 1, e), budget, depth + 1)) return true; k = e; }
      return false;
    }
    if (lw === 'git') { // git rebase -x and git bisect run run a command
      const k = ws.findIndex((x, j) => j > i && /^(?:-x|--exec)(?:=|$)/.test(x)); if (k > 0 && startsSession(ws[k].includes('=') ? ws[k].replace(/^[^=]*=/, '') : ws[k + 1] ?? '', budget, depth + 1)) return true;
      const b = ws.findIndex((x, j) => j > i && x === 'bisect'); return b > 0 && ws[b + 1] === 'run' && runsSession(ws.slice(b + 2), budget, depth + 1);
    }
    if (lw === 'tmux' || lw === 'screen') return ws.slice(i + 1).some((x) => /\s/.test(x) && startsSession(x, budget, depth + 1)) || runsSession(ws.slice(i + 1).filter((x) => !/^-|^(?:new-session|new-window|split-window|new|neww|splitw)$/.test(x)), budget, depth + 1);
    if (EVAL.has(lw)) { const rest = ws.slice(i + 1).filter((x) => !/^-c(?:ommand)?$/i.test(x)); return rest.length ? startsSession(rest.join(' '), budget, depth + 1) : 'input'; }
    if (START.has(lw)) { const run = started(ws.slice(i + 1)); return run.length > 0 && runsSession(run, budget, depth + 1); }
    if (['npx', 'bunx', 'pnpx', 'node', 'bun', 'deno', 'npm', 'pnpm', 'yarn'].includes(lw)) {
      i++; const skip = () => { while (i < ws.length && /^-/.test(ws[i])) { if (/^(?:-c|--call)$/.test(ws[i]) && lw !== 'node') return true; if (/^(?:-p|--package|-r|--require|--import|--loader|--experimental-loader|-e|--eval|--title|-C|--conditions|--prefix|-w|--workspace|--filter|--cwd)$/.test(ws[i])) i++; i++; } return false; };
      if (skip()) return startsSession(ws[i + 1] ?? '', budget, depth + 1);
      if (lw === 'npm') { if (!/^(?:exec|x)$/.test(ws[i] ?? '')) return false; i++; } // npm run and others run the project's scripts
      else if (lw === 'yarn' && ws[i] === 'workspace') i += 2; else if (/^(?:exec|dlx|x|run)$/.test(ws[i] ?? '') && lw !== 'node') i++;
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
  const pipe = (sep) => /\|/.test(sep) && !/\|\|/.test(sep);
  const close = (sep) => { if (cur.ws.length) { out.push(cur); cur = { ws: [], piped: pipe(sep) }; } else cur.piped = pipe(sep) || (cur.piped && !/;|&&|\|\||^&$/.test(sep)); }; // a pipe goes on across ( { and new lines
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
  const raw = String(command ?? '').replace(/[\\`]\r?\n/g, ' '); const forms = [raw, raw.replace(/\\(.)/g, '$1')]; // lines continued with \ or `
  let long = false; try { forms.push(expand(raw)); } catch (x) { long = x instanceof RangeError; /* otherwise the plain forms are still checked */ }
  // Bash runs `...` across a new line in double quotes; the form above joins PowerShell's continued lines.
  const ticked = String(command ?? '').replace(/\\\r?\n/g, ' '); if (ticked !== raw) forms.push(ticked);
  for (const m of raw.matchAll(/(?:^|\s)-e\w*\s+["']?([A-Za-z0-9+/=]{8,})/gi)) forms.push(Buffer.from(m[1], 'base64').toString('utf16le'));
  // Without Claude Code's name in any form (quotes, carets and escapes taken out) there is nothing to find.
  if (!forms.some((f) => /claude/i.test(f.replace(/["'`^\\]/g, '')))) return false;
  if (over(budget, depth) || raw.length > 262144 || long) return true; // more than 256 KB, or more than 1 MB with its variables filled in, is not read further
  return forms.some((f) => textSession(f) || textSession(f.replace(/["'`]/g, ''))) || forms.some((f, at) => {
    if (forms.indexOf(f) !== at) return false; // a form that is the same as an earlier one is read once
    // What runs inside $( ) and backticks is a command; so is what it prints, where it stands as a command: $(cat <<EOF ...).
    // Here-documents with a quoted delimiter are plain text; in others the shell runs $( ) and backticks too. In the form with
    // escapes taken out, a backtick was escaped (\`), which no shell runs; PowerShell does run "\$( )".
    const { text, bodies } = heredocs(f); const subs = [...inner(text, at !== 1).map((x) => ({ ...x, text: bodies.restore(x.text) })), ...bodies.flatMap((b, n) => (bodies.quoted[n] ? [] : inner(b, true, true)))];
    for (const sub of subs) { if (sub.text.trim() && startsSession(sub.text, budget, depth + 1)) return true; const out = sub.command ? printed(sub.text) : null; if (out && startsSession(out, budget, depth + 1)) return true; } const list = commands(text, bodies); const found = list.map((c) => !c.input && runsSession(c.ws, budget, depth)); if (found.includes(true)) return true;
    // A shell that reads its commands from input (echo "claude x" | sh, bash <<< "..."): what is piped or given into it counts as a command.
    return found.some((r, at) => {
      if (r !== 'input') return false;
      for (let k = at; list[k].piped && k > 0; k--) {
        const ws = list[k - 1].ws; if (list[k - 1].input) { if (startsSession(ws[0], budget, depth + 1)) return true; continue; }
        if (ws.some((w, i) => (i > 0 || /\s/.test(w)) && startsSession(w, budget, depth + 1)) || (ws.length > 1 && startsSession(ws.slice(1).join(' '), budget, depth + 1))) return true;
      }
      return false;
    });
  });
}

/**
 * find that deletes or writes (-delete, -fprint, -fls, or -exec and the like running anything but a program that only reads) from a folder that holds, or lies inside, the Git folder or .devpilot (SS-5). Its
 * patterns (-name, -path and their case-free forms) are wildcards: a pattern that could match the copy ID or a file of the
 * saved state counts, and so does no pattern at all; -regex counts always. Case is ignored, as on Windows.
 */
const FIND_WRITES = /^-(?:delete|fprint\w*|fls)$/i;
const FIND_RUNS = /^-(?:exec|execdir|ok|okdir)$/i;
const findWrites = (rest) => rest.some((x, i) => FIND_WRITES.test(x) || (FIND_RUNS.test(x) && !LOOKS.has(String(rest[i + 1] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase())));
const KEPT = ['.git/devpilot-id', '.devpilot/state/journal.jsonl', '.devpilot/state/snapshot.json', '.devpilot/state/state.lock', '.devpilot/config.json', '.devpilot/inbox'];
/** A find pattern as a regular expression; [!x] is a negated class. One that cannot be read matches everything. */
const globRe = (g) => { try { return new RegExp(`^${g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\[!/g, '[^').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i'); } catch { return /^/; } };
function findReaches(command, cwd, root) {
  const segs = [[]]; for (const w of words(command)) { if (w.sep) segs.push([]); else segs.at(-1).push(w.text); }
  const home = low(path.resolve(root));
  for (const ws of segs) {
    const at = ws.findIndex((x) => /^find(?:\.exe)?$/i.test(x.replace(/^.*[\\/]/, ''))); if (at < 0 || !findWrites(ws.slice(at + 1))) continue;
    const rest = ws.slice(at + 1); const first = rest.findIndex((x) => /^[-(!]/.test(x)); const starts = (first < 0 ? rest : rest.slice(0, first)); if (!starts.length) starts.push('.');
    const near = starts.filter((p) => { const to = low(path.resolve(cwd ?? root, native(p))); const up = path.relative(to, home); const down = path.relative(home, to); return !up.startsWith('..') && !path.isAbsolute(up) || (!down.startsWith('..') && !path.isAbsolute(down) && /^(?:\.git|\.devpilot)(?:[\\/]|$)/i.test(down)); });
    if (!near.length) continue;
    const sides = [[]]; for (let i = 0; i < rest.length; i++) { const o = rest[i].toLowerCase(); if (/^-i?regex$/.test(o)) return true; if (o === '-o' || o === '-or') { sides.push([]); continue; } if (/^-(?:i?name|i?path|i?wholename)$/.test(o) && rest[i + 1] !== undefined) { const not = /^(?:!|-not)$/i.test(rest[i - 1] ?? ''); if (!not) sides.at(-1).push([o.replace(/^-i?/, ''), rest[i + 1]]); i++; } }
    if (sides.some((s) => !s.length)) return true;
    for (const [kind, g] of sides.flat()) { const re = globRe(g); for (const k of KEPT) { const name = k.split('/').at(-1); if (kind === 'name' ? re.test(name) || k.split('/').some((x) => re.test(x)) : near.some((p) => re.test(`${p.replace(/[\\/]+$/, '')}/${k}`))) return true; } }
  }
  return false;
}
/**
 * Paths in a command that lead into the saved state, worked out from the folder the command runs in, after each "cd"
 * and "-C". Patterns are not expanded: a command that may change something and names .devpilot itself, its working copy
 * folder or a pattern there, counts as reaching the state. So do the copy ID files in the Git folder.
 */
/** Changes of folder followed in one command; see reachesState. */
export const MAX_MOVES = 64;
const REMOVES = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'unlink', 'shred', 'mv', 'move', 'ren', 'rename', 'remove-item', 'ri', 'move-item', 'mi', 'rename-item', 'rni']);
export function reachesState(command, cwd, root, depth = 0, agent = false) {
  // In bash a backslash escapes the next letter (st\ate is state); on Windows it separates folders. Both readings count.
  if (depth === 0 && /\\/.test(String(command)) && reachesState(String(command).replace(/\\(.)/g, '$1'), cwd, root, 1, agent)) return true;
  if (depth === 0 && /\$/.test(String(command))) { const x = expand(command); if (x !== String(command) && reachesState(x, cwd, root, 1, agent)) return true; }
  if (depth === 0 && findReaches(command, cwd, root)) return true;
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
  // Where the command stands is followed through at most MAX_MOVES changes of folder. Each one costs time in proportion to the
  // path so far, so an endless chain of "cd" could keep the check busy past the hook's time limit. A command that may write
  // and changes folder more often than that counts as reaching the state.
  let here = path.resolve(cwd ?? root); let move = false; let into = false; let shell = null; let flag = null; let moves = 0;
  const inside = (dir) => { const r = path.relative(home, low(dir)); return !r.startsWith('..') && !path.isAbsolute(r); };
  let within = inside(here);
  for (const w of list) {
    if (w.sep) { move = false; shell = null; flag = null; continue; }
    if (flag !== null) { const inner = decoded(flag, w.text); flag = null; shell = null; if (depth < 3 && reachesState(inner, here, root, depth + 1, agent)) return true; continue; }
    if (shell && LAUNCH[shell].test(w.text)) { flag = w.text; continue; }
    const name = w.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, ''); shell = LAUNCH[name] ? name : shell && w.text.startsWith('-') ? shell : null;
    let word = w.text.replace(/^--?[\w-]+[=:](?=.)/, '').replace(/^\w+=(?=.)/, '').replace(/^\d*>+/, ''); if (!word) continue;
    if (MOVES.has(word.toLowerCase()) || word === '-C') { move = true; into = word !== '-C'; continue; } // -C: the folder is worked in
    if (move && word.startsWith('-')) continue;
    // after "cd .devpilot" every word may be a path in it (`within` is worked out again only when the folder changes)
    if (!move && !within && !/[\\/]/.test(word) && !/^\.\.?$/.test(word) && !/\.devpilot|devpilot-|~\d/i.test(word)) continue;
    word = native(word); const to = low(longName(path.resolve(here, word))); const target = move && into; if (move) { if (++moves > MAX_MOVES) return !reads; here = to; within = inside(here); move = false; }
    // The copy ID: without it the saved state no longer counts as this copy's.
    const inGit = path.relative(git, to); if (!reads && !inGit.startsWith('..') && !path.isAbsolute(inGit) && /^devpilot|[*?[\]{]/i.test(path.basename(to))) return true;
    const rel = path.relative(home, to); if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const [first = '', second = ''] = rel.split(/[\\/]/);
    if (/^(?:state|inbox)$/i.test(first)) return true;
    if (reads || target) continue;
    // Without its settings file the project is no longer found, so the file is not removed or moved by a command (SS-4).
    if (/^config\.json$/i.test(first) && (firsts.some((f) => REMOVES.has(f)) || /\bgit(?:\.exe)?\b[^;&|\n]*\s(?:rm|mv)\b/i.test(String(command)))) return true;
    // Recorded design versions are written only by the engine, for everyone: an approval names their exact content.
    if (/^artifacts$/i.test(first)) return true;
    // An agent writes in .devpilot only in working copies and planning documents, never in the settings.
    if (agent && !/^(?:worktrees|docs)$/i.test(first)) return true;
    if (/[*?[\]{]/.test(first) || first === '' || (/^worktrees$/i.test(first) && (!second || /[*?[\]{]/.test(second)))) return true;
  }
  return false;
}
