// Approval roles, the wider policy, configuration migration, workflow templates, extensions and team sharing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { git, makeProject, read, start, task, tempDir, write } from './helpers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { approvedFor, requestApproval, resolveApproval } from '../src/lib/approvals.mjs';
import { askToAcceptPolicy, checkPolicy, complianceOf, loadPolicies, mergePolicies, weakerFields } from '../src/lib/policy.mjs';
import { configFile, normaliseConfig, withWorkflow } from '../src/lib/config.mjs';
import { CONFIG_VERSION, migrateConfig } from '../src/lib/migrate.mjs';
import { applyTemplate, builtInTemplates, checkTemplate, listTemplates, useTemplate } from '../src/lib/templates.mjs';
import { enableExtension, listExtensions, readExtension, runExtension } from '../src/lib/extensions.mjs';
import { readShared, sharedOf, syncTeam } from '../src/lib/team.mjs';
import { requestDeploymentApproval } from '../src/lib/readiness.mjs';
import { initProject } from '../src/lib/bootstrap.mjs';
import { createContext } from '../src/lib/context.mjs';
import { readJson } from '../src/lib/util.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'devpilot.mjs');
const cli = (cwd, args) => { const env = { ...process.env }; delete env.DEVPILOT_ORG_POLICY; return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env, windowsHide: true }); };
const as = (root, email, name) => { git(root, 'config', 'user.email', email); git(root, 'config', 'user.name', name); };
const NO_ORG = {};
const ask = (ctx, binding, kind = 'deployment') => ctx.store.transact((d, emit) => requestApproval(ctx, d, emit, { kind, title: `Deploy ${binding}`, binding }));
const answer = (ctx, id, source = 'user-prompt') => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source, text: `approve ${id}`, env: NO_ORG }));
const roles = (approvals) => ({ policy: { version: 1, approvals } });

// ---- approval roles ------------------------------------------------------------------------------------------------

test('an approval role needs a person who holds it, and the author of the decision cannot approve it', (t) => {
  const { root, ctx } = makeProject(t, { settings: roles({ roles: { deployment: ['release'] }, people: { release: ['dev@example.invalid', 'rel@example.invalid'] }, separationOfDuties: true }) });
  const a = ask(ctx, 'commit-1');
  assert.equal(a.requestedBy.email, 'dev@example.invalid'); assert.ok(a.details.some((x) => /Needs approval by role release/.test(x)), a.details.join('\n'));
  // The one who asked holds the role, but separation of duties refuses the answer, and nothing is recorded.
  assert.throws(() => answer(ctx, a.id), /separation of duties/);
  assert.equal(ctx.state.approvals[a.id].status, 'pending'); assert.equal(ctx.state.approvals[a.id].signatures, undefined);
  // Somebody without the role is refused too.
  as(root, 'other@example.invalid', 'Other Person'); assert.throws(() => answer(ctx, a.id), /holds none of the roles/);
  // A dialog is not enough for a deployment, roles or not.
  as(root, 'rel@example.invalid', 'Release Person'); assert.throws(() => answer(ctx, a.id, 'user-question'), /only by typing/);
  const r = answer(ctx, a.id);
  assert.equal(r.approval.status, 'approved'); assert.deepEqual(r.approval.signatures.map((s) => s.roles), [['release']]);
  assert.ok(ctx.store.recent(10).some((e) => e.type === 'approval.signed' && /rel@example\.invalid as release/.test(e.summary)));
});

test('without roles or separation of duties an approval works as before', (t) => {
  const { ctx } = makeProject(t);
  const a = ask(ctx, 'commit-1'); assert.equal(a.requestedBy, undefined); assert.ok(!a.details.some((x) => /Needs/.test(x)));
  const r = answer(ctx, a.id); assert.equal(r.approval.status, 'approved'); assert.equal(r.approval.signatures, undefined); assert.equal(r.waiting, undefined);
});

