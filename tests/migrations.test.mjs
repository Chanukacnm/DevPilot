import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveAll, defaults, drive, git, makeProject, start, task, write } from './helpers.mjs';
import { createSimulated, simulatedPeople } from '../src/providers/simulated.mjs';
import { resolveApproval, typedOnly } from '../src/lib/approvals.mjs';
import { normaliseConfig } from '../src/lib/config.mjs';
import { analyseMigration, askToAllowMigration, authorizeMigration, changedMigrations, checkMigrations, classifyMigration, listMigrations, migrationDeliveryGate, migrationHash, pendingMigrations, splitStatements, sqlOperations, targetOf, verifyMigrations } from '../src/lib/migrations.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs');
const ops = (file, text, extra = {}) => { const c = classifyMigration(file); const a = analyseMigration(file, text, { ...c, ...extra }); return a; };
const lineOps = (a) => a.operations.map((o) => `${o.line}:${o.op}`);
const answer = (ctx, id, source) => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source, text: `approve ${id}` }));
const DROP = 'CREATE TABLE audit (id int);\nDROP TABLE users;\n';

test('migration files of the common tools are found and named; generated and vendored files are not', () => {
  const cases = {
    'prisma/migrations/20240101_init/migration.sql': 'prisma', 'db/migrations/0001_init.up.sql': 'golang-migrate', 'src/main/resources/db/migration/V1_2__users.sql': 'flyway',
    'db/changelog/db.changelog-master.xml': 'liquibase', 'db/migrate/20240101120000_add_users.rb': 'rails', 'alembic/versions/3f2a_add_users.py': 'alembic',
    'shop/migrations/0002_order_total.py': 'django', 'src/Data/Migrations/20240101_Init.cs': 'ef-core', 'migrations/20240101_users.js': 'js', 'sql/migrations/001_users.sql': 'sql',
  };
  for (const [f, tool] of Object.entries(cases)) assert.equal(classifyMigration(f)?.tool, tool, f);
  for (const f of ['src/Data/Migrations/AppDbContextModelSnapshot.cs', 'src/Data/Migrations/20240101_Init.Designer.cs', 'node_modules/pkg/migrations/1.js', 'src/users.sql', 'shop/migrations/__init__.py']) assert.equal(classifyMigration(f), null, f);
  assert.equal(classifyMigration('db/migrations/0001_init.down.sql').role, 'down'); assert.equal(classifyMigration('db/migration/U1_2__undo.sql').role, 'down');
  assert.equal(classifyMigration('schema/changes/a.sql'), null); assert.equal(classifyMigration('schema/changes/a.sql', ['schema/changes/']).tool, 'sql', 'migrations.paths adds places');
  assert.equal(ops('migrations/1.js', 'module.exports = { up: async (queryInterface) => queryInterface.dropTable("x") };').tool, 'sequelize');
  assert.equal(ops('migrations/1.ts', 'export class X implements MigrationInterface { async up(queryRunner: QueryRunner) {} }').tool, 'typeorm');
});

test('each SQL statement is read on its own: comments, strings and conditions do not mislead it', () => {
  const sql = [
    '-- DROP TABLE kept_in_a_comment;', '/* TRUNCATE also_a_comment; */', "INSERT INTO notes (body) VALUES ('DROP TABLE x; DELETE FROM y');",
    'DELETE FROM sessions;', 'DELETE FROM sessions WHERE expired = true;', "UPDATE users SET note = 'where';", 'UPDATE users SET active = false WHERE id = 1;',
    'ALTER TABLE orders DROP COLUMN legacy, ADD COLUMN total int NOT NULL, ALTER COLUMN code TYPE varchar(5);', 'ALTER TABLE orders ADD COLUMN paid int NOT NULL DEFAULT 0;',
    'ALTER TABLE orders RENAME TO purchases;', 'TRUNCATE logs;', 'DROP INDEX orders_idx;', 'ALTER TABLE orders ALTER COLUMN paid SET NOT NULL;', 'ALTER TABLE orders DROP CONSTRAINT orders_fk;',
    'DO $$ BEGIN DROP TABLE tmp; END $$;', 'DROP SCHEMA reporting CASCADE;', 'EXEC sp_rename \'a.b\', \'c\';', 'ALTER TABLE t MODIFY name VARCHAR(10);',
  ].join('\n');
  const a = ops('db/migrations/002.sql', sql);
  assert.deepEqual(lineOps(a), ['4:delete-all', '6:update-all', '8:drop-column', '8:not-null', '8:type-change', '10:rename', '11:truncate', '12:drop-object', '13:not-null', '14:drop-object', '15:drop-table', '16:drop-schema', '17:rename', '18:type-change']);
  assert.ok(a.operations.find((o) => o.line === 15).nested, 'a statement inside a DO block is marked as nested');
  assert.equal(a.destructive, true); assert.equal(a.dataLoss, true);
  const safe = ops('db/migrations/003.sql', 'CREATE TABLE a (id int NOT NULL);\nCREATE INDEX a_idx ON a (id);\nDROP INDEX old_idx;\n');
  assert.equal(safe.destructive, false, 'dropping an index loses no rows and needs no approval'); assert.deepEqual(safe.kinds, ['drop-object']);
  assert.deepEqual(sqlOperations('alter table t rename column a to b'), ['rename']); assert.deepEqual(sqlOperations('ALTER TABLE t ADD CONSTRAINT c CHECK (a IS NOT NULL)'), []);
  assert.deepEqual(splitStatements('SELECT 1\nGO\nSELECT 2').map((s) => s.line), [1, 3], 'a GO line ends a statement');
});

