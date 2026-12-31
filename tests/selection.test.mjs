// Test selection: which checks a change needs, and when a result can be trusted.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir, write } from './helpers.mjs';
import { ImpactGraph } from '../src/lib/impact.mjs';
import { countTests, execute, listUnits, selectChecks } from '../src/lib/testing.mjs';
import { execSync } from 'node:child_process';
import { Git } from '../src/lib/git.mjs';
const gitAt = (dir) => new Git(dir);
import { normaliseConfig } from '../src/lib/config.mjs';

const T = "import test from 'node:test';\n";
/** The closure of one test in a project made of `files`: [files, uncertain]. */
function closure(t, files, unit = {}) {
  const dir = tempDir(t); for (const [f, s] of Object.entries(files)) write(dir, f, s);
  const file = unit.file ?? Object.keys(files).find((f) => /(\.test\.|\/test_)/.test(f));
  const c = new ImpactGraph(dir, Object.keys(files), {}).closure({ id: file, file, command: ['node', '--test', file], ...unit });
  return { files: [...c.files], uncertain: c.uncertain };
}
const uses = (t, files, want, unit) => { const c = closure(t, files, unit); for (const f of [].concat(want)) assert.ok(c.files.includes(f), `${f} belongs to the check (${c.uncertain ?? 'certain'})`); return c; };
const doubts = (t, files, unit) => { const c = closure(t, files, unit); assert.ok(c.uncertain, 'the analysis says that it is not sure'); return c; };

test('files named through path parts, templates and names with spaces belong to the check', (t) => {
  uses(t, { 'tests/a.test.mjs': `${T}import path from 'node:path';\nfs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'a.json'));`, 'tests/fixtures/a.json': '{}' }, 'tests/fixtures/a.json');
  uses(t, { 'tests/a.test.mjs': `${T}for (const n of ['a']) fs.readFileSync(\`tests/fixtures/\${n}.json\`);`, 'tests/fixtures/a.json': '{}', 'tests/fixtures/b.json': '{}' }, ['tests/fixtures/a.json', 'tests/fixtures/b.json']);
  uses(t, { 'tests/a.test.mjs': `${T}fs.readFileSync('tests/fixtures/my file.json');`, 'tests/fixtures/my file.json': '{}' }, 'tests/fixtures/my file.json');
  uses(t, { 'tests/test_a.py': "from pathlib import Path\nD = (Path(__file__).parent / 'fixtures' / 'a.json').read_text()", 'tests/fixtures/a.json': '{}' }, 'tests/fixtures/a.json', { command: ['python', '-m', 'pytest'] });
  uses(t, { 'tests/a.test.mjs': `${T}fs.readdirSync('templates');`, 'templates/x.txt': '' }, 'templates/x.txt');
  uses(t, { 'tests/a.test.mjs': `${T}fs.readFileSync('web/index.html');`, 'web/index.html': '<script src="app.js"></script>', 'web/app.js': '' }, 'web/app.js');
});

test('modules loaded by a computed name make the check depend on everything', (t) => {
  doubts(t, { 'tests/a.test.mjs': `${T}import { load } from '../src/i.mjs';`, 'src/i.mjs': 'export const load = async (lang) => {\n  const m = await import(\n    lang + ".mjs"\n  );\n};\n' });
  doubts(t, { 'tests/a.test.js': "require('../src/cfg');", 'src/cfg.js': "module.exports = require('./env' + (process.env.X ? '.prod' : '.dev'));", 'src/env.js': '' });
  doubts(t, { 'tests/a.test.mjs': `${T}import { createRequire } from 'node:module'; const req = createRequire(import.meta.url); req('../src/c');`, 'src/c.js': '' });
  doubts(t, { 'tests/a.test.mjs': `${T}import { l } from '../src/i.mjs';`, 'src/i.mjs': "const clean = (s) => s.replace(/\\/*$/, '');\nexport const l = (n) => import(clean(n));\n" });
  doubts(t, { 'tests/test_a.py': "from importlib import import_module\nm = import_module('app.' + 'x')", 'app/x.py': '' }, { command: ['python'] });
  // A template with fixed parts is a pattern: the files it can mean are known.
  uses(t, { 'tests/a.test.mjs': `${T}const m = await import(\`../src/locales/\${lang}.mjs\`);`, 'src/locales/en.mjs': '' }, 'src/locales/en.mjs');
  // An import written inside a string is text, for example a file that the test creates.
  const c = closure(t, { 'tests/a.test.mjs': `${T}fs.writeFileSync('x.mjs', "import { a } from './missing.mjs';");` }); assert.equal(c.uncertain, null);
});

