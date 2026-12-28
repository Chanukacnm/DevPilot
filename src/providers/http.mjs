// Shared HTTP layer for the pull request providers: one origin, bounded retries for reads, no retries for writes,
// and errors that never contain a credential.
import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DevPilotError, clip, fail, redact, uniq } from '../lib/util.mjs';

const ATTEMPTS = 4;
const BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8_000;
const MAX_TOTAL_WAIT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
export const MAX_PAGES = 100;
export const PAGE_SIZE = 100;

// With these codes the connection was never made, so the server cannot have acted on the request.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

export class ProviderError extends DevPilotError {
  constructor(kind, message, { status = null, retryAfterMs = null } = {}) {
    super('PROVIDER', message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Permission problems that hide one part of the answer. Everything else is a real failure. */
export const isHidden = (e) => e instanceof ProviderError && (e.kind === 'forbidden' || e.kind === 'not_found');

/** One URL path segment. Dot segments are refused because URL parsing would walk up the path. */
export function seg(value) {
  const v = String(value ?? '');
  if (!v || v === '.' || v === '..') fail('NO_PROVIDER', 'The repository address has an empty or invalid part.');
  return encodeURIComponent(v);
}

/** A pull request number, checked before it becomes part of a URL. */
export function pullId(id) {
  if (!/^[1-9]\d{0,14}$/.test(String(id))) throw new ProviderError('validation', 'The pull request id must be a number.');
  return String(id);
}

export function requireText(values) {
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== 'string' || !value.trim()) throw new ProviderError('validation', `A value for "${name}" is required.`);
  }
}

/** Policy answer. When some rules are hidden, only what was seen is reported. The rest is null, never false or 0. */
export const policyResult = ({ known, review, count, checks, notes }) => ({
  known,
  requiresReview: review || (known ? false : null),
  requiredReviewers: count || (known ? 0 : null),
  requiredChecks: uniq(checks.filter(Boolean)),
  notes: uniq(notes),
});

/** The API address. Tokens go only there, so it must be https, or plain http on this machine for tests. */
export function parseBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { return fail('NO_PROVIDER', 'The provider address is not a valid URL.'); }
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) fail('NO_PROVIDER', 'The provider address must use https.');
  if (url.username || url.password || url.search || url.hash) fail('NO_PROVIDER', 'The provider address must not contain credentials, a query or a fragment.');
  return url;
}

/** Split a Git remote into host and path parts. Credentials are dropped. Returns null if it is not a hosted remote. */
export function parseRemote(remote) {
  const text = String(remote ?? '').trim();
  let host; let hostname; let rest;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return null; }
    if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:'].includes(url.protocol)) return null;
    hostname = url.hostname.toLowerCase();
    // An ssh port says nothing about the web address. An https port does.
    host = url.protocol === 'https:' ? url.host.toLowerCase() : hostname;
    rest = url.pathname;
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\\\s]+):(?!\\)(.+)$/.exec(text);
    if (!scp) return null;
    host = hostname = scp[1].toLowerCase();
    rest = scp[2];
  }
  let parts;
  try { parts = rest.split('/').filter(Boolean).map(decodeURIComponent); } catch { return null; }
  if (!hostname || !parts.length || parts.some((p) => p === '.' || p === '..')) return null;
  return { host, hostname, parts };
}

export function remoteOf(git, name) {
  try { return parseRemote(git?.try(['remote', 'get-url', name || 'origin'])); } catch { return null; }
}

/** Full path of a tool on PATH. The current folder is never searched, so a project cannot plant its own "gh". */
function findTool(env, file) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  for (const dir of (env[key] ?? '').split(path.delimiter)) {
    if (path.isAbsolute(dir) && fs.existsSync(path.join(dir, file))) return path.join(dir, file);
  }
  return null;
}

