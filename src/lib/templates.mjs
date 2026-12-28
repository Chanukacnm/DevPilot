// Workflow templates: a versioned description of how work is run (stages, artifacts, task types, roles, reviews, tests,
// gates, delivery and completion), validated against schemas/workflow-template.schema.json. The built-in templates are
// the fixed workflows of config.mjs and change nothing about them. A project's own templates are JSON files in
// .devpilot/templates; each starts from a built-in workflow and can only add to it: it never lowers a setting the
// workflow and the project's settings give. A template is applied with the engine's ordinary settings: there is one
// engine, and a template never runs anything itself. Applying a built-in template is exactly "devpilot mode set <name>":
// both go through checkWorkflow and switchWorkflow below.
import fs from 'node:fs';
import path from 'node:path';
import { clip, fail, hashOf, nowIso, readJson, uniq } from './util.mjs';
import { loadSchema, validate, withDefaults } from './schema.mjs';
import { WORKFLOWS, configFile, normaliseConfig, putAt, saveConfig, valueAt, withWorkflow } from './config.mjs';
import { loadPolicies } from './policy.mjs';
import { afterPlanning, workflowStages } from './bootstrap.mjs';
import { createContext } from './context.mjs';

export const templatesDir = (root) => path.join(root, '.devpilot', 'templates');
const DESIGN_GATES = ['requirements', 'design', 'architecture'];
const ALL_STAGES = ['requirements', 'design', 'stack', 'architecture', 'data-model', 'plan', 'build', 'review', 'test', 'delivery'];
const BUILD = ['plan', 'build', 'review', 'test', 'delivery'];
const MAX_TEMPLATES = 50;

/** The built-in templates: one for each fixed workflow except recovery, which is a pause, not a way of working. */
export function builtInTemplates() {
  const t = (name, stages, gates, extra = {}) => ({ version: 1, name, summary: WORKFLOWS[name].summary, extends: name, stages, artifacts: [], taskTypes: [], roles: [], gates, completion: name === 'audit' ? ['verified'] : ['verified', 'committed'], builtIn: true, ...extra });
  return Object.fromEntries([
    t('auto', ALL_STAGES, ['scope']),
    t('quick-fix', BUILD, ['scope']),
    t('feature', ['requirements', 'design', 'architecture', ...BUILD], [...DESIGN_GATES, 'scope'], { artifacts: ['requirements', 'ui-design', 'plan'] }),
    t('full', ALL_STAGES, [...DESIGN_GATES, 'scope'], { artifacts: ['requirements', 'ui-design', 'architecture', 'data-model', 'api-contract', 'plan'] }),
    t('enterprise', ALL_STAGES, [...DESIGN_GATES, 'scope', 'task', 'security'], { artifacts: ['requirements', 'ui-design', 'architecture', 'data-model', 'api-contract', 'plan'] }),
    t('team', ALL_STAGES, ['scope']),
    t('audit', ['requirements', 'plan'], ['scope'], { artifacts: ['requirements', 'plan', 'report'] }),
  ].map((x) => [x.name, x]));
}

/** The settings a template sets on top of its workflow, as [key, value] pairs. applyTemplate and checkTemplate share it. */
function settingsOf(doc) {
  const gates = Array.isArray(doc.gates) ? doc.gates : []; const out = [];
  const design = DESIGN_GATES.filter((g) => gates.includes(g));
  if (design.length) out.push(['design.firstEnabled', true], ['design.gates', design]);
  if (gates.includes('task')) out.push(['mode', 'strict']);
  if (doc.reviews?.cycles !== undefined) out.push(['review.minReviews', doc.reviews.cycles]);
  if (doc.tests?.deliveryScope) out.push(['tests.deliveryScope', doc.tests.deliveryScope]);
  if (doc.delivery?.draft !== undefined) out.push(['delivery.draft', doc.delivery.draft]);
  return out;
}

/**
 * The settings a template starts from: the project's configuration with its workflow applied, as "mode set" would give.
 * Throws when the workflow cannot be used here (the team workflow without team coordination).
 */
export const baseConfig = (raw, name) => normaliseConfig(withWorkflow(raw, name).raw);