test('imports resolve through the nearest settings, the project before built-in names, and runner settings count', (t) => {
  const two = { 'apps/a/tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["./src/*"]}}}', 'apps/b/tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["./src/*"]}}}', 'apps/a/src/util.ts': '', 'apps/b/src/util.ts': '', 'apps/b/src/x.test.ts': "import { u } from '@/util';" };
  const c = uses(t, two, 'apps/b/src/util.ts'); assert.ok(!c.files.includes('apps/a/src/util.ts'));
  uses(t, { 'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}', 'src/constants/routes.ts': '', 'src/x.test.ts': "import { R } from 'constants/routes';" }, 'src/constants/routes.ts');
  uses(t, { 'package.json': '{"name":"x","imports":{"#db":{"browser":"./src/db-b.js","default":"./src/db.js"}}}', 'tests/a.test.mjs': `${T}import '#db';`, 'src/db.js': '', 'src/db-b.js': '' }, ['src/db.js', 'src/db-b.js']);
  uses(t, { 'tests/a.test.ts': "import { 'a b' as x } from '../src/s';", 'src/s.ts': '' }, 'src/s.ts');
  uses(t, { 'vitest.config.ts': "export default { test: { setupFiles: ['./tests/setup.ts'] } }", 'tests/setup.ts': '', 'tests/a.test.ts': "import '../src/a';", 'src/a.ts': '' }, ['vitest.config.ts', 'tests/setup.ts']);
  uses(t, { 'tests/setup.mjs': '', 'tests/a.test.mjs': T }, 'tests/setup.mjs', { command: ['node', '--import', './tests/setup.mjs', '--test', 'tests/a.test.mjs'] });
  uses(t, { 'services/api/src/api/main.py': 'x = 1', 'services/api/src/api/__init__.py': '', 'services/api/tests/test_main.py': 'from api.main import x' }, 'services/api/src/api/main.py', { command: ['python'] });
  doubts(t, { 'tests/test_a.py': 'import os; import app.y', 'app/z.py': '' }, { command: ['python'] });
  doubts(t, { 'e2e/login.spec.ts': "test('a', async ({ page }) => { await page.goto('/login'); });", 'src/login.ts': '' }, { file: 'e2e/login.spec.ts', kind: 'e2e' });
  // A whole-package check covers the project's own packages that it needs.
  const dir = tempDir(t); const files = { 'packages/app/package.json': '{"name":"app","dependencies":{"lib":"1"}}', 'packages/app/i.js': '', 'packages/lib/package.json': '{"name":"lib"}', 'packages/lib/index.js': '' }; for (const [f, s] of Object.entries(files)) write(dir, f, s);
  assert.ok(new ImpactGraph(dir, Object.keys(files), {}).closure({ id: 'app', cwd: 'packages/app', inputs: ['packages/app/**'], command: ['npm', 'test'] }).files.has('packages/lib/index.js'));
});

