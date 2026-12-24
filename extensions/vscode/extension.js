'use strict';
// DevPilot for VS Code: an Activity Bar sidebar and a status bar item for projects that use the DevPilot Claude Code plugin.
// It shows the plugin's own live overview and starts the plugin's own commands. It keeps no task data of its own.
const vscode = require('vscode');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Connection } = require('./lib/connection');
const { findPlugin, which } = require('./lib/locate');
const model = require('./lib/model');
const webview = require('./lib/webview');

const VIEWS = { 'devpilot.overview': model.overviewNodes, 'devpilot.work': model.workNodes, 'devpilot.attention': model.attentionNodes, 'devpilot.delivery': model.deliveryNodes, 'devpilot.capabilities': model.capabilityNodes, 'devpilot.design': model.designNodes,
  'devpilot.approvals': model.approvalNodes, 'devpilot.plan': model.planNodes, 'devpilot.testing': model.testingNodes, 'devpilot.graph': model.graphNodes, 'devpilot.security': model.securityNodes, 'devpilot.team': model.teamNodes, 'devpilot.policies': model.policyNodes, 'devpilot.readiness': model.readinessNodes };
const ID_RE = /^[A-Z]{1,3}-?\d{1,6}(?:\.\d{1,4})*$/;

let out; let bar; let current = null; const connections = new Map(); const providers = new Map(); const panels = new Map();
const cfg = () => vscode.workspace.getConfiguration('devpilot');
const log = (s) => out?.appendLine(`[${new Date().toLocaleTimeString()}] ${s}`);
const folders = () => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');

