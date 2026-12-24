// Re-review of batch 3, finding N3: a SQL "down" marker of goose, dbmate or sql-migrate is honoured only when the project
// really uses that runner. A word in a comment, a description or any other text is no evidence, and the markers count
// only where the runner reads them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { git, makeProject, write } from './helpers.mjs';
import { analyseMigration, changedMigrations, checkMigrations, classifyMigration, listMigrations, runnerFinder } from '../src/lib/migrations.mjs';

const GOOSE = '-- +goose Up\nSELECT 1;\n-- +goose Down\nDROP TABLE users;\n';
const DBMATE = '-- migrate:up\nSELECT 1;\n-- migrate:down\nDROP TABLE users;\n';
const SQL_MIGRATE = '-- +migrate Up\nSELECT 1;\n-- +migrate Down\nDROP TABLE users;\n';
/** The runners found for a migration in db/migrations/ of a project made of `files` (name to text). */
const found = (files) => runnerFinder((f) => files[f] ?? null)('db/migrations/001.sql').sort();
const analyse = (text, runners) => analyseMigration('migrations/002.sql', text, { ...classifyMigration('migrations/002.sql'), runners });

// ---- evidence that does not count ---------------------------------------------------------------------------------------

test('N3: a runner named in a Makefile comment, an echo or a variable is no evidence', () => {
  assert.deepEqual(found({ Makefile: '# we moved off goose\nmigrate:\n\t./scripts/migrate.sh\n' }), []);
  assert.deepEqual(found({ Makefile: 'migrate:\n\t# goose up was here\n\t@echo "run goose up or dbmate up or sql-migrate up"\n' }), []);
  assert.deepEqual(found({ Makefile: 'TOOLS = \\\n\tgoose\n\nGOOSE := goose\n' }), [], 'a continued variable definition is not a recipe');
  assert.deepEqual(found({ Makefile: 'define HELP\n\tgoose up\nendef\n' }), [], 'a define block is not a recipe');
  assert.deepEqual(found({ Makefile: 'define HELP\nmigrate:\n\tgoose up\nendef\n' }), [], 'nor is a rule written inside a define block');
  assert.deepEqual(found({ Makefile: '\tgoose up\n' }), [], 'a tab-led line outside a rule is not a recipe');
  for (const assign of ['GOOSE := goose', 'GOOSE ::= goose', 'GOOSE ?= goose', 'export GOOSE = goose']) assert.deepEqual(found({ Makefile: `migrate:\n\t./migrate.sh\n${assign}\n\tgoose up\n` }), [], `${assign} ends the recipe`);
  assert.deepEqual(found({ Makefile: 'migrate:\n\tTOOL=bin/goose ./migrate.sh\n\tX=a/goose up\n' }), [], 'a variable value that ends in /goose is not the command');
});

test('N3: a runner named in a compose file comment, a command or a block of text is no evidence', () => {
  const compose = 'services:\n  # dbmate and goose were replaced by flyway\n  db:\n    image: postgres:16 # not amacneil/dbmate\n  migrate:\n    image: example.invalid/tools:1\n    command: goose up\n    entrypoint: |\n      image: amacneil/dbmate\n';
  for (const name of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) assert.deepEqual(found({ [name]: compose }), [], name);
  assert.deepEqual(found({ 'compose.yml': 'services:\n  m:\n    image: example.invalid/dbmate-fork:2\n' }), [], 'another image whose name only contains the word');
  assert.deepEqual(found({ 'compose.yml': 'services:\n  m:\n    image: alpine:3\n    command:\n      - |\n        image: amacneil/dbmate\n' }), [], 'text in a block scalar of a list');
});