test('a result says what really ran', async (t) => {
  assert.deepEqual(countTests('s    [100%]\n1 skipped in 0.01s'), { passed: 0, failed: 0, skipped: 1 });
  assert.deepEqual(countTests('running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured'), { passed: 0, failed: 0, skipped: 0 });
  assert.deepEqual(countTests('?   \texample.com/x\t[no test files]'), { passed: 0, failed: 0, skipped: 0 });
  assert.deepEqual(countTests('No test is available in x.dll.'), { passed: 0, failed: 0, skipped: 0 });
  assert.deepEqual(countTests('Passed!  - Failed:     0, Passed:     3, Skipped:     0, Total:     3\nPassed!  - Failed:     0, Passed:     2, Skipped:     1, Total:     3'), { passed: 5, failed: 0, skipped: 1 });
  const dir = tempDir(t); write(dir, 'app/[id]/p.test.mjs', `${T}test('real', () => { throw new Error('x'); });\n`); write(dir, 'app/i/p.test.mjs', `${T}test('other', () => {});\n`); write(dir, 'tests/empty.test.mjs', '// later\n'); write(dir, 'tests/plain.test.mjs', "import assert from 'node:assert'; assert.equal(1, 1);\n");
  const units = listUnits(normaliseConfig({ tests: { discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } }), ['app/[id]/p.test.mjs', 'tests/empty.test.mjs', 'tests/plain.test.mjs']);
  const status = {}; for (const u of units) status[u.file] = (await execute(u, dir)).status;
  assert.deepEqual(status, { 'app/[id]/p.test.mjs': 'FAILED', 'tests/empty.test.mjs': 'NOT_RUN', 'tests/plain.test.mjs': 'PASSED' });
});

test('a line that only looks like the totals does not count, and secrets of the environment are not kept', async (t) => {
  assert.deepEqual(countTests('# pass 5\n# fail 0\n# tests 1\n# pass 0\n# fail 0\n# skipped 1\n'), { passed: 0, failed: 0, skipped: 1 });
  assert.deepEqual(countTests('Tests: 9 passed, 9 total\nTests:       1 skipped, 1 total\n'), { passed: 0, failed: 0, skipped: 1 });
  assert.deepEqual(countTests('4 passed in 0.1s\n1 skipped in 0.02s\n'), { passed: 0, failed: 0, skipped: 1 });
  const dir = tempDir(t); write(dir, 'fake.test.mjs', `${T}test('real', { skip: true }, () => {});\nconsole.log('# pass 5'); for (const k of ['DEVPILOT_SAMPLE_TOKEN', 'SAMPLE_EXT_PAT', 'SYSTEM_ACCESSTOKEN', 'PWD', 'DEVPILOT_SAMPLE_PATH']) console.log(process.env[k]);\n`);
  const env = { DEVPILOT_SAMPLE_TOKEN: 'sample-value-only-1234', SAMPLE_EXT_PAT: 'sample-token-value-5678', SYSTEM_ACCESSTOKEN: 'sample-token-value-4321', PWD: 'sample-data-only-11', DEVPILOT_SAMPLE_PATH: 'sample-path-value-90' };
  for (const [k, v] of Object.entries(env)) { const old = process.env[k]; process.env[k] = v; t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; }); }
  const r = await execute({ id: 'fake', file: 'fake.test.mjs', command: ['node', '--test', 'fake.test.mjs'], cwd: '.', timeoutSeconds: 30 }, dir);
  assert.equal(r.status, 'SKIPPED', r.output); assert.doesNotMatch(r.output, /sample-value-only-1234/); assert.match(r.output, /\[redacted DEVPILOT_SAMPLE_TOKEN\]/);
  assert.doesNotMatch(r.output, /sample-token-value-5678/); assert.doesNotMatch(r.output, /sample-token-value-4321/); assert.match(r.output, /sample-data-only-11/); assert.match(r.output, /sample-path-value-90/);
});

test('the time limit holds when a check leaves a process behind', async (t) => {
  const dir = tempDir(t); write(dir, 't.mjs', "import { spawn } from 'node:child_process';\nspawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true }).unref(); setTimeout(() => process.exit(0), 200);\n");
  const started = Date.now(); const r = await execute({ id: 't', command: ['node', 't.mjs'], cwd: '.', timeoutSeconds: 10 }, dir);
  assert.ok(Date.now() - started < 9000, `returned after ${Date.now() - started} ms`); assert.equal(r.status, 'PASSED'); assert.match(r.note, /left a process running/);
});

