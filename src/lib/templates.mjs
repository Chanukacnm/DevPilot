// Workflow templates: a versioned description of how work is run (stages, artifacts, task types, roles, reviews, tests,
// gates, delivery and completion), validated against schemas/workflow-template.schema.json. The built-in templates are
// the fixed workflows of config.mjs and change nothing about them. A project's own templates are JSON files in
// .devpilot/templates; each starts from a built-in workflow and can only add to it. A template is applied with the
// engine's ordinary settings: there is one engine, and a template never runs anything itself.
import fs from 'node:fs';
import path from 'node:path';
import { clip, hashOf, nowIso, readJson, uniq } from './util.mjs';
import { loadSchema, validate, withDefaults } from './schema.mjs';
import { WORKFLOWS, configFile, normaliseConfig, putAt, saveConfig, valueAt, withWorkflow } from './config.mjs';
import { loadPolicies } from './policy.mjs';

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

/**
 * Problems with a template: its form, its own consistency, and the rules of the effective policy. A template can never
 * leave out a gate or review the policy requires, nor one its built-in workflow needs.
 */
export function checkTemplate(tpl, effective = {}) {
  const { builtIn, ...doc } = tpl ?? {}; const errors = validate(loadSchema('workflow-template'), doc); if (errors.length) return errors;
  const has = (g) => doc.gates.includes(g); const stage = (s) => doc.stages.includes(s);
  if (!has('scope')) errors.push('gates: must include scope. The plan and scope are always approved by the user');
  const base = WORKFLOWS[doc.extends].needs;
  if (base.some((n) => n.key === 'design.firstEnabled' && n.value === true) && !DESIGN_GATES.some(has)) errors.push(`gates: the workflow "${doc.extends}" needs design first, so at least one design gate (${DESIGN_GATES.join(', ')}) must stay`);
  if (doc.extends === 'enterprise') for (const g of [...DESIGN_GATES, 'task', 'security']) if (!has(g)) errors.push(`gates: the workflow "enterprise" asks ${g}; a template based on it cannot leave it out`);
  if (has('security') && doc.extends !== 'enterprise') errors.push('gates: the security gate of high-risk tasks comes with the "enterprise" workflow. Use "extends": "enterprise"');
  for (const g of DESIGN_GATES) if (has(g) && !stage(g)) errors.push(`stages: the ${g} gate needs the ${g} stage`);
  if (stage('build') && (!stage('review') || !stage('test'))) errors.push('stages: built work is always reviewed and tested, so review and test must stay');
  if (doc.extends !== 'audit' && !doc.completion.includes('verified')) errors.push('completion: a task is complete only when it is verified, so verified must stay');
  if (doc.extends === 'audit' && stage('build')) errors.push('stages: the "audit" workflow changes no code, so it has no build stage');
  // The policy.
  const p = (k) => valueAt(effective, k);
  for (const g of p('approvals.designGates') ?? []) if (!has(g)) errors.push(`gates: the policy requires the ${g} gate (policy.approvals.designGates)`);
  if (p('approvals.everyTask') && !has('task')) errors.push('gates: the policy requires an approval of every task (policy.approvals.everyTask), so the task gate must stay');
  if (p('approvals.highRiskSecurityApproval') && !has('security')) errors.push('gates: the policy requires the security gate of high-risk tasks (policy.approvals.highRiskSecurityApproval)');
  if (p('review.minCycles') && doc.reviews?.cycles !== undefined && doc.reviews.cycles < p('review.minCycles')) errors.push(`reviews.cycles: ${doc.reviews.cycles} is fewer than the ${p('review.minCycles')} the policy requires (policy.review.minCycles)`);
  if (p('tests.deliveryScope') === 'all' && doc.tests?.deliveryScope === 'affected') errors.push('tests.deliveryScope: the policy requires every check before delivery (policy.tests.deliveryScope)');
  if (p('delivery.draft') && doc.delivery?.draft === false) errors.push('delivery.draft: the policy requires draft pull requests (policy.delivery.draft)');
  const modes = p('agents.modes'); if (modes && has('task') && !modes.includes('strict')) errors.push('gates: the task gate needs the strict mode, which the policy does not allow (policy.agents.modes)');
  return errors;
}

