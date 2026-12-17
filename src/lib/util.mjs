// Small shared helpers: hashing, time, safe file writes, path containment, glob matching and redaction.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class DevPilotError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'DevPilotError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
export const fail = (code, message, details) => { throw new DevPilotError(code, message, details); };

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const shortId = (bytes = 4) => randomBytes(bytes).toString('hex');
export const nowIso = (ms = Date.now()) => new Date(ms).toISOString();
export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
export const uniq = (list) => [...new Set(list)];
export const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** JSON with sorted keys, so equal values always hash the same. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v ?? null)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
export const hashOf = (value) => sha256(canonical(value));

export function readJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw e;
  }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) {
    return fail('BAD_JSON', `${file} is not valid JSON: ${e.message}`);
  }
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
export const sleepSync = (ms) => { Atomics.wait(sleepCell, 0, 0, ms); };

/** Write to a temporary file and rename it. Windows can briefly refuse the rename while another process reads the target. */
export function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${shortId()}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      sleepSync(5 + i * 2);
    }
  }
}
export const writeJson = (file, value) => writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

export const toPosix = (p) => String(p).replace(/\\/g, '/');

/** Resolve a path inside root. Symlinks and junctions are resolved too, so a link cannot lead outside. */
export function insideRoot(root, candidate) {
  const base = fs.realpathSync.native(root);
  const abs = path.resolve(base, candidate);
  let probe = abs; const rest = [];
  while (!fs.existsSync(probe)) { rest.unshift(path.basename(probe)); const up = path.dirname(probe); if (up === probe) break; probe = up; }
  const real = path.join(fs.realpathSync.native(probe), ...rest);
  const rel = path.relative(base, real);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) fail('PATH_OUTSIDE', `Path is outside the project: ${candidate}`);
  return { abs: real, rel: toPosix(rel) };
}

const globCache = new Map();
/** Glob to RegExp. Supports **, *, ? and {a,b}. A pattern ending in "/" matches everything below it. */
export function globToRegExp(glob) {
  const key = String(glob);
  if (globCache.has(key)) return globCache.get(key);
  let g = toPosix(key).replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  let out = ''; let depth = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { i++; if (g[i + 1] === '/') { i++; out += '(?:.*/)?'; } else out += '.*'; } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '{') { depth++; out += '(?:'; }
    else if (c === '}' && depth) { depth--; out += ')'; }
    else if (c === ',' && depth) out += '|';
    else out += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
  }
  const re = new RegExp(`^${out}$`, process.platform === 'win32' ? 'i' : '');
  globCache.set(key, re);
  return re;
}
export const matchesAny = (file, globs) => asArray(globs).some((g) => globToRegExp(g).test(toPosix(file)));

const literalPrefix = (g) => toPosix(g).replace(/^\.\//, '').split(/[*?{]/)[0];
/** Could two patterns name the same file? Errs towards yes, because a missed overlap loses work. */
export function globsOverlap(a, b) {
  const x = toPosix(a); const y = toPosix(b);
  const wild = /[*?{]/;
  if (!wild.test(x) && !x.endsWith('/')) return globToRegExp(y).test(x);
  if (!wild.test(y) && !y.endsWith('/')) return globToRegExp(x).test(y);
  const p = literalPrefix(x); const q = literalPrefix(y);
  return p.startsWith(q) || q.startsWith(p);
}

const SECRET_PATTERNS = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ['cloud access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['source-host token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})\b/g],
  ['API key', /\bsk-[A-Za-z0-9_-]{20,}\b/g],
  ['chat token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ['signed token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['credentials in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]{3,}@/gi],
  ['assigned secret', /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret|connection[_-]?string)\b["']?\s*[:=]\s*["'][^"'\s]{8,}["']/gi],
];
const PLACEHOLDER = /(example|placeholder|changeme|change-me|your[-_]|dummy|fake|test|sample|redacted|xxxx|<[^>]+>|\$\{|process\.env)/i;

/** Secrets found in text, by kind only. The value itself is never returned. */
export function findSecrets(text) {
  const hits = [];
  for (const [kind, re] of SECRET_PATTERNS) {
    for (const m of String(text).matchAll(re)) {
      if (kind === 'assigned secret' && PLACEHOLDER.test(m[0])) continue;
      hits.push({ kind, line: String(text).slice(0, m.index).split('\n').length });
    }
  }
  return hits;
}
export function redact(text) {
  let out = String(text ?? '');
  for (const [kind, re] of SECRET_PATTERNS) out = out.replace(re, `[redacted ${kind}]`);
  return out.replace(/\b(authorization\s*:\s*(?:bearer|basic)\s+)\S+/gi, '$1[redacted]');
}
export const clip = (text, max = 400) => { const s = String(text ?? ''); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };

/** Text without formatting, for comparing statements. */
export const normal = (s) => s.toLowerCase().replace(/[`*_"']/g, '').replace(/\s+/g, ' ').replace(/[.;:]+$/, '').trim();
/** How much two statements share, from 0 to 1. */
export function similar(a, b) {
  const words = (s) => new Set(normal(s).replace(/[^\p{L}\p{N}\s/.-]/gu, ' ').split(' ').filter((w) => w.length > 2)); const x = words(a); const y = words(b);
  if (!x.size || !y.size) return 0;
  return [...x].filter((w) => y.has(w)).length / new Set([...x, ...y]).size;
}
