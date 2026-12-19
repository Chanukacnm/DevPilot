// Test impact analysis: which files can change the result of a test?
//
// The answer for each test is its "closure": the test file, everything it imports directly or indirectly, the settings
// of its test runner, and any project file it names (fixtures, templates, scripts it starts). When something cannot be worked out, the
// closure is marked uncertain and then covers the whole project, so doubt always means more testing, never less.
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { globToRegExp, matchesAny, sha256, toPosix, uniq } from './util.mjs';

const JS = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const PY = /\.pyi?$/i;
const MARKUP = /\.(?:html?|css|svg|xml|md|ya?ml)$/i; // can name other files
const SHELL = /\.(?:sh|bash|ps1|psm1|bat|cmd)$/i; // names files literally, unless a path is built from a variable
const OPAQUE = /\.(?:s[ac]ss|less|styl|rb|php|go|rs|java|kt|cs|lua|pl)$/i; // loads others in ways that are not worked out here
/** A script's own folder, written in the ways shells know. It is the same as a path beside the script. */
const HERE = /%~dp0\\?|\$PSScriptRoot[\\/]?|"?\$\(\s*dirname\s+(?:--\s+)?"?\$(?:0|\{BASH_SOURCE\[0\]\}|BASH_SOURCE)"?\s*\)"?\/?|\$\{0%\/\*\}\/?/g;
const JS_TRY = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.vue', '.svelte', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs', '/index.cjs'];
const BUILTIN = new Set(builtinModules);
/** Settings of test runners. They name setup files and plugins that every test depends on. */
const RUNNER = /(^|\/)(?:(?:vite|vitest|jest|playwright|cypress|babel|webpack|karma|ava|wdio)(?:\.[\w-]+)*\.config\.(?:[cm]?[jt]s|json)|\.mocharc(?:\.[cm]?js|\.json|\.ya?ml)?|\.babelrc(?:\.[cm]?js|\.json)?|package\.json)$/;
const MAX_TEXT = 2 * 1024 * 1024;

/**
 * Two copies of the source with the same length, so that positions match: `code` without comments, and `bare` without
 * comments and without the content of strings. Imports are looked for in `bare`, so an import written inside a string (a
 * fixture that a test writes) does not count, and their names are read from `code`. `open` says that the text ended
 * inside a comment or string, which means that something was misread.
 */
