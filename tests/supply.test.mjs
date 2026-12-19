import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, tempDir, write } from './helpers.mjs';
import { auditDependencies, auditText, checkLicences, findingId, fromDotnet, fromNpmAudit, fromPipAudit, inventory, licencePolicy, licenceReport, scanFindings, summarise, toCycloneDx, toSpdx, writeSbom } from '../src/lib/supply.mjs';

const sri = (s) => `sha512-${createHash('sha512').update(s).digest('base64')}`;
const LOCK = {
  name: 'fixture-app', version: '1.2.0', lockfileVersion: 3, requires: true,
  packages: {
    '': { name: 'fixture-app', version: '1.2.0', dependencies: { 'left-pad': '^1.3.0', '@scope/util': '^2.0.0' }, devDependencies: { tester: '^1.0.0' } },
    'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', integrity: sri('left-pad'), license: 'WTFPL' },
    'node_modules/@scope/util': { version: '2.1.0', license: 'MIT', dependencies: { tiny: '^1.0.0' } },
    'node_modules/@scope/util/node_modules/tiny': { version: '1.0.1' },
    'node_modules/tiny': { version: '2.0.0', license: 'GPL-3.0-only', dev: true },
    'node_modules/tester': { version: '1.0.0', dev: true, license: '(MIT OR AGPL-3.0)', dependencies: { tiny: '^2.0.0' } },
  },
};
const npmProject = (t) => { const dir = tempDir(t); write(dir, 'package.json', JSON.stringify({ name: 'fixture-app', version: '1.2.0' })); write(dir, 'package-lock.json', JSON.stringify(LOCK, null, 2)); return dir; };
const byPurl = (bom) => Object.fromEntries(bom.components.map((c) => [c.purl, c]));
const AUDIT = (title = 'Prototype pollution') => ({
  auditReportVersion: 2,
  vulnerabilities: {
    'left-pad': { name: 'left-pad', severity: 'high', isDirect: true, via: [{ source: 1234, name: 'left-pad', dependency: 'left-pad', title, url: 'https://github.com/advisories/GHSA-8xjm-2p7f-qcm9', severity: 'high', range: '<1.3.1' }], effects: [], range: '<1.3.1', nodes: ['node_modules/left-pad'], fixAvailable: { name: 'left-pad', version: '1.3.1', isSemVerMajor: false } },
    tester: { name: 'tester', severity: 'moderate', isDirect: true, via: ['tiny'], effects: [], range: '*', nodes: ['node_modules/tester'], fixAvailable: true },
    tiny: { name: 'tiny', severity: 'moderate', isDirect: false, via: [{ source: 99, name: 'tiny', dependency: 'tiny', title: 'ReDoS', url: 'https://npmjs.com/advisories/99', severity: 'moderate', range: '<3.0.0' }], effects: ['tester'], range: '<3.0.0', nodes: ['node_modules/tiny', 'node_modules/@scope/util/node_modules/tiny'], fixAvailable: false },
  },
  metadata: { vulnerabilities: { high: 1, moderate: 2, total: 3 } },
});
const fakeNpm = ['node', ['npm-cli.js']];

