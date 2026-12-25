import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveAll, drive, git, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { createSimulated, simulatedPeople } from '../src/providers/simulated.mjs';
import { auditDependencies } from '../src/lib/supply.mjs';
import { readJson, sha256 } from '../src/lib/util.mjs';
import { configFile, saveConfig } from '../src/lib/config.mjs';
import { askToAcceptSecurityRisk, deliveryGate, dependencyFindings, licenceFindings, recordScan, runScans, secretFindings, securityGate, securityId } from '../src/lib/security.mjs';
import { checkLicences, inventory } from '../src/lib/supply.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { askToAcceptPolicy, gateSettings, loadPolicies } from '../src/lib/policy.mjs';

const DAY = 86_400_000;
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs');
const LOCK = { name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0', tiny: '^2.0.0' } }, 'node_modules/left-pad': { version: '1.3.0', license: 'MIT' }, 'node_modules/tiny': { version: '2.0.0', license: 'GPL-3.0-only' } } };
const AUDIT = { auditReportVersion: 2, vulnerabilities: {
  'left-pad': { name: 'left-pad', severity: 'high', via: [{ source: 1234, name: 'left-pad', title: 'Prototype pollution', url: 'https://github.com/advisories/GHSA-8xjm-2p7f-qcm9', severity: 'high', range: '<1.3.1' }], nodes: ['node_modules/left-pad'], fixAvailable: { name: 'left-pad', version: '1.3.1', isSemVerMajor: false } },
  tiny: { name: 'tiny', severity: 'low', via: [{ source: 99, name: 'tiny', title: 'Slow regular expression', url: 'https://npmjs.com/advisories/99', severity: 'low', range: '<3.0.0' }], nodes: ['node_modules/tiny'] },
}, metadata: {} };
const CLEAN = { auditReportVersion: 2, vulnerabilities: {}, metadata: {} };
const fakeAudit = (report) => ({ run: async () => ({ code: Object.keys(report.vulnerabilities).length ? 1 : 0, stdout: JSON.stringify(report), stderr: '' }), which: () => null, npm: ['node', ['npm-cli.js']] });
const LOCKFILE = { 'package-lock.json': `${JSON.stringify(LOCK, null, 2)}\n` };

/** A project with a lockfile and a clock the test moves. */
function project(t, { settings = {}, remote = false } = {}) {
  let time = Date.parse('2026-06-01T10:00:00Z');
  const p = makeProject(t, { files: LOCKFILE, remote, now: () => time, settings });
  return { ...p, later: (ms) => { time += ms; } };
}
const scanDeps = async (ctx, report) => { const r = dependencyFindings(await auditDependencies(ctx.root, fakeAudit(report))); return ctx.store.transact((d, emit) => recordScan(ctx, d, emit, 'dependencies', r)); };
const gate = (ctx) => ctx.store.transact((d, emit) => securityGate(ctx, d, emit, { env: {} }));
const highId = (ctx) => Object.values(ctx.state.security).find((f) => f.severity === 'high').id;
const accept = (ctx, id, days = 7, source = 'user-prompt') => {
  const a = ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: 'The vulnerable function is not called', days }, { env: {} }));
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source, text: `approve ${a.id}` }));
  return a;
};

test('findings get stable IDs from tool, package or rule, and location, and keep them across scans', async (t) => {
  const { ctx } = project(t);
  const first = dependencyFindings(await auditDependencies(ctx.root, fakeAudit(AUDIT))); const again = dependencyFindings(await auditDependencies(ctx.root, fakeAudit(AUDIT)));
  assert.deepEqual(first.findings.map((f) => f.id), again.findings.map((f) => f.id));
  const pad = first.findings.find((f) => f.subject.startsWith('left-pad'));
  assert.equal(pad.id, securityId('npm audit', 'left-pad\0GHSA-8xjm-2p7f-qcm9', 'npm')); assert.equal(pad.severity, 'high');
  assert.match(pad.evidence, /GHSA-8xjm-2p7f-qcm9/); assert.match(pad.remediation, /left-pad@1\.3\.1/);
  assert.notEqual(securityId('npm audit', 'left-pad\0GHSA-8xjm-2p7f-qcm9', 'pypi'), pad.id, 'another location is another finding');
});

