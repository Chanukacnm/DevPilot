// Regression tests for the batch-3 review findings of the scanners and the command-line arguments: the default security
// scans and what the gate counts, linear scanners on hostile input, the external scanner's process tree, findings whose
// line was edited, argument errors, contract exit codes, the proposed compose file, the lifecycle setting and impact IDs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeProject, start, task, tempDir, write } from './helpers.mjs';
import { authFindings, scanText } from '../src/lib/codescan.mjs';
import { runScanner } from '../src/lib/scantools.mjs';
import { askToAcceptSecurityRisk, assignFinding, countsAtGate, defaultScanKinds, holdsDelivery, runScans, securityGate } from '../src/lib/security.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { scanModels } from '../src/lib/model-drift.mjs';
import { designSystemReport } from '../src/lib/design-checks.mjs';
import { planDevEnv } from '../src/lib/devenv.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs');
const env = () => { const e = { ...process.env, CLAUDE_PROJECT_DIR: '' }; delete e.DEVPILOT_ORG_POLICY; return e; };
const cli = (root, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: env(), windowsHide: true });
const time = (fn) => { const s = performance.now(); const r = fn(); return { ms: performance.now() - s, r }; };
const EVAL = { 'src/a.js': 'export function run(x) { return eval(x); }\n' };

// ---- C5-1: the default scans, --all, and what the gate counts -------------------------------------------------------------

test('C5-1: a plain security scan runs dependencies, licences and secrets; --all runs every scan; unrequired scans do not hold delivery', (t) => {
  const { root } = makeProject(t, { files: EVAL });
  const plain = cli(root, 'security', 'scan');
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.deepEqual([...plain.stdout.matchAll(/^(\w+): \d+ finding/gm)].map((m) => m[1]), ['dependencies', 'licences', 'secrets']);
  assert.match(plain.stdout, /Not run: sast, iac, config, auth, tools/);
  const all = cli(root, 'security', 'scan', '--all');
  assert.deepEqual([...all.stdout.matchAll(/^(\w+): \d+ finding/gm)].map((m) => m[1]), ['dependencies', 'licences', 'secrets', 'sast', 'iac', 'config', 'auth', 'tools']);
  assert.match(all.stdout, /sast: 1 finding\(s\), 1 new/); assert.match(all.stdout, /Delivery gate: passes/); assert.match(all.stdout, /do not hold delivery/);
  assert.equal(all.status, 0, 'a heuristic finding of a scan no policy requires does not hold delivery');
  assert.equal(cli(root, 'security', 'scan', '--only', 'sast', '--all').status, 2);
});

test('C5-1: a scan the policy requires runs by default and holds delivery; the same finding unrequired neither holds it nor adds a fix task', async (t) => {
  const req = makeProject(t, { files: EVAL, settings: { policy: { version: 1, security: { scans: ['sast'] } } } });
  assert.deepEqual(defaultScanKinds(req.ctx, { env: {} }), ['dependencies', 'licences', 'secrets', 'sast']);
  const r = cli(req.root, 'security', 'scan'); assert.equal(r.status, 1, r.stdout); assert.match(r.stdout, /^sast: 1 finding/m); assert.match(r.stdout, /HOLDS delivery/);
  const free = makeProject(t, { files: EVAL }); start(free.ctx, [task('T1')]);
  await runScans(free.ctx, { kinds: ['sast'], env: {} });
  const g = free.ctx.store.transact((d, emit) => securityGate(free.ctx, d, emit, { env: {} }));
  assert.equal(g.ok, true); assert.equal(g.advisory.length, 1); assert.deepEqual(g.blocking, []);
  assert.equal(Object.keys(free.ctx.state.items).filter((k) => k.startsWith('SEC-FIX')).length, 0, 'no fix task, so the approved scope stays current');
});

// ---- C4-5, C4-7, C3-7/C4-6: linear scanners ---------------------------------------------------------------------------------

