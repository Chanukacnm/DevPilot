// A small read-only dashboard on this computer. It shows the same overview as the status command and has no controls.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, readJson, redact, redactDeep, shortId, writeJson } from '../lib/util.mjs';
import { overview } from '../lib/report.mjs';

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'page.html');
const infoFile = (ctx) => path.join(ctx.root, '.devpilot', 'dashboard.json');
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };

export async function startDashboard(ctx, { port = ctx.config.dashboard.port } = {}) {
  const clients = new Set(); const key = shortId(12); let last = ''; let address;
  const data = () => { try { return JSON.stringify(redactDeep(overview(ctx))); } catch (e) { return JSON.stringify({ error: redact(e.message) }); } };
  const server = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { ...HEADERS, 'Content-Type': type }); res.end(body); };
    // Another website must not reach this server through a name that points to this computer, or read its answers.
    if (![`127.0.0.1:${address.port}`, `localhost:${address.port}`].includes(req.headers.host)) return send(403, 'text/plain', 'Not allowed');
    if (req.headers.origin && ![`http://127.0.0.1:${address.port}`, `http://localhost:${address.port}`].includes(req.headers.origin)) return send(403, 'text/plain', 'Not allowed');
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return send(403, 'text/plain', 'Not allowed');
    const pathname = String(req.url).split('?')[0];
    if (req.method === 'POST' && pathname === '/stop' && req.headers['x-devpilot-key'] === key) { send(200, 'text/plain', 'Stopping'); return void setTimeout(close, 50); }
    if (req.method !== 'GET') return send(405, 'text/plain', 'Read only');
    if (pathname === '/') return send(200, 'text/html; charset=utf-8', fs.readFileSync(PAGE));
    if (pathname === '/api/overview') return send(200, 'application/json; charset=utf-8', data());
    if (pathname === '/api/who') return send(200, 'application/json', JSON.stringify({ app: 'devpilot-flow', id: key.slice(0, 8) }));
    if (pathname === '/events') { if (clients.size >= 20) return send(503, 'text/plain', 'Too many viewers'); res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' }); res.write(`data: ${data()}\n\n`); clients.add(res); req.on('close', () => clients.delete(res)); return undefined; }
    return send(404, 'text/plain', 'Not found');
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
