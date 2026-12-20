import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveAll, defaults, drive, git, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { RULES, addedLineHits, authFindings, codeScan, kindsFor, scanText } from '../src/lib/codescan.mjs';
import { runTools, toolFindings } from '../src/lib/scantools.mjs';
import { askToAcceptSecurityRisk, assignFinding, builtInScans, deliveryGate, recordScan, refreshScans, runScans, securityGate, securityId, settleFixReviews } from '../src/lib/security.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'security');
const CLI = path.join(HERE, '..', 'bin', 'devpilot.mjs');
/** Each fixture and the path it stands for in a project: the path decides which checks apply. */
const FIXTURE_PATHS = {
  'bad.js': 'src/bad.js', 'good.js': 'src/good.js', 'bad.py': 'app/bad.py', 'good.py': 'app/good.py', 'bad.go': 'cmd/bad.go', 'good.go': 'cmd/good.go',
  'Bad.cs': 'Api/Bad.cs', 'Good.cs': 'Api/Good.cs', 'Bad.java': 'src/main/java/Bad.java', 'Good.java': 'src/main/java/Good.java',
  'Dockerfile.bad': 'Dockerfile', 'Dockerfile.good': 'web/Dockerfile', 'compose.bad.yml': 'docker-compose.yml', 'compose.good.yml': 'compose.yaml',
  'k8s.bad.yaml': 'deploy/pod.yaml', 'k8s.good.yaml': 'deploy/ok.yaml', 'bad.tf': 'infra/main.tf', 'good.tf': 'infra/ok.tf',
  'env.production.bad': '.env.production', 'env.production.good': 'config/.env.production', 'settings-production.bad.py': 'site/settings/production.py',
  'web.bad.config': 'Web.config', 'development.good.json': 'config/development.json',
};
const fixture = (f) => fs.readFileSync(path.join(FIXTURES, f), 'utf8');
/** The rules a fixture expects: a line "expect-next: rule" names the rule of the line after it. */
const expected = (text) => text.split('\n').flatMap((l, i) => { const m = /expect-next:\s*([\w-]+(?:\s*,\s*[\w-]+)*)/.exec(l); return m ? m[1].split(/\s*,\s*/).map((r) => `${i + 2}:${r}`) : []; });
const DAY = 86_400_000;
const uniqFiles = (list) => [...new Set(list.map((f) => f.file))];
// A made-up value, put together at run time so that no file of the repository holds it.
const FAKE = ['fk', 'Q7w9', 'Z3x8', 'R2t6', 'Lm4p'].join('');

test('every built-in rule reports the insecure fixture lines, and nothing in the safe fixtures', () => {
  const covered = new Set();
  for (const [f, as] of Object.entries(FIXTURE_PATHS)) {
    const text = fixture(f); const want = expected(text).sort(); const got = scanText(as, text).map((h) => `${h.line}:${h.rule}`).sort();
    assert.deepEqual(got, want, `${f} read as ${as}`);
    if (/good/i.test(f)) assert.equal(got.length, 0, `${f} is safe`);
    for (const w of want) covered.add(w.split(':')[1]);
  }
  for (const rule of Object.keys(RULES).filter((r) => r !== 'auth-missing')) assert.ok(covered.has(rule), `a fixture covers ${rule}`);
  // Each code rule is checked in every language it supports, by the bad fixture of that language.
  for (const lang of ['bad.js', 'bad.py', 'bad.go', 'Bad.cs', 'Bad.java']) for (const rule of ['command-concat', 'sql-concat', 'weak-password-hash', 'tls-verification-off', 'insecure-random-token', 'path-from-request']) assert.ok(expected(fixture(lang)).some((w) => w.endsWith(`:${rule}`)), `${lang} covers ${rule}`);
});

test('tests, fixtures, third-party folders and comments are not checked', (t) => {
  const dir = tempDir(t); const skipped = ['tests/bad.js', 'src/bad.test.js', 'node_modules/x/bad.js', 'vendor/bad.js', 'dist/bad.min.js', 'app/test_bad.py', 'cmd/bad_test.go', 'src/test/java/BadTest.java'];
  for (const f of skipped) { assert.deepEqual(kindsFor(f), [], f); write(dir, f, fixture('bad.js')); }
  write(dir, 'src/bad.js', fixture('bad.js'));
  const r = codeScan(dir, [...skipped, 'src/bad.js'], { idOf: securityId });
  assert.deepEqual(uniqFiles(r.sast.findings), ['src/bad.js']);
  assert.deepEqual(scanText('src/a.js', '// eval(req.body.code)\n/* exec("rm " + x) */\n'), []);
  assert.deepEqual(scanText('app/a.py', '# os.system("rm " + x)\n'), []);
});