/** Ask an installed command line tool for its token. Any problem simply means there is no token. */
export async function toolToken(tool, args, { env, execFile = nodeExecFile }) {
  const windows = process.platform === 'win32';
  let file = findTool(env, windows ? (tool === 'az' ? 'az.cmd' : `${tool}.exe`) : tool);
  if (!file) return null;
  let full = args;
  if (windows && tool === 'az') {
    // Node cannot start a .cmd file without a shell, so start the Python that the file itself would start.
    file = path.join(path.dirname(file), '..', 'python.exe');
    if (!fs.existsSync(file)) return null;
    full = ['-IBm', 'azure.cli', ...args];
  }
  return new Promise((resolve) => {
    try {
      execFile(file, full, { env, timeout: 20_000, windowsHide: true, shell: false }, (error, stdout) => resolve(error ? null : String(stdout).trim() || null));
    } catch { resolve(null); }
  });
}

/** First usable value from the environment. */
export const fromEnv = (env, names) => names.map((n) => env[n]?.trim()).find(Boolean) ?? null;

/**
 * Client for one API origin.
 * credential: async () => { token, scheme: 'Bearer' | 'Basic' } or null. Called for every request, so it does its own caching.
 * isSignIn: recognises a sign-in page that is sent instead of a 401. isDuplicate: recognises "this pull request exists".
 */
