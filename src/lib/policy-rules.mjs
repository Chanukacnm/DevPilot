// Policy rules that are checked against the project's files and records rather than its settings: architecture
// boundaries, names in fixtures, and the names of delivered branches and commits. Each returns violations in the form
// of policy.mjs, with a remedy. Nothing here changes a file.
import fs from 'node:fs';
import path from 'node:path';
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

const MAX_PATTERN = 200; const MAX_SUBJECT = 200;
/**
 * Why a policy pattern could make a check hang, or null. JavaScript regular expressions backtrack: a repeated group that
 * itself repeats or has alternatives, such as (\w+\s?)+, takes time that doubles with every character of a text it does
 * not match, so clipping the text does not help. Two repeated parts in a row, such as \w+\d+ or .*.*, multiply each
 * other's work. Both are refused before the pattern is ever run. One linear pass over the pattern; no regular expression.
 */
const MAX_CHAIN = 1;
const OPPOSITE = { '\\s': '\\S', '\\S': '\\s', '\\d': '\\D', '\\D': '\\d', '\\w': '\\W', '\\W': '\\w' };
const opposite = (a, b) => OPPOSITE[a] === b;
export function unsafePattern(p) {
  const s = String(p); if (s.length > MAX_PATTERN) return `it is longer than ${MAX_PATTERN} characters`;
  // Two repeated parts in a row that can match the same characters multiply each other's work: on a 200-character name
  // that does not match, `\w+\w+x` already takes about 100 ms, and three such parts take seconds. A pair where one part
  // is the exact opposite of the other (\s*\S+, \d+\D, \w+\W) cannot share a character, so it costs no more than one.
  const stack = [{ repeat: false, alt: false, last: 0 }]; let chain = 0; let i = 0; let lastAtom = null;
  // Reads a quantifier at i: true when it repeats without a small bound (*, +, {n,} or {n,m} with m > 1).
  const quantifier = () => {
    const c = s[i]; const lazy = () => { if (s[i] === '?') i++; };
    if (c === '*' || c === '+') { i++; lazy(); return true; }
    if (c === '?') { i++; lazy(); return false; }
    if (c === '{') { const m = /^\{(\d{1,6})(,(\d{0,6}))?\}/.exec(s.slice(i, i + 16)); if (m) { i += m[0].length; lazy(); return !!m[2] && (m[3] === '' || Number(m[3]) > 1); } }
    return false;
  };
  while (i < s.length) {
    const c = s[i]; let inner = null; const at = i;
    if (c === '|') { stack.at(-1).alt = true; chain = 0; i++; continue; }
    if (c === '(') {
      stack.push({ repeat: false, alt: false, last: 0 }); chain = 0; i++;
      if (s[i] === '?') { i++; if (s[i] === '<' && (s[i + 1] === '=' || s[i + 1] === '!')) i += 2; else if (s[i] === '<') { const j = s.indexOf('>', i); i = j < 0 ? s.length : j + 1; } else i++; }
      continue;
    }
    if (c === ')') { inner = stack.length > 1 ? stack.pop() : { repeat: false, alt: false, last: 0 }; inner.last = chain; i++; }
    else if (c === '\\') { const e = s[i + 1]; i += 2; if ((e === 'p' || e === 'P' || e === 'u' || e === 'k') && (s[i] === '{' || s[i] === '<')) { const j = s.indexOf(s[i] === '{' ? '}' : '>', i); i = j < 0 ? s.length : j + 1; } }
    else if (c === '[') { let j = i + 1; if (s[j] === '^') j++; if (s[j] === ']') j++; while (j < s.length && s[j] !== ']') j += s[j] === '\\' ? 2 : 1; i = j + 1; }
    else i++;
    const atom = s.slice(at, i); const repeat = quantifier();
    if (inner && repeat && (inner.repeat || inner.alt)) return 'it repeats a group that itself repeats or has alternatives, which can take time that doubles with every character of a name (catastrophic backtracking)';
    const apart = repeat && !inner && chain === 1 && lastAtom && opposite(lastAtom, atom);
    const next = apart ? 1 : repeat ? chain + 1 : inner && !inner.alt ? inner.last : 0;
    if (next > MAX_CHAIN) return 'it has two repeated parts in a row that can match the same characters, which multiply each other\'s work on a name that does not match';
    lastAtom = repeat && !inner ? atom : null;
    const top = stack.at(-1); if (repeat || inner?.repeat) top.repeat = true;
    chain = next;
  }
  return null;
}

