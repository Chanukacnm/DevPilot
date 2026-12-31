// Adaptive review lifecycle: at least one independent review, more only when findings or changed content call for them,
// a separate limit on automatic rounds, and saved configurations that keep the policy they were approved with.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaults, drive, makeProject, start, task, write } from './helpers.mjs';
import { createContext } from '../src/lib/context.mjs';
import { configFile, normaliseConfig, policyFingerprint } from '../src/lib/config.mjs';
import { aboutPerformance, reviewsOf } from '../src/lib/review.mjs';

const finding = (extra = {}) => ({ severity: 'high', title: 'Wrong value', file: 'src/t1.mjs', line: 1, requirement: 'AC-1', expected: 'good', actual: 'bad', evidence: 'src/t1.mjs:1', ...extra });
const reviews = (ctx, id = 'T1') => reviewsOf(ctx.state, ctx.state.items[id]);
/** Reviewers that ask for a change in the given cycles and pass otherwise. */
const findingsIn = (cycles) => ({
  reviewer(a) { const r = defaults.reviewer(a); if (cycles.includes(a.w.cycle)) { r.verdict = 'changes_requested'; r.findings = [finding({ title: `Problem in review ${a.w.cycle}` })]; } return r; },
  fixer(a) { write(a.dir, 'src/t1.mjs', `export const t1 = () => 't1'; // fixed after review ${a.item.cycle}\n`); return defaults.fixer(a); },
});
/** Rewrite the saved settings as an older format would have left them. */
const savedAs = (ctx, change) => { const f = configFile(ctx.root); const raw = JSON.parse(fs.readFileSync(f, 'utf8')); change(raw); fs.writeFileSync(f, `${JSON.stringify(raw, null, 2)}\n`); return createContext(ctx.root, { session: 'session-1' }); };

