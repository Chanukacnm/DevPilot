// Regression tests for the batch-3 review findings on migrations, approval roles, team sharing and policy rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, makeProject, tempDir, write } from './helpers.mjs';
import { TYPED_ONLY, requestApproval, resolveApproval } from '../src/lib/approvals.mjs';
import { BREAKING_KIND } from '../src/lib/api-changes.mjs';
import { adoptSignatures, decisionsOf, requirementsOf } from '../src/lib/roles.mjs';
import { checkPolicy } from '../src/lib/policy.mjs';
import { namingViolations, unsafePattern } from '../src/lib/policy-rules.mjs';
import { syncTeam } from '../src/lib/team.mjs';
import { initProject } from '../src/lib/bootstrap.mjs';
import { createContext } from '../src/lib/context.mjs';
import { analyseMigration, authorizeMigration, changedMigrations, checkMigrations, checkText, classifyMigration, listMigrations, migrationRunText, needsApproval, targetOf, verifyMigrations } from '../src/lib/migrations.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NO_ORG = {};
const as = (root, email, name) => { git(root, 'config', 'user.email', email); git(root, 'config', 'user.name', name); };
const answer = (ctx, id) => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-prompt', text: `approve ${id}`, env: NO_ORG }));
const ask = (ctx, fields) => ctx.store.transact((d, emit) => requestApproval(ctx, d, emit, fields));
const analyse = (file, text, runners = []) => analyseMigration(file, text, { ...classifyMigration(file), runners });
const GOOSE = '-- +goose Up\nSELECT 1;\n-- +goose Down\nDROP TABLE users;\n';

// ---- C3-1: down markers -------------------------------------------------------------------------------------------------

test('C3-1: a goose, dbmate or sql-migrate down marker hides nothing from Flyway, Prisma, Liquibase, golang-migrate or a plain SQL runner', () => {
  const files = ['db/migration/V2__cleanup.sql', 'prisma/migrations/20240101_x/migration.sql', 'db/changelog/changelog-2.sql', 'db/migrations/0002_cleanup.up.sql', 'migrations/002_cleanup.sql'];
  const texts = [GOOSE, '-- migrate:up\nSELECT 1;\n-- migrate:down\nDROP TABLE users;\n', '-- +migrate Up\nSELECT 1;\n-- +migrate Down\nDROP TABLE users;\n'];
  for (const f of files) for (const text of texts) {
    // Even with every runner named by the project, only a generic SQL folder file may honour the marker.
    const a = analyse(f, text, f.startsWith('migrations/') ? [] : ['goose', 'dbmate', 'sql-migrate']);
    assert.equal(a.destructive, true, `${f}: ${text}`); assert.ok(a.kinds.includes('drop-table'), f); assert.ok(a.kinds.includes('down-part'), f);
    assert.ok(needsApproval({ analysis: a }), f); assert.equal(a.dataLoss, true, f);
    assert.match(a.downPart, f.startsWith('migrations/') ? /nothing in the project .* shows that it uses/ : /runs the whole file/);
  }
});

test('C3-1: a down part counts as the way back only where the project shows its runner, written as that runner reads it', () => {
  assert.equal(analyse('migrations/002.sql', GOOSE, ['goose']).destructive, false);
  assert.equal(analyse('migrations/002.sql', GOOSE, ['dbmate']).destructive, true, 'another runner does not read goose markers');
  assert.equal(analyse('migrations/002.sql', '-- +GOOSE UP\nSELECT 1;\n-- +GOOSE DOWN\nDROP TABLE users;\n', ['goose']).destructive, true, 'goose reads its markers in their own case');
  assert.equal(analyse('migrations/002.sql', '-- +goose Up\nSELECT 1;\n  -- +goose Down\nDROP TABLE users;\n', ['goose']).destructive, true, 'not at the start of the line');
  // A down part that only drops an index needs no approval in a goose project, and does in a Flyway file.
  assert.equal(analyse('migrations/003.sql', '-- +goose Up\nCREATE INDEX i ON a (b);\n-- +goose Down\nDROP INDEX i;\n', ['goose']).destructive, false);
  assert.equal(analyse('db/migration/V3__idx.sql', '-- +goose Up\nCREATE INDEX i ON a (b);\n-- +goose Down\nDROP INDEX i;\n', ['goose']).destructive, true);
  assert.equal(analyse('db/migration/V3__idx.sql', '-- +goose Up\nCREATE INDEX i ON a (b);\n-- +goose Down\nDROP INDEX i;\n').rollback.status, 'none', 'an unhonoured down part is no way back');
});

