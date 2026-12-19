'use strict';
// One connection per project folder to the project's local DevPilot status service (the dashboard server of the plugin).
// The service is read-only and pushes the overview whenever the project's journal changes, so the extension never reads or
// writes the saved state itself. One source of truth: the plugin's engine.
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { sseParser } = require('./sse');

const URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/$/;
const LIMIT = 4 * 1024 * 1024;
// The design files whose names and IDs the Design Studio view shows. Each version's files never change (the service checks
// their hashes), so each is read once.
const DESIGN_DOCS = { 'ui-design': ['screens.json', 'components.json'], data: ['models.json'], api: ['api/openapi.json'] };
const artifactPath = (id, v, rel) => `/artifact/${encodeURIComponent(id)}/${Number(v)}/${rel.split('/').map(encodeURIComponent).join('/')}`;

/** Run the plugin's command-line tool in a folder. Arguments are passed as a list, never through a shell. */
function runCli({ node = 'node', cli, cwd, args, timeout = 120_000 }) {
  return new Promise((resolve) => {
    const env = { ...process.env }; for (const k of ['CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) delete env[k]; // the extension is not a Claude Code session
    let out = ''; let err = ''; let done = false;
    const p = spawn(node, [cli, ...args], { cwd, env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const end = (code, extra = '') => { if (done) return; done = true; clearTimeout(t); resolve({ code, out: out.trim(), err: `${err}${extra}`.trim() }); };
    const t = setTimeout(() => { p.kill(); end(null, '\nTimed out'); }, timeout);
    p.stdout.on('data', (c) => { if (out.length < LIMIT) out += c; });
    p.stderr.on('data', (c) => { if (err.length < LIMIT) err += c; });
    p.on('error', (e) => end(null, e.code === 'ENOENT' ? `${node} was not found. Install Node.js 20.11 or later, or set devpilot.nodePath.` : e.message));
    p.on('close', (code) => end(code));
  });
}

function get(port, pathName, { timeout = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout }, (res) => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > LIMIT) req.destroy(new Error('The answer is too large')); });
      res.on('end', () => (res.statusCode === 200 ? resolve(body) : reject(new Error(`HTTP ${res.statusCode}`))));
    });
    req.on('timeout', () => req.destroy(new Error('No answer')));
    req.on('error', reject);
  });
}

class Connection extends EventEmitter {
  /** folder: the project's folder. plugin(): { cli } or { error }. node: the Node.js program. */
  constructor({ folder, plugin, node = 'node', autoStart = true, log = () => {} }) {
    super();
    Object.assign(this, { folder, plugin, node, autoStart, log });
    this.state = 'connecting'; this.overview = null; this.port = null; this.started = null; this.retries = 0; this.timer = null; this.stream = null; this.disposed = false;
    this.design = null; this.designSig = ''; this.designDocs = new Map(); this.designBusy = false; this.designAgain = false;
    this.views = null; this.viewsSig = ''; this.viewsBusy = false; this.viewsAgain = false;
  }

  get hasProject() { try { return fs.statSync(path.join(this.folder, '.devpilot')).isDirectory(); } catch { return false; } }
  set(state, overview = this.overview) {
    const changed = state !== this.state || overview !== this.overview; this.state = state; this.overview = overview;
    if (state !== 'connected' || !overview?.design?.enabled) { this.design = null; this.designSig = ''; } // nothing old is shown as current
    if (state !== 'connected') { this.views = null; this.viewsSig = ''; }
    if (changed) this.emit('change');
    if (state === 'connected' && overview?.design?.enabled) this.loadDesign();
    if (state === 'connected' && overview && !overview.error) this.loadViews();
  }

  /**
   * Security findings, team, policies, audit trail, graph summary and latest test results (/api/views), read on each overview
   * from the same service, checked again by its key. A service too old to answer leaves the sections saying so.
   */
  async loadViews() {
    if (this.viewsBusy) { this.viewsAgain = true; return; }
    this.viewsBusy = true;
    try {
      const s = await this.service(); if (!s || s.port !== this.port) throw new Error('The status service is not the one connected to');
      const text = await get(s.port, '/api/views'); const v = JSON.parse(text);
      if (this.state !== 'connected') return;
      if (text !== this.viewsSig) { this.viewsSig = text; this.views = v && typeof v === 'object' && !Array.isArray(v) ? v : null; this.emit('change'); }
    } catch (e) { this.log(`The project views could not be read: ${e.message}`); }
    finally { this.viewsBusy = false; if (this.viewsAgain) { this.viewsAgain = false; this.loadViews(); } }
  }