test('finding IDs are stable across runs and when lines move, and differ for another line or file', (t) => {
  const dir = tempDir(t); const idOf = securityId;
  write(dir, 'src/bad.js', fixture('bad.js'));
  const one = codeScan(dir, ['src/bad.js'], { idOf }).sast.findings; const two = codeScan(dir, ['src/bad.js'], { idOf }).sast.findings;
  assert.ok(one.length >= 10); assert.deepEqual(one.map((f) => f.id), two.map((f) => f.id));
  assert.equal(new Set(one.map((f) => f.id)).size, one.length, 'one ID per finding');
  // Lines added above move every finding down; the IDs stay, the line numbers follow.
  write(dir, 'src/bad.js', `// a new header\n\n\n${fixture('bad.js')}`);
  const moved = codeScan(dir, ['src/bad.js'], { idOf }).sast.findings;
  assert.deepEqual(moved.map((f) => f.id), one.map((f) => f.id)); assert.deepEqual(moved.map((f) => f.line), one.map((f) => f.line + 3));
  // The same line twice is two findings; another file is another finding.
  write(dir, 'src/twice.js', 'exec("rm " + a);\nexec("rm " + a);\n'); write(dir, 'src/other.js', 'exec("rm " + a);\n');
  const twice = codeScan(dir, ['src/twice.js', 'src/other.js'], { idOf }).sast.findings;
  assert.equal(twice.length, 3); assert.equal(new Set(twice.map((f) => f.id)).size, 3);
  // Each finding names its rule, severity, CWE where one applies, file, line, evidence and remedy.
  const sql = one.find((f) => f.rule === 'sql-concat');
  assert.equal(sql.severity, 'high'); assert.equal(sql.cwe, 'CWE-89'); assert.equal(sql.kind, 'sast'); assert.match(sql.evidence, /^src\/bad\.js, line \d+: db\.query/); assert.match(sql.remediation, /parameters/);
});

test('a fake secret on a reported line is redacted from the evidence, the titles, the state and the journal', async (t) => {
  const { ctx, root } = makeProject(t, { files: {
    Dockerfile: `FROM node:20.11-alpine\nENV API_TOKEN=${FAKE}9\nUSER node\n`,
    'src/deploy.js': `exec('deploy --password=${FAKE} ' + target);\n`,
  } });
  await runScans(ctx, { kinds: ['sast', 'iac'], env: {} });
  const list = Object.values(ctx.state.security);
  assert.deepEqual(list.map((f) => f.rule).sort(), ['command-concat', 'container-secret-variable']);
  for (const f of list) { assert.doesNotMatch(JSON.stringify(f), new RegExp(FAKE)); assert.match(f.evidence, /\[redacted/); }
  const saved = []; const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else saved.push(fs.readFileSync(p, 'utf8')); } };
  walk(path.join(root, '.devpilot', 'state')); assert.ok(saved.length); assert.ok(!saved.join('\n').includes(FAKE), 'the value is nowhere in the saved state');
});

test('the scan time grows linearly: a 1 MB file of near-matches is read quickly', () => {
  const unit = 'eval(eval(new Function(exec(\'SELECT a FROM "UPDATE t SET `${ origin: \'*\' credentials: true httpOnly: false cookie readFile(req.query. Math.random token ';
  const make = (n, lines) => { const one = unit.repeat(Math.ceil(n / unit.length)).slice(0, n); return lines ? one.match(/.{1,180}/g).join('\n') : one; };
  const time = (f, text) => { const s = performance.now(); scanText(f, text); return performance.now() - s; };
  for (const f of ['src/a.js', 'app/a.py', 'cmd/a.go', 'Api/A.cs', 'src/A.java', 'infra/main.tf', 'Dockerfile', 'docker-compose.yml', 'deploy/pod.yaml', 'config/production.env']) {
    for (const lines of [false, true]) assert.ok(time(f, make(1024 * 1024, lines)) < 4000, `${f}${lines ? ' in lines' : ' as one line'}`);
  }
  // The cases that would be quadratic without care: many open blocks, and many CORS lines far apart.
  assert.ok(time('infra/main.tf', 'resource "aws_security_group_rule" "x" {\n'.repeat(30_000)) < 4000);
  assert.ok(time('src/a.js', `${"origin: '*'\n".repeat(40_000)}${'credentials: true\n'.repeat(40_000)}`) < 4000);
  // Four times the input takes roughly four times as long, not sixteen.
  const small = Math.max(5, time('src/a.js', make(256 * 1024, true))); const large = time('src/a.js', make(1024 * 1024, true));
  assert.ok(large < small * 12, `256 KB: ${small.toFixed(0)} ms, 1 MB: ${large.toFixed(0)} ms`);
});

