// The tests a change can affect: scripts/affected-tests.mjs, which CI runs for a pull request of this repository, and the same
// rule in DevPilot's own selection for a file that counts only by its name.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { tempDir, write } from './helpers.mjs';
import { affectedTests, changedFiles } from '../scripts/affected-tests.mjs';

const T = "import test from 'node:test';\n";
const FILES = {
  'package.json': '{"name":"s","type":"module","private":true}\n',
  'lib/a.mjs': "import './b.mjs';\nexport const a = 1;\n", 'lib/b.mjs': 'export const b = 2;\n', 'other/z.mjs': 'export const z = 0;\n',
  'tool/index.mjs': 'export const tool = 1;\n', 'docs/guide.md': 'Build it from `tool/` first.\n',
  'tests/a.test.mjs': `${T}import '../lib/a.mjs';\n`, 'tests/z.test.mjs': `${T}import '../other/z.mjs';\n`,
  'tests/guide.test.mjs': `${T}import fs from 'node:fs'; fs.readFileSync(new URL('../docs/guide.md', import.meta.url), 'utf8');\n`,
  'tests/dyn.test.mjs': `${T}await import(process.argv[2]);\n`,
};
const project = (t, extra = {}) => { const dir = tempDir(t); const files = { ...FILES, ...extra }; for (const [f, s] of Object.entries(files)) write(dir, f, s); return { dir, files: Object.keys(files) }; };
const chosen = (r) => r.tests.map((x) => x.test).sort();

test('a change runs the tests whose closure holds it, also through other modules, and every test whose dependencies are not certain', (t) => {
  const p = project(t);
  const b = affectedTests({ changed: ['lib/b.mjs'], gone: [], added: [] }, p);
  assert.deepEqual(chosen(b), ['tests/a.test.mjs', 'tests/dyn.test.mjs']); assert.equal(b.all, false);
  assert.match(b.tests.find((x) => x.test === 'tests/dyn.test.mjs').reason, /not certain/);
  assert.match(b.tests.find((x) => x.test === 'tests/a.test.mjs').reason, /uses lib\/b\.mjs/);
  assert.deepEqual(chosen(affectedTests({ changed: ['tests/z.test.mjs'], gone: [], added: [] }, p)), ['tests/dyn.test.mjs', 'tests/z.test.mjs'], 'a changed test runs itself');
  assert.deepEqual(affectedTests({ changed: [], gone: [], added: [] }, p).tests, [], 'nothing changed, nothing runs');
});

test('every test runs when a file that decides how tests run changed, or a file was deleted or renamed', (t) => {
  const p = project(t);
  for (const f of ['package.json', 'package-lock.json', '.nvmrc', 'scripts/affected-tests.mjs', '.github/workflows/test.yml']) {
    const r = affectedTests({ changed: [f], gone: [], added: [] }, p); assert.equal(r.all, true, f); assert.equal(r.tests.length, 4, f); assert.match(r.reason, /decides how every test runs/);
  }
  const gone = affectedTests({ changed: ['other/old.mjs'], gone: ['other/old.mjs'], added: [] }, p); assert.equal(gone.all, true); assert.match(gone.reason, /deleted or renamed/);
  // The analysis and what it imports: a change to them is not judged by themselves.
  const own = project(t, { 'src/lib/impact.mjs': "import { x } from './util.mjs';\n", 'src/lib/util.mjs': 'export const x = 1;\n' });
  for (const f of ['src/lib/impact.mjs', 'src/lib/util.mjs']) assert.equal(affectedTests({ changed: [f], gone: [], added: [] }, own).all, true, f);
  assert.throws(() => changedFiles({ base: '' }), /needs a commit/, 'an empty --base is refused, so every test runs');
});

test('a file in a folder that markdown mentions: a new one runs the tests that read the page, a changed one does not', (t) => {
  const p = project(t, { 'tool/new.mjs': '' });
  assert.deepEqual(chosen(affectedTests({ changed: ['tool/index.mjs'], gone: [], added: [] }, p)), ['tests/dyn.test.mjs'], 'changed content');
  const added = affectedTests({ changed: ['tool/new.mjs'], gone: [], added: ['tool/new.mjs'] }, p);
  assert.deepEqual(chosen(added), ['tests/dyn.test.mjs', 'tests/guide.test.mjs']); assert.match(added.tests.find((x) => x.test === 'tests/guide.test.mjs').reason, /new file tool\/new\.mjs/);
  assert.deepEqual(chosen(affectedTests({ changed: ['tool/new.mjs'] }, p)), ['tests/dyn.test.mjs', 'tests/guide.test.mjs'], 'named files count as new');
});

test('DevPilot\'s selection: a changed file that counts only by its name selects the check, and its passing result stays valid; a new one makes it run', async (t) => {
  const { Git } = await import('../src/lib/git.mjs'); const { normaliseConfig } = await import('../src/lib/config.mjs'); const { selectChecks } = await import('../src/lib/testing.mjs');
  const dir = tempDir(t); for (const [f, s] of Object.entries(FILES)) write(dir, f, s);
  execSync('git init -q && git add -A', { cwd: dir });
  const ctx = { config: normaliseConfig({ tests: { discover: [{ pattern: 'tests/**/*.test.mjs', command: ['node', '--test', '{file}'] }] } }), git: new Git(dir), state: { evidence: {} } };
  const guide = (changed) => selectChecks(ctx, { dir, changed }).selected.find((s) => s.unit.id === 'tests/guide.test.mjs');
  const before = guide(['docs/guide.md']); assert.ok(before);
  ctx.state.evidence['E-1'] = { id: 'E-1', n: 1, unit: 'tests/guide.test.mjs', fingerprint: before.fingerprint, status: 'PASSED', state: 'PASSED' };
  fs.writeFileSync(path.join(dir, 'tool/index.mjs'), 'export const tool = 2;\n');
  const changed = guide(['tool/index.mjs']); assert.match(changed.reason, /mentions tool\/index\.mjs/); assert.equal(changed.fingerprint, before.fingerprint); assert.equal(changed.action, 'reuse');
  write(dir, 'tool/new.mjs', ''); execSync('git add -A', { cwd: dir });
  const added = guide(['tool/new.mjs']); assert.ok(added, 'a new file selects it'); assert.notEqual(added.fingerprint, before.fingerprint); assert.equal(added.action, 'run');
});