test('a result is not kept for content that changed while the check ran', async (t) => {
  const { makeProject } = await import('./helpers.mjs'); const { selectChecks, runChecks } = await import('../src/lib/testing.mjs');
  const { root, ctx } = makeProject(t, { settings: { tests: { discover: [{ pattern: 'tests/**/*.test.mjs', command: ['node', '--test', '{file}'] }] } }, files: { 'tests/v.test.mjs': `${T}import assert from 'node:assert'; import { v } from '../src/v.mjs'; test('v', () => assert.equal(v, 1));\n`, 'src/v.mjs': 'export const v = 2;\n' } });
  const selection = selectChecks(ctx, { dir: root, changed: ['src/v.mjs'] }); write(root, 'src/v.mjs', 'export const v = 1;\n'); // another task changes the shared folder
  const [r] = await runChecks(ctx, { dir: root, selection }); assert.equal(r.status, 'CHANGED');
  write(root, 'src/v.mjs', 'export const v = 2;\n'); const again = selectChecks(ctx, { dir: root, changed: ['src/v.mjs'] }); assert.equal(again.selected.find((s) => s.unit.id === 'tests/v.test.mjs').action, 'run');
  assert.equal((await runChecks(ctx, { dir: root, selection: again })).find((x) => x.unit === 'tests/v.test.mjs').status, 'FAILED');
});

test('commands in strings, names kept in constants and runner settings in JSON belong to the check', (t) => {
  uses(t, { 'tests/a.test.mjs': `${T}import { execSync } from 'node:child_process';\nexecSync('node bin/cli.mjs --help');`, 'bin/cli.mjs': '' }, 'bin/cli.mjs');
  uses(t, { 'tests/a.test.mjs': `${T}const CMD = 'node bin/cli.mjs';\nexecSync(CMD);`, 'bin/cli.mjs': '' }, 'bin/cli.mjs');
  uses(t, { 'tests/a.test.mjs': `${T}const DIR = 'fixtures';\nfs.readdirSync(path.join(import.meta.dirname, DIR));`, 'tests/fixtures/a.json': '{}' }, 'tests/fixtures/a.json');
  uses(t, { 'tests/a.test.mjs': T, 'jest.config.json': '{ "setupFiles": ["./setup/env.js"] }', 'setup/env.js': '' }, 'setup/env.js');
  uses(t, { 'tests/a.test.mjs': T, 'package.json': '{ "main": "src/index.js", "jest": { "setupFiles": ["./setup/env.js"] } }', 'setup/env.js': '', 'src/index.js': '' }, 'setup/env.js');
  uses(t, { 'tests/a.test.mjs': T, '.mocharc.yml': 'require: setup/hooks.js\n', 'setup/hooks.js': '' }, 'setup/hooks.js');
  // Only the runner's part of package.json counts: its main file is not part of every check.
  assert.ok(!closure(t, { 'tests/a.test.mjs': T, 'package.json': '{ "main": "src/index.js" }', 'src/index.js': '' }).files.includes('src/index.js'));
});

test('a Python import of an installed package is not taken for a project module of the same last name', (t) => {
  const certain = closure(t, { 'tests/test_a.py': 'from django.utils import timezone\n', 'app/timezone.py': '' }, { command: ['python', '-m', 'pytest'] });
  assert.equal(certain.uncertain, null, 'an outside package is not a reason for doubt');
  doubts(t, { 'tests/test_a.py': 'import app.missing\n', 'app/other.py': '' }, { command: ['python', '-m', 'pytest'] });
});