test('a file larger than 1 MB is not read and makes the scan incomplete; a file no longer tracked is covered', (t) => {
  const dir = tempDir(t); write(dir, 'src/big.js', `${'x'.repeat(1024 * 1024 + 10)}\n`); write(dir, 'src/a.js', 'const a = 1;\n');
  const r = codeScan(dir, ['src/big.js', 'src/a.js'], { idOf: securityId });
  assert.equal(r.sast.complete, false); assert.match(r.sast.summary, /1 larger than 1 MB not read/);
  assert.equal(r.sast.covered.has('src/big.js'), false); assert.equal(r.sast.covered.has('src/a.js'), true); assert.equal(r.sast.covered.has('src/gone.js'), true);
  // Only the kinds that would have read a file are incomplete without it; lockfiles are never read.
  write(dir, 'Dockerfile', `FROM node:20\n${'# x\n'.repeat(300_000)}`); write(dir, 'pnpm-lock.yaml', `lockfileVersion: 9\n${'a: b\n'.repeat(300_000)}`); write(dir, 'package-lock.json', `{"x": "${'y'.repeat(1024 * 1024)}"}`);
  const per = codeScan(dir, ['Dockerfile', 'pnpm-lock.yaml', 'package-lock.json', 'src/a.js'], { idOf: securityId });
  assert.equal(per.iac.complete, false); assert.equal(per.sast.complete, true); assert.equal(per.config.complete, true);
});

test('the review packet lists pattern hits in the added lines only', () => {
  const hits = addedLineHits(new Map([['src/api.js', 'const q = "SELECT * FROM t WHERE id = " + id;'], ['tests/api.test.js', 'eval(x)'], ['README.md', 'eval(x)']]));
  assert.equal(hits.length, 1); assert.equal(hits[0].rule, 'sql-concat'); assert.equal(hits[0].file, 'src/api.js');
  assert.deepEqual(addedLineHits(new Map([['src/api.js', 'const q = db.query("SELECT 1 FROM t WHERE id = ?", [id]);']])), []);
});

// ---- authentication of protected operations ------------------------------------------------------------------------------

const OPENAPI = {
  openapi: '3.0.3', info: { title: 'Sample', version: '1' }, security: [{ bearer: [] }],
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  paths: {
    '/health': { get: { security: [], responses: { 200: { description: 'ok' } } } },
    '/users/{id}': { get: { responses: { 200: { description: 'ok' } } }, delete: { responses: { 204: { description: 'gone' } } } },
    '/admin/reset': { post: { responses: { 204: { description: 'done' } } } },
    '/reports': { get: { responses: { 200: { description: 'ok' } } } },
  },
};

test('auth: a protected operation whose handler has no authentication is a finding; one with middleware is not', (t) => {
  const dir = tempDir(t);
  write(dir, 'package.json', JSON.stringify({ dependencies: { express: '^4.19.0' } }));
  write(dir, 'src/app.js', [
    "const express = require('express');", 'const app = express();',
    "app.get('/health', (req, res) => res.send('ok'));",
    "app.get('/users/:id', requireAuth, (req, res) => res.json({}));",
    "app.delete('/users/:id', (req, res) => res.status(204).end());",
    "app.use('/admin', requireAdmin);",
    "app.post('/admin/reset', (req, res) => res.end());", '',
  ].join('\n'));
  const files = ['package.json', 'src/app.js'];
  const r = authFindings(dir, files, { idOf: securityId, openapi: OPENAPI, source: 'api/openapi.json' });
  assert.deepEqual(r.findings.map((f) => f.subject), ['DELETE /users/{id}']);
  const f = r.findings[0]; assert.equal(f.rule, 'auth-missing'); assert.equal(f.cwe, 'CWE-306'); assert.equal(f.file, 'src/app.js'); assert.equal(f.line, 5); assert.equal(f.severity, 'high');
  assert.equal(f.id, authFindings(dir, files, { idOf: securityId, openapi: OPENAPI }).findings[0].id, 'stable ID');
  // GET /reports has no route a static scan can see: it is not checked, and that is not a pass.
  assert.equal(r.complete, false); assert.match(r.summary, /not checked, no route found by a static scan: GET \/reports/);
  assert.equal(r.covered.has('DELETE /users/{id}'), true); assert.equal(r.covered.has('GET /reports'), false);
  // A global authentication middleware protects every route.
  write(dir, 'src/server.js', "const app = require('./app');\napp.use(passport.authenticate('jwt', { session: false }));\n");
  assert.equal(authFindings(dir, [...files, 'src/server.js'], { idOf: securityId, openapi: OPENAPI }).findings.length, 0);
});

