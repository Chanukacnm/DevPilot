import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PACKED, packed, unzip, zip } from '../scripts/build-package.mjs';
import { tempDir } from './helpers.mjs';

test('the package format is stable, checked on reading and readable by other programs', (t) => {
  const files = [{ name: 'a.txt', mode: 0o644, data: Buffer.from('one') }, { name: 'bin/ü', mode: 0o755, data: Buffer.alloc(70_000, 'x') }]; const a = zip(files); assert.ok(a.equals(zip(files))); assert.deepEqual(unzip(a).map((f) => [f.name, f.mode, f.data.length]), [['a.txt', 0o644, 3], ['bin/ü', 0o755, 70_000]]);
  const bad = Buffer.from(a); bad[37] ^= 255; assert.throws(() => unzip(bad)); assert.throws(() => unzip(zip([{ name: '../x', mode: 0o644, data: Buffer.from('x') }])), /not an allowed path/);
  const dir = tempDir(t); fs.writeFileSync(path.join(dir, 'p.zip'), a); const tar = spawnSync(process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32/tar.exe') : 'unzip', process.platform === 'win32' ? ['-xf', 'p.zip'] : ['-q', 'p.zip'], { cwd: dir, encoding: 'utf8' }); assert.equal(tar.status, 0, tar.stderr); assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one');
});

test('the command line refuses unknown commands and works outside a project', (t) => {
  const run = (...a) => spawnSync(process.execPath, [path.resolve('bin/devpilot.mjs'), ...a], { cwd: tempDir(t), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } }); assert.equal(run('help').status, 0); const x = run('nonsense'); assert.notEqual(x.status, 0); assert.match(x.stderr + x.stdout, /help/); assert.match(run('status').stderr, /not set up/); assert.equal(run('doctor').status, 0);
});

test('the package holds the security policy, and its package.json names only scripts that are packed', () => {
  assert.ok(PACKED.test('SECURITY.md')); for (const f of ['ROADMAP.md', 'CONTRIBUTING.md', 'assets/branding/icon.png', 'assets/screenshots/dashboard-working-dark.webp']) assert.ok(PACKED.test(f), f); assert.ok(!PACKED.test('assets/other/x.png')); assert.ok(!PACKED.test('extensions/vscode/extension.js')); assert.ok(!PACKED.test('scripts/check.mjs')); assert.ok(!PACKED.test('tests/engine.test.mjs'));
  const p = JSON.parse(packed('package.json', Buffer.from(JSON.stringify({ name: 'x', scripts: { test: 'node --test', check: 'node scripts/check.mjs', demo: 'node examples/demo/run-demo.mjs' } }))).toString());
  assert.deepEqual(Object.keys(p.scripts), ['demo']); assert.equal(packed('README.md', Buffer.from('same')).toString(), 'same');
});