/** A policy pattern as a regular expression, or the reason it cannot be used. Unsafe patterns are refused, never run. */
export function compilePattern(p) {
  const unsafe = unsafePattern(p); if (unsafe) return { error: `${unsafe}. Write it without nested repetition, and put a literal between repeated parts, as in [A-Z]+-\\d+` };
  try { return { re: new RegExp(p, 'u') }; } catch (e) { return { error: `it is not a valid regular expression (${clip(e.message, 160)})` }; }
}
const subjectOf = (d, c) => c.subject ?? (d.items[c.item] ? `${c.item}: ${d.items[c.item].title}` : null);

/** Branch names DevPilot would deliver from, and subjects of commits waiting for delivery, against naming.branch and naming.commit. */
export function namingViolations(ctx, d, naming) {
  const out = []; const branch = naming?.branch ?? []; const commit = naming?.commit ?? []; if (!branch.length && !commit.length) return out;
  const compiled = (list, field) => list.map((p) => ({ p, ...compilePattern(p) })).filter((x) => { if (x.error) out.push({ code: 'POLICY_PATTERN_INVALID', field, message: `${field} has a pattern that cannot be used: ${x.error}`, remediation: `Correct the pattern ${JSON.stringify(clip(String(x.p), MAX_PATTERN))} in the policy` }); return !x.error; });
  const b = compiled(branch, 'policy.naming.branch'); const m = compiled(commit, 'policy.naming.commit');
  // Names stay bounded too, so even a pattern that passes the check above runs on a short text.
  const miss = (list, name) => list.filter((x) => !x.re.test(String(name).slice(0, MAX_SUBJECT)));
  if (b.length) {
    const names = uniq(ctx.config.delivery.routes.map((r) => (r.strategy === 'frozen-source' ? r.source || ctx.git?.branch() || '' : `devpilot/${r.id}/1`)).filter(Boolean));
    for (const n of names) for (const x of miss(b, n)) out.push({ code: 'BRANCH_NAME', field: 'policy.naming.branch', branch: n, message: `Delivery would push the branch "${n}", which does not match ${JSON.stringify(x.p)}`, remediation: n.startsWith('devpilot/') ? 'Allow the delivery branches devpilot/<route>/<n> in the pattern, or deliver from a source branch whose name matches (delivery.routes[].source)' : `Rename the branch "${n}" to match, or change delivery.routes` });
  }
  if (m.length) {
    const waiting = Object.values(d?.commits ?? {}).filter((c) => ['verified', 'accepted'].includes(c.status) && !Object.values(c.routes ?? {}).some((r) => r?.status === 'merged')).slice(-200);
    for (const c of waiting) { const s = subjectOf(d, c); if (s === null) continue; for (const x of miss(m, s)) { out.push({ code: 'COMMIT_NAME', field: 'policy.naming.commit', commit: c.sha, message: `Commit ${String(c.sha).slice(0, 10)} "${clip(s, 80)}" does not match ${JSON.stringify(x.p)}`, remediation: c.item ? `The subject is "<task ID>: <title>". Change the title of ${c.item} and commit again, or change the pattern` : 'Reword the commit, or leave it out of delivery' }); if (out.length >= MAX_FOUND) return out; } }
  }
  return out;
}

/** Does this check run the tool? A word of its command, without folder or extension, names it. */
export const runsTool = (unit, tool) => { const t = String(tool).toLowerCase().split('/').pop(); return (unit.command ?? []).some((a) => { const w = toPosix(String(a)).toLowerCase(); return w === t || w.split('/').pop().replace(/\.(?:cmd|exe|bat|ps1|js|cjs|mjs)$/, '') === t; }); };
