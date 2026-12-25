// Cross-layer contract checks: the data model against the database schema and the types, the code's own API calls,
// breaking changes between versions of the API contract and the typed approval they need, and full-stack features.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approveAll, drive, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { modelDrift, scanModels, typeFamily } from '../src/lib/model-drift.mjs';
import { consumerDrift, scanCalls } from '../src/lib/contract.mjs';
import { BREAKING_KIND, breakingApproval, breakingBinding, breakingStatus, compareContracts, contractGate, proposedChange } from '../src/lib/api-changes.mjs';
import { snapshotArtifact } from '../src/lib/artifacts.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { checkPlan } from '../src/lib/plan.mjs';
import { featureState, rows } from '../src/lib/lifecycle.mjs';
import { readinessRecord } from '../src/lib/readiness.mjs';
import { createSimulated, simulatedPeople } from '../src/providers/simulated.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs');
const filesOf = (root) => { const out = []; const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.name === '.git' || e.name === '.devpilot') continue; if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r); } }; walk(root, ''); return out; };
const codes = (r) => r.problems.map((p) => `${p.code} ${p.entity}${p.field ? `.${p.field}` : ''} ${p.where ?? ''}`.trim()).sort();

// ---- the data model --------------------------------------------------------------------------------------------------

const MODELS = {
  entities: [
    { id: 'E-1', name: 'LeaveRequest', fields: [{ name: 'id', type: 'uuid', required: true }, { name: 'start', type: 'date', required: true }, { name: 'days', type: 'integer', required: true }, { name: 'status', type: 'LeaveStatus' }, { name: 'owner', type: 'uuid', references: 'E-2' }] },
    { id: 'E-2', name: 'User', fields: [{ name: 'id', type: 'uuid', required: true }, { name: 'email', type: 'string', required: true }] },
  ],
  dtos: [{ id: 'D-1', name: 'LeaveRequestInput', fields: [{ name: 'start', type: 'date' }, { name: 'days', type: 'integer' }] }],
  enums: [{ name: 'LeaveStatus', values: ['OPEN', 'CLOSED'] }],
};
const PRISMA = 'enum LeaveStatus {\n  OPEN\n  CLOSED\n}\n\nmodel LeaveRequest {\n  id      String      @id @default(uuid())\n  start   DateTime\n  days    Int\n  status  LeaveStatus\n  owner   User        @relation(fields: [ownerId], references: [id])\n  ownerId String\n  @@map("leave_requests")\n}\n\nmodel User {\n  id    String @id\n  email String\n}\n';
const SQL = 'CREATE TABLE IF NOT EXISTS "public"."leave_requests" (\n  id uuid PRIMARY KEY,\n  start date NOT NULL,\n  days integer NOT NULL,\n  status varchar(20) NOT NULL DEFAULT \'OPEN\',\n  owner_id uuid REFERENCES users(id),\n  CONSTRAINT days_positive CHECK (days > 0)\n);\nCREATE TABLE users (id uuid PRIMARY KEY, email text NOT NULL);\n';