test('a high finding holds the gate, a low one does not, and a pending acceptance is not a fix', async (t) => {
  const { ctx } = project(t);
  await scanDeps(ctx, AUDIT);
  const g = gate(ctx); assert.equal(g.ok, false); const id = highId(ctx);
  assert.deepEqual(g.blocking, [id], 'only the high finding blocks at the default limit (medium)');
  assert.match(g.reasons[0].text, /\[high\] left-pad/); assert.match(g.reasons[0].remedy, /1\.3\.1/);
  ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: 'later', days: 3 }, { env: {} }));
  const pending = gate(ctx); assert.equal(pending.ok, false); assert.match(pending.reasons[0].text, /not answered yet, which is not a fix/);
});

test('an accepted finding passes until its acceptance expires, then blocks again', async (t) => {
  const { ctx, later } = project(t);
  await scanDeps(ctx, AUDIT); const id = highId(ctx);
  const a = accept(ctx, id, 7);
  assert.equal(gate(ctx).ok, true);
  const f = ctx.state.security[id]; assert.equal(f.status, 'accepted'); assert.equal(f.acceptance.approval, a.id); assert.equal(f.acceptance.by, 'user');
  assert.equal(f.acceptance.until, new Date(Date.parse('2026-06-01T10:00:00Z') + 7 * DAY).toISOString());
  assert.ok(ctx.store.recent(20).some((e) => e.type === 'security.accepted'), 'the acceptance is in the journal');
  // A re-scan that still reports it keeps the acceptance.
  await scanDeps(ctx, AUDIT); assert.equal(ctx.state.security[id].status, 'accepted'); assert.equal(gate(ctx).ok, true);
  later(7 * DAY + 1000);
  const g = gate(ctx); assert.equal(g.ok, false); assert.deepEqual(g.blocking, [id]);
  assert.equal(ctx.state.security[id].status, 'open'); assert.ok(ctx.state.security[id].history.some((h) => h.event === 'acceptance ended'));
  assert.ok(ctx.store.recent(20).some((e) => e.type === 'security.acceptance-expired'));
});

test('an acceptance from an agent is refused, and one outside the policy is not asked', async (t) => {
  const { ctx } = project(t, { settings: { policy: { version: 1, security: { maxAcceptanceDays: 10 } } } });
  await scanDeps(ctx, AUDIT); const id = highId(ctx);
  const a = ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: 'agent says it is fine', days: 5 }, { env: {} }));
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'agent', text: `approve ${a.id}` })), /Only the user/);
  // An approval written into the state without the user's answer is refused when it would be applied.
  ctx.store.transact((d) => { Object.assign(d.approvals[a.id], { status: 'approved', closedAt: new Date(ctx.now()).toISOString(), evidence: { source: 'engine' } }); });
  const g = gate(ctx); assert.equal(g.ok, false); assert.equal(ctx.state.security[id].status, 'open'); assert.match(ctx.state.approvals[a.id].problem, /not given by the user/);
  assert.ok(ctx.store.recent(20).some((e) => e.type === 'security.acceptance-refused'));
  assert.throws(() => ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: 'long', days: 30 }, { env: {} })), /from 1 to 10/);
  assert.throws(() => ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: '' }, { env: {} })), /--reason/);
  const strict = project(t, { settings: { policy: { version: 1, security: { allowRiskAcceptance: false } } } }); await scanDeps(strict.ctx, AUDIT);
  assert.throws(() => strict.ctx.store.transact((d, emit) => askToAcceptSecurityRisk(strict.ctx, d, emit, highId(strict.ctx), { reason: 'x', days: 1 }, { env: {} })), /does not allow accepting/);
  // Accepted earlier, then the policy forbids it: the acceptance no longer counts.
  const before = project(t); await scanDeps(before.ctx, AUDIT); accept(before.ctx, highId(before.ctx)); assert.equal(gate(before.ctx).ok, true);
  const raw = readJson(configFile(before.root)); raw.policy = { version: 1, security: { allowRiskAcceptance: false } }; saveConfig(before.root, raw);
  const g2 = gate(before.ctx); assert.equal(g2.ok, false); assert.deepEqual(g2.blocking, [highId(before.ctx)]);
  assert.equal(gateSettings({ security: { allowRiskAcceptance: false } }).allowRiskAcceptance, false);
});

