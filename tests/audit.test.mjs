// The audit trail: the hash chain of the state journal, its check, anchors, the export of material actions and doctor.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Store } from '../src/lib/store.mjs';
import { auditRecords, exportAudit, verifyChain } from '../src/lib/audit.mjs';
import { doctor } from '../src/lib/doctor.mjs';
import { sha256 } from '../src/lib/util.mjs';
import { makeProject, tempDir } from './helpers.mjs';

const ROOT = path.resolve('.');
const lib = pathToFileURL(path.resolve('src/lib/store.mjs')).href;
const lines = (s) => fs.readFileSync(s.journalFile, 'utf8').split('\n').filter(Boolean);
const entries = (s) => lines(s).map((l) => JSON.parse(l));
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/devpilot.mjs'), ...args], { cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'session-1', CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: cwd, DEVPILOT_MANAGED_DIR: cwd } });
const few = (t, n) => { const dir = tempDir(t); const s = new Store(dir); for (let i = 0; i < n; i++) s.transact((d) => { d.meta.a = i; }); return s; };

test('a fresh journal is one chain: each entry names the hash before it', (t) => {
  const s = new Store(tempDir(t)); for (let i = 0; i < 3; i++) s.transact((d, emit) => { d.meta.a = i; emit('x', { summary: `step ${i}` }); });
  const e = entries(s); assert.equal(e[0].prev, ''); for (let i = 1; i < e.length; i++) assert.equal(e[i].prev, e[i - 1].hash);
  const r = verifyChain(s.root); assert.deepEqual({ ok: r.ok, entries: r.entries, hashed: r.hashed, firstHashed: r.firstHashed, breaks: r.breaks }, { ok: true, entries: 3, hashed: 3, firstHashed: 1, breaks: [] }); assert.equal(r.head, e.at(-1).hash);
});

test('a journal written without hashes stays valid, and the chain starts at the first hashed entry', (t) => {
  const s = new Store(tempDir(t)); fs.mkdirSync(s.stateDir, { recursive: true });
  fs.writeFileSync(s.journalFile, [1, 2].map((n) => JSON.stringify({ seq: n, ts: '2025-01-01T00:00:00.000Z', actor: 'engine', type: 'state.updated', patch: { [`meta/old${n}`]: n } })).join('\n') + '\n');
  s.transact((d) => { d.meta.c = 3; }); s.transact((d) => { d.meta.d = 4; });
  const e = entries(s); assert.equal(e[2].seq, 3); assert.equal(e[2].prev, ''); assert.equal(s.read().meta.old1, 1);
  const r = verifyChain(s.root); assert.equal(r.ok, true, JSON.stringify(r.breaks)); assert.equal(r.firstHashed, 3); assert.equal(r.hashed, 2); assert.deepEqual(s.verify().problems, []);
  // Taking the hash away from an entry once the chain has started is a break, not an older entry.
  const { hash, ...stripped } = e[3]; fs.writeFileSync(s.journalFile, [...lines(s).slice(0, 3), JSON.stringify(stripped)].join('\n') + '\n'); void hash;
  assert.deepEqual(verifyChain(s.root).breaks.map((b) => b.kind), ['unhashed']);
  // So is taking it away from the first entries: the first hashed one then refers to an entry that is not there.
  fs.writeFileSync(s.journalFile, [JSON.stringify((({ hash: h, ...x }) => x)(e[2])), JSON.stringify(e[3])].join('\n') + '\n');
  assert.match(verifyChain(s.root).breaks.map((b) => b.reason).join(' '), /refers to an earlier entry/);
});

test('an edited entry in the middle is found, reported where it is, and nothing is repaired or blocked', (t) => {
  const s = few(t, 5);
  const l = lines(s); l[2] = l[2].replace('"meta/a":2', '"meta/a":7'); fs.writeFileSync(s.journalFile, `${l.join('\n')}\n`); const changed = fs.readFileSync(s.journalFile, 'utf8');
  const r = verifyChain(s.root); assert.equal(r.ok, false); assert.deepEqual(r.breaks.map((b) => [b.index, b.kind]), [[3, 'content']]);
  s.transact((d) => { d.meta.b = 1; }); assert.equal(s.read().meta.b, 1, 'work goes on');
  assert.ok(fs.readFileSync(s.journalFile, 'utf8').startsWith(changed), 'the changed entry is kept as it is'); assert.deepEqual(verifyChain(s.root).breaks.map((b) => b.index), [3]);
});

