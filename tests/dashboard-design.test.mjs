// The design views of the dashboard: /api/design lists the stored artifacts without their contents, and /artifact/ serves only
// files listed in the manifest, unchanged, sandboxed and never with the key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeProject, start, task, write } from './helpers.mjs';
import { markVersions, readManifest, snapshotArtifact } from '../src/lib/artifacts.mjs';
import { ARTIFACT_CSP, artifactType, startDashboard } from '../src/dashboard/server.mjs';
import { encodePng } from '../src/lib/visual.mjs';

const PRD = '# Leave desk\n\n- FR-1: Staff can request leave with a start and end date.\n- FR-2: Managers can approve or reject a request.\n- SEC-1: Only the manager of a person sees the reason for leave.\n';
const SCREENS = { screens: [{ id: 'S-1', title: 'My requests', route: '/leave', roles: ['staff'], states: ['loading', 'empty', 'error', 'success'], components: ['C-1'], requirements: ['FR-1'] }, { id: 'S-2', title: 'Team requests', route: '/team', roles: ['manager'], states: ['loading', 'empty', 'error', 'success'], components: ['C-1'], requirements: ['FR-2', 'SEC-1'] }] };
// A prototype that tries what a hostile one would: read the dashboard's data and its key.
const PROTOTYPE = '<!doctype html><title>Leave</title><div class="banner">Prototype with made-up data. Nothing here is saved.</div><main data-screen="S-1">Mine</main><main data-screen="S-2" hidden>Team</main><script>fetch("/api/overview").then(r=>r.text()).then(t=>document.title=t)</script>\n';
const MODELS = { entities: [{ id: 'E-1', name: 'LeaveRequest', fields: [{ name: 'id', type: 'uuid', key: 'primary', required: true }], relations: [], requirements: ['FR-1'] }], dtos: [{ id: 'D-1', name: 'LeaveRequestInput', entities: ['E-1'], fields: [{ name: 'start', type: 'date', required: true }] }] };
const OPENAPI = { openapi: '3.0.3', info: { title: 'Leave', version: '1' }, security: [{ session: [] }], paths: { '/leave': { get: { operationId: 'API-1', summary: 'List my requests' }, post: { operationId: 'API-2', summary: 'Request leave' } } } };
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#eee"/><text x="8" y="24">app</text></svg>\n';
const doc = (root, name, text) => write(root, `.devpilot/docs/${name}`, typeof text === 'string' ? text : JSON.stringify(text, null, 2));

/** A project with every kind of design artifact stored by the engine, and a plan whose tasks name its screens. */
function designProject(t) {
  const { root, ctx } = makeProject(t, { init: { design: true } });
  doc(root, 'PRD.md', PRD); doc(root, 'design/screens.json', SCREENS); doc(root, 'design/components.json', { components: [{ id: 'C-1', name: 'Request list', variants: ['default'] }] }); doc(root, 'design/tokens.json', { tokens: { color: { light: { bg: '#fff' }, dark: { bg: '#111' } } } }); doc(root, 'design/prototype/index.html', PROTOTYPE);
  doc(root, 'ARCHITECTURE.md', '# Architecture\n\n- AC-1: Leave module.\n'); doc(root, 'TECH_STACK.md', '# Stack\n'); doc(root, 'diagrams/context.mmd', 'flowchart LR\n  user --> app\n'); doc(root, 'diagrams/context.svg', SVG); doc(root, 'adr/ADR-1.md', '# ADR-1: Files\n');
  doc(root, 'api/openapi.json', OPENAPI); doc(root, 'DATABASE_DESIGN.md', '# Data\n'); doc(root, 'models.json', MODELS); doc(root, 'er.mmd', 'erDiagram\n  LEAVE_REQUEST {\n    uuid id\n  }\n'); doc(root, 'er.svg', SVG);
  for (const id of ['requirements', 'ui-design', 'architecture', 'data', 'api']) assert.ok(snapshotArtifact(root, id)?.created, id);
  start(ctx, [task('T1', { screens: ['S-1'], components: ['C-1'], entities: ['E-1'], dtos: ['D-1'], endpoints: ['API-1', 'API-2'] }), task('T2', { screens: ['S-2'], dependsOn: ['T1'] })]);
  markVersions(root, ['requirements'], 'approved', { approval: 'A-1' });
  return { root, ctx };
}

/** A request with the path exactly as written: no client normalises "..". */
function raw(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => { const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) })); });
    req.on('error', reject); req.end();
  });
}