test('C3-1: the runner is read from the project, and a file without that evidence needs the typed approval with the reason', (t) => {
  const { ctx, root } = makeProject(t);
  write(root, 'migrations/002_cleanup.sql', GOOSE);
  let r = checkMigrations(ctx); assert.equal(r.gate.ok, false); const reason = r.gate.reasons.find((x) => x.code === 'MIGRATION_APPROVAL');
  assert.ok(reason, JSON.stringify(r.gate.reasons)); assert.match(reason.text, /drops a table/); assert.match(reason.text, /nothing in the project .* shows that it uses goose/);
  assert.match(checkText(r, ctx.state), /down-part.*nothing in the project/);
  const a = authorizeMigration(ctx, { file: 'migrations/002_cleanup.sql' }); assert.ok(a.details.some((x) => /"down" marker on line 3/.test(x)), a.details.join('\n'));
  // go.mod requiring goose, added in the same change: no evidence yet. Once the base has it, the down part is the way back.
  write(root, 'go.mod', 'module example.invalid/app\n\ngo 1.22\n\nrequire github.com/pressly/goose/v3 v3.20.0\n');
  r = checkMigrations(ctx); assert.equal(r.gate.ok, false, 'evidence added with the migration does not count');
  git(root, 'add', 'go.mod'); git(root, 'commit', '-q', '-m', 'Use goose');
  r = checkMigrations(ctx); assert.equal(r.gate.ok, true, JSON.stringify(r.gate.reasons));
  assert.equal(listMigrations(ctx).migrations.find((m) => m.file === 'migrations/002_cleanup.sql').destructive, false);
  // A dbmate project: package.json declares it as a dev dependency, and the dbmate markers count.
  const { ctx: c2, root: r2 } = makeProject(t, { files: { 'package.json': '{"name":"x","type":"module","devDependencies":{"dbmate":"^2.0.0"}}\n' } });
  write(r2, 'db/migrations/20240101_x.sql', '-- migrate:up\nSELECT 1;\n-- migrate:down\nDROP TABLE users;\n'); write(r2, 'db/migrations/20240102_y.sql', GOOSE);
  const list = Object.fromEntries(listMigrations(c2).migrations.map((m) => [m.file, m.destructive]));
  assert.deepEqual(list, { 'db/migrations/20240101_x.sql': false, 'db/migrations/20240102_y.sql': true });
});

test('C3-1: for delivery, the runner evidence is read from the delivered commit and must be in its base too', (t) => {
  const { ctx, root } = makeProject(t);
  const base = git(root, 'rev-parse', 'HEAD'); write(root, 'migrations/002_cleanup.sql', GOOSE); git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'cleanup'); const head = git(root, 'rev-parse', 'HEAD');
  write(root, 'go.mod', 'module x\n\nrequire github.com/pressly/goose/v3 v3.20.0\n'); // in the working folder only, not delivered
  assert.equal(changedMigrations(ctx, base, head)[0].analysis.destructive, true);
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'goose'); const head2 = git(root, 'rev-parse', 'HEAD');
  assert.equal(changedMigrations(ctx, base, head2)[0].analysis.destructive, true, 'goose was named within the delivered change, not in its base');
});

// ---- C3-2 / C1-1: every approval kind maps to a decision ----------------------------------------------------------------