/** A setting of the template that is lower than the one it starts from, as a sentence, or null. */
function lowered(key, value, base, name) {
  const now = (k) => `${JSON.stringify(valueAt(base, k))} (${k}) with the workflow "${name}". A template can only add to its workflow`;
  if (key === 'review.minReviews' && value < base.review.minReviews) return `reviews.cycles: ${value} is fewer than this project's ${now('review.minReviews')}`;
  if (key === 'tests.deliveryScope' && value === 'affected' && base.tests.deliveryScope === 'all') return `tests.deliveryScope: "affected" runs fewer checks before delivery than this project's ${now('tests.deliveryScope')}`;
  if (key === 'delivery.draft' && value === false && base.delivery.draft === true) return `delivery.draft: false drops the draft pull requests of this project's ${now('delivery.draft')}`;
  if (key === 'design.gates' && base.design.firstEnabled) { const gone = base.design.gates.filter((g) => !value.includes(g)); if (gone.length) return `gates: leaves out the ${gone.join(' and ')} gate${gone.length > 1 ? 's' : ''} of this project's ${now('design.gates')}`; }
  return null;
}

/**
 * Problems with a template: its form, its own consistency, the needs of its workflow, the settings it starts from
 * (`base`, from baseConfig) and the rules of the effective policy. A template can never leave out a gate or review the
 * policy requires, nor one its built-in workflow needs, and never lowers a setting of `base`. Every reason is given:
 * the checks go on after a problem of form wherever the fields they read are usable.
 */
export function checkTemplate(tpl, effective = {}, { base = null } = {}) {
  const { builtIn, ...doc } = tpl ?? {}; const errors = validate(loadSchema('workflow-template'), doc);
  const gates = Array.isArray(doc.gates) ? doc.gates : null; const stages = Array.isArray(doc.stages) ? doc.stages : null; const workflow = WORKFLOWS[doc.extends] && doc.extends !== 'recovery' ? doc.extends : null;
  const has = (g) => !!gates?.includes(g); const stage = (s) => !!stages?.includes(s);
  if (gates && !has('scope')) errors.push('gates: must include scope. The plan and scope are always approved by the user');
  const needs = workflow ? WORKFLOWS[workflow].needs : [];
  if (gates && needs.some((n) => n.key === 'design.firstEnabled' && n.value === true) && !DESIGN_GATES.some(has)) errors.push(`gates: the workflow "${doc.extends}" needs design first, so at least one design gate (${DESIGN_GATES.join(', ')}) must stay`);
  if (gates && doc.extends === 'enterprise') for (const g of [...DESIGN_GATES, 'task', 'security']) if (!has(g)) errors.push(`gates: the workflow "enterprise" asks ${g}; a template based on it cannot leave it out`);
  if (has('security') && doc.extends !== 'enterprise') errors.push('gates: the security gate of high-risk tasks comes with the "enterprise" workflow. Use "extends": "enterprise"');
  if (stages) for (const g of DESIGN_GATES) if (has(g) && !stage(g)) errors.push(`stages: the ${g} gate needs the ${g} stage`);
  if (stage('build') && (!stage('review') || !stage('test'))) errors.push('stages: built work is always reviewed and tested, so review and test must stay');
  if (Array.isArray(doc.completion) && doc.extends !== 'audit' && !doc.completion.includes('verified')) errors.push('completion: a task is complete only when it is verified, so verified must stay');
  if (doc.extends === 'audit' && stage('build')) errors.push('stages: the "audit" workflow changes no code, so it has no build stage');
  // What the template sets must keep what its workflow needs, and must not lower what the project starts from.
  const sets = settingsOf(doc).filter(([k, v]) => (k === 'review.minReviews' ? Number.isInteger(v) : k === 'delivery.draft' ? typeof v === 'boolean' : true));
  for (const [k, v] of sets) for (const n of needs) if (n.key === k && !n.ok(v)) errors.push(`${k}: the workflow "${doc.extends}" needs ${k} ${n.text}, and this template would set ${JSON.stringify(v)}`);
  if (base && workflow) for (const [k, v] of sets) { const why = lowered(k, v, base, doc.extends); if (why) errors.push(why); }
  // The policy.
  const p = (k) => valueAt(effective, k);
  for (const g of p('approvals.designGates') ?? []) if (!has(g)) errors.push(`gates: the policy requires the ${g} gate (policy.approvals.designGates)`);
  if (p('approvals.everyTask') && !has('task')) errors.push('gates: the policy requires an approval of every task (policy.approvals.everyTask), so the task gate must stay');
  if (p('approvals.highRiskSecurityApproval') && !has('security')) errors.push('gates: the policy requires the security gate of high-risk tasks (policy.approvals.highRiskSecurityApproval)');
  if (p('review.minCycles') && Number.isInteger(doc.reviews?.cycles) && doc.reviews.cycles < p('review.minCycles')) errors.push(`reviews.cycles: ${doc.reviews.cycles} is fewer than the ${p('review.minCycles')} the policy requires (policy.review.minCycles)`);
  if (p('tests.deliveryScope') === 'all' && doc.tests?.deliveryScope === 'affected') errors.push('tests.deliveryScope: the policy requires every check before delivery (policy.tests.deliveryScope)');
  if (p('delivery.draft') && doc.delivery?.draft === false) errors.push('delivery.draft: the policy requires draft pull requests (policy.delivery.draft)');
  const modes = p('agents.modes'); if (modes && has('task') && !modes.includes('strict')) errors.push('gates: the task gate needs the strict mode, which the policy does not allow (policy.agents.modes)');
  return errors;
}

