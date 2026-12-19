// The knowledge model: facts with their evidence, stale when the evidence changes, refreshed incrementally and versioned.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeProject, read, tempDir, write } from './helpers.mjs';
import { FACT_KINDS, KNOWLEDGE_DIR, currentFacts, moduleFolders, moduleOf, readKnowledge, refreshKnowledge } from '../src/lib/knowledge.mjs';
import { dependencyGraph, impactOf } from '../src/lib/graph.mjs';
import { loadSchema, validate } from '../src/lib/schema.mjs';

const IMPORTS = (name, from) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${name} } from '${from}';\ntest('${name}', () => assert.ok(${name}));\n`;
function project(t) {
  return makeProject(t, { files: {
    'src/orders/total.mjs': 'export const total = (xs) => xs.reduce((a, b) => a + b, 0);\n', 'src/orders/tax.mjs': "import { total } from './total.mjs';\nexport const tax = (xs) => total(xs) * 0.2;\n",
    'src/users/name.mjs': 'export const name = (u) => u.name;\n', 'tests/tax.test.mjs': IMPORTS('tax', '../src/orders/tax.mjs'), 'tests/name.test.mjs': IMPORTS('name', '../src/users/name.mjs'),
    '.editorconfig': 'root = true\n[*]\nindent_style = space\nindent_size = 2\n', Dockerfile: 'FROM node:20\nCOPY . .\n', 'db/schema.sql': 'create table orders (id int primary key);\n', 'api/openapi.yaml': 'openapi: 3.0.3\n',
  } });
}
const fact = (k, id) => k.facts.find((f) => f.id === id);
const model = (root) => JSON.parse(read(root, `${KNOWLEDGE_DIR}/model.json`));

test('a refresh records facts of every kind found, each with the files and hashes it came from', (t) => {
  const { root, ctx } = project(t); const k = refreshKnowledge(ctx);
  assert.equal(k.version, 1); assert.equal(k.changed, true); assert.deepEqual(k.errors, []);
  const kinds = new Set(k.facts.map((f) => f.kind)); for (const x of ['structure', 'stack', 'conventions', 'modules', 'schemas', 'contracts', 'tests', 'builds']) assert.ok(kinds.has(x), x);
  for (const f of k.facts) { assert.ok(FACT_KINDS.includes(f.kind)); assert.ok(f.evidence.length, f.id); for (const e of f.evidence) assert.match(e.sha256, /^(?:[0-9a-f]{64}|missing)$/, `${f.id} ${e.path}`); }
  const tax = fact(k, 'tests:tests/tax.test.mjs'); assert.deepEqual(tax.value.closure.filter((f) => f.startsWith('src/')), ['src/orders/tax.mjs', 'src/orders/total.mjs']); assert.equal(tax.value.uncertain, null);
  assert.ok(tax.evidence.some((e) => e.path === 'src/orders/total.mjs')); assert.ok(tax.evidence.some((e) => e.path === '<listing>'));
  assert.deepEqual(fact(k, 'conventions:.editorconfig').value.settings, { indent_style: 'space', indent_size: '2' });
  assert.equal(fact(k, 'builds:Dockerfile').value.deploy, true); assert.equal(fact(k, 'schemas:db/schema.sql').value.type, 'sql'); assert.equal(fact(k, 'contracts:api/openapi.yaml').value.type, 'openapi');
  assert.ok(fact(k, 'stack:project').value.stack.includes('Node.js')); assert.equal(fact(k, 'modules:src/orders').value.files, 2);
  // Stored as versioned JSON that matches its schema, with the version in the history.
  assert.deepEqual(validate(loadSchema('knowledge'), model(root)), []); assert.ok(fs.existsSync(path.join(root, KNOWLEDGE_DIR, 'history', 'v1.json')));
  assert.equal(readKnowledge(ctx).facts.every((f) => f.status === 'current'), true);
});

test('a fact whose evidence changed is stale: it is reported, left out of current facts and widens the graph, until a refresh derives it again', (t) => {
  const { root, ctx } = project(t); refreshKnowledge(ctx);
  write(root, 'src/orders/total.mjs', 'export const total = (xs) => xs.reduce((a, b) => a + b, 1);\n');
  const k = readKnowledge(ctx); const tax = fact(k, 'tests:tests/tax.test.mjs');
  assert.equal(tax.status, 'stale'); assert.deepEqual(tax.changed, ['src/orders/total.mjs']); assert.ok(k.stale.includes(tax.id));
  assert.equal(fact(k, 'tests:tests/name.test.mjs').status, 'current', 'a fact that does not read the file stays current');
  assert.ok(!currentFacts(k, 'tests').some((f) => f.id === tax.id), 'a stale fact is never handed out as current');
  // Reading changed nothing on disk.
  assert.equal(model(root).version, 1);
  // The graph does not trust the stale closure: that test counts as affected by any change, even one it does not read.
  const g = dependencyGraph(ctx, { knowledge: k }); assert.match(g.nodes.get('test:tests/tax.test.mjs').uncertain, /stale/);
  const r = impactOf(g, ['src/users/name.mjs']); assert.ok(r.byType.test.includes('test:tests/tax.test.mjs')); assert.match(r.nodes.find((n) => n.id === 'test:tests/tax.test.mjs').reason, /uncertain.*stale/);
  // A refresh derives only the stale closure (and the debt count of the changed module, which reads the file) again and keeps the rest.
  const before = model(root).facts['tests:tests/name.test.mjs']; const users = model(root).facts['debt:src/users'];
  const r2 = refreshKnowledge(ctx); assert.equal(r2.version, 2); assert.deepEqual(r2.stale.map((s) => s.id), ['debt:src/orders', 'tests:tests/tax.test.mjs']); assert.deepEqual(r2.ran, ['tests', 'debt']);
  assert.equal(model(root).facts['debt:src/users'].derivedAt, users.derivedAt, 'the debt count of an unchanged module was not derived again');
  assert.equal(model(root).facts['tests:tests/name.test.mjs'].derivedAt, before.derivedAt, 'the unchanged closure was not derived again');
  assert.equal(fact(readKnowledge(ctx), 'tests:tests/tax.test.mjs').status, 'current'); assert.equal(model(root).facts['tests:tests/tax.test.mjs'].since, 1, 'same closure, so the value dates from version 1');
  // Nothing changed: nothing runs and no version is added.
  const r3 = refreshKnowledge(ctx); assert.equal(r3.version, 2); assert.equal(r3.changed, false); assert.deepEqual(r3.ran, []);
  assert.deepEqual(fs.readdirSync(path.join(root, KNOWLEDGE_DIR, 'history')).sort(), ['v1.json', 'v2.json']);
});

test('changed settings and new files make the facts that depend on them stale or outdated', (t) => {
  const { root, ctx } = project(t); refreshKnowledge(ctx);
  write(root, '.editorconfig', 'root = true\n[*]\nindent_style = tab\n');
  assert.equal(fact(readKnowledge(ctx), 'conventions:.editorconfig').status, 'stale');
  write(root, 'src/orders/discount.mjs', 'export const discount = 0;\n');
  const k = readKnowledge(ctx); assert.ok(k.outdated.includes('structure')); assert.ok(k.outdated.includes('tests')); assert.equal(fact(k, 'modules:src/orders').status, 'stale');
  const r = refreshKnowledge(ctx); assert.deepEqual(fact(r, 'conventions:.editorconfig').value.settings, { indent_style: 'tab' }); assert.equal(fact(r, 'modules:src/orders').value.files, 3); assert.deepEqual(readKnowledge(ctx).stale, []);
  // A decision in the saved state is evidence too.
  ctx.store.transact((d) => { d.decisions['D-1'] = { id: 'D-1', question: 'Which database?', status: 'pending', answer: null }; });
  assert.ok(readKnowledge(ctx).outdated.includes('decisions')); refreshKnowledge(ctx);
  ctx.store.transact((d) => { Object.assign(d.decisions['D-1'], { status: 'approved', answer: 'PostgreSQL' }); });
  assert.equal(fact(readKnowledge(ctx), 'decisions:D-1').status, 'stale'); assert.equal(fact(refreshKnowledge(ctx), 'decisions:D-1').value.answer, 'PostgreSQL');
});

test('a damaged model is never used: it is reported, and a refresh builds a new one with the next version number', (t) => {
  const { root, ctx } = project(t); refreshKnowledge(ctx); write(root, 'src/users/name.mjs', 'export const name = (u) => u.fullName;\n'); refreshKnowledge(ctx);
  write(root, `${KNOWLEDGE_DIR}/model.json`, '{"schema":1,"version":2,"builtAt":null,"extractors":{},"facts":{"x":{"id":"y"}}}');
  const k = readKnowledge(ctx); assert.match(k.damaged, /schema/); assert.deepEqual(k.facts, []);
  const r = refreshKnowledge(ctx); assert.match(r.damaged, /schema/); assert.equal(r.version, 3); assert.equal(readKnowledge(ctx).damaged, null);
  write(root, `${KNOWLEDGE_DIR}/model.json`, 'not json'); assert.match(readKnowledge(ctx).damaged, /not valid JSON/);
});

test('modules are packages, top-level folders and the folders inside source containers', () => {
  const files = ['src/orders/a.mjs', 'src/b.mjs', 'packages/ui/package.json', 'packages/ui/src/x.mjs', 'scripts/run.mjs', 'README.md'];
  assert.deepEqual(moduleFolders(files), ['packages', 'packages/ui', 'scripts', 'src', 'src/orders']);
  const mods = moduleFolders(files);
  assert.equal(moduleOf('packages/ui/src/x.mjs', mods), 'packages/ui'); assert.equal(moduleOf('src/orders/new.mjs', mods), 'src/orders'); assert.equal(moduleOf('README.md', mods), '.'); assert.equal(moduleOf('tools/new/x.mjs', mods), 'tools'); assert.equal(moduleOf('src/billing/x.mjs', mods), 'src/billing');
});

test('each evidence file is stored once with its hash, and a test closure is not stored twice, however many tests read it', (t) => {
  // 150 chained files and 40 tests that each read the whole chain: before, every test stored every file with its hash, twice.
  const files = {}; for (let i = 0; i < 150; i++) files[`src/chain/f${i}.mjs`] = `${i ? `import { v${i - 1} } from './f${i - 1}.mjs';\n` : ''}export const v${i} = ${i};\n`;
  for (let i = 0; i < 40; i++) files[`tests/c${i}.test.mjs`] = IMPORTS('v149', '../src/chain/f149.mjs');
  const { root, ctx } = makeProject(t, { files }); const k = refreshKnowledge(ctx);
  const text = read(root, `${KNOWLEDGE_DIR}/model.json`); const m = JSON.parse(text);
  assert.deepEqual(validate(loadSchema('knowledge'), m), []);
  assert.equal(text.split('"src/chain/f0.mjs"').length - 1, 1, 'the path is written once, in the evidence list');
  assert.equal(new Set(m.evidence.map((e) => e.path)).size, m.evidence.length);
  assert.ok(text.length < 120 * 1024, `model.json has ${text.length} bytes`);
  const stored = m.facts['tests:tests/c7.test.mjs']; assert.equal(stored.value.closure, '<evidence>'); assert.ok(stored.evidence.every(Number.isInteger));
  // Read back, the closure and the evidence are what the refresh derived.
  const back = fact(readKnowledge(ctx), 'tests:tests/c7.test.mjs'); const derived = fact(k, 'tests:tests/c7.test.mjs');
  assert.deepEqual(back.value.closure, derived.value.closure); assert.equal(back.value.closure.filter((f) => f.startsWith('src/chain/')).length, 150);
  assert.deepEqual(back.evidence.map((e) => [e.path, e.sha256]), derived.evidence.map((e) => [e.path, e.sha256])); assert.equal(back.status, 'current');
  // A change in the middle of the chain makes every test that reads it stale, and only those.
  write(root, 'src/chain/f75.mjs', "import { v74 } from './f74.mjs';\nexport const v75 = -75;\n");
  const after = readKnowledge(ctx); assert.equal(after.stale.filter((id) => id.startsWith('tests:tests/c')).length, 40); assert.equal(fact(after, 'tests:tests/base.test.mjs').status, 'current');
});

test('a file with the size and time recorded with its hash is not hashed again; a changed or recently written one is', (t) => {
  const { root, ctx } = project(t); const old = new Date(Date.now() - 3600e3);
  for (const f of ['src/orders/total.mjs', 'src/orders/tax.mjs', 'src/users/name.mjs', 'tests/tax.test.mjs', 'tests/name.test.mjs']) fs.utimesSync(path.join(root, f), old, old);
  refreshKnowledge(ctx); const entry = (m, p) => m.evidence.find((e) => e.path === p);
  assert.match(entry(model(root), 'src/users/name.mjs').stamp ?? '', /^\d+(?:\.\d+)?:\d+$/, 'settled files get a stamp');
  // The stamp is trusted: a recorded hash is used as it is while the size and time are the same.
  const m = model(root); const real = entry(m, 'src/users/name.mjs').sha256; entry(m, 'src/users/name.mjs').sha256 = 'a'.repeat(64);
  write(root, `${KNOWLEDGE_DIR}/model.json`, JSON.stringify(m)); assert.equal(fact(readKnowledge(ctx), 'tests:tests/name.test.mjs').status, 'current', 'not read again');
  entry(m, 'src/users/name.mjs').sha256 = real; write(root, `${KNOWLEDGE_DIR}/model.json`, JSON.stringify(m));
  // Same size, new content: the time differs, so it is hashed again and the facts that read it are stale.
  write(root, 'src/orders/total.mjs', 'export const total = (xs) => xs.reduce((a, b) => a + b, 1);\n');
  const k = readKnowledge(ctx); assert.equal(fact(k, 'tests:tests/tax.test.mjs').status, 'stale'); assert.deepEqual(fact(k, 'tests:tests/tax.test.mjs').changed, ['src/orders/total.mjs']);
  // Written a moment ago, so its time could still be shared with a later write: no stamp, it is always hashed.
  refreshKnowledge(ctx); assert.equal(entry(model(root), 'src/orders/total.mjs').stamp, undefined); assert.ok(entry(model(root), 'src/users/name.mjs').stamp);
});

test('evidence that leads outside the project is never current', (t) => {
  const { root, ctx } = project(t); refreshKnowledge(ctx);
  const away = tempDir(t); write(away, 'name.mjs', read(root, 'src/users/name.mjs')); const same = model(root).evidence.find((e) => e.path === 'src/users/name.mjs').sha256;
  let was = 'src/users/name.mjs';
  for (const p of [path.relative(root, path.join(away, 'name.mjs')).split(path.sep).join('/'), path.join(away, 'name.mjs')]) {
    const m = model(root); Object.assign(m.evidence.find((e) => e.path === was), { path: p, sha256: same }); was = p;
    write(root, `${KNOWLEDGE_DIR}/model.json`, JSON.stringify(m)); assert.deepEqual(validate(loadSchema('knowledge'), m), []);
    const k = readKnowledge(ctx); const f = fact(k, 'tests:tests/name.test.mjs');
    assert.equal(f.status, 'stale', `${p} has the same content, but is not in the project`); assert.deepEqual(f.changed, [p]);
    assert.ok(!currentFacts(k, 'tests').some((x) => x.id === f.id));
  }
});

test('stored facts are redacted: a token in a package script or a password in ARCHITECTURE.md is not written', (t) => {
  const token = `ghp_${'Q7w3E9r1T5y8U2i6O4p0'.repeat(2)}`; const hidden = ['Zx9Kq4', 'Lm7Np2Rt5'].join('');
  const { root, ctx } = makeProject(t, { files: { 'package.json': JSON.stringify({ name: 'sample', type: 'module', private: true, scripts: { deploy: `release --token ${token}`, build: 'node build.mjs' } }) } });
  write(root, '.devpilot/docs/ARCHITECTURE.md', `# Architecture\n\n- AC-1: Orders service, password = "${hidden}"\n`);
  const k = refreshKnowledge(ctx); assert.deepEqual(k.errors, []);
  const scripts = fact(k, 'builds:package.json#scripts'); assert.match(scripts.value.scripts.deploy, /^release --token \[redacted [^\]]+\]$/); assert.equal(scripts.value.scripts.build, 'node build.mjs');
  assert.match(fact(k, 'architecture:AC-1').value.text, /Orders service, password = "?\[redacted/);
  for (const f of [`${KNOWLEDGE_DIR}/model.json`, `${KNOWLEDGE_DIR}/history/v1.json`]) { const text = read(root, f); assert.ok(!text.includes(token), f); assert.ok(!text.includes(hidden), f); }
  // Redacted the same way each time, so an unchanged project adds no version.
  assert.equal(refreshKnowledge(ctx).changed, false); assert.equal(fact(readKnowledge(ctx), 'builds:package.json#scripts').status, 'current');
});

test('settings files with many blank lines are read in linear time', (t) => {
  // Before, "^\s*indent_style\s*=" and "^\s*\/\/.*$" took quadratic time: 20000 blank lines took over a second per pattern.
  const blank = ' \n'.repeat(60000);
  const { ctx } = makeProject(t, { files: { '.editorconfig': `root = true\n${blank}[*]\nindent_style = tab\n`, 'tsconfig.json': `${blank}// options\n{ "compilerOptions": { "strict": true } }\n`, 'CLAUDE.md': `#${blank}# Rules\n` } });
  const started = performance.now(); const k = refreshKnowledge(ctx); const ms = performance.now() - started;
  assert.deepEqual(fact(k, 'conventions:.editorconfig').value.settings, { indent_style: 'tab' }); assert.equal(fact(k, 'conventions:tsconfig.json').value.settings.strict, true);
  assert.equal(fact(k, 'conventions:CLAUDE.md').value.settings.title, 'Rules', 'a title is on the line of its #');
  assert.ok(ms < 10000, `${Math.round(ms)} ms`);
});