test('a removed entry is found', (t) => {
  const s = few(t, 5);
  fs.writeFileSync(s.journalFile, `${lines(s).filter((_, i) => i !== 2).join('\n')}\n`);
  const r = verifyChain(s.root); assert.equal(r.ok, false); assert.deepEqual(r.breaks.map((b) => b.kind).sort(), ['link', 'sequence']); assert.ok(r.breaks.every((b) => b.seq === 4));
});

test('a last line cut off by a crash is not a break', (t) => {
  const s = few(t, 3);
  fs.appendFileSync(s.journalFile, '{"seq":4,"ts":"2026'); let r = verifyChain(s.root); assert.equal(r.ok, true); assert.equal(r.torn, true); assert.equal(r.entries, 3);
  s.transact((d) => { d.meta.z = 1; }); r = verifyChain(s.root); assert.deepEqual([r.ok, r.torn, r.entries, r.hashed], [true, false, 4, 4]);
});

test('many processes writing at once still make one valid chain', async (t) => {
  const dir = tempDir(t); const code = `import { Store } from '${lib}'; const s = new Store(process.argv[1]); for (let i = 0; i < 12; i++) s.transact((d, emit) => { d.meta.n = (d.meta.n ?? 0) + 1; emit('x', { summary: process.argv[2] + '-' + i }); });`;
  const codes = await Promise.all([1, 2, 3, 4, 5].map((n) => new Promise((r) => spawn(process.execPath, ['--input-type=module', '-e', code, dir, String(n)], { stdio: 'inherit' }).on('close', r))));
  assert.deepEqual(codes, [0, 0, 0, 0, 0]); const r = verifyChain(dir); assert.equal(r.ok, true, JSON.stringify(r.breaks.slice(0, 3))); assert.equal(r.hashed, 60); assert.equal(new Store(dir).read().meta.n, 60);
});

test('an anchor kept elsewhere detects a chain rewritten as a whole', (t) => {
  const s = new Store(tempDir(t)); for (let i = 0; i < 3; i++) s.transact((d) => { d.meta.a = i; }); const anchor = verifyChain(s.root).head;
  s.transact((d) => { d.meta.a = 9; }); let r = verifyChain(s.root, { anchor: anchor.slice(0, 20) }); assert.deepEqual([r.ok, r.anchor.found, r.anchor.seq, r.anchor.intact], [true, true, 3, true]);
  // Someone with access to the file changes entry 2 and computes every hash again: the chain checks out by itself.
  let prev = ''; const rewritten = entries(s).map((e, i) => { const { hash, ...body } = e; void hash; if (i === 1) body.patch = { 'meta/a': 5 }; body.prev = prev; const h = sha256(`${prev}\n${JSON.stringify(body)}`); prev = h; return JSON.stringify({ ...body, hash: h }); });
  fs.writeFileSync(s.journalFile, `${rewritten.join('\n')}\n`); assert.equal(verifyChain(s.root).ok, true, 'tamper-evident, not tamper-proof');
  r = verifyChain(s.root, { anchor }); assert.deepEqual([r.ok, r.anchor.found], [false, false]);
  assert.throws(() => verifyChain(s.root, { anchor: 'abc' }), /at least its first 16/);
});

