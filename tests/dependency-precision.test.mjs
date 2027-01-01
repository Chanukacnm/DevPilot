// Dependency analysis that stays precise without leaving anything out: module paths built from parts that can be worked out,
// files that are only read or mentioned, and doubts kept to the files that have them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tempDir, write } from './helpers.mjs';
import { ImpactGraph } from '../src/lib/impact.mjs';

/** The closure of the test in a project made of `files`. */
function closure(t, files, file = Object.keys(files).find((f) => /\.test\./.test(f))) {
  const dir = tempDir(t); for (const [f, s] of Object.entries(files)) write(dir, f, s);
  const c = new ImpactGraph(dir, Object.keys(files), {}).closure({ id: file, file, command: ['node', '--test', file] });
  return { files: [...c.files].sort(), present: [...c.present ?? []].sort(), uncertain: c.uncertain };
}
const T = "import test from 'node:test'; import path from 'node:path'; import fs from 'node:fs'; import os from 'node:os'; import { fileURLToPath, pathToFileURL } from 'node:url'; import { createRequire } from 'node:module'; import { spawnSync, execFileSync } from 'node:child_process';\nconst here = path.dirname(fileURLToPath(import.meta.url)); const root = path.resolve(here, '..');\n";
const lib = { 'lib/a.mjs': "import './b.mjs';\nexport const a = 1;\n", 'lib/b.mjs': 'export const b = 2;\n', 'lib/c.cjs': "require('./b.mjs'); module.exports = 3;\n", 'other/z.mjs': 'export const z = 0;\n' };

test('a module path built from the module\'s own folder, fixed names, constants and path functions is worked out', (t) => {
  const cases = {
    'path.join and pathToFileURL': "await import(pathToFileURL(path.join(root, 'lib', 'a.mjs')).href);",
    'new URL beside the module': "await import(new URL('../lib/a.mjs', import.meta.url).href);",
    'a constant of the file': "const LIB = path.join(root, 'lib'); await import(pathToFileURL(path.join(LIB, 'a.mjs')).href);",
    'a file: address': "const f = path.join(root, 'lib', 'a.mjs'); await import(`file:///${f.replace(/\\\\/g, '/')}`);",
    'a wrapper called with fixed names': "const load = (p) => import(pathToFileURL(path.join(root, p)).href);\nawait load('lib/a.mjs');",
    'createRequire, called at once': "createRequire(import.meta.url)(path.join(root, 'lib', 'a.mjs'));",
  };
  for (const [name, code] of Object.entries(cases)) {
    const c = closure(t, { ...lib, 'tests/x.test.mjs': `${T}${code}\ntest('x', () => {});\n` });
    assert.equal(c.uncertain, null, name);
    assert.ok(c.files.includes('lib/a.mjs') && c.files.includes('lib/b.mjs'), `${name}: the module and what it imports`);
    assert.ok(!c.files.includes('other/z.mjs'), `${name}: nothing else`);
  }
  // Only the end of the path is known (the working folder): every file that ends like it counts.
  const end = closure(t, { ...lib, 'plugins/alpha.mjs': "import '../lib/a.mjs';\n", 'x/plugins/alpha.mjs': '', 'tests/x.test.mjs': `${T}await import(pathToFileURL(path.join(process.cwd(), 'plugins', 'alpha.mjs')).href);\n` });
  assert.equal(end.uncertain, null); for (const f of ['plugins/alpha.mjs', 'x/plugins/alpha.mjs', 'lib/a.mjs', 'lib/b.mjs']) assert.ok(end.files.includes(f), f);
  // A module the test writes into a temporary folder is not the project's.
  const tmp = closure(t, { ...lib, 'tests/x.test.mjs': `${T}const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-')); const file = path.join(dir, 'm.mjs'); fs.writeFileSync(file, 'export {}'); await import(pathToFileURL(file).href);\n` });
  assert.equal(tmp.uncertain, null, 'a temporary module');
});

