// CI/CD generation for the project DevPilot works on, the contract drift producer and the retention of visual runs.
// Nothing here reaches a network: pipelines are only generated as text and checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir, write } from './helpers.mjs';
import { ACTIONS, generatePipelines, pipelineProblems, writePipelines } from '../src/lib/cicd.mjs';
import { contractDrift, contractProblems, routeFrameworks, scanRoutes } from '../src/lib/contract.mjs';
import { snapshotArtifact } from '../src/lib/artifacts.mjs';
import { VISUAL_RUNS_KEPT, pruneVisualRuns } from '../src/lib/retention.mjs';
import { normaliseConfig } from '../src/lib/config.mjs';

const CLI = path.resolve('bin/devpilot.mjs');
const usesOf = (yaml) => [...yaml.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
const leastPrivilege = (yaml) => {
  assert.match(yaml, /^permissions:\n {2}contents: read$/m, 'a read-only token for the whole workflow');
  assert.doesNotMatch(yaml, /secrets\./, 'no secret is referenced');
  assert.doesNotMatch(yaml, /: write\b|write-all|pull_request_target/);
  for (const u of usesOf(yaml)) assert.match(u, /^(?:actions|github)\/[\w-]+@v\d+$/, `${u} is an official action pinned to a major version`);
};

function nodeProject(t) {
  const root = tempDir(t);
  write(root, 'package.json', JSON.stringify({ name: 'leave-api', version: '1.0.0', scripts: { lint: 'eslint .', build: 'tsc -p .', 'test:integration': 'node --test it/' }, devDependencies: { typescript: '5.6.0' } }));
  write(root, 'package-lock.json', '{"lockfileVersion":3}\n'); write(root, 'tsconfig.json', '{}\n'); write(root, '.nvmrc', '20\n');
  write(root, 'src/index.mjs', 'export const a = 1;\n'); write(root, 'tests/a.test.mjs', "import test from 'node:test';\ntest('a', () => {});\n");
  return root;
}

test('a Node project gets a least-privilege GitHub workflow with only the stages it has, and the rest listed as skipped', (t) => {
  const root = nodeProject(t); const r = generatePipelines(root, { provider: 'github' }); const o = r.outputs[0];
  assert.equal(o.provider, 'github'); assert.equal(o.target, '.github/workflows/ci.yml'); assert.equal(o.proposal, false); assert.deepEqual(o.problems, []);
  leastPrivilege(o.text);
  const ids = r.plan.stages.map((s) => s.id);
  for (const id of ['install', 'typecheck', 'lint', 'build', 'unit', 'integration', 'dependencies', 'package', 'release']) assert.ok(ids.includes(id), `${id} is generated`);
  const run = (id) => r.plan.stages.find((s) => s.id === id).steps.map((s) => s.run);
  assert.deepEqual(run('install'), ['npm ci']); assert.deepEqual(run('lint'), ['npm run --silent lint']); assert.deepEqual(run('unit'), ['node --test']); assert.deepEqual(run('typecheck'), ['npx --no-install tsc --noEmit']);
  assert.match(o.text, /node-version-file: \.nvmrc/);
  // Nothing that was not found is guessed. Deployment is never generated; the release job is behind an environment.
  const skipped = Object.fromEntries(r.plan.skipped.map((s) => [s.id, s.reason]));
  assert.match(skipped.e2e, /no end-to-end/); assert.match(skipped.security, /security-events: write/); assert.match(skipped.deploy, /never generates a deployment step/);
  assert.match(o.text, /^ {2}release:\n(?: {4}.*\n)*? {4}environment: release$/m); assert.doesNotMatch(o.text, /^\s+deploy\w*:/m);
  assert.match(o.text, /proposal until this project's own CI has run it green/); assert.match(o.text, /CI passing never means a production deployment/);
  assert.ok(usesOf(o.text).includes(ACTIONS.checkout)); assert.match(o.text, /persist-credentials: false/);
  // Azure Pipelines: no token passed on, no variable group, the release as a deployment job behind an environment.
  const az = generatePipelines(root, { provider: 'azure' }).outputs[0];
  assert.equal(az.target, 'azure-pipelines.yml'); assert.deepEqual(az.problems, []); assert.doesNotMatch(az.text, /secrets\.|System\.AccessToken|^\s*-?\s*group:/m);
  assert.match(az.text, /- deployment: release\n {8}environment: release/); assert.match(az.text, /versionSpec: '20\.x'/); assert.match(az.text, /- script: npm ci/);
});

test('a Python project gets pip, ruff and pytest steps, with least privilege and no secrets', (t) => {
  const root = tempDir(t);
  write(root, 'requirements.txt', 'flask==3.0.3\n'); write(root, 'pyproject.toml', '[tool.ruff]\nline-length = 100\n'); write(root, '.python-version', '3.11.9\n');
  for (const f of ['app/__init__.py', 'app/main.py', 'app/routes.py']) write(root, f, 'x = 1\n');
  write(root, 'tests/test_main.py', 'def test_a():\n    assert True\n');
  const r = generatePipelines(root, { provider: 'github' }); const o = r.outputs[0];
  assert.deepEqual(r.plan.stack, ['Python']); assert.deepEqual(o.problems, []); leastPrivilege(o.text);
  assert.ok(usesOf(o.text).includes(ACTIONS.python)); assert.match(o.text, /python-version-file: \.python-version/);
  for (const line of ['python -m pip install -r requirements.txt', 'python -m pip install pytest', 'python -m ruff check .', 'python -m pytest -q', 'python -m pip_audit -r requirements.txt']) assert.ok(o.text.includes(`run: ${line}`), line);
  assert.ok(r.plan.skipped.some((s) => s.id === 'package') && r.plan.skipped.some((s) => s.id === 'release'), 'nothing publishable, so no release');
  const az = generatePipelines(root, { provider: 'azure' }).outputs[0]; assert.deepEqual(az.problems, []); assert.match(az.text, /UsePythonVersion@0\n {12}inputs:\n {14}versionSpec: '3\.11'/); assert.doesNotMatch(az.text, /secrets\./);
});

test('an existing workflow is never overwritten: the proposal goes beside it, with what it adds', (t) => {
  const root = nodeProject(t);
  const mine = 'name: Tests\non: [push]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@main\n      - run: npm ci\n      - run: echo ${{ secrets.TOKEN }}\n';
  write(root, '.github/workflows/tests.yml', mine);
  const r = generatePipelines(root, {}); const o = r.outputs[0];
  assert.equal(o.provider, 'github', 'the provider follows the existing pipelines'); assert.equal(o.proposal, true); assert.equal(o.target, '.devpilot/proposals/ci/github-actions.yml');
  assert.deepEqual(o.existing.files, ['.github/workflows/tests.yml']); assert.deepEqual(o.existing.covered.map((s) => s.id), ['install']);
  assert.ok(o.existing.missing.some((s) => s.id === 'lint') && o.existing.missing.some((s) => s.id === 'unit'));
  const problems = o.existing.problems.join('\n'); assert.match(problems, /no top-level read-only permissions/); assert.match(problems, /references 1 secret/); assert.match(problems, /actions\/checkout@main, which is not pinned/);
  const w = writePipelines(root, r); assert.equal(w[0].written, '.devpilot/proposals/ci/github-actions.yml');
  assert.equal(fs.readFileSync(path.join(root, '.github/workflows/tests.yml'), 'utf8'), mine, 'the existing workflow is unchanged');
  assert.equal(fs.readdirSync(path.join(root, '.github/workflows')).length, 1, 'no file was added to the workflow folder');
  assert.match(writePipelines(root, generatePipelines(root, {}))[0].why, /already holds exactly this/);
  // A proposal that differs from an earlier one gets a name of its own; the earlier one stays.
  write(root, 'package.json', JSON.stringify({ name: 'leave-api', version: '1.0.1', private: true, scripts: { lint: 'eslint .' } }));
  const again = writePipelines(root, generatePipelines(root, {}))[0]; assert.match(again.written, /^\.devpilot\/proposals\/ci\/github-actions-[0-9a-f]{8}\.yml$/);
  assert.ok(fs.existsSync(path.join(root, '.devpilot/proposals/ci/github-actions.yml')));
});

test('without a pipeline, --write creates only a new file; the command is a dry run by default', (t) => {
  const root = nodeProject(t);
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
  const dry = cli('ci', 'generate'); assert.equal(dry.status, 0, dry.stderr); assert.match(dry.stdout, /Dry run: nothing was written/); assert.match(dry.stdout, /permissions:\n {2}contents: read/);
  assert.equal(fs.existsSync(path.join(root, '.github')), false);
  const w = cli('ci', 'generate', '--write'); assert.equal(w.status, 0, w.stderr); assert.match(w.stdout, /Written: \.github\/workflows\/ci\.yml \(a new pipeline file\)/);
  const first = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'); leastPrivilege(first);
  // Run again: the workflow now exists, so it is left alone and compared with.
  const again = cli('ci', 'generate', '--write', '--json'); assert.equal(again.status, 0, again.stderr); const j = JSON.parse(again.stdout);
  assert.equal(j.outputs[0].proposal, true); assert.deepEqual(j.outputs[0].existing.missing, []); assert.equal(fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'), first);
  assert.equal(cli('ci', 'generate', '--provider', 'gitlab').status, 2, 'a usage error');
});

test('the least-privilege check finds secrets, privileged triggers, unpinned actions and deployments without an environment', () => {
  const bad = 'on: pull_request_target\npermissions: write-all\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: some/action\n      - run: echo ${{ secrets.KEY }}\n';
  const p = pipelineProblems(bad, 'github').join('\n');
  for (const re of [/references 1 secret/, /write-all/, /pull_request_target/, /some\/action, which is not pinned/, /job deploy deploys without an environment/, /no top-level read-only/]) assert.match(p, re);
  assert.deepEqual(pipelineProblems('permissions:\n  contents: read\njobs:\n  deploy:\n    environment: production\n    steps:\n      - uses: actions/checkout@v5\n', 'github'), []);
  assert.match(pipelineProblems('steps:\n  - script: echo $(System.AccessToken)\n  - checkout: self\n    persistCredentials: true\n', 'azure').join(';'), /job access token.*checkout credentials/);
});

test('the least-privilege check reads files with Windows line ends, and stays fast on text with many blank lines', () => {
  const crlf = 'permissions:\r\n  contents: read\r\njobs:\r\n  deploy:\r\n    runs-on: ubuntu-latest\r\n    steps:\r\n      - uses: some/action\r\n';
  const p = pipelineProblems(crlf, 'github').join('\n'); assert.match(p, /job deploy deploys without an environment/); assert.match(p, /some\/action, which is not pinned/); assert.doesNotMatch(p, /no top-level read-only/);
  assert.deepEqual(pipelineProblems(crlf.replace('    runs-on', '    environment: production\r\n    runs-on').replace('some/action', 'actions/checkout@v5'), 'github'), []);
  // Before, "^\\s*-?\\s*uses:" took cubic time here: 2000 blank lines took seconds, 4000 took 25.
  for (const blank of ['\n', ' \n', '\r\n', '\t\n']) for (const provider of ['github', 'azure']) {
    const started = performance.now(); const found = pipelineProblems(`${blank.repeat(20000)}uses: some/action\ngroup: secrets\n`, provider);
    assert.ok(performance.now() - started < 500, `${provider}, ${JSON.stringify(blank)}: ${Math.round(performance.now() - started)} ms`);
    assert.ok(found.some((x) => (provider === 'github' ? /some\/action/ : /variable group/).test(x)), provider);
  }
});

test('a configured command that the pipeline service would expand is left out of the steps, with the reason', (t) => {
  const root = nodeProject(t);
  const config = { tests: { discover: [], units: [
    { id: 'smoke', kind: 'test', command: ['sh', '-c', 'curl -H "x: ${{ secrets.TOKEN }}" localhost'] },
    { id: 'types', kind: 'types', command: ['node', 'check.mjs', '$(System.AccessToken)'] },
    { id: 'e2e-a', kind: 'e2e', command: ['node', 'e2e.mjs'], cwd: 'apps/${{ github.event.pull_request.title }}' },
  ] } };
  for (const provider of ['github', 'azure']) {
    const r = generatePipelines(root, { provider, config }); const o = r.outputs[0];
    assert.doesNotMatch(o.text, /secrets\.TOKEN|System\.AccessToken|pull_request\.title/, provider); assert.deepEqual(o.problems, [], provider);
    for (const id of ['smoke', 'types', 'e2e-a']) assert.ok(r.plan.notes.some((n) => n.includes(`"${id}"`) && /would expand before the shell runs it/.test(n)), `${provider} ${id}`);
    assert.match(r.plan.skipped.find((s) => s.id === 'e2e').reason, /would expand/, 'a stage left without steps says why');
    assert.ok(r.plan.stages.find((s) => s.id === 'unit').steps.length, 'the other checks are still there');
  }
});

// ---- contract drift ---------------------------------------------------------------------------------------------------

const CONTRACT = { openapi: '3.0.3', paths: { '/leave': { get: { operationId: 'API-1' }, post: { operationId: 'API-2' } }, '/leave/{leaveId}': { delete: { operationId: 'API-3' } } } };
function apiProject(t, server) {
  const root = tempDir(t);
  write(root, 'package.json', JSON.stringify({ name: 'leave', private: true, dependencies: { express: '4.21.0' } }));
  write(root, 'src/server.js', server);
  write(root, 'src/client.js', "export const load = () => axios.get('/leave/archive');\n"); // a call, not a route
  write(root, 'tests/server.test.js', "app.get('/only-in-a-test', () => {});\n");
  return root;
}
const SERVER = "import express from 'express';\nconst app = express(); const router = express.Router();\nrouter.get('/leave', list);\nrouter.route('/leave').post(create);\napp.put('/holidays', h);\napp.use('/api', router);\n";

test('the contract producer finds a missing route and a route the contract does not have, from the routes in the code', (t) => {
  const root = apiProject(t, SERVER); const files = ['package.json', 'src/server.js', 'src/client.js', 'tests/server.test.js'];
  const scan = scanRoutes(root, files); assert.deepEqual(scan.frameworks, ['Express']);
  assert.deepEqual(scan.routes.map((r) => `${r.method} ${r.path}`).sort(), ['GET /leave', 'POST /leave', 'PUT /holidays'], 'client calls and test files are not routes');
  const r = contractDrift(root, { files, openapi: CONTRACT });
  assert.equal(r.checked, true); assert.deepEqual(r.missing, ['DELETE /leave/{leaveId} (API-3)']);
  assert.deepEqual(r.drift.map((x) => x.reason), ['/holidays is not a path of the approved contract']);
  const missing = r.findings.find((f) => f.key === 'contract-missing:API-3'); assert.equal(missing.severity, 'medium'); assert.equal(missing.category, 'contract drift'); assert.match(missing.actual, /static scan of Express routes/);
  assert.ok(r.findings.some((f) => f.severity === 'high' && /Contract drift: \/holidays/.test(f.title)));
  // An unknown framework is "not checked", never a pass.
  write(root, 'package.json', JSON.stringify({ name: 'leave', private: true, dependencies: { 'some-server': '1.0.0' } }));
  const unknown = contractDrift(root, { files, openapi: CONTRACT }); assert.equal(unknown.checked, false); assert.match(unknown.reason, /not checked\. That is not a pass/);
  assert.match(contractDrift(root, { files }).reason, /no approved api\/openapi\.json/);
});

test('for a task, contract problems come from the approved contract, its own route files and the endpoints it names', (t) => {
  const root = apiProject(t, SERVER); const files = ['package.json', 'src/server.js', 'src/client.js', 'tests/server.test.js'];
  write(root, '.devpilot/docs/api/openapi.json', JSON.stringify(CONTRACT)); snapshotArtifact(root, 'api', { status: 'approved' });
  const selection = { graph: { dir: root, files: new Set(files) } };
  const d = (changed, endpoints) => ({ snapshots: { S1: { files: changed } }, items: { T1: { id: 'T1', snapshot: 'S1', endpoints } } });
  const own = contractProblems({ root }, d(['src/server.js'], ['API-3']), d(['src/server.js'], ['API-3']).items.T1, selection);
  assert.deepEqual(own.map((p) => p.key).sort(), ['contract-missing:API-3', 'contract:PUT /holidays']); assert.ok(own.every((p) => p.source === 'test' && p.responsibility === 'R5'));
  assert.match(own.find((p) => p.key === 'contract:PUT /holidays').evidence, /api\/openapi\.json of API contracts version 1/);
  // A task that changed no route file is not blamed, and one that names no endpoint gets no missing route.
  const ui = d(['src/client.js'], ['API-3']); assert.deepEqual(contractProblems({ root }, ui, ui.items.T1, selection), []);
  const plain = d(['src/server.js'], []); assert.deepEqual(contractProblems({ root }, plain, plain.items.T1, selection).map((p) => p.key), ['contract:PUT /holidays']);
});

// ---- retention --------------------------------------------------------------------------------------------------------

test('visual runs beyond the configured number are deleted; baselines, named runs and artifact folders are kept', (t) => {
  const root = tempDir(t); const base = '.devpilot/artifacts/visual-tests';
  const runs = Array.from({ length: 12 }, (_, i) => `run-2026-01-${String(i + 1).padStart(2, '0')}T10-00-00-000Z-a${i}`);
  for (const r of runs) write(root, `${base}/T1/${r}/result.json`, '{"results":[]}\n');
  write(root, `${base}/expected/v1-abc/S-1-1280.png`, 'baseline'); write(root, `${base}/expected/v1-abc/run-old/keep.txt`, 'never touched');
  write(root, `${base}/v1/S-1.png`, 'artifact'); write(root, `${base}/T1/notes/keep.txt`, 'not a run');
  const state = {
    evidence: { 'E-1': { id: 'E-1', n: 1, unit: 'visual', visual: { out: `${base}/T1/${runs[0]}` } } },
    findings: { 'F-1': { status: 'ACCEPTED_RISK', evidence: `E-9: result: ${base}/T1/${runs[1]}/result.json` }, 'F-2': { status: 'VERIFIED', evidence: `E-8: result: ${base}/T1/${runs[2]}/result.json` } },
  };
  const r = pruneVisualRuns(root, { keep: 5, state });
  assert.equal(r.kept.length, 5); assert.deepEqual(r.protected.sort(), [`${base}/T1/${runs[0]}`, `${base}/T1/${runs[1]}`]);
  assert.equal(r.deleted.length, 5); assert.ok(r.deleted.includes(`${base}/T1/${runs[2]}`), 'a run only a closed finding names can go');
  for (const keep of [`${base}/expected/v1-abc/S-1-1280.png`, `${base}/expected/v1-abc/run-old/keep.txt`, `${base}/v1/S-1.png`, `${base}/T1/notes/keep.txt`, `${base}/T1/${runs[11]}/result.json`]) assert.ok(fs.existsSync(path.join(root, keep)), keep);
  for (const gone of r.deleted) assert.equal(fs.existsSync(path.join(root, gone)), false);
  // The setting has a safe default and a lower limit.
  assert.equal(normaliseConfig({}).retention.visualRuns, VISUAL_RUNS_KEPT); assert.throws(() => normaliseConfig({ retention: { visualRuns: 0 } }), /retention/);
  assert.deepEqual(pruneVisualRuns(path.join(root, 'missing')), { kept: [], deleted: [], protected: [] });
});

// Regression: framework detection in Python files read whitespace across lines, which took seconds on long blank runs.
test('Python framework detection stays fast on files with many blank lines', (t) => {
  const dir = tempDir(t); fs.writeFileSync(path.join(dir, 'app.py'), `${'\n'.repeat(80000)}x = 1\nfrom flask import Flask\n`);
  const t0 = performance.now(); const found = routeFrameworks(dir, ['app.py']);
  assert.ok([...found].includes('Flask')); assert.ok(performance.now() - t0 < 2000, `took ${Math.round(performance.now() - t0)} ms`);
});