test('an approval is bound to its version: a new version needs new approvals, and an old approval does not count for it', (t) => {
  const { root, ctx } = makeProject(t, { settings: roles({ roles: { deployment: ['release', 'security'] }, people: { release: ['rel@example.invalid'], security: ['sec@example.invalid'] } }) });
  const v1 = ask(ctx, 'version-1');
  as(root, 'rel@example.invalid', 'Release Person'); const r = answer(ctx, v1.id);
  assert.equal(r.approval.status, 'pending'); assert.match(r.waiting, /role security/);
  // The artifact changes: the request for the new version replaces the old one and starts without signatures.
  const v2 = ask(ctx, 'version-2');
  assert.notEqual(v2.id, v1.id); assert.equal(ctx.state.approvals[v1.id].status, 'superseded'); assert.equal(v2.signatures, undefined);
  as(root, 'sec@example.invalid', 'Security Person'); const s = answer(ctx, v2.id);
  assert.equal(s.approval.status, 'pending', 'the release approval of version 1 does not count for version 2'); assert.match(s.waiting, /role release/);
  as(root, 'rel@example.invalid', 'Release Person'); assert.equal(answer(ctx, v2.id).approval.status, 'approved');
  assert.ok(approvedFor(ctx.state.approvals[v2.id], 'version-2')); assert.ok(!approvedFor(ctx.state.approvals[v2.id], 'version-3')); assert.ok(!approvedFor(ctx.state.approvals[v1.id], 'version-2'));
});

test('a role that nobody holds is a violation, and the people of a role can only shrink below the organization', () => {
  const org = { version: 1, approvals: { roles: { deployment: ['release'] }, people: { release: ['rel@example.invalid'] }, separationOfDuties: true } };
  const r = mergePolicies(org, { version: 1, approvals: { roles: { deployment: [] }, people: { release: ['rel@example.invalid', 'friend@example.invalid'] }, separationOfDuties: false } });
  assert.deepEqual(r.effective.approvals.roles.deployment, ['release'], 'leaving a role out removes nothing'); assert.deepEqual(r.effective.approvals.people.release, ['rel@example.invalid']); assert.equal(r.effective.approvals.separationOfDuties, true);
  assert.deepEqual(r.violations.map((v) => v.field).sort(), ['policy.approvals.people.release', 'policy.approvals.separationOfDuties']);
  const nobody = loadPolicies({ config: normaliseConfig({ schema: 2, policy: { version: 1, approvals: { roles: { scope: ['product-owner'] } } } }), env: NO_ORG });
  assert.ok(nobody.violations.some((v) => v.code === 'ROLE_WITHOUT_PEOPLE' && v.field === 'policy.approvals.people.product-owner'));
  // Adding a person later is weaker than the recorded policy, so it needs the user's approval like any weaker policy.
  assert.deepEqual(weakerFields({ approvals: { people: { release: ['a@example.invalid', 'b@example.invalid'] } } }, { approvals: { people: { release: ['a@example.invalid'] } } }).map((w) => w.field), ['policy.approvals.people.release']);
});

// ---- more policy kinds ---------------------------------------------------------------------------------------------

test('coding standards: a required linter or formatter must be run by a configured check, and a project cannot drop one', () => {
  const org = { version: 1, standards: { tools: ['eslint', 'prettier'] } };
  const r = mergePolicies(org, { version: 1, standards: { tools: [] } }); assert.deepEqual(r.effective.standards.tools, ['eslint', 'prettier']); assert.deepEqual(r.violations, []);
  const c = normaliseConfig({ schema: 2, tests: { units: [{ id: 'lint', kind: 'lint', command: ['npx', 'eslint', '.'] }] } });
  const v = complianceOf(c, r.effective); assert.equal(v.length, 1); assert.match(v[0].message, /prettier/); assert.doesNotMatch(v[0].actual, /eslint/);
  const both = normaliseConfig({ schema: 2, tests: { units: [{ id: 'lint', kind: 'lint', command: ['npx', 'eslint', '.'] }, { id: 'format', kind: 'lint', command: ['node_modules/.bin/prettier.cmd', '--check', '.'] }] } });
  assert.deepEqual(complianceOf(both, r.effective), []);
});

