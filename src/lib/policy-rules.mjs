// Policy rules that are checked against the project's files and records rather than its settings: architecture
// boundaries, names in fixtures, and the names of delivered branches and commits. Each returns violations in the form
// of policy.mjs, with a remedy. Nothing here changes a file.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { clip, matchesAny, toPosix, uniq } from './util.mjs';
import { ImpactGraph } from './impact.mjs';

const CODE = /\.(?:[cm]?[jt]sx?|py)$/i;
const MAX_FILES = 5000; const MAX_FIXTURES = 2000; const MAX_BYTES = 1_000_000; const MAX_FOUND = 50;
export const FIXTURE_GLOBS = ['**/fixtures/**', '**/__fixtures__/**', '**/testdata/**', '**/test-data/**', '**/seeds/**', '**/*.fixture.*', '**/*.fixtures.*'];

const folderOf = (f) => { let s = toPosix(f); while (s.startsWith('./')) s = s.slice(2); while (s.endsWith('/')) s = s.slice(0, -1); return s; };
const under = (f, dir) => dir === '.' || dir === '' || f === dir || f.startsWith(`${dir}/`);
/** The project's files as Git sees them, without DevPilot's own folder. */
export const projectFiles = (ctx) => (ctx.git?.isRepo() ? ctx.git.zlist(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).map(toPosix).filter((f) => !f.startsWith('.devpilot/')) : []);

/** Imports from a "from" folder into a "to" folder, found with the import scanning of the test selection. */
export function boundaryViolations(root, rules, files) {
  const out = []; if (!rules?.length) return out;
  const code = files.filter((f) => CODE.test(f)); const sources = code.filter((f) => rules.some((r) => under(f, folderOf(r.from))));
  if (!sources.length) return out;
  if (sources.length > MAX_FILES) out.push({ code: 'BOUNDARIES_INCOMPLETE', field: 'policy.architecture.forbiddenImports', message: `${sources.length} files are under the folders of architecture.forbiddenImports; only the first ${MAX_FILES} were checked`, remediation: 'Narrow the "from" folders of the rule so every file can be checked' });
  const g = new ImpactGraph(root, files);
  for (const f of sources.slice(0, MAX_FILES)) {
    const found = g.direct(f);
    for (const r of rules) {
      const from = folderOf(r.from); const to = folderOf(r.to); if (!under(f, from) || under(f, to)) continue;
      for (const t of found.imports) if (under(t, to)) out.push({ code: 'BOUNDARY_VIOLATION', field: 'policy.architecture.forbiddenImports', file: f, imports: t, message: `${f} imports ${t}: code in ${from} must not import code in ${to}${r.reason ? ` (${clip(r.reason, 160)})` : ''}`, remediation: `Remove the import from ${f}, or move the shared code to a folder both may use` });
    }
    if (out.length >= MAX_FOUND) break;
  }
  return out.slice(0, MAX_FOUND);
}

/** Where a name occurs as a whole word, in lower case text. Linear: indexOf, no regular expression. */
function wordAt(text, name) {
  const letter = (c) => !!c && /[\p{L}\p{N}_]/u.test(c);
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) if (!letter(text[i - 1]) && !letter(text[i + name.length])) return i;
  return -1;
}

/** Names from the policy found in fixture files. The name itself is never repeated in the message, only its position in the list. */
export function fixtureViolations(root, names, paths, files) {
  const out = []; if (!names?.length) return out;
  const wanted = names.map((n, i) => ({ n: String(n).toLowerCase(), i: i + 1 })).filter((x) => x.n.trim().length >= 2);
  const fixtures = files.filter((f) => matchesAny(f, uniq([...FIXTURE_GLOBS, ...(paths ?? [])])));
  for (const f of fixtures.slice(0, MAX_FIXTURES)) {
    let text; try { const p = path.join(root, f); if (fs.statSync(p).size > MAX_BYTES) continue; text = fs.readFileSync(p, 'utf8').toLowerCase(); } catch { continue; }
    for (const w of wanted) { const at = wordAt(text, w.n); if (at < 0) continue; const line = text.slice(0, at).split('\n').length; out.push({ code: 'FIXTURE_NAME', field: 'policy.data.fixtureNames', file: f, line, message: `${f}:${line} contains entry ${w.i} of data.fixtureNames, a name that must not appear in test data`, remediation: `Replace it in ${f} with a made-up name` }); }
    if (out.length >= MAX_FOUND) break;
  }
  if (fixtures.length > MAX_FIXTURES) out.push({ code: 'FIXTURES_INCOMPLETE', field: 'policy.data.fixtureNames', message: `${fixtures.length} fixture files exist; only the first ${MAX_FIXTURES} were checked`, remediation: 'Narrow data.fixturePaths, or split the fixtures' });
  return out.slice(0, MAX_FOUND + 1);
}