test('the data model is compared with a Prisma schema and SQL migrations, in migration order', (t) => {
  const root = tempDir(t); write(root, 'prisma/schema.prisma', PRISMA); write(root, 'db/migrations/001_init.sql', SQL);
  const ok = modelDrift(root, { files: filesOf(root), models: MODELS });
  assert.equal(ok.checked, true); assert.deepEqual(ok.problems, []); assert.deepEqual(ok.database, ['Prisma schema 2', 'SQL 2']);
  // A later migration retypes one column and drops another; the Prisma schema loses a field, makes one optional and loses a model.
  write(root, 'db/migrations/002_change.sql', 'ALTER TABLE leave_requests DROP COLUMN start, ALTER COLUMN days TYPE text;\n-- a comment\n');
  write(root, 'prisma/schema.prisma', PRISMA.replace('  days    Int\n', '').replace('email String\n', 'email String?\n').replace(/\nmodel User \{[\s\S]*$/, '\n'));
  const r = modelDrift(root, { files: filesOf(root), models: MODELS });
  assert.deepEqual(codes(r), ['missing-entity User', 'missing-field LeaveRequest.days prisma/schema.prisma:6', 'missing-field LeaveRequest.start db/migrations/001_init.sql:1', 'type-mismatch LeaveRequest.days db/migrations/001_init.sql:1']);
  assert.match(r.problems.find((p) => p.code === 'type-mismatch').text, /days is integer in the given models\.json but text in the SQL leave_requests/);
  write(root, 'prisma/schema.prisma', PRISMA.replace('email String\n', 'email String?\n'));
  assert.ok(codes(modelDrift(root, { files: filesOf(root), models: MODELS })).includes('optional-mismatch User.email prisma/schema.prisma:16'));
});

test('TypeORM, Sequelize, SQLAlchemy and Django models are read field by field', (t) => {
  const root = tempDir(t);
  write(root, 'src/leave.entity.ts', "import { Entity, Column, PrimaryGeneratedColumn, ManyToOne, Index } from 'typeorm';\n@Entity('leave_requests')\nexport class LeaveRequest {\n  @PrimaryGeneratedColumn('uuid')\n  id: string;\n  @Column({ type: 'date' })\n  start: Date;\n  @Column()\n  @Index()\n  days: string;\n  @Column({ nullable: true })\n  status?: string;\n  @ManyToOne(() => User)\n  owner: User;\n}\n");
  write(root, 'src/user.model.js', "class User extends Model {}\nUser.init({\n  id: { type: DataTypes.UUID, primaryKey: true },\n  email: { type: DataTypes.STRING, allowNull: false },\n}, { sequelize });\nconst Other = sequelize.define('Holiday', { name: DataTypes.STRING });\n");
  write(root, 'app/models.py', "from sqlalchemy import Column, Integer, String\n\nclass LeaveRequest(Base):\n    __tablename__ = 'leave_requests'\n    id = Column(String, primary_key=True)\n    days: Mapped[int] = mapped_column(Integer, nullable=False)\n    owner = relationship('User')\n\n\nclass User(models.Model):\n    email = models.EmailField()\n\n    class Meta:\n        db_table = 'users'\n");
  const s = scanModels(root, filesOf(root)); const f = (kind, name) => s.database.find((d) => d.kind === kind && d.name === name).fields.map((x) => `${x.name}:${x.type}${x.optional ? '?' : ''}${x.relation ? '@' : ''}`);
  assert.deepEqual(f('typeorm', 'LeaveRequest'), ['id:uuid', 'start:date', 'days:string', 'status:string?', 'owner:User@']);
  assert.deepEqual(f('sequelize', 'User'), ['id:UUID', 'email:STRING']); assert.deepEqual(f('sequelize', 'Holiday'), ['name:STRING?']);
  assert.deepEqual(f('sqlalchemy', 'LeaveRequest'), ['id:String', 'days:Integer', 'owner:?@']); assert.deepEqual(f('django', 'User'), ['id:AutoField', 'email:EmailField']);
  const r = modelDrift(root, { files: filesOf(root), models: MODELS });
  assert.ok(codes(r).includes('type-mismatch LeaveRequest.days src/leave.entity.ts:2'), codes(r).join('\n'));
  assert.ok(codes(r).includes('missing-field LeaveRequest.start app/models.py:3')); assert.ok(codes(r).includes('missing-entity User'), 'TypeORM has no User');
  assert.ok(!codes(r).some((c) => c.startsWith('missing-field LeaveRequest.owner')), 'a relation field is the reference');
  assert.deepEqual([typeFamily('Optional[List[int]]'), typeFamily("'a' | 'b'"), typeFamily('Date | null'), typeFamily('Mystery')], [{ family: 'int', array: true }, { family: 'string', array: false }, { family: 'time', array: false }, { family: null, array: false }]);
});

test('types with model names are compared, and a model defined twice is reported', (t) => {
  const root = tempDir(t); write(root, 'prisma/schema.prisma', PRISMA);
  write(root, 'web/src/types.ts', "export interface LeaveRequest {\n  id: string;\n  start: string; // a date travels as a string\n  days: number;\n  status: 'OPEN' | 'CLOSED';\n  ownerId?: string;\n  approve(): void;\n}\nexport type LeaveRequestInput = { start: string, days: string };\n");
  write(root, 'api/schemas.py', 'from pydantic import BaseModel\n\nclass LeaveRequestInput(BaseModel):\n    start: date\n    days: int\n\n@dataclass\nclass User:\n    id: str\n    email: Optional[str] = None\n');
  let r = modelDrift(root, { files: filesOf(root), models: MODELS });
  // A TypeScript type and a Python model of one DTO are the two sides of the API, not a duplicate.
  assert.deepEqual(codes(r), ['type-mismatch LeaveRequestInput.days web/src/types.ts:9']);
  write(root, 'server/types.ts', 'export interface LeaveRequest { id: string; start: Date; days: number; status: string; ownerId: string }\n');
  r = modelDrift(root, { files: filesOf(root), models: MODELS });
  assert.ok(codes(r).includes('conflicting LeaveRequest server/types.ts:1'), codes(r).join('\n')); assert.match(r.problems.find((p) => p.code === 'conflicting').text, /defined 2 times as a TypeScript, with different fields: server\/types\.ts:1, web\/src\/types\.ts:1/);
  write(root, 'server/types.ts', "export interface LeaveRequest {\n  id: string;\n  start: string;\n  days: number;\n  status: 'OPEN' | 'CLOSED';\n  ownerId?: string;\n  approve(): void;\n}\n");
  assert.ok(codes(modelDrift(root, { files: filesOf(root), models: MODELS })).includes('duplicate LeaveRequest server/types.ts:1'));
});

test('without a database schema the model check is not checked, and without models.json it does not apply', (t) => {
  const root = tempDir(t); write(root, 'src/types.ts', 'export interface User { id: string; email: string }\n'); write(root, 'src/db.js', "const s = new mongoose.Schema({ name: String });\n");
  const r = modelDrift(root, { files: filesOf(root), models: MODELS });
  assert.equal(r.applies, true); assert.equal(r.checked, false); assert.match(r.reason, /No database schema was found[\s\S]*Mongoose schemas are not read[\s\S]*That is not a pass/); assert.deepEqual(r.problems, []);
  const none = modelDrift(root, { files: filesOf(root) }); assert.equal(none.applies, false); assert.match(none.reason, /no approved models\.json/);
});

test('the scans stay linear on large and hostile files', (t) => {
  const root = tempDir(t);
  write(root, 'a.ts', `interface LeaveRequest {${'a: b;'.repeat(150_000)}`);
  write(root, 'b.sql', `CREATE TABLE users (${'('.repeat(300_000)}`);
  write(root, 'c.prisma', `model User {\n${'  x String\n'.repeat(60_000)}`);
  write(root, 'd.py', Array.from({ length: 1500 }, (_, i) => `${' '.repeat(i)}class User(Base):`).join('\n'));
  write(root, 'e.js', `${"fetch('/x".repeat(60_000)}${'axios.get(`'.repeat(20_000)}${'api.get( '.repeat(40_000)}`);
  write(root, 'f.sql', `${'ALTER TABLE users ADD COLUMN x int, '.repeat(20_000)};`);
  write(root, 'g.ts', `interface ${'A'.repeat(100_000)}\ninterface A extends B${' '.repeat(200_000)}\ntype C${' '.repeat(200_000)}`); write(root, 'h.py', `class A${' '.repeat(200_000)}\nclass B(${' '.repeat(200_000)}`);
  write(root, 'i.js', `api.get${' '.repeat(200_000)}\nfetch(${' '.repeat(200_000)}\nbaseURL:${' '.repeat(200_000)}`);
  const begin = Date.now(); modelDrift(root, { files: filesOf(root), models: MODELS }); scanCalls(root, filesOf(root));
  assert.ok(Date.now() - begin < 8000, `took ${Date.now() - begin} ms`);
});

// ---- the code's own API calls ----------------------------------------------------------------------------------------

const API = { openapi: '3.0.3', paths: { '/leave': { get: { operationId: 'API-1' }, post: { operationId: 'API-2' } }, '/leave/{leaveId}': { delete: { operationId: 'API-3' } }, '/reports': { get: { operationId: 'API-4' } } } };
const CLIENT = [
  "const http = axios.create({ baseURL: '/api' });",
  "export const list = () => fetch('/api/leave');",
  'export const remove = (id) => fetch(`/api/leave/${id}`, { method: \'DELETE\', headers: { a: f(1) } });',
  "export const add = (body) => http.post('/leave', body);",
  "export const drop = (id) => api.delete('/leave/' + id);",
  "export const holidays = () => api.get('/holidays?year=2026');",
  "export const typed = () => this.http.get<Leave[]>('/leave');",
  'export const dynamic = (url) => fetch(url);',
  "export const outside = () => fetch('https://example.invalid/status');",
  "export const config = () => axios({ url: '/leave', method: 'post' });",
].join('\n');

test('API calls in the code are compared with the contract: undefined calls are drift, unused operations information', (t) => {
  const root = tempDir(t); write(root, 'web/client.ts', CLIENT); write(root, 'web/client.test.ts', "fetch('/only-in-a-test');\n");
  const s = scanCalls(root, filesOf(root));
  assert.deepEqual(s.calls.map((c) => `${c.method} ${c.path}`), ['GET /api/leave', 'DELETE /api/leave/{}', 'POST /leave', 'DELETE /leave/{}', 'GET /holidays', 'GET /leave', 'POST /leave']);
  assert.deepEqual(s.bases, ['/api']); assert.equal(s.dynamic, 1, 'the absolute URL is not compared');
  const r = consumerDrift(root, { files: filesOf(root), openapi: API });
  assert.equal(r.checked, true); assert.deepEqual(r.undefined.map((x) => `${x.method} ${x.path} ${x.source}`), ['GET /holidays web/client.ts:6']);
  assert.deepEqual(r.unused, ['GET /reports (API-4)']);
  assert.equal(r.findings.length, 1); assert.equal(r.findings[0].severity, 'high'); assert.match(r.findings[0].title, /calls GET \/holidays, which is not in the contract/);
  // A wrong method is a call the contract does not have, too.
  write(root, 'web/client.ts', "export const x = () => api.put('/leave');\n"); assert.deepEqual(consumerDrift(root, { files: filesOf(root), openapi: API }).undefined.map((x) => x.method), ['PUT']);
  write(root, 'web/client.ts', 'export const x = (u) => fetch(u);\n'); const none = consumerDrift(root, { files: filesOf(root), openapi: API });
  assert.equal(none.applies, false); assert.match(none.reason, /No HTTP call with a literal path/);
  assert.match(consumerDrift(root, { files: filesOf(root) }).reason, /no approved api\/openapi\.json/);
});

// ---- breaking API changes --------------------------------------------------------------------------------------------

const V1 = {
  openapi: '3.0.3', info: { title: 'Leave', version: '1' }, security: [{ bearer: [] }],
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' }, key: { type: 'apiKey', in: 'header', name: 'X-Key' } }, schemas: { Leave: { type: 'object', required: ['id', 'days'], properties: { id: { type: 'string' }, days: { type: 'integer' }, note: { type: 'string' }, kind: { type: 'string', enum: ['annual', 'sick'] } } } } },
  paths: {
    '/leave': {
      get: { operationId: 'API-1', parameters: [{ name: 'page', in: 'query', schema: { type: 'integer' } }], responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Leave' } } } } } } },
      post: { operationId: 'API-2', requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['days'], properties: { days: { type: 'integer' }, kind: { type: 'string', enum: ['annual', 'sick'] }, note: { type: 'string' } } } } } }, responses: { 201: { description: 'made', content: { 'application/json': { schema: { $ref: '#/components/schemas/Leave' } } } } } },
    },
    '/leave/{leaveId}': { delete: { operationId: 'API-3', parameters: [{ name: 'leaveId', in: 'path', required: true, schema: { type: 'string' } }], responses: { 204: { description: 'gone' } } } },
    '/reports': { get: { operationId: 'API-4', security: [], responses: { 200: { description: 'ok' } } } },
  },
};
function v2() {
  const d = structuredClone(V1);
  delete d.paths['/reports'];
  d.paths['/leave/{leaveId}'] = { get: { operationId: 'API-5', responses: { 200: { description: 'ok' } } } };
  d.paths['/leave'].get.parameters[0].required = true;
  const body = d.paths['/leave'].post.requestBody.content['application/json'].schema; body.required = ['days', 'note']; body.properties.kind.enum = ['annual'];
  const leave = d.components.schemas.Leave; delete leave.properties.note; leave.properties.days = { type: 'string' };
  d.paths['/leave'].post.security = [{ key: [] }];
  return d;
}
const doc = (x) => ({ doc: x, hash: `hash-${x.info.version}`, source: `version ${x.info.version}` });