test('adaptive review: a new project needs one review, and a clean first review completes the task', async (t) => {
  const { ctx } = makeProject(t); assert.equal(ctx.config.review.minReviews, 1); assert.equal(ctx.config.review.maxRounds, 8);
  start(ctx, [task('T1')]); await drive(ctx);
  assert.equal(reviews(ctx).length, 1); assert.equal(reviews(ctx)[0].mode, 'full'); assert.deepEqual(reviews(ctx)[0].covers, ['R1', 'R2', 'R3', 'R4', 'R5']);
  assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('adaptive review: a finding leads to one targeted review of the correction, and tests run once for each content', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  await drive(ctx, findingsIn([1]));
  const [first, second, ...more] = reviews(ctx); assert.equal(more.length, 0, 'no review beyond the one that checks the fix');
  assert.equal(first.verdict, 'changes_requested'); assert.equal(second.verdict, 'pass');
  assert.equal(second.mode, 'delta', 'the second review reads what changed'); assert.equal(second.responsibility, 'R5'); assert.deepEqual(second.covers, ['R1', 'R3', 'R5']);
  assert.notEqual(second.snapshot, first.snapshot, 'the corrected content was reviewed again, not the old one');
  assert.equal(Object.values(ctx.state.findings).filter((f) => f.item === 'T1' && f.status === 'VERIFIED').length, 1);
  // The task test ran once for each content, the first and the corrected one; a result for the same content is reused.
  const runs = Object.values(ctx.state.evidence).filter((e) => e.item === 'T1').map((e) => e.fingerprint);
  assert.equal(runs.length, 2); assert.equal(new Set(runs).size, runs.length, 'never twice for the same content');
  assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('adaptive review: findings that stay open escalate at the round limit and never lead to verification', async (t) => {
  const { ctx } = makeProject(t, { settings: { review: { attemptsPerFinding: 10 } } }); start(ctx, [task('T1')]);
  await drive(ctx, findingsIn([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  const i = ctx.state.items.T1; assert.equal(i.cycle, 8, 'the default limit of automatic rounds'); assert.equal(i.hold?.kind, 'blocked');
  assert.notEqual(i.verification, 'verified'); assert.equal(i.delivery, 'none');
  // A smaller limit is its own setting, apart from the minimum.
  const small = makeProject(t, { settings: { review: { minReviews: 2, maxRounds: 2, attemptsPerFinding: 10 } } }); start(small.ctx, [task('T1')]);
  await drive(small.ctx, findingsIn([1, 2, 3]));
  assert.equal(small.ctx.state.items.T1.cycle, 2); assert.equal(small.ctx.state.items.T1.hold?.kind, 'blocked');
  assert.throws(() => normaliseConfig({ schema: 3, project: { name: 'x' }, review: { minReviews: 3, maxRounds: 2 } }), /maxRounds/);
});

test('adaptive review: a stricter saved minimum is kept, and a resumed project does not review again what was reviewed', async (t) => {
  const { ctx } = makeProject(t, { settings: { review: { minReviews: 3 } } }); start(ctx, [task('T1')]);
  await drive(ctx, {}, { until: (c) => reviews(c).length >= 2 });
  assert.equal(ctx.state.items.T1.delivery, 'none', 'not finished after two of three reviews');
  const again = createContext(ctx.root, { session: 'session-1' }); await drive(again);
  assert.equal(reviews(again).length, 3, 'three reviews in all, none repeated after the pause'); assert.equal(again.state.items.T1.delivery, 'committed');
  const more = createContext(ctx.root, { session: 'session-1' }); await drive(more); assert.equal(reviews(more).length, 3, 'nothing to review once it is done');
});

test('adaptive review: settings saved in an older format keep five reviews and the policy fingerprint they were approved with', (t) => {
  const { ctx } = makeProject(t);
  const old = savedAs(ctx, (raw) => { raw.schema = 2; delete raw.review; });
  assert.equal(old.config.review.minReviews, 5, 'the five reviews an older format meant, without any new approval'); assert.equal(old.config.review.maxRounds, 8);
  const legacy = savedAs(ctx, (raw) => { delete raw.schema; raw.review = { cycles: 3, extraCycles: 1 }; });
  assert.equal(legacy.config.review.minReviews, 3); assert.equal(legacy.config.review.maxRounds, 4);
  // The values the code before this change computed for the same settings: approvals given then stay valid.
  assert.equal(policyFingerprint(normaliseConfig({ schema: 2, project: { name: 'Sample' } })), '92e802b02bd788d7f5ee43da192208f1347a811c3faaeaec8bee44527d860023');
  assert.equal(policyFingerprint(normaliseConfig({ project: { name: 'Sample' }, review: { cycles: 3, extraCycles: 1 } })), '48b5cc1bea60f6ef130fffe2429d034a9e3da42ad4a44174bdf011d749ae096f');
  // The same policy written in the new format has the same fingerprint.
  assert.equal(policyFingerprint(normaliseConfig({ schema: 3, project: { name: 'Sample' }, review: { minReviews: 5, maxRounds: 8 } })), '92e802b02bd788d7f5ee43da192208f1347a811c3faaeaec8bee44527d860023');
});

test('adaptive review: a high-risk task and a task about speed get the specialist review the standard cycles gave them', async (t) => {
  const { ctx } = makeProject(t); const seen = {};
  start(ctx, [task('T1', { risk: 'high' }), task('T2', { title: 'Keep the search response time under 200 ms' }), task('T3')]);
  await drive(ctx, { reviewer(a) { (seen[a.item.id] ??= []).push(a.w.agent); return defaults.reviewer(a); } });
  assert.deepEqual(seen.T1, ['code-reviewer', 'security-reviewer']); assert.deepEqual(seen.T2, ['code-reviewer', 'performance-reviewer']); assert.deepEqual(seen.T3, ['code-reviewer']);
  for (const id of ['T1', 'T2', 'T3']) assert.equal(ctx.state.items[id].delivery, 'committed', id);
  // A stricter minimum is not raised further: it decides alone.
  const strict = makeProject(t, { settings: { review: { minReviews: 3 } } }); start(strict.ctx, [task('T1', { risk: 'high' })]); await drive(strict.ctx);
  assert.equal(reviews(strict.ctx).length, 3);
});

const agentsOf = async (t, settings, items) => { const { ctx } = makeProject(t, { settings }); const seen = {}; start(ctx, items); await drive(ctx, { reviewer(a) { (seen[a.item.id] ??= []).push(a.w.agent); return defaults.reviewer(a); } }); return { ctx, seen }; };

test('AR-1, AR-3: two reviews keep the security review; a high-risk task about speed gets both specialists', async (t) => {
  const two = await agentsOf(t, { review: { minReviews: 2 } }, [task('T1', { risk: 'high' }), task('T2', { title: 'Keep the search response time under 200 ms' })]);
  assert.deepEqual(two.seen.T1, ['code-reviewer', 'security-reviewer']); assert.deepEqual(two.seen.T2, ['code-reviewer', 'performance-reviewer']);
  const both = await agentsOf(t, {}, [task('T1', { risk: 'high', title: 'Keep the search response time under 200 ms' })]);
  assert.deepEqual(both.seen.T1, ['code-reviewer', 'security-reviewer', 'performance-reviewer']); assert.equal(both.ctx.state.items.T1.delivery, 'committed');
});

test('AR-2, AR-4: config set of the older name sets the newer one; a minimum set alone keeps eight rounds', (t) => {
  const { root } = makeProject(t); const cli = (...args) => spawnSync(process.execPath, [path.resolve('bin/devpilot.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: '' } });
  assert.equal(cli('config', 'set', 'review.minReviews', '2').status, 0);
  const r = cli('config', 'set', 'review.cycles', '7'); assert.equal(r.status, 0, r.stderr); assert.equal(createContext(root).config.review.minReviews, 7);
  const x = cli('config', 'set', 'review.extraCycles', '2'); assert.notEqual(x.status, 0); assert.match(x.stderr + x.stdout, /review\.maxRounds/);
  const alone = normaliseConfig({ schema: 3, project: { name: 'Sample' }, review: { minReviews: 1 } }); assert.equal(alone.review.maxRounds, 8);
  assert.equal(policyFingerprint(alone), policyFingerprint(normaliseConfig({ schema: 3, project: { name: 'Sample' } })), 'writing the default changes nothing');
  assert.equal(normaliseConfig({ schema: 3, project: { name: 'Sample' }, review: { minReviews: 7 } }).review.maxRounds, 10);
});

/** Record the reviewer agents; the review whose agent is `who` (the first time) asks for a change, which the fixer makes in `file`. */
const specialistFinds = async (t, settings, item, who, file = 'src/t1.mjs') => {
  const { ctx } = makeProject(t, { settings }); const seen = []; let asked = false; start(ctx, [item]);
  await drive(ctx, {
    reviewer(a) { seen.push(a.w.agent); const r = defaults.reviewer(a); if (a.w.agent === who && !asked) { asked = true; r.verdict = 'changes_requested'; r.findings = [finding({ title: `Problem seen by ${who}` })]; } return r; },
    fixer(a) { write(a.dir, file, file === 'src/t1.mjs' ? `export const t1 = () => 't1'; // fixed after review ${seen.length}\n` : `export const fixed = ${seen.length};\n`); const r = defaults.fixer(a); r.fixes = r.fixes.map((x) => ({ ...x, files: [file] })); return r; },
  });
  return { ctx, seen };
};

test('AR-5: the security reviewer checks the correction of its own finding before the task is verified', async (t) => {
  const { ctx, seen } = await specialistFinds(t, {}, task('T1', { risk: 'high', title: 'Keep the search response time under 200 ms' }), 'security-reviewer');
  assert.deepEqual(seen, ['code-reviewer', 'security-reviewer', 'security-reviewer', 'performance-reviewer']);
  assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('AR-5: a correction that makes a task security-sensitive gets the security reviewer', async (t) => {
  const { ctx, seen } = await specialistFinds(t, {}, task('T1', { title: 'Keep the search response time under 200 ms' }), 'performance-reviewer', 'src/auth/check.mjs');
  assert.deepEqual(seen, ['code-reviewer', 'performance-reviewer', 'security-reviewer', 'performance-reviewer']);
  assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('AR-5: a clean security review is not repeated for a correction outside security', async (t) => {
  const { ctx, seen } = await specialistFinds(t, {}, task('T1', { risk: 'high', title: 'Keep the search response time under 200 ms' }), 'performance-reviewer');
  assert.deepEqual(seen, ['code-reviewer', 'security-reviewer', 'performance-reviewer', 'performance-reviewer']);
  assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('AR-6: with two reviews a high-risk task about speed still gets both specialists', async (t) => {
  const { ctx, seen } = await agentsOf(t, { review: { minReviews: 2 } }, [task('T1', { risk: 'high', title: 'Keep the search response time under 200 ms' })]);
  assert.deepEqual(seen.T1, ['code-reviewer', 'security-reviewer', 'performance-reviewer']); assert.equal(ctx.state.items.T1.delivery, 'committed');
});

test('AR-7: a minor finding of the security reviewer stays open and does not call it again', async (t) => {
  const { ctx } = makeProject(t); const seen = []; start(ctx, [task('T1', { risk: 'high' })]);
  await drive(ctx, { reviewer(a) { seen.push(a.w.agent); const r = defaults.reviewer(a); if (a.w.agent === 'security-reviewer') r.findings = [finding({ severity: 'low', title: 'A name could be clearer' })]; return r; } });
  assert.deepEqual(seen, ['code-reviewer', 'security-reviewer']); assert.equal(ctx.state.items.T1.delivery, 'committed');
  assert.ok(Object.values(ctx.state.findings).some((f) => f.item === 'T1' && f.severity === 'low' && f.status === 'OPEN'));
});

test('AR-7: clean reviews that never finish the task end in a blocker at the round limit', async (t) => {
  const { ctx } = makeProject(t, { settings: { review: { minReviews: 5, maxRounds: 5 } } }); start(ctx, [task('T1')]);
  // Each clean review is followed by another while the minimum is not met; a lower limit than the minimum is refused, so the
  // limit is reached only by the last required review, which finishes the task.
  await drive(ctx); assert.equal(ctx.state.items.T1.delivery, 'committed'); assert.equal(reviews(ctx).length, 5);

  // With a limit of one round, the security review a high-risk task still needs after a clean first review is not started.
  const one = makeProject(t, { settings: { review: { minReviews: 1, maxRounds: 1 } } }); start(one.ctx, [task('T1', { risk: 'high' })]); await drive(one.ctx);
  assert.equal(reviews(one.ctx).length, 1); assert.notEqual(one.ctx.state.items.T1.delivery, 'committed');
  assert.ok(Object.values(one.ctx.state.blockers).some((b) => b.item === 'T1' && b.status === 'open' && /1 review cycle ran and the task still needs another review/.test(b.title) && b.recommended === 'Allow another review'));
});

test('adaptive review: an index module or page is not about speed, the index of a database is', () => {
  const about = (title) => aboutPerformance({ title, acceptance: [] });
  for (const x of ['Add index module re-exporting all conversions', 'src/index.mjs exports all three', 'Import all three from src/index.mjs', 'Change index.html', 'Show the index page', 'Split the index file']) assert.equal(about(x), false, x);
  for (const x of ['Add an index on orders.customer_id', 'Add an index to the orders table', 'Index the orders table by date', 'Create the needed indexes', 'CREATE INDEX idx_o ON orders (customer_id)', 'Add an index to orders.customer_id', 'Add missing index to orders', 'Index orders by customer_id', 'Add a B-tree index', 'Add a foreign key index', 'Index pages by slug', 'Read db/schema.sql and add an index', 'Keep the response time under 200 ms']) assert.equal(about(x), true, x);
});