/** Every approval kind requested in the source, read from the calls of requestApproval. */
function requestedKinds() {
  const kinds = new Set(); const sources = [...fs.readdirSync(path.join(ROOT, 'src', 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => path.join(ROOT, 'src', 'lib', f)), path.join(ROOT, 'bin', 'devpilot.mjs')];
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/requestApproval\(ctx, d\w*, emit, \{\s*kind: (?:'([a-z-]+)'|([A-Z_]+))/g)) kinds.add(m[1] ?? (m[2] === 'BREAKING_KIND' ? BREAKING_KIND : `unknown constant ${m[2]}`));
  }
  return kinds;
}
// Kinds that are not decisions of the policy, on purpose: they need the user's answer alone. A new kind must be added to
// decisionsOf in roles.mjs, or here with its reason, or this test fails.
const NOT_DECISIONS = { decision: 'a question to the user', plugin: 'turning off another plugin in this project', amend: 'adding reviewed commits to an open pull request', gate: 'mapped by the kind of the gate (see the gate test)' };

test('C3-2/C1-1: every typed-only kind and every requested approval kind maps to a policy decision, or is listed as not one', () => {
  const kinds = requestedKinds(); assert.ok(kinds.size >= 12, `found ${[...kinds].join(', ')}`);
  for (const k of Object.keys(TYPED_ONLY)) { assert.ok(kinds.has(k), `${k} is typed-only but never requested`); assert.ok(decisionsOf({ kind: k }).length > 0, `typed-only ${k} maps to no decision`); assert.ok(!NOT_DECISIONS[k]); }
  for (const k of kinds) if (!NOT_DECISIONS[k]) assert.ok(decisionsOf({ kind: k }).length > 0, `${k} maps to no decision: add it to decisionsOf or to NOT_DECISIONS with a reason`);
  assert.deepEqual(decisionsOf({ kind: 'migration' }), ['migration']); assert.deepEqual(decisionsOf({ kind: BREAKING_KIND }), ['architecture']);
  for (const [gate, decision] of Object.entries({ 'security-approval': 'security', release: 'release', uat: 'release', production: 'deployment' })) assert.deepEqual(decisionsOf({ kind: 'gate', details: [`Type: ${gate}`] }), [decision]);
});

test('C3-2/C1-1: a migration and a breaking API change need their role, and separation of duties applies to them', (t) => {
  const policy = { version: 1, approvals: { roles: { migration: ['migration'], architecture: ['architecture'] }, people: { migration: ['dba@example.invalid'], architecture: ['arch@example.invalid'] }, separationOfDuties: true } };
  const { root, ctx } = makeProject(t, { settings: { policy } });
  for (const [kind, holder, role] of [['migration', 'dba@example.invalid', 'migration'], [BREAKING_KIND, 'arch@example.invalid', 'architecture']]) {
    const req = requirementsOf(policy, { kind }); assert.deepEqual(req.roles, [role]); assert.equal(req.separate, true);
    as(root, 'dev@example.invalid', 'Sample Developer'); const a = ask(ctx, { kind, title: `Allow ${kind}`, binding: `b-${kind}`, decision: `x-${kind}` });
    assert.ok(a.details.some((x) => new RegExp(`role ${role}`).test(x)), a.details.join('\n'));
    assert.throws(() => answer(ctx, a.id), /separation of duties/, 'the requester cannot approve');
    as(root, 'other@example.invalid', 'Other'); assert.throws(() => answer(ctx, a.id), /holds none of the roles/);
    as(root, holder, 'Holder'); assert.equal(answer(ctx, a.id).approval.status, 'approved');
  }
});

// ---- C1-5: the migration role uses migration governance ---------------------------------------------------------------

