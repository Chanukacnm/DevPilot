import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeProject, start, task, tempDir, write } from './helpers.mjs';
import { checkPolicy, complianceOf, gateSettings, loadPolicies, mergePolicies, recordPolicy, readPolicyFile, requiredScans, weakerFields } from '../src/lib/policy.mjs';
import { askToAcceptPolicy, byUser } from '../src/lib/policy.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { configFile, normaliseConfig, saveConfig } from '../src/lib/config.mjs';
import { createContext } from '../src/lib/context.mjs';
import { askToAcceptSecurityRisk, recordScan, securityGate } from '../src/lib/security.mjs';
import { readJson } from '../src/lib/util.mjs';
import { validate } from '../src/lib/schema.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs');
const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'hook.mjs');
const hook = (event, input) => { const r = spawnSync(process.execPath, [HOOK, event], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CONFIG_DIR: input.cwd, DEVPILOT_MANAGED_DIR: input.cwd }, windowsHide: true }); assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null; };
const ORG = { version: 1, revision: 'org-2026-1', review: { minCycles: 5, blocking: ['critical', 'high'] }, security: { maxAllowedSeverity: 'low', maxAcceptanceDays: 30, scans: ['dependencies'] }, agents: { maxWorkers: 4, modes: ['autonomous', 'strict'] }, branches: { noAutoMerge: true } };
const orgFile = (t, policy = ORG) => { const dir = tempDir(t); write(dir, 'org-policy.json', JSON.stringify(policy)); return path.join(dir, 'org-policy.json'); };
const cli = (cwd, args, env = {}) => { const e = { ...process.env, ...env }; if (!env.DEVPILOT_ORG_POLICY) delete e.DEVPILOT_ORG_POLICY; return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: e, windowsHide: true }); };

test('a project that lowers the organization review cycles is a violation, and the organization value applies', () => {
  const r = mergePolicies(ORG, { version: 1, review: { minCycles: 3 } });
  assert.equal(r.effective.review.minCycles, 5);
  const v = r.violations.find((x) => x.field === 'policy.review.minCycles');
  assert.ok(v, JSON.stringify(r.violations)); assert.equal(v.code, 'WEAKENS_ORGANIZATION'); assert.equal(v.organization, 5); assert.equal(v.project, 3);
  assert.match(v.message, /policy\.review\.minCycles.*3.*weaker.*5/); assert.ok(v.remediation.length > 10);
});

test('a project that raises the maximum allowed severity is a violation, and the organization limit applies', () => {
  const r = mergePolicies(ORG, { version: 1, security: { maxAllowedSeverity: 'high' } });
  assert.equal(r.effective.security.maxAllowedSeverity, 'low');
  const v = r.violations.find((x) => x.field === 'policy.security.maxAllowedSeverity');
  assert.ok(v); assert.equal(v.organization, 'low'); assert.equal(v.project, 'high');
  assert.equal(gateSettings(r.effective).maxAllowedSeverity, 'low');
});

test('a project may make the policy stricter without a violation', () => {
  const r = mergePolicies(ORG, { version: 1, review: { minCycles: 7, blocking: ['medium'] }, security: { maxAllowedSeverity: 'none', maxAcceptanceDays: 10 }, agents: { maxWorkers: 2, modes: ['strict'] } });
  assert.deepEqual(r.violations, []);
  assert.equal(r.effective.review.minCycles, 7); assert.deepEqual([...r.effective.review.blocking].sort(), ['critical', 'high', 'medium']);
  assert.equal(r.effective.security.maxAllowedSeverity, 'none'); assert.equal(r.effective.security.maxAcceptanceDays, 10); assert.equal(r.effective.agents.maxWorkers, 2); assert.deepEqual(r.effective.agents.modes, ['strict']);
});