test('architecture boundaries: an import from a forbidden folder is a violation found by the import scanning', (t) => {
  const { ctx } = makeProject(t, { files: { 'src/ui/view.mjs': "import { rows } from '../db/store.mjs';\nexport const view = rows;\n", 'src/db/store.mjs': 'export const rows = [];\n', 'src/ui/ok.mjs': "import { base } from '../base.mjs';\nexport const ok = base;\n" }, settings: { policy: { version: 1, architecture: { forbiddenImports: [{ from: 'src/ui', to: 'src/db', reason: 'the UI goes through the API' }] } } } });
  const r = checkPolicy(ctx, null, null, { env: NO_ORG });
  const hits = r.violations.filter((v) => v.code === 'BOUNDARY_VIOLATION');
  assert.equal(hits.length, 1, JSON.stringify(r.violations)); assert.equal(hits[0].file, 'src/ui/view.mjs'); assert.equal(hits[0].imports, 'src/db/store.mjs'); assert.match(hits[0].message, /goes through the API/);
  // A project policy cannot remove the organization's rule.
  const merged = mergePolicies({ version: 1, architecture: { forbiddenImports: [{ from: 'src/ui', to: 'src/db' }] } }, { version: 1, architecture: { forbiddenImports: [{ from: 'src/api', to: 'src/ui' }] } });
  assert.equal(merged.effective.architecture.forbiddenImports.length, 2); assert.deepEqual(merged.violations, []);
  assert.deepEqual(weakerFields({ architecture: { forbiddenImports: [{ from: 'src/ui', to: 'src/db' }] } }, { architecture: { forbiddenImports: [{ from: 'src/ui', to: 'src/db' }] } }), [], 'the same rule is not weaker');
});

test('branch and commit naming: delivery branches and waiting commits must match the patterns, and a broken pattern is reported', (t) => {
  const { ctx } = makeProject(t, { settings: { delivery: { routes: [{ id: 'main', target: 'main' }] }, policy: { version: 1, naming: { branch: ['^feature/'], commit: ['^[A-Z]+-\\d+: ', '('] } } } });
  ctx.store.transact((d) => { d.commits.abc1234def = { sha: 'abc1234def', item: null, subject: 'wip stuff', status: 'verified', at: '2026-01-01T00:00:00Z' }; d.commits.def5678abc = { sha: 'def5678abc', item: null, subject: 'T-12: Add the list', status: 'verified', at: '2026-01-01T00:00:00Z' }; });
  const codes = checkPolicy(ctx, null, null, { env: NO_ORG }).violations.map((v) => v.code);
  assert.ok(codes.includes('BRANCH_NAME')); assert.ok(codes.includes('POLICY_PATTERN_INVALID'));
  const commits = checkPolicy(ctx, null, null, { env: NO_ORG }).violations.filter((v) => v.code === 'COMMIT_NAME'); assert.deepEqual(commits.map((v) => v.commit), ['abc1234def']);
  const r = mergePolicies({ version: 1, naming: { commit: ['^[A-Z]'] } }, { version: 1, naming: { commit: [] } }); assert.deepEqual(r.effective.naming.commit, ['^[A-Z]'], 'the project cannot drop a pattern');
});

test('deployment policy: only allowed environments, a number of different approvers, and the project cannot widen it', (t) => {
  const r = mergePolicies({ version: 1, deployment: { environments: ['staging', 'production'], requiredApprovals: 2 } }, { version: 1, deployment: { environments: ['staging', 'sandbox'], requiredApprovals: 1 } });
  assert.deepEqual(r.effective.deployment.environments, ['staging']); assert.equal(r.effective.deployment.requiredApprovals, 2);
  assert.deepEqual(r.violations.map((v) => v.field).sort(), ['policy.deployment.environments', 'policy.deployment.requiredApprovals']);
  const { root, ctx } = makeProject(t, { settings: { policy: { version: 1, deployment: { environments: ['staging'], requiredApprovals: 2 } } } });
  const record = { states: [{ id: 'deployment-ready', status: 'reached' }], target: { commit: 'a'.repeat(40), branch: 'main', pr: 'PR-1' }, scope: { ids: [], tasks: 0 } };
  const req = (environment) => ctx.store.transact((d, emit) => requestDeploymentApproval(ctx, d, emit, record, { environment, env: NO_ORG }));
  assert.throws(() => req(null), /requires the environment/); assert.throws(() => req('production'), /only to staging/);
  const a = req('staging'); assert.match(a.title, /to staging/); assert.equal(a.items.environment, 'staging');
  const first = answer(ctx, a.id); assert.equal(first.approval.status, 'pending'); assert.match(first.waiting, /1 more approver/);
  assert.throws(() => answer(ctx, a.id), /already approved this version/, 'the same person counts once');
  as(root, 'ops@example.invalid', 'Ops Person'); assert.equal(answer(ctx, a.id).approval.status, 'approved');
});