test('breaking changes between two contract versions are found; additions and a renamed path parameter are not breaking', () => {
  const r = compareContracts(doc(V1), doc({ ...v2(), info: { version: '2' } }));
  assert.equal(r.checked, true);
  assert.deepEqual(r.breaking.map((c) => `${c.code} ${c.method} ${c.path} ${c.where}`.trim()).sort(), [
    'changed-auth POST /leave security', 'narrowed-enum POST /leave kind', 'new-required-field POST /leave note', 'new-required-parameter GET /leave query page',
    'removed-field GET /leave body[].note', 'removed-field POST /leave note', 'removed-operation DELETE /leave/{leaveId}', 'removed-path GET /reports',
    'retyped GET /leave body[].days', 'retyped POST /leave days',
  ].sort());
  assert.ok(r.info.some((c) => c.code === 'added-operation' && c.path === '/leave/{leaveId}'));
  const safe = structuredClone(V1); safe.info.version = '3';
  safe.paths['/leave'].post.requestBody.content['application/json'].schema.properties.reason = { type: 'string' }; safe.paths['/holidays'] = { get: { responses: { 200: { description: 'ok' } } } };
  safe.components.schemas.Leave.properties.kind.enum = ['annual', 'sick', 'parental']; safe.paths['/leave'].post.requestBody.content['application/json'].schema.properties.days = { type: 'number' };
  safe.paths['/leave/{id}'] = { delete: { ...safe.paths['/leave/{leaveId}'].delete, parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] } }; delete safe.paths['/leave/{leaveId}'];
  const s = compareContracts(doc(V1), doc(safe));
  assert.deepEqual(s.breaking, []); assert.deepEqual(s.info.map((c) => c.code).sort(), ['added-operation', 'widened-enum', 'widened-enum']);
  const auth = structuredClone(V1); auth.info.version = '4'; auth.components.securitySchemes.bearer.scheme = 'basic';
  assert.deepEqual(uniqCodes(compareContracts(doc(V1), doc(auth))), ['changed-auth']);
  assert.equal(compareContracts(doc(V1), { doc: {}, hash: 'x' }).checked, false);
});
const uniqCodes = (r) => [...new Set(r.breaking.map((c) => c.code))];