const MAX_PATTERN = 200;
/** Names longer than this are not tested at all: a check of part of a name could pass a name the pattern refuses. */
export const MAX_NAME = 200;
/** The time limit of one run of a pattern on the names of one check (a pattern stopped once gets one more run), and of all naming patterns together. */
export const MATCH_MS = 100; export const NAMING_MS = 500;

/**
 * Why a policy pattern is clearly unsafe, or null. This is an early, readable refusal of the textbook cases, not the
 * protection: no check of a pattern finds every slow one, so every match runs with a time limit (matchNames).
 * Refused: a group repeated without a small bound that has alternatives, or in which every part is optional or repeated,
 * such as (\w+\s?)+, (a+)+ or (a|ab)*. Each repetition of such a group can split a name in another way, so a name it does
 * not match takes time that doubles with every character. A group with one part that must occur once in every
 * repetition, such as the "-" in (?:[a-z]+-)*, is accepted. One linear pass over the pattern.
 */
export function unsafePattern(p) {
  const s = String(p); if (s.length > MAX_PATTERN) return `it is longer than ${MAX_PATTERN} characters`;
  // One frame per open group: whether it has alternatives, whether every finished alternative has a part that occurs
  // exactly once (fixed), and whether the current alternative has one.
  const frame = (look) => ({ alt: false, done: true, cur: false, look });
  const stack = [frame(false)]; let i = 0;
  // Reads a quantifier at i: 'many' (*, +, {n,}, {n,m} with m > n), 'optional' (?, {0}, {0,1}) or 'once' (none, {n}).
  const quantifier = () => {
    const c = s[i]; const lazy = () => { if (s[i] === '?') i++; };
    if (c === '*' || c === '+') { i++; lazy(); return 'many'; }
    if (c === '?') { i++; lazy(); return 'optional'; }
    if (c === '{') {
      const m = /^\{(\d{1,6})(,(\d{0,6}))?\}/.exec(s.slice(i, i + 16));
      if (m) { i += m[0].length; lazy(); const lo = Number(m[1]); const hi = !m[2] ? lo : m[3] === '' ? Infinity : Number(m[3]); return hi > lo && hi > 1 ? 'many' : lo === 0 ? 'optional' : 'once'; }
    }
    return 'once';
  };
  const skipTo = (close) => { const j = s.indexOf(close, i); i = j < 0 ? s.length : j + 1; };
  while (i < s.length) {
    const c = s[i]; let group = null; let fixed = true;
    if (c === '|') { const top = stack.at(-1); top.done &&= top.cur; top.cur = false; top.alt = true; i++; continue; }
    if (c === '(') {
      i++; let look = false;
      if (s[i] === '?') {
        i++;
        if (s[i] === '=' || s[i] === '!') { look = true; i++; }
        else if (s[i] === '<' && (s[i + 1] === '=' || s[i + 1] === '!')) { look = true; i += 2; }
        else if (s[i] === '<') skipTo('>');
        else { while (i < s.length && /[a-z-]/i.test(s[i])) i++; if (s[i] === ':') i++; }
      }
      stack.push(frame(look)); continue;
    }
    if (c === ')') { group = stack.length > 1 ? stack.pop() : frame(false); i++; fixed = !group.look && group.done && group.cur; }
    else if (c === '\\') {
      const e = s[i + 1]; i += 2;
      if ((e === 'p' || e === 'P' || e === 'u') && s[i] === '{') skipTo('}');
      else if (e === 'k' && s[i] === '<') { skipTo('>'); fixed = false; }
      else if (e === 'u') i += 4; else if (e === 'x') i += 2; else if (e === 'c') i += 1;
      else if (e === 'b' || e === 'B') fixed = false;
      else if (e >= '1' && e <= '9') { while (s[i] >= '0' && s[i] <= '9') i++; fixed = false; }
    }
    else if (c === '[') { let j = i + 1; if (s[j] === '^') j++; if (s[j] === ']') j++; while (j < s.length && s[j] !== ']') j += s[j] === '\\' ? 2 : 1; i = j + 1; }
    else { if (c === '^' || c === '$') fixed = false; i++; }
    const q = quantifier();
    if (group && q === 'many' && (group.alt || !(group.done && group.cur))) return 'it repeats a group that has alternatives, or in which every part is optional or repeated, so a name it does not match can take time that doubles with every character (catastrophic backtracking)';
    if (fixed && q === 'once') stack.at(-1).cur = true;
  }
  return null;
}