test('auth: Python decorators and FastAPI dependencies count; without a contract or framework nothing is checked', (t) => {
  const dir = tempDir(t);
  write(dir, 'app/main.py', [
    'from fastapi import FastAPI, Depends', 'app = FastAPI()', '',
    '@app.get("/users/{id}")', 'def read_user(id: int, user=Depends(get_current_user)):', '    return {}', '',
    '@app.delete("/users/{id}")', 'def delete_user(id: int):', '    return None', '',
    '@app.post("/admin/reset")', '@requires_auth', 'def reset():', '    return None', '',
  ].join('\n'));
  const r = authFindings(dir, ['app/main.py'], { idOf: securityId, openapi: OPENAPI });
  assert.deepEqual(r.findings.map((f) => f.subject), ['DELETE /users/{id}']);
  const none = authFindings(dir, ['app/main.py'], { idOf: securityId });
  assert.equal(none.checked, false); assert.equal(none.complete, false); assert.match(none.summary, /^not checked: There is no approved api\/openapi\.json/);
  const other = tempDir(t); write(other, 'src/x.js', 'module.exports = 1;\n');
  assert.match(authFindings(other, ['src/x.js'], { idOf: securityId, openapi: OPENAPI }).summary, /not checked: no supported server framework/);
  assert.equal(authFindings(other, ['src/x.js'], { idOf: securityId, openapi: { openapi: '3.0.3', paths: { '/a': { get: {} } } } }).complete, true, 'nothing is protected, so nothing needs checking');
});

// ---- optional external tools ------------------------------------------------------------------------------------------------

const SEMGREP = { results: [{ check_id: 'local.no-eval', path: 'src/a.js', start: { line: 3 }, extra: { severity: 'ERROR', message: 'Do not use eval', lines: 'eval(input)', metadata: { cwe: ['CWE-95: Eval Injection'] } } }] };
const TRIVY = { Results: [{ Target: 'Dockerfile', Misconfigurations: [{ AVDID: 'AVD-DS-0002', Title: 'Image user should not be root', Severity: 'HIGH', Message: 'Specify a USER', Status: 'FAIL', CauseMetadata: { StartLine: 1 } }, { AVDID: 'AVD-DS-0001', Title: 'ok', Severity: 'LOW', Status: 'PASS' }] }] };
const CHECKOV = [{ check_type: 'terraform', results: { failed_checks: [{ check_id: 'CKV_AWS_20', check_name: 'S3 Bucket has an ACL defined which allows public READ access', file_path: '/infra/main.tf', file_line_range: [2, 5], severity: null }] } }];
const GITLEAKS = [{ RuleID: 'generic-api-key', Description: 'Generic API Key', File: 'config/app.env', StartLine: 4, Secret: 'REDACTED', Match: 'REDACTED' }];