const approveVersion = (root, d) => { write(root, '.devpilot/docs/api/openapi.json', JSON.stringify(d, null, 2)); return snapshotArtifact(root, 'api', { status: 'approved' }).version; };
const ROUTE = { id: 'main', target: 'main' };
const RELEASE = { ready: true, met: 1, of: 1, conditions: [] };
const releaseReason = (ctx) => readinessRecord(ctx, ctx.state, { release: RELEASE }).states.find((s) => s.id === 'release-prepared').reason;

test('a breaking change is refused without a typed approval, and accepted only with one bound to both versions', (t) => {
  const { root, ctx } = makeProject(t);
  assert.equal(breakingStatus(root, ctx.state).applies, false); assert.equal(contractGate(ctx, ROUTE).ok, true, 'one approved version has nothing to compare');
  const a = approveVersion(root, V1); const b = approveVersion(root, { ...v2(), info: { version: '2' } });
  const s = breakingStatus(root, ctx.state); assert.equal(s.open, true); assert.equal(s.breaking.length, 10); assert.deepEqual([s.from.version, s.to.version], [a.v, b.v]);
  const held = contractGate(ctx, ROUTE); assert.equal(held.ok, false); assert.match(held.reasons[0].text, /10 breaking API change\(s\)[\s\S]*not approved by the user/);
  const ap = ctx.state.approvals[held.approval]; assert.equal(ap.kind, BREAKING_KIND); assert.equal(ap.status, 'pending'); assert.deepEqual([ap.items.from.hash, ap.items.to.hash], [a.files[0].sha256, b.files[0].sha256]);
  const blocker = Object.values(ctx.state.blockers).find((x) => x.contractGate && x.status === 'open'); assert.match(blocker.title, /held by an unapproved breaking API change/); assert.match(blocker.recommended, new RegExp(`approve ${ap.id}`));
  assert.match(releaseReason(ctx), /breaking API change\(s\)[\s\S]*not approved/);
  // A dialog answer is refused; an approval recorded from a dialog, or bound to other versions, does not count.
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, ap.id, 'approved', { source: 'user-question' })), /only by typing "approve/);
  ctx.store.transact((d) => {
    d.approvals['A-900'] = { id: 'A-900', kind: BREAKING_KIND, status: 'approved', binding: breakingBinding(s.from.hash, s.to.hash), items: { from: s.from, to: s.to }, evidence: { source: 'user-question' } };
    d.approvals['A-901'] = { id: 'A-901', kind: BREAKING_KIND, status: 'approved', binding: breakingBinding('other', s.to.hash), items: { from: { hash: 'other' }, to: s.to }, evidence: { source: 'user-prompt' } };
  });
  assert.equal(breakingApproval(ctx.state, s.from.hash, s.to.hash), null); assert.equal(contractGate(ctx, ROUTE).ok, false);
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, ap.id, 'approved', { source: 'user-prompt', text: `approve ${ap.id}` }));
  assert.equal(contractGate(ctx, ROUTE).ok, true); assert.equal(ctx.state.blockers[blocker.id].status, 'resolved'); assert.doesNotMatch(releaseReason(ctx), /breaking/);
  // The next version is a new pair: the earlier approval does not cover it, and a rejection is not asked again.
  const v3 = { ...v2(), info: { version: '3' } }; delete v3.paths['/leave'].get; approveVersion(root, v3);
  const again = contractGate(ctx, ROUTE); assert.equal(again.ok, false); assert.notEqual(again.approval, ap.id); assert.match(again.reasons[0].text, /1 breaking API change/);
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, again.approval, 'rejected', { source: 'user-prompt', text: `reject ${again.approval}` }));
  const after = contractGate(ctx, ROUTE); assert.equal(after.ok, false); assert.equal(after.approval, again.approval); assert.match(after.reasons[0].remedy, /was rejected/);
});