/** A policy pattern as a regular expression, or the reason it cannot be used. Patterns refused above are never run. */
export function compilePattern(p) {
  const unsafe = unsafePattern(p); if (unsafe) return { error: `${unsafe}. Give each repetition of a group a part that must occur in it, as the "-" in ^(?:[a-z]+-)*[a-z]+$, and write alternatives of one character as a class such as [-_]` };
  try { return { re: new RegExp(p, 'u') }; } catch (e) { return { error: `it is not a valid regular expression (${clip(e.message, 160)})` }; }
}

let sandbox = null; let runner = null;
/**
 * Tests a pattern on names within a hard time limit, whatever the pattern. JavaScript regular expressions backtrack, and a
 * pattern can take seconds or years on a name of 200 characters, so the test runs through node:vm with a timeout: V8
 * interrupts a regular expression in the middle of its backtracking when the time is up, and the process goes on. The
 * context and the script are made once per process, so a test costs one short vm call per pattern (a fraction of a
 * millisecond). The pattern and the names are plain values handed to the context; nothing from the policy runs as code.
 * Returns whether each name matched, in order, and the index of the name at which time ran out, or null.
 */
export function matchNames(re, names, ms = MATCH_MS) {
  sandbox ??= vm.createContext(Object.create(null));
  runner ??= new vm.Script('for (; at.i < names.length; at.i++) matched.push(re.test(names[at.i]));', { filename: 'devpilot-policy-pattern.js' });
  const at = { i: 0 }; const matched = [];
  Object.assign(sandbox, { re, names, matched, at });
  try { runner.runInContext(sandbox, { timeout: Math.max(1, Math.ceil(ms)) }); return { matched, timedOut: null }; }
  catch (e) { if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { matched: matched.slice(0, at.i), timedOut: at.i }; throw e; }
  finally { Object.assign(sandbox, { re: null, names: null, matched: null, at: null }); }
}
const subjectOf = (d, c) => c.subject ?? (d.items[c.item] ? `${c.item}: ${d.items[c.item].title}` : null);