test('C4-5: the auth scan of 600 operations, 600 routes and 20 mount prefixes takes well under a second', (t) => {
  const dir = tempDir(t); const N = 600;
  write(dir, 'package.json', JSON.stringify({ dependencies: { express: '^4.19.0' } }));
  const lines = ["const express = require('express');", 'const app = express();'];
  for (let j = 0; j < 20; j++) lines.push(`app.use('/p${j}', router);`);
  for (let i = 0; i < N; i++) lines.push(`app.get('/r${i}/:id', (req, res) => res.json({}));`);
  write(dir, 'src/app.js', lines.join('\n'));
  const paths = {}; for (let i = 0; i < N; i++) paths[`/p3/r${i}/{id}`] = { get: { responses: {} } };
  const { ms, r } = time(() => authFindings(dir, ['package.json', 'src/app.js'], { idOf: (...a) => a.join(':'), openapi: { openapi: '3.0.3', security: [{ b: [] }], paths } }));
  assert.equal(r.findings.length, N, 'every route is found under its prefix and has no authentication'); assert.equal(r.findings[7].line, 2 + 20 + 8);
  assert.ok(ms < 1000, `${ms.toFixed(0)} ms`);
});

test('C4-7: the Go insecure-random-token rule reads the imports once per file', () => {
  const body = 'token := rand.Intn(100)\n'.repeat(60_000);
  const { ms, r } = time(() => scanText('cmd/a.go', `package main\nimport "math/rand"\n${body}`));
  assert.equal(r.filter((h) => h.rule === 'insecure-random-token').length, 60_000); assert.ok(ms < 2000, `${ms.toFixed(0)} ms`);
  assert.equal(scanText('cmd/a.go', 'import (\n"math/rand"\n"crypto/rand"\n)\ntoken := rand.Intn(9)\n').length, 0, 'with crypto/rand imported it stays silent');
});

test('C3-7/C4-6: model drift parsing stays fast on unclosed, nested and repeated declarations, and comments with apostrophes drop nothing', (t) => {
  const dir = tempDir(t);
  const cases = { 'unclosed.ts': 'type A = {\n'.repeat(20_000), 'iface.ts': 'interface a {\n'.repeat(15_000), 'nested.ts': `${'interface a {\n'.repeat(6000)}${'}\n'.repeat(6000)}`, 'line.ts': 'interface a '.repeat(17_000), 'generic.ts': 'type a<'.repeat(28_000),
    'alter.sql': `CREATE TABLE t (id int);\n${Array.from({ length: 5000 }, (_, i) => `ALTER TABLE t ADD COLUMN c${i} int;\n`).join('')}`, 'nosemi.sql': `CREATE TABLE u (id int);\n${Array.from({ length: 5000 }, (_, i) => `ALTER TABLE u ADD COLUMN c${i} int\n`).join('')}` };
  for (const [f, text] of Object.entries(cases)) { write(dir, f, text); const { ms } = time(() => scanModels(dir, [f])); assert.ok(ms < 3000, `${f}: ${ms.toFixed(0)} ms`); }
  const r = scanModels(dir, ['unclosed.ts']); assert.match(r.unsupported.join(' '), /unclosed.ts/, 'what was not read is named');
  const sql = scanModels(dir, ['alter.sql']).database.find((x) => x.name === 't'); assert.equal(sql.fields.length, 5001);
  write(dir, 'users.ts', Array.from({ length: 1000 }, (_, i) => `// the user's record ${i}\ninterface User${i} {\n  // it's the id\n  id: string;\n  name: string; // the person's name\n}\n`).join(''));
  const types = scanModels(dir, ['users.ts']).types; assert.equal(types.length, 1000); assert.deepEqual(types.at(-1).fields.map((x) => x.name), ['id', 'name']);
  write(dir, 'schema.sql', "-- the user's table\nCREATE TABLE users (id int NOT NULL, -- it's the key\n name text);\n");
  assert.deepEqual(scanModels(dir, ['schema.sql']).database[0].fields.map((x) => x.name), ['id', 'name']);
});