test('a recorded contract version that was changed afterwards holds delivery: breaking changes cannot be ruled out', (t) => {
  const { root, ctx } = makeProject(t); approveVersion(root, V1); const b = approveVersion(root, { ...V1, info: { version: '2' } });
  assert.equal(contractGate(ctx, ROUTE).ok, true, 'no breaking change');
  write(root, `.devpilot/artifacts/api/v${b.v}/api/openapi.json`, '{"changed": true}');
  const g = contractGate(ctx, ROUTE); assert.equal(g.ok, false); assert.equal(g.approval, null); assert.match(g.reasons[0].text, /cannot be ruled out/);
});

test('delivery waits for the typed approval of a breaking API change, then goes ahead', async (t) => {
  let time = Date.parse('2026-06-01T10:00:00Z');
  const settings = { delivery: { provider: 'simulated', authorized: true, pollSeconds: 5, backoffSeconds: 1, routes: [{ id: 'main', target: 'main' }] }, capabilities: { enabled: false }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 } };
  const { root, ctx } = makeProject(t, { remote: true, branch: 'feature', settings, now: () => time });
  const people = simulatedPeople(ctx.config.delivery, { git: ctx.git, root: ctx.root }); createSimulated(ctx.config.delivery, { git: ctx.git, root: ctx.root });
  approveVersion(root, V1); approveVersion(root, { ...v2(), info: { version: '2' } });
  start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(ctx.state.items.T1.verification, 'verified'); assert.equal(people.list().length, 0, 'nothing was delivered');
  const held = Object.values(ctx.state.blockers).find((x) => x.status === 'open' && x.contractGate); assert.ok(held);
  const pending = Object.values(ctx.state.approvals).filter((x) => x.kind === BREAKING_KIND && x.status === 'pending'); assert.equal(pending.length, 1);
  approveAll(ctx); time += 60_000; await drive(ctx);
  assert.equal(people.list().length, 1, 'delivered after the typed approval'); assert.equal(ctx.state.blockers[held.id].status, 'resolved');
});

