import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { git, tempDir, write } from './helpers.mjs';
import { Git } from '../src/lib/git.mjs';
import { databases, devEnvText, envNames, isEnvFile, planDevEnv, writeDevEnv } from '../src/lib/devenv.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs');
const SECRET = ['x7Rk2', 'x7Rk2', 'Zq9Lm4'].join('');

function app(t, files = {}) {
  const root = tempDir(t); git(root, 'init', '-q', '-b', 'main');
  const all = {
    'package.json': JSON.stringify({ name: 'shop', engines: { node: '>=22' }, dependencies: { pg: '^8.0.0', ioredis: '^5.0.0', knex: '^3.0.0' }, scripts: { test: 'node --test', 'db:up': 'make db' } }),
    'package-lock.json': '{}\n',
    'src/db.mjs': "export const url = process.env.DATABASE_URL;\nconst port = process.env['PORT'] ?? 3000;\nconst home = process.env.HOME;\n",
    'src/mail.ts': 'const key = import.meta.env.VITE_MAIL_KEY;\n',
    'worker/job.py': "import os\nqueue = os.environ.get('QUEUE_NAME')\n",
    'migrations/20240101_init.js': 'exports.up = (knex) => knex.schema.createTable("a", () => {});\nexports.down = (knex) => knex.schema.dropTable("a");\n',
    '.env': `DATABASE_URL=${['postgres://app', SECRET].join(':')}@localhost/app\nONLY_IN_ENV_FILE=1\n`,
    ...files,
  };
  for (const [f, text] of Object.entries(all)) write(root, f, text);
  return root;
}

test('variable names come from the code; values never do, and .env files are never opened', (t) => {
  const root = app(t);
  const r = envNames(root, ['src/db.mjs', 'src/mail.ts', 'worker/job.py', '.env']);
  assert.deepEqual(r.names.map((n) => n.name), ['DATABASE_URL', 'PORT', 'QUEUE_NAME', 'VITE_MAIL_KEY'], 'HOME is set by the machine, ONLY_IN_ENV_FILE only by the .env file');
  assert.deepEqual(r.names[0].files, ['src/db.mjs']);
  assert.ok(isEnvFile('.env') && isEnvFile('config/.env.production') && !isEnvFile('.env.example'));
  const plan = planDevEnv(root, { git: new Git(root) });
  const env = plan.proposals.find((p) => p.file === '.env.example');
  assert.match(env.text, /^DATABASE_URL=$/m); assert.match(env.text, /^POSTGRES_PASSWORD=$/m, 'the local database needs its password, which the developer sets');
  assert.doesNotMatch(JSON.stringify(plan), new RegExp(SECRET), 'no value from .env appears anywhere'); assert.doesNotMatch(JSON.stringify(plan), /ONLY_IN_ENV_FILE/);
});