test('a module path that cannot be worked out stays a doubt, and the check then covers the whole project', (t) => {
  const cases = {
    'a name from outside': 'await import(process.argv[2]);',
    'an unknown last part': "const name = process.env.MOD; await import(pathToFileURL(path.join(root, 'lib', name)).href);",
    'a wrapper passed on as a value': "const load = (p) => import(pathToFileURL(path.join(root, p)).href);\nawait Promise.all(['lib/a.mjs'].map(load));",
    'a wrapper called with a computed name': "const load = (p) => import(pathToFileURL(path.join(root, p)).href);\nawait load(process.env.MOD);",
    'a listed folder': "for (const f of fs.readdirSync(path.join(root, 'lib'))) await import(pathToFileURL(path.join(root, 'lib', f)).href);",
    'a name bound twice': "let target = path.join(root, 'lib', 'a.mjs'); target = process.env.MOD; await import(pathToFileURL(target).href);",
    'a parameter that shadows a constant': "const f = path.join(root, 'lib', 'a.mjs');\nconst run = async (f) => import(pathToFileURL(f).href);\nawait run(process.env.MOD);",
    'a path that names no file': "await import(pathToFileURL(path.join(root, 'lib', 'missing.mjs')).href);",
    'a wrapper whose parameter gets a new value': "const ALIAS = JSON.parse(process.env.A);\nfunction load(name) { name = ALIAS[name] ?? name; return import(pathToFileURL(path.join(root, 'lib', name)).href); }\nawait load('a.mjs');",
    'a constant that goes on over a line break': "const sub = process.env.SUB;\nconst target = path.join(root, 'lib')\n  + path.sep + sub;\nawait import(pathToFileURL(target).href);",
    'a temporary copy of the project': "const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-')); fs.cpSync(root, work, { recursive: true });\nawait import(pathToFileURL(path.join(work, 'lib', 'a.mjs')).href);",
    'a named callback': "process.argv.slice(2).forEach(function load(name) { import(pathToFileURL(path.join(root, 'lib', name)).href); });",
    'an event handler': "process.on('message', async function onMessage(spec) { await import(spec); });",
    'an inner parameter with the wrapper parameter\'s name': "const names = process.argv.slice(2);\nfunction load(name) { return names.map((name) => import(pathToFileURL(path.join(root, 'lib', name)).href)); }\nawait load('a.mjs');",
    'a for head that assigns the parameter': "const names = process.argv.slice(2);\nasync function load(name) { for (name of names) await import(pathToFileURL(path.join(root, 'lib', name)).href); }\nawait load('a.mjs');",
    'a destructuring assignment to the parameter': "async function load(name) { [name] = process.argv.slice(2); return import(pathToFileURL(path.join(root, 'lib', name)).href); }\nawait load('a.mjs');",
    'a wrapper call inside a template': "const load = (name) => import(pathToFileURL(path.join(root, 'lib', name)).href);\nawait load('a.mjs'); console.log(`${await load(process.env.P)}`);",
    'a copy by a shell command': "const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-')); execFileSync(`cp -r ${root} ${work}`, { shell: true });\nawait import(pathToFileURL(path.join(work, 'lib', 'a')).href);",
    'resolve that is not from node:path': "const resolve = (s, base) => new URL(s, base).href;\nawait import(resolve(process.env.MOD, import.meta.url));",
  };
  for (const [name, code] of Object.entries(cases)) {
    const c = closure(t, { ...lib, 'tests/x.test.mjs': `${T}${code}\ntest('x', () => {});\n` });
    assert.match(String(c.uncertain), /computed name|could not be found/, name);
    assert.ok(c.files.includes('other/z.mjs'), `${name}: the whole project`);
  }
  // A function that loads its parameter and that other modules can call: its calls here are not all of them.
  const loaders = {
    'an exported function': "import path from 'node:path';\nexport function load(name) { return import(path.join(import.meta.dirname, '..', 'lib', name)); }\n",
    'an exported arrow function': "import path from 'node:path';\nexport const load = (name) => import(path.join(import.meta.dirname, '..', 'lib', name));\n",
    'a default export': "export default async function load(spec) { return import(spec); }\n",
    'an exported function also called here with a fixed name': "import path from 'node:path';\nexport function load(name) { return import(path.join(import.meta.dirname, '..', 'lib', name)); }\nawait load('b.mjs');\n",
  };
  for (const [name, code] of Object.entries(loaders)) {
    const c = closure(t, { ...lib, 'src/loader.mjs': code, 'tests/x.test.mjs': "import load, * as all from '../src/loader.mjs';\nawait (all.load ?? load)(process.env.X);\n" });
    assert.match(String(c.uncertain), /computed name/, name); assert.ok(c.files.includes('other/z.mjs'), `${name}: the whole project`);
  }
  const cjs = closure(t, { ...lib, 'src/loader.cjs': "const path = require('path');\nmodule.exports = function load(name) { return require(path.join(__dirname, '..', 'lib', name)); };\n", 'tests/x.test.cjs': "require('../src/loader.cjs')(process.env.X);\n" }, 'tests/x.test.cjs');
  assert.match(String(cjs.uncertain), /computed name/, 'module.exports = function');
});