test('npm lockfiles become CycloneDX with package URLs, dev scope, edges and no invented licence', (t) => {
  const inv = inventory(npmProject(t)); const bom = toCycloneDx(inv, { timestamp: '2026-01-01T00:00:00.000Z', serial: '00000000-0000-4000-8000-000000000000', version: '9.9.9' });
  assert.equal(bom.bomFormat, 'CycloneDX'); assert.equal(bom.specVersion, '1.5'); assert.equal(bom.version, 1); assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.deepEqual(bom.metadata.tools, [{ name: 'devpilot', version: '9.9.9' }]); assert.equal(bom.metadata.component.name, 'fixture-app'); assert.equal(bom.metadata.component.version, '1.2.0');
  assert.deepEqual(bom.metadata.properties.find((p) => p.name === 'devpilot:git:commit'), { name: 'devpilot:git:commit', value: 'none' });
  const c = byPurl(bom);
  assert.deepEqual(Object.keys(c), ['pkg:npm/%40scope/util@2.1.0', 'pkg:npm/left-pad@1.3.0', 'pkg:npm/tester@1.0.0', 'pkg:npm/tiny@1.0.1', 'pkg:npm/tiny@2.0.0']);
  assert.equal(c['pkg:npm/%40scope/util@2.1.0'].group, '@scope'); assert.equal(c['pkg:npm/%40scope/util@2.1.0'].name, 'util');
  assert.equal(c['pkg:npm/left-pad@1.3.0'].scope, 'required'); assert.equal(c['pkg:npm/tester@1.0.0'].scope, 'optional'); assert.equal(c['pkg:npm/tiny@2.0.0'].scope, 'optional');
  assert.deepEqual(c['pkg:npm/left-pad@1.3.0'].licenses, [{ license: { id: 'WTFPL' } }]); assert.deepEqual(c['pkg:npm/tester@1.0.0'].licenses, [{ expression: '(MIT OR AGPL-3.0)' }]);
  assert.equal('licenses' in c['pkg:npm/tiny@1.0.1'], false, 'a licence the lockfile does not record stays absent');
  assert.equal(c['pkg:npm/left-pad@1.3.0'].hashes[0].alg, 'SHA-512'); assert.equal(c['pkg:npm/left-pad@1.3.0'].hashes[0].content, createHash('sha512').update('left-pad').digest('hex'));
  assert.equal(c['pkg:npm/left-pad@1.3.0'].externalReferences[0].url, LOCK.packages['node_modules/left-pad'].resolved);
  const deps = Object.fromEntries(bom.dependencies.map((d) => [d.ref, d.dependsOn]));
  assert.deepEqual(deps['project-root'], ['pkg:npm/%40scope/util@2.1.0', 'pkg:npm/left-pad@1.3.0', 'pkg:npm/tester@1.0.0']);
  assert.deepEqual(deps['pkg:npm/%40scope/util@2.1.0'], ['pkg:npm/tiny@1.0.1'], 'the nested copy is the one Node would load');
  assert.deepEqual(deps['pkg:npm/tester@1.0.0'], ['pkg:npm/tiny@2.0.0']);
  assert.match(summarise(inv)[0], /^5 components \(npm 5\), licence unknown for 1, version unknown for 0, transitive edges: yes \(npm\)$/);
});

test('the same files give the same document apart from timestamp and serial number', (t) => {
  const dir = npmProject(t); const strip = (d) => { const x = JSON.parse(JSON.stringify(d)); delete x.serialNumber; delete x.metadata.timestamp; return x; };
  assert.deepEqual(strip(toCycloneDx(inventory(dir))), strip(toCycloneDx(inventory(dir), { timestamp: '2020-01-01T00:00:00.000Z' })));
  const s = (d) => { const x = JSON.parse(JSON.stringify(d)); delete x.documentNamespace; delete x.creationInfo.created; return x; };
  assert.deepEqual(s(toSpdx(inventory(dir))), s(toSpdx(inventory(dir), { timestamp: '2020-01-01T00:00:00.000Z' })));
  const a = writeSbom(dir, { out: path.join(dir, 'a.json') }); const b = writeSbom(dir, { out: path.join(dir, 'b.json') });
  assert.deepEqual(strip(JSON.parse(fs.readFileSync(a.file, 'utf8'))), strip(JSON.parse(fs.readFileSync(b.file, 'utf8'))));
});

test('SPDX 2.3 output marks unknown values as NOASSERTION and dev dependencies as such', (t) => {
  const doc = toSpdx(inventory(npmProject(t)), { timestamp: '2026-01-01T10:20:30.456Z', serial: '11111111-1111-4111-8111-111111111111', version: '9.9.9' });
  assert.equal(doc.spdxVersion, 'SPDX-2.3'); assert.equal(doc.dataLicense, 'CC0-1.0'); assert.equal(doc.SPDXID, 'SPDXRef-DOCUMENT'); assert.equal(doc.creationInfo.created, '2026-01-01T10:20:30Z'); assert.deepEqual(doc.creationInfo.creators, ['Tool: devpilot-9.9.9']);
  assert.equal(doc.documentNamespace, 'urn:uuid:11111111-1111-4111-8111-111111111111');
  const p = Object.fromEntries(doc.packages.map((x) => [x.externalRefs?.[0].referenceLocator ?? x.SPDXID, x]));
  assert.equal(doc.packages.length, 6); assert.equal(p['pkg:npm/tiny@1.0.1'].licenseDeclared, 'NOASSERTION'); assert.equal(p['pkg:npm/tiny@2.0.0'].licenseDeclared, 'GPL-3.0-only'); assert.equal(p['pkg:npm/left-pad@1.3.0'].checksums[0].algorithm, 'SHA512');
  assert.ok(doc.relationships.some((r) => r.relationshipType === 'DEV_DEPENDENCY_OF' && r.spdxElementId === p['pkg:npm/tester@1.0.0'].SPDXID && r.relatedSpdxElement === 'SPDXRef-Root'));
  assert.ok(doc.relationships.some((r) => r.relationshipType === 'DEPENDS_ON' && r.spdxElementId === p['pkg:npm/%40scope/util@2.1.0'].SPDXID && r.relatedSpdxElement === p['pkg:npm/tiny@1.0.1'].SPDXID));
  assert.ok(doc.relationships.some((r) => r.relationshipType === 'DESCRIBES'));
});

