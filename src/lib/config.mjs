// Project configuration: defaults, validation and the rules that keep risky settings from taking effect by accident.
import path from 'node:path';
import { clone, fail, hashOf, readJson, writeJson } from './util.mjs';
import { loadSchema, validate, withDefaults } from './schema.mjs';
import { migrateConfig } from './migrate.mjs';

export const configFile = (root) => path.join(root, '.devpilot', 'config.json');

export function normaliseConfig(raw = {}) {
  raw = migrateConfig(raw).raw; // an older format is read as the current one; the file changes only with config migrate --write
  raw = explicitReviews(raw);
  const schema = loadSchema('config');
  const errors = validate(schema, raw);
  const config = errors.length ? null : withDefaults(schema, workflowDefaults(raw));
  if (config) errors.push(...crossChecks(config));
  if (errors.length) fail('BAD_CONFIG', `The configuration has ${errors.length} problem(s):\n- ${errors.join('\n- ')}`, errors);
  // The older names say the same as the newer ones, for anything that still reads them.
  Object.assign(config.review, { cycles: config.review.minReviews, extraCycles: config.review.maxRounds - config.review.minReviews });
  return config;
}

/** A file that sets review.cycles or review.extraCycles but not the newer names keeps what it set (a stricter policy stays), and a minimum without a limit keeps room for corrections. */
function explicitReviews(raw) {
  const r = raw?.review; if (!r || typeof r !== 'object' || Array.isArray(r)) return raw;
  // Without a limit of its own, a set minimum keeps the rounds an escalation allowed before: three more (extraCycles).
  const min = r.minReviews ?? r.cycles; const extra = Number.isInteger(r.extraCycles) ? r.extraCycles : 3;
  // The newer minReviews alone keeps at least the default limit of eight rounds (AR-4); the older names keep what they meant.
  const max = r.maxRounds ?? (r.minReviews !== undefined && r.cycles === undefined && r.extraCycles === undefined ? Math.min(30, Math.max(8, r.minReviews + 3)) : Number.isInteger(min) || Number.isInteger(r.extraCycles) ? Math.min(30, (Number.isInteger(min) ? min : 1) + extra) : undefined);
  return min === r.minReviews && max === r.maxRounds ? raw : { ...raw, review: { ...r, ...(min !== undefined ? { minReviews: min } : {}), ...(max !== undefined ? { maxRounds: max } : {}) } };
}