test('a local database, dev container, instructions and scripts follow the detected stack', (t) => {
  const root = app(t); const plan = planDevEnv(root, { git: new Git(root) });
  assert.deepEqual(plan.databases.map((d) => d.engine), ['postgres', 'redis']); assert.equal(plan.migrationTool, 'knex');
  const compose = plan.proposals.find((p) => p.file === 'docker-compose.yml').text;
  assert.match(compose, /image: postgres:16-alpine/); assert.match(compose, /image: redis:7-alpine/); assert.match(compose, /"127\.0\.0\.1:5432:5432"/);
  assert.match(compose, /POSTGRES_PASSWORD: \$\{POSTGRES_PASSWORD:\?/, 'the password is required from .env, never written');
  const dc = JSON.parse(plan.proposals.find((p) => p.file === '.devcontainer/devcontainer.json').text);
  assert.equal(dc.image, 'mcr.microsoft.com/devcontainers/javascript-node:22'); assert.equal(dc.postCreateCommand, 'npm ci'); assert.deepEqual(dc.forwardPorts, [5432, 6379]);
  assert.match(plan.proposals.find((p) => p.file === 'DEVELOPMENT.md').text, /knex migrate:latest/);
  assert.deepEqual(plan.scripts.map((s) => [s.name, s.exists]), [['db:up', true], ['db:down', false], ['db:migrate', false]], 'a script the project has is kept');
  assert.ok(plan.proposals.find((p) => p.file === '.gitignore'), 'a missing .gitignore is proposed with .env in it');
  const text = devEnvText(plan); assert.match(text, /dry run/); assert.match(text, /Nothing was installed or started/);
  const py = tempDir(t); write(py, 'requirements.txt', 'Django==5.0\npsycopg[binary]==3.1\n'); write(py, 'app/migrations/0001_initial.py', 'operations = []\n');
  const p2 = planDevEnv(py); assert.deepEqual(p2.databases.map((d) => d.engine), ['postgres']); assert.match(JSON.parse(p2.proposals.find((p) => p.file === '.devcontainer/devcontainer.json').text).image, /python:3\.12/);
  assert.match(p2.proposals.find((p) => p.file === 'DEVELOPMENT.md').text, /python manage\.py migrate/);
  const prisma = tempDir(t); write(prisma, 'prisma/schema.prisma', 'generator client {\n  provider = "prisma-client-js"\n}\ndatasource db {\n  provider = "mysql"\n  url = env("DATABASE_URL")\n}\n');
  assert.deepEqual(databases(prisma, ['prisma/schema.prisma']).map((d) => d.engine), ['mysql']);
});

test('the dry run writes nothing; --write creates only missing files inside the project and never overwrites one', (t) => {
  const root = app(t, { 'docker-compose.yml': 'services: {}\n', '.gitignore': 'node_modules\n' });
  const before = fs.readdirSync(root).sort(); const plan = planDevEnv(root, { git: new Git(root) });
  assert.deepEqual(fs.readdirSync(root).sort(), before, 'planning writes nothing');
  assert.equal(plan.proposals.find((p) => p.file === 'docker-compose.yml').exists, true); assert.ok(plan.notes.some((n) => /does not exclude \.env/.test(n)));
  // A file that appears between the plan and the write is not overwritten either.
  write(root, 'DEVELOPMENT.md', 'Our own notes\n');
  const written = writeDevEnv(root, plan);
  assert.deepEqual(written.filter((w) => w.written).map((w) => w.file).sort(), ['.devcontainer/devcontainer.json', '.env.example']);
  assert.equal(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'), 'services: {}\n'); assert.equal(fs.readFileSync(path.join(root, 'DEVELOPMENT.md'), 'utf8'), 'Our own notes\n');
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), 'node_modules\n'); assert.match(fs.readFileSync(path.join(root, '.env'), 'utf8'), /ONLY_IN_ENV_FILE/, '.env is untouched');
  assert.match(written.find((w) => w.file === 'DEVELOPMENT.md').why, /never overwritten/);
  const again = writeDevEnv(root, planDevEnv(root, { git: new Git(root) })); assert.equal(again.filter((w) => w.written).length, 0, 'a second run creates nothing');
  assert.throws(() => writeDevEnv(root, { proposals: [{ file: '../outside.txt', exists: false, text: 'x' }] }), /outside the project/);
  assert.equal(fs.existsSync(path.join(root, '..', 'outside.txt')), false);
});

test('devpilot env is a dry run by default and --write creates the missing files', (t) => {
  const root = app(t);
  const run = (...args) => spawnSync(process.execPath, [CLI, 'env', ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  const dry = run(); assert.equal(dry.status, 0, dry.stderr); assert.match(dry.stdout, /new {6}docker-compose\.yml/); assert.equal(fs.existsSync(path.join(root, 'docker-compose.yml')), false);
  const wrote = run('--write'); assert.equal(wrote.status, 0, wrote.stderr); assert.match(wrote.stdout, /created  docker-compose\.yml/);
  for (const f of ['.env.example', 'docker-compose.yml', '.devcontainer/devcontainer.json', 'DEVELOPMENT.md', '.gitignore']) assert.ok(fs.existsSync(path.join(root, f)), f);
  const json = JSON.parse(run('--json').stdout); assert.ok(json.proposals.every((p) => p.exists)); assert.equal(json.written, null);
});
