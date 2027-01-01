// Change-based testing: a change of documentation only needs no check, and is recorded as such, never as passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { defaults, drive, makeProject, start, task, write } from './helpers.mjs';
import { proseOnly } from '../src/lib/testing.mjs';
import { findingsOf } from '../src/lib/review.mjs';
import { readinessRecord } from '../src/lib/readiness.mjs';

const SETTINGS = { review: { minReviews: 1 }, tests: { discover: [{ pattern: 'tests/**/*.test.mjs', command: ['node', '--test', '{file}'] }] } };
const UNCOVERED = 'No test or check covers this change';

test('documentation, licences and notices are prose; examples, fixtures, contracts, schemas and plain text files are not', () => {
  for (const f of ['README.md', 'docs/guide.md', 'docs/LICENSE.md', 'docs/api.rst', 'docs/a.adoc', 'LICENSE', 'NOTICE.txt', 'CHANGELOG.md']) assert.ok(proseOnly([f]), f);
  for (const f of ['requirements.txt', 'CMakeLists.txt', 'examples/run.md', 'docs/examples/start.md', 'tests/fixtures/out.md', 'snippets/a.md', 'openapi.md', 'docs/schema.md', 'src/a.mjs', 'docs/guide.md.mjs',
    'src/components/Notice.tsx', 'src/license.js', 'lib/authors.py', 'src/Copying.java', 'LICENSE.mjs', 'src/NOTICE.json', 'docs/page.mdx',
    'templates/email.md', 'prompts/system.md', 'content/posts/a.md', 'skills/x/SKILL.md', 'agents/builder.md', 'commands/start.md', 'i18n/en.md', 'locales/de.md', 'contracts/api.md', 'SKILL.md']) assert.ok(!proseOnly([f]), f);
  assert.ok(!proseOnly([]), 'no change is not a documentation change'); assert.ok(!proseOnly(['README.md', 'src/a.mjs']), 'one code file is enough');
});

test('a change of documentation only gets no "no check covers this change" finding and is recorded as needing no check; any other uncovered file still does', async (t) => {
  const docs = makeProject(t, { settings: SETTINGS }); start(docs.ctx, [task('T1', { files: ['docs/guide.md'], tests: [], acceptance: ['The guide explains the setup'] })]);
  await drive(docs.ctx, { builder({ dir }) { write(dir, 'docs/guide.md', '# Guide\n\nRun the setup.\n'); return { status: 'completed', summary: 'guide written', files: ['docs/guide.md'] }; } });
  let d = docs.ctx.state; let i = d.items.T1;
  assert.equal(i.verification, 'verified', JSON.stringify(findingsOf(d, i).map((f) => f.title)));
  assert.ok(!findingsOf(d, i).some((f) => f.title === UNCOVERED)); assert.match(i.testing?.notNeeded ?? '', /^documentation only/);
  assert.equal(i.testing.executed, 0); assert.ok(!i.testing.results.some((r) => r.status === 'PASSED' || r.status === 'VALID_REUSED'), 'nothing is reported as passed');

  const text = makeProject(t, { settings: SETTINGS }); start(text.ctx, [task('T1', { files: ['config/limits.txt'], tests: [], acceptance: ['The limit is 5'] })]);
  await drive(text.ctx, { builder({ dir }) { write(dir, 'config/limits.txt', 'limit=5\n'); return { status: 'completed', summary: 'limit set', files: ['config/limits.txt'] }; } }, { rounds: 20 });
  d = text.ctx.state; i = d.items.T1;
  assert.ok(findingsOf(d, i).some((f) => f.title === UNCOVERED), 'a file a program may read still needs a check'); assert.notEqual(i.verification, 'verified'); assert.equal(i.testing?.notNeeded, undefined);
});

