// Contract drift: the routes the project's code serves against the approved API contract (api/openapi.json, API-n).
//
// Routes are found by a static scan of frameworks whose routing is written as literal calls: Express-style routers
// (Express, Fastify, Koa routers, Hono, Restify), NestJS controllers, Flask and FastAPI. Anything else is "not checked",
// never "no drift". A route built at run time (a variable path, a loop) is not seen, so a missing route is reported with
// medium severity and the words "not found by a static scan", and only for a task that changed route files.
import fs from 'node:fs';
import path from 'node:path';
import { CONTRACT_CATEGORY, checkOpenApiRoutes } from './visual.mjs';
import { approvedVersion, artifactFile, readManifest, refsOf } from './artifacts.mjs';
import { clip, toPosix, uniq } from './util.mjs';

const JS = /\.(?:m?[jt]sx?|c[jt]s)$/i; const PY = /\.py$/i;
const TEST = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|cypress|playwright|fixtures?|mocks?|__mocks__)\/|\.(?:test|spec|e2e|stories)\.[^/]+$|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/i;
const SKIP = /(?:^|\/)(?:node_modules|dist|build|out|\.next|\.nuxt|coverage|vendor|\.venv|venv|__pycache__|\.devpilot|site-packages)\//;
const VERBS = 'get|post|put|patch|delete|head|options|all';
/** Receivers that are HTTP clients, maps or test helpers: their .get('/x') calls a route or reads a key, it serves nothing. */
const NOT_SERVER = new Set(['axios', 'http', 'https', 'client', 'request', 'superagent', 'supertest', 'ky', 'got', 'fetch', 'api', 'apiClient', 'httpClient', '$http', 'agent', 'instance', 'wretch', 'ofetch', 'cy', 'page', 'map', 'cache', 'params', 'headers', 'searchParams', 'res', 'req', 'store', 'storage', 'redis', 'localStorage', 'sessionStorage', 'cookies', 'formData', 'url', 'this', 'window', 'document', 'config', 'settings', 'env', 'process', 'Object', 'Reflect', 'router.history', 'history', 'navigation', 'location']);
const SERVER_DEPS = { express: 'Express', fastify: 'Fastify', 'koa-router': 'Koa router', '@koa/router': 'Koa router', hono: 'Hono', restify: 'Restify', '@nestjs/core': 'NestJS' };
const MAX_FILE = 1024 * 1024; const MAX_FILES = 5000;

