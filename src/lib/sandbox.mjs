// Runs generated scripts and their tests in Node's permission mode, with the guard in sandbox-guard.mjs loaded first.
// As a program: node sandbox.mjs <test file> [arguments], used to run the tests of generated capabilities.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sandbox-guard.mjs');
const KEPT = new Set(['.git', '.devpilot', '.claude', 'node_modules']);
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return p; } };

/** What a script may write in a folder: every entry that is there now, except private folders and links. */
export const writableIn = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !KEPT.has(e.name.toLowerCase()) && !e.isSymbolicLink()).map((e) => path.join(dir, e.name));

export function sandboxed(file, args, { cwd, read = [], write = [], env = {}, timeout = 120_000, stdio } = {}) {
  const keep = Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'NO_COLOR', 'CI'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const flag = Number(process.versions.node.split('.')[0]) >= 24 ? '--permission' : '--experimental-permission';
  const flags = [...new Set([GUARD, ...read].flatMap((p) => [p, real(p)]))].map((p) => `--allow-fs-read=${p}`).concat([...new Set(write.flatMap((p) => [p, real(p)]))].map((p) => `--allow-fs-write=${p}`));
  return spawnSync(process.execPath, [flag, '--no-warnings', '--disallow-code-generation-from-strings', ...flags, '--import', pathToFileURL(GUARD).href, file, ...args.map(String)], { cwd, env: { ...keep, ...env }, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...(stdio ? { stdio } : {}) });
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const file = path.resolve(process.argv[2]); const tmp = process.env.TEMP || process.env.TMPDIR || null;
  const r = sandboxed(file, process.argv.slice(3), { cwd: process.cwd(), read: [process.cwd(), ...(tmp ? [tmp] : [])], write: tmp ? [tmp] : [], stdio: 'inherit' });
  if (r.error) process.stderr.write(`${r.error.message}\n`);
  process.exitCode = r.status ?? 1;
}