test('a path whose parts are bound again, or a program started through a shell, a template or a loader option, still reaches what it runs', (t) => {
  const run = { 'tool/index.mjs': "import '../lib/a.mjs';\n", 'bin/cli.mjs': "import '../lib/b.mjs';\n", 'x/index.mjs': '' };
  const cases = {
    'for await binds the name again': ["const dir = path.join(root, 'other');\nasync function main(dirs) { for await (const dir of dirs) await import(pathToFileURL(path.join(dir, 'index.mjs')).href); }\nawait main(process.argv.slice(2));", ['tool/index.mjs', 'x/index.mjs']],
    'a default value binds the name again': ["const dir = path.join(root, 'other');\nasync function main(dir = process.cwd()) { await import(pathToFileURL(path.join(dir, 'index.mjs')).href); }\nawait main(process.argv[2]);", ['tool/index.mjs', 'x/index.mjs']],
    'the file defines __dirname': ["const __dirname = path.resolve(process.env.ROOT);\nawait import(pathToFileURL(path.join(__dirname, 'tool', 'index.mjs')).href);", ['tool/index.mjs', 'lib/a.mjs']],
    'exec behind sh -c': ["spawnSync('sh', ['-c', 'exec node ./tool/index.mjs']);", ['tool/index.mjs', 'lib/a.mjs']],
    'cd, then node': ["const cases = [{ cmd: 'cd tool && node index.mjs --flag' }];\nfor (const c of cases) execFileSync(c.cmd, { shell: true, cwd: root });", ['tool/index.mjs', 'lib/a.mjs']],
    'NODE_OPTIONS': ["const env = { ...process.env, NODE_OPTIONS: '--import ./tool/index.mjs' };\nspawnSync(process.execPath, ['-e', '0'], { env, cwd: root });", ['tool/index.mjs', 'lib/a.mjs']],
    'a file with an unknown folder in a template': ["const bin = path.join(root, 'bin');\nexecFileSync(process.execPath, [`${bin}/cli.mjs`, 'status']);", ['bin/cli.mjs', 'lib/b.mjs']],
    'a constant template': ["const CLI = `${root}/bin/cli.mjs`;\nspawnSync(process.execPath, [CLI, 'x']);", ['bin/cli.mjs', 'lib/b.mjs']],
    'a temporary folder inside the project: every file that ends like it': ["const work = fs.mkdtempSync(path.join(root, 'tmp-'));\nawait import(pathToFileURL(path.join(work, 'a.mjs')).href);", ['lib/a.mjs', 'lib/b.mjs']],
    'a script with a changing name in a template': ["const name = process.env.CMD;\nspawnSync(process.execPath, [`${root}/bin/${name}.mjs`, 'x']);", ['bin/cli.mjs', 'lib/b.mjs']],
    'a constant template with a changing name': ["const name = process.env.CMD; const CLI = `${root}/bin/${name}.mjs`;\nspawnSync(process.execPath, [CLI, 'x']);", ['bin/cli.mjs', 'lib/b.mjs']],
    'a template part holding a regular expression with a quote': ["const e = 'x'; spawnSync(process.execPath, [`${root}/bin/${e.replace(/[\"]/g, '')}cli.mjs`]);\nimport '../lib/a.mjs';", ['lib/a.mjs']],
    'a folder joined inside a template': ["execFileSync(`node ${path.join(root, 'tool')} --x`, { shell: true });", ['tool/index.mjs', 'lib/a.mjs']],
  };
  for (const [name, [code, need]] of Object.entries(cases)) {
    const c = closure(t, { ...lib, ...run, 'tests/x.test.mjs': `${T}${code}\ntest('x', () => {});\n` });
    for (const f of need) assert.ok(c.uncertain || c.files.includes(f), `${name}: ${f}`);
  }
});