test('C1-5: a task commit needs the migration role exactly for the files migration governance counts, with migrations.paths and the snapshot', () => {
  const kinds = (files, { paths = [], snapshot = [] } = {}) => decisionsOf({ kind: 'commit-task', item: 'T1', binding: 'S1' }, { items: { T1: { files } }, snapshots: { S1: { files: snapshot } } }, { paths });
  assert.deepEqual(kinds(['alembic/versions/1a2b_add_users.py']), ['commit', 'migration']);
  assert.deepEqual(kinds(['db/changelog/db.changelog-master.xml']), ['commit', 'migration']);
  assert.deepEqual(kinds(['db/migrate/20240101_add.rb']), ['commit', 'migration']);
  assert.deepEqual(kinds(['reports/monthly.sql']), ['commit'], 'a SQL file outside a migration folder is not a migration');
  assert.deepEqual(kinds(['schema/changes/001.sql']), ['commit']); assert.deepEqual(kinds(['schema/changes/001.sql'], { paths: ['schema/changes/'] }), ['commit', 'migration'], 'migrations.paths counts');
  assert.deepEqual(kinds(['src/app.mjs'], { snapshot: ['src/app.mjs', 'db/migrations/0002_x.up.sql'] }), ['commit', 'migration'], 'the files the task really changed count');
  assert.deepEqual(kinds(['db/migrations/**']), ['commit', 'migration'], 'a planned glob over a migration folder counts');
  assert.deepEqual(kinds(['src/**']), ['commit']);
});

// ---- C3-3: shared signatures belong to the owner of their member file -------------------------------------------------

test('C3-3: a member file cannot share a role signature in another developer\'s name', async (t) => {
  const origin = tempDir(t); git(origin, 'init', '-q', '--bare', '-b', 'main');
  const seed = tempDir(t); git(seed, 'clone', '-q', origin, '.'); as(seed, 's@example.invalid', 'S'); write(seed, 'package.json', '{"type":"module"}\n'); git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'x'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
  const root = tempDir(t); git(root, 'clone', '-q', origin, '.'); as(root, 'ann@example.invalid', 'ann'); git(root, 'config', 'core.autocrlf', 'false');
  initProject(root, { name: 'Team', settings: { capabilities: { enabled: false }, team: { enabled: true, developer: 'ann', share: ['approvals'] }, policy: { version: 1, approvals: { roles: { deployment: ['release'] }, people: { release: ['ben'] } } } } });
  const ctx = createContext(root, { session: 's-ann' });
  const mine = ask(ctx, { kind: 'deployment', title: 'Deploy release-7', binding: 'release-7' });
  await syncTeam(ctx); // creates the team branch
  const w = tempDir(t); git(w, 'clone', '-q', '-b', ctx.config.team.branch, origin, '.'); as(w, 'm@example.invalid', 'M');
  const forged = { kind: 'deployment', binding: 'release-7', status: 'approved', signatures: [{ by: { developer: 'ben' }, roles: ['release'], at: '2026-01-01T00:00:00Z' }, { by: { developer: 'mallory' }, roles: ['release'] }] };
  write(w, 'members/mallory.json', JSON.stringify({ developer: 'mallory', expires: '2999-01-01T00:00:00Z', items: {}, workers: 0, approvals: [forged] })); git(w, 'add', '.'); git(w, 'commit', '-qm', 'x'); git(w, 'push', '-q');
  await syncTeam(ctx);
  assert.equal(ctx.state.approvals[mine.id].signatures, undefined, 'the signature in ben\'s name from mallory\'s file is not taken');
  const fromMallory = ctx.state.meta.team.shared.approvals.filter((x) => x.developer === 'mallory');
  assert.deepEqual(fromMallory.map((x) => x.signatures.map((sg) => sg.by.developer)), [['mallory']], 'only the owner\'s own signature is read from the file, once');
  assert.throws(() => answer(ctx, mine.id), /holds none of the roles/, 'ann, without the role, cannot complete it');
  // The same check in adoptSignatures itself, for any other caller.
  const added = ctx.store.transact((d, emit) => adoptSignatures(ctx, d, emit, [{ kind: 'deployment', binding: 'release-7', by: { email: null, name: null, developer: 'ben' }, developer: 'mallory' }], { env: NO_ORG }));
  assert.deepEqual(added, []);
  const ok = ctx.store.transact((d, emit) => adoptSignatures(ctx, d, emit, [{ kind: 'deployment', binding: 'release-7', by: { email: null, name: null, developer: 'ben' }, developer: 'ben' }], { env: NO_ORG }));
  assert.deepEqual(ok, [mine.id], 'a signature in the name of its own file\'s owner still counts');
});