test('a statement past the first forty still decides whether a migration is destructive', () => {
  const a = ops('db/migrations/004.sql', `${'DROP INDEX i;\n'.repeat(60)}DROP TABLE users;\n`);
  assert.equal(a.operations.length, 40); assert.equal(a.more, 21); assert.ok(a.kinds.includes('drop-table')); assert.equal(a.destructive, true);
});

test('the down part of a migration is its way back, not a destructive change', () => {
  // A goose down part counts as the way back only in a project that shows it runs goose (see review-b3-g1 for the rest).
  const goose = ops('db/migrations/005.sql', '-- +goose Up\nCREATE TABLE a (id int);\n-- +goose Down\nDROP TABLE a;\n', { runners: ['goose'] });
  assert.equal(goose.destructive, false); assert.equal(goose.rollback.status, 'present');
  const lone = ops('db/migrations/006.sql', 'CREATE TABLE a (id int);\n-- +goose Down\nDROP TABLE users;\n', { runners: ['goose'] });
  assert.equal(lone.destructive, true, 'a down comment without an up marker hides nothing from a plain SQL runner');
  const knex = ops('migrations/20240101_users.js', "exports.up = function (knex) {\n  return knex.schema.dropTable('legacy');\n};\nexports.down = function (knex) {\n  return knex.schema.createTable('legacy', (t) => { t.increments(); });\n};\n");
  assert.equal(knex.tool, 'knex'); assert.deepEqual(lineOps(knex), ['2:drop-table']); assert.equal(knex.rollback.status, 'present');
  const rails = ops('db/migrate/20240101_users.rb', "class Users < ActiveRecord::Migration[7.1]\n  def up\n    remove_column :users, :age\n    add_column :users, :name, :string, null: false\n    execute <<~SQL\n      DELETE FROM logs\n    SQL\n  end\n\n  def down\n    drop_table :tmp\n  end\nend\n");
  assert.deepEqual(lineOps(rails), ['3:drop-column', '4:not-null', '6:delete-all']);
  const alembic = ops('alembic/versions/a1_users.py', "def upgrade():\n    # op.drop_table('in_a_comment')\n    op.drop_column('users', 'age')\n    op.alter_column('users', 'name', nullable=False)\n\n\ndef downgrade():\n    pass\n");
  assert.deepEqual(lineOps(alembic), ['3:drop-column', '4:not-null']); assert.equal(alembic.rollback.status, 'none', 'an empty downgrade is no way back');
  const django = ops('shop/migrations/0002_auto.py', "operations = [\n    migrations.RemoveField(model_name='order', name='legacy'),\n    migrations.RunSQL(\"UPDATE orders SET paid = 0\", reverse_sql=\"DROP TABLE orders\"),\n    migrations.RunPython(forwards),\n]\n");
  assert.deepEqual(lineOps(django), ['2:drop-column', '3:update-all'], 'reverse_sql is the way back'); assert.equal(django.rollback.status, 'partial'); assert.match(django.rollback.text, /RunPython without reverse_code/);
  const ef = ops('src/Migrations/20240101_Init.cs', 'public partial class Init : Migration {\n  protected override void Up(MigrationBuilder b) {\n    b.DropColumn(name: "Age", table: "Users");\n    b.AlterColumn<string>(name: "Name", table: "Users", maxLength: 20);\n  }\n  protected override void Down(MigrationBuilder b) {\n    b.AddColumn<int>(name: "Age", table: "Users");\n  }\n}\n');
  assert.deepEqual(lineOps(ef), ['3:drop-column', '4:type-change']); assert.equal(ef.rollback.status, 'present');
  const lb = ops('db/changelog/changes.xml', '<databaseChangeLog>\n<changeSet id="1" author="dev">\n  <dropTable tableName="x"/>\n  <rollback>\n    <dropTable tableName="y"/>\n  </rollback>\n</changeSet>\n</databaseChangeLog>\n');
  assert.deepEqual(lineOps(lb), ['3:drop-table']); assert.equal(lb.rollback.status, 'present');
});