test('files that are only read or mentioned count by their content; what they use counts only when something runs them', (t) => {
  const tool = { 'tool/index.mjs': "import '../lib/a.mjs';\nconst m = await import(process.argv[2]);\n" };
  // A folder named in a message: its files are in the check, but their doubts and imports are not.
  const said = closure(t, { ...lib, ...tool, 'src/cli.mjs': "export const help = 'Build the package from tool/ first, then run it.';\n", 'tests/x.test.mjs': `${T}import '../src/cli.mjs';\n` });
  assert.equal(said.uncertain, null); assert.ok(said.files.includes('tool/index.mjs'), 'its content counts'); assert.ok(!said.files.includes('lib/a.mjs'), 'what it imports does not');
  // A folder listed by a file that starts no program, and files that fit a pattern, are read: content only. (A single named file
  // is still followed: a file that is read can be run in other ways.)
  const read = closure(t, { ...lib, ...tool, 'src/scan.mjs': "import fs from 'node:fs'; import path from 'node:path';\nexport const scan = (dir) => fs.readdirSync(path.join(dir, 'tool')).concat(['tool/**']);\n", 'tests/x.test.mjs': `${T}import '../src/scan.mjs';\n` });
  assert.equal(read.uncertain, null); assert.ok(read.files.includes('tool/index.mjs'));
  // Run: named in the arguments of a call that runs something, or listed by a file that starts programs, also through a constant.
  const runs = {
    'spawn arguments': "spawnSync(process.execPath, [path.join(root, 'tool', 'index.mjs')]);",
    'a folder in spawn arguments': "spawnSync(process.execPath, ['--test', 'tool']);",
    'a listed folder whose files are started': "const dir = path.join(root, 'tool'); const list = fs.readdirSync(dir); for (const f of list) { const file = path.join(dir, f); execFileSync(process.execPath, [file]); }",
    'a command line': "const cmd = 'node tool/index.mjs --check';\nspawnSync(cmd, { shell: true });",
  };
  for (const [name, code] of Object.entries(runs)) {
    const c = closure(t, { ...lib, ...tool, 'tests/x.test.mjs': `${T}${code}\ntest('x', () => {});\n` });
    assert.ok(c.files.includes('lib/a.mjs') && c.files.includes('lib/b.mjs'), `${name}: what the started program imports belongs to the check`);
    assert.match(String(c.uncertain), /computed name/, `${name}: and its doubt too`);
  }
  // Markdown mentions what it names: a linked module counts by its content.
  const md = closure(t, { ...lib, ...tool, 'docs/guide.md': 'See <a href="../tool/index.mjs">the tool</a>.\n', 'tests/x.test.mjs': `${T}const guide = fs.readFileSync(path.join(root, 'docs', 'guide.md'), 'utf8');\n` });
  assert.equal(md.uncertain, null); assert.ok(md.files.includes('docs/guide.md') && md.files.includes('tool/index.mjs')); assert.ok(!md.files.includes('lib/a.mjs'));
});

test('text that a test writes as a fixture is not read as the test\'s own code', (t) => {
  const c = closure(t, { ...lib, 'tests/x.test.mjs': `${T}fs.writeFileSync(path.join(os.tmpdir(), 'f.mjs'), "import fs from 'node:fs'; for (const f of fs.readdirSync('.')) fs.readFileSync(f);");\nimport '../lib/a.mjs';\n` });
  assert.equal(c.uncertain, null); assert.ok(!c.files.includes('other/z.mjs'));
  // A template whose parts hold a quoted backtick or a regular expression with quotes: the rest of the file is still read.
  const tricky = closure(t, { ...lib, 'tests/x.test.mjs': `${T}const e = 'x'; const s = \`\${'a(\`'.repeat(3)}\${e.replace(/[()"]/g, '')}\`;\nimport '../lib/a.mjs';\nawait import(process.argv[2]);\n` });
  assert.ok(tricky.files.includes('lib/a.mjs'), 'the import after the template'); assert.match(String(tricky.uncertain), /computed name/, 'and the computed one');
});