// ---- C3-4: the recorded policy counts for every kind ---------------------------------------------------------------------

test('C3-4: a role removed from the policy for a moment approves nothing, for any kind', (t) => {
  const policy = { version: 1, approvals: { roles: { deployment: ['release'], migration: ['migration'], security: ['security'] }, people: { release: ['rel@example.invalid'], migration: ['dba@example.invalid'], security: ['sec@example.invalid'] } } };
  const { root, ctx } = makeProject(t, { settings: { policy } });
  assert.ok(ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env: NO_ORG })).ok, 'the policy is recorded');
  for (const kind of ['deployment', 'migration', 'accept-security-risk']) {
    const a = ask(ctx, { kind, title: `Allow ${kind}`, binding: `b-${kind}`, decision: `x-${kind}` });
    const saved = ctx.config.policy; ctx.config.policy = { version: 1 }; // weakened in memory, not approved
    as(root, 'other@example.invalid', 'Other');
    try { assert.throws(() => answer(ctx, a.id), /holds none of the roles/, kind); } finally { ctx.config.policy = saved; }
    assert.equal(ctx.state.approvals[a.id].status, 'pending', kind);
  }
  // A holder named only by the weakened policy holds nothing either: only people both policies name hold a role.
  const a = ask(ctx, { kind: 'deployment', title: 'Deploy', binding: 'b-2' });
  ctx.config.policy = { version: 1, approvals: { roles: { deployment: ['release'] }, people: { release: ['other@example.invalid'] } } };
  assert.throws(() => answer(ctx, a.id), /holds none of the roles/);
});

// ---- C2-5, C3-6, C2-16: the verification run ------------------------------------------------------------------------------

test('C2-5: a run whose command names production says so in the title, the run record and the texts, besides the configured environment', async (t) => {
  const settings = { migrations: { verifyCommand: ['node', '-e', 'process.exit(0)', 'production'], timeoutSeconds: 60 } };
  const { ctx, root } = makeProject(t, { settings }); write(root, 'db/migrations/002.sql', 'CREATE TABLE a (id int);\n');
  const tg = targetOf(settings.migrations); assert.equal(tg.local, false); assert.equal(tg.environment, 'development'); assert.equal(tg.named, 'production');
  const a = authorizeMigration(ctx, { run: true });
  assert.match(a.title, /development database as configured, though the command names "production"/); assert.doesNotMatch(a.title, /^Run the migrations against the development database once$/);
  assert.match(checkText(checkMigrations(ctx), ctx.state), /against the development database as configured, though the command names "production"/);
  answer(ctx, a.id); const rec = await verifyMigrations(ctx);
  assert.equal(rec.ok, true); assert.equal(rec.named, 'production'); assert.match(migrationRunText(rec), /passed against the development database as configured, though the command names "production"/);
  assert.ok(ctx.store.recent(5).some((e) => e.type === 'migrations.verified' && /names "production"/.test(e.summary)));
  assert.equal(targetOf({ environment: 'staging', verifyCommand: ['npm', 'run', 'migrate'] }).text, 'the staging database');
});