test('N3: package.json, go.mod and dbconfig.yml count only for a real dependency or configuration', () => {
  assert.deepEqual(found({ 'package.json': '{"name":"x","description":"we do not use dbmate","scripts":{"dbmate":"echo no"},"keywords":["goose","sql-migrate"]}' }), []);
  assert.deepEqual(found({ 'package.json': '{"name":"x","peerDependenciesMeta":{"dbmate":{}},"dependencies":{"not-dbmate":"1"}}' }), []);
  assert.deepEqual(found({ 'package.json': '{ not json, dbmate' }), [], 'text that does not parse is no evidence');
  assert.deepEqual(found({ Gemfile: "source 'https://rubygems.org'\n# dbmate, goose, sql-migrate\n" }), []);
  assert.deepEqual(found({ '.dbmate': '' }), [], 'dbmate reads no .dbmate file');
  assert.deepEqual(found({ 'go.mod': 'module x\n\n// require github.com/pressly/goose/v3 v3.20.0\n// github.com/rubenv/sql-migrate, github.com/amacneil/dbmate\n' }), [], 'a comment in go.mod');
  assert.deepEqual(found({ 'go.mod': 'module x\n\nrequire (\n\tgithub.com/pressly/goose/v3 v3.20.0 // indirect\n)\n' }), [], 'an indirect dependency is used by a dependency, not by the project');
  assert.deepEqual(found({ 'go.mod': 'module x\n\nreplace github.com/pressly/goose/v3 => ../goose\nexclude github.com/rubenv/sql-migrate v1.0.0\nrequire github.com/pressly/goosey v1.0.0\n' }), []);
  assert.deepEqual(found({ 'dbconfig.yml': '# sql-migrate settings were removed\nname: x\n' }), [], 'a dbconfig.yml in another shape');
  assert.deepEqual(found({ 'dbconfig.yml': 'development:\n  dialect: notadialect\n  datasource: x\n' }), [], 'a dialect sql-migrate does not have');
});

test('N3: with only a Makefile comment naming goose, a DROP after the down marker still needs the typed approval', (t) => {
  const { ctx, root } = makeProject(t, { files: { Makefile: '# we moved off goose\nmigrate:\n\t./scripts/migrate.sh\n', 'docker-compose.yml': 'services:\n  db:\n    image: postgres:16 # goose and dbmate are gone\n' } });
  write(root, 'migrations/002_cleanup.sql', GOOSE); write(root, 'migrations/003_cleanup.sql', DBMATE);
  const r = checkMigrations(ctx); assert.equal(r.gate.ok, false);
  for (const file of ['migrations/002_cleanup.sql', 'migrations/003_cleanup.sql']) {
    const reason = r.gate.reasons.find((x) => x.code === 'MIGRATION_APPROVAL' && x.file === file);
    assert.ok(reason, `${file}: ${JSON.stringify(r.gate.reasons)}`); assert.match(reason.text, /drops a table/); assert.match(reason.text, /nothing in the project .* shows that it uses/);
  }
});

// ---- evidence that counts -----------------------------------------------------------------------------------------------

test('N3: a direct Go module dependency or tool directive counts', () => {
  assert.deepEqual(found({ 'go.mod': 'module x\n\ngo 1.22\n\nrequire github.com/pressly/goose/v3 v3.20.0\n' }), ['goose']);
  assert.deepEqual(found({ 'go.mod': 'module x\n\nrequire (\n\tgithub.com/lib/pq v1.10.9\n\tgithub.com/rubenv/sql-migrate v1.7.0\n\tgithub.com/amacneil/dbmate/v2 v2.12.0 // pinned\n)\n' }), ['dbmate', 'sql-migrate']);
  assert.deepEqual(found({ 'go.mod': 'module x\n\ngo 1.24\n\ntool github.com/pressly/goose/v3/cmd/goose\n' }), ['goose']);
  assert.deepEqual(found({ 'go.mod': 'module x\r\n\r\nrequire github.com/pressly/goose v2.7.0+incompatible\r\n' }), ['goose'], 'CRLF and a module without a major version suffix');
});