export function createClient({ label, base, headers = {}, credential, missing, isSignIn = () => false, isDuplicate = () => false, fetch, sleep = delay, now = Date.now, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const root = base.href.replace(/\/+$/, '');
  const secrets = new Set();
  let holdUntil = 0;

  /** Server text that is safe to show: exact tokens first, then the general patterns, then a length limit. */
  function clean(text, max = 300) {
    let out = String(text ?? '');
    for (const s of secrets) out = out.split(s).join('[redacted]');
    return clip(redact(out).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), max);
  }

  async function authorization() {
    const found = await credential();
    if (!found) throw new ProviderError('auth', missing);
    // fetch repeats an invalid header value in its error message, so check the token first.
    if (!/^[\x21-\x7e]+$/.test(found.token)) throw new ProviderError('auth', `The ${label} token contains characters that are not allowed.`);
    const value = found.scheme === 'Basic' ? Buffer.from(`:${found.token}`).toString('base64') : found.token;
    for (const s of [value, found.token, encodeURIComponent(found.token)]) secrets.add(s);
    return `${found.scheme} ${value}`;
  }

  function retryAfter(res) {
    const raw = res.headers.get('retry-after')?.trim();
    if (!raw) return null;
    const ms = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now();
    return Number.isFinite(ms) ? Math.max(0, Math.ceil(ms)) : null;
  }

  function rateLimitWait(res, attempt) {
    const after = retryAfter(res);
    if (after !== null) return after;
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    // One extra second, because the reset time is given in whole seconds.
    if (res.headers.get('x-ratelimit-remaining') === '0' && reset > 0) return Math.max(1000, reset * 1000 - now() + 1000);
    return 60_000 * 2 ** attempt;
  }

  function serverText(text) {
    try {
      const data = JSON.parse(text);
      const extra = Array.isArray(data.errors) ? data.errors.map((e) => (typeof e === 'string' ? e : e?.message ?? [e?.field, e?.code].filter(Boolean).join(' '))) : [];
      return [data.message, ...extra].filter(Boolean).join(' ');
    } catch { return /<html|<!doctype/i.test(text) ? '' : text; }
  }

  function httpError(res, text, attempt) {
    const { status } = res;
    const said = serverText(text);
    const tail = said ? `: ${clean(said)}` : '.';
    const error = (kind, message, retryAfterMs = null) => new ProviderError(kind, `${message} (HTTP ${status})${tail}`, { status, retryAfterMs });
    const limited = status === 429 || (status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after') || /rate limit/i.test(said)));
    if (limited) return error('rate_limited', `${label} is limiting requests`, rateLimitWait(res, attempt));
    if (status >= 500) return error('server', `${label} had a problem`, retryAfter(res));
    if (status === 401) return error('auth', `${label} did not accept the credentials`);
    if (status === 403) return error('forbidden', `${label} does not allow this with the current credentials`);
    if (status === 404) return error('not_found', `${label} did not find this, or the credentials cannot see it`);
    if (status === 408) return error('network', `${label} timed out waiting for the request`);
    if (status === 409 || isDuplicate(status, said)) return error('conflict', `${label} reported a conflict`);
    return error('validation', `${label} refused the request`);
  }

  function sameOrigin(target, from) {
    let url;
    try { url = new URL(target, from); } catch { url = null; }
    if (url?.origin !== base.origin) throw new ProviderError('forbidden', `${label} pointed to a different address. The request was stopped so that credentials stay with ${base.host}.`);
    return url.href;
  }

  async function send(method, href, body, attempt) {
    const auth = await authorization();
    const write = method !== 'GET';
    const advice = 'It may have worked, so look for the pull request before trying again.';
    let url = href;
    for (let hops = 0; ; hops++) {
      let res; let text;
      try {
        res = await fetch(url, {
          method,
          headers: { 'user-agent': 'devpilot-flow', ...headers, authorization: auth, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
      } catch (e) {
        // Only the code is used. The original message is not trusted to be free of request details.
        const raw = String(e?.cause?.code ?? (typeof e?.code === 'string' ? e.code : ''));
        const code = /^[A-Z][A-Z0-9_]+$/.test(raw) ? raw : e?.name === 'TimeoutError' ? 'timeout' : 'connection lost';
        if (write && !NOT_SENT.has(code)) throw new ProviderError('uncertain', `The connection to ${label} failed after the request was sent (${code}). ${advice}`);
        throw new ProviderError('network', `Could not reach ${label} at ${base.host} (${code}).`);
      }
      const { status } = res;
      if (isSignIn(res)) throw new ProviderError('auth', `${label} asked for a sign-in, so it did not accept the credentials.`, { status });
      if (status >= 300 && status < 400) {
        const next = sameOrigin(res.headers.get('location') ?? '', url);
        if (write) throw new ProviderError('not_found', `${label} says this repository has moved. Update the repository name in the configuration.`, { status });
        if (hops >= MAX_REDIRECTS) throw new ProviderError('validation', `${label} redirected too many times.`, { status });
        url = next;
        continue;
      }
      if (!res.ok) {
        const error = httpError(res, text, attempt);
        if (write && (status >= 500 || status === 408)) throw new ProviderError('uncertain', `${error.message} ${advice}`, { status, retryAfterMs: error.retryAfterMs });
        throw error;
      }
      const pause = retryAfter(res);
      if (pause) holdUntil = now() + Math.min(pause, MAX_TOTAL_WAIT_MS);
      try { return { data: JSON.parse(text), headers: res.headers, url }; } catch {
        throw new ProviderError(write ? 'uncertain' : 'server', `${label} sent an answer that could not be read.${write ? ` ${advice}` : ''}`, { status });
      }
    }
  }

  async function request(method, href, body) {
    // Azure DevOps can send Retry-After with a successful answer. It means that the next request should wait.
    const hold = holdUntil - now();
    holdUntil = 0;
    if (hold > 0) await sleep(hold);
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      try { return await send(method, href, body, attempt); } catch (e) {
        if (method !== 'GET' || !['network', 'server', 'rate_limited'].includes(e.kind) || attempt + 1 >= ATTEMPTS) throw e;
        const backoff = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** attempt) * (0.5 + Math.random() / 2);
        const wait = Math.round(Math.max(backoff, e.retryAfterMs ?? 0));
        if (waited + wait > MAX_TOTAL_WAIT_MS) throw e;
        waited += wait;
        await sleep(wait);
      }
    }
  }

  const hrefOf = (route, query = {}) => {
    const q = Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    return `${root}${route}${q ? `?${q}` : ''}`;
  };

  return {
    clean,
    get: (route, query) => request('GET', hrefOf(route, query)),
    /** Follow a link from an answer. It must stay on the same origin. */
    getLink: async (target, from) => request('GET', sameOrigin(target, from)),
    /** Sent once. A lost answer is reported as "uncertain" and never repeated here. */
    post: (route, query, body) => request('POST', hrefOf(route, query), body),
    /** A change of a pull request's title and description. Sent once, like post. */
    patch: (route, query, body) => request('PATCH', hrefOf(route, query), body),
  };
}