test('C3-6 and C2-16: a passing run counts only for the command it ran, and check says what the runs cover', async (t) => {
  const settings = { migrations: { verifyCommand: ['node', '-e', 'process.exit(0)'], timeoutSeconds: 60 } };
  const { ctx, root } = makeProject(t, { settings }); write(root, 'db/migrations/002.sql', 'CREATE TABLE a (id int);\n');
  let r = checkMigrations(ctx); assert.match(checkText(r, ctx.state), /1 of 1 changed migration\(s\) not yet verified[\s\S]*Run: devpilot migrations verify/);
  const rec = await verifyMigrations(ctx); assert.equal(rec.ok, true); assert.ok(rec.setup);
  r = checkMigrations(ctx); assert.equal(r.gate.ok, true); const text = checkText(r, ctx.state);
  assert.match(text, new RegExp(`Verified by ${rec.id} for the current content of every changed migration`)); assert.doesNotMatch(text, /Run: devpilot migrations verify/);
  // The real command is put in place after a no-op run: the no-op run verifies nothing.
  ctx.config.migrations.verifyCommand = ['node', '-e', 'process.exit(1)'];
  r = checkMigrations(ctx); assert.equal(r.gate.ok, false); const why = r.gate.reasons.find((x) => x.code === 'MIGRATION_UNVERIFIED');
  assert.ok(why); assert.match(why.text, /another command or environment does not count/);
  ctx.config.migrations.environment = 'test'; ctx.config.migrations.verifyCommand = ['node', '-e', 'process.exit(0)'];
  assert.equal(checkMigrations(ctx).gate.ok, false, 'another environment does not count either');
  // A run recorded without the command it ran, as by an earlier version, does not count.
  ctx.config.migrations.environment = 'development'; ctx.store.transact((d) => { for (const x of d.meta.migrationRuns.runs) delete x.setup; });
  assert.equal(checkMigrations(ctx).gate.ok, false);
});

// ---- C3-10 / C4-4: naming patterns ------------------------------------------------------------------------------------------

test('C3-10/C4-4: a naming pattern that can backtrack for ever is refused before it runs, with the reason, and the check stays fast', () => {
  const evil = '^T-\\d+: (\\w+\\s?)+$';
  const d = { items: {}, commits: { c1: { sha: 'c1c1c1c1c1c1', status: 'verified', subject: `T-1: ${'word '.repeat(9)}(v2)`, routes: {} } } };
  const ctx = { config: { delivery: { routes: [] } }, git: null };
  const t0 = Date.now(); const out = namingViolations(ctx, d, { commit: [evil] }); const ms = Date.now() - t0;
  assert.ok(ms < 500, `took ${ms} ms`);
  assert.equal(out.length, 1); assert.equal(out[0].code, 'POLICY_PATTERN_INVALID'); assert.match(out[0].message, /repeats a group that has alternatives, or in which every part is optional or repeated[\s\S]*catastrophic backtracking/);
  for (const p of ['(a|ab)*c', '((a+))+', '(\\d*)*x', 'x'.repeat(201)]) assert.ok(unsafePattern(p), p);
  for (const p of ['^T-\\d+: .+$', '^(feat|fix)(\\([a-z]+\\))?: .+', '^feature/[a-z0-9-]+$', '^(?<t>T-\\d+): \\S', '^[A-Z]+-\\d+:\\s*\\S+', '\\s*\\S+\\s*x']) assert.equal(unsafePattern(p), null, p);
  // Repeated parts in a row are not refused by the static check (re-review of C3-10/C4-4): the time limit of every match bounds them.
  for (const p of ['\\w+\\w+\\w+x', '\\s*\\s+x', '.*.*x', '\\w+\\d+$']) { assert.equal(unsafePattern(p), null, p); const t = performance.now(); const r = namingViolations(ctx, d, { commit: [p] }); assert.ok(performance.now() - t < 1000, p); assert.ok(['COMMIT_NAME', 'POLICY_PATTERN_TIMEOUT'].includes(r[0]?.code), p); }
  { const t = performance.now(); new RegExp('^[A-Z]+-\\d+:\\s*\\S+x', 'u').test('a b '.repeat(50)); assert.ok(performance.now() - t < 100, 'an accepted pair of opposite classes stays fast'); }
  // A safe pattern still decides as before.
  assert.equal(namingViolations(ctx, d, { commit: ['^T-\\d+: .+$'] }).length, 0); assert.equal(namingViolations(ctx, d, { commit: ['^X-'] })[0].code, 'COMMIT_NAME');
});