/** Branch names DevPilot would deliver from, and subjects of commits waiting for delivery, against naming.branch and naming.commit. */
export function namingViolations(ctx, d, naming) {
  const out = []; const branch = naming?.branch ?? []; const commit = naming?.commit ?? []; if (!branch.length && !commit.length) return out;
  const compiled = (list, field) => list.map((p) => ({ p, ...compilePattern(p) })).filter((x) => { if (x.error) out.push({ code: 'POLICY_PATTERN_INVALID', field, message: `${field} has a pattern that cannot be used: ${x.error}`, remediation: `Correct the pattern ${JSON.stringify(clip(String(x.p), MAX_PATTERN))} in the policy` }); return !x.error; });
  const b = compiled(branch, 'policy.naming.branch'); const m = compiled(commit, 'policy.naming.commit');
  // Every pattern runs on all the names of its kind within MATCH_MS, and all of them within NAMING_MS. A pattern that runs
  // out of time, or gets none, fails the check: passing names it was not seen to match would weaken the policy. A pattern
  // stopped once goes on from the same name with a fresh limit, so that a pause of the whole process on a busy machine
  // is not taken for a slow pattern; stopped twice, it fails.
  const deadline = performance.now() + NAMING_MS;
  const stopped = (field, x, text) => ({ code: 'POLICY_PATTERN_TIMEOUT', field, message: `${field} has the pattern ${JSON.stringify(clip(String(x.p), MAX_PATTERN))}, which ${text}, so the check fails`, remediation: 'Simplify the pattern: between two repeated parts, put a character that neither can match, as the "-" in ^[A-Z]+-\\d+, and use at most one .* or .+' });
  const misses = (list, field, names, label) => list.map((x) => {
    const matched = []; let from = 0; let ms = 0;
    for (let tries = 0; ; tries++) {
      const left = Math.floor(deadline - performance.now());
      if (left < 1) { out.push(stopped(field, x, tries ? `took longer than ${ms} ms on ${label(names[from])} and was stopped` : `was not checked: the naming patterns together used up their ${NAMING_MS} ms`)); return null; }
      ms = Math.min(MATCH_MS, left); const r = matchNames(x.re, from ? names.slice(from) : names, ms); matched.push(...r.matched);
      if (r.timedOut === null) break;
      from += r.timedOut;
      if (tries) { out.push(stopped(field, x, `took longer than ${ms} ms on ${label(names[from])}, twice, and was stopped`)); return null; }
    }
    return { x, miss: new Set(names.filter((_, i) => !matched[i])) };
  }).filter(Boolean);
  const long = (n) => n.length > MAX_NAME;
  if (b.length) {
    // Delivery pushes the checked-out branch, or a route's own source, for both strategies; it makes no devpilot/<route>/<n>
    // branch. A route that passes another route's merged work on pushes nothing.
    const routes = ctx.config.delivery.routes; const relay = (r) => !!r.source && routes.some((x) => x.id !== r.id && x.target === r.source);
    const names = uniq(routes.filter((r) => !relay(r)).map((r) => r.source || ctx.git?.branch() || '').filter(Boolean).map(String));
    const results = misses(b, 'policy.naming.branch', names.filter((n) => !long(n)), (n) => `the branch "${clip(n, 80)}"`);
    for (const n of names) {
      if (long(n)) { out.push({ code: 'BRANCH_NAME', field: 'policy.naming.branch', branch: n, message: `Delivery would push the branch "${clip(n, 80)}", whose name is longer than ${MAX_NAME} characters and so is not checked against policy.naming.branch`, remediation: `Deliver from a branch with a name of at most ${MAX_NAME} characters (delivery.routes[].source)` }); continue; }
      for (const { x } of results.filter((r) => r.miss.has(n))) out.push({ code: 'BRANCH_NAME', field: 'policy.naming.branch', branch: n, message: `Delivery would push the branch "${n}", which does not match ${JSON.stringify(x.p)}`, remediation: `Deliver from a branch whose name matches: check out or create one yourself (DevPilot creates no branch), or change delivery.routes[].source` });
    }
  }
  if (m.length) {
    const waiting = Object.values(d?.commits ?? {}).filter((c) => ['verified', 'included'].includes(c.status) && !Object.values(c.routes ?? {}).some((r) => r?.status === 'merged')).slice(-200)
      .map((c) => ({ c, s: subjectOf(d, c) })).filter((w) => w.s !== null).map((w) => ({ ...w, s: String(w.s) }));
    const results = misses(m, 'policy.naming.commit', uniq(waiting.map((w) => w.s).filter((s) => !long(s))), (s) => `the commit subject "${clip(s, 80)}"`);
    const remedy = (c) => (c.item ? `The subject is "<task ID>: <title>". Change the title of ${c.item} and commit again, or change the pattern` : 'Reword the commit, or leave it out of delivery');
    for (const { c, s } of waiting) {
      if (long(s)) out.push({ code: 'COMMIT_NAME', field: 'policy.naming.commit', commit: c.sha, message: `Commit ${String(c.sha).slice(0, 10)} "${clip(s, 80)}" has a subject longer than ${MAX_NAME} characters, which is not checked against policy.naming.commit`, remediation: c.item ? `Shorten the title of ${c.item} so that "<task ID>: <title>" has at most ${MAX_NAME} characters, and commit again` : `Reword the commit with a subject of at most ${MAX_NAME} characters, or leave it out of delivery` });
      else for (const { x } of results.filter((r) => r.miss.has(s))) out.push({ code: 'COMMIT_NAME', field: 'policy.naming.commit', commit: c.sha, message: `Commit ${String(c.sha).slice(0, 10)} "${clip(s, 80)}" does not match ${JSON.stringify(x.p)}`, remediation: remedy(c) });
      if (out.length >= MAX_FOUND) return out;
    }
  }
  return out;
}

/** Does this check run the tool? A word of its command, without folder or extension, names it. */
export const runsTool = (unit, tool) => { const t = String(tool).toLowerCase().split('/').pop(); return (unit.command ?? []).some((a) => { const w = toPosix(String(a)).toLowerCase(); return w === t || w.split('/').pop().replace(/\.(?:cmd|exe|bat|ps1|js|cjs|mjs)$/, '') === t; }); };