function crossChecks(c) {
  const errors = [];
  if (c.review.maxRounds < c.review.minReviews) errors.push('review.maxRounds: cannot be lower than review.minReviews');
  const units = new Set();
  if (c.concurrency.reviewers > c.concurrency.maxWorkers) errors.push('concurrency.reviewers: cannot be higher than maxWorkers');
  for (const u of c.tests.units) {
    if (units.has(u.id)) errors.push(`tests.units: duplicate id "${u.id}"`);
    units.add(u.id);
  }
  for (const d of c.tests.discover) if (!d.command.some((a) => a.includes('{file}'))) errors.push(`tests.discover: the command for "${d.pattern}" must contain {file}`);
  // A mapping may name a configured check, a test file or pattern, or "*" for everything.
  for (const m of c.tests.mappings) for (const u of m.units) if (u !== '*' && !units.has(u) && !/[/*.]/.test(u)) errors.push(`tests.mappings: unknown check "${u}"`);
  const routes = new Map();
  for (const r of c.delivery.routes) {
    if (routes.has(r.id)) errors.push(`delivery.routes: duplicate id "${r.id}"`);
    routes.set(r.id, r);
    if (r.source && r.source === r.target) errors.push(`delivery.routes: "${r.id}" has the same source and target`);
  }
  for (const r of routes.values()) for (const w of r.waitsFor) if (!routes.has(w) || w === r.id) errors.push(`delivery.routes: "${r.id}" waits for an unknown route "${w}"`);
  if (c.delivery.authorized && c.delivery.provider !== 'none' && !c.delivery.routes.length) errors.push('delivery.routes: at least one route is needed when delivery is authorized');
  if (c.delivery.autoComplete) errors.push('delivery.autoComplete: not supported. People approve and complete pull requests');
  if (c.team.enabled && !/^[A-Za-z0-9][\w.-]{0,39}$/.test(c.team.developer)) errors.push('team.developer: a short developer name is required when team coordination is on');
  const w = activeWorkflow(c);
  for (const n of WORKFLOWS[w].needs) if (!n.ok(valueAt(c, n.key))) errors.push(`workflow: "${c.workflow}" needs ${n.key} ${n.text}. Choose the workflow with "devpilot mode set <name>", which sets what it needs`);
  return errors;
}

export function loadConfig(root) {
  const raw = readJson(configFile(root), null);
  if (!raw) fail('NOT_INITIALISED', 'This project is not set up for DevPilot yet. Run /devpilot:start or /devpilot:init.');
  return normaliseConfig(raw);
}

/**
 * Validates and saves the configuration. A policy section started without its format version, as the first
 * "devpilot config set policy.<field> <value>" starts it, gets version 1, the only one; it is validated like the rest.
 */
export function saveConfig(root, raw) {
  const p = raw?.policy;
  if (p && typeof p === 'object' && !Array.isArray(p) && p.version === undefined) raw = { ...raw, policy: { version: 1, ...p } };
  const config = normaliseConfig(raw);
  writeJson(configFile(root), raw);
  return config;
}

/** Does the saved state have planning stages of design first (stages with a set or a gate)? */
export const hasDesignStages = (d) => Object.values(d?.stages ?? {}).some((s) => s && (s.design || s.gate));
/** The design settings that count for the approval: only with design first on, or when the project has design stages. */
const designPolicy = (c, d) => (c.design?.firstEnabled || hasDesignStages(d) ? { firstEnabled: !!c.design?.firstEnabled, gates: [...(c.design?.gates ?? [])], interface: c.design?.interface ?? 'auto' } : null);
/**
 * The fingerprint `base` (made without the state) with the design settings added when the project has design stages.
 * For a fingerprint that already counts them (design first on), and for a project without design, it is `base` itself.
 */
export function withDesignPolicy(base, c, d) { if (c.design?.firstEnabled) return base; const design = designPolicy(c, d); return design ? hashOf({ policy: base, design }) : base; }

/**
 * The settings a user approves together with the scope. A change here makes the approval out of date. `d` is the saved
 * state: a project with design stages counts its design settings even when design first was turned off, so turning it off
 * needs a new approval. A project without design keeps the fingerprint it had before design settings counted.
 */
export function policyFingerprint(c, d = null) {
  const { pollSeconds, backoffSeconds, retries, simulatedStore, ...delivery } = c.delivery;
  // The workflow counts only when one was chosen, so approvals given before workflows existed stay valid. Recovery is a
  // pause, not a policy: the workflow it returns to counts.
  const workflow = activeWorkflow(c);
  // Until release 0.2.3 a configuration without workspace.strategy meant worktree, and approvals were bound to that value.
  // Separate working copies need their own typed isolation approval now (branch-policy.mjs), so the strategy alone changes
  // no policy and always counts as that value: approving worktrees, or writing down the default, keeps the scope approval. The protected branches the user added
  // count once set: removing one (or adding one) needs a new typed scope approval, so the protection cannot be dropped quietly.
  const protectedSet = c.branch?.protected?.length ? { protectedBranches: [...new Set(c.branch.protected)].sort() } : {};
  // The review policy counts in the words it had before minReviews and maxRounds, so an unchanged policy keeps its approval.
  const { minReviews, maxRounds, ...review } = c.review; review.cycles = minReviews; review.extraCycles = maxRounds - minReviews;
  // Results reused by their content before delivery are the default and count as before tests.deliveryEvidence existed, so
  // an unchanged policy keeps its approval. The stricter whole-tree rule counts once set: going back from it needs a new approval.
  const { deliveryEvidence, ...tests } = c.tests; if (deliveryEvidence && deliveryEvidence !== 'content') tests.deliveryEvidence = deliveryEvidence;
  const base = hashOf({ mode: c.mode, review, workspace: 'worktree', maxWorkers: c.concurrency.maxWorkers, commits: c.commits, delivery, tests, team: c.team.enabled ? [c.team.remote, c.team.branch] : false, capabilities: c.capabilities, ...(workflow !== 'auto' ? { workflow } : {}), ...protectedSet });
  const design = designPolicy(c, d);
  return design ? hashOf({ policy: base, design }) : base;
}

// ---- workflows -----------------------------------------------------------------------------------------------------
// A workflow is a name for a combination of existing settings. It never turns reviews, tests or approvals off: each one
// only says which settings it needs, and the engine runs as it always does with them.

/** The value of a dotted setting such as "review.cycles", or undefined. Only objects have settings inside. */
export const valueAt = (o, key) => key.split('.').reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);
/** Sets a dotted setting, making the objects on the way. */
export const putAt = (o, key, v) => { const parts = key.split('.'); let t = o; for (const p of parts.slice(0, -1)) t = t[p] && typeof t[p] === 'object' ? t[p] : (t[p] = {}); t[parts.at(-1)] = v; };
const ALL_GATES = ['requirements', 'design', 'architecture'];
const notAdvisory = { key: 'mode', ok: (v) => v !== 'advisory', value: 'autonomous', text: '"autonomous" or "strict"' };
const designFirst = { key: 'design.firstEnabled', ok: (v) => v === true, value: true, text: 'on' };
export const WORKFLOWS = {
  auto: { summary: 'The stages follow the project, as without a workflow', needs: [] },
  'quick-fix': { summary: 'A small change: one planning agent and one plan review, no design stages. Reviews, tests and the scope approval as usual', needs: [notAdvisory, { key: 'design.firstEnabled', ok: (v) => v === false, value: false, text: 'off' }] },
  feature: { summary: 'A new capability in existing code: the requirements and a design of the change are reviewed and approved before the plan', needs: [notAdvisory, designFirst, { key: 'design.interface', ok: (v) => v === 'auto', value: 'auto', text: '"auto"' }] },
  full: { summary: 'The whole lifecycle: requirements, UI/UX design, stack, architecture and data model, each reviewed and approved, then the plan', needs: [notAdvisory, designFirst] },
  enterprise: { summary: 'Each task needs its own approval, every design gate is asked, and a high-risk task gets a security approval gate', needs: [{ key: 'mode', ok: (v) => v === 'strict', value: 'strict', text: '"strict"' }, designFirst, { key: 'design.gates', ok: (v) => ALL_GATES.every((g) => v?.includes(g)), value: ALL_GATES, text: `to include ${ALL_GATES.join(', ')}` }] },
  // Team coordination shares claims through a Git remote. Turning it on is the user's explicit choice, so it is never set here.
  team: { summary: 'Several developers share one plan through team coordination', needs: [{ key: 'team.enabled', ok: (v) => v === true, value: null, text: 'on (turn it on yourself with "devpilot config set team.enabled true" and a team.developer name)' }] },
  audit: { summary: 'Analysis and planning only. No production code is changed and no builder is started', needs: [{ key: 'mode', ok: (v) => v === 'advisory', value: 'advisory', text: '"advisory"' }] },
  recovery: { summary: 'Checks the saved state, reconciles workers and shows what happened. Nothing new starts until the user resumes', needs: [] },
};
export const WORKFLOW_NAMES = Object.keys(WORKFLOWS);
/** The workflow whose settings apply. During recovery that is the one it returns to. */
export const activeWorkflow = (c) => (c.workflow === 'recovery' ? c.recoveryFrom ?? 'auto' : c.workflow ?? 'auto');

/** A workflow fills in what the configuration leaves open. A value set explicitly is kept, and a contradiction is reported. */
function workflowDefaults(raw) {
  const w = activeWorkflow(raw); if (!WORKFLOWS[w]) return raw;
  const out = clone(raw);
  for (const n of WORKFLOWS[w].needs) if (n.value !== null && valueAt(out, n.key) === undefined) putAt(out, n.key, clone(n.value));
  return out;
}

/**
 * The changes to the stored configuration that make `name` the workflow. Fails, saying why, when a workflow needs
 * something only the user can set. Returns the new raw configuration and what changed.
 */
export function withWorkflow(raw, name) {
  if (!WORKFLOWS[name]) fail('BAD_WORKFLOW', `"${name}" is not a workflow. Choose one of: ${WORKFLOW_NAMES.join(', ')}.`);
  const next = clone(raw); const changes = []; const before = normaliseConfig(raw);
  if (name === 'recovery') { if (before.workflow !== 'recovery') next.recoveryFrom = activeWorkflow(before); }
  else delete next.recoveryFrom;
  next.workflow = name;
  const effective = withDefaults(loadSchema('config'), next);
  for (const n of WORKFLOWS[name === 'recovery' ? next.recoveryFrom ?? 'auto' : name].needs) {
    const now = valueAt(effective, n.key); if (n.ok(now)) continue;
    if (n.value === null) fail('WORKFLOW_NEEDS', `The workflow "${name}" needs ${n.key} ${n.text}. Nothing was changed.`);
    putAt(next, n.key, clone(n.value)); changes.push({ key: n.key, from: now, to: n.value });
  }
  normaliseConfig(next);
  return { raw: next, changes };
}

// ---- models --------------------------------------------------------------------------------------------------------
// The model is a request. DevPilot names it to the coordinator, which passes it to Claude Code's Agent tool. Which
// model an agent really ran on is recorded only when Claude Code reports it.

const POLICY_KEYS = new Set(['policy', 'light', 'standard', 'strong']);
export const modelFor = (config, role) => (POLICY_KEYS.has(role) ? null : config.models[role] ?? null);
export const TIERS = ['light', 'standard', 'strong'];
const STRONG_STAGES = new Set(['architecture', 'data-model', 'architecture-review']);
const MIGRATION_OR_AUTH = /(?:^|\/)(?:migrations?|migrate)\/|\.sql$|auth|permission|login|password|credential/i;
/** Top-level folders a task's files are in. Files in the project's top folder do not count as a folder. */
export const topFolders = (files = []) => [...new Set(files.map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')).filter((f) => f.includes('/')).map((f) => f.split('/')[0]))].sort();

/**
 * The tier for one piece of work, with the reason. Facts: role (builder, reviewer, fixer, analyst), agent, stage,
 * risk, itemRole, files, attempts (failed tries so far), reviewMode, changed (files changed since the last review),
 * covers (review responsibilities), securitySensitive, summary (a status or report summary).
 */
export function riskTier(f) {
  const files = f.files ?? [];
  if (STRONG_STAGES.has(f.stage)) return { tier: 'strong', reason: `the ${f.stage} stage shapes all later work` };
  if (f.agent === 'security-reviewer') return { tier: 'strong', reason: 'security review' };
  if (f.role === 'reviewer' && (f.covers ?? []).includes('R3') && (f.securitySensitive || f.risk === 'high')) return { tier: 'strong', reason: 'security cycle (R3) of a high-risk or security-sensitive task' };
  if (f.role === 'fixer' && (f.attempts ?? 0) >= 2) return { tier: 'strong', reason: `${f.attempts} earlier attempts did not fix it` };
  if (f.risk === 'high') return { tier: 'strong', reason: 'the task is marked high risk' };
  if (['database', 'integration'].includes(f.itemRole) && files.some((x) => MIGRATION_OR_AUTH.test(x))) return { tier: 'strong', reason: `${f.itemRole} work that touches migrations or authentication` };
  // Tests and documents beside the code are not other modules.
  const tops = topFolders(files).filter((f) => !/^(?:tests?|__tests__|specs?|e2e|docs?)$/i.test(f)); if (tops.length >= 3) return { tier: 'strong', reason: `cross-module: the files span ${tops.length} top-level folders (${tops.slice(0, 4).join(', ')})` };
  if (f.role === 'builder' && (f.agent === 'documentation-writer' || f.itemRole === 'documentation') && f.risk !== 'high') return { tier: 'light', reason: 'documentation of normal risk' };
  if (f.role === 'reviewer' && f.reviewMode === 'confirm' && !(f.changed ?? 0)) return { tier: 'light', reason: 'confirmation review, nothing changed since the last review' };
  if (f.summary) return { tier: 'light', reason: 'a status or report summary' };
  return { tier: 'standard', reason: 'ordinary work of normal risk' };
}

/**
 * The model to request for a worker, or null when none is requested (manual policy without a role setting: Claude Code
 * then uses the agent's own setting or the session's model). A model named for the role or agent always wins.
 */
export function modelRequest(config, facts) {
  const key = [facts.agent, facts.role].find((k) => k && modelFor(config, k)); const own = key ? modelFor(config, key) : null;
  if (config.models.policy !== 'auto') return own ? { requested: own, tier: null, reason: `models.${key} is set` } : null;
  const { tier, reason } = riskTier(facts);
  if (own) return { requested: own, tier, reason: `models.${key} is set, which wins over the ${tier} tier (${reason})` };
  return { requested: config.models[tier], tier, reason };
}
/** The requested model of a worker record. Records of earlier versions hold the model as plain text. */
export const requestedModel = (m) => (typeof m === 'string' ? m : m?.requested ?? null);

/**
 * A suggested workflow with its reasons. A heuristic from facts about the project and the words of the goal: it is shown
 * as a recommendation and changes nothing. Facts: hasCode, codeFiles, interrupted (tasks), stale (workers), teamEnabled, goal.
 */
export function recommendWorkflow(f = {}) {
  const goal = String(f.goal ?? '').toLowerCase(); const words = goal.split(/\s+/).filter(Boolean).length; const has = (re) => re.test(goal);
  const code = f.hasCode ? `the folder has code (${f.codeFiles ?? 'some'} code files)` : 'the folder has no code yet';
  const said = (re) => `the goal says "${goal.match(re)[0]}"`;
  if (f.interrupted || f.stale) return { workflow: 'recovery', reasons: [`saved state shows unfinished work: ${f.interrupted ?? 0} interrupted task(s), ${f.stale ?? 0} worker(s) without recent activity`, 'check and reconcile it before anything new starts'] };
  const CHANGE = /\b(?:fix|add|build|implement|change|create|write|update|remove|refactor)\b/;
  const AUDIT = /\b(?:audit|assess(?:ment)?|review only|analy[sz]e|investigate|report on)\b/;
  if (goal && has(AUDIT) && !has(CHANGE)) return { workflow: 'audit', reasons: [said(AUDIT), 'no change is asked for, so no production code is touched'] };
  const STRICT = /\b(?:compliance|regulated|soc ?2|hipaa|pci(?:[- ]dss)?|iso ?27001|gdpr|enterprise|audited)\b/;
  if (has(STRICT)) return { workflow: 'enterprise', reasons: [said(STRICT), 'each task then needs its own approval and every design gate is asked'] };
  if (f.teamEnabled) return { workflow: 'team', reasons: ['team coordination is on for this project', 'claims and worker counts are shared with the other developers'] };
  const FIX = /\b(?:fix(?:es|ed)?|typos?|bugs?|hotfix|patch|broken|crash(?:es)?|regression|wrong)\b/;
  if (f.hasCode && has(FIX) && words <= 25) return { workflow: 'quick-fix', reasons: [said(FIX), `the goal is short (${words} words), so the scope looks small`, code] };
  const NEW = /\b(?:new (?:app|application|product|project|service|system|website|site|platform|tool)|from scratch|greenfield)\b/;
  if (!f.hasCode || has(NEW)) return { workflow: 'full', reasons: [f.hasCode ? said(NEW) : code, 'a new product goes through requirements, design, stack and architecture first'] };
  return { workflow: 'feature', reasons: [code, goal ? 'the goal adds or changes a capability' : 'no goal was given; a change to existing code is the usual case', 'the change is designed and approved before the plan'] };
}