test('external tools: "not run" when absent or without local rules, parsed from JSON when installed', async (t) => {
  const dir = tempDir(t);
  const absent = await runTools(dir, { which: () => null });
  assert.deepEqual(absent.tools.map((x) => `${x.tool}:${x.status}`), ['semgrep:not-run', 'trivy:not-run', 'checkov:not-run', 'gitleaks:not-run']);
  assert.equal(absent.complete, false); assert.match(absent.summary, /semgrep: not run \(not installed\)/);
  const calls = [];
  const run = async (bin, args) => {
    calls.push([path.basename(bin), args]);
    if (bin.endsWith('semgrep')) return { code: 1, stdout: JSON.stringify(SEMGREP), stderr: '' };
    if (bin.endsWith('trivy')) return { code: 0, stdout: JSON.stringify(TRIVY), stderr: '' };
    if (bin.endsWith('checkov')) return { code: 1, stdout: JSON.stringify(CHECKOV), stderr: '' };
    fs.writeFileSync(args[args.indexOf('--report-path') + 1], JSON.stringify(GITLEAKS)); return { code: 0, stdout: '', stderr: '' };
  };
  const which = (n) => `/opt/bin/${n}`;
  // Without local rules semgrep does not run: it would download them.
  const noRules = await runTools(dir, { run, which });
  assert.equal(noRules.tools[0].status, 'not-run'); assert.match(noRules.tools[0].reason, /no local rules/); assert.ok(!calls.some(([b]) => b === 'semgrep'));
  write(dir, '.semgrep.yml', 'rules: []\n'); calls.length = 0;
  const r = await runTools(dir, { run, which });
  assert.deepEqual(r.tools.map((x) => x.status), ['scanned', 'scanned', 'scanned', 'scanned']); assert.equal(r.complete, true);
  assert.deepEqual(calls.find(([b]) => b === 'semgrep')[1].slice(0, 2), ['--config', '.semgrep.yml']); assert.ok(calls.find(([b]) => b === 'semgrep')[1].includes('--metrics=off'));
  assert.ok(calls.find(([b]) => b === 'checkov')[1].includes('--skip-download')); assert.ok(calls.find(([b]) => b === 'gitleaks')[1].includes('--redact'));
  const f = toolFindings(dir, r, securityId);
  assert.deepEqual(f.findings.map((x) => `${x.tool} ${x.rule} ${x.file}:${x.line} ${x.severity}`), ['semgrep local.no-eval src/a.js:3 high', 'trivy AVD-DS-0002 Dockerfile:1 high', 'checkov CKV_AWS_20 infra/main.tf:2 unknown', 'gitleaks generic-api-key config/app.env:4 critical']);
  assert.equal(f.findings[0].cwe, 'CWE-95'); assert.equal(toolFindings(dir, r, securityId).findings[0].id, f.findings[0].id, 'stable ID');
  assert.equal(f.covered.has('semgrep:src/a.js'), true);
  // A tool that fails is reported as such, and makes the result incomplete; its earlier findings are not taken as fixed.
  const broken = await runTools(dir, { run: async () => ({ code: 2, stdout: 'not json', stderr: 'boom' }), which, only: ['trivy'] });
  assert.equal(broken.tools[0].status, 'failed'); assert.equal(broken.complete, false); assert.equal(toolFindings(dir, broken, securityId).covered.has('trivy:Dockerfile'), false);
});

// ---- policy, gate and delivery ----------------------------------------------------------------------------------------------

test('a policy that requires the new scans holds delivery until they are recorded, complete and current; delivery refreshes the built-in ones', async (t) => {
  let time = Date.parse('2026-06-01T10:00:00Z');
  const { ctx, root } = makeProject(t, { now: () => time, settings: { policy: { version: 1, security: { scans: ['sast', 'iac', 'tools'] } } }, files: { 'src/a.js': 'export const a = 1;\n' } });
  const gate = () => ctx.store.transact((d, emit) => securityGate(ctx, d, emit, { env: {} }));
  assert.deepEqual(gate().reasons.filter((r) => r.code === 'SCAN_MISSING').map((r) => r.text.match(/the (\w+) scan/)[1]).sort(), ['iac', 'sast', 'tools']);
  // The built-in scans run by themselves for the delivery gate; external tools never do.
  const g = deliveryGate(ctx, { id: 'main', target: 'main' }, { env: {} });
  assert.ok(ctx.state.meta.securityScans.sast && ctx.state.meta.securityScans.iac); assert.equal(ctx.state.meta.securityScans.tools, undefined);
  assert.deepEqual(g.reasons.map((r) => r.code), ['SCAN_MISSING']);
  // Tools that are not installed leave the tools scan incomplete, which is not a pass.
  await runScans(ctx, { kinds: ['tools'], tools: { which: () => null }, env: {} });
  assert.ok(gate().reasons.some((r) => r.code === 'SCAN_INCOMPLETE' && /tools/.test(r.text)));
  // New code makes the code scans out of date; the delivery gate runs the built-in ones again and finds the problem.
  write(root, 'src/b.js', 'exec("rm -rf " + dir);\n'); git(root, 'add', '.'); git(root, 'commit', '-qm', 'b');
  assert.ok(gate().reasons.some((r) => r.code === 'SCAN_OUTDATED' && /sast/.test(r.text)));
  time += 60_000; const again = deliveryGate(ctx, { id: 'main', target: 'main' }, { env: {} });
  assert.ok(again.reasons.some((r) => r.code === 'FINDING' && /command/.test(r.text)), JSON.stringify(again.reasons));
  assert.ok(!again.reasons.some((r) => r.code === 'SCAN_OUTDATED' && /sast/.test(r.text)));
  assert.equal(refreshScans(ctx, { env: {} }).length, 0, 'nothing is run again while the code is the same');
});