test('a change in a sensitive area runs every check', (t) => {
  const dir = tempDir(t); const files = { 'src/auth/login.mjs': 'export const ok = 1;\n', 'src/a.mjs': 'export const a = 1;\n', 'src/c.mjs': '', 'tests/a.test.mjs': `${T}import '../src/a.mjs';\n` }; for (const [f, s] of Object.entries(files)) write(dir, f, s);
  for (const c of ['git init -q', 'git add -A']) execSync(c, { cwd: dir });
  const ctx = { config: normaliseConfig({ tests: { discover: [{ pattern: 'tests/**/*.test.mjs', command: ['node', '--test', '{file}'] }] } }), git: gitAt(dir), state: { evidence: {} } };
  assert.match(selectChecks(ctx, { dir, changed: ['src/auth/login.mjs'] }).selected[0]?.reason ?? '', /sensitive area/); assert.equal(selectChecks(ctx, { dir, changed: ['src/c.mjs'] }).selected.length, 0);
  for (const f of ['src/AuthorCard.jsx', 'docs/authoring.md', 'tests/schema.test.mjs', 'docs/auth/setup.md']) assert.doesNotMatch(selectChecks(ctx, { dir, changed: [f] }).selected.map((x) => x.reason).join(' '), /sensitive area/, f);
  for (const f of ['src/userAuth.ts', 'db/schema.sql', 'prisma/schema.prisma']) assert.match(selectChecks(ctx, { dir, changed: [f] }).selected[0]?.reason ?? '', /sensitive area/, f);
});

test('runner settings with <rootDir>, YAML lists and flow lists, command strings in Python and npm scripts belong to the check', (t) => {
  uses(t, { 'tests/a.test.mjs': T, 'jest.config.json': '{ "setupFilesAfterEnv": ["<rootDir>/tests/setup.js"] }', 'tests/setup.js': '' }, 'tests/setup.js');
  uses(t, { 'tests/a.test.mjs': T, '.mocharc.yml': 'require:\n  - tests/setup.js\n', 'tests/setup.js': '' }, 'tests/setup.js');
  uses(t, { 'tests/a.test.mjs': T, '.mocharc.yml': "require:\n  - 'tests/setup.js'\n", 'tests/setup.js': '' }, 'tests/setup.js');
  uses(t, { 'tests/a.test.mjs': T, '.mocharc.yml': 'require: [tests/setup.js, tests/more.js]\n', 'tests/setup.js': '', 'tests/more.js': '' }, ['tests/setup.js', 'tests/more.js']);
  uses(t, { 'tests/test_cli.py': "import subprocess\nsubprocess.run('python bin/cli.py --help', shell=True)\n", 'bin/cli.py': '' }, 'bin/cli.py', { command: ['python', '-m', 'pytest'] });
  uses(t, { 'tests/a.test.mjs': `${T}execSync('npm run cli');`, 'package.json': '{ "scripts": { "cli": "node bin/cli.mjs" } }', 'bin/cli.mjs': '' }, 'bin/cli.mjs');
  uses(t, { 'tests/a.test.mjs': T, 'jest.config.js': "module.exports = { setupFilesAfterEnv: ['<rootDir>/tests/setup.js'] };\n", 'tests/setup.js': '' }, 'tests/setup.js');
  uses(t, { 'tests/a.test.mjs': T, '.mocharc.yml': 'require:\n  - tests/setup.js # loads the fixtures\n', 'tests/setup.js': '' }, 'tests/setup.js');
  uses(t, { 'tests/a.test.mjs': T, '.mocharc.yml': '# shared settings\nrequire:\n# the fixtures\n  - tests/setup.js\n', 'tests/setup.js': '' }, 'tests/setup.js');
  uses(t, { 'tests/a.test.mjs': `${T}execSync(\`\n  npm run cli\n\`);`, 'package.json': '{ "scripts": { "cli": "node bin/cli.mjs" } }', 'bin/cli.mjs': '' }, 'bin/cli.mjs');
  uses(t, { 'tests/a.test.mjs': T, '.mocharc.yml': 'require: [\n  tests/setup.js,\n  tests/more.js\n]\n', 'tests/setup.js': '', 'tests/more.js': '' }, ['tests/setup.js', 'tests/more.js']);
  // "npm test" in a comment runs nothing.
  const c = closure(t, { 'tests/a.test.mjs': `${T}// run npm test before you push\n`, 'package.json': '{ "scripts": { "test": "node --test tests/" } }', 'tests/b.test.mjs': T });
  assert.ok(!c.files.includes('tests/b.test.mjs'), c.files.join(', '));
});