test('a value the project leaves out keeps the organization value, and nothing set never weakens', () => {
  const r = mergePolicies(ORG, { version: 1, review: { minCycles: 6 } });
  assert.deepEqual(r.violations, []);
  assert.equal(r.effective.security.maxAllowedSeverity, 'low'); assert.equal(r.effective.security.maxAcceptanceDays, 30); assert.equal(r.effective.agents.maxWorkers, 4); assert.equal(r.effective.branches.noAutoMerge, true);
  // Without any policy the gate uses its built-in limits, which block high and critical findings.
  const none = mergePolicies({}, {}); assert.deepEqual(none.effective, {}); assert.equal(gateSettings(none.effective).maxAllowedSeverity, 'medium');
});

test('an allowed list only shrinks, and turning off what DevPilot never does is reported', () => {
  const r = mergePolicies(ORG, { version: 1, agents: { modes: ['advisory', 'strict'] }, branches: { noAutoMerge: false } });
  assert.deepEqual(r.effective.agents.modes, ['strict']); assert.equal(r.effective.branches.noAutoMerge, true);
  assert.ok(r.violations.some((v) => v.field === 'policy.agents.modes')); assert.ok(r.violations.some((v) => v.field === 'policy.branches.noAutoMerge'));
  const alone = complianceOf(normaliseConfig({ schema: 1 }), mergePolicies({}, { version: 1, branches: { noDirectPush: false } }).effective);
  assert.match(alone[0].remediation, /cannot be turned on/);
});

test('the project configuration is checked against the merged policy, with a remedy for each problem', () => {
  const c = normaliseConfig({ schema: 1, review: { cycles: 3 }, concurrency: { maxWorkers: 8, reviewers: 2 } });
  const v = complianceOf(c, mergePolicies(ORG, {}).effective);
  const cycles = v.find((x) => x.field === 'policy.review.minCycles'); assert.equal(cycles.actual, 3); assert.equal(cycles.remediation, 'devpilot config set review.minReviews 5');
  assert.ok(v.some((x) => x.field === 'policy.agents.maxWorkers' && /concurrency\.maxWorkers 4/.test(x.remediation)));
  assert.ok(!v.some((x) => x.field === 'policy.review.blocking'), 'the default blocking severities include critical and high');
  const data = mergePolicies({ version: 1, data: { classification: 'confidential' } }, {}).effective; assert.deepEqual(requiredScans(data), ['secrets']);
});

test('the organization file is versioned and validated; one that cannot be used is a violation, not a crash', (t) => {
  const ok = readPolicyFile(orgFile(t)); assert.deepEqual(ok.errors, []); assert.ok(ok.hash);
  const newer = readPolicyFile(orgFile(t, { ...ORG, version: 2 })); assert.ok(newer.errors.some((e) => /version: must be 1/.test(e)));
  const typo = readPolicyFile(orgFile(t, { version: 1, review: { minCycle: 5 } })); assert.ok(typo.errors.some((e) => /review\.minCycle: unknown setting/.test(e)));
  const noVersion = readPolicyFile(orgFile(t, { review: { minCycles: 5 } })); assert.ok(noVersion.errors.some((e) => /"version" is required/.test(e)));
  const r = loadPolicies({ config: null, env: { DEVPILOT_ORG_POLICY: path.join(tempDir(t), 'missing.json') } });
  assert.equal(r.violations[0].code, 'ORGANIZATION_POLICY_UNREADABLE'); assert.match(r.violations[0].message, /does not exist/);
  assert.equal(loadPolicies({ config: null, env: {} }).org, null);
  assert.throws(() => normaliseConfig({ schema: 1, policy: { review: { minCycles: 6 } } }), /policy: "version" is required/);
});

