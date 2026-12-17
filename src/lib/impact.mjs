// Test impact analysis: which files can change the result of a test?
//
// The answer for each test is its "closure": the test file, everything it imports directly or indirectly, and any
// project file it names in a string (fixtures, templates, scripts it starts). When something cannot be worked out, the
// closure is marked uncertain and then covers the whole project, so doubt always means more testing, never less.
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { matchesAny, sha256, toPosix } from './util.mjs';

const JS = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const PY = /\.pyi?$/i;
const JS_TRY = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.vue', '.svelte', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs', '/index.cjs'];
const BUILTIN = new Set(builtinModules);
const DOCS = ['**/*.md', '**/LICENSE*', '**/CHANGELOG*', 'docs/**'];
const MAX_TEXT = 2 * 1024 * 1024;

/** Blank out comments while keeping strings, so commented-out imports do not count. */
function stripJsComments(src) {
  let out = ''; let i = 0; let quote = null;
  while (i < src.length) {
    const c = src[i]; const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') { out += n ?? ''; i += 2; continue; }
      if (c === quote || (c === '\n' && quote !== '`')) quote = null;
      i++; continue;
    }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 2; out += ' '; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    out += c; i++;
  }
  return out;
}

function parseJs(src) {
  // A comment stripper can misread a regular expression that contains quotes. Reading both versions keeps every real
  // import: an extra one only widens the closure.
  const specs = new Set(); const strings = new Set(); let dynamic = false;
  const code = stripJsComments(src);
  for (const text of [code, src]) {
    for (const m of text.matchAll(/\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g)) specs.add(m[2]);
    for (const m of text.matchAll(/\bimport\s*(['"])([^'"\n]+)\1/g)) specs.add(m[2]);
    for (const m of text.matchAll(/\b(?:import|require|require\.resolve|import\.meta\.resolve|jest\.(?:mock|requireActual)|vi\.(?:mock|importActual))\s*\(\s*(['"`])([^'"`\n$]+)\1/g)) specs.add(m[2]);
  }
  for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*([^)\s'"`][^)]*|`[^`]*\$\{[^`]*`)\)/g)) if (!/^\s*$/.test(m[1])) dynamic = true;
  if (/\bimport\.meta\.glob\b|\brequire\.context\b/.test(code)) dynamic = true;
  for (const m of code.matchAll(/(['"`])((?:[^'"`\\\n]|\\.){2,240})\1/g)) if (/[./\\]/.test(m[2]) && !/[\s<>|*?${}]/.test(m[2])) strings.add(m[2]);
  return { specs: [...specs], strings: [...strings], dynamic };
}

function parsePy(src) {
  const specs = new Set(); const strings = new Set();
  const code = src.replace(/^\s*#.*$/gm, '');
  for (const m of code.matchAll(/^\s*from\s+(\.*[\w.]*)\s+import\s+(\([^)]*\)|[^\n#]+)/gm)) {
    specs.add(m[1]);
    for (const n of m[2].replace(/[()]/g, '').split(',')) { const name = n.trim().split(/\s+as\s+/)[0].trim(); if (/^\w+$/.test(name)) specs.add(`${m[1]}${m[1].endsWith('.') ? '' : '.'}${name}`); }
  }
  for (const m of code.matchAll(/^\s*import\s+([^\n#]+)/gm)) for (const n of m[1].split(',')) { const name = n.trim().split(/\s+as\s+/)[0].trim(); if (/^[\w.]+$/.test(name)) specs.add(name); }
  for (const m of code.matchAll(/(['"])((?:[^'"\\\n]|\\.){2,240})\1/g)) if (/[./\\]/.test(m[2]) && !/[\s<>|*?{}]/.test(m[2])) strings.add(m[2]);
  return { specs: [...specs], strings: [...strings], dynamic: /\b(?:importlib\.import_module|__import__)\s*\(/.test(code) };
}

export class ImpactGraph {
  /** files: every project file, as forward-slash paths relative to dir. */
  constructor(dir, files, { mappings = [], broadTriggers = [] } = {}) {
    this.dir = dir;
    this.files = new Set(files);
    this.sorted = [...files].sort();
    this.mappings = mappings;
    this.triggers = this.sorted.filter((f) => matchesAny(f, broadTriggers));
    this.parsed = new Map(); this.hashes = new Map(); this.closures = new Map(); this.folders = new Set();
    for (const f of files) { let d = path.posix.dirname(f); while (d !== '.' && !this.folders.has(d)) { this.folders.add(d); d = path.posix.dirname(d); } }
    this.loadPackages();
  }

  text(f) { try { const p = path.join(this.dir, f); return fs.statSync(p).size > MAX_TEXT ? null : fs.readFileSync(p, 'utf8'); } catch { return null; } }
  json(f) { try { return JSON.parse((this.text(f) ?? '').replace(/^\uFEFF/, '').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/,(\s*[}\]])/g, '$1')); } catch { return null; } }
  hash(f) {
    if (!this.hashes.has(f)) { let h; try { h = sha256(fs.readFileSync(path.join(this.dir, f))); } catch { h = 'missing'; } this.hashes.set(f, h); }
    return this.hashes.get(f);
  }

  loadPackages() {
    this.external = new Set(); this.local = new Map(); this.aliases = [];
    for (const f of this.sorted) {
      const name = path.posix.basename(f); const dir = path.posix.dirname(f);
      if (name === 'package.json') {
        const p = this.json(f); if (!p) continue;
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const d of Object.keys(p[k] ?? {})) this.external.add(d);
        if (p.name) this.local.set(p.name, dir);
        for (const [k, v] of Object.entries(p.imports ?? {})) for (const t of [v].flat().flatMap((x) => (x && typeof x === 'object' ? Object.values(x) : [x]))) if (typeof t === 'string') this.aliases.push([k, path.posix.join(dir, t)]);
      } else if (/^(ts|js)config.*\.json$/.test(name)) {
        const o = this.json(f)?.compilerOptions; if (!o) continue;
        const base = path.posix.join(dir, toPosix(o.baseUrl ?? '.'));
        for (const [k, v] of Object.entries(o.paths ?? {})) for (const t of [v].flat()) this.aliases.push([k, path.posix.join(base, toPosix(t))]);
      }
    }
  }

  resolveFile(p) {
    const base = path.posix.normalize(p);
    for (const s of JS_TRY) if (this.files.has(base + s)) return [base + s];
    // TypeScript sources imported by their compiled name: "./a.js" for a.ts
    const swap = base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2');
    if (swap !== base) { if (this.files.has(swap)) return [swap]; if (this.files.has(swap.replace(/ts$/, 'tsx'))) return [swap.replace(/ts$/, 'tsx')]; }
    return null;
  }

  under(folder) { return this.sorted.filter((f) => folder === '.' || f.startsWith(`${folder}/`)); }

  resolveJs(from, spec) {
    const clean = spec.split(/[?#]/)[0] || spec;
    if (clean.startsWith('.')) return this.resolveFile(path.posix.join(path.posix.dirname(from), clean)) ?? 'unknown';
    if (clean.startsWith('/')) return this.resolveFile(clean.slice(1)) ?? 'unknown';
    if (/^[a-z]+:/i.test(clean)) return [];
    let matched = false;
    for (const [k, target] of this.aliases) {
      const star = k.indexOf('*');
      const hit = star < 0 ? spec === k : spec.startsWith(k.slice(0, star)) && spec.endsWith(k.slice(star + 1));
      if (!hit) continue;
      matched = true;
      const found = this.resolveFile(star < 0 ? target : target.replace('*', spec.slice(star, spec.length - (k.length - star - 1))));
      if (found) return found;
    }
    const root = clean.split('/').slice(0, clean.startsWith('@') ? 2 : 1).join('/');
    if (this.local.has(root)) return this.under(this.local.get(root));
    if (BUILTIN.has(root) || this.external.has(root)) return []; // versions are covered by the lockfile, a broad trigger
    return matched ? 'unknown' : fs.existsSync(path.join(this.dir, 'node_modules', root)) ? [] : 'unknown';
  }

  resolvePy(from, spec) {
    const dots = /^\.+/.exec(spec)?.[0].length ?? 0;
    const rest = spec.slice(dots).split('.').filter(Boolean);
    const roots = [];
    if (dots) { let d = path.posix.dirname(from); for (let i = 1; i < dots; i++) d = path.posix.dirname(d); roots.push(d); } else {
      roots.push('.', 'src'); let d = path.posix.dirname(from); while (d !== '.') { roots.push(d); d = path.posix.dirname(d); }
    }
    const out = new Set();
    for (const r of roots) {
      for (let n = rest.length; n >= 0; n--) {
        const p = path.posix.join(r, ...rest.slice(0, n));
        const hits = [`${p}.py`, path.posix.join(p, '__init__.py')].filter((x) => this.files.has(x));
        if (n > 0 || dots) hits.forEach((h) => out.add(h));
        if (hits.length && n > 0) { for (let k = 1; k < n; k++) { const init = path.posix.join(r, ...rest.slice(0, k), '__init__.py'); if (this.files.has(init)) out.add(init); } break; }
      }
    }
    return [...out]; // nothing found means a third-party package, covered by the dependency files
  }

  /** Files that `f` uses directly, and whether anything about it could not be worked out. */
  direct(f) {
    if (this.parsed.has(f)) return this.parsed.get(f);
    const res = { deps: new Set(), uncertain: null };
    this.parsed.set(f, res);
    const isJs = JS.test(f); const isPy = PY.test(f);
    if (!isJs && !isPy) return res; // data files have no imports. Other languages are handled in closure()
    const src = this.text(f);
    if (src === null) { res.uncertain = `${f} could not be read`; return res; }
    const p = isJs ? parseJs(src) : parsePy(src);
    if (p.dynamic) res.uncertain = `${f} loads modules by a computed name`;
    for (const s of p.specs) {
      const r = isJs ? this.resolveJs(f, s) : this.resolvePy(f, s);
      if (r === 'unknown') res.uncertain ??= `${f} imports "${s}", which could not be found`;
      else r.forEach((x) => res.deps.add(x));
    }
    for (const s of p.strings) {
      const rel = toPosix(s).replace(/^file:/, '');
      for (const c of [path.posix.join(path.posix.dirname(f), rel), path.posix.normalize(rel.replace(/^\//, ''))]) {
        if (this.files.has(c)) res.deps.add(c);
        else if (c !== '.' && !c.startsWith('..') && this.folders.has(c.replace(/\/$/, '')) && /\//.test(rel)) this.under(c.replace(/\/$/, '')).forEach((x) => res.deps.add(x));
      }
    }
    if (isPy) { let d = path.posix.dirname(f); for (;;) { const c = path.posix.join(d, 'conftest.py'); if (this.files.has(c) && c !== f) res.deps.add(c); if (d === '.') break; d = path.posix.dirname(d); } }
    return res;
  }

  /** Everything that can change the result of a check. */
  closure(unit) {
    if (this.closures.has(unit.id)) return this.closures.get(unit.id);
    const files = new Set(); let uncertain = null;
    if (unit.file) {
      const queue = [unit.file];
      while (queue.length) {
        const f = queue.pop(); if (files.has(f)) continue; files.add(f);
        const d = this.direct(f); uncertain ??= d.uncertain; queue.push(...d.deps);
      }
      if (!JS.test(unit.file) && !PY.test(unit.file)) uncertain ??= `dependencies of ${path.posix.extname(unit.file) || 'this kind of'} files are not analysed`;
    } else for (const f of this.sorted) if (matchesAny(f, unit.inputs ?? ['**'])) files.add(f);
    for (const m of this.mappings) if (m.units.some((u) => u === '*' || u === unit.id || (unit.file && matchesAny(unit.file, u)))) for (const f of this.sorted) if (matchesAny(f, m.paths)) files.add(f);
    if (uncertain) for (const f of this.sorted) if (!matchesAny(f, DOCS)) files.add(f);
    for (const t of this.triggers) files.add(t);
    const res = { files, uncertain };
    this.closures.set(unit.id, res);
    return res;
  }

  contentHash(unit) {
    return sha256([...this.closure(unit).files].sort().map((f) => `${f}\0${this.hash(f)}`).join('\n'));
  }
}