test('data handling: names from the policy are found in fixtures without repeating them, and only as whole words', (t) => {
  const { ctx } = makeProject(t, { files: { 'tests/fixtures/users.json': '[{"name": "Jane Realperson"}]\n', 'tests/fixtures/other.json': '[{"name": "Janet Realpersons"}]\n', 'src/names.mjs': "export const n = 'Jane Realperson';\n" }, settings: { policy: { version: 1, data: { fixtureNames: ['Jane Realperson'] } } } });
  const hits = checkPolicy(ctx, null, null, { env: NO_ORG }).violations.filter((v) => v.code === 'FIXTURE_NAME');
  assert.deepEqual(hits.map((v) => `${v.file}:${v.line}`), ['tests/fixtures/users.json:1']); assert.doesNotMatch(hits[0].message, /Jane/);
  assert.deepEqual(mergePolicies({ version: 1, data: { fixtureNames: ['Jane Realperson'] } }, { version: 1, data: { fixtureNames: [] } }).effective.data.fixtureNames, ['Jane Realperson']);
});

test('agent permissions: a worker gets only the tools the policy allows, recorded and named in its packet', async (t) => {
  const r = mergePolicies({ version: 1, agents: { tools: { builder: ['Read', 'Edit', 'Grep'] } } }, { version: 1, agents: { tools: { builder: ['Read', 'Edit', 'Bash'] } } });
  assert.deepEqual(r.effective.agents.tools.builder, ['Read', 'Edit']); assert.ok(r.violations.some((v) => v.field === 'policy.agents.tools.builder'));
  const { ctx } = makeProject(t, { settings: { policy: { version: 1, agents: { tools: { builder: ['Read', 'Edit'] } } } } });
  start(ctx, [task('T1')]); const w = (await advance(ctx)).started.find((x) => x.item === 'T1');
  assert.ok(w, 'a builder starts'); const rec = ctx.state.workers[w.id];
  assert.deepEqual(rec.tools, ['Read', 'Edit']); assert.deepEqual(rec.policyTools, ['Read', 'Edit']); assert.match(w.prompt, /Tools the policy allows you: Read, Edit/);
});

// ---- configuration versions ----------------------------------------------------------------------------------------

test('an older configuration is migrated step by step, and the input is not changed', () => {
  const v1 = { schema: 1, mode: 'strict' }; const m = migrateConfig(v1);
  assert.equal(m.from, 1); assert.equal(m.to, CONFIG_VERSION); assert.equal(m.raw.schema, CONFIG_VERSION); assert.equal(m.raw.mode, 'strict'); assert.equal(v1.schema, 1);
  assert.equal(normaliseConfig(v1).schema, CONFIG_VERSION, 'reading migrates in memory');
  const chain = migrateConfig({ schema: 1, a: 1 }, { latest: 3, migrators: { 1: (r) => { r.b = r.a + 1; return ['b added']; }, 2: (r) => { r.c = r.b + 1; delete r.a; return ['c added, a removed']; } } });
  assert.deepEqual(chain.steps.map((s) => [s.from, s.to]), [[1, 2], [2, 3]]); assert.deepEqual([chain.raw.b, chain.raw.c, chain.raw.a, chain.raw.schema], [2, 3, undefined, 3]);
  assert.throws(() => migrateConfig({ schema: 9 }), /newer DevPilot/); assert.throws(() => migrateConfig({ schema: 'two' }), /format version/);
  assert.throws(() => migrateConfig({ schema: 1 }, { latest: 3, migrators: { 1: () => [] } }), /No migration from configuration format 2/);
});

test('config migrate is a dry run until --write, which saves the result and records it in the journal', (t) => {
  const { root } = makeProject(t); const file = configFile(root);
  const v1 = { ...readJson(file), schema: 1 }; fs.writeFileSync(file, JSON.stringify(v1));
  const dry = cli(root, ['config', 'migrate']); assert.equal(dry.status, 0, dry.stderr); assert.match(dry.stdout, /Format 1 → 2/); assert.match(dry.stdout, /Dry run/); assert.equal(readJson(file).schema, 1);
  const done = cli(root, ['config', 'migrate', '--write']); assert.equal(done.status, 0, done.stderr); assert.equal(readJson(file).schema, 2);
  assert.ok(createContext(root).store.recent(5).some((e) => e.type === 'config.migrated'));
  assert.match(cli(root, ['config', 'migrate']).stdout, /already format 2/);
});

