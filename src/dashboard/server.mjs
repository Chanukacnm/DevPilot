// A small read-only dashboard on this computer. It shows the same overview as the status command and has no controls.
// It also shows the stored design artifacts: only files listed in the manifest, unchanged, as untrusted content.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, hashOf, readJson, redact, redactDeep, sha256, shortId, writeJson } from '../lib/util.mjs';
import { overview } from '../lib/report.mjs';
import { ARTIFACT_DIR, REF_KINDS, artifactFile, readManifest, refsOf } from '../lib/artifacts.mjs';
import { dependencyGraph, graphData } from '../lib/graph.mjs';
import { readKnowledge } from '../lib/knowledge.mjs';
import { diagramFallback, renderMermaid } from '../lib/diagram.mjs';
import { designReviews, versionChanges } from '../lib/design-versions.mjs';
import { extraViews } from './views.mjs';

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'page.html');
const infoFile = (ctx) => path.join(ctx.root, '.devpilot', 'dashboard.json');
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
/**
 * Every artifact file is untrusted: an agent wrote it. The sandbox has no allow-same-origin, so a prototype's scripts run in
 * an opaque origin: they cannot call /api/*, read this page or reach the key. Nothing may be loaded from anywhere.
 */
export const ARTIFACT_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const ARTIFACT_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': ARTIFACT_CSP };
// Markdown and Mermaid are served as text. A Mermaid file asked for with ?view=svg is drawn by the built-in renderer
// (src/lib/diagram.mjs), or explained as text when it cannot be drawn. Anything unknown is text too, never sniffed.
const TYPES = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
export const artifactType = (rel) => TYPES[path.extname(String(rel)).toLowerCase()] ?? 'text/plain; charset=utf-8';
const SHOT = /(?:^|\/)(S-\d{1,5})(?:[^/]*)\.(?:png|webp|jpe?g|svg)$/i;

// Results of visual checks: .devpilot/artifacts/visual-tests/<task>/<run>/result.json, written by the engine (testing.mjs
// runVisual). Their images are served only when a result.json names them, never by a path taken from the address.
const VISUAL_BASE = ['.devpilot', 'artifacts', 'visual-tests'];
const SAFE_NAME = /^(?!\.)[\w.-]{1,80}$/;
const SCREEN_ID = /^S-\d{1,5}$/;
const VISUAL_KINDS = { actual: 'actual', expected: 'expected', diff: 'diffImage' };
const VERDICTS = new Set(['pass', 'difference', 'must-fix']);
const RESULT_LIMIT = 2 * 1024 * 1024; const IMAGE_LIMIT = 64 * 1024 * 1024; const RUNS_READ = 50;
const listDirs = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && SAFE_NAME.test(e.name)).map((e) => e.name); } catch { return []; } };
function readResult(file) {
  try { const st = fs.statSync(file); if (!st.isFile() || st.size > RESULT_LIMIT) return null; const r = JSON.parse(fs.readFileSync(file, 'utf8')); return r && Array.isArray(r.results) ? { r, at: st.mtime.toISOString() } : null; } catch { return null; }
}
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/**
 * The latest visual result of each screen at each width: { 'S-1': [{ width, diffRatio, threshold, verdict, at, task, run,
 * error, files: { actual, expected, diff } }] }. For each task the newest run that compared the screen counts; of those,
 * the newest one for each width. files holds addresses of the /visual/ route, only for images the result names.
 */
export function visualResults(root) {
  const base = path.join(root, ...VISUAL_BASE); const best = new Map();
  for (const task of listDirs(base)) {
    if (task === 'expected') continue;
    const seen = new Set();
    for (const run of listDirs(path.join(base, task)).sort().reverse().slice(0, RUNS_READ)) {
      const got = readResult(path.join(base, task, run, 'result.json')); if (!got) continue;
      const rows = got.r.results.filter((x) => x && SCREEN_ID.test(x.screen) && Number.isInteger(x.width) && x.width > 0);
      const here = new Set(rows.map((x) => x.screen));
      for (const x of rows) {
        if (seen.has(x.screen)) continue;
        const key = `${x.screen}|${x.width}`; const prev = best.get(key); if (prev && prev.at >= got.at) continue;
        const files = Object.fromEntries(Object.entries(VISUAL_KINDS).filter(([, k]) => typeof x[k] === 'string' && /\.png$/i.test(x[k])).map(([kind]) => [kind, `/visual/${task}/${run}/${kind}/${x.screen}-${x.width}`]));
        best.set(key, { screen: x.screen, width: x.width, diffRatio: num(x.diffRatio), threshold: num(x.threshold), verdict: VERDICTS.has(x.verdict) ? x.verdict : null, at: got.at, task, run, ...(typeof x.error === 'string' ? { error: x.error.slice(0, 300) } : {}), ...(x.layout ? { layout: true } : {}), files });
      }
      for (const s of here) seen.add(s);
    }
  }
  const out = {};
  for (const x of [...best.values()].sort((a, b) => b.width - a.width)) { const { screen, ...rest } = x; (out[screen] ??= []).push(rest); }
  return out;
}