/** Roles the template expects that the policy gives nobody. Shown as notes: they do not stop the template. */
export const templateNotes = (tpl, effective = {}) => (tpl.roles ?? []).filter((r) => !(valueAt(effective, `approvals.people.${r}`) ?? []).length).map((r) => `roles: nobody holds ${r} in the policy (approvals.people.${r})`);

/**
 * The project's own templates, each with its problems. A template with problems is listed but never applied. `raw` is the
 * stored configuration, from which each template's starting settings are taken.
 */
export function projectTemplates(root, effective = {}, { extra = [], raw = null } = {}) {
  const dir = templatesDir(root); const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => ({ file: path.join(dir, f), source: `.devpilot/templates/${f}` })) : [];
  const builtIns = builtInTemplates(); const out = {};
  for (const { file, source } of [...files, ...extra].slice(0, MAX_TEMPLATES)) {
    let tpl = null; const errors = [];
    try { tpl = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { errors.push(`cannot be read as JSON (${clip(e.message, 160)})`); }
    if (tpl) {
      delete tpl.builtIn; let base = null;
      if (raw && WORKFLOWS[tpl.extends] && tpl.extends !== 'recovery') { try { base = baseConfig(raw, tpl.extends); } catch (e) { errors.push(`extends: ${e.message}`); } }
      errors.push(...checkTemplate(tpl, effective, { base }));
    }
    const name = typeof tpl?.name === 'string' ? tpl.name : path.basename(file, '.json');
    if (builtIns[name]) errors.push(`name: "${name}" is a built-in template. Choose another name`);
    if (out[name]) errors.push(`name: "${name}" is defined twice (${out[name].source})`);
    out[out[name] ? `${name} (${source})` : name] = { name, source, template: tpl, errors, notes: tpl && !errors.length ? templateNotes(tpl, effective) : [], hash: tpl ? hashOf(tpl) : null };
  }
  return out;
}

/** Every template: the built-in ones and the project's, with the policy that applies. */
export function listTemplates(ctx, { env = process.env, extra = [] } = {}) {
  const effective = loadPolicies({ config: ctx.config, env }).effective;
  const builtIn = Object.values(builtInTemplates()).map((t) => ({ name: t.name, source: 'built-in', template: t, errors: checkTemplate(t, {}), notes: [], hash: hashOf(t) }));
  return { builtIn, project: Object.values(projectTemplates(ctx.root, effective, { extra, raw: readJson(configFile(ctx.root)) })), effective };
}

/** Sets a setting only where it is not already that value, so a template that changes nothing writes nothing. */
const putChanged = (raw, key, value, changes) => { const now = valueAt(withDefaults(loadSchema('config'), raw), key); if (JSON.stringify(now) === JSON.stringify(value)) return; putAt(raw, key, value); changes.push({ key, from: now, to: value }); };

/**
 * The configuration with a template applied: first its built-in workflow, exactly as "mode set" changes it, then what a
 * project template adds. A built-in template adds nothing. Validated like every other change; fails with the template's
 * problems, and nothing is changed. The change of the workflow itself is one of the changes.
 */
