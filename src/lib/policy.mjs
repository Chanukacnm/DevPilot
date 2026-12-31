// Policies: rules from the organization and the project that the project's settings and deliveries are checked against.
//
// The organization policy is a JSON file named by the environment variable DEVPILOT_ORG_POLICY. DevPilot only reads it.
// The project policy is the "policy" section of .devpilot/config.json. Both have the form of schemas/policy.schema.json.
// For every field the stricter value applies. A project value that is weaker than the organization's is reported as a
// violation and has no effect. A value that is not set never weakens anything. A policy that became weaker than the
// one recorded earlier, or than the built-in limits of the security gate, is a violation until the user approves the
// change; DevPilot never changes a policy to pass.
import fs from 'node:fs';
import path from 'node:path';
import { canonical, clip, hashOf, nowIso, uniq } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { boundaryViolations, fixtureViolations, namingViolations, projectFiles, runsTool } from './policy-rules.mjs';
import { activeWorkflow, putAt, valueAt } from './config.mjs';
import { requestApproval, typedOnly } from './approvals.mjs';

export const ORG_POLICY_ENV = 'DEVPILOT_ORG_POLICY';
/** What applies for the security gate when no policy sets it. */
export const GATE_DEFAULTS = Object.freeze({ maxAllowedSeverity: 'medium', allowRiskAcceptance: true, maxAcceptanceDays: 90 });
/** The built-in limits as a policy. A recorded policy is compared with them where neither the policy nor the record sets a value. */
const BUILT_IN = { security: GATE_DEFAULTS };
/**
 * Was this approval answered by the user? Only answers typed or chosen by the user count, and a weaker policy or an
 * accepted security risk only when typed (see TYPED_ONLY in approvals.mjs).
 */
export const byUser = (a) => !!a && a.status === 'approved' && (a.evidence?.source === 'user-prompt' || (a.evidence?.source === 'user-question' && !typedOnly(a.kind)));

const show = (v) => (v === undefined ? 'not set' : JSON.stringify(v));
const set = (key, value) => `devpilot config set ${key} ${value && typeof value === 'object' ? `'${JSON.stringify(value)}'` : String(value)}`;

// How each kind of field is merged. `stricter(a, b)` picks the stricter value; `weaker(a, b)` says whether a is weaker than b.
const rank = (order) => ({ stricter: (a, b) => (order.indexOf(a) >= order.indexOf(b) ? a : b), weaker: (a, b) => order.indexOf(a) < order.indexOf(b) });
const RULES = {
  atLeast: { stricter: (a, b) => Math.max(a, b), weaker: (a, b) => a < b },
  atMost: { stricter: (a, b) => Math.min(a, b), weaker: (a, b) => a > b },
  onWins: { stricter: (a, b) => a || b, weaker: (a, b) => b === true && a === false },
  offWins: { stricter: (a, b) => a && b, weaker: (a, b) => b === false && a === true },
  // A list of requirements: both lists apply. Leaving an item out of one list removes nothing from the other. Items may
  // be objects (architecture rules), so they are compared by their content.
  union: { stricter: (a, b) => { const seen = new Set(); return [...b, ...a].filter((x) => { const k = canonical(x); return !seen.has(k) && seen.add(k); }); }, weaker: (a, b) => { const has = new Set(a.map(canonical)); return b.some((x) => !has.has(canonical(x))); }, additive: true },
  // A list of what is allowed: only what both allow.
  allowed: { stricter: (a, b) => b.filter((x) => a.includes(x)), weaker: (a, b) => a.some((x) => !b.includes(x)) },
};
const SEVERITY_LIMITS = ['high', 'medium', 'low', 'none']; // later is stricter
const SCHEMA = loadSchema('policy').properties;
/** The kinds of decision a policy can give approval roles, the roles, and the kinds of worker whose tools it can limit. */
export const DECISIONS = Object.keys(SCHEMA.approvals.properties.roles.properties);
export const ROLES = Object.keys(SCHEMA.approvals.properties.people.properties);
export const AGENT_ROLES = Object.keys(SCHEMA.agents.properties.tools.properties);
const CLASSES = ['public', 'internal', 'confidential', 'restricted'];

