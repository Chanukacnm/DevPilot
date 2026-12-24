// The VS Code companion extension: what it shows is derived from the engine's real overview, it follows the status service live,
// and it packs into a valid VSIX. The parts that need VS Code itself are tested in its extension host (extensions/vscode/itest).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { drive, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { overview } from '../src/lib/report.mjs';
import { setRun } from '../src/lib/engine.mjs';
import { startDashboard } from '../src/dashboard/server.mjs';
import { unzip } from '../scripts/build-package.mjs';
import { markVersions, snapshotArtifact } from '../src/lib/artifacts.mjs';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extensions', 'vscode');
const model = require('../extensions/vscode/lib/model.js');
const { sseParser } = require('../extensions/vscode/lib/sse.js');
const { findPlugin, which } = require('../extensions/vscode/lib/locate.js');
const { Connection } = require('../extensions/vscode/lib/connection.js');
const webview = require('../extensions/vscode/lib/webview.js');
const until = async (ok, ms = 8000) => { const t = Date.now(); while (!ok()) { if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 50)); } return true; };
const flat = (nodes) => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);

test('the status bar and views show the engine overview, and nothing that is not in it', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1'), task('T2', { dependsOn: ['T1'] })]);
  const o = overview(ctx);
  assert.deepEqual(model.statusOf('connected', o).kind, 'running');
  const p = model.overviewNodes(o).find((n) => n.id === 'progress'); assert.equal(p.label, `${o.progress.verified} of ${o.progress.total} tasks verified`);
  await drive(ctx); const done = overview(ctx);
  assert.equal(done.progress.verified, 2);
  const tasks = flat(model.workNodes(done)).filter((n) => n.id.startsWith('task/'));
  assert.deepEqual(tasks.map((n) => n.id).sort(), ['task/T1', 'task/T2']);
  for (const n of tasks) assert.deepEqual(n.command, { id: 'devpilot.showDetails', args: [n.id.slice(5)] });
  assert.match(model.overviewNodes(done).find((n) => n.id === 'commits').label, new RegExp(`^${done.progress.verifiedCommits} verified commits`));
  // Approvals are copied, never sent.
  const asked = { ...done, approvals: [{ id: 'A-9', title: 'Use PostgreSQL?', details: ['Recommended: yes'] }], workers: [] };
  assert.equal(model.statusOf('connected', asked).kind, 'approval');
  const a = flat(model.attentionNodes(asked)).find((n) => n.id === 'approval/A-9'); assert.deepEqual(a.command, { id: 'devpilot.copyApproval', args: ['A-9'] });
  // A pull request opens only with an https link.
  const d = { ...done, delivery: { enabled: true, prs: [{ key: 'm-1', id: '1', url: 'simulated://pull-request/1', state: 'open', review: 'pending' }, { key: 'm-2', id: '2', url: 'https://example.invalid/pr/2', state: 'open', review: 'approved' }], queued: ['T3'], routes: [] } };
  const prs = flat(model.deliveryNodes(d)).filter((n) => n.id.startsWith('pr/'));
  assert.equal(prs.find((n) => n.id === 'pr/m-1').command, undefined); assert.deepEqual(prs.find((n) => n.id === 'pr/m-2').command, { id: 'devpilot.openPullRequest', args: ['https://example.invalid/pr/2'] });
});

test('every connection state has its own status, and a missing overview is never shown as current', () => {
  const kinds = ['untrusted', 'none', 'no-cli', 'connecting', 'disconnected'].map((s) => model.statusOf(s, { progress: { total: 3, verified: 3, finished: true } }).kind);
  assert.deepEqual(kinds, ['untrusted', 'none', 'unavailable', 'connecting', 'disconnected']);
  assert.equal(model.statusOf('connected', null).kind, 'disconnected');
  const base = { progress: { total: 2, verified: 1, ready: 1 }, workers: [], approvals: [], blockers: [], coordinator: 'active' };
  assert.equal(model.statusOf('connected', { ...base, run: 'paused' }).text, 'DevPilot: Paused');
  assert.equal(model.statusOf('connected', { ...base, run: 'stopped' }).kind, 'stopped');
  assert.equal(model.statusOf('connected', { ...base, progress: { total: 2, verified: 2, finished: true } }).text, 'DevPilot: Completed');
  assert.equal(model.statusOf('connected', { ...base, workers: [{}, {}, {}] }).text, 'DevPilot: 3 agents');
  assert.equal(model.statusOf('connected', { ...base, progress: { total: 2, verified: 1 }, blockers: [{}] }).kind, 'blocked');
  assert.equal(model.statusOf('connected', { ...base, coordinator: 'expired' }).kind, 'idle');
  assert.equal(model.statusOf('connected', { error: 'The journal is damaged' }).kind, 'error');
});