test('a way back is reported only where one exists, and never written', () => {
  assert.equal(ops('prisma/migrations/1_init/migration.sql', 'DROP TABLE "User";').rollback.status, 'none');
  assert.equal(ops('db/migrations/0001_users.up.sql', 'DROP TABLE a;', { files: ['db/migrations/0001_users.down.sql'] }).rollback.status, 'present');
  assert.equal(ops('db/migrations/0001_users.up.sql', 'DROP TABLE a;', { files: [] }).rollback.status, 'none');
  assert.equal(ops('db/migration/V3__drop.sql', 'DROP TABLE a;', { files: ['db/migration/U3__undo.sql'] }).rollback.status, 'present');
  assert.equal(ops('db/migration/V3__drop.sql', 'DROP TABLE a;', { files: ['db/migration/U4__undo.sql'] }).rollback.status, 'none');
  assert.equal(ops('db/migrations/0001_users.down.sql', 'DROP TABLE a;').rollback.status, 'is-reversal');
  assert.equal(ops('db/migrations/0001_users.down.sql', 'DROP TABLE a;').destructive, false);
  assert.equal(ops('db/migrate/20240101_x.rb', 'class X < ActiveRecord::Migration[7.1]\n  def down\n    raise ActiveRecord::IrreversibleMigration\n  end\nend\n').rollback.status, 'irreversible');
});

test('reading stays linear on large and hostile input', () => {
  const t0 = Date.now();
  splitStatements(`'${'a'.repeat(1_000_000)}`); splitStatements('-'.repeat(1_000_000)); splitStatements('$a'.repeat(400_000)); splitStatements('/*'.repeat(400_000));
  sqlOperations(`ALTER TABLE t ${'ADD COLUMN a int,'.repeat(50_000)}`);
  analyseMigration('migrations/x.js', `${"'".repeat(200_000)}\`${'x\n'.repeat(200_000)}`, { tool: 'js', role: 'up', lang: 'js' });
  analyseMigration('migrations/x.js', 'dropTable('.repeat(40_000), { tool: 'js', role: 'up', lang: 'js' });
  analyseMigration('db/migrate/1_x.rb', '<<~SQL\n'.repeat(40_000), { tool: 'rails', role: 'up', lang: 'rb' });
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
});

test('the content hash ignores line endings, so a Windows checkout keeps its approval', () => {
  assert.equal(migrationHash('DROP TABLE a;\r\nSELECT 1;\r\n'), migrationHash('DROP TABLE a;\nSELECT 1;\n'));
  assert.notEqual(migrationHash('DROP TABLE a;'), migrationHash('DROP TABLE b;'));
});

