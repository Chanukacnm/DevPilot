// Regression tests for the re-review of C3-10 / C4-4: a naming pattern from the policy is matched with a hard time limit,
// whatever the pattern, and the static check refuses only patterns that are clearly catastrophic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MATCH_MS, MAX_NAME, NAMING_MS, compilePattern, matchNames, namingViolations, unsafePattern } from '../src/lib/policy-rules.mjs';

const ctx = { config: { delivery: { routes: [] } }, git: null };
const waiting = (...subjects) => ({ items: {}, commits: Object.fromEntries(subjects.map((s, i) => [`c${i}`, { sha: `c${i}`.padEnd(12, '0'), status: 'verified', subject: s, routes: {} }])) });
const timed = (fn) => { const t = performance.now(); const value = fn(); return { value, ms: performance.now() - t }; };
// The limit plus the time V8 takes to stop a match, with room for a slow, busy test machine.
const SLACK_MS = 900;
// Patterns the static check lets through whose work grows as the fifth power of the name's length: billions of steps on
// a 200-character name, so they reach the time limit on any machine. (The patterns of the re-review grow as the third
// power: seconds on a busy machine, but a fast one can finish them within the limit.)
const SLOW = ['\\w+(\\w+)(\\w+)(\\w+)(\\w+)x', '^.*a.*a.*a.*a.*a.*b$'];

test('C3-10/C4-4 re-review: patterns the static check let through are stopped at the time limit and fail the check, naming the pattern', () => {
  for (const p of ['\\w+(\\w+)(\\w+)x', '^.*a.*a.*a.*b$']) {
    // The re-review's own patterns: whatever the machine, the check ends within the bound, by a result or by the limit.
    const { value: out, ms } = timed(() => namingViolations(ctx, waiting('a'.repeat(MAX_NAME)), { commit: [p] }));
    assert.ok(ms < 2 * MATCH_MS + SLACK_MS, `${p} took ${Math.round(ms)} ms`); assert.equal(out.length, 1, JSON.stringify(out)); assert.ok(['POLICY_PATTERN_TIMEOUT', 'COMMIT_NAME'].includes(out[0].code), out[0].code);
  }
  for (const p of SLOW) {
    assert.equal(unsafePattern(p), null, `${p} passes the static check`);
    const { value: out, ms } = timed(() => namingViolations(ctx, waiting('a'.repeat(MAX_NAME)), { commit: [p] }));
    assert.ok(ms < MATCH_MS + SLACK_MS, `${p} took ${Math.round(ms)} ms`);
    assert.equal(out.length, 1, JSON.stringify(out)); assert.equal(out[0].code, 'POLICY_PATTERN_TIMEOUT'); assert.equal(out[0].field, 'policy.naming.commit');
    assert.ok(out[0].message.includes(JSON.stringify(p)), out[0].message); assert.match(out[0].message, new RegExp(`longer than ${MATCH_MS} ms`)); assert.match(out[0].remediation, /Simplify the pattern/);
  }
});

test('C3-10/C4-4 re-review: the time limit does not depend on the static check, and a match after a stopped one works as usual', () => {
  const { value: r, ms } = timed(() => matchNames(new RegExp('^(a+)+$', 'u'), ['aa', `${'a'.repeat(40)}!`, 'aaa'], 50));
  assert.ok(ms < 50 + SLACK_MS, `took ${Math.round(ms)} ms`); assert.equal(r.timedOut, 1); assert.deepEqual(r.matched, [true]);
  assert.deepEqual(matchNames(/^T-\d+: /u, ['T-1: add', 'wip'], 50), { matched: [true, false], timedOut: null });
});

test('C3-10/C4-4 re-review: all naming patterns together stay within one total time limit, and the patterns not run fail the check', () => {
  const patterns = 'bcdefghijk'.split('').map((c) => `^.*a.*a.*a.*a.*a.*${c}$`);
  const { value: out, ms } = timed(() => namingViolations(ctx, waiting('a'.repeat(MAX_NAME)), { commit: patterns }));
  assert.ok(ms < NAMING_MS + MATCH_MS + SLACK_MS, `took ${Math.round(ms)} ms`);
  assert.equal(out.length, patterns.length, JSON.stringify(out.map((v) => v.code)));
  assert.ok(out.every((v) => v.code === 'POLICY_PATTERN_TIMEOUT'));
  for (const p of patterns) assert.ok(out.some((v) => v.message.includes(JSON.stringify(p))), p);
  assert.ok(out.some((v) => /not checked/.test(v.message)), 'the patterns left when the total time ran out are named too');
});