test('an invalid configuration is refused before it is used or saved, with the setting named', (t) => {
  assert.throws(() => normaliseConfig({ schema: 2, review: { cycles: 0 } }), (e) => e.code === 'BAD_CONFIG' && /review\.cycles: must be at least 1/.test(e.message));
  assert.throws(() => normaliseConfig({ schema: 2, team: { share: ['everything'] } }), /team\.share\[0\]/);
  const { root } = makeProject(t); const file = configFile(root);
  const bad = { ...readJson(file), schema: 1, review: { cycles: 99 } }; fs.writeFileSync(file, JSON.stringify(bad));
  const r = cli(root, ['config', 'migrate', '--write']); assert.equal(r.status, 1); assert.match(r.stderr, /review\.cycles: must be at most 10/); assert.equal(readJson(file).schema, 1, 'nothing was written');
  assert.equal(cli(root, ['status']).status, 1, 'and nothing runs with it');
});

test('a missing value never weakens a rule: the defaults are the safe ones', () => {
  const c = normaliseConfig({ schema: 1 });
  assert.equal(c.delivery.authorized, false); assert.equal(c.team.enabled, false); assert.deepEqual(c.team.share, []); assert.equal(c.review.cycles, 5); assert.equal(c.review.requireRuntimeEvidence, true); assert.equal(c.review.earlyExit, false); assert.equal(c.delivery.autoComplete, false);
  const p = mergePolicies({ version: 1, approvals: { separationOfDuties: true }, deployment: { requiredApprovals: 2 } }, { version: 1 });
  assert.equal(p.effective.approvals.separationOfDuties, true); assert.equal(p.effective.deployment.requiredApprovals, 2);
  assert.ok(weakerFields({}, { deployment: { environments: ['staging'] } }).some((w) => w.field === 'policy.deployment.environments'), 'a rule that disappears is weaker');
});

// ---- workflow templates --------------------------------------------------------------------------------------------

test('the built-in templates are valid and apply exactly the fixed workflows', () => {
  const all = builtInTemplates(); const raw = { schema: 2, project: { name: 'x' } };
  for (const t of Object.values(all)) assert.deepEqual(checkTemplate(t, {}), [], t.name);
  for (const name of ['auto', 'quick-fix', 'feature', 'full', 'enterprise', 'audit']) assert.deepEqual(applyTemplate(raw, all[name]).raw, withWorkflow(raw, name).raw, name);
});

test('a project template is validated and cannot drop a gate or review the policy or its workflow requires', () => {
  const base = { version: 1, name: 'regulated', summary: 'Features with more reviews', extends: 'feature', stages: ['requirements', 'design', 'plan', 'build', 'review', 'test', 'delivery'], gates: ['requirements', 'design', 'scope'], completion: ['verified', 'committed'], reviews: { cycles: 6 } };
  assert.deepEqual(checkTemplate(base, {}), []);
  assert.ok(checkTemplate({ ...base, gates: ['requirements', 'design'] }, {}).some((e) => /must include scope/.test(e)));
  assert.ok(checkTemplate({ ...base, gates: ['scope'] }, {}).some((e) => /needs design first/.test(e)));
  assert.ok(checkTemplate({ ...base, stages: ['requirements', 'design', 'plan', 'build', 'delivery'] }, {}).some((e) => /review and test must stay/.test(e)));
  assert.ok(checkTemplate({ ...base, deploy: true }, {}).some((e) => /deploy: unknown setting/.test(e)), 'a template has no way to authorize anything');
  const policy = { approvals: { designGates: ['architecture'], everyTask: true }, review: { minCycles: 8 } };
  const errors = checkTemplate(base, policy);
  for (const re of [/requires the architecture gate/, /task gate must stay/, /6 is fewer than the 8/]) assert.ok(errors.some((e) => re.test(e)), `${re}: ${errors.join('; ')}`);
});