test('Python pins and NuGet lockfiles are read, other lockfiles are named as not parsed', (t) => {
  const dir = tempDir(t);
  write(dir, 'requirements.txt', '# web\nDjango==4.2.7\nrequests[socks]==2.31.0 ; python_version >= "3.8"\nflask>=2.0\nsix==1.*\n-r other.txt\nZope.Interface==6.0 --hash=sha256:00ff\n');
  write(dir, 'svc/packages.lock.json', JSON.stringify({ version: 1, dependencies: { 'net8.0': { 'Newtonsoft.Json': { type: 'Direct', requested: '[13.0.3, )', resolved: '13.0.3', contentHash: createHash('sha512').update('n').digest('base64'), dependencies: { 'Sub.Pkg': '1.0.0' } }, 'Sub.Pkg': { type: 'Transitive', resolved: '1.0.0' }, MyLib: { type: 'Project' } } } }));
  write(dir, 'web/pnpm-lock.yaml', 'lockfileVersion: 9.0\n'); write(dir, 'old/package-lock.json', JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0' } } }));
  const inv = inventory(dir); const bom = toCycloneDx(inv); const c = byPurl(bom);
  assert.deepEqual(Object.keys(c).sort(), ['pkg:nuget/Newtonsoft.Json@13.0.3', 'pkg:nuget/Sub.Pkg@1.0.0', 'pkg:pypi/django@4.2.7', 'pkg:pypi/requests@2.31.0', 'pkg:pypi/zope-interface@6.0']);
  assert.equal(c['pkg:pypi/django@4.2.7'].licenses, undefined); assert.equal(c['pkg:pypi/django@4.2.7'].scope, undefined, 'no scope is guessed for Python');
  assert.deepEqual(bom.dependencies.find((d) => d.ref === 'pkg:nuget/Newtonsoft.Json@13.0.3').dependsOn, ['pkg:nuget/Sub.Pkg@1.0.0']);
  const req = inv.sources.find((s) => s.file === 'requirements.txt'); assert.deepEqual(req.unpinned, ['flask', 'six']); assert.deepEqual(req.skipped, ['-r other.txt']);
  assert.equal(inv.sources.find((s) => s.file === 'web/pnpm-lock.yaml').status, 'detected'); assert.equal(inv.sources.find((s) => s.file === 'old/package-lock.json').status, 'detected');
  const text = summarise(inv).join('\n'); assert.match(text, /licence unknown for 5/); assert.match(text, /Detected, not parsed: web\/pnpm-lock\.yaml, a YAML file/); assert.match(text, /2 without an exact pin left out \(flask, six\)/);
});

test('licence policy: denied licences fail, review licences and unknown ones are only listed', (t) => {
  const inv = inventory(npmProject(t));
  const plain = checkLicences(inv, licencePolicy(null)); assert.equal(plain.ok, true); assert.deepEqual(plain.policy.review, ['AGPL-3.0', 'GPL-3.0', 'SSPL-1.0']);
  assert.deepEqual(plain.review.map((x) => x.name).sort(), ['tester', 'tiny']); assert.deepEqual(plain.unknown.map((x) => `${x.name}@${x.version}`), ['tiny@1.0.1']); assert.equal(plain.allowed, 2);
  const denied = checkLicences(inv, licencePolicy({ security: { licenses: { deny: ['GPL-3.0'], review: [] } } }));
  assert.equal(denied.ok, false); assert.deepEqual(denied.denied.map((x) => x.purl), ['pkg:npm/tiny@2.0.0']); assert.equal(denied.review.length, 0);
  // With a choice of licences, one denied alternative is not a denial.
  const choice = checkLicences(inv, licencePolicy(null, { deny: 'AGPL-3.0' })); assert.equal(choice.ok, true); assert.ok(choice.review.find((x) => x.name === 'tester').note);
  assert.match(licenceReport(denied), /DENIED:\n {2}tiny@2\.0\.0: GPL-3\.0-only \(GPL-3\.0-only\)/); assert.match(licenceReport(plain), /Licence unknown \(not guessed/);
  assert.equal(checkLicences(inv, licencePolicy(null, { deny: ['GPL'] })).ok, true, 'a policy ID matches whole IDs, not parts of them');
});

test('the command line writes the SBOM for the commit and exits 1 only for a denied licence', (t) => {
  const dir = npmProject(t); git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'user.name', 'Sample Developer'); git(dir, 'config', 'user.email', 'dev@example.invalid'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'lock');
  const sha = git(dir, 'rev-parse', 'HEAD'); const run = (...a) => spawnSync(process.execPath, [path.resolve('bin/devpilot.mjs'), ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
  const s = run('sbom'); assert.equal(s.status, 0, s.stderr); assert.match(s.stdout, /5 components \(npm 5\), licence unknown for 1/); assert.match(s.stdout, /not ignored by Git/);
  const bom = JSON.parse(fs.readFileSync(path.join(dir, '.devpilot', 'reports', `sbom-${sha.slice(0, 7)}.cdx.json`), 'utf8')); assert.equal(bom.metadata.properties.find((p) => p.name === 'devpilot:git:commit').value, sha);
  const x = run('sbom', '--format', 'spdx', '--out', 'out/bom.spdx.json'); assert.equal(x.status, 0, x.stderr); assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'out/bom.spdx.json'), 'utf8')).spdxVersion, 'SPDX-2.3');
  assert.equal(run('sbom', '--format', 'xml').status, 2);
  const ok = run('licenses'); assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /2 need review, 0 denied, 1 licence unknown/);
  const bad = run('licenses', '--deny', 'GPL-3.0,SSPL-1.0'); assert.equal(bad.status, 1); assert.match(bad.stdout, /DENIED/);
  assert.match(run('help').stdout, /Security {4}sbom/);
});