test('a result reused for a delivery counts as that delivery\'s result in the readiness record', (t) => {
  const { ctx } = makeProject(t); const at = '2026-01-01T00:00:00.000Z';
  const config = { ...ctx.config, delivery: { ...ctx.config.delivery, authorized: true, provider: 'simulated', routes: [{ id: 'main', target: 'main' }] } };
  const integration = (reused) => { const d = structuredClone(ctx.state);
    d.evidence['E-1'] = { id: 'E-1', n: 1, unit: 'tests/x.test.mjs', purpose: 'delivery', status: 'FAILED', state: 'FAILED', endedAt: at };
    d.evidence['E-2'] = { id: 'E-2', n: 2, unit: 'tests/x.test.mjs', purpose: 'task', status: 'PASSED', state: 'PASSED', endedAt: at, ...(reused ? { deliveredAt: at, deliveredN: 2.5 } : {}) };
    return readinessRecord({ ...ctx, config, state: d }, d).states.find((s) => s.id === 'integration-verified'); };
  assert.equal(integration(false).status, 'not-reached', 'the failed delivery run is the latest delivery result');
  const r = integration(true); assert.equal(r.status, 'reached', r.reason); assert.match(r.evidence.join(), /E-2, reused for the combined change before delivery/);
  // Another task's newer content superseded the reused pass since, and a failed delivery row of other content is newer by number:
  // the reused pass ran on exactly the delivered content, and it counted last, so it decides.
  const later = (() => { const d = structuredClone(ctx.state); const late = '2026-02-01T00:00:00.000Z';
    d.evidence['E-2'] = { id: 'E-2', n: 2, unit: 'tests/x.test.mjs', purpose: 'task', status: 'PASSED', state: 'INVALIDATED', validity: 'superseded by newer content', endedAt: at, deliveredAt: late, deliveredN: 3.5 };
    d.evidence['E-3'] = { id: 'E-3', n: 3, unit: 'tests/x.test.mjs', purpose: 'delivery', status: 'FAILED', state: 'FAILED', endedAt: at };
    return readinessRecord({ ...ctx, config, state: d }, d).states.find((s) => s.id === 'integration-verified'); })();
  assert.equal(later.status, 'reached', later.reason);
  // A delivery that ran the check afresh after the reuse, and failed, decides instead.
  const fresh = (() => { const d = structuredClone(ctx.state);
    d.evidence['E-2'] = { id: 'E-2', n: 2, unit: 'tests/x.test.mjs', purpose: 'task', status: 'PASSED', state: 'PASSED', endedAt: at, deliveredAt: at, deliveredN: 2.5 };
    d.evidence['E-3'] = { id: 'E-3', n: 3, unit: 'tests/x.test.mjs', purpose: 'delivery', status: 'FAILED', state: 'FAILED', endedAt: at };
    return readinessRecord({ ...ctx, config, state: d }, d).states.find((s) => s.id === 'integration-verified'); })();
  assert.equal(fresh.status, 'not-reached'); assert.match(fresh.evidence.join(), /tests\/x\.test\.mjs: failed \(E-3, combined change before delivery\)/); assert.match(later.evidence.join(), /tests\/x\.test\.mjs: passed \(E-2, reused/);
});

test('documentation edits select no test or type check that runs only known runners and takes it in only by covering the whole project; anything that could read it keeps it', async (t) => {
  const { execSync } = await import('node:child_process'); const { Git } = await import('../src/lib/git.mjs');
  const { normaliseConfig } = await import('../src/lib/config.mjs'); const { selectChecks, fingerprint, buildGraph } = await import('../src/lib/testing.mjs');
  const { tempDir } = await import('./helpers.mjs'); const T = "import test from 'node:test';\n";
  const project = (files, units, mappings = []) => {
    const dir = tempDir(t); for (const [f, s] of Object.entries({ 'package.json': '{"name":"s","type":"module","private":true}\n', 'src/a.mjs': 'export const a = 1;\n', 'README.md': '# S\n', 'docs/guide.md': '# Guide\n', ...files })) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); }
    execSync('git init -q && git add -A', { cwd: dir });
    const ctx = { config: normaliseConfig({ tests: { discover: [{ pattern: 'tests/**/*.test.mjs', command: ['node', '--test', '{file}'] }], units, mappings } }), git: new Git(dir), state: { evidence: {} } };
    return { dir, ctx, picked: (changed) => selectChecks(ctx, { dir, changed }).selected.map((s) => s.unit.id).sort() };
  };
  const dyn = `${T}const n = ['..', 'src', 'a.mjs'].join('/'); test('d', async () => { await import(n); });\n`; // uncertain: a computed import
  const p = project({ 'tests/dyn.test.mjs': dyn, 'tests/readme.test.mjs': `${T}import fs from 'node:fs'; test('r', () => fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8'));\n`, 'examples/run.md': '# Run\n', 'docs/api/usage.md': '# Usage\n' }, [
    { id: 'suite', command: ['node', '--test'], kind: 'test' }, { id: 'types', command: ['tsc', '--noEmit'], kind: 'types' }, { id: 'lint', command: ['node', '-e', '0'], kind: 'lint' },
    { id: 'docs-md', command: ['node', '--test'], kind: 'test', inputs: ['docs/**/*.md'] }, { id: 'docs-folder', command: ['node', '--test'], kind: 'test', inputs: ['docs/**'] },
    { id: 'doctest', command: ['python', '-m', 'pytest', '--doctest-glob=*.md'], kind: 'test' },
  ], [{ paths: ['docs/api/**'], units: ['types'] }]);
  assert.deepEqual(p.picked(['docs/guide.md']), ['docs-folder', 'docs-md', 'doctest', 'lint'], 'only checks that give documentation in their inputs, run it, or lint it');
  assert.deepEqual(p.picked(['README.md']), ['doctest', 'lint', 'suite', 'tests/dyn.test.mjs', 'tests/readme.test.mjs', 'types'], 'a document that code in the closure reads stays in, also for the suite that runs that code');
  assert.ok(p.picked(['docs/api/usage.md']).includes('types'), 'a mapping counts');
  assert.ok(p.picked(['examples/run.md']).includes('tests/dyn.test.mjs'), 'an example is not documentation');
  assert.deepEqual(p.picked(['src/a.mjs']).filter((u) => ['tests/dyn.test.mjs', 'suite', 'types'].includes(u)), ['suite', 'tests/dyn.test.mjs', 'types']);
  const print = () => { const { graph, units } = buildGraph(p.ctx, p.dir); return fingerprint(p.ctx, graph, units.find((u) => u.id === 'tests/dyn.test.mjs')); };
  const before = print(); fs.writeFileSync(path.join(p.dir, 'docs/guide.md'), '# Guide\n\nMore.\n'); assert.equal(print(), before, 'its result stays valid');
  fs.writeFileSync(path.join(p.dir, 'src/a.mjs'), 'export const a = 2;\n'); assert.notEqual(print(), before);
  // Code in a language that is not analysed could embed a document, and a test that reads documents by a pattern reads them.
  const rust = project({ 'native/lib.rs': '#![doc = include_str!("../docs/guide.md")]\n', 'tests/dyn.test.mjs': dyn }, [{ id: 'suite', command: ['node', '--test'], kind: 'test' }]);
  assert.deepEqual(rust.picked(['docs/guide.md']), ['suite', 'tests/dyn.test.mjs']);
  const glob = project({ 'tests/links.test.mjs': `${T}import fs from 'node:fs'; const n = process.argv[2]; test('l', () => fs.readFileSync(\`docs/\${n}.md\`));\n` }, []);
  assert.deepEqual(glob.picked(['docs/guide.md']), ['tests/links.test.mjs']);
  // Code that names a document keeps it for every such check, and so does a document that stays in by naming it. A known runner
  // keeps what its command names, also by a folder. A command that runs anything else keeps everything. A package script whose
  // name only mentions the README does not run documentation.
  const more = project({ 'tests/dyn.test.mjs': dyn, 'scripts/readme-check.mjs': "import fs from 'node:fs'; fs.readFileSync('README.md', 'utf8');\n", 'README.md': '# S\n\nSee start.md.\n', 'docs/start.md': '# Start\n', 'docs/other.md': '# Other\n',
    'package.json': '{"name":"s","type":"module","private":true,"scripts":{"build:readme":"node scripts/readme-check.mjs"}}\n' }, [
    { id: 'suite', command: ['node', '--test'], kind: 'test' }, { id: 'opaque', command: ['node', 'scripts/lint-doc.mjs'], kind: 'test' }, { id: 'folder', command: ['vitest', 'run', 'docs'], kind: 'test' },
  ]);
  assert.deepEqual(more.picked(['docs/other.md']), ['folder', 'opaque'], 'the folder that the command names; a command that is not a known runner');
  assert.deepEqual(more.picked(['README.md']), ['folder', 'opaque', 'suite', 'tests/dyn.test.mjs'], 'code of the project names it');
  assert.deepEqual(more.picked(['docs/start.md']), ['folder', 'opaque', 'suite', 'tests/dyn.test.mjs'], 'a document that stays in names it');
  // "npm test" counts with the scripts it runs: only test runners leave documentation out; a formatter, also in pretest, does not.
  const npm = (scripts, command = ['npm', 'test', '--silent']) => project({ 'tests/dyn.test.mjs': dyn, 'package.json': JSON.stringify({ name: 's', type: 'module', private: true, scripts, 'lint-staged': { '*.{js,md}': 'prettier' }, devDependencies: { 'fast-glob': '1' } }) + '\n', '.editorconfig': '[*.md]\nindent_size = 2\n' }, [{ id: 'test', command }]);
  assert.deepEqual(npm({ test: 'node --test' }).picked(['docs/guide.md']), [], 'settings of other tools and dependency names do not count');
  assert.deepEqual(npm({ pretest: 'npm run lint', lint: 'prettier --check .', test: 'node --test' }).picked(['docs/guide.md']), ['test'], 'only the check whose scripts format documentation');
  assert.deepEqual(npm({ test: 'node --test & prettier --check .' }).picked(['docs/guide.md']), ['test'], 'a command after a single &');
  assert.deepEqual(npm({ test: 'node --test test/*.js && prettier --check .', format: "prettier --write 'src/**/*.js'" }).picked(['docs/guide.md']), ['test'], 'a glob in a script is not read as the start of a comment');
  assert.deepEqual(npm({ test: 'c8 --reporter=lcov node --test "**/*.test.mjs"' }).picked(['docs/guide.md']), [], 'a coverage wrapper and a pattern of test files');
  assert.deepEqual(npm({ test: 'node --test $(prettier --write .)' }).picked(['docs/guide.md']), ['test'], 'a command inside the command');
  assert.deepEqual(npm({ test: 'node --test\nprettier --check .' }).picked(['docs/guide.md']), ['test'], 'a second line of a script');
  const own = project({ 'tests/dyn.test.mjs': dyn, 'bin/pytest': 'pytest "$@" && mdformat --check .\n' }, [{ id: 'own', command: ['bin/pytest'], kind: 'test' }]);
  assert.deepEqual(own.picked(['docs/guide.md']), ['own'], 'a project file named like a runner is not that runner');
  const pdm = project({ 'tests/dyn.test.mjs': dyn, 'pyproject.toml': '[tool.pdm.scripts.pytest]\ncmd = "pytest && mdformat --check ."\n' }, [{ id: 'pdm', command: ['pdm', 'run', 'pytest'], kind: 'test' }, { id: 'venv', command: ['.venv/bin/python', '-m', 'pytest'], kind: 'test' }]);
  assert.deepEqual(pdm.picked(['docs/guide.md']), ['pdm'], 'a script of the Python settings with a runner\'s name; an interpreter of a virtual environment is still a runner');
  for (const flag of ['--workspaces', '--ws', '-w=a', '--prefix=a']) assert.deepEqual(npm({ test: 'node --test' }, ['npm', 'test', flag]).picked(['docs/guide.md']), ['test'], `the scripts of other packages are not read (${flag})`);
  assert.deepEqual(npm({ typecheck: 'tsc --noEmit' }, ['npm', 'run', '--silent', 'typecheck']).picked(['docs/guide.md']), [], 'a type check as DevPilot finds it');
  // Anything that lists folders, reads files by a pattern, mentions a documentation ending or runs documentation keeps every document.
  for (const [why, files] of [
    ['a test that starts programs', { 'tests/fmt.test.mjs': "import { execSync } from 'node:child_process'; execSync('npm run lint');\n" }],
    ['a Bun shell command', { 'tests/fmt.test.mjs': "import { $ } from 'bun'; await $`prettier --check .`;\n" }],
    ['a Python subprocess', { 'tests/test_fmt.py': "proc = await asyncio.create_subprocess_exec('mdformat', '.')\n" }],
    ['a folder listing', { 'tests/links.test.mjs': "import fs from 'node:fs'; for (const f of fs.readdirSync('docs')) fs.readFileSync('docs/' + f);\n" }],
    ['a Python listing', { 'tests/test_newline.py': "import glob\nfor f in glob.iglob('**/*', recursive=True): pass\n" }],
    ['a documentation ending', { 'src/pages.mjs': "export const page = (n) => n + '.md';\n" }],
    ['a documentation ending in a pattern', { 'src/pages.mjs': 'export const isDoc = (f) => /\\.mdx?$/.test(f);\n' }],
    ['doctests in the Python settings', { 'pytest.ini': '[pytest]\naddopts = --doctest-glob="*.md"\n' }],
    ['a script in a CI folder', { '.github/scripts/lint.mjs': "import fs from 'node:fs'; for (const f of fs.readdirSync('.')) fs.readFileSync(f);\n" }],
  ]) {
    const x = project({ 'tests/dyn.test.mjs': dyn, ...files }, [{ id: 'suite', command: ['node', '--test'], kind: 'test' }]);
    assert.deepEqual(x.picked(['docs/guide.md']).filter((u) => ['suite', 'tests/dyn.test.mjs'].includes(u)), ['suite', 'tests/dyn.test.mjs'], why);
  }
  const template = project({ 'tests/dyn.test.mjs': dyn, 'templates/report.md': '{{> ../docs/guide.md }}\n' }, [{ id: 'suite', command: ['node', '--test'], kind: 'test' }]);
  assert.deepEqual(template.picked(['docs/guide.md']), ['suite', 'tests/dyn.test.mjs'], 'Markdown that programs read counts like code');
  const doctests = project({ 'tests/dyn.test.mjs': dyn, 'pytest.ini': '[pytest]\naddopts = --doctest-modules\ndoctest_optionflags = ELLIPSIS\n' }, [{ id: 'suite', command: ['node', '--test'], kind: 'test' }]);
  assert.deepEqual(doctests.picked(['docs/guide.md']), [], 'doctests of modules do not run documentation');
});