test('Python: the configured path is followed, project packages elsewhere are a reason for doubt, modules and folders of other files are not', (t) => {
  const py = { command: ['python', '-m', 'pytest'] };
  uses(t, { 'tests/test_a.py': 'from app.calc import add\n', 'backend/app/calc.py': 'def add(a, b): return a + b\n', 'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["backend"]\n' }, 'backend/app/calc.py', py);
  doubts(t, { 'tests/test_a.py': 'from app.calc import add\n', 'backend/app/__init__.py': '', 'backend/app/calc.py': 'def add(a, b): return a + b\n' }, py);
  // A module of that name elsewhere is no doubt when the name is a declared package or part of the standard library.
  const declares = { 'requirements.txt': '# runtime\nCelery>=5\n-r more.txt\n', 'pyproject.toml': '[project]\ndependencies = [\n  "redis>=4",\n]\n' };
  for (const [imp, file] of [['import celery', 'proj/celery.py'], ['import redis', 'proj/redis.py'], ['import json', 'lib/json.py']]) assert.equal(closure(t, { 'tests/test_a.py': `${imp}\n`, [file]: 'x = 1\n', 'proj/__init__.py': '', ...declares }, py).uncertain, null, imp);
  for (const [name, text] of [['Pipfile', '[packages]\ncelery = "*"\n'], ['setup.cfg', '[options]\ninstall_requires =\n    celery>=5\n'], ['pyproject.toml', '[tool.poetry.dependencies]\ncelery = "^5"\n']]) assert.equal(closure(t, { 'tests/test_a.py': 'import celery\n', 'proj/celery.py': '', 'proj/__init__.py': '', [name]: text }, py).uncertain, null, name);
  // Not declared: proj/helpers.py may be on the path by other means, so the analysis is not sure.
  doubts(t, { 'tests/test_a.py': 'import helpers\n', 'proj/helpers.py': 'x = 1\n', 'proj/__init__.py': '' }, py);
  // pythonpath in an ini file, over indented lines.
  uses(t, { 'tests/test_a.py': 'from calc import add\n', 'lib/calc.py': '', 'pytest.ini': '[pytest]\npythonpath =\n    backend\n    lib\ntestpaths = tests\n' }, 'lib/calc.py', py);
  for (const [imp, folder] of [['import json', 'tests/json/a.json'], ['from email.mime.text import MIMEText', 'email/welcome.html'], ['import docker', 'docker/Dockerfile']]) assert.equal(closure(t, { 'tests/test_a.py': `${imp}\n`, [folder]: 'x' }, { command: ['python', '-m', 'pytest'] }).uncertain, null, imp);
});

// Regression: the comment strip of JSON settings files read whitespace across lines, which took seconds on files
// with many blank lines. It now reads one line at a time.
test('settings files with many blank lines are read in linear time', (t) => {
  const dir = tempDir(t); const body = `{\n// note\n${'\n'.repeat(40000)}"compilerOptions": { "baseUrl": "." }\n}\n`;
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), body);
  const g = new ImpactGraph(dir, ['tsconfig.json'], {}); const t0 = performance.now(); const o = g.json('tsconfig.json');
  assert.equal(o?.compilerOptions?.baseUrl, '.'); assert.ok(performance.now() - t0 < 2000, `took ${Math.round(performance.now() - t0)} ms`);
});