/** The image a result.json under visual-tests/<task>/<run>/ names for this screen, width and kind, inside visual-tests, or null. */
export function visualFile(root, task, run, kind, screen, width) {
  if (!SAFE_NAME.test(task) || !SAFE_NAME.test(run) || task === 'expected' || !Object.hasOwn(VISUAL_KINDS, kind) || !SCREEN_ID.test(screen)) return null;
  const base = path.join(root, ...VISUAL_BASE); const got = readResult(path.join(base, task, run, 'result.json')); if (!got) return null;
  const row = got.r.results.find((x) => x?.screen === screen && x?.width === width); const rel = row?.[VISUAL_KINDS[kind]];
  if (typeof rel !== 'string' || !/\.png$/i.test(rel) || path.isAbsolute(rel)) return null;
  try {
    const real = fs.realpathSync(path.resolve(root, rel)); const inside = path.relative(fs.realpathSync(base), real);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
    const st = fs.statSync(real); return st.isFile() && st.size <= IMAGE_LIMIT ? real : null;
  } catch { return null; }
}

/**
 * The design as the dashboard and the editor show it: the overview's design part, and for each version its files (path and
 * type), IDs and requirements, the tasks that name each screen, component, entity, DTO, endpoint and decision, and the latest
 * screenshot of each screen when a visual test stored one. Each version also says what changed since the one before it
 * (files, and the IDs of its JSON files), and each artifact carries the findings of its design review. Never the contents
 * of a file.
 */
export function designView(ctx, o = overview(ctx)) {
  const base = o.design ?? { enabled: false, interface: null, gates: [], artifacts: [], coverage: {} };
  const m = readManifest(ctx.root); const items = ctx.state.items ?? {};
  const reviews = designReviews(ctx.state);
  const artifacts = base.artifacts.map((a) => { const changes = m.artifacts[a.id] ? versionChanges(ctx.root, m.artifacts[a.id]) : new Map(); return { ...a, review: reviews[a.id] ?? null, versions: a.versions.map((v) => { const s = m.artifacts[a.id]?.versions.find((x) => x.v === v.v); return { ...v, ids: s?.ids ?? {}, requirements: s?.requirements ?? [], summary: s?.summary ?? '', changes: changes.get(v.v) ?? null }; }) }; });
  const trace = Object.fromEntries(REF_KINDS.map((k) => [k, Object.create(null)]));
  for (const t of o.tasks ?? []) {
    const it = items[t.id]; if (!it) continue; const refs = refsOf(items, it);
    for (const k of REF_KINDS) for (const x of refs[k] ?? []) (trace[k][x] ??= []).push({ id: t.id, title: t.title, status: t.status, group: t.group });
  }
  const visualTests = [];
  for (const a of Object.values(m.artifacts)) {
    if (a.kind !== 'visual-tests') continue; const v = a.versions.find((x) => x.v === a.current); if (!v) continue;
    for (const f of v.files ?? []) { const s = SHOT.exec(f.path); if (s) visualTests.push({ screen: s[1].toUpperCase(), artifact: a.id, v: v.v, path: f.path, at: v.at, status: v.status }); }
  }
  return { ...base, artifacts, trace, visualTests, visualResults: visualResults(ctx.root) };
}