function stripJs(src) {
  const code = []; const bare = []; let i = 0; let open = false; let last = '';
  const keep = (from, to, blankBare) => { for (let k = from; k < to; k++) { const c = src[k]; code.push(c); bare.push(blankBare && c !== '\n' ? ' ' : c); } };
  const blank = (from, to) => { for (let k = from; k < to; k++) { const c = src[k] === '\n' ? '\n' : ' '; code.push(c); bare.push(c); } };
  const stringEnd = (from, q) => { // position behind the closing quote
    for (let k = from; k < src.length; k++) {
      if (src[k] === '\\') { k++; continue; }
      if (src[k] === q) return k + 1;
      if (src[k] === '\n' && q !== '`') return k;
      if (q === '`' && src[k] === '$' && src[k + 1] === '{') { let depth = 1; k += 2; while (k < src.length && depth) { if (src[k] === '`') k = stringEnd(k + 1, '`'); else { if (src[k] === '{') depth++; else if (src[k] === '}') depth--; k++; } } k--; }
    }
    open = true; return src.length;
  };
  while (i < src.length) {
    const c = src[i]; const n = src[i + 1];
    if (c === '/' && n === '/') { const end = src.indexOf('\n', i); blank(i, end < 0 ? src.length : end); i = end < 0 ? src.length : end; continue; }
    if (c === '/' && n === '*') { const end = src.indexOf('*/', i + 2); if (end < 0) open = true; const to = end < 0 ? src.length : end + 2; blank(i, to); i = to; continue; }
    if (c === '/' && (/[(,=:[!&|?{};+\-*%~^<>]/.test(last) || !last || /\b(?:return|typeof|case|in|of|do|else|void|delete|await|yield)\s*$/.test(code.slice(-12).join('')))) {
      let j = i + 1; let set = false;
      for (; j < src.length && src[j] !== '\n'; j++) { if (src[j] === '\\') { j++; continue; } if (src[j] === '[') set = true; else if (src[j] === ']') set = false; else if (src[j] === '/' && !set) break; }
      if (src[j] === '/') { keep(i, j + 1, true); i = j + 1; last = '/'; continue; }
    }
    if (c === '"' || c === "'" || c === '`') { const end = stringEnd(i + 1, c); code.push(c); bare.push(c); keep(i + 1, Math.max(i + 1, end - 1), true); if (end - 1 > i) { code.push(src[end - 1]); bare.push(src[end - 1]); } i = Math.max(end, i + 1); last = c; continue; }
    if (!/\s/.test(c)) last = c;
    code.push(c); bare.push(c); i++;
  }
  return { code: code.join(''), bare: bare.join(''), open };
}

/** The arguments of a call, split at the top level. `at` is the position behind the opening bracket. */
function callArgs(text, at) {
  const out = []; let depth = 0; let quote = null; let from = at;
  for (let i = at; i < text.length && i < at + 2000; i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (c === ')' && !depth) { out.push(text.slice(from, i).trim()); return out.filter(Boolean); } else if (')]}'.includes(c)) depth--;
    else if (c === ',' && !depth) { out.push(text.slice(from, i).trim()); from = i + 1; }
  }
  return null;
}
/** Template texts with every changing part replaced by a star. Parts can hold templates of their own. */
function templates(code) {
  const out = [];
  const read = (i) => { // i is behind the opening quote. Returns the position behind the closing one
    let text = '';
    while (i < code.length) {
      const c = code[i];
      if (c === '\\') { text += code[i + 1] ?? ''; i += 2; continue; }
      if (c === '`') { out.push(text); return i + 1; }
      if (c !== '$' || code[i + 1] !== '{') { text += c; i++; continue; }
      let depth = 1; let quote = null; i += 2; text += '*';
      while (i < code.length && depth) {
        const x = code[i];
        if (quote) { if (x === '\\') i++; else if (x === quote || x === '\n') quote = null; i++; continue; }
        if (x === '`') { i = read(i + 1); continue; }
        if (x === '"' || x === "'") quote = x; else if (x === '{') depth++; else if (x === '}') depth--;
        i++;
      }
    }
    return i;
  };
  let quote = null;
  for (let i = 0; i < code.length;) {
    const c = code[i];
    if (quote) { if (c === '\\') i++; else if (c === quote || c === '\n') quote = null; i++; continue; }
    if (c === '`') { i = read(i + 1); continue; }
    if (c === '"' || c === "'") quote = c;
    i++;
  }
  return out;
}
/** Could this text be the name of a file? Sentences and addresses are left out. */
const pathLike = (x) => /[/\\]|\.\w+$/.test(x) && x.length <= 240 && !/[\n<>|"':;=,!#&]/.test(x) && (!/\s/.test(x) || /\.\w+$/.test(x));
// Top-level names of the Python standard library that projects most often also use for their own files.
const PY_STD = new Set(('__future__ abc argparse array ast asyncio base64 bisect builtins calendar cmd code codecs collections concurrent configparser contextlib contextvars copy csv ctypes curses dataclasses datetime dbm decimal difflib dis email encodings enum errno faulthandler filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib gzip hashlib heapq hmac html http imaplib importlib inspect io ipaddress itertools json keyword linecache locale logging lzma mailbox math mimetypes mmap multiprocessing netrc numbers operator optparse os pathlib pdb pickle pkgutil platform plistlib poplib posixpath pprint profile pstats queue quopri random re readline reprlib resource sched secrets select selectors shelve shlex shutil signal site smtplib socket socketserver sqlite3 ssl stat statistics string struct subprocess sys sysconfig tarfile tempfile textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc types typing unicodedata unittest urllib uuid venv warnings wave weakref webbrowser winreg wsgiref xml xmlrpc zipapp zipfile zipimport zlib zoneinfo').split(' '));
const literal = (a) => /^(['"`])((?:(?!\1)[^\\$]|\\.)*)\1$/.exec(a)?.[2] ?? null;

/** Runner settings as text with quoted names: <rootDir>, YAML values, list items and flow lists. */
const unq = (x) => x.trim().replace(/^(['"])(.*)\1$/, '$2');
const settingsText = (src) => src.replace(/<rootDir>\/?/g, './').replace(/(?:^|[ \t]+)#[^\n'"]*$/gm, '').replace(/\[[^\]]*\]/g, (m) => m.replace(/\s*\n\s*/g, ' '))
  .replace(/^([ \t]*-?[ \t]*[\w-]+[ \t]*:[ \t]*)\[([^\]\n]*)\][ \t]*$/gm, (m, k, l) => `${k}${l.split(',').map((x) => `"${unq(x)}"`).join(', ')}`)
  .replace(/^([ \t]*-?[ \t]*[\w-]+[ \t]*:[ \t]*)([^'"\s[{][^\n#]*)$/gm, '$1"$2"')
  .replace(/^([ \t]*-[ \t]+)([^'"\s][^\n#:]*)$/gm, '$1"$2"');
/** Names of files in strings: whole paths, paths put together from parts, and paths with a changing part as a pattern. */
function fileNames(code, { python = false } = {}) {
  const names = new Set(); const patterns = new Set(); let everything = false;
  // A pattern says something only with a fixed folder or a fixed start of the name. "*/*.md" fits nearly any file of that
  // kind, and such names are mostly made for writing. They are left to the full run before delivery.
  const specific = (x) => x.split('/').some((s) => s && !/[*?]/.test(s) && !/^\.{1,2}$/.test(s)) || /^[^*?.][^*?]*[*?]/.test(x.split('/').at(-1));
  const add = (v) => { const x = v.replace(/\\\\/g, '/'); if (!/[*?]/.test(x)) names.add(x); else if (specific(x)) patterns.add(x); };
  for (const m of code.matchAll(/(['"])((?:(?!\1)[^\\\n]|\\.){2,240})\1/g)) if (/[./\\]/.test(m[2]) && !/[<>|{}]/.test(m[2])) { add(m[2]); if (/\s/.test(m[2])) for (const w of m[2].split(/\s+/)) if (pathLike(w) && /\w/.test(w)) add(w); }
  if (!python) for (const x of templates(code)) if (pathLike(x) && /\w/.test(x)) add(x);
  if (python) for (const m of code.matchAll(/\b[fF](['"])((?:(?!\1)[^\\\n]|\\.){2,240})\1/g)) { const x = m[2].replace(/\{[^}]*\}/g, '*'); if (pathLike(x) && /\w/.test(x)) add(x); }
  // Names kept in a constant of the same file count like the text itself.
  const consts = new Map([...code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"\n]{1,200})\2\s*[;\n]/g)].map((m) => [m[1], m[3]]));
  // path.join(here, 'fixtures', name): the known parts are kept, an unknown one in between can be anything.
  for (const m of code.matchAll(/\b(?:exec(?:Sync)?|join|resolve|joinpath|readdir(?:Sync)?|opendir(?:Sync)?|listdir|scandir|readFile(?:Sync)?|createReadStream|openSync|open|existsSync|Path|URL|spawn(?:Sync)?|execFile(?:Sync)?|fork|globSync|glob)\s*\(/g)) {
    const args = callArgs(code, m.index + m[0].length); if (!args?.length) continue;
    const listing = /^(?:readdir|opendir|listdir|scandir)/.test(m[0]); if (listing && /^(?:__dirname|import\.meta\.dirname|process\.cwd\(\)|os\.getcwd\(\)|(['"])\.?\/?\1)$/.test(args[0])) everything = true;
    const parts = args.map((x) => literal(x) ?? consts.get(x) ?? (/^`/.test(x) ? templates(x)[0] ?? null : null)); const known = parts.findIndex((x) => x !== null); if (known < 0) continue;
    const joined = /^(?:join|resolve|joinpath)/.test(m[0]) ? parts.slice(known).map((x) => x ?? '*').join('/').replace(/(?:\/\*)+$/, '/') : parts[known];
    // A command line names its programs and files as words.
    if (joined && /^(?:exec|spawn)/.test(m[0]) && /\s/.test(joined)) { for (const w of joined.split(/\s+/)) if (pathLike(w) && /\w/.test(w)) add(w); continue; }
    if (joined && joined !== '.' && joined !== '..' && !/[\n<>|:]/.test(joined)) add(joined.replace(/\/{2,}/g, '/'));
  }
  if (python) for (const m of code.matchAll(/(?:\/\s*[fr]?(['"])[^'"\n]+\1\s*)+/g)) add([...m[0].matchAll(/(['"])([^'"\n]+)\1/g)].map((x) => x[2]).join('/').replace(/\{[^}]*\}/g, '*'));
  return { names: [...names], patterns: [...patterns], everything };
}

const LOADER = /(?<![\w$.])(?:import|require|require\.resolve|import\.meta\.resolve|jest\.(?:mock|doMock|unstable_mockModule|requireActual|requireMock)|vi\.(?:mock|doMock|importActual|importMock)|createRequire\s*\([^)]*\))\s*\(/g;
function parseJs(src) {
  const specs = new Set(); const patterns = new Set(); let dynamic = false;
  const { code, bare, open } = stripJs(src); if (open) dynamic = true;
  const quoted = (at) => /^(['"])((?:(?!\1)[^\\\n]|\\.)*)\1/.exec(code.slice(at, at + 400))?.[2];
  for (const m of bare.matchAll(/\b(?:from|import)\s*(?=['"])/g)) { const name = quoted(m.index + m[0].length); if (name) specs.add(name); }
  // A module is known only when its name is one complete text. A template with changing parts is a pattern of files.
  // Everything else is worked out while the program runs.
  for (const m of bare.matchAll(LOADER)) {
    const args = callArgs(code, m.index + m[0].length); if (args && !args.length) continue;
    const name = args && literal(args[0]); const shape = !name && args && /^`[^`]*`$/.test(args[0]) ? templates(args[0])[0] : null;
    if (name) specs.add(name); else if (shape && /^\.{1,2}\/.+\w/.test(shape)) patterns.add(shape); else dynamic = true;
  }
  if (/\bimport\.meta\.glob\b|\brequire\.context\b/.test(bare)) dynamic = true;
  for (const m of bare.matchAll(/(?:(?:const|let|var)\s+([\w$]+)\s*=\s*)?(?:[\w$]+\.)?createRequire\s*\(/g)) if (m[1] !== 'require') dynamic = true;
  const named = fileNames(code);
  return { specs: [...specs], ...named, imported: [...patterns], dynamic };
}

function parsePy(src) {
  const specs = new Set(); const code = src.replace(/^\s*#.*$/gm, '');
  for (const m of code.matchAll(/(?:^|[;:])[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#;]+)/gm)) {
    specs.add(m[1]);
    for (const n of m[2].replace(/[()]/g, '').split(',')) { const name = n.trim().split(/\s+as\s+/)[0].trim(); if (/^\w+$/.test(name)) specs.add(`${m[1]}${m[1].endsWith('.') ? '' : '.'}${name}`); }
  }
  for (const m of code.matchAll(/(?:^|[;:])[ \t]*import[ \t]+([^\n#;]+)/gm)) for (const n of m[1].split(',')) { const name = n.trim().split(/\s+as\s+/)[0].trim(); if (/^[\w.]+$/.test(name)) specs.add(name); }
  return { specs: [...specs], ...fileNames(code, { python: true }), dynamic: /\b(?:import_module|__import__|spec_from_file_location|run_path|run_module)\s*\(/.test(code) };
}

/** Files that change what a user sees, when a visual check does not name its own inputs. */
export const FRONTEND_GLOBS = ['**/*.{tsx,jsx,vue,svelte,astro,html,htm,css,scss,sass,less,styl}', '**/{components,pages,views,screens,layouts,styles,public,assets}/**'];
/**
 * The changed files that can change a screen, for a visual check. Its own inputs are the project's frontend patterns;
 * without them (or with the default "**") the patterns above are used. Data files and Markdown are left out either way.
 */
export function frontendChanges(changed, unit = {}) {
  const own = Array.isArray(unit.inputs) && unit.inputs.length && !(unit.inputs.length === 1 && unit.inputs[0] === '**') ? unit.inputs : FRONTEND_GLOBS;
  return changed.filter((f) => matchesAny(f, own) && !/\.(?:md|mdx|txt)$/i.test(f) && !/(^|\/)\.devpilot\//.test(f));
}

const uniqList = (l) => [...new Set(l)];
export class ImpactGraph {
  /** files: every project file, as forward-slash paths relative to dir. */
  constructor(dir, files, { mappings = [], broadTriggers = [] } = {}) {
    this.dir = dir;
    this.files = new Set(files);
    this.sorted = [...files].sort();
    this.mappings = mappings;
    this.triggers = this.sorted.filter((f) => matchesAny(f, broadTriggers));
    this.parsed = new Map(); this.hashes = new Map(); this.stamps = new Map(); this.closures = new Map(); this.folders = new Set();
    for (const f of files) { let d = path.posix.dirname(f); while (d !== '.' && !this.folders.has(d)) { this.folders.add(d); d = path.posix.dirname(d); } }
    this.base = new Map(); this.folderBase = new Map();
    const index = (m, p) => { const k = path.posix.basename(p); if (m.has(k)) m.get(k).push(p); else m.set(k, [p]); }; for (const f of this.sorted) index(this.base, f); for (const f of this.folders) index(this.folderBase, f);
    // Where Python looks for top-level packages: the top, src, folders with manage.py and the configured pythonpath.
    this.pyDirs = new Set(this.sorted.filter((f) => PY.test(f)).flatMap((f) => { const out = []; let d = path.posix.dirname(f); while (d !== '.') { out.push(d); d = path.posix.dirname(d); } return out; }));
    this.pyRoots = uniqList(['.', 'src', ...this.sorted.filter((f) => /(^|\/)manage\.py$/.test(f)).map((f) => path.posix.dirname(f)), ...this.pythonPath()]);
    this.loadPackages();
    // package.json counts as runner settings only where it has a section for a test runner.
    this.runners = this.sorted.filter((f) => RUNNER.test(f) && (!/(^|\/)package\.json$/.test(f) || /"(?:jest|mocha|ava|vitest|c8|nyc)"\s*:/.test(this.text(f) ?? '')));
  }

  text(f) { try { const p = path.join(this.dir, f); return fs.statSync(p).size > MAX_TEXT ? null : fs.readFileSync(p, 'utf8'); } catch { return null; } }
  json(f) { try { return JSON.parse((this.text(f) ?? '').replace(/^\uFEFF/, '').replace(/^[ \t]*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/,(\s*[}\]])/g, '$1')); } catch { return null; } }
  hash(f) {
    if (!this.hashes.has(f)) { this.stamps.set(f, this.stamp(f)); let h; try { h = sha256(fs.readFileSync(path.join(this.dir, f))); } catch { h = 'missing'; } this.hashes.set(f, h); }
    return this.hashes.get(f);
  }

  stamp(f) { const s = fs.statSync(path.join(this.dir, f), { throwIfNoEntry: false }); return s ? `${s.mtimeMs}:${s.size}` : 'missing'; }
  /** Files of a check that are different from when its fingerprint was made. */
  moved(unit) {
    return [...this.closure(unit).files].filter((f) => {
      if (!this.hashes.has(f) || this.stamp(f) === this.stamps.get(f)) return false;
      let h; try { h = sha256(fs.readFileSync(path.join(this.dir, f))); } catch { h = 'missing'; } return h !== this.hashes.get(f);
    });
  }

  loadPackages() {
    this.external = new Set(); this.local = new Map(); this.aliases = []; this.bases = []; this.needs = new Map();
    for (const f of this.sorted) {
      const name = path.posix.basename(f); const dir = path.posix.dirname(f);
      if (name === 'package.json') {
        const p = this.json(f); if (!p) continue;
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const d of Object.keys(p[k] ?? {})) this.external.add(d);
        if (p.name) this.local.set(p.name, dir);
        this.needs.set(dir, Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.peerDependencies, ...p.optionalDependencies }));
        for (const [k, v] of Object.entries(p.imports ?? {})) for (const t of [v].flat().flatMap(function flat(x) { return x && typeof x === 'object' ? Object.values(x).flatMap(flat) : [x]; })) if (typeof t === 'string') this.aliases.push({ name: k, target: path.posix.join(dir, t), dir });
      } else if (/^(ts|js)config.*\.json$/.test(name)) {
        const o = this.json(f)?.compilerOptions; if (!o) continue;
        const base = path.posix.join(dir, toPosix(o.baseUrl ?? '.'));
        if (o.baseUrl) this.bases.push({ base, dir });
        for (const [k, v] of Object.entries(o.paths ?? {})) for (const t of [v].flat()) this.aliases.push({ name: k, target: path.posix.join(base, toPosix(t)), dir });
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
    // Only settings above the importing file apply, the nearest first. Several targets can exist, so all of them count.
    const above = (dir) => dir === '.' || from.startsWith(`${dir}/`); let matched = false;
    const fits = this.aliases.filter((x) => above(x.dir)).map((x) => ({ ...x, star: x.name.indexOf('*') })).filter((x) => (x.star < 0 ? spec === x.name : spec.startsWith(x.name.slice(0, x.star)) && spec.endsWith(x.name.slice(x.star + 1)) && spec.length >= x.name.length - 1)).sort((x, y) => y.dir.length - x.dir.length);
    for (const dir of uniq(fits.map((x) => x.dir))) {
      matched = true; const found = fits.filter((x) => x.dir === dir).flatMap((x) => this.resolveFile(x.star < 0 ? x.target : x.target.replace('*', spec.slice(x.star, spec.length - (x.name.length - x.star - 1)))) ?? []);
      if (found.length) return uniq(found);
    }
    for (const b of this.bases.filter((x) => above(x.dir)).sort((x, y) => y.dir.length - x.dir.length)) { const found = this.resolveFile(path.posix.join(b.base, clean)); if (found) return found; }
    if (BUILTIN.has(clean)) return [];
    const root = clean.split('/').slice(0, clean.startsWith('@') ? 2 : 1).join('/');
    if (this.local.has(root)) return this.under(this.local.get(root));
    if (this.external.has(root)) return []; // versions are covered by the lockfile, a broad trigger
    return matched ? 'unknown' : fs.existsSync(path.join(this.dir, 'node_modules', root)) ? [] : 'unknown';
  }

  /** Folders named by the pythonpath setting of pytest, in pyproject.toml, pytest.ini, setup.cfg or tox.ini. */
  pythonPath() {
    const out = [];
    for (const f of this.sorted.filter((x) => /(^|\/)(?:pyproject\.toml|pytest\.ini|setup\.cfg|tox\.ini)$/.test(x))) {
      // In an ini file the value may go on over indented lines.
      const ini = !/\.toml$/.test(f); const m = (ini ? /^[ \t]*pythonpath[ \t]*=[ \t]*([^\n#]*(?:\n[ \t]+[^\s#][^\n#]*)*)/m : /^\s*pythonpath\s*=\s*(\[[^\]]*\]|[^\n#]*)/m).exec(this.text(f) ?? ''); if (!m) continue;
      for (const w of m[1].replace(/[[\]"',]/g, ' ').split(/\s+/).filter(Boolean)) out.push(path.posix.normalize(path.posix.join(path.posix.dirname(f), w)).replace(/\/$/, ''));
    }
    return out;
  }

  /** Packages the project declares, by the name Python would import them as: lower case, with _ for - and . */
  declaredPy() {
    if (this.declared) return this.declared; const out = new Set(); const add = (n) => out.add(n.toLowerCase().replace(/[-.]/g, '_'));
    const head = /^\s*["']?([A-Za-z0-9][\w.-]*)/; const quoted = (t) => { for (const m of t.matchAll(/["']([A-Za-z0-9][\w.-]*)/g)) add(m[1]); };
    for (const f of this.sorted) {
      const b = path.posix.basename(f);
      if (/^requirements[\w-]*\.(?:txt|in)$/i.test(b)) { for (const l of (this.text(f) ?? '').split('\n')) if (!/^\s*[#-]/.test(l)) { const m = head.exec(l); if (m) add(m[1]); } }
      else if (b === 'setup.cfg') { const m = /^[ \t]*install_requires[ \t]*=([^\n]*(?:\n[ \t]+[^\n]*)*)/m.exec(this.text(f) ?? ''); for (const l of (m?.[1] ?? '').split('\n')) { const x = head.exec(l); if (x) add(x[1]); } }
      else if (b === 'pyproject.toml' || b === 'Pipfile') {
        // Arrays of requirements anywhere, and the keys of dependency tables (Poetry, Pipfile).
        let table = false;
        for (const l of (this.text(f) ?? '').replace(/=\s*\[[^\]]*\]/g, (a) => a.replace(/\n/g, ' ')).split('\n')) {
          const h = /^\s*\[([^\]]+)\]/.exec(l); if (h) { table = /(?:^|\.)(?:dependencies|dev-dependencies|packages|dev-packages|optional-dependencies)$/.test(h[1].trim()); continue; }
          const a = /^\s*([\w.-]+)\s*=\s*\[(.*)\]/.exec(l); if (a && (table || /^(?:dependencies|requires|dev-dependencies)$/.test(a[1]))) { quoted(a[2]); continue; }
          const k = /^\s*["']?([A-Za-z0-9][\w.-]*)["']?\s*=/.exec(l); if (k && table) add(k[1]);
        }
      }
    }
    return (this.declared = out);
  }

  resolvePy(from, spec) {
    const dots = /^\.+/.exec(spec)?.[0].length ?? 0;
    const rest = spec.slice(dots).split('.').filter(Boolean);
    const roots = [];
    if (dots) { let d = path.posix.dirname(from); for (let i = 1; i < dots; i++) d = path.posix.dirname(d); roots.push(d); } else {
      roots.push(...this.pyRoots); let d = path.posix.dirname(from); while (d !== '.') { roots.push(d, path.posix.join(d, 'src')); d = path.posix.dirname(d); }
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
    // Not found: a third-party package, covered by the dependency files, unless the project has a module or package of
    // that name where Python looks for top-level ones. Then the import is the project's and something is not understood.
    // A package elsewhere that looks like a top-level one (its folder above is no package) may be installed or put on the
    // path by other means, so it is a doubt too. So is a module or folder of that name anywhere else, unless the name is
    // part of the standard library or a package the project declares: then proj/celery.py is not what is imported.
    const top = (p) => this.files.has(`${p}/__init__.py`) && !this.files.has(`${path.posix.dirname(p)}/__init__.py`);
    const elsewhere = (n) => ((this.base.get(`${n}.py`) ?? []).length || (this.folderBase.get(n) ?? []).some((p) => this.pyDirs.has(p))) && !PY_STD.has(n) && !this.declaredPy().has(n.toLowerCase());
    const own = rest.length && (this.pyRoots.some((r) => { const p = path.posix.join(r, rest[0]); return this.files.has(`${p}.py`) || this.pyDirs.has(p); }) || (this.folderBase.get(rest[0]) ?? []).some(top) || elsewhere(rest[0]));
    return !out.size && rest.length && (dots || own) ? 'unknown' : [...out];
  }

  /** The files a name in a string can mean: beside the file that names it, from the top folder, or anywhere with this ending. */
  named(from, name) {
    const rel = path.posix.normalize(toPosix(name).replace(/^file:\/*/, '')).replace(/\/$/, ''); if (!rel || rel === '.' || /^\.\.(\/\.\.)*$/.test(rel)) return [];
    const whole = (p) => (this.files.has(p) ? [p] : p !== '.' && this.folders.has(p) ? this.under(p) : null);
    const exact = [path.posix.join(path.posix.dirname(from), rel), path.posix.normalize(rel.replace(/^\//, ''))].map(whole).filter(Boolean); if (exact.length) return uniq(exact.flat());
    const tail = rel.replace(/^(?:\.\.?\/|\/)+/, ''); const last = path.posix.basename(tail); const ends = (p) => p === tail || p.endsWith(`/${tail}`);
    return uniq([...(this.base.get(last) ?? []).filter(ends), ...(this.folderBase.get(last) ?? []).filter(ends).flatMap((d) => this.under(d))]);
  }
  /** Files for a name with a changing part. null: the pattern says nothing, so it could be any file. */
  matching(from, pattern, { exact = false } = {}) {
    if (exact) { const re = globToRegExp(path.posix.normalize(pattern)); return pattern.startsWith('..') ? null : this.sorted.filter((f) => re.test(f)); }
    const tail = path.posix.normalize(toPosix(pattern)).replace(/^(?:\.\.?\/|\/)+/, ''); if (!/[\w]/.test(tail.replace(/\*/g, ''))) return /\//.test(pattern) ? null : [];
    const re = globToRegExp(`**/${tail.replace(/^(?:\*+\/)+/, '')}`); return this.sorted.filter((f) => re.test(f));
  }

  /** Files that `f` uses directly, and whether anything about it could not be worked out. */
  direct(f) {
    if (this.parsed.has(f)) return this.parsed.get(f);
    const res = { deps: new Set(), imports: new Set(), uncertain: null };
    this.parsed.set(f, res);
    const isJs = JS.test(f); const isPy = PY.test(f);
    // Runner settings in JSON or YAML name setup files too. Of package.json only the sections of test runners count.
    if (RUNNER.test(f) && !isJs) { let src = this.text(f) ?? ''; if (/(^|\/)package\.json$/.test(f)) { try { const j = JSON.parse(src); src = JSON.stringify(['jest', 'mocha', 'ava', 'vitest', 'c8', 'nyc'].map((k) => j[k] ?? null), null, 1); } catch { src = ''; } } const p = fileNames(settingsText(src)); for (const s of p.names) this.named(f, s).forEach((x) => res.deps.add(x)); return res; }
    if (OPAQUE.test(f)) res.uncertain = `what ${f} uses is not analysed`;
    const shell = SHELL.test(f);
    if (!isJs && !isPy && !shell && !MARKUP.test(f)) return res; // data files name nothing. Other languages are handled in closure()
    const src = RUNNER.test(f) ? this.text(f)?.replace(/<rootDir>\/?/g, './') ?? null : this.text(f); // settings of a runner written as code
    if (src === null) { res.uncertain = `${f} could not be read`; return res; }
    const script = shell ? src.replace(HERE, './') : null; if (script && /(?:\$\{?[A-Za-z_]\w*\}?|%[A-Za-z_]\w*%)[\\/]/.test(script)) res.uncertain = `${f} builds file names from variables`;
    const p = isJs ? parseJs(src) : isPy ? parsePy(src) : shell ? { specs: [], dynamic: false, ...fileNames(script.replace(/(^|[\s=])((?:\.{1,2}[\\/])?[\w@-][\w@.-]*(?:[\\/][\w@.-]+)+)(?=$|[\s;"'])/gm, '$1"$2"')) } : { specs: [], dynamic: false, ...fileNames(`${src}\n${[...src.matchAll(/url\(\s*([^'")\s]+)\s*\)/g)].map((m) => JSON.stringify(m[1])).join('\n')}`) };
    if (p.dynamic) res.uncertain = `${f} loads modules by a computed name`;
    if (p.everything) res.uncertain = `${f} reads whatever is in its folder`;
    for (const s of p.specs) {
      const r = isJs ? this.resolveJs(f, s) : this.resolvePy(f, s);
      if (r === 'unknown') res.uncertain ??= `${f} imports "${s}", which could not be found`;
      else r.forEach((x) => { res.deps.add(x); res.imports.add(x); });
    }
    for (const s of p.imported ?? []) { const r = this.matching(f, path.posix.join(path.posix.dirname(f), s), { exact: true }); if (r?.length) r.forEach((x) => res.deps.add(x)); else res.uncertain ??= `${f} loads modules by a computed name`; }
    for (const s of p.names) this.named(f, s).forEach((x) => res.deps.add(x));
    // "npm run cli" runs what package.json says, so the files of that script count.
    // Only in strings: a comment that says "npm test" runs nothing.
    const strings = isJs || isPy ? [...src.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/g), ...(isJs ? src.matchAll(/(`)((?:[^`\\]|\\.)*)`/g) : [])].map((m) => m[2]).join('\n') : '';
    for (const m of strings.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) for (const pkg of this.packagesAbove(f)) { let j = null; try { j = JSON.parse(this.text(pkg) ?? 'null'); } catch { /* not JSON */ } const cmd = j?.scripts?.[m[1]]; if (typeof cmd === 'string') for (const w of cmd.split(/\s+/)) if (pathLike(w) && /\w/.test(w)) this.named(pkg, w).forEach((x) => res.deps.add(x)); }
    for (const s of p.patterns) { const r = this.matching(f, s); if (r === null) res.uncertain ??= `${f} reads files by the pattern "${s}"`; else r.forEach((x) => res.deps.add(x)); }
    if (isPy) { let d = path.posix.dirname(f); for (;;) { const c = path.posix.join(d, 'conftest.py'); if (this.files.has(c) && c !== f) res.deps.add(c); if (d === '.') break; d = path.posix.dirname(d); } }
    return res;
  }

  /** package.json files in the folders above a file, nearest first. */
  packagesAbove(f) { const out = []; let d = path.posix.dirname(f); for (;;) { const p = d === '.' ? 'package.json' : `${d}/package.json`; if (this.files.has(p)) out.push(p); if (d === '.') break; d = path.posix.dirname(d); } return out; }

  /** The project's own packages that a package needs, also indirectly. */
  localNeeds(dir, seen = new Set()) {
    for (const n of this.needs.get(dir) ?? []) { const d = this.local.get(n); if (d !== undefined && !seen.has(d)) { seen.add(d); this.localNeeds(d, seen); } }
    return seen;
  }

  /** Everything that can change the result of a check. */
  closure(unit) {
    if (this.closures.has(unit.id)) return this.closures.get(unit.id);
    const files = new Set(); let uncertain = null; const cwd = path.posix.normalize(unit.cwd || '.');
    const follow = (queue) => { while (queue.length) { const f = queue.pop(); if (files.has(f)) continue; files.add(f); const d = this.direct(f); uncertain ??= d.uncertain; queue.push(...d.deps); } };
    const mapped = this.mappings.filter((m) => m.units.some((u) => u === '*' || u === unit.id || (unit.file && matchesAny(unit.file, u))));
    if (unit.file) {
      follow([unit.file]);
      if (!JS.test(unit.file) && !PY.test(unit.file)) uncertain ??= `dependencies of ${path.posix.extname(unit.file) || 'this kind of'} files are not analysed`;
      // Runner settings apply to the tests below their folder. What they name, such as setup files, belongs to every one of these tests.
      follow(this.runners.filter((f) => { const d = path.posix.dirname(f); return d === '.' || unit.file.startsWith(`${d}/`); }));
    } else {
      for (const f of this.sorted) if (matchesAny(f, unit.inputs ?? ['**'])) files.add(f);
      if (cwd !== '.') for (const d of this.localNeeds(cwd)) this.under(d).forEach((f) => files.add(f));
    }
    // Project files in the command itself, for example a setup file or the script that runs the tests.
    follow((unit.command ?? []).flatMap((a) => [path.posix.join(cwd, toPosix(a).replace(/^--?[\w-]+=/, '')), path.posix.normalize(toPosix(a))]).filter((f) => this.files.has(f) && !files.has(f)));
    if (unit.kind === 'e2e' && !mapped.length) uncertain ??= 'an end-to-end check uses the running product';
    for (const m of mapped) for (const f of this.sorted) if (matchesAny(f, m.paths)) files.add(f);
    if (uncertain) for (const f of this.sorted) files.add(f);
    for (const t of this.triggers) files.add(t);
    const res = { files, uncertain };
    this.closures.set(unit.id, res);
    return res;
  }

  /** Files on the disk that code imports by a relative path although they are not part of the project, usually because of an ignore rule. */
  notTracked(list) {
    const out = new Set();
    for (const f of list) {
      if (!JS.test(f) || !this.files.has(f)) continue; const src = this.text(f); if (src === null) continue;
      for (const s of parseJs(src).specs) {
        if (!s.startsWith('.')) continue; const base = path.posix.join(path.posix.dirname(f), s.split(/[?#]/)[0]); if (base.startsWith('..') || this.resolveFile(base)) continue;
        const hit = JS_TRY.map((x) => base + x).find((x) => fs.statSync(path.join(this.dir, x), { throwIfNoEntry: false })?.isFile()); if (hit) out.add(hit);
      }
    }
    return [...out];
  }

  contentHash(unit) {
    return sha256([...this.closure(unit).files].sort().map((f) => `${f}\0${this.hash(f)}`).join('\n'));
  }
}