test('the policy limits an acceptance by severity, and an expired acceptance reopens the finding', async (t) => {
  let time = Date.parse('2026-06-01T10:00:00Z');
  const { ctx } = makeProject(t, { now: () => time, files: { 'src/a.js': 'exec("rm -rf " + dir);\n' }, settings: { policy: { version: 1, security: { scans: ['sast'], acceptanceDays: { high: 5 } } } } });
  await runScans(ctx, { kinds: ['sast'], env: {} });
  const id = Object.keys(ctx.state.security)[0]; const gate = () => ctx.store.transact((d, emit) => securityGate(ctx, d, emit, { env: {} }));
  assert.throws(() => ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: 'not reachable', days: 10 }, { env: {} })), /from 1 to 5, the policy's limit for high findings/);
  const a = ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: 'not reachable' }, { env: {} }));
  assert.equal(a.items.days, 5, 'the default is the limit for the severity');
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }));
  assert.equal(gate().ok, true); const f = ctx.state.security[id];
  assert.equal(f.status, 'accepted'); assert.equal(f.acceptances.length, 1); assert.equal(f.acceptances[0].days, 5);
  time += 5 * DAY + 1000;
  const g = gate(); assert.equal(g.ok, false); assert.deepEqual(g.blocking, [id]);
  assert.equal(ctx.state.security[id].status, 'open'); assert.ok(ctx.state.security[id].acceptances[0].ended, 'the history says when it ended');
});

// The code scans hold delivery only when the policy requires them (SAST below); without that they are reported, not gated.
const SAST = { policy: { version: 1, security: { scans: ['sast'] } } };

test('devpilot security assign and scan --only sast work from the command line', (t) => {
  const { root } = makeProject(t, { files: { 'src/a.js': 'exec("rm -rf " + dir);\n' }, settings: SAST });
  const env = { ...process.env }; delete env.DEVPILOT_ORG_POLICY;
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env, windowsHide: true });
  const scan = run('security', 'scan', '--only', 'sast'); assert.equal(scan.status, 1, scan.stderr); assert.match(scan.stdout, /sast: 1 finding\(s\), 1 new/); assert.match(scan.stdout, /Owner: builder/); assert.match(scan.stdout, /CWE-78/);
  const id = /(SEC-[0-9a-f]{12}) \[high\]/.exec(scan.stdout)[1];
  const assigned = run('security', 'assign', id, '--owner', 'Platform team'); assert.equal(assigned.status, 0, assigned.stderr); assert.match(assigned.stdout, /owned by Platform team/);
  assert.match(run('security').stdout, /Owner: Platform team/);
  assert.notEqual(run('security', 'assign', id).status, 0, 'an owner must be named');
  assert.notEqual(run('security', 'scan', '--only', 'nonsense').status, 0);
});

// ---- finding management: owner, fix task, independent re-review, regression test, acceptance -----------------------------

const SQL_BAD = "export const find = (db, name) => db.query(\"SELECT * FROM users WHERE name = '\" + name + \"'\");\n";
const SQL_GOOD = "export const find = (db, name) => db.query('SELECT * FROM users WHERE name = ?', [name]);\n";

