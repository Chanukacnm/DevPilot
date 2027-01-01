// Change-based testing: a change of documentation only needs no check, and is recorded as such, never as passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, drive, makeProject, start, task, write } from './helpers.mjs';
import { proseOnly } from '../src/lib/testing.mjs';
import { findingsOf } from '../src/lib/review.mjs';
import { readinessRecord } from '../src/lib/readiness.mjs';

const SETTINGS = { review: { minReviews: 1 }, tests: { discover: [{ pattern: 'tests/**/*.test.mjs', command: ['node', '--test', '{file}'] }] } };
const UNCOVERED = 'No test or check covers this change';

test('documentation, licences and notices are prose; examples, fixtures, contracts, schemas and plain text files are not', () => {
  for (const f of ['README.md', 'docs/guide.md', 'docs/LICENSE.md', 'docs/api.rst', 'docs/a.adoc', 'LICENSE', 'NOTICE.txt', 'CHANGELOG.md']) assert.ok(proseOnly([f]), f);
  for (const f of ['requirements.txt', 'CMakeLists.txt', 'examples/run.md', 'docs/examples/start.md', 'tests/fixtures/out.md', 'snippets/a.md', 'openapi.md', 'docs/schema.md', 'src/a.mjs', 'docs/guide.md.mjs',
    'src/components/Notice.tsx', 'src/license.js', 'lib/authors.py', 'src/Copying.java', 'LICENSE.mjs', 'src/NOTICE.json', 'docs/page.mdx',
    'templates/email.md', 'prompts/system.md', 'content/posts/a.md', 'skills/x/SKILL.md', 'agents/builder.md', 'commands/start.md', 'i18n/en.md', 'locales/de.md', 'contracts/api.md', 'SKILL.md']) assert.ok(!proseOnly([f]), f);
  assert.ok(!proseOnly([]), 'no change is not a documentation change'); assert.ok(!proseOnly(['README.md', 'src/a.mjs']), 'one code file is enough');
});

test('a change of documentation only gets no "no check covers this change" finding and is recorded as needing no check; any other uncovered file still does', async (t) => {
  const docs = makeProject(t, { settings: SETTINGS }); start(docs.ctx, [task('T1', { files: ['docs/guide.md'], tests: [], acceptance: ['The guide explains the setup'] })]);
  await drive(docs.ctx, { builder({ dir }) { write(dir, 'docs/guide.md', '# Guide\n\nRun the setup.\n'); return { status: 'completed', summary: 'guide written', files: ['docs/guide.md'] }; } });
  let d = docs.ctx.state; let i = d.items.T1;
  assert.equal(i.verification, 'verified', JSON.stringify(findingsOf(d, i).map((f) => f.title)));
  assert.ok(!findingsOf(d, i).some((f) => f.title === UNCOVERED)); assert.match(i.testing?.notNeeded ?? '', /^documentation only/);
  assert.equal(i.testing.executed, 0); assert.ok(!i.testing.results.some((r) => r.status === 'PASSED' || r.status === 'VALID_REUSED'), 'nothing is reported as passed');

  const text = makeProject(t, { settings: SETTINGS }); start(text.ctx, [task('T1', { files: ['config/limits.txt'], tests: [], acceptance: ['The limit is 5'] })]);
  await drive(text.ctx, { builder({ dir }) { write(dir, 'config/limits.txt', 'limit=5\n'); return { status: 'completed', summary: 'limit set', files: ['config/limits.txt'] }; } }, { rounds: 20 });
  d = text.ctx.state; i = d.items.T1;
  assert.ok(findingsOf(d, i).some((f) => f.title === UNCOVERED), 'a file a program may read still needs a check'); assert.notEqual(i.verification, 'verified'); assert.equal(i.testing?.notNeeded, undefined);
});

test('a result reused for a delivery counts as that delivery\'s result in the readiness record', (t) => {
  const { ctx } = makeProject(t); const at = '2026-01-01T00:00:00.000Z';
  const config = { ...ctx.config, delivery: { ...ctx.config.delivery, authorized: true, provider: 'simulated', routes: [{ id: 'main', target: 'main' }] } };
  const integration = (reused) => { const d = structuredClone(ctx.state);
    d.evidence['E-1'] = { id: 'E-1', n: 1, unit: 'tests/x.test.mjs', purpose: 'delivery', status: 'FAILED', state: 'FAILED', endedAt: at };
    d.evidence['E-2'] = { id: 'E-2', n: 2, unit: 'tests/x.test.mjs', purpose: 'task', status: 'PASSED', state: 'PASSED', endedAt: at, ...(reused ? { deliveredAt: at, deliveredN: 2.5 } : {}) };
    return readinessRecord({ ...ctx, config, state: d }, d).states.find((s) => s.id === 'integration-verified'); };
  assert.equal(integration(false).status, 'not-reached', 'the failed delivery run is the latest delivery result');
  const r = integration(true); assert.equal(r.status, 'reached', r.reason); assert.match(r.evidence.join(), /E-2, reused for the combined change before delivery/);
  // Another task's newer content superseded the reused pass since, and a failed delivery row of other content is newer by number:
  // the reused pass ran on exactly the delivered content, and it counted last, so it decides.
  const later = (() => { const d = structuredClone(ctx.state); const late = '2026-02-01T00:00:00.000Z';
    d.evidence['E-2'] = { id: 'E-2', n: 2, unit: 'tests/x.test.mjs', purpose: 'task', status: 'PASSED', state: 'INVALIDATED', validity: 'superseded by newer content', endedAt: at, deliveredAt: late, deliveredN: 3.5 };
    d.evidence['E-3'] = { id: 'E-3', n: 3, unit: 'tests/x.test.mjs', purpose: 'delivery', status: 'FAILED', state: 'FAILED', endedAt: at };
    return readinessRecord({ ...ctx, config, state: d }, d).states.find((s) => s.id === 'integration-verified'); })();
  assert.equal(later.status, 'reached', later.reason);
  // A delivery that ran the check afresh after the reuse, and failed, decides instead.
  const fresh = (() => { const d = structuredClone(ctx.state);
    d.evidence['E-2'] = { id: 'E-2', n: 2, unit: 'tests/x.test.mjs', purpose: 'task', status: 'PASSED', state: 'PASSED', endedAt: at, deliveredAt: at, deliveredN: 2.5 };
    d.evidence['E-3'] = { id: 'E-3', n: 3, unit: 'tests/x.test.mjs', purpose: 'delivery', status: 'FAILED', state: 'FAILED', endedAt: at };
    return readinessRecord({ ...ctx, config, state: d }, d).states.find((s) => s.id === 'integration-verified'); })();
  assert.equal(fresh.status, 'not-reached'); assert.match(fresh.evidence.join(), /tests\/x\.test\.mjs: failed \(E-3, combined change before delivery\)/); assert.match(later.evidence.join(), /tests\/x\.test\.mjs: passed \(E-2, reused/);
});