class Tree {
  constructor(build) { this.build = build; this.emitter = new vscode.EventEmitter(); this.onDidChangeTreeData = this.emitter.event; }
  refresh() { this.emitter.fire(undefined); }
  nodes() { const c = current; return c?.state === 'connected' && c.overview && !c.overview.error ? this.build(c.overview, c.design, c.views) : []; }
  getChildren(n) { return n ? n.children ?? [] : this.nodes(); }
  getTreeItem(n) {
    const item = new vscode.TreeItem(n.label, n.children ? (n.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None);
    item.id = `${current?.folder ?? ''}#${n.id}`; item.description = n.description; item.tooltip = n.tooltip || undefined; // plain text only: no Markdown, no links
    if (n.icon) item.iconPath = new vscode.ThemeIcon(n.icon);
    if (n.command) item.command = { command: n.command.id, title: n.label, arguments: n.command.args };
    if (n.contextValue) item.contextValue = n.contextValue;
    return item;
  }
}

function plugin() { return findPlugin({ setting: cfg().get('pluginPath', '') }); }

function connectionFor(folder) {
  let c = connections.get(folder);
  if (!c) {
    c = new Connection({ folder, plugin, node: cfg().get('nodePath', 'node') || 'node', autoStart: cfg().get('startStatusService', true), log: (s) => log(`${path.basename(folder)}: ${s}`) });
    c.on('change', () => { if (c === current) render(); for (const p of panels.values()) if (p.conn === c) renderPanel(p); });
    connections.set(folder, c);
  }
  return c;
}

/** The project shown: the chosen one, else the first folder that uses DevPilot, else the first folder. */
async function select(folder) {
  const list = folders(); if (!list.length) { current = null; return render(); }
  const target = folder ?? (current && list.some((f) => f.uri.fsPath === current.folder) ? current.folder : (list.find((f) => fs.existsSync(path.join(f.uri.fsPath, '.devpilot'))) ?? list[0]).uri.fsPath);
  current = connectionFor(target); render();
  if (vscode.workspace.isTrusted) await current.connect();
  return render();
}

function render() {
  const c = current; const conn = !vscode.workspace.isTrusted ? 'untrusted' : !c ? 'none' : c.state;
  const s = model.statusOf(conn, c?.overview);
  vscode.commands.executeCommand('setContext', 'devpilot.state', conn === 'connected' && c?.overview?.error ? 'error' : conn);
  vscode.commands.executeCommand('setContext', 'devpilot.multiRoot', folders().length > 1);
  vscode.commands.executeCommand('setContext', 'devpilot.designEnabled', conn === 'connected' && !!c?.overview?.design?.enabled);
  vscode.commands.executeCommand('setContext', 'devpilot.teamEnabled', conn === 'connected' && !!c?.views?.team);
  bar.text = `$(${s.icon}) ${s.text}`; bar.tooltip = `${s.tooltip}${folders().length > 1 && c ? `\nProject folder: ${path.basename(c.folder)}` : ''}`; bar.show();
  for (const t of providers.values()) t.refresh();
}

// ---- Design Studio: one preview panel per artifact ----

/** Show or refresh a panel. The artifact is framed from the connected status service, whose port was checked with its key. */
function renderPanel(p) {
  const c = p.conn; const labels = c.design ? model.designLabels(c.design) : null;
  const state = c.state === 'connected' && c.design && c.port ? webview.panelState({ design: c.design, overview: c.overview, id: p.id, view: p.view, labels }) : null;
  const sig = state ? JSON.stringify([c.port, state]) : `none:${c.state}`; if (sig === p.sig) return; p.sig = sig; p.state = state;
  if (!state) { p.panel.webview.html = webview.messageHtml(c.state === 'connected' ? 'This design is not stored in the project, or is still being read.' : 'Not connected to the project\'s status service. Nothing shown here would be current.'); return; }
  p.panel.title = `${state.artifact.title} v${state.v}`;
  p.panel.webview.html = webview.panelHtml({ port: c.port, nonce: crypto.randomBytes(16).toString('hex'), state });
}

/** Every message of a panel is checked against a fixed list. None of them approves, and none reaches the plugin. */
async function onPanelMessage(p, raw) {
  const m = webview.validateMessage(raw); if (!m) { log(`A preview sent a message that is not accepted: ${String(raw?.type ?? typeof raw).slice(0, 40)}`); return false; }
  const s = p.state;
  if (m.type === 'setDevice') p.view.device = m.device;
  else if (m.type === 'setTheme') p.view.theme = m.theme;
  else if (m.type === 'setScreen') p.view.screen = m.screen;
  else if (m.type === 'setVersion') { if (s?.versions.some((x) => x.v === m.version)) { p.view.v = m.version; p.view.file = null; renderPanel(p); } }
  else if (m.type === 'copyApprove') {
    if (!s?.pending) { vscode.window.showInformationMessage('This version does not wait for an approval.'); return true; }
    await vscode.env.clipboard.writeText(`approve ${s.approval}`);
    vscode.window.showInformationMessage(`Copied "approve ${s.approval}". Paste it into Claude Code to approve ${s.artifact.title} version ${s.v}. DevPilot counts only approvals you send yourself.`);
  } else if (m.type === 'copyReject') {
    if (!s?.pending) { vscode.window.showInformationMessage('This version does not wait for an approval.'); return true; }
    const text = await vscode.window.showInputBox({ title: `Request changes to ${s.artifact.title} version ${s.v}`, prompt: 'What should change? DevPilot runs the stage again with your words.', placeHolder: 'S-2 needs a filter by status', ignoreFocusOut: true,
      validateInput: (v) => (!v.trim() ? 'Say what should change.' : v.length > 1000 ? 'Please keep it under 1,000 characters.' : /[\u0000-\u001f\u007f]/.test(v) ? 'One line, please.' : null) });
    if (!text?.trim()) return true;
    const command = `reject ${s.approval} ${text.trim()}`;
    const ok = await vscode.window.showInformationMessage(`Copy "${command}"?`, { modal: true, detail: 'Paste it into Claude Code and send it yourself. The extension never answers an approval for you.' }, 'Copy');
    if (ok !== 'Copy') return true;
    await vscode.env.clipboard.writeText(command); vscode.window.showInformationMessage('Copied. Paste it into Claude Code to ask for the change.');
  }
  return true;
}

async function openArtifact(c, id, view) {
  const s = await c.service(); if (!s || s.port !== c.port) { vscode.window.showWarningMessage('The project\'s status service is not connected. Use "DevPilot: Connect" first.'); return null; }
  let p = panels.get(`${c.folder}#${id}`);
  if (!p) {
    const panel = vscode.window.createWebviewPanel('devpilotArtifact', id, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [], enableCommandUris: false, enableForms: false, retainContextWhenHidden: false });
    p = { key: `${c.folder}#${id}`, id, conn: c, panel, view: { device: 'desktop', theme: vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Light ? 'light' : 'dark' }, sig: '', state: null };
    panels.set(p.key, p); const entry = p;
    panel.onDidDispose(() => panels.delete(entry.key));
    panel.webview.onDidReceiveMessage((raw) => onPanelMessage(entry, raw));
  }
  Object.assign(p.view, view); p.sig = ''; renderPanel(p); p.panel.reveal();
  return p;
}