export function applyTemplate(raw, tpl, effective = {}) {
  let start; try { start = baseConfig(raw, tpl?.extends); } catch (e) { return { errors: [...(tpl?.builtIn ? [] : checkTemplate(tpl, effective)), `extends: ${e.message}`] }; }
  const errors = checkTemplate(tpl, effective, { base: tpl.builtIn ? null : start }); if (errors.length) return { errors };
  const was = normaliseConfig(raw).workflow ?? 'auto';
  const base = withWorkflow(raw, tpl.extends); const next = base.raw; const changes = [...(was !== tpl.extends ? [{ key: 'workflow', from: was, to: tpl.extends }] : []), ...base.changes];
  if (!tpl.builtIn) for (const [k, v] of settingsOf(tpl)) putChanged(next, k, v, changes);
  normaliseConfig(next);
  return { raw: next, changes, errors: [] };
}

/**
 * What "mode set" checks before it changes the workflow: the team workflow shares claims through a Git remote, so it
 * needs that remote. Fails, and nothing is changed, when it is missing.
 */
export function checkWorkflow(ctx, name) {
  if (name === 'team' && ctx.git.try(['remote', 'get-url', ctx.config.team.remote]) === null) fail('WORKFLOW_NEEDS', `The workflow "team" needs the Git remote "${ctx.config.team.remote}" (team.remote), which this repository does not have. Nothing was changed.`);
}

/**
 * Saves a configuration whose workflow may have changed and does what follows, as "mode set" does: the journal entry,
 * the planning stages (set again while planning has not begun) and the scope approval once planning is complete. `also`
 * changes the state in the same transaction. Returns the new context, whether the stages follow the workflow, and the
 * sentence that says so.
 */
export function switchWorkflow(ctx, raw, summary, also = () => {}) {
  saveConfig(ctx.root, raw); const c = createContext(ctx.root, { session: ctx.session, now: ctx.now }); let restaged = false;
  c.store.transact((d, emit) => { emit('config.changed', { summary }); also(d, emit); restaged = workflowStages(c, d, emit); afterPlanning(c, d, emit); });
  return { ctx: c, restaged, note: restaged ? 'The planning stages follow it.' : Object.keys(c.state.stages).length ? 'Planning had begun, so its stages stay. "devpilot plan again" plans with the new workflow.' : '' };
}

/**
 * Applies a template by name to the project, records it in the journal and returns what changed. It makes the same
 * check as "mode set" first and does what "mode set" does afterwards; `note` says what happened to the planning stages.
 */
export function useTemplate(ctx, name, { env = process.env, extra = [] } = {}) {
  const all = listTemplates(ctx, { env, extra }); const hit = all.builtIn.find((t) => t.name === name) ?? all.project.find((t) => t.name === name);
  if (!hit) return { errors: [`There is no template "${name}". See: devpilot template list`] };
  if (hit.errors.length) return { errors: hit.errors };
  const r = applyTemplate(readJson(configFile(ctx.root)), hit.template, all.effective); if (r.errors.length) return r;
  checkWorkflow(ctx, hit.template.extends);
  const said = `The template ${name} (${hit.source}) is applied${r.changes.length ? `: ${uniq(r.changes.map((c) => c.key)).join(', ')}` : ', which changed no setting'}`;
  const done = switchWorkflow(ctx, r.raw, said, (d) => { d.meta.template = { name, source: hit.source, revision: hit.template.revision ?? null, hash: hit.hash, at: nowIso(ctx.now()) }; });
  return { ...r, template: hit, restaged: done.restaged, note: done.note };
}

export function templateText(all) {
  const line = (t) => `${t.name.padEnd(16)} ${t.source === 'built-in' ? '' : `[${t.source}] `}${t.errors.length ? 'CANNOT BE USED' : clip(t.template?.summary ?? '', 120)}${t.errors.map((e) => `\n    - ${e}`).join('')}${t.notes.map((n) => `\n    note: ${n}`).join('')}`;
  return [`Built-in:`, ...all.builtIn.map(line), '', all.project.length ? 'This project:' : 'This project has no templates of its own (.devpilot/templates/*.json).', ...all.project.map(line)].join('\n');
}