const read = (dir, f) => { try { const p = path.join(dir, f); const st = fs.statSync(p); return st.isFile() && st.size <= MAX_FILE ? fs.readFileSync(p, 'utf8') : ''; } catch { return ''; } };
const lineAt = (text, i) => text.slice(0, i).split('\n').length;
const join = (...parts) => `/${parts.map((p) => String(p ?? '').replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;
/** The same path shape as the contract check: /users/{id}, /users/:id and /users/<int:id> are one shape. */
export const routeShape = (p) => { const s = String(p).split(/[?#]/)[0].replace(/\{[^}/]+\}|:[A-Za-z_][\w-]*|<[^>/]+>|\[[^\]/]+\]/g, '{}').replace(/\/{2,}/g, '/'); return s.length > 1 ? s.replace(/\/$/, '') : s; };

/** Which supported server frameworks the project uses. */
export function routeFrameworks(dir, files) {
  const found = new Set();
  for (const f of files.filter((x) => /(?:^|\/)package\.json$/.test(x) && !SKIP.test(x))) {
    let pkg; try { pkg = JSON.parse(read(dir, f) || '{}'); } catch { continue; }
    for (const k of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) if (SERVER_DEPS[k]) found.add(SERVER_DEPS[k]);
  }
  for (const f of files.filter((x) => PY.test(x) && !SKIP.test(x) && !TEST.test(x)).slice(0, MAX_FILES)) {
    const t = read(dir, f); if (/^[ \t]*(?:from[ \t]+flask\b|import[ \t]+flask\b)/m.test(t)) found.add('Flask'); if (/^[ \t]*(?:from[ \t]+fastapi\b|import[ \t]+fastapi\b)/m.test(t)) found.add('FastAPI');
  }
  return [...found].sort();
}

function scanJs(text, file, nest) {
  const routes = []; const prefixes = [];
  const add = (method, p, i) => { if (typeof p === 'string' && p.startsWith('/') && !p.includes('${')) routes.push({ method: method && method !== 'ALL' ? method : null, path: p, file, line: lineAt(text, i) }); };
  // app.get('/x', ...), router.post("/x", ...): the receiver is a plain name that is not a client.
  for (const m of text.matchAll(new RegExp(`(?<![\\w$.])([A-Za-z_$][\\w$]*)\\s*\\.\\s*(${VERBS})\\s*\\(\\s*(['"\`])(\\/[^'"\`\\n]*)\\3`, 'g'))) if (!NOT_SERVER.has(m[1])) add(m[2].toUpperCase(), m[4], m.index);
  // router.route('/x').get(...).post(...)
  for (const m of text.matchAll(/\.\s*route\s*\(\s*(['"`])(\/[^'"`\n]*)\1\s*\)/g)) { const rest = text.slice(m.index + m[0].length, m.index + m[0].length + 600).split(/;|\.\s*route\s*\(/)[0]; for (const v of rest.matchAll(new RegExp(`^\\s*\\.\\s*(${VERBS})\\s*\\(|\\)\\s*\\.\\s*(${VERBS})\\s*\\(`, 'g'))) add((v[1] ?? v[2]).toUpperCase(), m[2], m.index); }
  // fastify.route({ method: 'GET', url: '/x' }) in either order.
  for (const m of text.matchAll(/method\s*:\s*['"]([A-Za-z]+)['"][^{}]{0,300}?url\s*:\s*['"](\/[^'"]*)['"]|url\s*:\s*['"](\/[^'"]*)['"][^{}]{0,300}?method\s*:\s*['"]([A-Za-z]+)['"]/g)) add((m[1] ?? m[4]).toUpperCase(), m[2] ?? m[3], m.index);
  // Mounted routers and plugins: app.use('/api', router), app.route('/api', sub) in Hono, register(plugin, { prefix: '/api' }).
  for (const m of text.matchAll(/\.\s*(?:use|route)\s*\(\s*(['"`])(\/[^'"`\n]*)\1\s*,/g)) prefixes.push(m[2]);
  for (const m of text.matchAll(/\bprefix\s*:\s*['"`](\/[^'"`\n]*)['"`]/g)) prefixes.push(m[1]);
  if (nest) {
    for (const m of text.matchAll(/setGlobalPrefix\s*\(\s*['"`]([^'"`]*)['"`]/g)) prefixes.push(join(m[1]));
    const controllers = [...text.matchAll(/@Controller\s*\(\s*(?:['"`]([^'"`]*)['"`]|\{[^}]*?path\s*:\s*['"`]([^'"`]*)['"`][^}]*\})?\s*\)/g)].map((m) => ({ at: m.index, base: m[1] ?? m[2] ?? '' }));
    for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete|Head|Options|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g)) { const c = controllers.filter((x) => x.at < m.index).at(-1); if (c) add(m[1].toUpperCase(), join(c.base, m[2] ?? ''), m.index); }
  }
  return { routes, prefixes };
}

function scanPy(text, file) {
  const routes = []; const prefixes = [];
  const add = (method, p, i) => { if (typeof p === 'string' && p.startsWith('/')) routes.push({ method, path: p, file, line: lineAt(text, i) }); };
  for (const m of text.matchAll(/@\s*([A-Za-z_][\w.]*)\.route\(\s*['"]([^'"]+)['"]([^)]*)\)/g)) { const list = /methods\s*=\s*[[(]([^\])]*)[\])]/.exec(m[3])?.[1]; const methods = list ? [...list.matchAll(/['"]([A-Za-z]+)['"]/g)].map((x) => x[1].toUpperCase()) : ['GET']; for (const v of methods) add(v, m[2], m.index); }
  for (const m of text.matchAll(/@\s*([A-Za-z_][\w.]*)\.(get|post|put|patch|delete|head|options)\(\s*['"]([^'"]*)['"]/g)) add(m[2].toUpperCase(), m[3] || '/', m.index);
  for (const m of text.matchAll(/\b(?:url_prefix|prefix)\s*=\s*['"](\/[^'"]*)['"]/g)) prefixes.push(m[1]);
  return { routes, prefixes };
}

/**
 * The routes the project serves, from a static scan: { frameworks, routes: [{ method, path, file, line }], prefixes,
 * files }. With no supported framework, frameworks is empty and nothing was scanned.
 */
export function scanRoutes(dir, files) {
  const frameworks = routeFrameworks(dir, files); if (!frameworks.length) return { frameworks, routes: [], prefixes: [], files: [] };
  const js = frameworks.some((f) => !['Flask', 'FastAPI'].includes(f)); const py = frameworks.includes('Flask') || frameworks.includes('FastAPI'); const nest = frameworks.includes('NestJS');
  const routes = []; const prefixes = []; const scanned = [];
  for (const f of files.filter((x) => !SKIP.test(x) && !TEST.test(x) && ((js && JS.test(x)) || (py && PY.test(x)))).slice(0, MAX_FILES)) {
    const t = read(dir, f); if (!t) continue; const r = JS.test(f) ? scanJs(t, f, nest) : scanPy(t, f);
    if (r.routes.length) scanned.push(f); routes.push(...r.routes); prefixes.push(...r.prefixes.map((p) => ({ prefix: join(p), file: f })));
  }
  return { frameworks, routes, prefixes, files: scanned };
}

/** The approved OpenAPI document, or { reason } when there is none that can be used. */
export function approvedOpenApi(root) {
  const v = approvedVersion(readManifest(root), 'api');
  if (!v?.files.some((f) => f.path === 'api/openapi.json')) return { reason: 'There is no approved api/openapi.json to compare with' };
  try { return { doc: JSON.parse(fs.readFileSync(artifactFile(root, 'api', v.v, 'api/openapi.json'), 'utf8').replace(/^\uFEFF/, '')), source: `api/openapi.json of API contracts version ${v.v}` }; } catch (e) { return { reason: `The approved api/openapi.json could not be read: ${e.message}` }; }
}

const OPS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
function operations(doc) {
  const bases = uniq((Array.isArray(doc?.servers) ? doc.servers : []).map((s) => { try { return new URL(s?.url ?? '', 'http://host.invalid').pathname.replace(/\/$/, ''); } catch { return ''; } }).filter((b) => b && b !== '/'));
  const out = [];
  for (const [p, item] of Object.entries(doc?.paths ?? {})) for (const [m, op] of Object.entries(item ?? {})) if (OPS.has(m.toLowerCase())) out.push({ method: m.toUpperCase(), path: p, shapes: uniq([routeShape(p), ...bases.map((b) => routeShape(`${b}${p}`))]), id: [op?.operationId, op?.['x-id']].find((x) => typeof x === 'string' && x) ?? null, text: `${m.toUpperCase()} ${p}` });
  return out;
}

/** The path of a route as the contract would write it: plain, or under one of the prefixes found (its own file's first). */
function resolve(route, prefixes, ops) {
  const own = prefixes.filter((p) => p.file === route.file).map((p) => p.prefix); const other = prefixes.filter((p) => p.file !== route.file).map((p) => p.prefix);
  const candidates = uniq([route.path, ...own.map((p) => join(p, route.path)), ...other.map((p) => join(p, route.path))]);
  const fits = (c) => ops.filter((o) => o.shapes.includes(routeShape(c)) && (!route.method || o.method === route.method));
  for (const c of candidates) { const hit = fits(c); if (hit.length) return { path: c, ops: hit }; }
  return { path: route.path, ops: [] };
}

/**
 * Compare the routes found in the project with the approved contract. Returns { checked: false, reason } when the
 * contract or a supported framework is missing. Otherwise { checked, frameworks, source, routes, drift, missing,
 * findings }: drift are routes the contract does not have (from checkOpenApiRoutes), missing are contract operations no
 * route was found for. `only` limits drift to routes in these files; `endpoints` limits missing to these operation IDs.
 */
export function contractDrift(root, { dir = root, files, openapi = null, source = null, only = null, endpoints = null } = {}) {
  const c = openapi ? { doc: openapi, source: source ?? 'the given OpenAPI document' } : approvedOpenApi(root); if (c.reason) return { checked: false, reason: c.reason };
  const ops = operations(c.doc); if (!ops.length) return { checked: false, reason: 'The OpenAPI document has no operations' };
  const scan = scanRoutes(dir, files);
  if (!scan.frameworks.length) return { checked: false, reason: 'No supported server framework was found (Express, Fastify, Koa router, Hono, Restify, NestJS, Flask, FastAPI), so the routes were not checked. That is not a pass' };
  if (!scan.routes.length) return { checked: false, frameworks: scan.frameworks, reason: `No literal route was found for ${scan.frameworks.join(', ')}. Routes built at run time are not seen, so drift cannot be ruled out` };
  const resolved = scan.routes.map((r) => ({ ...r, ...resolve(r, scan.prefixes, ops) }));
  const mine = only ? resolved.filter((r) => only.includes(r.file)) : resolved;
  const hints = mine.map((r) => ({ method: r.method, path: r.path, source: `${r.file}:${r.line}` }));
  const check = hints.length ? checkOpenApiRoutes(root, c.doc, hints) : { checked: true, drift: [], findings: [] };
  const served = new Set(resolved.flatMap((r) => r.ops));
  const missing = ops.filter((o) => !served.has(o) && (!endpoints || (o.id && endpoints.includes(o.id))));
  const where = `a static scan of ${scan.frameworks.join(', ')} routes in ${scan.files.length} file(s)`;
  const findings = [
    ...(check.findings ?? []).map((f) => { const named = (x) => String(x ?? '').split('the given OpenAPI document').join(c.source); return { ...f, source: 'test', title: clip(f.title, 300), expected: named(f.expected), evidence: named(f.evidence) }; }),
    ...missing.map((o) => ({ key: `contract-missing:${o.id ?? o.text}`, severity: 'medium', category: CONTRACT_CATEGORY, responsibility: 'R5', source: 'test', title: `Contract endpoint not found in the code: ${o.text}${o.id ? ` (${o.id})` : ''}`,
      expected: `The code serves ${o.text} as ${c.source} defines it`, actual: `${where} found no route for it`, evidence: `${c.source}; ${where}`,
      correction: `Serve ${o.text} as the contract defines it. If it is registered in a way a static scan cannot see, say so in the result; if the contract should change, ask for a revision of the API contract` })),
  ];
  return { checked: true, frameworks: scan.frameworks, source: c.source, routes: resolved.length, drift: check.drift ?? [], missing: missing.map((o) => `${o.text}${o.id ? ` (${o.id})` : ''}`), findings };
}

/**
 * Contract problems of one task, for the step that turns test results into findings. Only for a task that changed files
 * with routes: drift among the routes in its own files, and missing routes among the endpoints it names. Nothing when
 * there is no approved contract or no supported framework. Never throws: a problem reading files is no finding.
 */
export function contractProblems(ctx, d, item, selection) {
  try {
    const dir = selection?.graph?.dir; const files = selection?.graph?.files ? [...selection.graph.files] : null; if (!dir || !files) return [];
    const changed = (d.snapshots?.[item.snapshot]?.files ?? []).map(toPosix).filter((f) => files.includes(f)); if (!changed.length) return [];
    const c = approvedOpenApi(ctx.root); if (c.reason) return [];
    // Which supported framework the project uses is a fact of the whole project; the routes that count are the task's own.
    const frameworks = routeFrameworks(dir, files); if (!frameworks.length) return [];
    const own = scanRoutes(dir, [...changed, ...files.filter((f) => /(?:^|\/)package\.json$/.test(f))]);
    if (!own.files.length) return [];
    const r = contractDrift(ctx.root, { dir, files, openapi: c.doc, source: c.source, only: own.files, endpoints: refsOf(d.items, item).endpoints ?? [] });
    return r.checked ? r.findings : [];
  } catch { return []; }
}

/** The result of a whole-project check as text. */
export function contractText(r) {
  if (!r.checked) return `Contract drift not checked: ${r.reason}`;
  return [`Contract drift: ${r.routes} route(s) found by ${r.frameworks.join(', ')} scan, compared with ${r.source}`,
    `Routes the contract does not have: ${r.drift.length ? `\n${r.drift.map((x) => `  ${x.hint}${x.source ? ` (${x.source})` : ''}: ${x.reason}`).join('\n')}` : 'none'}`,
    `Contract endpoints not found in the code: ${r.missing.length ? `\n${r.missing.map((x) => `  ${x}`).join('\n')}` : 'none'}`,
    'A static scan does not see routes built at run time. A route reported missing may be registered in a way it cannot read.'].join('\n');
}