test('a policy weaker than the recorded one is a violation until the user approves the change', (t) => {
  const { ctx } = makeProject(t, { settings: { policy: { version: 1, review: { minCycles: 6 } }, review: { cycles: 6 } } });
  const env = { DEVPILOT_ORG_POLICY: orgFile(t) };
  const first = ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env }));
  assert.ok(first.ok, JSON.stringify(first.violations)); assert.equal(ctx.state.meta.policy.organization.revision, 'org-2026-1');
  assert.ok(ctx.store.recent(10).some((e) => e.type === 'policy.recorded'));
  // The organization file is no longer named: its values are gone, which is weaker, and nothing changes silently.
  const after = ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env: {} }));
  assert.ok(after.violations.some((v) => v.code === 'ORGANIZATION_POLICY_MISSING'));
  assert.ok(after.violations.some((v) => v.code === 'WEAKER_THAN_RECORDED' && v.field === 'policy.security.maxAllowedSeverity'));
  const recorded = ctx.state.meta.policy.hash;
  // An approval that is not the user's answer counts for nothing.
  const a = ctx.store.transact((d, emit) => askToAcceptPolicy(ctx, d, emit, loadPolicies({ config: ctx.config, env: {} })));
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'agent', text: `approve ${a.id}` })), /Only the user/);
  ctx.store.transact((d) => { Object.assign(d.approvals[a.id], { status: 'approved', evidence: { source: 'engine' } }); });
  assert.ok(!ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env: {} })).ok); assert.equal(ctx.state.meta.policy.hash, recorded);
  ctx.store.transact((d) => { Object.assign(d.approvals[a.id], { status: 'pending', evidence: undefined }); });
  ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }));
  const accepted = ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env: {} }));
  assert.ok(accepted.ok, JSON.stringify(accepted.violations)); assert.equal(ctx.state.meta.policy.approval, a.id);
  assert.ok(ctx.store.recent(10).some((e) => e.type === 'policy.changed' && /approved by the user/.test(e.summary)));
  // Stricter again: recorded at once, without a question.
  ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env }));
  assert.equal(ctx.state.meta.policy.organization.revision, 'org-2026-1');
  assert.deepEqual(weakerFields(ctx.state.meta.policy.effective, ctx.state.meta.policy.effective), []);
  assert.equal(recordPolicy(ctx, ctx.state, () => true, loadPolicies({ config: ctx.config, env })).length, 0);
});

test('devpilot policy check prints violations with remedies and exits 1; show describes the policy', (t) => {
  const { root } = makeProject(t, { settings: { policy: { version: 1, review: { minCycles: 2 } } } });
  const env = { DEVPILOT_ORG_POLICY: orgFile(t) };
  const bad = cli(root, ['policy', 'check'], env);
  assert.equal(bad.status, 1, bad.stderr); assert.match(bad.stdout, /policy\.review\.minCycles: the project sets 2, which is weaker than the organization's 5/); assert.match(bad.stdout, /Remedy:/);
  const shown = cli(root, ['policy', 'show', '--json'], env); assert.equal(shown.status, 0, shown.stderr);
  const j = JSON.parse(shown.stdout); assert.equal(j.effective.review.minCycles, 5); assert.equal(j.organization.policy.revision, 'org-2026-1');
  const fine = makeProject(t, { settings: { review: { cycles: 5 }, concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 } } });
  const good = cli(fine.root, ['policy', 'check'], env); assert.equal(good.status, 0, good.stdout + good.stderr); assert.match(good.stdout, /No policy violations/);
  const plain = cli(fine.root, ['policy'], {}); assert.equal(plain.status, 0); assert.match(plain.stdout, /DEVPILOT_ORG_POLICY is not set/);
});

test('the validator enforces maxItems and uniqueItems', () => {
  const schema = { type: 'array', items: { type: 'string' }, uniqueItems: true, maxItems: 2 };
  assert.deepEqual(validate(schema, ['a', 'b']), []);
  assert.match(validate(schema, ['a', 'b', 'c']).join(), /more than 2 item/);
  assert.match(validate(schema, ['a', 'a']).join(), /duplicate items/);
  // Equal objects are duplicates whatever the order of their keys; different ones are not.
  const objects = { type: 'array', uniqueItems: true };
  assert.match(validate(objects, [{ a: 1, b: 2 }, { b: 2, a: 1 }]).join(), /duplicate/); assert.deepEqual(validate(objects, [{ a: 1 }, { a: 2 }]), []);
  assert.deepEqual(validate({ type: 'array', maxItems: 0 }, []), []); assert.match(validate({ type: 'array', maxItems: 0 }, [1]).join(), /more than 0/);
  assert.deepEqual(validate({ type: 'array', uniqueItems: false }, [1, 1]), []);
  // The settings use them too: visual check viewports and the policy's lists.
  assert.throws(() => normaliseConfig({ schema: 1, tests: { units: [{ id: 'v', command: ['x'], kind: 'visual', viewports: [390, 390] }] } }), /duplicate items/);
  assert.throws(() => normaliseConfig({ schema: 1, policy: { version: 1, security: { scans: ['secrets', 'secrets'] } } }), /duplicate items/);
});