test('npm audit output is normalised with stable IDs, lockfile versions and redacted secrets', async (t) => {
  const dir = npmProject(t); const token = ['gh', 'p_', 'Zq8r'.repeat(9)].join(''); const calls = [];
  const run = async (cmd, args, opts) => { calls.push({ cmd, args, cwd: opts.cwd }); return { code: 1, stdout: JSON.stringify(AUDIT(`Prototype pollution, see ${token}`)), stderr: '' }; };
  const r = await auditDependencies(dir, { run, which: () => null, npm: fakeNpm });
  assert.deepEqual(calls.map((c) => [c.cmd, c.args, c.cwd]), [['node', ['npm-cli.js', 'audit', '--json', '--package-lock-only'], path.join(dir, '.')]]);
  assert.equal(r.complete, true); assert.equal(r.findings.length, 2); assert.deepEqual(r.scans.map((s) => [s.ecosystem, s.status, s.findings]), [['npm', 'scanned', 2]]);
  const f = Object.fromEntries(r.findings.map((x) => [x.package, x]));
  assert.equal(f['left-pad'].id, findingId('npm', 'left-pad', 'GHSA-8xjm-2p7f-qcm9')); assert.equal(f['left-pad'].advisory, 'GHSA-8xjm-2p7f-qcm9'); assert.equal(f['left-pad'].version, '1.3.0'); assert.equal(f['left-pad'].severity, 'high'); assert.equal(f['left-pad'].fixAvailable, true); assert.equal(f['left-pad'].fix, 'left-pad@1.3.1');
  assert.equal(f.tiny.advisory, 'npm-99'); assert.equal(f.tiny.version, '2.0.0, 1.0.1'); assert.equal(f.tiny.severity, 'medium'); assert.equal(f.tiny.fixAvailable, false);
  assert.ok(!JSON.stringify(r).includes(token)); assert.match(f['left-pad'].title, /\[redacted/);
  const again = fromNpmAudit(AUDIT(), LOCK.packages); assert.deepEqual(again.map((x) => x.id).sort(), r.findings.map((x) => x.id).sort());
  assert.match(auditText(r), /2 finding\(s\)\./);
  const viaCtx = await scanFindings({ root: dir }, { run, which: () => null, npm: fakeNpm }); assert.deepEqual(viaCtx.findings.map((x) => x.id), r.findings.map((x) => x.id));
});

test('an unreachable advisory service, a missing tool or no lockfile is reported as not scanned, never as clean', async (t) => {
  const offline = async () => ({ code: 1, stdout: JSON.stringify({ message: 'request failed', error: { code: 'ENOTFOUND', summary: 'request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org', detail: '' } }), stderr: '' });
  const r = await auditDependencies(npmProject(t), { run: offline, which: () => null, npm: fakeNpm });
  assert.equal(r.complete, false); assert.equal(r.findings.length, 0); assert.equal(r.scans[0].status, 'unreachable'); assert.match(auditText(r), /could not reach the advisory service/); assert.match(auditText(r), /scan is incomplete/); assert.doesNotMatch(auditText(r), /No known vulnerabilities/);
  const timeout = await auditDependencies(npmProject(t), { run: async () => ({ code: null, stdout: '', stderr: '', timedOut: true }), which: () => null, npm: fakeNpm }); assert.equal(timeout.scans[0].status, 'timed-out');
  const noNpm = await auditDependencies(npmProject(t), { run: async () => assert.fail('nothing runs'), which: () => null, npm: null }); assert.equal(noNpm.scans[0].status, 'not-scanned');
  const py = tempDir(t); write(py, 'requirements.txt', 'django==4.2.7\n'); write(py, 'yarn.lock', '# yarn\n');
  const p = await auditDependencies(py, { run: async () => assert.fail('nothing runs'), which: () => null });
  assert.equal(p.complete, false); assert.deepEqual(p.scans.map((s) => [s.ecosystem, s.status]), [['pypi', 'not-scanned'], ['npm', 'not-scanned']]); assert.match(p.scans[0].reason, /pip-audit is not installed/); assert.match(p.scans[1].reason, /yarn npm audit/);
  const none = await auditDependencies(tempDir(t), { run: async () => assert.fail('nothing runs') }); assert.equal(none.complete, false); assert.match(auditText(none), /nothing was scanned\. This is not a clean result/);
  const broken = await auditDependencies(npmProject(t), { run: async () => ({ code: 1, stdout: `oops password=${'Zq8r'.repeat(4)}9x`, stderr: '' }), which: () => null, npm: fakeNpm });
  assert.equal(broken.scans[0].status, 'failed'); assert.doesNotMatch(broken.scans[0].reason, /Zq8rZq8r/);
});

test('pip-audit and dotnet reports are normalised, and the tools run only when installed', async (t) => {
  const pip = fromPipAudit({ dependencies: [{ name: 'django', version: '4.2.7', vulns: [{ id: 'PYSEC-2023-1', fix_versions: ['4.2.8'], aliases: ['CVE-2023-1'], description: 'bad' }] }, { name: 'six', version: '1.16.0', vulns: [] }] });
  assert.deepEqual(pip.map((x) => [x.package, x.version, x.advisory, x.severity, x.fixAvailable, x.fix]), [['django', '4.2.7', 'PYSEC-2023-1', 'unknown', true, '4.2.8']]); assert.equal(fromPipAudit([{ name: 'a', version: '1', vulns: [{ id: 'X', fix_versions: [] }] }])[0].fixAvailable, false);
  const net = fromDotnet({ version: 1, projects: [{ path: 'a.csproj', frameworks: [{ framework: 'net8.0', topLevelPackages: [{ id: 'Bad.Pkg', requestedVersion: '1.0.0', resolvedVersion: '1.0.0', vulnerabilities: [{ severity: 'High', advisoryurl: 'https://github.com/advisories/GHSA-8xjm-2p7f-qcm9' }] }] }] }] });
  assert.deepEqual(net.map((x) => [x.ecosystem, x.package, x.version, x.severity, x.advisory]), [['nuget', 'Bad.Pkg', '1.0.0', 'high', 'GHSA-8xjm-2p7f-qcm9']]);
  const dir = tempDir(t); write(dir, 'requirements.txt', 'django==4.2.7\n'); const calls = [];
  const r = await auditDependencies(dir, { which: (n) => (n === 'pip-audit' ? '/bin/pip-audit' : null), run: async (cmd, args) => { calls.push([cmd, ...args.slice(0, -1), fs.readFileSync(args.at(-1), 'utf8')]); return { code: 1, stdout: JSON.stringify({ dependencies: [{ name: 'django', version: '4.2.7', vulns: [{ id: 'PYSEC-2023-1', fix_versions: ['4.2.8'] }] }] }), stderr: '' }; } });
  assert.deepEqual(calls, [['/bin/pip-audit', '-f', 'json', '--progress-spinner', 'off', '--no-deps', '-r', 'django==4.2.7\n']], 'always --no-deps, on a list of the exact pins only'); assert.equal(r.complete, true); assert.equal(r.findings[0].advisory, 'PYSEC-2023-1');
});

test('pip-audit never installs or builds: unpinned and editable lines are not scanned, and dotnet runs only with --allow-build-tools (review finding 7)', async (t) => {
  const dir = tempDir(t); write(dir, 'requirements.txt', 'django==4.2.7\nflask>=2.0\n-e .\n-r other.txt\nrequests[socks]==2.31.0 ; python_version > "3.8"\n'); const calls = []; const lists = [];
  const pipRun = async (cmd, args, opts) => { calls.push([cmd, ...args]); lists.push(fs.readFileSync(args.at(-1), 'utf8')); assert.ok(!opts.cwd.startsWith(dir), 'not run in the project folder'); return { code: 0, stdout: JSON.stringify({ dependencies: [] }), stderr: '' }; };
  const r = await auditDependencies(dir, { which: (n) => (n === 'pip-audit' ? '/bin/pip-audit' : null), run: pipRun });
  assert.equal(calls.length, 1); assert.ok(calls[0].includes('--no-deps')); assert.deepEqual(lists, ['django==4.2.7\nrequests==2.31.0\n'], 'no option, include, editable or path line reaches pip-audit');
  assert.deepEqual(r.scans.map((s) => [s.ecosystem, s.status]), [['pypi', 'not-scanned'], ['pypi', 'scanned']]); assert.match(r.scans[0].reason, /^not scanned \(unpinned\): 1 requirement\(s\).*flask/); assert.equal(r.complete, false);
  assert.ok(!fs.readdirSync(dir).some((n) => /^devpilot-pip-/.test(n)), 'the temporary list is not in the project');
  const loose = tempDir(t); write(loose, 'requirements.txt', 'flask>=2.0\n');
  const only = await auditDependencies(loose, { which: () => '/bin/pip-audit', run: async () => assert.fail('nothing runs') }); assert.deepEqual(only.scans.map((s) => s.status), ['not-scanned']); assert.match(only.scans[0].reason, /not scanned \(unpinned\)/);
  const net = tempDir(t); write(net, 'svc/packages.lock.json', JSON.stringify({ version: 1, dependencies: { 'net8.0': { 'Newtonsoft.Json': { type: 'Direct', requested: '[13.0.3, )', resolved: '13.0.3' } } } }));
  const off = await auditDependencies(net, { which: (n) => (n === 'dotnet' ? '/bin/dotnet' : null), run: async () => assert.fail('dotnet is not run without the flag') });
  assert.deepEqual(off.scans.map((s) => [s.ecosystem, s.status]), [['nuget', 'not-scanned']]); assert.match(off.scans[0].reason, /MSBuild.*--allow-build-tools/); assert.equal(off.complete, false);
  const ran = []; const on = await auditDependencies(net, { allowBuildTools: true, which: (n) => (n === 'dotnet' ? '/bin/dotnet' : null), run: async (cmd, args) => { ran.push(cmd); return { code: 0, stdout: JSON.stringify({ version: 1, projects: [] }), stderr: '' }; } });
  assert.deepEqual(ran, ['/bin/dotnet']); assert.equal(on.scans[0].status, 'scanned');
  assert.match(fs.readFileSync('docs/security-scanning.md', 'utf8'), /MSBuild evaluation can run code from the project/);
});
