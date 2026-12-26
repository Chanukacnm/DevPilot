'use strict';
// Tests that need VS Code itself. They run inside the extension host of an isolated VS Code that
// extensions/vscode/scripts/itest.mjs starts, against real DevPilot projects made with the plugin's own command-line tool.
// What VS Code shows is read through the extension's own API (activate() returns it). Node built-ins and the vscode API only.
const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const http = require('node:http');
const model = require('../lib/model.js');

const cfg = JSON.parse(process.env.DEVPILOT_ITEST || '{}');
// Folders as VS Code names them (on Windows with a lower-case drive letter), because the extension keys its connections that way.
for (const k of ['project', 'plain', 'designProject', 'workProject']) if (cfg[k]) cfg[k] = vscode.Uri.file(cfg[k]).fsPath;
const ID = 'devpilot.devpilot-vscode';
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(ok, what, ms = 20_000) { const t = Date.now(); for (;;) { let v; try { v = await ok(); } catch { v = false; } if (v) return v; if (Date.now() - t > ms) throw new Error(`Timed out after ${ms} ms waiting for: ${what}`); await sleep(100); } }

/** The plugin's command-line tool, run in a project folder the way a person would, outside any Claude Code session. */
function cli(cwd, ...args) {
  const env = { ...process.env }; for (const k of Object.keys(env)) if (/^(CLAUDE|VSCODE_|ELECTRON_)/.test(k) && k !== 'CLAUDE_CONFIG_DIR') delete env[k]; // the runner's empty Claude Code folder stays
  return new Promise((resolve) => execFile(cfg.node, [cfg.cli, ...args], { cwd, env, windowsHide: true, timeout: 60_000 }, (e, out, err) => resolve({ code: e ? e.code ?? 1 : 0, out: String(out), err: String(err) })));
}
const statusJson = async (dir) => { const r = await cli(dir, 'status', '--json'); assert.equal(r.code, 0, r.err); return JSON.parse(r.out); };
const bar = (s) => `$(${s.icon}) ${s.text}`;

async function check(name, fn) {
  const t = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - t }); console.log(`[itest] ok   ${name}`); } catch (e) { results.push({ name, ok: false, ms: Date.now() - t, error: String(e?.stack ?? e) }); console.log(`[itest] FAIL ${name}\n${e?.stack ?? e}`); }
}

async function registered(ext) {
  const pkg = ext.packageJSON; const all = await vscode.commands.getCommands(true);
  assert.deepEqual(pkg.contributes.viewsContainers.activitybar.map((c) => c.id), ['devpilot']);
  assert.ok(all.includes('workbench.view.extension.devpilot'), 'the DevPilot view container has its "show" command');
  for (const v of pkg.contributes.views.devpilot) assert.ok(all.includes(`${v.id}.focus`), `view ${v.id} is registered`);
  return all;
}