test('/api/design lists artifacts, versions, files, IDs and the tasks of each screen, but no file contents', async (t) => {
  const { root, ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const r = await raw(dash.port, '/api/design'); assert.equal(r.status, 200); assert.match(r.headers['content-type'], /^application\/json/); assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  const d = JSON.parse(r.body); const text = r.body.toString();
  assert.equal(d.enabled, true); assert.deepEqual(d.artifacts.map((a) => a.id).sort(), ['api', 'architecture', 'data', 'requirements', 'ui-design']);
  const ui = d.artifacts.find((a) => a.id === 'ui-design'); assert.equal(ui.current, 1); assert.equal(ui.versions.length, 1);
  const v = ui.versions[0]; assert.deepEqual(Object.keys(v.files[0]).sort(), ['path', 'type']); assert.deepEqual(v.files.map((f) => [f.path, f.type]).sort(), [['components.json', 'json'], ['prototype/index.html', 'html'], ['screens.json', 'json'], ['tokens.json', 'json']]);
  assert.deepEqual(v.ids.screens, ['S-1', 'S-2']); assert.deepEqual(v.requirements.sort(), ['FR-1', 'FR-2', 'SEC-1']);
  assert.equal(d.artifacts.find((a) => a.id === 'requirements').status, 'approved'); assert.equal(d.artifacts.find((a) => a.id === 'requirements').approval, 'A-1');
  assert.deepEqual(d.trace.screens['S-1'].map((x) => x.id), ['T1']); assert.deepEqual(d.trace.screens['S-2'].map((x) => x.id), ['T2']); assert.deepEqual(d.trace.endpoints['API-2'].map((x) => x.id), ['T1']); assert.equal(typeof d.trace.screens['S-1'][0].status, 'string');
  assert.deepEqual(d.coverage.screens, { total: 2, planned: 2, verified: 0 }); assert.deepEqual(d.visualTests, []);
  for (const content of ['Staff can request leave', 'Prototype with made-up data', 'LeaveRequestInput', 'List my requests', 'flowchart LR']) assert.ok(!text.includes(content), `no contents: ${content}`);
  assert.ok(!/sha256|"hash"/.test(text), 'no hashes either');
  // A visual test, once one is stored, gives each screen its latest screenshot.
  const m = readManifest(root); m.artifacts['visual-tests'] = { id: 'visual-tests', kind: 'visual-tests', title: 'Visual tests', current: 1, versions: [{ v: 1, at: '2026-12-01T00:00:00.000Z', status: 'draft', files: [{ path: 'screenshots/S-1-desktop.png', sha256: '0'.repeat(64), type: 'markdown' }], ids: {} }] };
  fs.writeFileSync(path.join(root, '.devpilot', 'artifacts', 'manifest.json'), JSON.stringify(m));
  const d2 = JSON.parse((await raw(dash.port, '/api/design')).body); assert.deepEqual(d2.visualTests.map((x) => [x.screen, x.artifact, x.v, x.path]), [['S-1', 'visual-tests', 1, 'screenshots/S-1-desktop.png']]);
});

test('a listed artifact file is served unchanged, sandboxed and with its own type', async (t) => {
  const { root, ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  assert.equal(ARTIFACT_CSP, "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:");
  assert.doesNotMatch(ARTIFACT_CSP, /allow-same-origin|allow-top-navigation|allow-popups|allow-forms/);
  const cases = [['ui-design', 'prototype/index.html', /^text\/html/], ['architecture', 'diagrams/context.svg', /^image\/svg\+xml$/], ['data', 'er.svg', /^image\/svg\+xml$/], ['ui-design', 'screens.json', /^application\/json/], ['api', 'api/openapi.json', /^application\/json/], ['requirements', 'PRD.md', /^text\/plain/], ['architecture', 'diagrams/context.mmd', /^text\/plain/], ['data', 'er.mmd', /^text\/plain/], ['architecture', 'adr/ADR-1.md', /^text\/plain/]];
  for (const [id, rel, type] of cases) {
    const r = await raw(dash.port, `/artifact/${id}/1/${rel}`); assert.equal(r.status, 200, rel);
    assert.match(r.headers['content-type'], type, rel); assert.equal(r.headers['content-security-policy'], ARTIFACT_CSP, rel); assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin'); assert.equal(r.headers['referrer-policy'], 'no-referrer'); assert.equal(r.headers['access-control-allow-origin'], undefined);
    assert.deepEqual(r.body, fs.readFileSync(path.join(root, '.devpilot', 'artifacts', id, 'v1', rel)), rel);
  }
  // An encoded name of a listed file is the same file.
  assert.equal((await raw(dash.port, '/artifact/ui-design/1/prototype%2Findex.html')).status, 200);
  assert.equal(artifactType('x.HTML'), 'text/html; charset=utf-8'); assert.equal(artifactType('x.exe'), 'text/plain; charset=utf-8'); assert.equal(artifactType('s/S-1.png'), 'image/png');
});

test('nothing but a listed, unchanged file is served: unlisted names, traversal and changed files are 404', async (t) => {
  const { root, ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  write(root, '.devpilot/artifacts/ui-design/v1/notes.txt', 'not listed'); write(root, '.devpilot/artifacts/ui-design/v1/prototype/extra.html', '<p>not listed</p>');
  const bad = ['/artifact/ui-design/1/notes.txt', '/artifact/ui-design/1/prototype/extra.html', '/artifact/ui-design/1/', '/artifact/ui-design/2/screens.json', '/artifact/ui-design/0/screens.json', '/artifact/ui-design/1e0/screens.json', '/artifact/ui-design/-1/screens.json', '/artifact/other/1/screens.json', '/artifact/__proto__/1/screens.json', '/artifact/constructor/1/x',
    '/artifact/ui-design/1/../../../config.json', '/artifact/ui-design/1/../../../dashboard.json', '/artifact/ui-design/1/prototype/../screens.json', '/artifact/../.devpilot/dashboard.json', '/artifact/ui-design/1/%2e%2e/%2e%2e/%2e%2e/dashboard.json', '/artifact/ui-design/1/%2E%2E%2F%2E%2E%2F%2E%2E%2Fconfig.json', '/artifact/ui-design/1/prototype/%2e%2e/screens.json',
    '/artifact/ui-design/1/..%5C..%5C..%5Cdashboard.json', '/artifact/ui-design/1/prototype\\..\\screens.json', '/artifact/ui-design/1/prototype%5Cindex.html', '/artifact/ui-design/1/%2Fetc%2Fpasswd', '/artifact/ui-design/1/C:%5CWindows%5Cwin.ini', '/artifact/ui-design/1/screens.json%00.png', '/artifact/ui-design/1/%E0%A4%A', '/artifact/ui-design/1/./screens.json', '/artifact/ui-design/1//screens.json'];
  for (const p of bad) { const r = await raw(dash.port, p); assert.equal(r.status, 404, p); assert.equal(r.headers['content-security-policy'].includes('sandbox'), false, p); assert.ok(!r.body.toString().includes('not listed'), p); }
  // A stored file changed after it was recorded is refused, the others still served.
  fs.appendFileSync(path.join(root, '.devpilot', 'artifacts', 'ui-design', 'v1', 'screens.json'), ' ');
  assert.equal((await raw(dash.port, '/artifact/ui-design/1/screens.json')).status, 404); assert.equal((await raw(dash.port, '/artifact/ui-design/1/tokens.json')).status, 200);
  fs.writeFileSync(path.join(root, '.devpilot', 'artifacts', 'ui-design', 'v1', 'tokens.json'), '{"tokens":{"injected":1}}');
  assert.equal((await raw(dash.port, '/artifact/ui-design/1/tokens.json')).status, 404);
  // Only GET.
  const post = await new Promise((resolve) => { const req = http.request({ host: '127.0.0.1', port: dash.port, path: '/artifact/ui-design/1/components.json', method: 'POST' }, (res) => { res.resume(); resolve(res.statusCode); }); req.end(); }); assert.equal(post, 405);
});

test('another site or host name is refused, except an artifact shown in a frame, which cannot be read back', async (t) => {
  const { ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close()); const p = dash.port;
  for (const url of ['/api/design', '/artifact/ui-design/1/prototype/index.html', '/artifact/data/1/er.svg']) {
    assert.equal((await raw(p, url, { Host: `evil.example:${p}` })).status, 403, `host ${url}`);
    assert.equal((await raw(p, url, { Host: `127.0.0.1:${p + 1}` })).status, 403, `port ${url}`);
    assert.equal((await raw(p, url, { Origin: 'http://evil.example' })).status, 403, `origin ${url}`);
    assert.equal((await raw(p, url, { Origin: 'null' })).status, 403, `opaque origin ${url}`);
    assert.equal((await raw(p, url, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'empty' })).status, 403, `cross-site fetch ${url}`);
    assert.equal((await raw(p, url, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'image' })).status, 403, `cross-site image ${url}`);
    assert.equal((await raw(p, url, { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'iframe' })).status, 200, `same origin ${url}`);
  }
  // The editor's preview frames an artifact from its own origin. Only artifacts may be framed that way.
  assert.equal((await raw(p, '/artifact/ui-design/1/prototype/index.html', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' })).status, 200);
  for (const url of ['/api/design', '/api/overview', '/events', '/', '/api/who']) assert.equal((await raw(p, url, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' })).status, 403, url);
});

test('the key is in no artifact response and in no design answer', async (t) => {
  const { root, ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const { key } = JSON.parse(fs.readFileSync(path.join(root, '.devpilot', 'dashboard.json'), 'utf8')); assert.match(key, /\w{8,}/);
  const m = readManifest(root); let n = 0;
  for (const a of Object.values(m.artifacts)) for (const v of a.versions) for (const f of v.files) {
    const r = await raw(dash.port, `/artifact/${a.id}/${v.v}/${f.path}`); assert.equal(r.status, 200, f.path); n++;
    assert.ok(!r.body.toString().includes(key) && !JSON.stringify(r.headers).includes(key), f.path);
  }
  assert.ok(n >= 14, `${n} files`);
  for (const url of ['/api/design', '/api/overview', '/artifact/ui-design/1/dashboard.json', '/artifact/ui-design/1/../../../dashboard.json']) { const r = await raw(dash.port, url); assert.ok(!r.body.toString().includes(key) && !JSON.stringify(r.headers).includes(key), url); }
});

test('the page shows the prototype in a frame sandboxed without the same origin, and hides the studios without a design', async (t) => {
  const { ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const r = await raw(dash.port, '/'); const page = r.body.toString(); assert.equal(r.status, 200);
  assert.match(page, /el\('iframe', \{ sandbox: 'allow-scripts'/); assert.doesNotMatch(page, /allow-same-origin/); assert.doesNotMatch(page, /allow-top-navigation|allow-popups|allow-forms|allow-modals/);
  assert.match(r.headers['content-security-policy'], /frame-src 'self'/); assert.match(r.headers['content-security-policy'], /img-src 'self'/); assert.match(r.headers['content-security-policy'], /default-src 'none'/); assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.match(page, /'Design Studio'/); assert.match(page, /'Architecture Studio'/); assert.match(page, /<div id="design" hidden>/); assert.match(page, /if \(data\.design\?\.enabled\) loadDesign\(\); else box\.hidden = true/);
  assert.match(page, /desktop: \['Desktop', 1280\], tablet: \['Tablet', 834\], mobile: \['Mobile', 390\]/); assert.match(page, /theme: S\.theme/);
  // SVG only through <img>, Mermaid as text, and nothing from another server.
  assert.match(page, /el\('img', \{ src: aurl\(/); assert.match(page, /Mermaid source/); assert.doesNotMatch(page, /<script src|https?:\/\/(?!github)/);
  assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

/** A result.json of a visual check run as the engine writes it, with its images. Rows name the images by project path. */
function visualRun(root, task, run, rows, at) {
  const dir = path.join(root, '.devpilot', 'artifacts', 'visual-tests', task, run); fs.mkdirSync(dir, { recursive: true });
  const png = encodePng({ width: 2, height: 1, data: Buffer.from([1, 2, 3, 255, 4, 5, 6, 255]) });
  const rel = (n) => `.devpilot/artifacts/visual-tests/${task}/${run}/${n}`;
  const results = rows.map((r) => { const n = `${r.screen}-${r.width}`; for (const k of ['actual', 'diffImage']) if (r[k] !== null) fs.writeFileSync(path.join(dir, `${n}${k === 'diffImage' ? '.diff' : ''}.png`), png); return { expected: `.devpilot/artifacts/visual-tests/expected/v1-abc/${n}.png`, actual: rel(`${n}.png`), ...(r.diffRatio ? { diffImage: rel(`${n}.diff.png`) } : {}), pass: r.verdict === 'pass', ...r }; });
  const file = path.join(dir, 'result.json'); fs.writeFileSync(file, JSON.stringify({ unit: 'visual', task, results })); fs.utimesSync(file, new Date(at), new Date(at));
  return dir;
}

test('/api/design gives each screen its latest visual result per width, and /visual/ serves only the images a result names', async (t) => {
  const { root, ctx } = designProject(t); const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const expected = path.join(root, '.devpilot', 'artifacts', 'visual-tests', 'expected', 'v1-abc'); fs.mkdirSync(expected, { recursive: true }); fs.writeFileSync(path.join(expected, 'S-1-400.png'), 'expected image');
  visualRun(root, 'T1', 'run-2026-12-01T10-00-00-000Z-aa', [{ screen: 'S-1', width: 400, diffRatio: 0.1, threshold: 0.02, verdict: 'must-fix' }, { screen: 'S-1', width: 200, diffRatio: 0.1, threshold: 0.02, verdict: 'must-fix' }], '2026-12-01T10:00:00Z');
  const newer = visualRun(root, 'T1', 'run-2026-12-01T11-00-00-000Z-bb', [{ screen: 'S-1', width: 400, diffRatio: 0, threshold: 0.02, verdict: 'pass' }], '2026-12-01T11:00:00Z');
  visualRun(root, 'T2', 'run-2026-12-01T12-00-00-000Z-cc', [{ screen: 'S-2', width: 400, diffRatio: 0.03, threshold: 0.02, verdict: 'difference' }], '2026-12-01T12:00:00Z');
  const d = JSON.parse((await raw(dash.port, '/api/design')).body);
  // The newest run of T1 compared S-1 only at 400px; an older run of the same task does not add its 200px row.
  assert.deepEqual(d.visualResults['S-1'].map((x) => [x.width, x.diffRatio, x.threshold, x.verdict, x.task, x.run, x.at]), [[400, 0, 0.02, 'pass', 'T1', 'run-2026-12-01T11-00-00-000Z-bb', '2026-12-01T11:00:00.000Z']]);
  assert.deepEqual(d.visualResults['S-2'].map((x) => [x.width, x.diffRatio, x.verdict]), [[400, 0.03, 'difference']]);
  const s1 = d.visualResults['S-1'][0].files; assert.deepEqual(Object.keys(s1).sort(), ['actual', 'expected']); assert.deepEqual(Object.keys(d.visualResults['S-2'][0].files).sort(), ['actual', 'diff', 'expected']);
  const r = await raw(dash.port, s1.actual); assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'image/png'); assert.equal(r.headers['content-security-policy'], ARTIFACT_CSP); assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(r.body, fs.readFileSync(path.join(newer, 'S-1-400.png')));
  assert.equal((await raw(dash.port, s1.expected)).body.toString(), 'expected image', 'the expected image of the approved version');
  assert.equal((await raw(dash.port, d.visualResults['S-2'][0].files.diff)).status, 200);
  // A result.json that names a file outside visual-tests, or something that is not a PNG, gets nothing served.
  write(root, 'secret.png', 'not for the page'); write(root, '.devpilot/config.png', 'no');
  const hostile = path.join(root, '.devpilot', 'artifacts', 'visual-tests', 'T2', 'run-x'); fs.mkdirSync(hostile, { recursive: true });
  fs.writeFileSync(path.join(hostile, 'result.json'), JSON.stringify({ results: [{ screen: 'S-1', width: 1, actual: 'secret.png', expected: '.devpilot/artifacts/visual-tests/../../config.png', diffImage: '.devpilot/config.json' }, { screen: 'S-1', width: 2, actual: path.join(root, 'secret.png') }] }));
  const bad = ['/visual/T2/run-x/actual/S-1-1', '/visual/T2/run-x/expected/S-1-1', '/visual/T2/run-x/diff/S-1-1', '/visual/T2/run-x/actual/S-1-2', '/visual/T1/run-2026-12-01T11-00-00-000Z-bb/actual/S-1-200', '/visual/T1/run-2026-12-01T11-00-00-000Z-bb/other/S-1-400',
    '/visual/T1/../T1/run-2026-12-01T11-00-00-000Z-bb/actual/S-1-400', '/visual/T1/run-2026-12-01T11-00-00-000Z-bb/actual/../../../../config.json', '/visual/../../config.json', '/visual/%2e%2e/run/actual/S-1-400', '/visual/T1/%2e%2e/actual/S-1-400', '/visual/expected/v1-abc/actual/S-1-400', '/visual/T1/run-2026-12-01T11-00-00-000Z-bb/result.json', '/visual/T1/run-2026-12-01T11-00-00-000Z-bb/S-1-400.png', '/visual/__proto__/x/actual/S-1-1'];
  for (const p of bad) { const x = await raw(dash.port, p); assert.equal(x.status, 404, p); assert.ok(!/not for the page/.test(x.body.toString()), p); }
  for (const h of [{ Host: `evil.example:${dash.port}` }, { Origin: 'http://evil.example' }, { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' }]) assert.equal((await raw(dash.port, s1.actual, h)).status, 403, JSON.stringify(h));
  const page = (await raw(dash.port, '/')).body.toString(); assert.match(page, /visualCell\(d, s\.id\)/); assert.match(page, /VISUAL_URL\.test/);
});