/** Every policy field: how it merges and what it asks of the project configuration `c`. */
const FIELDS = [
  { key: 'review.minCycles', rule: 'atLeast', check: (c, v) => c.review.minReviews < v && { actual: c.review.minReviews, fix: set('review.minReviews', v) } },
  { key: 'review.blocking', rule: 'union', check: (c, v) => v.some((s) => !c.review.blocking.includes(s)) && { actual: c.review.blocking, fix: set('review.blocking', uniq([...c.review.blocking, ...v])) } },
  { key: 'review.requireRuntimeEvidence', rule: 'onWins', check: (c, v) => v && !c.review.requireRuntimeEvidence && { actual: false, fix: set('review.requireRuntimeEvidence', true) } },
  { key: 'review.allowEarlyExit', rule: 'offWins', check: (c, v) => !v && c.review.earlyExit && { actual: 'review.earlyExit is on', fix: set('review.earlyExit', false) } },
  { key: 'tests.required', rule: 'onWins', check: (c, v) => v && !c.tests.units.length && !c.tests.discover.length && { actual: 'no check is configured', fix: 'Add a check to tests.units or tests.discover (devpilot init finds the usual ones)' } },
  { key: 'tests.deliveryScope', rule: 'rank', order: ['affected', 'all'], check: (c, v) => v === 'all' && c.tests.deliveryScope !== 'all' && { actual: c.tests.deliveryScope, fix: set('tests.deliveryScope', 'all') } },
  { key: 'tests.deliveryEvidence', rule: 'rank', order: ['content', 'tree'], check: (c, v) => v === 'tree' && c.tests.deliveryEvidence !== 'tree' && { actual: c.tests.deliveryEvidence, fix: set('tests.deliveryEvidence', 'tree') } },
  { key: 'tests.lint', rule: 'onWins', check: (c, v) => v && !c.tests.units.some((u) => u.kind === 'lint') && { actual: 'no check of kind lint', fix: 'Add the project\'s linter to tests.units with "kind": "lint"' } },
  { key: 'tests.types', rule: 'onWins', check: (c, v) => v && !c.tests.units.some((u) => u.kind === 'types') && { actual: 'no check of kind types', fix: 'Add the project\'s type check to tests.units with "kind": "types"' } },
  { key: 'security.scans', rule: 'union' },
  { key: 'security.maxAllowedSeverity', rule: 'rank', order: SEVERITY_LIMITS },
  { key: 'security.allowRiskAcceptance', rule: 'offWins' },
  { key: 'security.maxAcceptanceDays', rule: 'atMost' },
  { key: 'security.licenses.deny', rule: 'union' },
  { key: 'security.licenses.review', rule: 'union' },
  ...['critical', 'high', 'medium', 'low'].map((sev) => ({ key: `security.acceptanceDays.${sev}`, rule: 'atMost' })),
  ...['noDirectPush', 'noSelfApproval', 'noAutoMerge'].map((k) => ({ key: `branches.${k}`, rule: 'onWins', check: (c, v) => v === false && { actual: false, fix: `Remove policy.branches.${k}. DevPilot does not offer this, so it cannot be turned on` } })),
  { key: 'commits.requireUserApproval', rule: 'onWins', check: (c, v) => v && c.commits.auto && { actual: 'commits.auto is on', fix: set('commits.auto', false) } },
  { key: 'approvals.everyTask', rule: 'onWins', check: (c, v) => v && c.mode !== 'strict' && { actual: `mode ${c.mode}`, fix: 'devpilot mode set enterprise, or: devpilot config set mode strict' } },
  { key: 'approvals.highRiskSecurityApproval', rule: 'onWins', check: (c, v) => v && activeWorkflow(c) !== 'enterprise' && { actual: `workflow ${activeWorkflow(c)}`, fix: 'devpilot mode set enterprise' } },
  { key: 'approvals.designGates', rule: 'union', check: (c, v) => v.length && (!c.design.firstEnabled || v.some((g) => !c.design.gates.includes(g))) && { actual: c.design.firstEnabled ? c.design.gates : 'design first is off', fix: `${set('design.firstEnabled', true)} and ${set('design.gates', uniq([...c.design.gates, ...v]))}` } },
  { key: 'agents.maxWorkers', rule: 'atMost', check: (c, v) => c.concurrency.maxWorkers > v && { actual: c.concurrency.maxWorkers, fix: set('concurrency.maxWorkers', v) } },
  { key: 'agents.maxReviewers', rule: 'atMost', check: (c, v) => c.concurrency.reviewers > v && { actual: c.concurrency.reviewers, fix: set('concurrency.reviewers', v) } },
  { key: 'agents.modes', rule: 'allowed', check: (c, v) => !v.includes(c.mode) && { actual: c.mode, fix: v.length ? set('mode', v.includes('strict') ? 'strict' : v[0]) : 'The organization and project policies allow no common mode. Ask the policy owner' } },
  { key: 'agents.generatedCapabilities', rule: 'offWins', check: (c, v) => !v && c.capabilities.enabled && { actual: 'capabilities.enabled is on', fix: set('capabilities.enabled', false) } },
  { key: 'delivery.allowed', rule: 'offWins', check: (c, v) => !v && c.delivery.authorized && { actual: 'delivery.authorized is on', fix: set('delivery.authorized', false) } },
  { key: 'delivery.draft', rule: 'onWins', check: (c, v) => v && !c.delivery.draft && { actual: false, fix: set('delivery.draft', true) } },
  { key: 'delivery.maxCommitsPerPr', rule: 'atMost', check: (c, v) => c.delivery.maxCommitsPerPr > v && { actual: c.delivery.maxCommitsPerPr, fix: set('delivery.maxCommitsPerPr', v) } },
  { key: 'data.classification', rule: 'rank', order: CLASSES },
  { key: 'data.teamSharing', rule: 'offWins', check: (c, v) => !v && c.team.enabled && { actual: 'team.enabled is on', fix: set('team.enabled', false) } },
  // Approval roles: the roles each decision needs are added up; who holds a role is only what both policies allow.
  ...DECISIONS.map((k) => ({ key: `approvals.roles.${k}`, rule: 'union' })),
  ...ROLES.map((r) => ({ key: `approvals.people.${r}`, rule: 'allowed' })),
  { key: 'approvals.separationOfDuties', rule: 'onWins' },
  ...AGENT_ROLES.map((r) => ({ key: `agents.tools.${r}`, rule: 'allowed' })),
  { key: 'data.fixtureNames', rule: 'union' },
  { key: 'data.fixturePaths', rule: 'union' },
  { key: 'standards.tools', rule: 'union', check: (c, v) => { const missing = v.filter((t) => !c.tests.units.some((u) => runsTool(u, t))); return missing.length > 0 && { actual: `no check in tests.units runs ${missing.join(', ')}`, fix: `Add a check to tests.units whose command runs ${missing.join(', ')}, such as {"id": "lint", "kind": "lint", "command": ["npx", "${missing[0]}", "."]}` }; } },
  { key: 'architecture.forbiddenImports', rule: 'union' },
  { key: 'naming.branch', rule: 'union' },
  { key: 'naming.commit', rule: 'union' },
  { key: 'deployment.environments', rule: 'allowed' },
  { key: 'deployment.requiredApprovals', rule: 'atLeast' },
  { key: 'deployment.roles', rule: 'union' },
];
const ruleOf = (f) => (f.rule === 'rank' ? rank(f.order) : RULES[f.rule]);
export const POLICY_FIELDS = FIELDS.map((f) => f.key);