test('a fixed finding no longer blocks, but only a scan that covered it counts as the fix', async (t) => {
  const { ctx } = project(t);
  await scanDeps(ctx, AUDIT); const id = highId(ctx); assert.equal(gate(ctx).ok, false);
  // The audit could not run: nothing is taken as fixed.
  const offline = dependencyFindings(await auditDependencies(ctx.root, { run: async () => ({ code: 1, stdout: '', stderr: 'getaddrinfo ENOTFOUND registry' }), which: () => null, npm: ['node', ['npm-cli.js']] }));
  ctx.store.transact((d, emit) => recordScan(ctx, d, emit, 'dependencies', offline)); assert.equal(ctx.state.security[id].status, 'open'); assert.equal(gate(ctx).ok, false);
  await scanDeps(ctx, CLEAN);
  const f = ctx.state.security[id]; assert.equal(f.status, 'fixed'); assert.match(f.fixEvidence, /no longer reports it/); assert.equal(gate(ctx).ok, true);
  assert.ok(ctx.store.recent(30).some((e) => e.type === 'security.fixed'));
  // It comes back: open again, and an earlier acceptance does not carry over.
  await scanDeps(ctx, AUDIT); assert.equal(ctx.state.security[id].status, 'open'); assert.equal(ctx.state.security[id].acceptance, null); assert.equal(gate(ctx).ok, false);
});

test('denied licences and secrets are findings that always block, and required scans must be recorded and current', async (t) => {
  const { ctx, root } = project(t, { settings: { policy: { version: 1, security: { scans: ['dependencies', 'licences', 'secrets'], maxAllowedSeverity: 'high', licenses: { deny: ['GPL-3.0'] } } } } });
  // "high" is weaker than the built-in limit (medium), so the user approves it first.
  assert.ok(gate(ctx).reasons.some((r) => r.code === 'WEAKER_THAN_DEFAULTS'));
  const weaker = ctx.store.transact((d, emit) => askToAcceptPolicy(ctx, d, emit, loadPolicies({ config: ctx.config, env: {} })));
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, weaker.id, 'approved', { source: 'user-prompt', text: `approve ${weaker.id}` }));
  const missing = gate(ctx); assert.ok(!missing.reasons.some((r) => r.code === 'WEAKER_THAN_DEFAULTS')); assert.deepEqual(missing.reasons.filter((r) => r.code === 'SCAN_MISSING').map((r) => r.text.match(/the (\w+) scan/)[1]).sort(), ['dependencies', 'licences', 'secrets']);
  // A made-up cloud key, assembled at run time so that this file itself holds none.
  write(root, 'config/keys.txt', `key = ${['AK', 'IA'].join('')}Q2W4E6R8T1Y3U5I7\n`); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'keys');
  await runScans(ctx, { kinds: ['dependencies', 'licences', 'secrets'], audit: fakeAudit(CLEAN), env: {} });
  const g = gate(ctx); const kinds = g.blocking.map((id) => ctx.state.security[id].kind).sort();
  assert.deepEqual(kinds, ['licences', 'secrets'], JSON.stringify(g.reasons));
  const secret = Object.values(ctx.state.security).find((f) => f.kind === 'secrets'); assert.equal(secret.severity, 'critical'); assert.match(secret.evidence, /config\/keys\.txt, line 1/); assert.doesNotMatch(JSON.stringify(ctx.state.security), /Q2W4E6R8T1Y3U5I7/);
  const licence = Object.values(ctx.state.security).find((f) => f.kind === 'licences'); assert.match(licence.title, /tiny has a denied licence/);
  // Even at the highest allowed limit a critical finding blocks.
  assert.equal(gate(ctx).ok, false);
  // The lockfile changes: the dependency and licence scans are out of date.
  write(root, 'package-lock.json', JSON.stringify({ ...LOCK, packages: { ...LOCK.packages, 'node_modules/tiny': { version: '3.0.0', license: 'MIT' } } }, null, 2)); git(root, 'commit', '-qam', 'tiny 3');
  assert.ok(gate(ctx).reasons.some((r) => r.code === 'SCAN_OUTDATED'));
  write(root, 'config/keys.txt', 'key = read from the environment\n'); git(root, 'commit', '-qam', 'no key');
  await runScans(ctx, { kinds: ['dependencies', 'licences', 'secrets'], audit: fakeAudit(CLEAN), env: {} });
  const clean = gate(ctx); assert.ok(clean.ok, JSON.stringify(clean.reasons)); assert.equal(secret.id, Object.values(ctx.state.security).find((f) => f.kind === 'secrets').id);
  assert.ok(Object.values(ctx.state.security).every((f) => f.status === 'fixed'));
});