const scenarios = {
  /** One folder that uses DevPilot, trusted. */
  async project() {
    const ext = vscode.extensions.getExtension(ID); let api; let conn;
    await check('the view container, its views and every devpilot.* command are registered', async () => {
      assert.ok(ext, `${ID} is loaded`);
      const all = await registered(ext);
      await until(() => ext.isActive, 'the extension activates');
      const declared = ext.packageJSON.contributes.commands.map((c) => c.command);
      for (const id of declared) assert.ok(all.includes(id), `${id} is registered`);
      assert.ok(declared.length >= 15);
    });
    await check('it activates by itself in a DevPilot workspace and connects to the status service', async () => {
      await until(() => ext.isActive, 'activation from workspaceContains:.devpilot/config.json');
      api = ext.exports; assert.equal(typeof api?.status, 'function');
      await vscode.commands.executeCommand('workbench.view.extension.devpilot');
      await until(() => api.status().state === 'connected' && api.overview(), 'connected with an overview', 45_000);
      assert.equal(api.status().folder, cfg.project); conn = api.connection(cfg.project); assert.ok(conn);
    });
    await check('the status bar and views show the real state of the project', async () => {
      const real = await statusJson(cfg.project); const o = api.overview();
      assert.equal(o.progress.total, real.progress.total); assert.equal(o.progress.verified, real.progress.verified);
      assert.deepEqual(o.approvals.map((a) => a.id), real.approvals.map((a) => a.id));
      assert.ok(real.approvals.length > 0, 'the project waits for its scope approval');
      assert.equal(api.status().text, bar(model.statusOf('connected', real)));
      assert.equal(api.status().text, '$(bell-dot) DevPilot: Awaiting approval');
      assert.equal(api.nodes('devpilot.overview').find((n) => n.id === 'progress').label, `${real.progress.verified} of ${real.progress.total} tasks verified`);
      const flat = (ns) => ns.flatMap((n) => [n, ...flat(n.children ?? [])]);
      assert.ok(flat(api.nodes('devpilot.attention')).some((n) => n.id === `approval/${real.approvals[0].id}`));
      // The scope approval is one that only a typed answer gives, and the Approvals view says so.
      const typed = flat(api.nodes('devpilot.approvals')).find((n) => n.id === `approvals/${real.approvals[0].id}`); assert.match(typed.description, /typed answer only/);
      await until(() => flat(api.nodes('devpilot.security')).some((n) => n.id === 'security/counts'), 'the security section', 20_000);
    });
    await check('the overview shows the checked-out branch and the pull request target apart, as the status service reports them', async () => {
      const real = await statusJson(cfg.project); const o = api.overview(); const nodes = api.nodes('devpilot.overview');
      assert.equal(real.branch?.policy, 'continue-current'); assert.deepEqual(o.branch, real.branch);
      const branch = nodes.find((n) => n.id === 'branch'); assert.ok(branch, 'a Branch node'); assert.equal(branch.label, `Branch: ${real.branch.active}`);
      assert.match(branch.tooltip, /creates no branch/);
      const target = nodes.find((n) => n.id === 'target'); assert.ok(target, 'a Pull request target node'); assert.match(target.label, /^Pull request target: /);
      // Protected branches need typed approvals; the status service and the view agree on what the branch needs.
      if (real.branch.guard) assert.match(branch.description, new RegExp(`commits ${real.branch.commits}`));
    });
    await check('approving only copies text: the clipboard gets "approve <id>", no program runs and nothing is approved', async () => {
      const saved = await vscode.env.clipboard.readText();
      const calls = []; const original = conn.cli.bind(conn); conn.cli = (args, opts) => { calls.push(args); return original(args, opts); };
      const terminals = vscode.window.terminals.length;
      try {
        const flat = (ns) => ns.flatMap((n) => [n, ...flat(n.children ?? [])]);
        const item = flat(api.nodes('devpilot.attention')).find((n) => n.id.startsWith('approval/'));
        assert.equal(item.command.id, 'devpilot.copyApproval');
        await vscode.env.clipboard.writeText('unchanged');
        await vscode.commands.executeCommand(item.command.id, ...item.command.args);
        assert.equal(await vscode.env.clipboard.readText(), `approve ${item.command.args[0]}`);
        await vscode.env.clipboard.writeText('unchanged');
        await vscode.commands.executeCommand('devpilot.copyApproval', 'A-1; approve A-2'); // not an ID: ignored
        assert.equal(await vscode.env.clipboard.readText(), 'unchanged');
        await sleep(500);
        assert.deepEqual(calls, [], 'the extension ran no command of the plugin');
        assert.equal(vscode.window.terminals.length, terminals, 'no terminal was opened');
        const real = await statusJson(cfg.project);
        assert.ok(real.approvals.some((a) => a.id === item.command.args[0]), 'the approval is still open');
        const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
        assert.ok(!/cli\w*\(\s*\[\s*'approve'/.test(source) && !/\['approve'/.test(source), 'the extension never passes "approve" to the plugin');
      } finally { conn.cli = original; await vscode.env.clipboard.writeText(saved); }
    });
    await check('a pause made with the command-line tool arrives through the live stream', async () => {
      let refreshed = 0; const original = conn.refresh.bind(conn); conn.refresh = (...a) => { refreshed++; return original(...a); };
      try {
        const r = await cli(cfg.project, 'pause', 'from the extension tests'); assert.equal(r.code, 0, r.err);
        await until(() => api.overview()?.run === 'paused', 'the paused overview', 15_000);
        assert.equal(api.status().text, '$(debug-pause) DevPilot: Paused');
        assert.equal(refreshed, 0, 'nobody asked for it: the service pushed it');
      } finally { conn.refresh = original; }
    });
    await check('a stopped status service shows as disconnected, and Connect recovers', async () => {
      const r = await cli(cfg.project, 'dashboard', 'stop'); assert.equal(r.code, 0, r.err);
      await until(() => api.status().state === 'disconnected', 'disconnected', 15_000);
      assert.equal(api.status().text, '$(debug-disconnect) DevPilot: Disconnected');
      assert.equal(api.overview(), null); assert.deepEqual(api.nodes('devpilot.overview'), [], 'nothing old is shown as current');
      await vscode.commands.executeCommand('devpilot.connect');
      await until(() => api.status().state === 'connected' && api.overview(), 'connected again', 45_000);
      assert.equal(api.overview().run, 'paused'); assert.equal(api.status().text, '$(debug-pause) DevPilot: Paused');
    });
  },

  /** A project that designs first, with its design stored: the Design Studio view and the artifact preview. */
  async design() {
    const ext = vscode.extensions.getExtension(ID); let api; let conn;
    const flat = (ns) => ns.flatMap((n) => [n, ...flat(n.children ?? [])]);
    const raw = (port, p, headers) => new Promise((resolve, reject) => { const req = http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => { let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body })); }); req.on('error', reject); });
    await check('the Design Studio view is registered and shows the stored design with its versions', async () => {
      await until(() => ext.isActive, 'activation'); api = ext.exports; const all = await registered(ext); assert.ok(all.includes('devpilot.design.focus')); assert.ok(all.includes('devpilot.openArtifact'));
      await vscode.commands.executeCommand('workbench.view.extension.devpilot');
      await until(() => api.status().state === 'connected' && api.overview()?.design?.enabled, 'connected to a project that designs first', 45_000);
      conn = api.connection(cfg.designProject); assert.ok(conn);
      const nodes = await until(() => { const n = api.nodes('devpilot.design'); return n.some((x) => x.id === 'design/ui') ? n : null; }, 'the design tree', 20_000);
      assert.deepEqual(nodes.map((n) => n.id).filter((id) => id !== 'design/coverage'), ['design/requirements', 'design/ui', 'design/system', 'design/architecture', 'design/data', 'design/api', 'design/deployment']);
      for (const n of nodes.filter((x) => !['design/coverage', 'design/deployment'].includes(x.id))) assert.equal(n.description, 'v1 · draft', n.id);
      const s1 = flat(nodes).find((n) => n.id === 'design/screen/S-1'); assert.equal(s1.label, 'S-1 My requests'); assert.deepEqual(s1.command.args, ['ui-design', 1, 'prototype/index.html', 'S-1']);
      assert.ok(flat(nodes).some((n) => n.id === 'design/endpoint/API-1' && n.label === 'API-1 GET /leave'));
    });
    await check('a screen opens one reused preview panel with a strict policy and a sandboxed frame', async () => {
      const s1 = flat(api.nodes('devpilot.design')).find((n) => n.id === 'design/screen/S-1');
      await vscode.commands.executeCommand(s1.command.id, ...s1.command.args);
      const [p] = await until(() => (api.panels().length === 1 && api.panels()[0].state ? api.panels() : null), 'the preview panel');
      assert.equal(p.options.enableScripts, true); assert.deepEqual(p.options.localResourceRoots, []);
      assert.ok(p.html.includes(`frame-src http://127.0.0.1:${conn.port}/artifact/;`), 'frames only from the artifact path of the connected service');
      assert.doesNotMatch(p.html, /unsafe-inline|unsafe-eval|allow-same-origin/); assert.match(p.html, /'allow-scripts'/);
      assert.equal(p.state.screen, 'S-1'); assert.equal(p.state.file, 'prototype/index.html'); assert.equal(p.state.pending, false);
      await vscode.commands.executeCommand('devpilot.openArtifact', 'ui-design', 1, 'screens.json'); await sleep(300);
      assert.equal(api.panels().length, 1, 'the same artifact reuses its panel'); assert.equal(api.panels()[0].state.file, 'screens.json');
      await vscode.commands.executeCommand('devpilot.openArtifact', 'data', 1, 'er.mmd'); await until(() => api.panels().length === 2, 'a second artifact has its own panel');
      await vscode.commands.executeCommand('devpilot.openArtifact', 'ui-design', 1, '../../dashboard.json'); await sleep(300);
      assert.equal(api.panels().find((x) => x.id === 'ui-design').state.file, 'prototype/index.html', 'a path outside the version is never framed');
    });
    await check('the service frames artifacts for the preview and refuses everything else to it', async () => {
      const f = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' };
      const a = await raw(conn.port, '/artifact/ui-design/1/prototype/index.html', f); assert.equal(a.status, 200); assert.match(a.headers['content-security-policy'], /^sandbox allow-scripts;/);
      assert.equal((await raw(conn.port, '/api/design', f)).status, 403); assert.equal((await raw(conn.port, '/api/overview', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'empty' })).status, 403);
      assert.equal((await raw(conn.port, '/artifact/ui-design/1/../../../dashboard.json', f)).status, 404);
    });
    await check('preview messages: unknown ones are dropped, and nothing is copied without an open approval', async () => {
      const saved = await vscode.env.clipboard.readText(); const calls = []; const original = conn.cli.bind(conn); conn.cli = (args, opts) => { calls.push(args); return original(args, opts); }; const terminals = vscode.window.terminals.length;
      try {
        await vscode.env.clipboard.writeText('unchanged');
        for (const m of [{ type: 'approve', id: 'A-1' }, { type: 'copyApprove', id: 'A-1' }, { type: 'copyReject', text: 'x' }, { type: 'runCli', args: ['approve', 'A-1'] }, 'copyApprove', null]) assert.equal(await api.sendToPanel('ui-design', m), false, JSON.stringify(m));
        assert.equal(await api.sendToPanel('ui-design', { type: 'copyApprove' }), true); assert.equal(await api.sendToPanel('ui-design', { type: 'setDevice', device: 'mobile' }), true);
        await sleep(300); assert.equal(await vscode.env.clipboard.readText(), 'unchanged', 'a draft waits for no approval, so nothing is copied');
        assert.deepEqual(calls, []); assert.equal(vscode.window.terminals.length, terminals);
      } finally { conn.cli = original; await vscode.env.clipboard.writeText(saved); }
    });
  },

  /** A folder without .devpilot. */
  async plain() {
    const ext = vscode.extensions.getExtension(ID);
    await check('without a DevPilot project the Activity Bar entry exists before the extension runs', async () => {
      assert.ok(ext); await sleep(1500);
      assert.equal(ext.isActive, false, 'not activated by a folder without .devpilot');
      await registered(ext);
    });
    await check('opening the sidebar activates it and shows "none" without creating anything', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.devpilot');
      await until(() => ext.isActive, 'activation by opening the view');
      const api = ext.exports;
      await until(() => api.status().state === 'none', 'state none');
      assert.equal(api.status().text, '$(circle-large-outline) DevPilot: Not set up');
      assert.deepEqual(api.nodes('devpilot.overview'), []);
      await vscode.commands.executeCommand('devpilot.connect'); await sleep(1000);
      assert.equal(api.status().state, 'none');
      assert.equal(fs.existsSync(path.join(cfg.plain, '.devpilot')), false, 'no .devpilot folder was created');
    });
  },

  /** A multi-root workspace with the DevPilot project and the plain folder. */
  async multi() {
    const ext = vscode.extensions.getExtension(ID); let api;
    await check('the folder that uses DevPilot is shown first, with its name in the tooltip', async () => {
      assert.equal(vscode.workspace.workspaceFolders.length, 2);
      await until(() => ext.isActive, 'activation'); api = ext.exports;
      await vscode.commands.executeCommand('workbench.view.extension.devpilot');
      await until(() => api.status().state === 'connected' && api.overview(), 'connected', 45_000);
      assert.equal(api.status().folder, cfg.project);
      assert.match(api.status().tooltip, new RegExp(`Project folder: ${path.basename(cfg.project)}`));
    });
    await check('each folder keeps its own state', async () => {
      const real = await statusJson(cfg.project);
      await api.select(cfg.plain);
      assert.equal(api.status().folder, cfg.plain); assert.equal(api.status().state, 'none'); assert.equal(api.status().text, '$(circle-large-outline) DevPilot: Not set up');
      const p = api.connection(cfg.project); const q = api.connection(cfg.plain);
      assert.notEqual(p, q); assert.equal(q.overview, null); assert.equal(p.state, 'connected'); assert.equal(p.overview.progress.total, real.progress.total);
      // A change in the project that is not shown arrives in its own connection and leaves the shown one alone.
      const before = p.overview.run; const r = await cli(cfg.project, before === 'paused' ? 'resume' : 'pause', 'multi-root test'); assert.equal(r.code, 0, r.err + r.out);
      await until(() => p.overview && p.overview.run !== before, 'the hidden project updates', 15_000);
      assert.equal(api.status().state, 'none'); assert.equal(api.status().folder, cfg.plain);
      await api.select(cfg.project);
      assert.equal(api.status().folder, cfg.project); assert.equal(api.status().text, bar(model.statusOf('connected', p.overview)));
      assert.notEqual(api.status().text, '$(circle-large-outline) DevPilot: Not set up');
      assert.equal(fs.existsSync(path.join(cfg.plain, '.devpilot')), false);
    });
  },

  /** A project in the middle of its work: what the views show is compared with what the command-line tool reports. */
  async work() {
    const ext = vscode.extensions.getExtension(ID); let api; let real;
    const flat = (ns) => ns.flatMap((n) => [n, ...flat(n.children ?? [])]);
    const ids = (view) => flat(api.nodes(view)).map((n) => n.id);
    await check('it connects to the project and shows the same overview as the command-line tool', async () => {
      await until(() => ext.isActive, 'activation'); api = ext.exports;
      await vscode.commands.executeCommand('workbench.view.extension.devpilot');
      await until(() => api.status().state === 'connected' && api.overview(), 'connected with an overview', 45_000);
      assert.equal(api.status().folder, cfg.workProject);
      real = await statusJson(cfg.workProject); const o = api.overview();
      assert.equal(o.progress.total, real.progress.total); assert.equal(o.progress.verified, real.progress.verified);
      assert.deepEqual(o.workers.map((w) => w.id), real.workers.map((w) => w.id));
    });
    await check('agents and tasks: the running agent and every task with its status', async () => {
      assert.ok(real.workers.length > 0, 'an agent is working in this project');
      assert.equal(real.tasks.length, 4); assert.equal(real.tasks.find((t) => t.id === 'T3')?.group, 'active'); assert.equal(real.tasks.find((t) => t.id === 'T4')?.group, 'blocked');
      const work = flat(api.nodes('devpilot.work'));
      for (const w of real.workers) { const n = work.find((x) => x.id === `agent/${w.id}`); assert.ok(n, `agent ${w.id} is shown`); assert.match(n.description, new RegExp(w.item)); }
      for (const t of real.tasks) { const n = work.find((x) => x.id === `task/${t.id}`); assert.ok(n, `task ${t.id} is shown`); assert.equal(n.description, t.status); }
      assert.equal(flat(api.nodes('devpilot.overview')).find((n) => n.id === 'agents').label.split(' ')[0], String(real.workers.length));
    });
    await check('tests and evidence: the checks that ran are counted', async () => {
      assert.ok(real.metrics.tests.executed > 0, 'checks ran in this project');
      const run = flat(api.nodes('devpilot.work')).find((n) => n.id === 'tests/run');
      assert.ok(run, 'the Tests and evidence section'); assert.match(run.label, new RegExp(`^${real.metrics.tests.executed} checks run`));
    });
    await check('needs you: the open decision with the text to type, and the blocker with its task', async () => {
      assert.ok(real.approvals.length > 0 && real.blockers.length > 0);
      const att = flat(api.nodes('devpilot.attention'));
      for (const a of real.approvals) { const n = att.find((x) => x.id === `approval/${a.id}`); assert.ok(n, `${a.id} is shown`); assert.equal(n.description, `type: approve ${a.id}`); assert.equal(n.command.id, 'devpilot.copyApproval'); }
      for (const b of real.blockers) { const n = att.find((x) => x.id === `blocker/${b.id}`); assert.ok(n, `${b.id} is shown`); assert.ok(n.label.includes(b.title.slice(0, 30))); if (b.item) assert.ok(n.label.includes(`(${b.item})`)); }
      assert.ok(real.approvals.some((a) => /Which database/.test(a.title)), 'the decision is among the approvals');
    });
    await check('stage findings: the open blocking finding of the planning stages is counted', async () => {
      assert.equal(real.stageFindings.open, 1);
      const n = flat(api.nodes('devpilot.overview')).find((x) => x.id === 'stage-findings');
      assert.ok(n, 'a stage findings line'); assert.equal(n.label, `Stage findings: ${real.stageFindings.open} open, ${real.stageFindings.blocking} blocking`);
    });
    await check('branch and delivery: the checked-out branch, its target and the open pull request', async () => {
      const ov = flat(api.nodes('devpilot.overview'));
      assert.equal(ov.find((n) => n.id === 'branch').label, `Branch: ${real.branch.active}`); assert.equal(real.branch.active, 'feature');
      assert.equal(ov.find((n) => n.id === 'target').label, `Pull request target: ${[...new Set(real.branch.targets.map((t) => t.target))].join(', ')}`); assert.deepEqual(real.branch.targets.map((t) => t.target), ['main']);
      assert.ok(real.delivery.prs.some((p) => p.state === 'open'), 'a pull request is open');
      for (const p of real.delivery.prs) { const n = flat(api.nodes('devpilot.delivery')).find((x) => x.id === `pr/${p.key}`); assert.ok(n, `${p.key} is shown`); assert.ok(n.description.startsWith(String(p.state).toLowerCase().replaceAll('_', ' ')), n.description); }
      assert.ok(!ids('devpilot.delivery').includes('delivery/off'));
    });
  },

  /** The DevPilot project in an untrusted workspace (workspace trust on, a fresh profile, no --disable-workspace-trust). */
  async untrusted() {
    const ext = vscode.extensions.getExtension(ID);
    await check('VS Code opened the folder in restricted mode', async () => { assert.equal(vscode.workspace.isTrusted, false); });
    await check('in an untrusted workspace DevPilot shows "Restricted", starts no program and reads nothing', async () => {
      await until(() => ext.isActive, 'activation in restricted mode');
      const api = ext.exports; await vscode.commands.executeCommand('workbench.view.extension.devpilot');
      await until(() => api.status().text === '$(shield) DevPilot: Restricted', 'the restricted status');
      const info = path.join(cfg.project, '.devpilot', 'dashboard.json');
      await vscode.commands.executeCommand('devpilot.connect'); await vscode.commands.executeCommand('devpilot.refresh'); await sleep(3000);
      assert.notEqual(api.status().state, 'connected'); assert.equal(api.overview(), null); assert.deepEqual(api.nodes('devpilot.overview'), []);
      assert.equal(fs.existsSync(info), false, 'no status service was started');
    });
  },
};

async function run() {
  const fn = scenarios[cfg.scenario]; if (!fn) throw new Error(`Unknown scenario ${cfg.scenario}`);
  console.log(`[itest] scenario ${cfg.scenario}, VS Code ${vscode.version}, trusted ${vscode.workspace.isTrusted}`);
  try { await fn(); } finally { if (cfg.result) fs.writeFileSync(cfg.result, `${JSON.stringify({ scenario: cfg.scenario, vscode: vscode.version, trusted: vscode.workspace.isTrusted, results }, null, 2)}\n`); }
  const failed = results.filter((r) => !r.ok); if (failed.length) throw new Error(`${failed.length} of ${results.length} checks failed in ${cfg.scenario}`);
}

module.exports = { run };
