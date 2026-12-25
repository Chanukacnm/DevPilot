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
  // A Windows drive or network path given on Linux or macOS would otherwise count as a relative name inside the project.
  // On Windows such paths are absolute already, and the check below decides whether they lie inside.
  if (process.platform !== 'win32' && /^(?:[A-Za-z]:|\\\\)/.test(String(candidate))) fail('PATH_OUTSIDE', `Path is outside the project: ${candidate}`);
  const base = fs.realpathSync.native(root);
  const abs = path.resolve(base, candidate);
  let probe = abs; const rest = [];
  while (!fs.lstatSync(probe, { throwIfNoEntry: false })) { rest.unshift(path.basename(probe)); const up = path.dirname(probe); if (up === probe) break; probe = up; }
  let at; try { at = fs.realpathSync.native(probe); } catch { fail('PATH_OUTSIDE', `Path leads through a link without a target: ${candidate}`); }
  const real = path.join(at, ...rest);
  const rel = path.relative(base, real);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) fail('PATH_OUTSIDE', `Path is outside the project: ${candidate}`);
  return { abs: real, rel: toPosix(rel) };
}

const globCache = new Map();
/** Glob to RegExp. Supports **, *, ? and {a,b}. A pattern ending in "/" matches everything below it. */
export function globToRegExp(glob, { nocase = process.platform === 'win32' } = {}) {
  const key = `${nocase ? 'i' : 's'}:${glob}`;
  if (globCache.has(key)) return globCache.get(key);
  let g = toPosix(String(glob)).replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  if ((g.match(/\{/g) ?? []).length !== (g.match(/\}/g) ?? []).length) g = g.replace(/[{}]/g, '?'); // a brace that belongs to the name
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
  const re = new RegExp(`^${out}$`, nocase ? 'i' : '');
  globCache.set(key, re);
  return re;
}
// A pattern that is the file's own name always names it, even when the name holds pattern characters, such as
// src/pages/{mdx.slug}.js, which as a pattern would mean "mdx" or "slug".
const plainPath = (p) => toPosix(String(p)).replace(/^\.\//, '');
export const matchesAny = (file, globs, opts) => asArray(globs).some((g) => plainPath(g) === plainPath(file) || globToRegExp(g, opts).test(toPosix(file)));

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

const NAME = '(?<![A-Za-z0-9])[A-Za-z0-9_.-]{0,40}?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|account[_-]?key|private[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|connection[_-]?string|credential)s?(?:[_-][A-Za-z0-9_-]{0,30})?';
const SECRET_PATTERNS = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g],
  ['cloud access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['source-host token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})\b/g],
  ['API key', /\bsk-[A-Za-z0-9_-]{20,}\b|\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b|\bAIza[A-Za-z0-9_-]{35}|\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
  ['package token', /\bnpm_[A-Za-z0-9]{30,}\b|\bpypi-[A-Za-z0-9_-]{30,}/g],
  ['storage or bus key', /\b(?:AccountKey|SharedAccessKey|SharedAccessSignature)\s*=\s*[A-Za-z0-9+/%=]{20,}/gi],
  ['source-host token', /(?<![A-Za-z0-9])(?:[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4})(?![A-Za-z0-9])/g],
  // Personal access tokens of Azure DevOps (52 characters) and other tokens kept under a name that says so.
  ['access token', /(?<![A-Za-z0-9])[A-Za-z0-9_.-]{0,40}(?:[Pp][Aa][Tt]|[Tt][Oo][Kk][Ee][Nn])["'`]?\s*(?::=|=>|\?=|[:=])\s*["'`]?(?<value>(?=[A-Za-z0-9_+/=-]*[0-9])(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9]{8}[A-Za-z0-9_+/=-]{12,})(?![A-Za-z0-9])/g],
  ['access token', /<(?<tag>[\w-]*(?:token|secret|password|api[_-]?key))>\s*(?<value>(?=[^<\s]*[0-9])(?=[^<\s]*[A-Za-z])[^<\s]{16,})\s*<\/\k<tag>>/gi],
  ['bearer token', /\bBearer\s+(?<value>(?=[A-Za-z0-9._~+/-]*[0-9])(?=[A-Za-z0-9._~+/-]*[A-Za-z])[A-Za-z0-9._~+/-]{20,}=*)/g],
  ['chat token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ['chat webhook', /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/g],
  ['storage or bus key', /[?&]sig=(?<value>[A-Za-z0-9%+/=]{30,})/g],
  ['password in a connection string', /(?:^|[;"'\s])(?:Password|Pwd)\s*=\s*(?<value>[^;"'\s]{6,})(?=;|["'\s]|$)/gim],
  ['basic credentials', /\bAuthorization["']?\s*[:=]\s*["']?Basic\s+(?<value>[A-Za-z0-9+/]{12,}={0,2})/gi],
  ['signed token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['credentials in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]{3,}@/gi],
  ['assigned secret', new RegExp(`${NAME}["'\`]?\\s*(?::=|=>|[:=])\\s*["'\`](?<value>[^"'\`\\s]{8,})["'\`]`, 'gi')],
  // Without quotes, as in .env and YAML files: only a whole line counts, and the value has to look like one.
  // A YAML block value on the next line: "token: >-" or "password: |".
  ['assigned secret', new RegExp(`^([ \\t]*)(?:${NAME}|[\\w-]*token)[ \\t]*:[ \\t]*[>|][-+]?[ \\t]*\\r?\\n\\1[ \\t]+(?<value>(?=[^\\s]*[0-9])(?=[^\\s]*[A-Za-z])[^\\s]{12,})[ \\t]*$`, 'gim')],
  ['assigned secret', new RegExp(`^[ \\t]*(?:export[ \\t]+|-[ \\t]+)?${NAME}[ \\t]*[:=][ \\t]*(?<value>(?=[^\\s]*[0-9])(?=[^\\s]*[A-Za-z])[A-Za-z0-9+/_=.~!@#$%^&*-]{12,})[ \\t]*$`, 'gim')],
];
/** The value itself is a stand-in, not a secret that happens to contain such a word. */
const PLACEHOLDER = /^(?:<.*>|\$\{?.*|%.*%|\{\{.*\}\}|process\.env.*|.*(?:\.env|getenv|config|settings|secrets?)[.([].*|[x*.]{4,}|(?:your|my|the|an?)[-_ ].*|(?:example|placeholder|change[-_]?me|dummy|fake|test|sample|redacted|secret|password|not[-_]a[-_]real)(?:[-_ ]?(?:example|placeholder|value|secret|password|passwd|token|key|only|here|data|please|\d{1,4}))*)$/i;

/** A made-up token in a test or an example: a plain run of characters, not a random value. */
const STAND_IN = /012345|123456|234567|345678|456789|abcdef|bcdefg|cdefgh|qwerty|(.)\1{5}/i;
/**
 * Secrets found in text, by kind only. The value itself is never returned. `mark`, when given, turns a value into a
 * one-way fingerprint (a keyed hash) that is returned instead, so that a finding can tell one secret from another.
 */
export function findSecrets(text, { mark = null } = {}) {
  const hits = [];
  for (const [kind, re] of SECRET_PATTERNS) {
    for (const m of String(text).matchAll(re)) {
      if (m.groups?.value !== undefined && (PLACEHOLDER.test(m.groups.value) || (kind !== 'assigned secret' && STAND_IN.test(m.groups.value)))) continue;
      hits.push({ kind, line: String(text).slice(0, m.index).split('\n').length, ...(mark ? { mark: mark(kind, m.groups?.value ?? m[0]) } : {}) });
    }
  }
  return hits;
}
export function redact(text) {
  let out = String(text ?? '');
  for (const [kind, re] of SECRET_PATTERNS) out = out.replace(re, (...a) => { const g = a.at(-1); const v = typeof g === 'object' && g ? g.value : undefined; return v === undefined ? `[redacted ${kind}]` : PLACEHOLDER.test(v) ? a[0] : a[0].replace(v, `[redacted ${kind}]`); });
  // A token can also be the user name in an address. The plain "git@" of SSH addresses is not a secret.
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?!git@)[^\s/@'"]+@/gi, '$1[redacted]@');
  return out.replace(/\b(authorization\s*:\s*(?:bearer|basic)\s+)\S+/gi, '$1[redacted]');
}
/** The same for every text inside a value, so that structured data stays readable for programs. */
export function redactDeep(v) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)])) : v;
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