/** Reads and validates one policy file. Problems are returned, never thrown: a policy that cannot be read must block, not crash. */
export function readPolicyFile(file) {
  const out = { file, policy: null, errors: [], hash: null };
  let raw; try { raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { out.errors.push(e.code === 'ENOENT' ? 'the file does not exist' : `the file cannot be read as JSON (${clip(e.message, 160)})`); return out; }
  out.errors.push(...validate(loadSchema('policy'), raw));
  if (!out.errors.length) { out.policy = raw; out.hash = hashOf(raw); }
  return out;
}

/** The organization policy named by DEVPILOT_ORG_POLICY, or null when none is named. */
export function orgPolicy(env = process.env) {
  const named = String(env[ORG_POLICY_ENV] ?? '').trim(); if (!named) return null;
  return readPolicyFile(path.resolve(named));
}

/** The project policy: the "policy" section of the configuration, when it has a version. */
export function projectPolicy(config) {
  const p = config?.policy; if (!p || p.version === undefined) return null;
  return { file: '.devpilot/config.json (policy)', policy: p, errors: [], hash: hashOf(p) };
}

/**
 * Merges the organization and project policies. The stricter value of each field applies. A project value that is weaker
 * than the organization's is a violation that names the field and both values; the organization's value applies.
 */
export function mergePolicies(org, project) {
  const effective = {}; const violations = [];
  for (const f of FIELDS) {
    const o = valueAt(org, f.key); const p = valueAt(project, f.key); const r = ruleOf(f);
    if (o === undefined && p === undefined) continue;
    if (o === undefined || p === undefined) { putAt(effective, f.key, o ?? p); continue; }
    putAt(effective, f.key, r.stricter(p, o));
    if (!r.additive && r.weaker(p, o)) violations.push({ code: 'WEAKENS_ORGANIZATION', field: `policy.${f.key}`, organization: o, project: p, message: `policy.${f.key}: the project sets ${show(p)}, which is weaker than the organization's ${show(o)}. The organization's value applies`, remediation: `Remove policy.${f.key} from the project configuration, or set it to ${show(o)} or stricter` });
  }
  return { effective, violations };
}

/** What the project configuration must change to follow the policy. */
export function complianceOf(config, effective) {
  const out = [];
  for (const f of FIELDS) {
    const v = valueAt(effective, f.key); if (v === undefined || !f.check) continue;
    const miss = f.check(config, v); if (!miss) continue;
    out.push({ code: 'NOT_COMPLIANT', field: `policy.${f.key}`, required: v, actual: miss.actual, message: `policy.${f.key} is ${show(v)}, but the project has ${typeof miss.actual === 'string' ? miss.actual : show(miss.actual)}`, remediation: miss.fix });
  }
  return out;
}

/**
 * Fields where `now` is weaker than `before`. A field that is no longer set is weaker too, except a limit of the security
 * gate: where a policy does not set one, the built-in limit applies, so that is what is compared (`builtIn` says so).
 */
export function weakerFields(now, before) {
  const out = [];
  for (const f of FIELDS) {
    const own = valueAt(before, f.key); const b = own ?? valueAt(BUILT_IN, f.key); if (b === undefined) continue; const n = valueAt(now, f.key) ?? valueAt(BUILT_IN, f.key);
    if (n === undefined || ruleOf(f).weaker(n, b)) out.push({ field: `policy.${f.key}`, before: b, now: n, builtIn: own === undefined });
  }
  return out;
}

/** Roles a decision needs that nobody holds: such a decision could never be approved, so it is a violation of its own. */
export function roleViolations(effective) {
  const out = []; const people = (r) => valueAt(effective, `approvals.people.${r}`) ?? [];
  const needed = uniq([...DECISIONS.flatMap((k) => valueAt(effective, `approvals.roles.${k}`) ?? []), ...(valueAt(effective, 'deployment.roles') ?? [])]);
  for (const r of needed) if (!people(r).length) out.push({ code: 'ROLE_WITHOUT_PEOPLE', field: `policy.approvals.people.${r}`, message: `The policy needs the approval role ${r}, and nobody holds it, so no decision that needs it can be approved`, remediation: `Name the people who hold ${r} in approvals.people.${r} (their Git e-mail address or name). Where both policies name people, only those both name hold it` });
  return out;
}

/** Rules checked against the project's files and records: architecture boundaries, fixture names, branch and commit names. */
export function projectRuleViolations(ctx, d, effective) {
  const forbidden = valueAt(effective, 'architecture.forbiddenImports') ?? []; const names = valueAt(effective, 'data.fixtureNames') ?? [];
  const naming = valueAt(effective, 'naming'); if (!ctx?.root || (!forbidden.length && !names.length && !naming?.branch?.length && !naming?.commit?.length)) return [];
  const files = forbidden.length || names.length ? projectFiles(ctx) : [];
  return [...boundaryViolations(ctx.root, forbidden, files), ...fixtureViolations(ctx.root, names, valueAt(effective, 'data.fixturePaths'), files), ...(ctx.config ? namingViolations(ctx, d, naming) : [])];
}

/** Scans the policy requires. Confidential or restricted data also needs the secrets scan. */
export function requiredScans(effective) {
  const list = [...(valueAt(effective, 'security.scans') ?? [])];
  if (CLASSES.indexOf(valueAt(effective, 'data.classification')) >= CLASSES.indexOf('confidential')) list.push('secrets');
  return uniq(list);
}

/** The security gate's settings: the policy's values, or the defaults where it sets none. */
export function gateSettings(effective) {
  const s = effective?.security ?? {};
  return { maxAllowedSeverity: s.maxAllowedSeverity ?? GATE_DEFAULTS.maxAllowedSeverity, allowRiskAcceptance: s.allowRiskAcceptance ?? GATE_DEFAULTS.allowRiskAcceptance, maxAcceptanceDays: s.maxAcceptanceDays ?? GATE_DEFAULTS.maxAcceptanceDays, scans: requiredScans(effective), licenses: { deny: s.licenses?.deny ?? [], review: s.licenses?.review ?? [] } };
}

/**
 * Everything about the policies that apply to a project: the files, the merged policy and its violations. `config` may be
 * null for a folder that is not set up; then only the organization policy counts.
 */
export function loadPolicies({ config = null, env = process.env } = {}) {
  const org = orgPolicy(env); const project = projectPolicy(config);
  const violations = [];
  if (org?.errors.length) violations.push({ code: 'ORGANIZATION_POLICY_UNREADABLE', field: ORG_POLICY_ENV, message: `The organization policy ${org.file} cannot be used: ${org.errors.slice(0, 5).join('; ')}`, remediation: `Correct the file or ask its owner to. ${ORG_POLICY_ENV} names it. Until it can be read, delivery is held` });
  const merged = mergePolicies(org?.policy ?? {}, project?.policy ?? {});
  violations.push(...merged.violations, ...roleViolations(merged.effective));
  if (config) violations.push(...complianceOf(config, merged.effective));
  const effective = merged.effective;
  return { org, project, effective, hash: hashOf({ effective, org: org ? { hash: org.hash, errors: org.errors } : null }), settings: gateSettings(effective), violations, any: !!(org || project) };
}

/** What the first policy is compared with: nothing recorded yet, so the built-in limits. */
const NOTHING_RECORDED = { hash: 'built-in', effective: {}, organization: null, at: null };
/** How the policy that applies now differs from the recorded one, or from the built-in limits when none is recorded. */
function changeOf(d, loaded) {
  const before = d.meta.policy ?? NOTHING_RECORDED;
  return { before, first: !d.meta.policy, weaker: weakerFields(loaded.effective, before.effective), lost: !!before.organization && !loaded.org, binding: `${before.hash}->${loaded.hash}` };
}

/**
 * Compares the policy with the one recorded in the state and records it. A stricter policy is recorded at once, with a
 * journal entry. A weaker one is a violation until the user approves exactly that change (devpilot policy accept). The
 * first policy is compared with the built-in limits of the security gate the same way.
 * Returns the violations about it.
 */
export function recordPolicy(ctx, d, emit, loaded) {
  const at = nowIso(ctx.now()); const { before, first, weaker, lost, binding } = changeOf(d, loaded);
  const rec = { hash: loaded.hash, effective: loaded.effective, organization: loaded.org ? { file: loaded.org.file, hash: loaded.org.hash, revision: loaded.org.policy?.revision ?? null, readable: !loaded.org.errors.length } : null, project: loaded.project ? { hash: loaded.project.hash, revision: loaded.project.policy.revision ?? null } : null, at };
  if ((first && !loaded.any) || before.hash === loaded.hash) return [];
  const named = `${rec.organization ? `: organization ${rec.organization.revision ?? rec.organization.file}` : ''}${rec.project ? `${rec.organization ? ',' : ':'} project ${rec.project.revision ?? 'policy section'}` : ''}`;
  if (!weaker.length && !lost) { d.meta.policy = rec; if (first) emit('policy.recorded', { summary: `Policy recorded${named}` }); else emit('policy.changed', { summary: 'The policy changed and is at least as strict as before', before: before.hash, after: loaded.hash }); return []; }
  const ok = Object.values(d.approvals).find((a) => a.kind === 'policy-change' && a.binding === binding && byUser(a));
  if (ok) { d.meta.policy = { ...rec, approval: ok.id }; emit(first ? 'policy.recorded' : 'policy.changed', { summary: `A weaker policy applies${first ? ` than the built-in limits${named}` : ''}, approved by the user in ${ok.id}`, before: before.hash, after: loaded.hash, approval: ok.id }); return []; }
  if (first) return weaker.map((w) => ({ code: 'WEAKER_THAN_DEFAULTS', field: w.field, before: w.before, now: w.now, message: `${w.field} is ${show(w.now)}, which is weaker than DevPilot's built-in ${show(w.before)}. The policy is not recorded until the user approves it`, remediation: `Remove ${w.field} or set it to ${show(w.before)} or stricter, or ask the user to approve the weaker policy: devpilot policy accept` }));
  const since = String(before.at).slice(0, 16).replace('T', ' ');
  const out = weaker.map((w) => ({ code: 'WEAKER_THAN_RECORDED', field: w.field, before: w.before, now: w.now, message: `${w.field} was ${show(w.before)}${w.builtIn ? ' (the built-in limit)' : ''} when the policy was recorded (${since}), and is now ${show(w.now)}`, remediation: 'Restore the earlier value, or ask the user to approve the weaker policy: devpilot policy accept' }));
  if (lost) out.push({ code: 'ORGANIZATION_POLICY_MISSING', field: ORG_POLICY_ENV, message: `The organization policy ${before.organization.file} applied when the policy was recorded (${since}), and none is named now`, remediation: `Set ${ORG_POLICY_ENV} to the organization policy file again, or ask the user to approve going on without it: devpilot policy accept` });
  return out;
}

/** Asks the user to approve the weaker policy that applies now. Only the user's typed answer counts. */
export function askToAcceptPolicy(ctx, d, emit, loaded) {
  const { before, weaker, lost, binding } = changeOf(d, loaded);
  if (before.hash === loaded.hash || (!weaker.length && !lost)) return null;
  return requestApproval(ctx, d, emit, { kind: 'policy-change', title: 'Accept a weaker policy', binding, details: [...weaker.map((w) => `${w.field}: ${w.builtIn ? 'built-in ' : ''}${show(w.before)} → ${show(w.now)}`), ...(lost ? [`The organization policy ${before.organization.file} is no longer named by ${ORG_POLICY_ENV}`] : []), 'Approve only if this change was intended. Otherwise restore the earlier policy'] });
}

/** The policy check: violations of the merged policy and, with a saved state, against the recorded policy. */
export function checkPolicy(ctx, d = null, emit = null, { env = process.env } = {}) {
  const loaded = loadPolicies({ config: ctx?.config ?? null, env });
  const violations = [...loaded.violations, ...projectRuleViolations(ctx, d ?? (ctx?.store?.exists ? ctx.state : null), loaded.effective), ...(d && emit ? recordPolicy(ctx, d, emit, loaded) : [])];
  return { ...loaded, violations, ok: violations.length === 0 };
}

export function policyText(r) {
  const lines = [];
  lines.push(r.org ? `Organization policy: ${r.org.file}${r.org.policy?.revision ? ` (revision ${r.org.policy.revision})` : ''}${r.org.errors.length ? ' - CANNOT BE USED' : ''}` : `Organization policy: none (${ORG_POLICY_ENV} is not set)`);
  lines.push(r.project ? `Project policy: the "policy" section of .devpilot/config.json${r.project.policy.revision ? ` (revision ${r.project.policy.revision})` : ''}` : 'Project policy: none');
  const flat = FIELDS.map((f) => [f.key, valueAt(r.effective, f.key)]).filter(([, v]) => v !== undefined);
  lines.push(flat.length ? 'Applies (the stricter value of both):' : 'No policy value is set.', ...flat.map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`));
  const s = r.settings; lines.push(`Security gate: findings above ${s.maxAllowedSeverity} block delivery; risk acceptance ${s.allowRiskAcceptance ? `allowed for at most ${s.maxAcceptanceDays} day(s), by the user only` : 'not allowed'}; required scans: ${s.scans.join(', ') || 'none'}`);
  return lines.join('\n');
}

export function violationText(list) {
  if (!list.length) return 'No policy violations.';
  return [`${list.length} policy violation(s):`, ...list.map((v) => `- ${v.message}\n  Remedy: ${v.remediation}`)].join('\n');
}