test('devpilot contract compares a proposed version, asks for the approval, and keeps its exit codes', (t) => {
  const { root } = makeProject(t); approveVersion(root, V1); write(root, 'proposed.json', JSON.stringify({ ...v2(), info: { version: '2' } }));
  const cli = (...args) => spawnSync(process.execPath, [CLI, 'contract', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
  const p = proposedChange(root, null, { against: { path: path.join(root, 'proposed.json'), label: 'proposed.json' } }); assert.equal(p.breaking.length, 10); assert.equal(p.open, true);
  // The working copy equals the approved version, so there is nothing proposed until it changes.
  write(root, '.devpilot/docs/api/openapi.json', JSON.stringify(V1, null, 2)); assert.equal(proposedChange(root, null), null);
  let r = cli('breaking', '--against', 'proposed.json'); assert.equal(r.status, 1, r.stderr); assert.match(r.stdout, /Breaking API changes from api\/openapi\.json of API contracts version 1 to proposed\.json: 10, not approved/);
  r = cli('breaking', '--against', 'proposed.json', '--ask'); assert.equal(r.status, 0, r.stderr); const id = /Waiting for the user: (A-\d+)/.exec(r.stdout)?.[1]; assert.ok(id, r.stdout);
  r = cli('breaking', '--json'); assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).breaking.proposed, null);
  r = cli('routes'); assert.equal(r.status, 3); assert.match(r.stdout, /Contract drift not checked/);
  r = cli('models'); assert.equal(r.status, 0); assert.match(r.stdout, /Model consistency: not applicable/);
  r = cli('wrong'); assert.equal(r.status, 2);
  r = cli(); assert.equal(r.status, 3, 'the routes were not checked'); assert.match(r.stdout, /API calls not compared[\s\S]*Features: the plan has none/);
});