test('N3: dbmate in package.json dependencies, a dbmate image and a sql-migrate dbconfig.yml count', () => {
  assert.deepEqual(found({ 'package.json': '{"name":"x","devDependencies":{"dbmate":"^2.0.0"}}' }), ['dbmate']);
  assert.deepEqual(found({ 'package.json': '\uFEFF{"name":"x","dependencies":{"dbmate":"2.12.0"}}' }), ['dbmate']);
  for (const image of ['amacneil/dbmate', 'amacneil/dbmate:2', '"ghcr.io/amacneil/dbmate:2.12"', "'docker.io/amacneil/dbmate@sha256:0123'"]) {
    assert.deepEqual(found({ 'compose.yaml': `services:\n  migrate:\n    image: ${image}\n    command: up\n` }), ['dbmate'], image);
  }
  assert.deepEqual(found({ 'dbconfig.yml': '# sql-migrate\ndevelopment:\n    dialect: postgres\n    datasource: dbname=app sslmode=disable\n    dir: db/migrations\n' }), ['sql-migrate']);
});

test('N3: a Makefile recipe that runs the runner counts', () => {
  const recipe = (line) => found({ Makefile: `.PHONY: migrate\n\n# Apply the migrations.\nmigrate: build\n\t@echo applying\n${line}\n` });
  assert.deepEqual(recipe('\tgoose -dir db/migrations postgres "$$DATABASE_URL" up'), ['goose']);
  assert.deepEqual(recipe('\t@GOOSE_DRIVER=postgres GOOSE_DBSTRING=$(DB_URL) goose up'), ['goose']);
  assert.deepEqual(recipe('\t-./bin/goose up'), ['goose']);
  assert.deepEqual(recipe('\tcd db && goose up'), ['goose']);
  assert.deepEqual(recipe('\t@dbmate --migrations-dir db/migrations up'), ['dbmate']);
  assert.deepEqual(recipe('\t$(GOBIN)/sql-migrate up -env=development \\\n\t\t-config=dbconfig.yml'), ['sql-migrate']);
  assert.deepEqual(found({ Makefile: 'migrate:\r\n\tgoose up\r\n' }), ['goose'], 'CRLF');
});

test('N3: real evidence is found from a migration folder below the project file, and the down part is the way back', (t) => {
  const { ctx, root } = makeProject(t, { files: { Makefile: 'migrate:\n\tgoose -dir db/migrations up\n', 'db/package.json': '{"name":"db","devDependencies":{"dbmate":"^2"}}' } });
  write(root, 'migrations/002_cleanup.sql', GOOSE); write(root, 'db/migrations/003_cleanup.sql', DBMATE); write(root, 'db/migrations/004_cleanup.sql', SQL_MIGRATE);
  const list = Object.fromEntries(listMigrations(ctx).migrations.map((m) => [m.file, m.destructive]));
  assert.deepEqual(list, { 'migrations/002_cleanup.sql': false, 'db/migrations/003_cleanup.sql': false, 'db/migrations/004_cleanup.sql': true });
});

// ---- markers ------------------------------------------------------------------------------------------------------------