// ---- Commands ----

const need = (what = 'This') => { if (!vscode.workspace.isTrusted) { vscode.window.showWarningMessage(`${what} needs a trusted workspace.`); return null; } if (!current) { vscode.window.showWarningMessage('Open a project folder first.'); return null; } return current; };

/** Show a Claude Code chat command: run it in a terminal with the Claude Code program, or copy it to paste into Claude Code. */
async function inClaude(prompt, what) {
  const c = need(what); if (!c) return;
  const claude = which(cfg().get('claudePath', 'claude') || 'claude');
  if (c.overview?.coordinator === 'active' && !/^\/devpilot:(start|init)\b/.test(prompt)) {
    const pick = await vscode.window.showWarningMessage(`A Claude Code session already coordinates this project. Type "${prompt}" in that session. A new session would have to take over, which interrupts its agents.`, { modal: true }, 'Copy Command');
    if (pick === 'Copy Command') await copy(prompt);
    return;
  }
  const choices = claude ? ['Open Claude Code in a Terminal', 'Copy Command'] : ['Copy Command'];
  const pick = await vscode.window.showInformationMessage(`${what}: this runs "${prompt}" in Claude Code.${claude ? '' : ' The Claude Code program was not found on the PATH, so copy the command and type it in Claude Code.'}`, { modal: true, detail: 'DevPilot asks for your approval in Claude Code before it builds anything.' }, ...choices);
  if (pick === 'Copy Command') return copy(prompt);
  if (pick === 'Open Claude Code in a Terminal') {
    const t = vscode.window.createTerminal({ name: 'DevPilot · Claude Code', cwd: c.folder, shellPath: claude, shellArgs: [prompt], iconPath: new vscode.ThemeIcon('rocket') });
    t.show(); log(`Started Claude Code in ${c.folder} with ${prompt}`);
  }
}

async function copy(text) { await vscode.env.clipboard.writeText(text); vscode.window.showInformationMessage(`Copied "${text}". Paste it into Claude Code.`); }

async function cliToOutput(args, title) {
  const c = need(title); if (!c) return null;
  const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `DevPilot: ${title}` }, () => c.cli(args));
  out.appendLine(`\n$ devpilot ${args.join(' ')}  (${path.basename(c.folder)})`); if (r.out) out.appendLine(r.out); if (r.err) out.appendLine(r.err); out.appendLine(`exit ${r.code}`);
  return r;
}