test('a destructive migration is refused until the user types the approval of exactly its content', (t) => {
  const { ctx, root } = makeProject(t);
  write(root, 'db/migrations/002_drop_users.sql', DROP);
  let r = checkMigrations(ctx); assert.equal(r.gate.ok, false); assert.equal(r.entries.length, 1); assert.equal(r.gate.reasons[0].code, 'MIGRATION_APPROVAL');
  assert.match(r.gate.reasons[0].text, /drops a table/); assert.match(r.gate.reasons[0].remedy, /devpilot migrations authorize db\/migrations\/002_drop_users\.sql/);
  const a = authorizeMigration(ctx, { file: 'db/migrations/002_drop_users.sql' });
  assert.equal(a.kind, 'migration'); assert.ok(typedOnly('migration')); assert.ok(a.details.some((x) => /Backup: needed\. Approving also confirms/.test(x)));
  r = checkMigrations(ctx); assert.equal(r.gate.ok, false, 'a pending approval is not an approval'); assert.match(r.gate.reasons[0].text, new RegExp(`${a.id} is asked and not answered`));
  assert.throws(() => answer(ctx, a.id, 'user-question'), /approved only by typing/, 'an answer chosen in a dialog is refused');
  assert.equal(ctx.state.approvals[a.id].status, 'pending');
  // Even a record that claims a dialog answer does not count.
  ctx.store.transact((d) => { Object.assign(d.approvals[a.id], { status: 'approved', evidence: { source: 'user-question', text: 'x', hash: 'x' } }); });
  r = checkMigrations(ctx); assert.equal(r.gate.ok, false); assert.match(r.gate.reasons[0].text, /was not typed by the user and does not count/);
  ctx.store.transact((d) => { Object.assign(d.approvals[a.id], { status: 'pending', evidence: undefined }); });
  answer(ctx, a.id, 'user-prompt');
  r = checkMigrations(ctx); assert.equal(r.gate.ok, true, JSON.stringify(r.gate.reasons));
  const rec = Object.values(ctx.state.migrations)[0]; assert.equal(rec.approval, a.id); assert.deepEqual(rec.backup, { needed: true, confirmed: a.id }); assert.equal(rec.status, 'pending');
  write(root, 'db/migrations/002_drop_users.sql', `${DROP}DROP TABLE orders;\n`);
  r = checkMigrations(ctx); assert.equal(r.gate.ok, false, 'the approval was for an older hash'); assert.match(r.gate.reasons[0].text, new RegExp(`${a.id} approved an earlier version of the file and does not count`));
  assert.throws(() => authorizeMigration(ctx, { file: 'src/base.mjs' }), /not a changed migration/);
});

test('a migration without destructive operations needs no approval, and asking for one is refused', (t) => {
  const { ctx, root } = makeProject(t);
  write(root, 'db/migrations/002_add.sql', 'CREATE TABLE a (id int);\nALTER TABLE a ADD COLUMN n int NOT NULL DEFAULT 0;\n');
  assert.equal(checkMigrations(ctx).gate.ok, true);
  assert.throws(() => authorizeMigration(ctx, { file: 'db/migrations/002_add.sql' }), /needs no approval/);
});

test('editing or removing a migration that exists on the base branch is a finding of its own', (t) => {
  const { ctx, root } = makeProject(t, { files: { 'db/migrations/001_init.sql': 'CREATE TABLE a (id int);\n', 'db/migrations/002_more.sql': 'CREATE TABLE b (id int);\n' } });
  git(root, 'checkout', '-q', '-b', 'feature');
  write(root, 'db/migrations/001_init.sql', 'CREATE TABLE a (id int, name text);\n'); fs.rmSync(path.join(root, 'db/migrations/002_more.sql'));
  const p = pendingMigrations(ctx); assert.equal(p.base.ref, 'main');
  assert.deepEqual(p.entries.map((e) => [e.file, e.history]).sort(), [['db/migrations/001_init.sql', 'edited'], ['db/migrations/002_more.sql', 'deleted']]);
  const r = checkMigrations(ctx); assert.equal(r.gate.ok, false); assert.equal(r.gate.reasons.length, 2);
  assert.match(r.gate.reasons.map((x) => x.text).join('\n'), /changes a migration that already exists on the base branch[\s\S]*removes a migration that exists on the base branch/);
  // Only line endings changed: the same migration, nothing to approve.
  git(root, 'checkout', '-q', '--', '.'); write(root, 'db/migrations/001_init.sql', 'CREATE TABLE a (id int);\r\n');
  assert.equal(pendingMigrations(ctx).entries.length, 0);
});

test('the delivery gate reads the delivered commits and holds them with one blocker until the user typed the approval', (t) => {
  const { ctx, root } = makeProject(t);
  const base = git(root, 'rev-parse', 'HEAD'); write(root, 'db/migrations/002_drop.sql', DROP); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'drop'); const head = git(root, 'rev-parse', 'HEAD');
  assert.equal(changedMigrations(ctx, base, head)[0].analysis.destructive, true);
  const route = { id: 'main', target: 'main' };
  let g = migrationDeliveryGate(ctx, route, { base, head }); assert.equal(g.ok, false);
  migrationDeliveryGate(ctx, route, { base, head }); const held = Object.values(ctx.state.blockers).filter((b) => b.migrationGate && b.status === 'open');
  assert.equal(held.length, 1, 'asking twice keeps one blocker'); assert.match(held[0].evidence, /Remedy: devpilot migrations authorize/);
  const a = authorizeMigration(ctx, { file: 'db/migrations/002_drop.sql', base: base }); answer(ctx, a.id, 'user-prompt');
  g = migrationDeliveryGate(ctx, route, { base, head }); assert.equal(g.ok, true); assert.equal(ctx.state.blockers[held[0].id].status, 'resolved');
});