test('N3: a marker counts only at the start of a SQL comment line, written as its runner defines it', () => {
  const all = ['goose', 'dbmate', 'sql-migrate'];
  assert.equal(analyse(GOOSE, all).destructive, false);
  assert.equal(analyse(DBMATE, all).destructive, false);
  assert.equal(analyse(SQL_MIGRATE, all).destructive, false);
  assert.equal(analyse('-- migrate:up\nSELECT 1;\n--migrate:down transaction:false\nDROP TABLE users;\n', all).destructive, false, 'dbmate allows no space and options');
  assert.equal(analyse('-- +migrate Up\nSELECT 1;\n-- +migrate Down notransaction\nDROP TABLE users;\n', all).destructive, false, 'sql-migrate allows options');
  assert.equal(analyse(GOOSE.replace(/\n/g, '\r\n'), all).destructive, false, 'CRLF line ends');
  assert.equal(analyse(SQL_MIGRATE.replace(/\n/g, '\r\n'), all).destructive, false, 'CRLF line ends');
  // Forms the runner does not read as a marker: the statements after them run with the file.
  const unread = {
    'no space after --': '-- +goose Up\nSELECT 1;\n--+goose Down\nDROP TABLE users;\n',
    'a tab before +goose': '-- +goose Up\nSELECT 1;\n--\t+goose Down\nDROP TABLE users;\n',
    'more text after Down': '-- +goose Up\nSELECT 1;\n-- +goose Down and then\nDROP TABLE users;\n',
    'goose in another case': '-- +goose Up\nSELECT 1;\n-- +goose down\nDROP TABLE users;\n',
    'no space after --, sql-migrate': '-- +migrate Up\nSELECT 1;\n--+migrate Down\nDROP TABLE users;\n',
    'a tab before +migrate': '-- +migrate Up\nSELECT 1;\n--\t+migrate Down\nDROP TABLE users;\n',
    'Downward is not Down': '-- +migrate Up\nSELECT 1;\n-- +migrate Downward\nDROP TABLE users;\n',
    'dbmate after other text': '-- migrate:up\nSELECT 1;\n/* x */ -- migrate:down\nDROP TABLE users;\n',
    'inside a block comment': '-- +goose Up\nSELECT 1;\n/*\n-- +goose Down\n*/\nDROP TABLE users;\n',
    'inside a string': "-- +goose Up\nINSERT INTO notes VALUES ('a\n-- +goose Down\n');\nDROP TABLE users;\n",
    'inside a dollar-quoted body': '-- +goose Up\nDO $$\nBEGIN\n-- +goose Down\nEND $$;\nDROP TABLE users;\n',
  };
  for (const [why, text] of Object.entries(unread)) { const a = analyse(text, all); assert.equal(a.destructive, true, why); assert.ok(a.kinds.includes('drop-table'), why); }
});

// ---- evidence added in the same change ----------------------------------------------------------------------------------

const GO_MOD = 'module example.com/app\n\ngo 1.22\n\nrequire github.com/pressly/goose/v3 v3.20.0\n';
const approvalFor = (r, file) => r.gate.reasons.find((x) => x.code === 'MIGRATION_APPROVAL' && x.file === file);

test('N3: a runner named only by the change itself does not make its down marker count; one the base used does', (t) => {
  const fresh = makeProject(t);
  write(fresh.root, 'go.mod', GO_MOD); write(fresh.root, 'migrations/002_cleanup.sql', GOOSE);
  const r = checkMigrations(fresh.ctx); assert.ok(approvalFor(r, 'migrations/002_cleanup.sql'), 'go.mod is added in the same change: the DROP needs the typed approval');
  const used = makeProject(t, { files: { 'go.mod': GO_MOD } });
  write(used.root, 'migrations/002_cleanup.sql', GOOSE);
  assert.equal(approvalFor(checkMigrations(used.ctx), 'migrations/002_cleanup.sql'), undefined, 'the base used goose already: the down part is the way back');
});

test('N3: at delivery, evidence committed together with the migration does not count either', (t) => {
  const { ctx, root } = makeProject(t); const base = git(root, 'rev-parse', 'HEAD').trim();
  write(root, 'go.mod', GO_MOD); write(root, 'migrations/002_cleanup.sql', GOOSE); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Add goose and a migration');
  const head = git(root, 'rev-parse', 'HEAD').trim();
  const [e] = changedMigrations(ctx, base, head); assert.equal(e.file, 'migrations/002_cleanup.sql'); assert.equal(e.analysis.destructive, true);
  write(root, 'migrations/003_cleanup.sql', GOOSE); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Another migration');
  const [later] = changedMigrations(ctx, head, git(root, 'rev-parse', 'HEAD').trim()); assert.equal(later.analysis.destructive, false, 'goose was in the base by then');
});
