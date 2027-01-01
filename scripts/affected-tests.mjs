#!/usr/bin/env node
// The test files a change can affect, found with the same dependency analysis DevPilot uses for the projects it manages
// (src/lib/impact.mjs), and runs them.
//   node scripts/affected-tests.mjs                 changes since the merge base with origin/main, with uncommitted ones
//   node scripts/affected-tests.mjs --base <ref>    changes since <ref>
//   node scripts/affected-tests.mjs --files a,b     these files
//   --list prints the choice and its reasons without running it; --json prints it as JSON.
// A test runs when its closure holds a changed file, or a new file that counts only by its name (in a folder that markdown
// mentions). A test whose dependencies are not certain covers every file, so it runs
// for any change. Every test runs when a file that decides how tests run changed (also the analysis itself and the modules it
// imports, so that a change to it is not judged by itself), a file was deleted or renamed, or the changes cannot be read. scripts/check.mjs (names, secrets, links) is not chosen here: CI runs it for every change.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImpactGraph } from '../src/lib/impact.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST = /^tests\/[^/]+\.test\.mjs$/;
// Files that decide how every test runs.
const EVERYTHING = [/^package(?:-lock)?\.json$/, /^\.npmrc$/, /^\.nvmrc$/, /^\.node-version$/, /^scripts\/affected-tests\.mjs$/, /^\.github\/workflows\/test\.yml$/];
/** The analysis and every module it imports, found by reading their import lines, not by the analysis itself. */
export function analyser(dir = root) {
  const out = new Set(); const todo = ['src/lib/impact.mjs'];
  while (todo.length) { const f = todo.pop(); if (out.has(f)) continue; out.add(f); let src = ''; try { src = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; } for (const m of src.matchAll(/\b(?:from|import)\s*['"](\.{1,2}\/[^'"]+)['"]/g)) todo.push(path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1]))); }
  return out;
}

const git = (...a) => { const r = spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: root, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${(r.stderr || '').trim()}`); return r.stdout; };
const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);
const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1] ?? ''; };

/** The changed files, those deleted or renamed, and those added. */
export function changedFiles({ base = null, files = null } = {}) {
  if (files) return { changed: files, gone: [], added: files, base: null }; // named files: whether they are new is not known
  if (base === '') throw new Error('--base needs a commit');
  const from = base ?? git('merge-base', 'origin/main', 'HEAD').trim();
  const rows = [...lines(git('diff', '--name-status', '--no-renames', `${from}...HEAD`)), ...lines(git('diff', '--name-status', '--no-renames', 'HEAD'))];
  const changed = new Set(rows.map((l) => l.split('\t').at(-1))); for (const f of lines(git('ls-files', '--others', '--exclude-standard'))) changed.add(f);
  const status = (re) => [...new Set(rows.filter((l) => re.test(l)).map((l) => l.split('\t').at(-1)))];
  return { changed: [...changed].sort(), gone: status(/^D/), added: [...status(/^A/), ...lines(git('ls-files', '--others', '--exclude-standard'))], base: from };
}

/** The test files to run for these changes, each with its reason, or all of them with the reason why. */
export function affectedTests({ changed, gone = [], added = changed }, { dir = root, files = [...new Set([...lines(git('ls-files')), ...lines(git('ls-files', '--others', '--exclude-standard'))])] } = {}) {
  const tests = files.filter((f) => TEST.test(f)).sort();
  const everything = (reason) => ({ all: true, reason, tests: tests.map((t) => ({ test: t, reason })) });
  if (!changed.length) return { all: false, reason: 'nothing changed', tests: [] };
  const mine = analyser(dir); const wide = changed.find((f) => EVERYTHING.some((re) => re.test(f)) || mine.has(f)); if (wide) return everything(`${wide} decides how every test runs`);
  if (gone.length) return everything(`${gone[0]} was deleted or renamed`);
  const graph = new ImpactGraph(dir, files.filter((f) => !gone.includes(f)), {}); const touched = new Set(changed); const out = []; let doubtful = 0;
  for (const t of tests) {
    const c = graph.closure({ id: t, file: t, kind: 'test', command: ['node', '--test', t] }); if (c.uncertain) doubtful += 1;
    const hit = [...c.files].find((f) => touched.has(f)) ?? [...c.present ?? []].find((f) => added.includes(f));
    if (hit) out.push({ test: t, reason: hit === t ? 'the test changed' : c.uncertain ? `its dependencies are not certain (${c.uncertain}), and ${hit} changed` : c.files.has(hit) ? `uses ${hit}` : `mentions the new file ${hit}` });
  }
  return { all: out.length === tests.length, reason: `${out.length} of ${tests.length} test files use a changed file (${doubtful} with dependencies that are not certain)`, tests: out };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let r; let choice;
  try { const files = arg('--files'); r = changedFiles({ base: arg('--base'), files: files ? files.split(',').filter(Boolean) : null }); choice = affectedTests(r); } catch (e) {
    // The changes could not be read (no origin/main, a shallow clone): every test runs.
    r = { changed: [], gone: [], added: [], base: null }; choice = { all: true, reason: `the changes could not be read (${e.message.split('\n')[0]})`, tests: [] };
  }
  if (process.argv.includes('--json')) { console.log(JSON.stringify({ ...r, ...choice }, null, 2)); process.exit(0); }
  console.log(`${r.changed.length} changed file(s)${r.base ? ` since ${String(r.base).slice(0, 12)}` : ''}: ${choice.reason}`);
  if (!choice.all) for (const t of choice.tests) console.log(`  ${t.test}: ${t.reason}`);
  if (process.argv.includes('--list') || (!choice.all && !choice.tests.length)) process.exit(0);
  // Every test: node finds them as npm test does, so nothing here lists the test folder.
  const run = spawnSync(process.execPath, ['--test', '--test-concurrency=3', ...(choice.all ? [] : choice.tests.map((t) => t.test))], { cwd: root, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