test('a dialog cannot approve a weaker policy or a security risk acceptance; only the typed answer counts', (t) => {
  const { root, ctx } = makeProject(t, { settings: { policy: { version: 1, review: { minCycles: 2 } }, review: { cycles: 2 } } });
  start(ctx, [task('T1')]); const fresh = () => createContext(root, { session: 'session-1' });
  assert.ok(ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env: {} })).ok);
  const raw = readJson(configFile(root)); raw.policy = { version: 1 }; saveConfig(root, raw);
  let c = fresh(); assert.ok(!c.store.transact((d, emit) => checkPolicy(c, d, emit, { env: {} })).ok);
  const a = c.store.transact((d, emit) => askToAcceptPolicy(c, d, emit, loadPolicies({ config: c.config, env: {} })));
  c.store.transact((d, emit) => recordScan(c, d, emit, 'secrets', { findings: [{ id: 'SEC-x', kind: 'secrets', tool: 'secrets', subject: 'a.txt', rule: 'token', location: 'a.txt', scope: 'a.txt', severity: 'high', title: 'a.txt has a token', evidence: 'e', remediation: 'r' }], covered: { has: () => true }, complete: true, summary: 's' }));
  const b = c.store.transact((d, emit) => askToAcceptSecurityRisk(c, d, emit, 'SEC-x', { reason: 'a test fixture', days: 30 }, { env: {} }));
  // An agent puts the dialog together, so a choice in it never weakens a policy or accepts a risk.
  const said = hook('post-tool', { cwd: root, session_id: 'session-1', tool_name: 'AskUserQuestion', tool_input: { questions: [] }, tool_response: { answers: { [`${a.id}: ${a.title}?`]: 'Approve', [`${b.id}: ${b.title}?`]: 'Approve' } } });
  for (const x of [a, b]) assert.match(said?.hookSpecificOutput?.additionalContext ?? '', new RegExp(`not ${x.id}: .*typing "approve ${x.id}"`));
  c = fresh(); assert.equal(c.state.approvals[a.id].status, 'pending'); assert.equal(c.state.approvals[b.id].status, 'pending');
  assert.ok(!c.store.transact((d, emit) => checkPolicy(c, d, emit, { env: {} })).ok); assert.equal(c.store.transact((d, emit) => securityGate(c, d, emit, { env: {} })).ok, false);
  // The other paths say the same: the approvals module refuses a dialog's answer, and one recorded with it does not count.
  for (const x of [a, b]) assert.throws(() => c.store.transact((d, emit) => resolveApproval(c, d, emit, x.id, 'approved', { source: 'user-question', text: 'Approve' })), new RegExp(`typing "approve ${x.id}"`));
  for (const kind of ['policy-change', 'accept-security-risk']) { assert.equal(byUser({ kind, status: 'approved', evidence: { source: 'user-question' } }), false, kind); assert.equal(byUser({ kind, status: 'approved', evidence: { source: 'user-prompt' } }), true, kind); }
  // The user's own typed answer works.
  for (const x of [a, b]) hook('user-prompt', { cwd: root, session_id: 'session-1', prompt: `approve ${x.id}` });
  c = fresh(); for (const x of [a, b]) { assert.equal(c.state.approvals[x.id].status, 'approved'); assert.equal(c.state.approvals[x.id].evidence.source, 'user-prompt'); }
  const policy = c.store.transact((d, emit) => checkPolicy(c, d, emit, { env: {} })); assert.ok(policy.ok, JSON.stringify(policy.violations)); assert.equal(c.state.meta.policy.approval, a.id);
  const g = c.store.transact((d, emit) => securityGate(c, d, emit, { env: {} })); assert.ok(g.ok, JSON.stringify(g.reasons)); assert.equal(c.state.security['SEC-x'].status, 'accepted');
});