test('finding lifecycle: an owner, a fix task in the plan, an independent re-review by the security reviewer and a regression test close it', async (t) => {
  const { ctx } = makeProject(t, { files: { 'src/db.js': SQL_BAD }, settings: { review: { cycles: 3 }, ...SAST } });
  start(ctx, [task('T1')]);
  await runScans(ctx, { kinds: ['sast'], env: {} });
  const [f] = Object.values(ctx.state.security);
  assert.equal(f.owner, 'builder'); assert.equal(f.ownerSource, 'default'); assert.equal(f.task, 'SEC-FIX-1');
  const it = ctx.state.items['SEC-FIX-1'];
  assert.equal(it.risk, 'high', 'a high-risk task gets the security reviewer'); assert.equal(it.security, f.id); assert.ok(it.files.includes('src/db.js')); assert.ok(it.acceptance.some((a) => /regression test/.test(a.text)));
  assert.ok(Object.values(ctx.state.approvals).some((a) => a.kind === 'scope' && a.status === 'pending'), 'the new task needs the user\'s scope approval');
  const gate = () => ctx.store.transact((d, emit) => securityGate(ctx, d, emit, { env: {} }));
  assert.match(gate().reasons.find((r) => r.finding === f.id).text, /Fix task: SEC-FIX-1/);
  await runScans(ctx, { kinds: ['sast'], env: {} }); assert.equal(Object.keys(ctx.state.items).filter((k) => k.startsWith('SEC-FIX')).length, 1, 'a second scan adds no second task');
  approveAll(ctx);
  const builder = async (a) => { if (a.item.id !== 'SEC-FIX-1') return defaults.builder(a); write(a.dir, 'src/db.js', SQL_GOOD); write(a.dir, 'tests/db.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { find } from '../src/db.js';\ntest('the name is a parameter', () => assert.ok(find));\n"); return { status: 'completed', summary: 'parameters instead of joined text' }; };
  await drive(ctx, { builder });
  const done = ctx.state.items['SEC-FIX-1']; assert.equal(done.verification, 'verified');
  const reviewers = Object.values(ctx.state.reviews).filter((r) => r.item === 'SEC-FIX-1').map((r) => ctx.state.workers[r.worker].agent);
  assert.ok(reviewers.includes('security-reviewer'), reviewers.join(', '));
  // The scan that covers the fixed code closes it, with the evidence of who re-reviewed it and which test guards it.
  await runScans(ctx, { kinds: ['sast'], env: {} });
  const closed = ctx.state.security[f.id];
  assert.equal(closed.status, 'fixed', JSON.stringify(closed.closure));
  const builderAgent = Object.values(ctx.state.workers).find((w) => w.item === 'SEC-FIX-1' && w.role === 'builder').agentId;
  assert.equal(closed.closure.reviewer, 'security-reviewer'); assert.notEqual(closed.closure.agentId, builderAgent, 'not the agent that wrote the fix');
  assert.equal(closed.closure.test, 'tests/db.test.mjs'); assert.equal(closed.closure.task, 'SEC-FIX-1');
  assert.deepEqual(closed.history.map((h) => h.event).filter((e) => /fix task|re-review|waiting/.test(e)), ['fix task added', 'no longer reported; waiting for the re-review of its fix', 'fixed after an independent re-review']);
  assert.ok(!gate().blocking.includes(f.id));
});

/** A project with a plan and one SQL finding with its fix task, and a way to write what the engine would record. */
async function managed(t) {
  const { ctx, root } = makeProject(t, { files: { 'src/db.js': SQL_BAD }, settings: SAST });
  start(ctx, [task('T1')]); await runScans(ctx, { kinds: ['sast'], env: {} });
  const id = Object.keys(ctx.state.security)[0];
  const record = ({ files = ['src/db.js', 'tests/db.test.mjs'], reviewer = 'agent-s', agent = 'security-reviewer', verdict = 'pass', sameTree = true, task: it = 'SEC-FIX-1' } = {}) => ctx.store.transact((d) => {
    Object.assign(d.items[it], { verification: 'verified', snapshot: 'S-fix', round: 0 });
    d.snapshots['S-fix'] = { id: 'S-fix', tree: 'tree-2', files }; d.snapshots['S-old'] = { id: 'S-old', tree: 'tree-1', files };
    d.workers[`W-b-${it}`] = { id: `W-b-${it}`, item: it, role: 'builder', agent: 'builder', agentId: 'agent-b' };
    d.workers[`W-s-${it}`] = { id: `W-s-${it}`, item: it, role: 'reviewer', agent, agentId: reviewer };
    d.reviews[`${it}-R3`] = { id: `${it}-R3`, item: it, round: 0, cycle: 3, worker: `W-s-${it}`, agentId: reviewer, runtime: true, snapshot: sameTree ? 'S-fix' : 'S-old', verdict };
  });
  const settle = () => ctx.store.transact((d, emit) => settleFixReviews(ctx, d, emit));
  return { ctx, root, id, record, settle };
}

test('a fixed finding with a fix task stays open until the re-review is independent, current, positive and has a regression test', async (t) => {
  const { ctx, root, id, record, settle } = await managed(t);
  const gate = () => ctx.store.transact((d, emit) => securityGate(ctx, d, emit, { env: {} }));
  write(root, 'src/db.js', SQL_GOOD); git(root, 'commit', '-qam', 'fixed by hand');
  // The scan no longer reports it, but the fix task is not verified: it waits, and still blocks.
  ctx.store.transact((d, emit) => recordScan(ctx, d, emit, 'sast', builtInScans(ctx, ['sast']).sast.result));
  assert.equal(ctx.state.security[id].status, 'fix-review'); assert.match(ctx.state.security[id].closure.problem, /SEC-FIX-1 is not verified yet/);
  const g = gate(); assert.equal(g.ok, false); assert.equal(g.reasons.find((r) => r.finding === id).code, 'FIX_REVIEW');
  const cases = [
    [{ agent: 'focused-reviewer' }, /without a review by the security reviewer/],
    [{ reviewer: 'agent-b' }, /agent that wrote the fix/],
    [{ sameTree: false }, /earlier version of the fix/],
    [{ verdict: 'changes_requested' }, /asked for changes/],
    [{ files: ['src/db.js'] }, /changed no test file, so there is no regression test/],
  ];
  for (const [c, why] of cases) { record(c); settle(); assert.equal(ctx.state.security[id].status, 'fix-review', JSON.stringify(c)); assert.match(ctx.state.security[id].closure.problem, why); }
  record(); settle();
  const f = ctx.state.security[id]; assert.equal(f.status, 'fixed'); assert.equal(f.closure.test, 'tests/db.test.mjs'); assert.equal(f.closure.reviewer, 'security-reviewer'); assert.equal(f.closure.agentId, 'agent-s');
  // It comes back in the code: open again, and the closing evidence is cleared.
  write(root, 'src/db.js', SQL_BAD); git(root, 'commit', '-qam', 'back');
  ctx.store.transact((d, emit) => recordScan(ctx, d, emit, 'sast', builtInScans(ctx, ['sast']).sast.result));
  assert.equal(ctx.state.security[id].status, 'open'); assert.equal(ctx.state.security[id].closure, null);
});

test('a fix task verified without the security re-review gets a new attempt, up to a limit', async (t) => {
  const { ctx, root, id, record } = await managed(t);
  write(root, 'src/db.js', SQL_GOOD); git(root, 'commit', '-qam', 'fixed');
  record({ agent: 'focused-reviewer' });
  await runScans(ctx, { kinds: ['sast'], env: {} });
  const f = ctx.state.security[id]; assert.equal(f.status, 'fix-review'); assert.equal(f.task, 'SEC-FIX-2'); assert.deepEqual(f.tasks, ['SEC-FIX-1', 'SEC-FIX-2']);
  assert.match(ctx.state.items['SEC-FIX-2'].title, /attempt 2/); assert.match(ctx.state.items['SEC-FIX-2'].description, /without a review by the security reviewer/);
  record({ agent: 'focused-reviewer', task: 'SEC-FIX-2' }); await runScans(ctx, { kinds: ['sast'], env: {} }); assert.equal(ctx.state.security[id].task, 'SEC-FIX-3');
  record({ agent: 'focused-reviewer', task: 'SEC-FIX-3' }); await runScans(ctx, { kinds: ['sast'], env: {} });
  assert.equal(ctx.state.items['SEC-FIX-4'], undefined, 'three attempts at most'); assert.ok(ctx.state.security[id].tasksExhausted); assert.equal(ctx.state.security[id].status, 'fix-review', 'it still blocks');
  assert.ok(ctx.store.recent(80).some((e) => e.type === 'security.task-limit'));
});

test('an expired acceptance reopens the finding and puts a fix task in the plan; an unknown finding cannot be assigned', async (t) => {
  let time = Date.parse('2026-06-01T10:00:00Z');
  const { ctx } = makeProject(t, { now: () => time, files: { 'src/db.js': SQL_BAD }, settings: SAST });
  await runScans(ctx, { kinds: ['sast'], env: {} });
  const id = Object.keys(ctx.state.security)[0]; assert.equal(ctx.state.security[id].task, undefined, 'no plan, so no fix task');
  const a = ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: 'internal tool only', days: 3 }, { env: {} }));
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }));
  const gate = () => ctx.store.transact((d, emit) => securityGate(ctx, d, emit, { env: {} }));
  assert.equal(gate().ok, true);
  start(ctx, [task('T1')]);
  time += 3 * DAY + 1000; const g = gate();
  const f = ctx.state.security[id]; assert.equal(f.status, 'open'); assert.equal(f.task, 'SEC-FIX-1'); assert.ok(ctx.state.items['SEC-FIX-1']); assert.ok(g.blocking.includes(id));
  assert.ok(f.history.some((h) => h.event === 'acceptance ended')); assert.ok(f.acceptances[0].ended);
  assert.throws(() => ctx.store.transact((d, emit) => assignFinding(ctx, d, emit, 'SEC-000000000000', 'someone')), /no security finding/);
  assert.throws(() => ctx.store.transact((d, emit) => assignFinding(ctx, d, emit, id, '')), /Name the owner/);
});