test('server-sent events are read across chunk borders, and oversized events are dropped', () => {
  const got = []; const feed = sseParser((d) => got.push(d), { max: 20 });
  feed('data: {"a"'); feed(':1}\r\n\r\n: comment\n\ndata: x\ndata: y\n\n'); feed(`data: ${'z'.repeat(30)}\n\ndata: ok\n\n`);
  assert.deepEqual(got, ['{"a":1}', 'x\ny', 'ok']);
});

test('the plugin is found where Claude Code recorded it, or in the setting, and nowhere else', (t) => {
  const home = tempDir(t); const cfg = path.join(home, 'cfg');
  assert.match(findPlugin({ env: { CLAUDE_CONFIG_DIR: cfg }, home }).error, /no record/);
  write(cfg, 'plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: { 'other@x': [{ installPath: root }], 'devpilot@local': [{ installPath: path.join(home, 'gone'), lastUpdated: '2026-12-01T00:00:00Z' }, { installPath: root, lastUpdated: '2026-11-01T00:00:00Z' }] } }));
  const f = findPlugin({ env: { CLAUDE_CONFIG_DIR: cfg }, home }); assert.equal(f.dir, root); assert.equal(f.cli, path.join(root, 'bin', 'devpilot.mjs')); assert.match(f.source, /devpilot@local/);
  assert.equal(findPlugin({ setting: root }).dir, root);
  assert.match(findPlugin({ setting: home }).error, /not the DevPilot plugin/);
  assert.equal(which('surely-not-a-program-here', { PATH: home }), null);
});

test('the sidebar follows the status service live and shows when it is gone', async (t) => {
  const { root: project, ctx } = makeProject(t); start(ctx, [task('T1')]);
  const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const c = new Connection({ folder: project, plugin: () => ({ cli: path.join(root, 'bin', 'devpilot.mjs') }), autoStart: false }); t.after(() => c.dispose());
  await c.connect();
  assert.ok(await until(() => c.state === 'connected' && c.overview), `connected (state ${c.state})`);
  assert.equal(c.overview.progress.total, overview(ctx).progress.total);
  setRun(ctx, 'paused', 'test');
  assert.ok(await until(() => c.overview?.run === 'paused'), 'the pause arrives without asking');
  assert.equal(model.statusOf(c.state, c.overview).text, 'DevPilot: Paused');
  dash.close();
  assert.ok(await until(() => c.state === 'disconnected'), 'a closed service shows as disconnected');
  assert.equal(c.overview, null);
  // Another project's service is never taken for this one: a status file with a key that does not match is refused.
  const other = makeProject(t); write(other.root, '.devpilot/dashboard.json', JSON.stringify({ url: dash.url, key: 'not-the-key' }));
  assert.equal(await new Connection({ folder: other.root, plugin: () => ({ cli: '' }), autoStart: false }).service(), null);
});

test('a folder without DevPilot is "none", and the connection never starts a service there', async (t) => {
  const dir = tempDir(t); const c = new Connection({ folder: dir, plugin: () => ({ cli: path.join(root, 'bin', 'devpilot.mjs') }), autoStart: true });
  await c.connect(); assert.equal(c.state, 'none'); assert.equal(fs.existsSync(path.join(dir, '.devpilot')), false); await c.dispose();
});

test('the extension packs into a VSIX that VS Code can read, with every file it refers to', (t) => {
  const out = tempDir(t); const r = spawnSync(process.execPath, [path.join(ext, 'scripts', 'package.mjs'), out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const pkg = JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8'));
  const file = path.join(out, `${pkg.name}-${pkg.version}.vsix`); const bytes = fs.readFileSync(file);
  const names = unzip(bytes).map((f) => f.name);
  for (const n of ['[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json', 'extension/extension.js', 'extension/lib/connection.js', 'extension/lib/model.js', 'extension/lib/webview.js', 'extension/resources/activity-bar.svg', 'extension/resources/icon.png', 'extension/README.md', 'extension/CHANGELOG.md']) assert.ok(names.includes(n), n);
  const packed = (n) => unzip(bytes).find((f) => f.name === n).data.toString(); assert.equal(packed('extension/lib/webview.js'), fs.readFileSync(path.join(ext, 'lib', 'webview.js'), 'utf8'));
  // The Design Studio view shows only while the project designs first, and its preview command is declared and offered there.
  const view = pkg.contributes.views.devpilot.find((v) => v.id === 'devpilot.design'); assert.equal(view.when, 'devpilot.designEnabled'); assert.equal(view.visibility, 'collapsed'); assert.ok(pkg.contributes.commands.some((c) => c.command === 'devpilot.openArtifact'));
  assert.ok(pkg.contributes.menus['view/item/context'].some((m) => m.command === 'devpilot.openArtifact' && /viewItem == artifact/.test(m.when))); assert.deepEqual(pkg.activationEvents, ['workspaceContains:.devpilot/config.json']);
  assert.ok(!names.some((n) => /itest|scripts\/|\.test\.|node_modules/.test(n)), names.join(', '));
  const manifest = unzip(bytes).find((f) => f.name === 'extension.vsixmanifest').data.toString();
  assert.match(manifest, new RegExp(`Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}"`));
  // Every command the views and menus use is declared, and every declared command is implemented.
  const declared = pkg.contributes.commands.map((c) => c.command).sort();
  const source = fs.readFileSync(path.join(ext, 'extension.js'), 'utf8');
  for (const id of declared) assert.ok(source.includes(`'${id}'`), `${id} is implemented`);
  for (const m of Object.values(pkg.contributes.menus).flat()) assert.ok(declared.includes(m.command), m.command);
  for (const id of new Set(source.match(/devpilot\.[a-zA-Z]+(?=['"])/g))) if (!['devpilot.state', 'devpilot.multiRoot', 'devpilot.status', 'devpilot.designEnabled', 'devpilot.teamEnabled'].includes(id) && !id.startsWith('devpilot.overview') && !Object.keys(pkg.contributes.views.devpilot.reduce((a, v) => ({ ...a, [v.id]: 1 }), {})).includes(id) && !Object.keys(pkg.contributes.configuration.properties).includes(id)) assert.ok(declared.includes(id), `${id} is declared`);
  // The same files give the same package.
  const again = tempDir(t); spawnSync(process.execPath, [path.join(ext, 'scripts', 'package.mjs'), again]); assert.ok(Buffer.compare(bytes, fs.readFileSync(path.join(again, path.basename(file)))) === 0);
});

test('the extension names its repository and licence, and the release workflow never publishes it', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8'));
  const repo = /git clone (https:\/\/github\.com\/[\w.-]+\/[\w.-]+?)(?:\.git)?\s/.exec(fs.readFileSync(path.join(root, 'README.md'), 'utf8'))[1];
  assert.equal(pkg.repository.url, `${repo}.git`); assert.equal(pkg.bugs.url, `${repo}/issues`); assert.ok(pkg.homepage.startsWith(repo));
  assert.equal(pkg.license, 'UNLICENSED', 'no licence has been chosen for the repository yet');
  assert.ok(pkg.contributes.viewsContainers.activitybar.some((c) => c.id === 'devpilot'), 'the Activity Bar entry is declared, so it shows without a project');
  assert.ok(!pkg.activationEvents.includes('*'));
  const flow = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  // The same checks hold whatever line ends the checkout has: Windows runners check out with CRLF (regression, CI run 4).
  const lf = flow.replace(/\r\n/g, '\n'); releaseRules(lf); releaseRules(lf.replace(/\n/g, '\r\n'));
  assert.ok(fs.existsSync(path.join(ext, 'PUBLISHING.md')));
});

/** What the release workflow must guarantee. Throws on the first broken rule; reads LF or CRLF text alike. */
function releaseRules(text) {
  const flow = text.replace(/\r\n/g, '\n'); const code = flow.replace(/^\s*#.*$/gm, '');
  const job = (name) => (code.split(new RegExp(`\\n {2}${name}:\\n`))[1] ?? '').split(/\n {2}[a-z][\w-]*:\n/)[0];
  assert.doesNotMatch(code, /vsce|ovsx|marketplace\.visualstudio|open-vsx/i, 'nothing is published to a marketplace');
  assert.match(code, /package\.mjs/); assert.match(code, /build-package\.mjs/); assert.match(code, /sha256sum -c/, 'checksums are verified');
  assert.match(code, /^permissions:\n {2}contents: read$/m, 'read-only by default');
  assert.match(job('release'), /permissions:\n\s+contents: write/, 'the release job writes'); assert.doesNotMatch(code.replace(job('release'), ''), /contents: write/, 'only the release job may write');
  assert.match(job('release'), /gh release create [^\n]*--draft/, 'a new release is a draft');
  assert.match(job('release'), /--json isDraft[\s\S]*?!= "true"[\s\S]*?exit 1[\s\S]*?gh release upload/, 'an existing release is changed only while it is a draft');
  assert.match(job('release'), /needs: \[[^\]]*\bchecks\b[^\]]*\]/, 'the release waits for the CI check');
  assert.match(job('checks'), /actions: read/); assert.match(job('checks'), /gh run list [^\n]*--workflow test\.yml[^\n]*--commit "\$sha"[^\n]*--status success/, 'the tagged commit passed the Test workflow');
  assert.match(job('build'), /unzip -p "\$zip" \.claude-plugin\/plugin\.json/, 'the package contents are checked against the manifest');
  // Ways around the rules above.
  assert.deepEqual(code.match(/\b[\w-]+: write\b|write-all/g), ['contents: write'], 'one write permission, contents, and only in the release job');
  assert.doesNotMatch(code, /continue-on-error|always\(\)|cancelled\(\)|failure\(\)/, 'no step or job goes on after a failure');
  assert.doesNotMatch(code, /--draft[= ]false|gh release edit/, 'nothing publishes the draft');
  assert.match(job('checks'), /--branch main --event push/, 'only a run on main counts, with the workflow as it is on main');
  assert.match(job('checks'), /passed="\$\(gh run list [^\n]*--jq length\)"\n\s+if \[ "\$\{passed:-0\}" -lt 1 \]; then [^\n]*exit 1; fi/, 'no successful run stops the release');
  assert.match(job('release'), /\[ "\$BUILT" != "\$TESTED" \][^\n]*\[ "\$now" != "\$TESTED" \][^\n]*exit 1; fi/, 'the built, tested and tagged commit is one');
  // ... and each of the three is read from where it comes from.
  assert.match(job('release'), /needs: \[build, checks\]\n/); assert.match(job('release'), /BUILT: \$\{\{ needs\.build\.outputs\.sha \}\}\n/); assert.match(job('release'), /TESTED: \$\{\{ needs\.checks\.outputs\.sha \}\}\n/);
  assert.match(job('release'), /\n\s+now="\$\(gh api "repos\/\$GITHUB_REPOSITORY\/commits\/refs\/tags\/\$TAG" --jq \.sha\)"\n/, 'the tag is looked up again just before the release');
  assert.match(job('build'), /echo "sha=\$\(git rev-parse HEAD\)" >> "\$GITHUB_OUTPUT"/, 'the built commit is the one checked out');
  assert.match(job('checks'), /\n\s+sha="\$\(gh api "repos\/\$GITHUB_REPOSITORY\/commits\/refs\/tags\/\$TAG" --jq \.sha\)"\n/);
}

test('the release rules bite: each guarantee taken out of the workflow is noticed, with LF and with CRLF', () => {
  const flow = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const broken = {
    'no draft': flow.replace(/ --draft/, ''),
    'published release changed': flow.replace(/ != "true"/, ' = "never"'),
    'no CI check': flow.replace(/needs: \[build, checks\]/, 'needs: build'),
    'any run counts': flow.replace(/ --status success/, ''),
    'writes by default': flow.replace(/^permissions:\n {2}contents: read$/m, 'permissions:\n  contents: write'),
    'marketplace': flow.replace('node extensions/vscode/scripts/package.mjs dist', 'node extensions/vscode/scripts/package.mjs dist && npx vsce publish'),
    'no checksum check': flow.replace(/sha256sum -c/g, 'sha256sum'),
    'contents unchecked': flow.replace(/unzip -p "\$zip" \.claude-plugin\/plugin\.json/, 'cat package.json'),
    'check does not stop': flow.replace(/(-lt 1 \]; then [^\n]*?); exit 1; fi/, '$1; fi'),
    'check may fail': flow.replace(/(\n {2}checks:\n)/, '$1    continue-on-error: true\n'),
    'release always runs': flow.replace(/(\n {2}release:\n {4}needs: \[build, checks\]\n {4}if: )/, '$1always() && '),
    'release unless cancelled': flow.replace(/(\n {2}release:\n {4}needs: \[build, checks\]\n {4}if: )/, '$1(!cancelled()) && '),
    'build writes everything': flow.replace(/(\n {2}build:\n[\s\S]*?permissions:\n) {6}contents: read/, '$1      write-all: true'),
    'workflow may write actions': flow.replace(/^permissions:\n {2}contents: read$/m, 'permissions:\n  contents: read\n  actions: write'),
    'draft published': flow.replace(/(gh release upload [^\n]*)/, '$1\n            gh release edit "$TAG" --draft=false'),
    'empty count passes': flow.replace(/--jq length\)"/, '--jq length || echo 1)"'),
    'any branch counts': flow.replace(/ --branch main --event push/, ''),
    'other commit built': flow.replace(/\[ "\$BUILT" != "\$TESTED" \] \|\| /, ''),
    'built compared with itself': flow.replace('BUILT: ${{ needs.build.outputs.sha }}', 'BUILT: ${{ needs.checks.outputs.sha }}'),
    'tag not looked up again': flow.replace(/now="\$\(gh api [^\n]*\)"/, 'now="$TESTED"'),
    'built commit not read': flow.replace('echo "sha=$(git rev-parse HEAD)"', 'echo "sha=${{ github.sha }}"'),
    'another job counts as the check': flow.replace('needs: [build, checks]', 'needs: [build, checks-old]'),
  };
  for (const [what, text] of Object.entries(broken)) {
    assert.notEqual(text, flow, `the mutation "${what}" changed the workflow`);
    for (const t of [text, text.replace(/\n/g, '\r\n')]) assert.throws(() => releaseRules(t), assert.AssertionError, what);
  }
});

// ---- Design Studio ----
const PRD = '# Leave desk\n\n- FR-1: Staff can request leave.\n- FR-2: Managers approve or reject.\n- SEC-1: Only the manager sees the reason.\n';
const SCREENS = { screens: [{ id: 'S-1', title: 'My requests', route: '/leave', states: ['success'], components: ['C-1'], requirements: ['FR-1'] }, { id: 'S-2', title: 'Team requests', route: '/team', states: ['success'], components: ['C-1'], requirements: ['FR-2', 'SEC-1'] }] };
const MODELS = { entities: [{ id: 'E-1', name: 'LeaveRequest', fields: [{ name: 'id', type: 'uuid', key: 'primary', required: true }], requirements: ['FR-1'] }], dtos: [{ id: 'D-1', name: 'LeaveRequestInput', entities: ['E-1'], fields: [{ name: 'start', type: 'date' }] }] };
const OPENAPI = { openapi: '3.0.3', info: { title: 'Leave', version: '1' }, security: [{ session: [] }], paths: { '/leave': { get: { operationId: 'API-1', summary: 'List my requests' }, post: { operationId: 'API-2', security: [] } } } };
/** A project that designs first, with every kind of artifact stored by the engine and a plan whose tasks name the design. */
function designProject(t, { approval = null } = {}) {
  const { root, ctx } = makeProject(t, { init: { design: true } }); const doc = (n, x) => write(root, `.devpilot/docs/${n}`, typeof x === 'string' ? x : JSON.stringify(x));
  doc('PRD.md', PRD); doc('design/screens.json', SCREENS); doc('design/components.json', { components: [{ id: 'C-1', name: 'Request list', variants: ['default', 'compact'] }] }); doc('design/tokens.json', { tokens: { color: {} } }); doc('design/prototype/index.html', '<!doctype html><div>Prototype with made-up data. Nothing here is saved.</div><main data-screen="S-1"></main><main data-screen="S-2"></main>');
  doc('ARCHITECTURE.md', '# A\n\n- AC-1: x\n'); doc('diagrams/context.mmd', 'flowchart LR\n  a --> b\n'); doc('diagrams/context.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'); doc('adr/ADR-1.md', '# ADR-1\n');
  doc('api/openapi.json', OPENAPI); doc('API_CONTRACTS.md', '# API\n'); doc('DATABASE_DESIGN.md', '# Data\n'); doc('models.json', MODELS); doc('er.mmd', 'erDiagram\n  A {\n    uuid id\n  }\n');
  for (const id of ['requirements', 'ui-design', 'architecture', 'data', 'api']) assert.ok(snapshotArtifact(root, id)?.created, id);
  start(ctx, [task('T1', { screens: ['S-1'], components: ['C-1'], entities: ['E-1'], endpoints: ['API-1', 'API-2'] }), task('T2', { screens: ['S-2'], dependsOn: ['T1'] })]);
  if (approval) markVersions(root, ['ui-design'], 'awaiting-approval', { approval });
  return { root, ctx };
}

test('the Design Studio tree is built from the status service\'s real design answer, with versions, approvals and traceability', async (t) => {
  const { root, ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const c = new Connection({ folder: root, plugin: () => ({ cli: path.join(ext, '..', '..', 'bin', 'devpilot.mjs') }), autoStart: false }); t.after(() => c.dispose());
  await c.connect(); assert.ok(await until(() => c.design && Object.keys(c.design.docs).length === 4), 'the design and its four named files arrive');
  assert.deepEqual(Object.keys(c.design.docs).sort(), ['api/1/api/openapi.json', 'data/1/models.json', 'ui-design/1/components.json', 'ui-design/1/screens.json']);
  const nodes = model.designNodes(c.overview, c.design); const all = flat(nodes); const by = (id) => all.find((n) => n.id === id);
  assert.deepEqual(nodes.map((n) => n.id), ['design/coverage', 'design/requirements', 'design/ui', 'design/system', 'design/architecture', 'design/data', 'design/api', 'design/deployment']);
  assert.deepEqual(nodes.slice(1).map((n) => n.label), ['Requirements (PRD)', 'UI/UX Designs', 'Design System', 'Architecture', 'Data Model', 'API', 'Deployment']);
  for (const n of nodes.slice(1, -1)) { assert.equal(n.description, 'v1 · draft'); assert.equal(n.contextValue, 'artifact'); }
  assert.equal(by('design/deployment').description, 'not designed yet', 'no deployment design stored in this project');
  assert.match(by('design/coverage').label, /2 of 2 screens planned, 0 verified/);
  const s1 = by('design/screen/S-1'); assert.equal(s1.label, 'S-1 My requests'); assert.match(s1.description, /^FR-1 · T1 /); assert.match(s1.tooltip, /Route \/leave/); assert.match(s1.tooltip, /No visual test yet/);
  assert.deepEqual(s1.command, { id: 'devpilot.openArtifact', args: ['ui-design', 1, 'prototype/index.html', 'S-1'] });
  assert.equal(by('design/req/FR-2').description, 'screens S-2'); assert.equal(by('design/component/C-1').label, 'C-1 Request list'); assert.match(by('design/component/C-1').description, /default, compact · T1/);
  assert.equal(by('design/entity/E-1').label, 'E-1 LeaveRequest'); assert.equal(by('design/dto/D-1').label, 'D-1 LeaveRequestInput');
  assert.equal(by('design/endpoint/API-1').label, 'API-1 GET /leave'); assert.match(by('design/endpoint/API-1').tooltip, /Auth: session/); assert.match(by('design/endpoint/API-2').tooltip, /Auth: none/);
  assert.equal(by('design/architecture/file/diagrams/context.mmd').description, 'diagram'); assert.match(by('design/architecture/file/diagrams/context.mmd').tooltip, /built-in renderer/); assert.ok(all.some((n) => n.label === 'ADR-1'));
  assert.ok(all.filter((n) => n.command?.id === 'devpilot.openArtifact').every((n) => /^[a-z-]+$/.test(n.command.args[0]) && n.command.args[1] === 1));
  // Changed design: the next overview brings the new version and the approval it waits for.
  // A visual check of S-1, as the engine writes its result: the next design answer brings it to the screen.
  write(root, '.devpilot/artifacts/visual-tests/T1/run-2026-12-01T11-00-00-000Z-aa/result.json', JSON.stringify({ unit: 'visual', task: 'T1', results: [{ screen: 'S-1', width: 1280, diffRatio: 0.004, threshold: 0.02, verdict: 'pass' }, { screen: 'S-1', width: 390, diffRatio: 0.05, threshold: 0.02, verdict: 'difference' }] }));
  markVersions(root, ['ui-design'], 'awaiting-approval', { approval: 'A-7' }); setRun(ctx, 'paused', 'test');
  assert.ok(await until(() => model.currentOf(c.design, 'ui-design')?.status === 'awaiting-approval'), 'the new status arrives');
  const ui = flat(model.designNodes(c.overview, c.design)).find((n) => n.id === 'design/ui'); assert.equal(ui.description, 'v1 · awaiting approval (A-7)'); assert.match(ui.tooltip, /typing "approve A-7" in Claude Code/);
  assert.ok(await until(() => c.design?.visualResults?.['S-1']), 'the visual result arrives'); const shot = flat(model.designNodes(c.overview, c.design)).find((n) => n.id === 'design/screen/S-1');
  assert.match(shot.description, /1280px 0\.40% \(threshold 2\.0%\) pass, 390px 5\.0% \(threshold 2\.0%\) difference$/); assert.match(shot.tooltip, /Latest visual check: 1280px 0\.40%/);
  assert.doesNotMatch(flat(model.designNodes(c.overview, { ...c.design, visualResults: { 'S-1': [{ width: 'x' }], __proto__: null } })).find((n) => n.id === 'design/screen/S-1').description, /px/, 'nothing is made up from a malformed answer');
  // Without design first, or before the answer arrives, nothing is invented.
  assert.deepEqual(model.designNodes({ design: { enabled: false } }, null).map((n) => n.id), ['design/off']);
  assert.deepEqual(model.designNodes(c.overview, null).map((n) => n.id), ['design/wait']);
  const labels = model.designLabels({ artifacts: [{ id: 'ui-design', current: 1, versions: [{ v: 1 }] }], docs: { 'ui-design/1/screens.json': { screens: [{ id: 'S-1', title: 'x\u0007y'.padEnd(500, 'z') }, { id: '__proto__', title: 'no' }, { id: 'S-1; rm', title: 'no' }] } } });
  assert.deepEqual([...labels.screens.keys()], ['S-1']); assert.equal(labels.screens.get('S-1').title.length, 120); assert.doesNotMatch(labels.screens.get('S-1').title, /\u0007/);
  dash.close(); assert.ok(await until(() => c.state === 'disconnected')); assert.equal(c.design, null, 'a closed service leaves no old design on show');
});

test('a project without design first never asks for the design', async (t) => {
  const { root, ctx } = makeProject(t); start(ctx, [task('T1')]); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const c = new Connection({ folder: root, plugin: () => ({ cli: '' }), autoStart: false }); t.after(() => c.dispose()); let asked = 0; const original = c.loadDesign.bind(c); c.loadDesign = () => { asked++; return original(); };
  await c.connect(); assert.ok(await until(() => c.state === 'connected' && c.overview)); await new Promise((r) => setTimeout(r, 300));
  assert.equal(c.overview.design.enabled, false); assert.equal(asked, 0); assert.equal(c.design, null);
});

test('messages from a preview are checked against a fixed list, and none can approve', () => {
  const ok = [{ type: 'setDevice', device: 'tablet' }, { type: 'setTheme', theme: 'dark' }, { type: 'setScreen', screen: 'S-12' }, { type: 'setScreen', screen: '' }, { type: 'setVersion', version: 3 }, { type: 'copyApprove' }, { type: 'copyReject' }];
  for (const m of ok) assert.deepEqual(webview.validateMessage(m), m, JSON.stringify(m));
  const bad = [null, undefined, 'copyApprove', 42, [], ['copyApprove'], {}, { type: 'approve' }, { type: 'approve', id: 'A-1' }, { type: 'reject', id: 'A-1', text: 'x' }, { type: 'runCli', args: ['approve', 'A-1'] }, { type: 'openTerminal' }, { type: 'executeCommand', command: 'devpilot.copyApproval' },
    { type: 'copyApprove', id: 'A-1' }, { type: 'copyReject', text: 'make it blue' }, { type: 'copyReject', approval: 'A-1' }, { type: 'setDevice', device: 'watch' }, { type: 'setDevice' }, { type: 'setDevice', device: 'desktop', extra: 1 }, { type: 'setTheme', theme: 'Dark' }, { type: 'setTheme', theme: ['dark'] },
    { type: 'setScreen', screen: 'S-1; approve A-1' }, { type: 'setScreen', screen: 7 }, { type: 'setVersion', version: '2' }, { type: 'setVersion', version: 1.5 }, { type: 'setVersion', version: 0 }, { type: 'setVersion', version: -1 }, { type: 'setVersion', version: Number.NaN }, { type: 'setVersion', version: 1e9 },
    { type: 'toString' }, { type: '__proto__' }, { type: 'constructor' }, { type: 'hasOwnProperty' }, JSON.parse('{"type":"copyApprove","__proto__":{"x":1}}'), Object.assign(Object.create({ inherited: 1 }), { type: 'copyApprove' }), Object.assign(new (class X {})(), { type: 'copyApprove' }), { type: 'copyApprove', [Symbol('s')]: 1 }];
  for (const m of bad) assert.equal(webview.validateMessage(m), null, String(JSON.stringify(m)));
  assert.deepEqual(Object.keys(webview.MESSAGES).sort(), ['copyApprove', 'copyReject', 'setDevice', 'setScreen', 'setTheme', 'setVersion']);
  // The extension acts on the checked copy only, and its handler holds no path to the plugin's command-line tool.
  const source = fs.readFileSync(path.join(ext, 'extension.js'), 'utf8'); const handler = source.slice(source.indexOf('async function onPanelMessage'), source.indexOf('async function openArtifact'));
  assert.match(handler, /const m = webview\.validateMessage\(raw\); if \(!m\)/); assert.doesNotMatch(handler, /\.cli\(|cliToOutput|createTerminal|inClaude|executeCommand|raw\./);
  assert.match(handler, /writeText\(`approve \$\{s\.approval\}`\)/, 'the approval ID comes from the state, never from the message');
});

test('the preview\'s content security policy allows only the artifact path of the checked port, and its state cannot break out', () => {
  const nonce = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'; const csp = webview.artifactCsp(4680, nonce);
  assert.equal(csp, `default-src 'none'; frame-src http://127.0.0.1:4680/artifact/; img-src http://127.0.0.1:4680/artifact/ data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*|https?:\/\/(?!127\.0\.0\.1:4680\/artifact\/)|localhost|vscode-resource/);
  for (const p of [0, 65536, -1, 1.5, '4680', null, Number.NaN, '4680; script-src *']) assert.throws(() => webview.artifactCsp(p, nonce), /port/, String(p));
  for (const n of ['', 'short', "abc' 'unsafe-inline", `${nonce}; script-src *`, null]) assert.throws(() => webview.artifactCsp(4680, n), /nonce/, String(n));
  const design = { artifacts: [{ id: 'ui-design', title: 'UI/UX design</script><script>alert(1)</script>', current: 2, versions: [{ v: 1, status: 'approved', approval: 'A-2', files: [] }, { v: 2, status: 'awaiting-approval', approval: 'A-5', files: [{ path: 'prototype/index.html', type: 'html' }, { path: '../dashboard.json', type: 'json' }, { path: 'screens.json', type: 'json' }], ids: { screens: ['S-1', 'S-2', 'bad'] } }] }],
    trace: { screens: { 'S-1': [{ id: 'T1', title: 'x', status: 'Verified', group: 'verified' }] } }, visualTests: [{ screen: 'S-2', artifact: 'visual-tests', v: 1, path: 'screenshots/S-2.png' }] };
  const overview = { approvals: [{ id: 'A-5', kind: 'design', items: { gate: 'design', artifacts: { 'ui-design': 2 } } }] };
  const st = webview.panelState({ design, overview, id: 'ui-design', view: { screen: 'S-2', device: 'mobile', theme: 'light' } });
  assert.equal(st.v, 2); assert.equal(st.pending, true); assert.equal(st.approval, 'A-5'); assert.equal(st.file, 'prototype/index.html'); assert.deepEqual(st.files.map((f) => f.path), ['prototype/index.html', 'screens.json'], 'a path that leaves the version is dropped');
  assert.deepEqual(st.screens.map((s) => [s.id, s.tasks.map((x) => x.id), s.shot?.path ?? null]), [['S-1', ['T1'], null], ['S-2', [], 'screenshots/S-2.png']]); assert.equal(st.screen, 'S-2'); assert.equal(st.device, 'mobile'); assert.equal(st.theme, 'light');
  assert.equal(webview.panelState({ design, overview: { approvals: [] }, id: 'ui-design' }).pending, false, 'only an approval that is still open can be copied');
  // The manifest names A-5, but a request of that ID that is not about this version is never offered (review finding 2).
  for (const other of [{ id: 'A-5' }, { id: 'A-5', kind: 'scope', items: { scope: {} } }, { id: 'A-5', kind: 'design', items: { gate: 'design', artifacts: { 'ui-design': 1 } } }, { id: 'A-5', kind: 'design', items: { gate: 'architecture', artifacts: { architecture: 2 } } }]) assert.equal(webview.panelState({ design, overview: { approvals: [other] }, id: 'ui-design' }).pending, false, JSON.stringify(other));
  assert.equal(webview.panelState({ design, overview, id: 'ui-design', view: { v: 1 } }).pending, false); assert.equal(webview.panelState({ design, overview, id: '__proto__' }), null); assert.equal(webview.panelState({ design, overview, id: 'other' }), null);
  const html = webview.panelHtml({ port: 4680, nonce, state: st });
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${csp.replaceAll("'", '&#39;')}">`)); assert.doesNotMatch(html, /unsafe-inline|allow-same-origin|allow-top-navigation|allow-popups|allow-forms|innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  assert.match(html, /sandbox: isHtml\(st\.file\) \? 'allow-scripts' : ''/); assert.equal(html.match(/<script nonce=/g).length, 1); assert.equal(html.match(/<style nonce=/g).length, 1);
  assert.ok(!html.includes('<script>alert(1)</script>'), 'the state is escaped'); assert.match(html, /UI\/UX design&lt;\/script&gt;/);
  const json = html.split('<script type="application/json" id="state">')[1].split('</script>')[0]; assert.equal(JSON.parse(json).artifact.title, design.artifacts[0].title); assert.equal(JSON.parse(json).origin, 'http://127.0.0.1:4680');
  assert.match(html, /#theme=|theme: st\.theme/); assert.match(html, /h\.set\('screen', st\.screen\)/);
  assert.doesNotMatch(webview.messageHtml('<b>x</b>'), /<b>|<script/);
});