test('C3-7: the design system check stays fast on unclosed tags', () => {
  for (const tag of ['<meta ', '<html ', '<label ', '<input ', '<img ']) { const { ms } = time(() => designSystemReport({ screens: [], components: [] }, tag.repeat(40_000))); assert.ok(ms < 1000, `${tag}: ${ms.toFixed(0)} ms`); }
  const ok = designSystemReport({}, '<html lang="en"><meta name="viewport" content="width=device-width"><label for="a">A</label><input id="a"><img src="x" alt="x"></html>');
  assert.ok(!ok.problems.some((p) => /viewport|language|label|alt text/.test(p)), ok.problems.join('; '));
});

// ---- C4-11: the scanner's process tree ------------------------------------------------------------------------------------

test('C4-11: a scanner that times out is stopped with the processes it started, even when they hold its output open', async (t) => {
  const dir = tempDir(t); const pidFile = path.join(dir, 'child.pid');
  const grandchild = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`;
  // On Windows, Node puts its own children in a job that ends with it; a real scanner's children are not, so the
  // grandchild leaves that job (detached), as semgrep's or checkov's would. It still holds the scanner's output open.
  const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit', detached: ${process.platform === 'win32'} }); setTimeout(() => {}, 60000);`;
  const s = performance.now(); const r = await runScanner(process.execPath, ['-e', parent], { cwd: dir, timeout: 1500, graceMs: 1000 });
  assert.equal(r.timedOut, true); assert.ok(performance.now() - s < 15_000, 'the time limit ends the wait');
  const pid = Number(fs.readFileSync(pidFile, 'utf8')); let alive = true;
  for (let i = 0; i < 50 && alive; i++) { try { process.kill(pid, 0); await new Promise((x) => setTimeout(x, 100)); } catch { alive = false; } }
  if (alive) { try { process.kill(pid); } catch { /* gone */ } }
  assert.equal(alive, false, 'the process the scanner started was stopped too');
});

// ---- C2-14: a finding whose line was edited ----------------------------------------------------------------------------------

test('C2-14: editing a flagged line keeps the owner under the new ID, with a link both ways; an accepted risk needs a new acceptance', async (t) => {
  const { ctx, root } = makeProject(t, { files: { 'src/db.js': 'export const f = (db, id, code) => { db.query("SELECT * FROM t WHERE id = " + id); return eval(code); };\n' }, settings: { policy: { version: 1, security: { scans: ['sast'] } } } });
  await runScans(ctx, { kinds: ['sast'], env: {} });
  const sql = Object.values(ctx.state.security).find((f) => f.rule === 'sql-concat');
  ctx.store.transact((d, emit) => assignFinding(ctx, d, emit, sql.id, 'Data team'));
  const a = ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, sql.id, { reason: 'internal only', days: 10 }, { env: {} }));
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }));
  ctx.store.transact((d, emit) => securityGate(ctx, d, emit, { env: {} })); assert.equal(ctx.state.security[sql.id].status, 'accepted', 'accepted for the line the user saw');
  write(root, 'src/db.js', '// the query\nexport const f = (db, id) => db.query("SELECT * FROM t WHERE id = " + id);\n');
  const [r] = await runScans(ctx, { kinds: ['sast'], env: {} });
  assert.equal(r.moved, 1); assert.equal(r.found, 0); assert.equal(r.fixed, 1, 'the eval is really gone');
  const now = Object.values(ctx.state.security).find((f) => f.rule === 'sql-concat' && f.status !== 'fixed');
  assert.notEqual(now.id, sql.id); assert.equal(now.previous, sql.id); assert.equal(ctx.state.security[sql.id].movedTo, now.id);
  assert.equal(now.owner, 'Data team'); assert.equal(now.status, 'open', 'the acceptance was typed for the earlier line'); assert.equal(now.acceptance, null);
  assert.ok(now.history.some((h) => h.acceptanceNotCarried), 'the history says the acceptance was not carried');
  assert.equal(ctx.state.security[sql.id].status, 'fixed'); assert.ok(ctx.state.security[sql.id].history.some((h) => h.event === 'line changed; continues under a new ID'));
  assert.equal(ctx.store.transact((d, emit) => securityGate(ctx, d, emit, { env: {} })).ok, false, 'the changed line holds delivery until it is fixed or accepted again');
});