test('delivery waits for a destructive migration and goes ahead once the user typed the approval', async (t) => {
  let time = Date.parse('2026-06-01T10:00:00Z');
  const settings = { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 } };
  const { ctx } = makeProject(t, { remote: true, branch: 'feature', settings, now: () => time });
  const people = simulatedPeople(ctx.config.delivery, { git: ctx.git, root: ctx.root }); createSimulated(ctx.config.delivery, { git: ctx.git, root: ctx.root });
  start(ctx, [task('T1', { files: ['src/t1.mjs', 'tests/t1.test.mjs', 'db/migrations/002_drop.sql'] })]);
  await drive(ctx, { builder: (a) => { write(a.dir, 'db/migrations/002_drop.sql', DROP); return defaults.builder(a); } });
  assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(people.list().length, 0, 'nothing was delivered');
  const held = Object.values(ctx.state.blockers).find((b) => b.status === 'open' && b.migrationGate);
  assert.ok(held, JSON.stringify(Object.values(ctx.state.blockers).map((b) => b.title))); assert.match(held.title, /held by migration governance/); assert.match(held.evidence, /002_drop\.sql drops a table/);
  // What the user is asked about is read from the delivered commits: the fetched target and the working branch.
  const e = changedMigrations(ctx, ctx.git.resolve('refs/devpilot/fetched/main'), ctx.git.head()).find((x) => x.file === 'db/migrations/002_drop.sql');
  const ask = ctx.store.transact((d, emit) => askToAllowMigration(ctx, d, emit, e));
  assert.throws(() => answer(ctx, ask.id, 'user-question'), /approved only by typing/); time += 60_000; await drive(ctx);
  assert.equal(people.list().length, 0, 'a dialog answer releases nothing');
  answer(ctx, ask.id, 'user-prompt'); approveAll(ctx); time += 60_000;
  await drive(ctx);
  assert.equal(people.list().length, 1, 'delivered after the typed approval'); assert.equal(ctx.state.blockers[held.id].status, 'resolved');
});

test('verification runs only the configured command, records it as evidence, and is required for delivery once configured', async (t) => {
  const { ctx: bare, root: r0 } = makeProject(t); write(r0, 'db/migrations/002.sql', 'CREATE TABLE a (id int);\n');
  await assert.rejects(verifyMigrations(bare), /migrations\.verifyCommand is not set[\s\S]*never connects to a database/);
  const fake = ['postgres://dev', ':', 'x7Rk2x7Rk2Zq9', '@localhost/app'].join('');
  const settings = { migrations: { verifyCommand: ['node', '-e', `console.log('applied 1 migration to ${fake}'); process.exit(Number(process.env.MIG_EXIT ?? 0))`], timeoutSeconds: 60 } };
  const { ctx, root } = makeProject(t, { settings }); write(root, 'db/migrations/002.sql', 'CREATE TABLE a (id int);\n');
  let r = checkMigrations(ctx); assert.equal(r.gate.ok, false); assert.equal(r.gate.reasons[0].code, 'MIGRATION_UNVERIFIED');
  process.env.MIG_EXIT = '3'; let rec; try { rec = await verifyMigrations(ctx); } finally { delete process.env.MIG_EXIT; }
  assert.equal(rec.ok, false); assert.equal(rec.exitCode, 3); assert.equal(checkMigrations(ctx).gate.ok, false, 'a failed run verifies nothing');
  rec = await verifyMigrations(ctx); assert.equal(rec.ok, true); assert.equal(rec.exitCode, 0); assert.equal(rec.environment, 'development');
  assert.match(rec.output, /applied 1 migration/); assert.doesNotMatch(JSON.stringify(ctx.state.meta.migrationRuns), /x7Rk2x7Rk2Zq9/, 'the output is redacted before it is kept');
  assert.ok(rec.files['db/migrations/002.sql']); assert.match(rec.command, /^node -e/);
  r = checkMigrations(ctx); assert.equal(r.gate.ok, true, JSON.stringify(r.gate.reasons));
  write(root, 'db/migrations/002.sql', 'CREATE TABLE a (id int, b int);\n'); assert.equal(checkMigrations(ctx).gate.ok, false, 'changed content needs a new run');
  assert.equal(ctx.state.meta.migrationRuns.runs.length, 2);
});

