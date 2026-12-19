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

/** A policy pattern as a regular expression, or the reason it cannot be used. The text it is tested on is short (clipped). */
export function compilePattern(p) { try { return { re: new RegExp(p, 'u') }; } catch (e) { return { error: clip(e.message, 160) }; } }
const subjectOf = (d, c) => c.subject ?? (d.items[c.item] ? `${c.item}: ${d.items[c.item].title}` : null);

/** Branch names DevPilot would deliver from, and subjects of commits waiting for delivery, against naming.branch and naming.commit. */
export function namingViolations(ctx, d, naming) {
  const out = []; const branch = naming?.branch ?? []; const commit = naming?.commit ?? []; if (!branch.length && !commit.length) return out;
  const compiled = (list, field) => list.map((p) => ({ p, ...compilePattern(p) })).filter((x) => { if (x.error) out.push({ code: 'POLICY_PATTERN_INVALID', field, message: `${field} has a pattern that is not a valid regular expression (${x.error})`, remediation: `Correct the pattern ${JSON.stringify(x.p)} in the policy` }); return !x.error; });
  const b = compiled(branch, 'policy.naming.branch'); const m = compiled(commit, 'policy.naming.commit');
  const miss = (list, name) => list.filter((x) => !x.re.test(clip(name, 200)));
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
