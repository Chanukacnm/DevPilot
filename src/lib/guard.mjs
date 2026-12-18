// Which paths a shell command reaches. Used by the hook to keep agents and the model away from the saved state.
import path from 'node:path';

const MOVES = new Set(['cd', 'pushd', 'chdir', 'set-location', 'push-location', 'sl']);
// Commands that only look. With them, a pattern or the folder .devpilot itself is harmless; the saved state is not read either.
const LOOKS = new Set(['ls', 'dir', 'du', 'tree', 'stat', 'wc', 'find', 'grep', 'rg', 'head', 'tail', 'cat', 'type', 'less', 'file', 'get-childitem', 'gci', 'get-content', 'gc', 'get-item', 'test-path', 'resolve-path', 'pwd', 'echo']);
const win = process.platform === 'win32';
const low = (p) => (win ? p.toLowerCase() : p);
/** "/c/Users" in Git Bash is "C:/Users". Windows also drops dots and spaces at the end of a folder name. */
const native = (w) => { let p = w.replace(/\\/g, '/'); if (win) { p = p.replace(/^\/([a-z])(?=\/|$)/i, '$1:').split('/').map((s) => (/^\.+$/.test(s) ? s : s.replace(/[. ]+$/, ''))).join('/'); } return p; };
/** Words of a command, quoted parts kept whole. Separators and redirections end a word. */
const words = (command) => [...String(command ?? '').matchAll(/"([^"]*)"|'([^']*)'|([;|&()<>`\n]+)|([^\s;|&()<>`"']+)/g)].map((m) => (m[3] ? { sep: m[3] } : { text: (m[1] ?? m[2] ?? m[4]).replace(/\^/g, '') }));

/**
 * Paths in a command that lead into the saved state, worked out from the folder the command runs in, after each "cd"
 * and "-C". Patterns are not expanded: a command that may change something and names .devpilot itself, its working copy
 * folder or a pattern there, counts as reaching the state. So do the copy ID files in the Git folder.
 */
export function reachesState(command, cwd, root) {
  const home = low(path.resolve(root, '.devpilot')); const git = low(path.resolve(root, '.git'));
  const list = words(command);
  // Read-only when every command in it only looks and nothing is redirected into a file.
  const firsts = []; let start = true; for (const w of list) { if (w.sep) { start = true; continue; } if (start) { firsts.push(w.text.toLowerCase().replace(/\.exe$/, '')); start = false; } }
  const reads = !/>/.test(String(command)) && firsts.every((f) => LOOKS.has(f)) && !/\s-(?:exec|execdir|delete|ok|fprint\w*)\b/i.test(String(command));
  let here = path.resolve(cwd ?? root); let move = false; let into = false;
  for (const w of list) {
    if (w.sep) { move = false; continue; }
    let word = w.text.replace(/^--?[\w-]+[=:](?=.)/, '').replace(/^\w+=(?=.)/, '').replace(/^\d*>+/, ''); if (!word) continue;
    if (MOVES.has(word.toLowerCase()) || word === '-C') { move = true; into = word !== '-C'; continue; } // -C: the folder is worked in
    if (move && word.startsWith('-')) continue;
    const inHome = path.relative(home, low(here)); const within = !inHome.startsWith('..') && !path.isAbsolute(inHome); // after "cd .devpilot" every word may be a path in it
    if (!move && !within && !/[\\/]/.test(word) && !/^\.\.?$/.test(word) && !/\.devpilot|devpilot-/i.test(word)) continue;
    word = native(word); const to = low(path.resolve(here, word)); const target = move && into; if (move) { here = to; move = false; }
    // The copy ID: without it the saved state no longer counts as this copy's.
    const inGit = path.relative(git, to); if (!reads && !inGit.startsWith('..') && !path.isAbsolute(inGit) && /^devpilot|[*?[\]{]/i.test(path.basename(to))) return true;
    const rel = path.relative(home, to); if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const [first = '', second = ''] = rel.split(/[\\/]/);
    if (/^(?:state|inbox)$/i.test(first)) return true;
    if (reads || target) continue;
    if (/[*?[\]{]/.test(first) || first === '' || (/^worktrees$/i.test(first) && (!second || /[*?[\]{]/.test(second)))) return true;
  }
  return false;
}
