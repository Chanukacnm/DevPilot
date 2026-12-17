// Scans for names that must never appear in this project: file contents, file names, staged changes, history and commit
// messages. The names come from a private file at run time. Results say where a match is, never which name matched.
import fs from 'node:fs';
import path from 'node:path';
import { fail, insideRoot } from './util.mjs';

export function loadTerms(ctx, file = ctx.config?.identity.termsFile || process.env.DEVPILOT_IDENTITY_TERMS) {
  if (!file) return [];
  const abs = path.resolve(ctx.root, file);
  let inside = true; try { insideRoot(ctx.root, abs); } catch { inside = false; }
  if (inside && ctx.git?.isRepo() && ctx.git.try(['ls-files', '--error-unmatch', '--', abs]) !== null) fail('TERMS_TRACKED', 'The protected terms file is tracked by Git. Keep it outside the repository.');
  let text; try { text = fs.readFileSync(abs, 'utf8'); } catch { fail('TERMS_MISSING', 'The protected terms file could not be read, so nothing can be cleared for commit.'); }
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Matches a term in any letter case, also when its words are joined or separated differently. */
export const termPattern = (term) => new RegExp(term.split(/[\s_-]+/).map(escape).join('[\\s_.-]*'), 'i');

export function scanText(ctx, text, terms = loadTerms(ctx)) {
  return terms.filter((t) => termPattern(t).test(text)).length;
}

export function scanRepository(ctx, { terms = loadTerms(ctx), history = true } = {}) {
  if (!terms.length) return { ok: false, scanned: 0, matches: [], reason: 'No protected terms were supplied, so nothing was checked' };
  const patterns = terms.map(termPattern); const matches = []; let scanned = 0;
  const test = (where, text) => { scanned++; const n = patterns.filter((p) => p.test(text)).length; if (n) matches.push({ where, count: n }); };
  const files = ctx.git.zlist(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  for (const f of files) {
    test(`file name #${files.indexOf(f) + 1}`, f);
    const p = path.join(ctx.root, f);
    let buf; try { buf = fs.readFileSync(p); } catch { continue; }
    test(patterns.some((x) => x.test(f)) ? 'a file with a matching name' : f, buf.toString(buf.includes(0) ? 'latin1' : 'utf8'));
  }
  for (const f of ctx.git.staged()) { const t = ctx.git.try(['show', `:${f}`]); if (t !== null) test(`staged: ${f}`, t); }
  if (history && ctx.git.head()) {
    for (const sha of ctx.git.lines(['rev-list', '--all'])) {
      test(`commit ${sha.slice(0, 10)} message or author`, ctx.git.text(['show', '-s', '--format=%an %ae %cn %ce%n%B', sha]));
      test(`commit ${sha.slice(0, 10)} content`, ctx.git.text(['show', '--format=', '--no-color', '--text', '-m', sha]));
    }
    test('branch and tag names', ctx.git.text(['for-each-ref', '--format=%(refname)']));
  }
  return { ok: matches.length === 0, scanned, terms: terms.length, matches };
}