test('a run against a database that is not a disposable development one needs a typed approval, used once', async (t) => {
  const marker = (root) => path.join(root, 'ran.txt');
  const settings = { migrations: { verifyCommand: ['node', '-e', "require('fs').appendFileSync('ran.txt', 'x')"], environment: 'production', timeoutSeconds: 60 } };
  const { ctx, root } = makeProject(t, { settings }); write(root, 'db/migrations/002.sql', DROP);
  await assert.rejects(verifyMigrations(ctx), /not a disposable development one[\s\S]*Nothing was run/); assert.equal(fs.existsSync(marker(root)), false);
  const a = authorizeMigration(ctx, { run: true }); assert.equal(a.kind, 'migration'); assert.ok(a.details.some((x) => /Backup: needed/.test(x)));
  assert.throws(() => answer(ctx, a.id, 'user-question'), /approved only by typing/);
  await assert.rejects(verifyMigrations(ctx), /needs the user's typed approval/); assert.equal(fs.existsSync(marker(root)), false);
  answer(ctx, a.id, 'user-prompt');
  const rec = await verifyMigrations(ctx); assert.equal(rec.ok, true); assert.equal(rec.approval, a.id); assert.equal(fs.readFileSync(marker(root), 'utf8'), 'x');
  await assert.rejects(verifyMigrations(ctx), /needs the user's typed approval/, 'the approval counts for one run'); assert.equal(fs.readFileSync(marker(root), 'utf8'), 'x');
  assert.equal(targetOf({ environment: 'development', verifyCommand: ['npm', 'run', 'migrate:prod'] }).local, false, 'a command that names production is not local');
  assert.equal(targetOf({ environment: 'development', verifyCommand: ['npm', 'run', 'migrate'] }).local, true);
  const { ctx: dev } = makeProject(t, { settings: { migrations: { verifyCommand: ['node', '-e', '0'] } } });
  assert.throws(() => authorizeMigration(dev, { run: true }), /needs no approval/);
});

test('the settings are validated', () => {
  assert.throws(() => normaliseConfig({ schema: 1, project: { name: 'x' }, migrations: { environment: 'mars' } }), /migrations\.environment/);
  assert.deepEqual(normaliseConfig({ schema: 1, project: { name: 'x' } }).migrations, { verifyCommand: [], environment: 'development', paths: [], baseBranch: '', timeoutSeconds: 600 });
});

test('devpilot migrations shows, checks with exit 1 while delivery is held, and asks the user', (t) => {
  const { root } = makeProject(t); write(root, 'db/migrations/002_drop.sql', DROP); write(root, 'db/migrations/001_init.up.sql', 'CREATE TABLE a (id int);\n');
  const env = { ...process.env }; delete env.DEVPILOT_ORG_POLICY;
  const run = (...args) => spawnSync(process.execPath, [CLI, 'migrations', ...args], { cwd: root, encoding: 'utf8', env, windowsHide: true });
  const shown = run('show'); assert.equal(shown.status, 0, shown.stderr); assert.match(shown.stdout, /2 migration file\(s\)/); assert.match(shown.stdout, /002_drop\.sql \[sql\] DESTRUCTIVE: drop-table/);
  const held = run('check'); assert.equal(held.status, 1, held.stderr); assert.match(held.stdout, /Delivery gate: HOLDS delivery/); assert.match(held.stdout, /Backup: needed, not confirmed/); assert.match(held.stdout, /Verification: not configured/);
  const asked = run('authorize', 'db/migrations/002_drop.sql'); assert.equal(asked.status, 0, asked.stderr); assert.match(asked.stdout, /Waiting for the user: A-\d+.*Only a typed answer counts/);
  const verify = run('verify'); assert.equal(verify.status, 1); assert.match(verify.stderr, /not set/);
  const json = JSON.parse(run('show', '--json').stdout); assert.equal(json.migrations.length, 2);
  assert.equal(listMigrations({ root, git: null, config: null }).migrations.length, 2, 'works without Git too');
});