  /**
   * The design as the status service lists it (/api/design), with the few design files the tree names things from. Read on
   * each overview, and only while the project designs first, from the same service, checked again by its key.
   */
  async loadDesign() {
    if (this.designBusy) { this.designAgain = true; return; }
    this.designBusy = true;
    try {
      const s = await this.service(); if (!s || s.port !== this.port) throw new Error('The status service is not the one connected to');
      const text = await get(s.port, '/api/design'); const d = JSON.parse(text); if (d?.error) throw new Error(String(d.error));
      const docs = {}; let fresh = false;
      for (const a of Array.isArray(d.artifacts) ? d.artifacts : []) {
        const want = Object.hasOwn(DESIGN_DOCS, a?.id) ? DESIGN_DOCS[a.id] : []; const v = (a.versions ?? []).find((x) => x?.v === a.current);
        if (!v || !Number.isInteger(v.v)) continue;
        for (const rel of want) {
          if (!(v.files ?? []).some((f) => f?.path === rel)) continue; const key = `${a.id}/${v.v}/${rel}`;
          if (!this.designDocs.has(key)) { try { this.designDocs.set(key, JSON.parse(await get(s.port, artifactPath(a.id, v.v, rel)))); fresh = true; } catch (e) { this.log(`${key} could not be read: ${e.message}`); continue; } }
          docs[key] = this.designDocs.get(key);
        }
      }
      if (this.state !== 'connected' || !this.overview?.design?.enabled) return;
      if (text !== this.designSig || fresh || !this.design) { this.designSig = text; this.design = { ...d, docs }; this.emit('change'); }
    } catch (e) { this.log(`The design could not be read: ${e.message}`); }
    finally { this.designBusy = false; if (this.designAgain) { this.designAgain = false; this.loadDesign(); } }
  }

  /** The running status service of this project, checked by its own answer, or null. */
  async service() {
    let info; try { info = JSON.parse(fs.readFileSync(path.join(this.folder, '.devpilot', 'dashboard.json'), 'utf8')); } catch { return null; }
    const m = URL_RE.exec(String(info?.url ?? '')); if (!m || typeof info.key !== 'string') return null;
    try { const who = JSON.parse(await get(Number(m[1]), '/api/who', { timeout: 1500 })); return who.app === 'devpilot-flow' && who.id === info.key.slice(0, 8) ? { url: info.url, port: Number(m[1]), key: info.key } : null; } catch { return null; }
  }

  async cli(args, opts) { const p = this.plugin(); if (p.error) return { code: null, out: '', err: p.error }; return runCli({ node: this.node, cli: p.cli, cwd: this.folder, args, ...opts }); }

  /** Connect, and start the project's status service first when allowed. */
  async connect({ start = this.autoStart } = {}) {
    if (this.disposed) return;
    clearTimeout(this.timer); this.timer = null;
    if (!this.hasProject) { this.close(); return this.set('none', null); }
    if (this.plugin().error) { this.close(); return this.set('no-cli', null); }
    if (this.stream) return undefined;
    if (this.state !== 'connected') this.set('connecting');
    let s = await this.service();
    if (!s && start) {
      const r = await this.cli(['dashboard'], { timeout: 30_000 });
      this.log(`devpilot dashboard: exit ${r.code}${r.out ? `\n${r.out}` : ''}${r.err ? `\n${r.err}` : ''}`);
      s = await this.service(); if (s) this.started = s.key; // stopped again when the extension ends
    }
    if (!s) { this.set('disconnected', null); return this.retry(); }
    this.port = s.port; this.url = s.url; this.subscribe();
    return undefined;
  }

  subscribe() {
    const parse = sseParser((text) => { try { const o = JSON.parse(text); this.retries = 0; this.set('connected', o); } catch (e) { this.log(`An update could not be read: ${e.message}`); } });
    const req = http.get({ host: '127.0.0.1', port: this.port, path: '/events', headers: { Accept: 'text/event-stream' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return this.lost(`HTTP ${res.statusCode}`); }
      res.setEncoding('utf8'); res.on('data', parse); res.on('end', () => this.lost('The status service ended the connection')); res.on('error', (e) => this.lost(e.message));
      return undefined;
    });
    req.on('error', (e) => this.lost(e.message));
    this.stream = req;
  }

  lost(why) { if (!this.stream || this.disposed) return; this.log(`Connection lost: ${why}`); this.stream.destroy(); this.stream = null; this.set('disconnected', null); this.retry(); }

  /** Look again for a running service: every 5 s for a minute, then every 30 s. It is never started from here. */
  retry() { if (this.disposed || this.timer) return; const wait = this.retries++ < 12 ? 5000 : 30_000; this.timer = setTimeout(() => { this.timer = null; this.connect({ start: false }); }, wait); }

  async refresh() { if (this.stream && this.port) { try { this.set('connected', JSON.parse(await get(this.port, '/api/overview'))); return; } catch (e) { this.log(`Refresh failed: ${e.message}`); } } this.close(); await this.connect({ start: this.autoStart }); }

  close() { if (this.stream) { const s = this.stream; this.stream = null; s.destroy(); } }

  /** End the connection. A status service that this connection started is stopped again; one started by someone else is left running. */
  async dispose() {
    this.disposed = true; clearTimeout(this.timer); this.close();
    if (this.started) { try { const s = await this.service(); if (s?.key === this.started) await this.cli(['dashboard', 'stop'], { timeout: 10_000 }); } catch { /* it ends with its process */ } }
    this.removeAllListeners();
  }
}

module.exports = { Connection, runCli, URL_RE, artifactPath };