/** Roles the template expects that the policy gives nobody. Shown as notes: they do not stop the template. */
export const templateNotes = (tpl, effective = {}) => (tpl.roles ?? []).filter((r) => !(valueAt(effective, `approvals.people.${r}`) ?? []).length).map((r) => `roles: nobody holds ${r} in the policy (approvals.people.${r})`);

/** The project's own templates, each with its problems. A template with problems is listed but never applied. */
export function projectTemplates(root, effective = {}, { extra = [] } = {}) {
  const dir = templatesDir(root); const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => ({ file: path.join(dir, f), source: `.devpilot/templates/${f}` })) : [];
  const builtIns = builtInTemplates(); const out = {};
  for (const { file, source } of [...files, ...extra].slice(0, MAX_TEMPLATES)) {
    let tpl = null; const errors = [];
    try { tpl = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { errors.push(`cannot be read as JSON (${clip(e.message, 160)})`); }
    if (tpl) { delete tpl.builtIn; errors.push(...checkTemplate(tpl, effective)); }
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
  return { builtIn, project: Object.values(projectTemplates(ctx.root, effective, { extra })), effective };
}

/** Sets a setting only where it is not already that value, so a template that changes nothing writes nothing. */
const putChanged = (raw, key, value, changes) => { const now = valueAt(withDefaults(loadSchema('config'), raw), key); if (JSON.stringify(now) === JSON.stringify(value)) return; putAt(raw, key, value); changes.push({ key, from: now, to: value }); };

/**
 * The configuration with a template applied: first its built-in workflow, then what the template adds. Validated like
 * every other change; fails with the template's problems, and nothing is changed.
 */
export function applyTemplate(raw, tpl, effective = {}) {
  const errors = checkTemplate(tpl, effective); if (errors.length) return { errors };
  const base = withWorkflow(raw, tpl.extends); const next = base.raw; const changes = [...base.changes];
  const design = DESIGN_GATES.filter((g) => tpl.gates.includes(g));
  if (design.length) { putChanged(next, 'design.firstEnabled', true, changes); putChanged(next, 'design.gates', design, changes); }
  if (tpl.gates.includes('task')) putChanged(next, 'mode', 'strict', changes);
  if (tpl.reviews?.cycles !== undefined) putChanged(next, 'review.cycles', tpl.reviews.cycles, changes);
  if (tpl.tests?.deliveryScope) putChanged(next, 'tests.deliveryScope', tpl.tests.deliveryScope, changes);
  if (tpl.delivery?.draft !== undefined) putChanged(next, 'delivery.draft', tpl.delivery.draft, changes);
  normaliseConfig(next);
  return { raw: next, changes, errors: [] };
}

/** Applies a template by name to the project, records it in the journal and returns what changed. */
export function useTemplate(ctx, name, { env = process.env, extra = [] } = {}) {
  const all = listTemplates(ctx, { env, extra }); const hit = all.builtIn.find((t) => t.name === name) ?? all.project.find((t) => t.name === name);
  if (!hit) return { errors: [`There is no template "${name}". See: devpilot template list`] };
  if (hit.errors.length) return { errors: hit.errors };
  const r = applyTemplate(readJson(configFile(ctx.root)), hit.template, all.effective); if (r.errors.length) return r;
  saveConfig(ctx.root, r.raw);
  ctx.store.transact((d, emit) => { d.meta.template = { name, source: hit.source, revision: hit.template.revision ?? null, hash: hit.hash, at: nowIso(ctx.now()) }; emit('config.changed', { summary: `The template ${name} (${hit.source}) is applied${r.changes.length ? `: ${uniq(r.changes.map((c) => c.key)).join(', ')}` : ', which changed no setting'}` }); });
  return { ...r, template: hit };
}

export function templateText(all) {
  const line = (t) => `${t.name.padEnd(16)} ${t.source === 'built-in' ? '' : `[${t.source}] `}${t.errors.length ? 'CANNOT BE USED' : clip(t.template?.summary ?? '', 120)}${t.errors.map((e) => `\n    - ${e}`).join('')}${t.notes.map((n) => `\n    note: ${n}`).join('')}`;
  return [`Built-in:`, ...all.builtIn.map(line), '', all.project.length ? 'This project:' : 'This project has no templates of its own (.devpilot/templates/*.json).', ...all.project.map(line)].join('\n');
}
