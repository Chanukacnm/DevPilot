'use strict';
// Runs inside the isolated VS Code that extensions/vscode/scripts/screenshots.mjs starts: opens the DevPilot sidebar, waits until
// it shows the live project, reports that the window is ready, and keeps the window open until the pictures are taken.
const vscode = require('vscode');
const fs = require('node:fs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(ok, what, ms) { const t = Date.now(); while (!ok()) { if (Date.now() - t > ms) throw new Error(`Timed out waiting for ${what}`); await sleep(200); } }

async function run() {
  const cfg = JSON.parse(process.env.DEVPILOT_SHOTS || '{}');
  const ext = vscode.extensions.getExtension('devpilot.devpilot-vscode');
  await until(() => ext?.isActive, 'the extension', 30_000); const api = ext.exports;
  await vscode.commands.executeCommand('workbench.view.extension.devpilot');
  await until(() => api.status().state === 'connected' && api.overview(), 'the live overview', 60_000);
  if (cfg.open && fs.existsSync(cfg.open)) await vscode.window.showTextDocument(vscode.Uri.file(cfg.open), { preview: false });
  for (const c of ['workbench.action.closePanel', 'workbench.action.closeAuxiliaryBar']) { try { await vscode.commands.executeCommand(c); } catch { /* not in this version */ } }
  await vscode.commands.executeCommand('workbench.view.extension.devpilot');
  await sleep(1500);
  const o = api.overview();
  fs.writeFileSync(cfg.ready, JSON.stringify({ status: api.status(), project: o.project, progress: o.progress, workers: o.workers.length, approvals: o.approvals.length, blockers: o.blockers.length }));
  await until(() => fs.existsSync(cfg.done), 'the pictures', 10 * 60_000);
}

module.exports = { run };