test('the licence and secret IDs stay the same when the scan is repeated', (t) => {
  const dir = tempDir(t); write(dir, 'package-lock.json', JSON.stringify(LOCK));
  const inv = inventory(dir); const one = licenceFindings(checkLicences(inv, { deny: ['GPL-3.0'], review: [] }), inv); const two = licenceFindings(checkLicences(inventory(dir), { deny: ['GPL-3.0'], review: [] }), inv);
  assert.equal(one.findings.length, 1); assert.equal(one.findings[0].id, two.findings[0].id);
  const { ctx, root } = makeProject(t, { files: { 'a.env': `API_TOKEN=${'x7Rk2'.repeat(4)}Zq9\n` } });
  const s1 = secretFindings(root, ctx.git); write(root, 'other.txt', 'more\n'); const s2 = secretFindings(root, ctx.git);
  assert.equal(s1.findings.length, 1); assert.equal(s1.findings[0].id, s2.findings[0].id);
});

test('delivery waits while a high finding is unresolved, and goes ahead once the user accepted it', async (t) => {
  let time = Date.parse('2026-06-01T10:00:00Z');
  const settings = { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 } };
  const { ctx } = makeProject(t, { remote: true, branch: 'feature', files: LOCKFILE, settings, now: () => time });
  const people = simulatedPeople(ctx.config.delivery, { git: ctx.git, root: ctx.root }); createSimulated(ctx.config.delivery, { git: ctx.git, root: ctx.root });
  await scanDeps(ctx, AUDIT); const id = highId(ctx);
  start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(people.list().length, 0, 'nothing was delivered');
  const held = Object.values(ctx.state.blockers).find((b) => b.status === 'open' && b.securityGate);
  assert.ok(held, JSON.stringify(Object.values(ctx.state.blockers).map((b) => b.title))); assert.match(held.title, /held by the security policy/); assert.match(held.evidence, new RegExp(id)); assert.match(held.evidence, /Remedy:/);
  accept(ctx, id, 14); approveAll(ctx); time += 60_000;
  await drive(ctx);
  assert.equal(people.list().length, 1, 'delivered after the acceptance'); assert.match(people.list()[0].body, new RegExp(`Accepted security risks[\\s\\S]*${id}`));
  assert.equal(ctx.state.blockers[held.id].status, 'resolved');
});