export async function startDashboard(ctx, { port = ctx.config.dashboard.port } = {}) {
  const clients = new Set(); const key = shortId(12); let last = ''; let address;
  const data = () => { try { return JSON.stringify(redactDeep(overview(ctx))); } catch (e) { return JSON.stringify({ error: redact(e.message) }); } };
  const design = () => { try { return JSON.stringify(redactDeep(designView(ctx))); } catch (e) { return JSON.stringify({ error: redact(e.message) }); } };
  // Read only: the knowledge is checked against its evidence on every request, but never refreshed here, so stale facts
  // show as stale. The graph built from it is kept while the knowledge (its version and which facts are stale or
  // outdated), the saved state and the design manifest stay the same: building it again for a large project takes long.
  let graphCache = { key: null, body: null, data: null };
  const graphObject = () => {
    try {
      const st = ctx.store.load(); const k = readKnowledge(ctx, { state: st.state });
      let manifest = ''; try { manifest = sha256(fs.readFileSync(path.join(ctx.root, ARTIFACT_DIR, 'manifest.json'))); } catch { /* no design yet */ }
      const key = hashOf([k.version, k.builtAt, k.facts.filter((f) => f.status === 'stale').map((f) => [f.id, f.changed]), k.outdated, k.missing, k.damaged, st.seq, st.hash, manifest]);
      if (graphCache.key !== key) { const data = redactDeep(graphData(dependencyGraph(ctx, { state: st.state, knowledge: k }), { knowledge: k, recheck: st.state.meta?.recheck ?? {} })); graphCache = { key, body: JSON.stringify(data), data }; }
      return graphCache;
    } catch (e) { return { body: JSON.stringify({ error: redact(e.message) }), data: { error: redact(e.message) } }; }
  };
  const graph = () => graphObject().body;
  // Read only, beside the overview: security findings, team, policies, audit trail, graph summary and latest test results.
  // The views are asked for on every update, so the graph summary in them is checked against the knowledge at most every 30 s.
  let viewsGraph = { at: -Infinity, data: null };
  const views = () => {
    try {
      if (Date.now() - viewsGraph.at >= 30_000) viewsGraph = { at: Date.now(), data: graphObject().data };
      return JSON.stringify(redactDeep(extraViews(ctx, { graph: viewsGraph.data })));
    } catch (e) { return JSON.stringify({ error: redact(e.message) }); }
  };
  // Read only: the readiness record and the progress by phase. Nothing here can authorize or record anything.
  const readiness = () => { try { const o = overview(ctx); return JSON.stringify(redactDeep({ readiness: o.readiness, phases: o.phases, ci: o.ci })); } catch (e) { return JSON.stringify({ error: redact(e.message) }); } };
  const server = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { ...HEADERS, 'Content-Type': type }); res.end(body); };
    // Another website must not reach this server through a name that points to this computer, or read its answers.
    if (![`127.0.0.1:${address.port}`, `localhost:${address.port}`].includes(req.headers.host)) return send(403, 'text/plain', 'Not allowed');
    if (req.headers.origin && ![`http://127.0.0.1:${address.port}`, `http://localhost:${address.port}`].includes(req.headers.origin)) return send(403, 'text/plain', 'Not allowed');
    const [pathname, query = ''] = String(req.url).split('?');
    // The one exception: an artifact may be shown in a frame of another page, the editor's preview. The frame cannot read
    // anything back (another origin, and the artifact runs sandboxed in an opaque origin), and the artifact holds no secret.
    const framed = req.method === 'GET' && pathname.startsWith('/artifact/') && req.headers['sec-fetch-dest'] === 'iframe';
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']) && !framed) return send(403, 'text/plain', 'Not allowed');
    if (req.method === 'POST' && pathname === '/stop' && req.headers['x-devpilot-key'] === key) { send(200, 'text/plain', 'Stopping'); return void setTimeout(close, 50); }
    if (req.method !== 'GET') return send(405, 'text/plain', 'Read only');
    if (pathname === '/') return send(200, 'text/html; charset=utf-8', fs.readFileSync(PAGE));
    if (pathname === '/api/overview') return send(200, 'application/json; charset=utf-8', data());
    if (pathname === '/api/design') return send(200, 'application/json; charset=utf-8', design());
    if (pathname === '/api/readiness') return send(200, 'application/json; charset=utf-8', readiness());
    if (pathname === '/api/graph') return send(200, 'application/json; charset=utf-8', graph());
    if (pathname === '/api/views') return send(200, 'application/json; charset=utf-8', views());
    if (pathname.startsWith('/artifact/')) return artifact(pathname);
    if (pathname.startsWith('/visual/')) return visual(pathname);
    if (pathname === '/api/who') return send(200, 'application/json', JSON.stringify({ app: 'devpilot-flow', id: key.slice(0, 8) }));
    if (pathname === '/events') { if (clients.size >= 20) return send(503, 'text/plain', 'Too many viewers'); res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' }); res.write(`data: ${data()}\n\n`); clients.add(res); req.on('close', () => clients.delete(res)); return undefined; }
    return send(404, 'text/plain', 'Not found');

    /**
     * /artifact/<id>/<version>/<path>: one file listed in that version of the manifest, with the hash it was recorded with.
     * A Mermaid file with ?view=svg comes as the built-in drawing of those same checked bytes, or as text that says why not.
     */
    function artifact(p) {
      const m = /^\/artifact\/([\w-]{1,60})\/(\d{1,6})\/(.{1,400})$/.exec(p); if (!m) return send(404, 'text/plain', 'Not found');
      let rel; try { rel = m[3].split('/').map(decodeURIComponent).join('/'); } catch { return send(404, 'text/plain', 'Not found'); }
      let body;
      try {
        const file = artifactFile(ctx.root, m[1], m[2], rel); body = fs.readFileSync(file);
        // Checked again on the bytes that are sent, so a file changed after the check is not served either.
        const entry = readManifest(ctx.root).artifacts[m[1]].versions.find((x) => x.v === Number(m[2])).files.find((f) => f.path === rel);
        if (sha256(body) !== entry.sha256) return send(404, 'text/plain', 'Not found');
      } catch { return send(404, 'text/plain', 'Not found'); }
      let type = artifactType(rel);
      if (query === 'view=svg' && /\.mmd$/i.test(rel)) { const source = body.toString('utf8'); const r = renderMermaid(source); body = Buffer.from(r.ok ? r.svg : diagramFallback(r, source)); type = r.ok ? 'image/svg+xml' : 'text/plain; charset=utf-8'; }
      res.writeHead(200, { ...ARTIFACT_HEADERS, 'Content-Type': type, 'Content-Length': body.length }); res.end(body); return undefined;
    }

    /** /visual/<task>/<run>/<actual|expected|diff>/<S-n>-<width>: an image that result.json of that run names. */
    function visual(p) {
      const m = /^\/visual\/([^/]{1,80})\/([^/]{1,80})\/(actual|expected|diff)\/(S-\d{1,5})-(\d{1,5})$/.exec(p); if (!m) return send(404, 'text/plain', 'Not found');
      const file = visualFile(ctx.root, m[1], m[2], m[3], m[4], Number(m[5])); if (!file) return send(404, 'text/plain', 'Not found');
      let body; try { body = fs.readFileSync(file); } catch { return send(404, 'text/plain', 'Not found'); }
      res.writeHead(200, { ...ARTIFACT_HEADERS, 'Content-Type': 'image/png', 'Content-Length': body.length }); res.end(body); return undefined;
    }
  });
  const listen = (p) => new Promise((ok, no) => { server.once('error', no); server.listen(p, '127.0.0.1', () => { server.off('error', no); ok(); }); });
  try { await listen(port); } catch (e) { if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e; await listen(0); } // someone else uses the port: take a free one
  address = server.address();
  // Reading one file size is cheap. The overview is calculated only after a change, or once a minute to refresh times.
  let tick = 0; const timer = setInterval(() => {
    let mark; try { const st = fs.statSync(ctx.store.journalFile); mark = `${st.size}`; } catch { mark = 'none'; }
    if (!clients.size || (mark === last && ++tick % 60)) return; last = mark; const body = data(); for (const c of clients) c.write(`data: ${body}\n\n`);
  }, 1000);
  function close() { clearInterval(timer); for (const c of clients) c.end(); server.close(); server.closeAllConnections?.(); if (readJson(infoFile(ctx), {}).key === key) fs.rmSync(infoFile(ctx), { force: true }); }
  const url = `http://127.0.0.1:${address.port}/`; writeJson(infoFile(ctx), { url, pid: process.pid, key });
  for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => { close(); process.exit(0); });
  return { url, close, port: address.port };
}

export async function dashboardInfo(ctx) {
  const i = readJson(infoFile(ctx), null); if (!i || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(i.url)) return null;
  try { const r = await (await fetch(`${i.url}api/who`, { signal: AbortSignal.timeout(1500) })).json(); return r.app === 'devpilot-flow' && r.id === i.key.slice(0, 8) ? i : null; } catch { return null; }
}
export async function stopDashboard(ctx) {
  const i = await dashboardInfo(ctx); if (!i) { fs.rmSync(infoFile(ctx), { force: true }); return false; }
  const r = await fetch(`${i.url}stop`, { method: 'POST', headers: { 'X-DevPilot-Key': i.key } }); if (!r.ok) fail('NO_STOP', 'The dashboard did not stop.'); return true;
}