test('a VS Code extension gets the vscode module from the editor', (t) => {
  const c = closure(t, { 'ext/package.json': JSON.stringify({ name: 'ext', engines: { vscode: '^1.90.0' } }), 'ext/extension.js': "const vscode = require('vscode');\nrequire('./lib/model.js');\n", 'ext/lib/model.js': '', 'tests/x.test.mjs': "import '../ext/extension.js';\n" });
  assert.equal(c.uncertain, null); assert.ok(c.files.includes('ext/lib/model.js'));
  const plain = closure(t, { 'ext/package.json': JSON.stringify({ name: 'ext' }), 'ext/extension.js': "require('vscode');\n", 'tests/x.test.mjs': "import '../ext/extension.js';\n" });
  assert.match(String(plain.uncertain), /vscode/, 'elsewhere it is still a doubt');
});

test('a path that a file only writes, makes or removes is output; a folder that markdown mentions counts by the names of its files', (t) => {
  const tool = { 'tool/index.mjs': "import '../lib/a.mjs';\nconst m = await import(process.argv[2]);\n" };
  const writes = {
    'writeFileSync': "fs.writeFileSync(path.join(root, 'tool', 'index.mjs'), 'export {}');",
    'a write helper': "const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);\nwrite(root, 'tool/index.mjs', \"import '../other/z.mjs';\");",
    'mkdir and rm': "fs.mkdirSync(path.join(root, 'tool'), { recursive: true }); fs.rmSync('tool/index.mjs', { force: true });",
  };
  for (const [name, code] of Object.entries(writes)) {
    const c = closure(t, { ...lib, ...tool, 'tests/x.test.mjs': `${T}${code}\ntest('x', () => {});\n` });
    assert.equal(c.uncertain, null, name); assert.ok(!c.files.includes('tool/index.mjs') && !c.files.includes('other/z.mjs'), `${name}: nothing it writes is read`);
  }
  // A path that is also read, or a call whose argument reads a file, still counts.
  const keeps = {
    'read, then written': "const t = fs.readFileSync('tool/index.mjs', 'utf8'); fs.writeFileSync('tool/index.mjs', t);",
    'written with what another file holds': "fs.writeFileSync(path.join(os.tmpdir(), 'copy.mjs'), fs.readFileSync(path.join(root, 'tool', 'index.mjs')));",
    'written, then run': "fs.writeFileSync(path.join(root, 'tool', 'index.mjs'), 'x'); spawnSync(process.execPath, [path.join(root, 'tool', 'index.mjs')]);",
  };
  for (const [name, code] of Object.entries(keeps)) {
    const c = closure(t, { ...lib, ...tool, 'tests/x.test.mjs': `${T}${code}\ntest('x', () => {});\n` });
    assert.ok(c.files.includes('tool/index.mjs'), `${name}: the file counts`);
  }
  // Markdown that mentions a folder: a check that reads the page depends on which files are there, not on what they hold.
  const files = { ...lib, ...tool, 'docs/guide.md': 'Build it from `tool/` first.\n', 'tests/x.test.mjs': `${T}const guide = fs.readFileSync(path.join(root, 'docs', 'guide.md'), 'utf8');\n` };
  const md = closure(t, files);
  assert.equal(md.uncertain, null); assert.ok(md.files.includes('docs/guide.md')); assert.ok(!md.files.includes('tool/index.mjs'), 'not by content'); assert.ok(md.present.includes('tool/index.mjs'), 'by its name');
  const print = (extra = {}, changed = {}) => { const dir = tempDir(t); const all = { ...files, ...extra }; for (const [f, s] of Object.entries({ ...all, ...changed })) write(dir, f, s); const file = 'tests/x.test.mjs'; return new ImpactGraph(dir, Object.keys(all), {}).contentHash({ id: file, file, command: ['node', '--test', file] }); };
  const base = print();
  assert.equal(print({}, { 'tool/index.mjs': 'export const changed = 1;\n' }), base, 'a changed file in the folder keeps the fingerprint');
  assert.notEqual(print({ 'tool/extra.mjs': '' }), base, 'a file added to the folder changes it');
  assert.notEqual(print({}, { 'docs/guide.md': 'Build it from `tool/` first, then test.\n' }), base, 'and so does a changed page');
});