test('C3-10/C4-4 re-review: ordinary kebab-case, ticket, conventional-commit and branch patterns are accepted and decide as before', () => {
  const ordinary = ['^(?:[a-z]+-)*[a-z]+$', '^[A-Z]+-\\d+:\\s*\\S+', '^[a-z0-9]+(?:-[a-z0-9]+)*$', '^[a-z]+[0-9]*$', '^T-\\d+: .+$', '^(?<t>T-\\d+): \\S',
    '^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\\([a-z0-9-]+\\))?!?: .+$', '^(?:feature|bugfix|hotfix|release)/[a-z0-9._-]+$',
    '^devpilot/[a-z0-9-]+/\\d+$', '^feature/[A-Z]+-\\d+(?:-[a-z0-9]+)*$', '^[a-z]+(?:/[a-z0-9-]+)+$', '\\w+\\d+$', '\\s*\\S+\\s*x'];
  for (const p of ordinary) { assert.equal(unsafePattern(p), null, p); assert.ok(compilePattern(p).re, p); }
  const kebab = '^(?:[a-z]+-)*[a-z]+$';
  assert.equal(namingViolations(ctx, waiting('add-login-page', 'fix'), { commit: [kebab] }).length, 0);
  const out = namingViolations(ctx, waiting('add-login-page', 'Add login page'), { commit: [kebab] });
  assert.deepEqual(out.map((v) => [v.code, v.commit]), [['COMMIT_NAME', 'c1'.padEnd(12, '0')]]);
});

test('C3-10/C4-4 re-review: textbook catastrophic patterns are still refused early, with a reason and an example of a safe form', () => {
  for (const p of ['^T-\\d+: (\\w+\\s?)+$', '(a+)+', '((a+))+', '(a|ab)*c', '(\\d*)*x', 'x'.repeat(MAX_NAME + 1)]) {
    assert.ok(unsafePattern(p), p);
    const out = namingViolations(ctx, waiting('T-1: word'), { commit: [p] });
    assert.equal(out[0].code, 'POLICY_PATTERN_INVALID', p);
  }
  assert.match(compilePattern('(a+)+').error, /catastrophic backtracking[\s\S]*\(\?:\[a-z\]\+-\)\*\[a-z\]\+/);
});

test(`C3-10/C4-4 re-review: a name longer than ${MAX_NAME} characters fails the check instead of being judged on a part of it`, () => {
  const long = `T-1: ${'x'.repeat(MAX_NAME)}!`;
  const out = namingViolations(ctx, waiting(long), { commit: ['^T-\\d+: [^!]*$'] });
  assert.equal(out.length, 1); assert.equal(out[0].code, 'COMMIT_NAME'); assert.match(out[0].message, new RegExp(`longer than ${MAX_NAME} characters`));
  assert.equal(namingViolations(ctx, waiting(`T-1: ${'x'.repeat(MAX_NAME - 10)}`), { commit: ['^T-\\d+: [^!]*$'] }).length, 0, 'a name at the limit is checked as a whole');
});

test('C3-10/C4-4 re-review: the time limit adds little to an ordinary check', () => {
  const subjects = Array.from({ length: 200 }, (_, i) => `T-${i}: add the thing number ${i}`);
  const patterns = ['^T-\\d+: .+$', '^[A-Z]+-\\d+:\\s*\\S+', '^(?:[A-Z]+-\\d+): [a-z ]+\\d+$'];
  namingViolations(ctx, waiting(...subjects), { commit: patterns });
  const { value: out, ms } = timed(() => namingViolations(ctx, waiting(...subjects), { commit: patterns }));
  assert.equal(out.length, 0, JSON.stringify(out.slice(0, 2)));
  assert.ok(ms < 250, `${patterns.length} patterns on ${subjects.length} subjects took ${Math.round(ms)} ms`);
});