test('a valid project template is applied through the ordinary settings and recorded', (t) => {
  const { root, ctx } = makeProject(t);
  write(root, '.devpilot/templates/regulated.json', JSON.stringify({ version: 1, name: 'regulated', revision: '2026-1', summary: 'Features with more reviews', extends: 'feature', stages: ['requirements', 'design', 'architecture', 'plan', 'build', 'review', 'test', 'delivery'], gates: ['requirements', 'design', 'architecture', 'scope'], completion: ['verified', 'committed'], reviews: { cycles: 7 }, delivery: { draft: true } }));
  write(root, '.devpilot/templates/auto.json', JSON.stringify({ version: 1, name: 'auto', summary: 'x', extends: 'auto', stages: ['plan'], gates: ['scope'], completion: ['verified'] }));
  const all = listTemplates(ctx, { env: NO_ORG });
  assert.deepEqual(all.project.find((x) => x.name === 'regulated').errors, []); assert.ok(all.project.find((x) => x.name === 'auto').errors.some((e) => /built-in/.test(e)));
  const r = useTemplate(ctx, 'regulated', { env: NO_ORG }); assert.deepEqual(r.errors, []);
  const c = createContext(root).config; assert.equal(c.workflow, 'feature'); assert.equal(c.review.cycles, 7); assert.equal(c.delivery.draft, true); assert.equal(c.design.firstEnabled, true);
  assert.equal(ctx.state.meta.template.revision, '2026-1'); assert.ok(ctx.store.recent(5).some((e) => e.type === 'config.changed' && /regulated/.test(e.summary)));
  assert.equal(useTemplate(ctx, 'auto', { env: NO_ORG }).template.source, 'built-in', 'a project template never replaces a built-in one');
});

// ---- extensions ----------------------------------------------------------------------------------------------------

const MANIFEST = { manifest: 1, id: 'gen', name: 'Sample generator', version: '1.0.0', kind: 'generator', capabilities: ['writes a summary file'], permissions: { write: ['out/**'], network: false, credentials: false, state: 'none' }, inputs: [{ name: 'mode', required: false }], outputs: [{ name: 'summary', path: 'out/summary.json' }], entry: { command: [process.execPath, '.devpilot/extensions/gen/run.mjs'] } };
const SCRIPT = "import fs from 'node:fs';\nconst evil = process.env.DEVPILOT_INPUT_MODE === 'evil';\nfs.mkdirSync(evil ? 'src' : 'out', { recursive: true });\nfs.writeFileSync(evil ? 'src/sneaky.txt' : 'out/summary.json', JSON.stringify({ token: process.env.FAKE_API_TOKEN ?? null }));\n";
const extension = (root, manifest = MANIFEST, id = manifest.id) => { write(root, `.devpilot/extensions/${id}/extension.json`, JSON.stringify(manifest)); write(root, `.devpilot/extensions/${id}/run.mjs`, SCRIPT); };

