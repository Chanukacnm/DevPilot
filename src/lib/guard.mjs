// Which paths a shell command reaches. Used by the hook to keep agents and the model away from the saved state.
import path from 'node:path';

const MOVES = new Set(['cd', 'pushd', 'chdir', 'set-location', 'push-location', 'sl']);
/**
 * Paths in a command that lead into the saved state, worked out from the folder the command runs in and after each "cd".
 * Patterns are not expanded, so one in the first part of a path inside .devpilot counts as reaching the state.
 */
export function reachesState(command, cwd, root) {
  const low = (p) => (process.platform === 'win32' ? p.toLowerCase() : p); const home = low(path.resolve(root, '.devpilot'));
  let here = path.resolve(cwd ?? root); let move = false;
  for (const raw of String(command ?? '').split(/[\s;|&()<>`]+/)) {
    const word = raw.replace(/["'^]/g, '').replace(/^--?[\w-]+[=:](?=.)/, '').replace(/^\d*>+/, ''); if (!word) continue;
    if (MOVES.has(word.toLowerCase())) { move = true; continue; }
    if (move && word.startsWith('-')) continue;
    if (!move && !/[\\/]/.test(word) && !/^\.\.?$/.test(word) && !/\.devpilot/i.test(word)) continue;
    const to = path.resolve(here, word.replace(/\\/g, '/')); const target = move; if (move) { here = to; move = false; }
    const rel = path.relative(home, low(to)); if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const [first = '', second = ''] = rel.split(/[\\/]/);
    if (/[*?[\]{]/.test(first) || /^(?:state|inbox)$/i.test(first) || (first === '' && target) || (/^worktrees$/i.test(first) && (!second || /[*?[\]{]/.test(second)))) return true;
  }
  return false;
}