// ---- full-stack features ---------------------------------------------------------------------------------------------

const PLAN = (extra = []) => ({ items: [{ id: 'E1', kind: 'epic', title: 'Leave' }, { id: 'F1', kind: 'story', parent: 'E1', title: 'Request leave', feature: true, layers: ['ui', 'api', 'service', 'data'] },
  task('T1', { parent: 'F1', role: 'frontend' }), task('T2', { parent: 'F1', endpoints: ['API-1'] }), task('T3', { parent: 'F1', entities: ['E-1'] }), ...extra] });

test('a plan whose feature names a layer no task builds is warned about', () => {
  const layerWarnings = (p) => checkPlan(p).warnings.filter((w) => /the feature names the layer/.test(w));
  assert.deepEqual(layerWarnings(PLAN()), ['F1: the feature names the layer "service", and no task below it builds that layer. Until a task with "layer": "service" is added or the layer is taken out, the feature is never implemented']);
  assert.deepEqual(checkPlan(PLAN()).errors, []); assert.deepEqual(layerWarnings(PLAN([task('T4', { parent: 'F1', layer: 'service' })])), []);
  const own = PLAN([task('T4', { parent: 'F1', layer: 'service' })]); own.items[2].layer = 'data'; // the task's own layer wins over its role
  assert.match(layerWarnings(own).join('\n'), /layer "ui"/);
  assert.match(checkPlan({ items: [{ id: 'S1', kind: 'story', title: 'x', layers: ['api'] }, task('T9', { parent: 'S1', layers: ['bogus'] })] }).errors.join('\n'), /layers/);
});

/** A state with the feature's tasks as given. */
const stateOf = (over = {}, extra = {}) => {
  const items = Object.fromEntries(PLAN([task('T4', { parent: 'F1', layer: 'service' })]).items.map((it) => [it.id, { gates: [], impl: 'implemented', verification: 'verified', delivery: 'committed', activation: 'not_applicable', ...it, ...over[it.id] }]));
  return { items, prs: {}, approvals: {}, evidence: {}, meta: {}, blockers: {}, ...extra };
};

