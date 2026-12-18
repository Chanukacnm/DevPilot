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
/** A command that starts another Claude Code session without a window: a hidden session that nobody coordinates. */
const SESSION = /(?:^|[\s;&|(\n=\\/$])(?:claude(?:\.(?:exe|cmd|ps1|bat))?|claude-code|claude-code[\\/](?:cli\.m?js))\s+(?:[^;&|\n]*\s)?(?:-(?!-)[a-z]*[prc][a-z]*|--print|--resume|--continue|--session-id|--fork-session)(?=$|[\s=;&|,])/i;
// Input piped into Claude Code without a subcommand runs a session too.
const PIPED = /\|\s*(?:[^\s;&|]*[\\/])?(?:claude(?:\.(?:exe|cmd|ps1|bat))?|claude-code)(?=\s*$|\s*[;&|)\n]|\s+-)/i;
/**
 * A command that starts another Claude Code session, anywhere in it: after a prefix such as env, timeout or xargs,
 * inside sh -c, cmd /c or PowerShell (also encoded), through npx, a path, quotes, escapes or a variable.
 */
export function startsSession(command) {
  const raw = String(command ?? ''); const forms = [raw, raw.replace(/\\(.)/g, '$1')];
  try { forms.push(expand(raw)); } catch { /* the plain forms are still checked */ }
  for (const m of raw.matchAll(/(?:^|\s)-e(?:c|nc|ncodedcommand)?\s+["']?([A-Za-z0-9+/=]{8,})/gi)) forms.push(Buffer.from(m[1], 'base64').toString('utf16le'));
  return forms.some((f) => [f, f.replace(/["'`]/g, '')].some((x) => SESSION.test(x) || PIPED.test(x)));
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
