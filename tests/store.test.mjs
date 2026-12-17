import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Store, withLock } from '../src/lib/store.mjs';
import { canonical, findSecrets, globsOverlap, insideRoot, matchesAny, redact } from '../src/lib/util.mjs';
import { tempDir } from './helpers.mjs';

const lib = pathToFileURL(path.resolve('src/lib/store.mjs')).href;

test('many processes writing at once lose nothing', async (t) => {
  const dir = tempDir(t); const code = `import { Store } from '${lib}'; const s = new Store(process.argv[1]); for (let i = 0; i < 15; i++) s.transact((d, emit) => { d.meta.n = (d.meta.n ?? 0) + 1; d.items['P' + process.argv[2] + '-' + i] = { id: i }; emit('x', { key: 'once' }); });`;
  const codes = await Promise.all([1, 2, 3, 4, 5].map((n) => new Promise((r) => spawn(process.execPath, ['--input-type=module', '-e', code, dir, String(n)], { stdio: 'inherit' }).on('close', r))));
  assert.deepEqual(codes, [0, 0, 0, 0, 0]); const s = new Store(dir); assert.equal(s.read().meta.n, 75); assert.equal(Object.keys(s.read().items).length, 75); assert.deepEqual(s.verify().problems, []); assert.equal(s.recent(500).filter((e) => e.type === 'x').length, 1, 'an event with a key is recorded once');
});

test('a write cut off by a crash is dropped, and a damaged snapshot is rebuilt', (t) => {
  const s = new Store(tempDir(t)); s.transact((d) => { d.meta.a = 1; }); s.transact((d) => { d.meta.a = 2; }); fs.appendFileSync(s.journalFile, '{"seq":3,"patch":{"meta/a":9'); assert.equal(s.read().meta.a, 2); s.transact((d) => { d.meta.b = 1; }); assert.deepEqual(s.verify().problems, []); fs.writeFileSync(s.snapshotFile, '{broken'); assert.equal(s.read().meta.a, 2); s.rebuildSnapshot(); assert.equal(s.verify().ok, true);
});

test('changes to the journal are detected', (t) => {
  const s = new Store(tempDir(t)); for (let i = 0; i < 3; i++) s.transact((d) => { d.meta.a = i; }); const text = fs.readFileSync(s.journalFile, 'utf8'); fs.writeFileSync(s.journalFile, text.replace('"meta/a":1', '"meta/a":7')); assert.match(s.verify().problems[0], /does not match its hash/);
  fs.writeFileSync(s.journalFile, text.split('\n').filter((_, i) => i !== 1).join('\n')); assert.equal(s.verify().ok, false);
});

test('a failed change leaves no trace', (t) => { const s = new Store(tempDir(t)); s.transact((d) => { d.meta.a = 1; }); assert.throws(() => s.transact((d) => { d.meta.a = 2; throw new Error('no'); }), /no/); assert.equal(s.read().meta.a, 1); assert.equal(fs.existsSync(s.lockFile), false); });
test('the lock of a process that no longer exists is taken over, and a live one is respected', (t) => { const f = path.join(tempDir(t), 'x.lock'); fs.writeFileSync(f, JSON.stringify({ pid: 999999, host: (process.env.COMPUTERNAME ?? ''), token: 'old', at: 0 })); const os = JSON.parse(fs.readFileSync(f)); os.host = undefined; fs.utimesSync(f, 1, 1); assert.equal(withLock(f, () => 5), 5); withLock(f, () => assert.throws(() => withLock(f, () => 1, { timeoutMs: 80 }), /locked/)); });
test('state from a newer version is refused', (t) => { const s = new Store(tempDir(t)); s.transact((d) => { d.meta.a = 1; }); const v = JSON.parse(fs.readFileSync(s.snapshotFile)); v.schema = 99; fs.writeFileSync(s.snapshotFile, JSON.stringify(v)); assert.throws(() => s.read(), /newer version/); });

test('paths, patterns and secrets', (t) => {
  const dir = tempDir(t); const other = tempDir(t); fs.symlinkSync(other, path.join(dir, 'link'), 'junction'); for (const p of ['../x', 'a/../../x', 'link/x', 'C:/Windows/x', '/etc/x']) assert.throws(() => insideRoot(dir, p), /outside/, p); assert.equal(insideRoot(dir, 'a/b.txt').rel, 'a/b.txt');
  assert.ok(matchesAny('src/a/b.ts', 'src/**')); assert.ok(matchesAny('x.test.js', '**/*.{test,spec}.js')); assert.equal(matchesAny('src/ab.ts', 'src/a?/x'), false); assert.ok(globsOverlap('src/**', 'src/a.js')); assert.equal(globsOverlap('src/**', 'tests/a.js'), false); assert.ok(globsOverlap('src/a*', 'src/ab/**'));
  const tok = `gh${'p_'}${'a1B2'.repeat(9)}`; assert.equal(findSecrets(`x = "${tok}"`)[0].kind, 'source-host token'); assert.equal(redact(`token ${tok} end`), 'token [redacted source-host token] end'); assert.equal(findSecrets('password: "change-me-please"').length, 0); assert.equal(canonical({ b: 1, a: [2, { d: 1, c: null }] }), canonical({ a: [2, { c: null, d: 1 }], b: 1 }));
});

test('an entry set to null is gone in the snapshot and in the journal', (t) => {
  const s = new Store(tempDir(t)); s.transact((d) => { d.meta.a = { x: 1 }; d.meta.b = 1; }); s.transact((d) => { d.meta.a = null; d.meta.c = null; }); assert.equal('a' in s.read().meta, false); assert.deepEqual(s.verify(), { ok: true, entries: 2, problems: [] });
});