test('a feature is implemented only when every layer has a verified task; the other states stay separate', () => {
  let f = featureState(stateOf({ T4: { deferred: true } }), stateOf().items.F1);
  assert.deepEqual(f.missing, ['service']); assert.equal(f.states.implementation.status, 'incomplete'); assert.match(f.states.implementation.reason, /service/);
  f = featureState(stateOf({ T2: { verification: 'testing' } }), stateOf().items.F1); assert.equal(f.states.implementation.status, 'incomplete'); assert.match(f.states.implementation.reason, /not verified yet: T2/);
  const done = stateOf(); f = featureState(done, done.items.F1);
  assert.deepEqual(Object.fromEntries(Object.entries(f.states).map(([k, v]) => [k, v.status])), { implementation: 'complete', acceptance: 'not-requested', prApproval: 'unknown', merge: 'not-merged', production: 'not-ready' });
  assert.deepEqual(f.layers.map((l) => `${l.layer}:${l.tasks.join('+')}`), ['ui:T1', 'api:T2', 'service:T4', 'data:T3']);
  const uat = stateOf({ F1: { gates: [{ kind: 'uat', title: 'People try it', status: 'open' }] } }); assert.equal(featureState(uat, uat.items.F1).states.acceptance.status, 'waiting');
  uat.items.F1.gates[0].status = 'cleared'; assert.equal(featureState(uat, uat.items.F1).states.acceptance.status, 'accepted');
  const prs = { P1: { key: 'P1', items: ['T1', 'T2', 'T3', 'T4'], state: 'open', review: 'pending', createdAt: '2026-06-01' } };
  const pr = stateOf({}, { prs }); assert.equal(featureState(pr, pr.items.F1, { live: true }).states.prApproval.status, 'waiting');
  prs.P1.review = 'approved'; assert.equal(featureState(pr, pr.items.F1, { live: true }).states.prApproval.status, 'approved'); assert.equal(featureState(pr, pr.items.F1).states.prApproval.status, 'unknown', 'never from a simulated provider');
  const merged = (gates = []) => stateOf(Object.fromEntries(['T1', 'T2', 'T3', 'T4'].map((id) => [id, { delivery: 'merged', ...(id === 'T1' ? { gates } : {}) }])));
  let m = merged(); assert.deepEqual([featureState(m, m.items.F1).states.merge.status, featureState(m, m.items.F1).states.production.status], ['merged', 'not-assessed']);
  m = merged([{ kind: 'release', title: 'Release notes', status: 'open' }]); assert.equal(featureState(m, m.items.F1).states.production.status, 'waiting');
  m.items.T1.gates[0].status = 'cleared'; assert.equal(featureState(m, m.items.F1).states.production.status, 'ready');
});

test('readiness does not count a feature with a missing layer as implemented', (t) => {
  const { ctx } = makeProject(t);
  const d = stateOf({ T4: { deferred: true } }); const given = rows(d);
  const rec = readinessRecord(ctx, d, { rows: given }); const s = rec.states.find((x) => x.id === 'locally-implemented');
  assert.equal(s.status, 'not-reached'); assert.match(s.reason, /feature F1 has no task for the layer\(s\) service/);
  const ok = stateOf(); assert.equal(readinessRecord(ctx, ok, { rows: rows(ok) }).states.find((x) => x.id === 'locally-implemented').status, 'reached');
});

test('recursive and shared schemas are compared once for each operation, so a large contract stays fast and complete', () => {
  const node = (extra = {}) => ({ type: 'object', properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/components/schemas/Node' } }, parent: { $ref: '#/components/schemas/Node' }, next: { $ref: '#/components/schemas/Node' }, ...extra } });
  const api = (n) => ({ openapi: '3.0.3', components: { schemas: { Node: n } }, paths: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`/tree${i}`, { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } } } } } }])) });
  const same = compareContracts({ doc: api(node()), hash: 'a' }, { doc: api(node()), hash: 'b' }); assert.equal(same.partial, null); assert.deepEqual(same.breaking, []);
  const gone = node(); delete gone.properties.name;
  const r = compareContracts({ doc: api(node()), hash: 'a' }, { doc: api(gone), hash: 'b' }); assert.equal(r.partial, null); assert.equal(r.breaking.length, 300, 'once for each operation that returns it'); assert.ok(r.breaking.every((c) => c.code === 'removed-field' && c.where === 'name'));
});