// ---- C2-11, C2-12: arguments and exit codes --------------------------------------------------------------------------------

test('C2-11: a flag without its value, a missing --against file and an extra word give the syntax and exit 2', (t) => {
  const { root } = makeProject(t);
  for (const args of [['security', 'scan', '--only'], ['contract', '--against'], ['contract', 'breaking', '--against', 'nofile.json'], ['migrations', 'check', '--base'], ['env', 'bogus']]) {
    const r = cli(root, ...args); assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, /Use: devpilot/, args.join(' '));
  }
  assert.match(cli(root, 'contract', 'breaking', '--against', 'nofile.json').stderr, /nofile\.json does not exist/);
});

test('C2-12: without an approved API contract, routes, calls and the whole check all exit 3 (not checked)', (t) => {
  const { root } = makeProject(t);
  for (const args of [['contract'], ['contract', 'routes'], ['contract', 'calls']]) { const r = cli(root, ...args); assert.equal(r.status, 3, `${args.join(' ')}: ${r.stdout}${r.stderr}`); }
  write(root, 'openapi.json', JSON.stringify({ openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: {} }));
  const b = cli(root, 'contract', 'breaking', '--against', 'openapi.json'); assert.equal(b.status, 3, b.stdout); assert.match(b.stdout, /not read/);
});

// ---- C2-13, C2-15, C2-17 ------------------------------------------------------------------------------------------------------

test('C2-13: the compose file that devpilot env proposes passes the container rules, limits included', (t) => {
  const dir = tempDir(t); write(dir, 'package.json', JSON.stringify({ dependencies: { pg: '^8', redis: '^4', mongodb: '^6', mssql: '^10', mysql2: '^3' } }));
  const compose = planDevEnv(dir).proposals.find((p) => p.file === 'docker-compose.yml').text;
  assert.match(compose, /mem_limit: 2g/); assert.deepEqual(scanText('docker-compose.yml', compose), []);
});

test('C2-15: setting design.lifecycle after planning began says that it takes effect only for a new plan', (t) => {
  const { ctx, root } = makeProject(t); start(ctx, [task('T1')]);
  const r = cli(root, 'config', 'set', 'design.lifecycle', 'dependencies'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Planning had begun.*takes effect only for a new plan/);
});

test('C2-17: impact with a requirement and an ID that is not one names that ID and assesses nothing', (t) => {
  const { ctx, root } = makeProject(t);
  ctx.store.transact((d) => { d.instructions['FR-1'] = { id: 'FR-1', type: 'requirement', status: 'active', text: 'Staff can request leave' }; });
  const r = cli(root, 'impact', 'FR-1', 'FR-9'); assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /FR-9 is not a requirement of this project/); assert.equal(ctx.store.recent(10).some((e) => e.type === 'requirements.impact'), false);
});

// ---- The gate fails closed ----------------------------------------------------------------------------------------------

test('a finding of a kind the gate does not know holds delivery; only a code scan the policy does not require is advisory', () => {
  const settings = { maxAllowedSeverity: 'medium', scans: ['dependencies', 'licences', 'secrets'] };
  for (const kind of ['dependency', 'something-new', undefined, 'dependencies', 'secrets']) assert.equal(holdsDelivery({ kind, severity: 'critical' }, settings), true, String(kind));
  for (const kind of ['sast', 'iac', 'config', 'auth', 'tools']) { assert.equal(countsAtGate(kind, settings), false, kind); assert.equal(countsAtGate(kind, { ...settings, scans: [...settings.scans, kind] }), true, kind); }
  assert.equal(holdsDelivery({ kind: 'dependency', severity: 'low' }, settings), false, 'below the limit');
});