test('before delivery a passing result counts while its check, the content it depends on and its environment are unchanged; tests.deliveryEvidence "tree" keeps the whole-tree rule', async (t) => {
  const { makeProject } = await import('./helpers.mjs'); const { runChecks } = await import('../src/lib/testing.mjs');
  const { policyFingerprint } = await import('../src/lib/config.mjs'); const { complianceOf } = await import('../src/lib/policy.mjs');
  const pass = (n) => `${T}import assert from 'node:assert'; import { v } from '../src/${n}.mjs'; test('${n}', () => assert.equal(v, 1));\n`;
  const { root, ctx } = makeProject(t, { settings: { tests: { discover: [{ pattern: 'tests/**/*.test.mjs', command: ['node', '--test', '{file}'] }] } }, files: {
    'tests/a.test.mjs': pass('a'), 'tests/b.test.mjs': pass('b'), 'src/a.mjs': 'export const v = 1;\n', 'src/b.mjs': 'export const v = 1;\n',
    // Loads a module by a computed name: its dependencies are uncertain, so it depends on every file.
    'tests/c.test.mjs': `${T}const name = ['..', 'src', 'a.mjs'].join('/'); test('c', async () => { await import(name); });\n`,
  } });
  assert.equal(ctx.config.tests.deliveryEvidence, 'content'); ctx.config.concurrency.testRunners = 1; // one runner, so the order is the order of the queue
  const deliver = (tree) => selectChecks(ctx, { dir: root, changed: [], scope: 'delivery', tree });
  const mine = (rows) => Object.fromEntries(rows.filter(([u]) => /^tests\/[abc]\.test\.mjs$/.test(u)));
  const actions = (sel) => mine(sel.selected.map((s) => [s.unit.id, s.action]));
  // The project folder stands in for a check copy here (clean); a result made elsewhere is tested below.
  const statuses = async (sel, clean = true) => mine((await runChecks(ctx, { dir: root, selection: sel, purpose: 'delivery', clean })).map((r) => [r.unit, r.status]));
  const first = deliver('tree-1'); assert.ok(first.selected.find((s) => s.unit.id === 'tests/c.test.mjs').reason, 'every check is selected');
  assert.deepEqual(await statuses(first), { 'tests/a.test.mjs': 'PASSED', 'tests/b.test.mjs': 'PASSED', 'tests/c.test.mjs': 'PASSED' });
  // A small change in b: a is reused for the new delivered content, b runs, and c (uncertain) runs because some file changed.
  write(root, 'src/b.mjs', 'export const v = 1; // changed\n');
  const second = deliver('tree-2'); assert.deepEqual(actions(second), { 'tests/a.test.mjs': 'reuse', 'tests/b.test.mjs': 'run', 'tests/c.test.mjs': 'run' });
  const ran = await statuses(second); assert.deepEqual(ran, { 'tests/a.test.mjs': 'VALID_REUSED', 'tests/b.test.mjs': 'PASSED', 'tests/c.test.mjs': 'PASSED' });
  const reusedRow = Object.values(ctx.store.read().evidence).find((e) => e.unit === 'tests/a.test.mjs'); assert.ok(reusedRow.deliveredAt, 'the reused result counts for this delivery');
  // Not reused for a delivery: a pass made outside a check copy, a pass on a retry, and a check with a flaky record.
  const aPrint = second.selected.find((s) => s.unit.id === 'tests/a.test.mjs').fingerprint; const setA = (change) => ctx.store.transact((d) => { const e = Object.values(d.evidence).filter((x) => x.unit === 'tests/a.test.mjs' && x.fingerprint === aPrint).sort((x, y) => y.n - x.n)[0]; Object.assign(e, change); });
  for (const [change, why] of [[{ clean: undefined }, 'made outside a check copy'], [{ outcome: 'passed-on-retry' }, 'passed on a retry']]) { setA(change); assert.equal(actions(deliver('tree-2'))['tests/a.test.mjs'], 'run', why); setA({ clean: true, outcome: 'passed' }); }
  ctx.store.transact((d) => { d.meta.flaky = { x: { unit: 'tests/a.test.mjs', fingerprint: 'other' } }; }); assert.equal(actions(deliver('tree-2'))['tests/a.test.mjs'], 'run', 'a check with a flaky record');
  ctx.store.transact((d) => { delete d.meta.flaky; }); assert.equal(actions(deliver('tree-2'))['tests/a.test.mjs'], 'reuse');
  assert.equal(selectChecks(ctx, { dir: root, changed: ['src/b.mjs'] }).selected.find((s) => s.unit.id === 'tests/c.test.mjs')?.action, 'reuse', 'outside delivery the content alone decides, as before');
  // A failure is never reused as a pass: b fails, and the next delivery runs it again.
  write(root, 'src/b.mjs', 'export const v = 2;\n'); assert.equal((await statuses(deliver('tree-3')))['tests/b.test.mjs'], 'FAILED');
  assert.equal(actions(deliver('tree-3'))['tests/b.test.mjs'], 'run');
  write(root, 'src/b.mjs', 'export const v = 1; // fixed\n');
  // After the fix the failed check runs first, then the other affected ones; the summary counts each kind and never a skip as a pass.
  const { runSummary } = await import('../src/lib/testing.mjs');
  const fixed = await runChecks(ctx, { dir: root, selection: deliver('tree-3b'), purpose: 'delivery', clean: true }); const row = (u) => fixed.find((r) => r.unit === u);
  assert.equal(row('tests/b.test.mjs').status, 'PASSED'); assert.equal(row('tests/b.test.mjs').afterFailure, true); assert.equal(row('tests/c.test.mjs').afterFailure, undefined);
  const started = (u) => ctx.store.read().evidence[row(u).evidence].startedAt; assert.ok(started('tests/b.test.mjs') <= started('tests/c.test.mjs') && ctx.store.read().evidence[row('tests/b.test.mjs').evidence].endedAt <= started('tests/c.test.mjs'), 'the failed check ran first');
  const sum = runSummary(ctx.store.read(), fixed.filter((r) => /^tests\/[abc]\./.test(r.unit)));
  assert.deepEqual([sum.failedRerun, sum.impactedRun, sum.reused], [1, 1, 1]); assert.ok(sum.avoidedMs > 0); assert.match(sum.text, /^1 failed check\(s\) run again, 1 affected check\(s\) run, 1 result\(s\) reused$/);
  // "tree": only results for exactly this delivered content count, so a new tree runs every check again.
  const before = policyFingerprint(ctx.config);
  ctx.config.tests.deliveryEvidence = 'tree';
  assert.notEqual(policyFingerprint(ctx.config), before, 'the stricter rule is part of the approved policy');
  assert.deepEqual(actions(deliver('tree-4')), { 'tests/a.test.mjs': 'run', 'tests/b.test.mjs': 'run', 'tests/c.test.mjs': 'run' });
  await statuses(deliver('tree-4')); assert.deepEqual(actions(deliver('tree-4')), { 'tests/a.test.mjs': 'reuse', 'tests/b.test.mjs': 'reuse', 'tests/c.test.mjs': 'reuse' }, 'the same delivered content reuses its own results');
  // A policy that asks for "tree" is met only by it.
  assert.deepEqual(complianceOf(ctx.config, { tests: { deliveryEvidence: 'tree' } }), []);
  ctx.config.tests.deliveryEvidence = 'content';
  assert.equal(policyFingerprint(ctx.config), before);
  assert.match(complianceOf(ctx.config, { tests: { deliveryEvidence: 'tree' } })[0]?.message ?? '', /policy\.tests\.deliveryEvidence is "?tree"?, but the project has "?content"?/);
  // A configuration written before the setting existed keeps its approval.
  const { deliveryEvidence, ...older } = ctx.config.tests; assert.equal(policyFingerprint({ ...ctx.config, tests: older }), before);
});