const commands = {
  'devpilot.focus': () => vscode.commands.executeCommand('workbench.view.extension.devpilot'),
  async 'devpilot.start'() {
    const idea = await vscode.window.showInputBox({ title: 'DevPilot: Start a Project', prompt: 'What do you want to build or change? Leave empty to describe it in Claude Code.', placeHolder: 'A small web app where staff request leave and managers approve it', ignoreFocusOut: true, validateInput: (v) => (v.length > 2000 ? 'Please keep it under 2,000 characters; Claude Code can ask for more.' : /[\r\n]/.test(v) ? 'One line, please.' : null) });
    if (idea === undefined) return;
    await inClaude(`/devpilot:start${idea.trim() ? ` ${idea.trim()}` : ''}`, 'Start a project');
  },
  'devpilot.init': () => inClaude('/devpilot:init', 'Set up the project'),
  'devpilot.continue': () => inClaude('/devpilot:execute', 'Continue work'),
  'devpilot.resume': () => inClaude('/devpilot:resume', 'Resume interrupted work'),
  async 'devpilot.pause'() {
    const c = need('Pausing'); if (!c) return;
    const pick = await vscode.window.showWarningMessage('Pause DevPilot in this project? Running agents finish their current step and their results are kept. Nothing new starts until you resume.', { modal: true }, 'Pause');
    if (pick !== 'Pause') return;
    const r = await cliToOutput(['pause', 'from VS Code'], 'Pause');
    if (r?.code === 0) vscode.window.showInformationMessage('DevPilot is paused. "DevPilot: Resume Interrupted Work" continues.'); else if (r) { out.show(true); vscode.window.showErrorMessage('DevPilot could not pause. See the DevPilot output.'); }
  },
  async 'devpilot.openDashboard'() {
    const c = need('The dashboard'); if (!c) return;
    let s = await c.service(); if (!s) { await c.connect({ start: true }); s = await c.service(); }
    if (!s) { out.show(true); return vscode.window.showErrorMessage('The dashboard could not be started. See the DevPilot output.'); }
    return vscode.env.openExternal(vscode.Uri.parse(s.url));
  },
  async 'devpilot.connect'() { const c = need('Connecting'); if (c) await c.connect({ start: true }); },
  async 'devpilot.refresh'() { const c = need('Refreshing'); if (c) await c.refresh(); render(); },
  async 'devpilot.stopService'() { const c = need('Stopping the status service'); if (!c) return; c.close(); await cliToOutput(['dashboard', 'stop'], 'Stop the status service'); c.started = null; c.set('disconnected', null); c.retry(); },
  async 'devpilot.selectProject'() {
    const list = folders(); if (list.length < 2) return select(list[0]?.uri.fsPath);
    const pick = await vscode.window.showQuickPick(list.map((f) => ({ label: f.name, description: fs.existsSync(path.join(f.uri.fsPath, '.devpilot')) ? 'uses DevPilot' : '', folder: f.uri.fsPath })), { title: 'DevPilot: Select Project Folder' });
    if (pick) await select(pick.folder);
    return undefined;
  },
  async 'devpilot.copyApproval'(id) {
    if (!ID_RE.test(String(id ?? ''))) return;
    await vscode.env.clipboard.writeText(`approve ${id}`);
    vscode.window.showInformationMessage(`Copied "approve ${id}". Type or paste it in Claude Code to approve. DevPilot counts only approvals you send yourself, so the extension never approves for you.`);
  },
  /** Open a stored design file in a sandboxed preview: from the Design Studio tree, its inline action, or a list. */
  async 'devpilot.openArtifact'(id, v, file, screen) {
    const c = need('The design preview'); if (!c) return;
    if (id && typeof id === 'object') ({ id, v, file, screen } = { ...id.artifact, file: undefined, screen: undefined }); // a tree item
    const all = Array.isArray(c.design?.artifacts) ? c.design.artifacts : [];
    if (!c.design) { vscode.window.showInformationMessage(c.overview?.design?.enabled ? 'The design is still being read. Try again in a moment.' : 'This project does not design first, so there is nothing to preview.'); return; }
    if (id === undefined) { const pick = await vscode.window.showQuickPick(all.map((a) => ({ label: String(a.title ?? a.id), description: `v${a.current} · ${String(a.status ?? '').replaceAll('-', ' ')}`, id: a.id })), { title: 'DevPilot: Open a Design Artifact' }); if (!pick) return; id = pick.id; }
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,40}$/.test(id) || !all.some((a) => a.id === id)) return;
    await openArtifact(c, id, { v: Number.isInteger(v) ? v : undefined, file: webview.safePath(file) ? file : null, screen: /^S-\d{1,5}$/.test(String(screen ?? '')) ? screen : '' });
  },
  /**
   * The impact of one ID or project file: asks for it, then runs the plugin's "impact" command into the output. The command
   * may refresh the project knowledge, and for a requirement ID it records the assessment in the journal. Both are written by
   * the plugin, never by the extension; it changes no plan, task or approval.
   */
  async 'devpilot.showImpact'() {
    const c = need('Showing the impact'); if (!c) return;
    const what = await vscode.window.showInputBox({ title: 'DevPilot: Show the Impact of an ID or File', prompt: 'An ID (a requirement, screen, entity, endpoint, task or finding) or a project file. It may refresh the project knowledge, and for a requirement it records the assessment in the journal; it changes no plan, task or approval.', placeHolder: 'FR-1 or src/app.js', ignoreFocusOut: true, validateInput: (v) => (model.impactTarget(v) ? null : 'One ID such as FR-1, or a relative project path without spaces.') });
    const target = model.impactTarget(what); if (!target) return;
    const r = await cliToOutput(['impact', target], `Impact of ${target}`); if (r) out.show(true);
  },
  async 'devpilot.showDetails'(id) { if (!ID_RE.test(String(id ?? ''))) return; const r = await cliToOutput(['show', String(id)], `Details of ${id}`); if (r) out.show(true); },
  async 'devpilot.openPullRequest'(url) { if (/^https:\/\/[^\s]+$/.test(String(url ?? ''))) await vscode.env.openExternal(vscode.Uri.parse(url)); },
  async 'devpilot.openSettings'() {
    const c = need('Settings'); if (!c) return;
    const file = path.join(c.folder, '.devpilot', 'config.json');
    if (!fs.existsSync(file)) return vscode.window.showInformationMessage('This project has no DevPilot settings yet. Start a project first.');
    await vscode.window.showTextDocument(vscode.Uri.file(file));
    return vscode.window.showInformationMessage('Settings marked as approved (mode, workers, reviews, tests, commits, delivery) ask for a new approval in Claude Code when they change. "DevPilot: Show Effective Settings" lists every value.');
  },
  async 'devpilot.effectiveSettings'() { const r = await cliToOutput(['config', '--effective'], 'Effective settings'); if (r) out.show(true); },
  async 'devpilot.checkSetup'() {
    const p = plugin(); const claude = which(cfg().get('claudePath', 'claude') || 'claude');
    out.appendLine('\nDevPilot setup'); out.appendLine(`Claude Code program: ${claude ?? 'not found on the PATH'}`); out.appendLine(`DevPilot plugin: ${p.error ?? `${p.dir} (${p.source})`}`);
    if (!p.error && current && vscode.workspace.isTrusted) await cliToOutput(['doctor'], 'Doctor');
    out.show(true);
    if (p.error) { const pick = await vscode.window.showWarningMessage(p.error, 'Install Claude Code Plugin'); if (pick) await vscode.commands.executeCommand('devpilot.installPlugin'); }
  },
  async 'devpilot.installPlugin'() {
    if (!vscode.workspace.isTrusted) return vscode.window.showWarningMessage('Installing needs a trusted workspace.');
    const claude = which(cfg().get('claudePath', 'claude') || 'claude');
    if (!claude) return vscode.window.showErrorMessage('The Claude Code program was not found on the PATH. Install Claude Code first, or set devpilot.claudePath.');
    const pick = await vscode.window.showOpenDialog({ title: 'Select the DevPilot plugin folder (a clone of the repository or an unpacked release)', canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Use This Folder' });
    const dir = pick?.[0]?.fsPath; if (!dir) return undefined;
    if (!require('./lib/locate').isPlugin(dir)) return vscode.window.showErrorMessage('That folder does not contain the DevPilot plugin (.claude-plugin/plugin.json named devpilot and bin/devpilot.mjs).');
    const ok = await vscode.window.showWarningMessage(`Install the DevPilot Claude Code plugin from ${dir}?`, { modal: true, detail: 'This adds the folder as the local marketplace "devpilot-local" and installs devpilot@devpilot-local for your user, with the Claude Code program. Keep the folder in place. Start a new Claude Code session afterwards.' }, 'Install');
    if (ok !== 'Install') return undefined;
    const t = vscode.window.createTerminal({ name: 'DevPilot · install', shellPath: claude, shellArgs: ['plugin', 'marketplace', 'add', dir], iconPath: new vscode.ThemeIcon('cloud-download') });
    t.show();
    const done = await new Promise((resolve) => { const sub = vscode.window.onDidCloseTerminal((x) => { if (x === t) { sub.dispose(); resolve(x.exitStatus?.code); } }); });
    log(`claude plugin marketplace add: exit ${done}`);
    const t2 = vscode.window.createTerminal({ name: 'DevPilot · install', shellPath: claude, shellArgs: ['plugin', 'install', 'devpilot@devpilot-local'], iconPath: new vscode.ThemeIcon('cloud-download') });
    t2.show();
    const code = await new Promise((resolve) => { const sub = vscode.window.onDidCloseTerminal((x) => { if (x === t2) { sub.dispose(); resolve(x.exitStatus?.code); } }); });
    log(`claude plugin install: exit ${code}`);
    if (code === 0) vscode.window.showInformationMessage('The DevPilot plugin is installed. Start a new Claude Code session to load it.'); else vscode.window.showErrorMessage(`Installing ended with exit code ${code}. See the terminal.`);
    return select();
  },
};

function activate(context) {
  out = vscode.window.createOutputChannel('DevPilot');
  bar = vscode.window.createStatusBarItem('devpilot.status', vscode.StatusBarAlignment.Left, 20);
  bar.name = 'DevPilot'; bar.command = 'devpilot.focus';
  context.subscriptions.push(out, bar);
  for (const [id, build] of Object.entries(VIEWS)) { const t = new Tree(build); providers.set(id, t); context.subscriptions.push(vscode.window.registerTreeDataProvider(id, t)); }
  for (const [id, fn] of Object.entries(commands)) context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => { for (const [f, c] of connections) if (!folders().some((x) => x.uri.fsPath === f)) { c.dispose(); connections.delete(f); } select(); }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => select()),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('devpilot')) { for (const c of connections.values()) c.dispose(); connections.clear(); current = null; select(); } }),
  );
  // A project set up after the window opened: look again when .devpilot appears.
  const watcher = vscode.workspace.createFileSystemWatcher('**/.devpilot/config.json'); context.subscriptions.push(watcher, watcher.onDidCreate(() => { if (current?.state === 'none') current.connect(); }));
  select();
  // For the extension's own tests: read-only access to what is shown.
  return { status: () => ({ text: bar.text, tooltip: bar.tooltip, state: current?.state ?? null, folder: current?.folder ?? null }), overview: () => current?.overview ?? null, nodes: (view) => providers.get(view)?.nodes() ?? [], select, connection: (f) => connections.get(f) ?? null,
    panels: () => [...panels.values()].map((p) => ({ id: p.id, title: p.panel.title, html: p.panel.webview.html, options: p.panel.webview.options, state: p.state })), sendToPanel: (id, msg) => { const p = [...panels.values()].find((x) => x.id === id); return p ? onPanelMessage(p, msg) : false; } };
}

async function deactivate() { for (const p of panels.values()) p.panel.dispose(); panels.clear(); await Promise.all([...connections.values()].map((c) => c.dispose())); connections.clear(); }

module.exports = { activate, deactivate };