test('a first policy weaker than the built-in limits needs the user\'s approval, like a later weakening', (t) => {
  const { root, ctx } = makeProject(t);
  assert.ok(ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env: {} })).ok); assert.equal(ctx.state.meta.policy ?? null, null);
  const raw = readJson(configFile(root)); raw.policy = { version: 1, security: { maxAllowedSeverity: 'high', maxAcceptanceDays: 365 } }; saveConfig(root, raw);
  const c = createContext(root, { session: 'session-1' });
  const r = c.store.transact((d, emit) => checkPolicy(c, d, emit, { env: {} }));
  assert.deepEqual(r.violations.map((v) => `${v.code} ${v.field}`).sort(), ['WEAKER_THAN_DEFAULTS policy.security.maxAcceptanceDays', 'WEAKER_THAN_DEFAULTS policy.security.maxAllowedSeverity']);
  assert.match(r.violations.find((v) => /Severity/.test(v.field)).message, /"high".*built-in.*"medium"/); assert.match(r.violations[0].remediation, /devpilot policy accept/);
  assert.equal(c.state.meta.policy ?? null, null, 'nothing weaker is recorded without the user');
  const a = c.store.transact((d, emit) => askToAcceptPolicy(c, d, emit, loadPolicies({ config: c.config, env: {} })));
  assert.equal(a.kind, 'policy-change'); assert.ok(a.details.some((x) => /maxAllowedSeverity: built-in "medium" → "high"/.test(x)), a.details.join('\n'));
  c.store.transact((d, emit) => resolveApproval(c, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }));
  const ok = c.store.transact((d, emit) => checkPolicy(c, d, emit, { env: {} })); assert.ok(ok.ok, JSON.stringify(ok.violations)); assert.equal(c.state.meta.policy.approval, a.id);
  // A recorded policy that left a gate limit unset had the built-in limit: raising it later is weaker than recorded.
  const p = makeProject(t, { settings: { policy: { version: 1, review: { minCycles: 2 } }, review: { cycles: 2 } } });
  assert.ok(p.ctx.store.transact((d, emit) => checkPolicy(p.ctx, d, emit, { env: {} })).ok); assert.ok(p.ctx.state.meta.policy);
  const raw2 = readJson(configFile(p.root)); raw2.policy.security = { maxAllowedSeverity: 'high' }; saveConfig(p.root, raw2);
  const c2 = createContext(p.root, { session: 'session-1' }); const later = c2.store.transact((d, emit) => checkPolicy(c2, d, emit, { env: {} }));
  assert.deepEqual(later.violations.map((v) => [v.code, v.field, v.before, v.now]), [['WEAKER_THAN_RECORDED', 'policy.security.maxAllowedSeverity', 'medium', 'high']]);
});

test('devpilot config set creates the policy section with its version when its first field is set', (t) => {
  const { root } = makeProject(t);
  const r = cli(root, ['config', 'set', 'policy.review.minCycles', '2']); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readJson(configFile(root)).policy, { version: 1, review: { minCycles: 2 } });
  // Still validated: a wrong value or an unknown field changes nothing.
  assert.notEqual(cli(root, ['config', 'set', 'policy.review.minCycles', '0']).status, 0); assert.equal(readJson(configFile(root)).policy.review.minCycles, 2);
  const other = makeProject(t); assert.notEqual(cli(other.root, ['config', 'set', 'policy.review.minCycle', '2']).status, 0); assert.equal(readJson(configFile(other.root)).policy, undefined);
});

test('the policy and the configuration read and write dotted settings with the same functions', async () => {
  const config = await import('../src/lib/config.mjs');
  assert.equal(typeof config.valueAt, 'function'); assert.equal(typeof config.putAt, 'function');
  assert.equal(config.valueAt({ a: { b: 1 } }, 'a.b'), 1); assert.equal(config.valueAt({ a: 'text' }, 'a.length'), undefined, 'a text has no settings inside');
  const o = { a: 1 }; config.putAt(o, 'a.b.c', 2); assert.deepEqual(o, { a: { b: { c: 2 } } });
});