test('the export lists material actions with stable IDs, evidence sources and no secrets', (t) => {
  const dir = tempDir(t); let time = Date.parse('2026-03-01T10:00:00Z'); const s = new Store(dir, { clock: () => time }); fs.mkdirSync(s.stateDir, { recursive: true });
  const tok = `gh${'p_'}${'a1B2'.repeat(9)}`;
  // A secret that reached the journal through an older version, which did not redact what it recorded.
  fs.writeFileSync(s.journalFile, `${JSON.stringify({ seq: 1, ts: '2026-02-01T00:00:00.000Z', actor: 'engine', type: 'blocker.opened', summary: `push failed with ${tok}`, patch: {} })}\n`);
  s.transact((d, emit) => { d.meta.team = { developer: 'dev-a' }; d.approvals['A-1'] = { id: 'A-1', kind: 'scope', title: 'Scope', status: 'pending' }; d.items.T1 = { id: 'T1', kind: 'task', title: 'Add T1', impl: 'ready' }; emit('approval.requested', { summary: 'A-1: Scope' }); });
  time += 60_000; s.transact((d, emit) => { Object.assign(d.approvals['A-1'], { status: 'approved', evidence: { source: 'user-prompt', session: 'session-1', text: 'approve A-1', hash: 'h1' } }); d.items.T1.impl = 'assigned'; d.workers['W-1'] = { id: 'W-1', role: 'builder', agent: 'builder', item: 'T1', status: 'running', session: 'session-1' }; emit('approval.approved', { summary: 'A-1 approved: Scope' }); });
  time += 60_000; s.transact((d, emit) => { d.workers['W-1'].status = 'done'; d.findings['F-1'] = { id: 'F-1', item: 'T1', severity: 'high', category: 'security', title: 'Token logged', status: 'OPEN', source: 'review' }; emit('finding.opened', { item: 'T1', summary: 'F-1 (high): Token logged' }); });
  s.transact((d) => { d.meta.noise = 1; });
  const ctx = { store: s, now: () => time, config: { audit: { retentionDays: 0 } } };
  const out = path.join(dir, 'out', 'a.jsonl'); const r = exportAudit(ctx, { out }); const text = fs.readFileSync(out, 'utf8');
  assert.equal(text.includes(tok), false, 'the secret is redacted'); assert.match(text, /\[redacted/);
  const recs = text.trim().split('\n').map((l) => JSON.parse(l)); assert.equal(recs[0].kind, 'header'); assert.equal(recs[0].chain.head, verifyChain(dir).head); assert.equal(r.records, recs.length - 1);
  const by = (action, extra = () => true) => recs.find((x) => x.action === action && extra(x));
  const approved = by('approval.changed', (x) => x.to === 'approved'); assert.deepEqual([approved.from, approved.details.evidence.source, approved.details.evidence.session, approved.developer], ['pending', 'user-prompt', 'session-1', 'dev-a']);
  assert.equal(by('task.created').subject, 'T1'); assert.deepEqual([by('task.changed').from, by('task.changed').to], ['ready', 'assigned']);
  assert.equal(by('worker.changed').to, 'done'); assert.equal(by('finding.created').details.security, true); assert.ok(by('finding.opened'));
  assert.equal(recs.some((x) => x.seq === 5), false, 'housekeeping is left out'); assert.ok(recs.slice(1).every((x) => /^AU-\d+-\d+$/.test(x.id) && x.at));
  assert.deepEqual(auditRecords(entries(s)).map((x) => x.id), recs.slice(1).map((x) => x.id), 'IDs are the same every time');
  assert.throws(() => exportAudit(ctx, { out }), /exists already/, 'an export is never overwritten');
  // --since and the retention setting only narrow the export. The journal keeps every entry.
  const since = exportAudit(ctx, { out: path.join(dir, 'b.jsonl'), since: '2026-03-01T10:00:30Z' }); assert.ok(since.records > 0 && since.records < r.records);
  const kept = exportAudit({ ...ctx, config: { audit: { retentionDays: 1 } } }, { out: path.join(dir, 'c.jsonl') }); assert.equal(kept.retentionDays, 1); assert.equal(kept.records, r.records - 1, 'the entry from February is outside one day');
  assert.equal(entries(s).length, 5); assert.throws(() => exportAudit(ctx, { since: 'last week', out: path.join(dir, 'd.jsonl') }), /--since/);
});

test('doctor reports the chain in one line and never repairs it; the command prints the head and fails on a break', async (t) => {
  const { root, ctx } = makeProject(t); const of = (l) => l.find((x) => x.name === 'Audit trail');
  let line = of(await doctor(ctx)); assert.equal(line.ok, true, line.text); assert.match(line.text, /hash chain intact/);
  let r = cli(root, 'audit', 'verify'); assert.equal(r.status, 0, r.stderr); const head = verifyChain(root).head; assert.ok(r.stdout.includes(head)); assert.match(r.stdout, /not tamper-proof/);
  assert.equal(cli(root, 'audit', 'verify', '--anchor', head).status, 0);
  r = cli(root, 'audit', 'export', '--out', 'audit.jsonl'); assert.equal(r.status, 0, r.stderr); assert.ok(fs.existsSync(path.join(root, 'audit.jsonl')));
  const l = fs.readFileSync(ctx.store.journalFile, 'utf8').split('\n'); l[0] = l[0].replace(/"ts":"2/, '"ts":"1'); fs.writeFileSync(ctx.store.journalFile, l.join('\n')); const changed = fs.readFileSync(ctx.store.journalFile, 'utf8');
  line = of(await doctor(ctx)); assert.equal(line.ok, false); assert.match(line.text, /break.*line 1.*Nothing was repaired/);
  try { await doctor(ctx, { repair: true }); } catch { /* a journal that is not whole may be refused */ }
  assert.equal(fs.readFileSync(ctx.store.journalFile, 'utf8'), changed, 'the changed journal is kept as it is');
  r = cli(root, 'audit', 'verify'); assert.equal(r.status, 1); assert.match(r.stdout, /BROKEN/);
  assert.equal(cli(root, 'audit', 'nothing').status, 2);
});