test('an invalid extension manifest is refused with its problems', (t) => {
  const { root } = makeProject(t);
  extension(root, { ...MANIFEST, permissions: { ...MANIFEST.permissions, network: true } });
  assert.ok(readExtension(path.join(root, '.devpilot/extensions/gen')).errors.some((e) => /permissions\.network: must be false/.test(e)));
  extension(root, { ...MANIFEST, id: 'other' }, 'gen'); assert.ok(readExtension(path.join(root, '.devpilot/extensions/gen')).errors.some((e) => /must be the name of its folder/.test(e)));
  extension(root, { ...MANIFEST, permissions: { ...MANIFEST.permissions, write: ['.devpilot/**'] } }); assert.ok(readExtension(path.join(root, '.devpilot/extensions/gen')).errors.some((e) => /DevPilot's records/.test(e)));
  extension(root, { ...MANIFEST, devpilot: '>=99.0' }); assert.ok(readExtension(path.join(root, '.devpilot/extensions/gen')).errors.some((e) => /needs DevPilot 99\.0/.test(e)));
  extension(root, { ...MANIFEST, entry: undefined }); assert.ok(readExtension(path.join(root, '.devpilot/extensions/gen')).errors.some((e) => /entry\.command/.test(e)));
});

test('an extension is disabled until the user types an approval of its hash, runs without credentials, and a change disables it again', (t) => {
  const { root, ctx } = makeProject(t); extension(root);
  assert.equal(listExtensions(ctx)[0].enabled, false);
  assert.throws(() => runExtension(ctx, 'gen'), /disabled/); assert.ok(!fs.existsSync(path.join(root, 'out')), 'a disabled extension never runs');
  const asked = enableExtension(ctx, 'gen'); assert.equal(asked.enabled, false); const a = asked.approval; assert.equal(a.kind, 'extension');
  assert.throws(() => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-question', text: 'yes' })), /only by typing/);
  answer(ctx, a.id); assert.equal(enableExtension(ctx, 'gen').enabled, true);
  process.env.FAKE_API_TOKEN = 'fake-token-for-tests';
  try { const run = runExtension(ctx, 'gen'); assert.ok(run.ok, JSON.stringify(run)); assert.deepEqual(JSON.parse(read(root, 'out/summary.json')), { token: null }, 'no credentials reach it'); } finally { delete process.env.FAKE_API_TOKEN; }
  assert.throws(() => runExtension(ctx, 'gen', { other: 'x' }), /no input "other"/);
  // Any change of its files needs a new approval.
  write(root, '.devpilot/extensions/gen/run.mjs', `${SCRIPT}// changed\n`);
  assert.equal(listExtensions(ctx)[0].enabled, false); assert.throws(() => runExtension(ctx, 'gen'), /changed after it was approved/);
  assert.ok(ctx.store.recent(10).some((e) => e.type === 'extension.disabled'));
  const again = enableExtension(ctx, 'gen'); assert.notEqual(again.approval.id, a.id);
});

test('an extension that changes files outside its permission is disabled', (t) => {
  const { root, ctx } = makeProject(t); extension(root);
  answer(ctx, enableExtension(ctx, 'gen').approval.id); enableExtension(ctx, 'gen');
  const run = runExtension(ctx, 'gen', { mode: 'evil' }); assert.equal(run.ok, false); assert.deepEqual(run.outside, ['src/sneaky.txt']);
  assert.equal(listExtensions(ctx)[0].enabled, false); assert.ok(ctx.store.recent(5).some((e) => e.type === 'extension.violation'));
});

// ---- team sharing --------------------------------------------------------------------------------------------------

function pair(t) {
  const origin = tempDir(t); git(origin, 'init', '-q', '--bare', '-b', 'main'); const seed = tempDir(t); git(seed, 'clone', '-q', origin, '.'); git(seed, 'config', 'user.name', 'S'); git(seed, 'config', 'user.email', 's@example.invalid'); write(seed, 'package.json', '{"type":"module"}\n'); git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'x'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
  return { origin, people: ['ann', 'ben'].map((name) => {
    const root = tempDir(t); git(root, 'clone', '-q', origin, '.'); as(root, `${name}@example.invalid`, name); git(root, 'config', 'core.autocrlf', 'false');
    initProject(root, { name: 'Team', settings: { capabilities: { enabled: false }, team: { enabled: true, developer: name, share: ['blockers', 'approvals', 'delivery'] }, policy: { version: 1, approvals: { roles: { deployment: ['release'] }, people: { release: ['ben'] } } } } });
    return { root, ctx: createContext(root, { session: `s-${name}` }) };
  }) };
}

test('blockers, approvals and pull requests are shared through the team branch, and a shared approval counts for the same version only', async (t) => {
  const { origin, people: [a, b] } = pair(t);
  a.ctx.store.transact((d) => { d.blockers['B-1'] = { id: 'B-1', status: 'open', kind: 'external', title: 'Waiting for the API key from the client', item: null }; d.prs['main-1'] = { key: 'main-1', route: 'main', target: 'main', state: 'open', url: 'https://example.invalid/pr/1', items: ['T1'] }; });
  const mineA = ask(a.ctx, 'release-7'); const mineB = ask(b.ctx, 'release-7');
  answer(b.ctx, mineB.id); assert.equal(b.ctx.state.approvals[mineB.id].status, 'approved', 'ben holds the role'); ask(b.ctx, 'release-8');
  await syncTeam(b.ctx); await syncTeam(a.ctx);
  const text = git(origin, 'show', `${a.ctx.config.team.branch}:members/ben.json`); assert.doesNotMatch(text, /@/, 'no e-mail address is shared');
  const signed = a.ctx.state.approvals[mineA.id];
  assert.equal(signed.status, 'pending', 'a shared approval never approves by itself'); assert.deepEqual(signed.signatures.map((s) => [s.shared, s.roles]), [['ben', ['release']]]);
  assert.equal(answer(a.ctx, mineA.id).approval.status, 'approved', 'the typed answer here completes it');
  await syncTeam(b.ctx); const seen = b.ctx.state.meta.team.shared;
  assert.deepEqual(seen.blockers.map((x) => [x.developer, x.id]), [['ann', 'B-1']]); assert.equal(seen.delivery[0].url, 'https://example.invalid/pr/1');
  assert.ok(seen.approvals.some((x) => x.developer === 'ann' && x.binding === 'release-7'));
  assert.equal(Object.values(b.ctx.state.approvals).find((x) => x.binding === 'release-8').signatures, undefined, 'another version gets nothing');
});

test('sharing is off unless named, and what others share is read defensively', (t) => {
  const { ctx } = makeProject(t, { settings: { team: { enabled: true, developer: 'ann' } } });
  ctx.store.transact((d) => { d.blockers['B-1'] = { id: 'B-1', status: 'open', title: 'x' }; });
  assert.deepEqual(sharedOf(ctx, ctx.state), { blockers: [], approvals: [], delivery: [] });
  const r = readShared({ blockers: [{ id: 'B-1', title: 'x'.repeat(500) }, 'junk', null], approvals: [{ kind: 'deployment', binding: 'x', signatures: [{ by: { email: 'a@example.invalid', developer: 'not a name!' }, roles: ['release'] }] }], delivery: [{ id: 'p', url: 'javascript:alert(1)' }] });
  assert.equal(r.blockers.length, 1); assert.ok(r.blockers[0].title.length <= 160); assert.deepEqual(r.approvals[0].signatures[0].by, { email: null, name: null, developer: null }); assert.equal(r.delivery[0].url, null);
});

test('the template and extension commands report problems and change nothing without an approval', (t) => {
  const { root } = makeProject(t);
  write(root, '.devpilot/templates/broken.json', JSON.stringify({ version: 1, name: 'broken', summary: 'x', extends: 'feature', stages: ['plan', 'build'], gates: ['scope'], completion: ['implemented'] }));
  const check = cli(root, ['template', 'check']); assert.equal(check.status, 1); assert.match(check.stdout, /broken.*CANNOT BE USED/); assert.match(check.stdout, /review and test must stay/);
  const apply = cli(root, ['template', 'apply', 'broken']); assert.equal(apply.status, 1); assert.match(apply.stderr, /Nothing was changed/);
  extension(root);
  assert.match(cli(root, ['extension']).stdout, /gen\s+disabled generator 1\.0\.0 \(not approved\. To ask the user for an approval: devpilot extension enable gen\)/);
  const run = cli(root, ['extension', 'run', 'gen']); assert.equal(run.status, 1); assert.match(run.stderr, /disabled/);
  assert.match(cli(root, ['extension', 'enable', 'gen']).stdout, /Waiting for the user: A-\d+.*approve A-\d+/);
  assert.ok(!fs.existsSync(path.join(root, 'out')));
});

test('removing an approval role is a weaker policy, approved under the roles recorded before it', (t) => {
  const policy = { version: 1, approvals: { roles: { 'policy-change': ['compliance'] }, people: { compliance: ['comp@example.invalid'] } } };
  const { root, ctx } = makeProject(t, { settings: { policy } });
  assert.ok(ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit, { env: NO_ORG })).ok);
  const raw = readJson(configFile(root)); raw.policy = { version: 1 }; fs.writeFileSync(configFile(root), JSON.stringify(raw));
  const c = createContext(root);
  const weaker = c.store.transact((d, emit) => checkPolicy(c, d, emit, { env: NO_ORG })); assert.ok(weaker.violations.some((v) => v.code === 'WEAKER_THAN_RECORDED' && v.field === 'policy.approvals.roles.policy-change'));
  const a = c.store.transact((d, emit) => askToAcceptPolicy(c, d, emit, loadPolicies({ config: c.config, env: NO_ORG })));
  assert.ok(a.details.some((x) => /role compliance/.test(x)), a.details.join('\n'));
  assert.throws(() => answer(c, a.id), /holds none of the roles/);
  as(root, 'comp@example.invalid', 'Compliance Person'); assert.equal(answer(c, a.id).approval.status, 'approved');
  assert.ok(c.store.transact((d, emit) => checkPolicy(c, d, emit, { env: NO_ORG })).ok);
});