test('devpilot security shows the findings with evidence and remedy, and exits 1 while delivery is held', async (t) => {
  const { ctx, root } = project(t);
  await scanDeps(ctx, AUDIT); const id = highId(ctx);
  const env = { ...process.env }; delete env.DEVPILOT_ORG_POLICY;
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env, windowsHide: true });
  const held = run('security'); assert.equal(held.status, 1, held.stderr); assert.match(held.stdout, new RegExp(`${id} \\[high\\]`)); assert.match(held.stdout, /Evidence: .*GHSA-8xjm-2p7f-qcm9/); assert.match(held.stdout, /Delivery gate: HOLDS delivery/);
  const asked = run('security', 'accept', id, '--reason', 'not reachable from our code', '--days', '5'); assert.equal(asked.status, 0, asked.stderr); assert.match(asked.stdout, /Waiting for the user: A-\d+.*still blocks delivery/);
  assert.equal(run('security').status, 1, 'an unanswered acceptance changes nothing');
  const shown = run('show', id); assert.equal(shown.status, 0, shown.stderr); assert.equal(JSON.parse(shown.stdout).id, id);
});

test('a secret finding is bound to a keyed fingerprint of the value: another secret in the same place blocks again', (t) => {
  const { root, ctx } = makeProject(t);
  const tok = () => `ghp_${randomBytes(18).toString('hex')}`; const commit = (text) => { write(root, 'conf.txt', text); git(root, 'add', 'conf.txt'); git(root, 'commit', '-qm', 'conf'); };
  const scan = () => ctx.store.transact((d, emit) => recordScan(ctx, d, emit, 'secrets', secretFindings(root, ctx.git)));
  const first = tok(); commit(`token = "${first}"\n`); scan();
  const [f] = Object.values(ctx.state.security); accept(ctx, f.id, 30); assert.equal(gate(ctx).ok, true);
  // The same secret on another line is the same finding, still accepted.
  commit(`# settings\ntoken = "${first}"\n`); scan(); assert.deepEqual(Object.keys(ctx.state.security), [f.id]); assert.equal(gate(ctx).ok, true);
  // Another value in the same place is a new finding: the acceptance of the old one does not carry over.
  const second = tok(); commit(`# settings\ntoken = "${second}"\n`); scan();
  const fresh = Object.keys(ctx.state.security).find((id) => id !== f.id); assert.ok(fresh, 'a new finding');
  const g = gate(ctx); assert.equal(g.ok, false); assert.deepEqual(g.blocking, [fresh]);
  assert.equal(ctx.state.security[f.id].status, 'fixed'); assert.equal(ctx.state.security[fresh].status, 'open');
  // Neither the values nor their plain hashes are kept anywhere in the saved state or the journal.
  const saved = []; const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else saved.push(fs.readFileSync(p, 'utf8')); } };
  walk(path.join(root, '.devpilot', 'state')); const all = saved.join('\n');
  for (const v of [first, second]) { assert.ok(!all.includes(v)); assert.ok(!all.includes(sha256(v))); assert.ok(!all.includes(sha256(v).slice(0, 16))); }
  // The key is the project's own: the same value in another project has another ID.
  const other = makeProject(t); write(other.root, 'conf.txt', `token = "${second}"\n`); git(other.root, 'add', 'conf.txt'); git(other.root, 'commit', '-qm', 'conf');
  assert.notEqual(secretFindings(other.root, other.ctx.git).findings[0].id, fresh);
});

// Regression: two routes to one branch share one gate blocker. It is resolved when the gate passes for either route.
test('a gate blocker shared by two routes to one branch is resolved when the gate passes for the other route', async (t) => {
  const { ctx } = project(t);
  await scanDeps(ctx, AUDIT);
  assert.equal(deliveryGate(ctx, { id: 'a', target: 'main' }, { env: {} }).ok, false);
  assert.equal(deliveryGate(ctx, { id: 'b', target: 'main' }, { env: {} }).ok, false);
  const open = () => Object.values(ctx.state.blockers).filter((b) => b.securityGate && !['resolved', 'closed'].includes(b.status));
  assert.equal(open().length, 1, 'one blocker for the branch'); assert.equal(open()[0].route, 'b', 'the route that wrote it last');
  await scanDeps(ctx, CLEAN);
  assert.equal(deliveryGate(ctx, { id: 'a', target: 'main' }, { env: {} }).ok, true);
  assert.equal(open().length, 0, 'resolved by route a, although route b wrote it');
});
