#!/usr/bin/env node
// The devpilot command. Skills and agents call it; people can use it too. It has no way to approve anything: approvals
// come only from what the user types or chooses in Claude Code.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DevPilotError, clip, fail, hashOf, insideRoot, nowIso, readJson, redact, redactDeep, writeJson } from '../src/lib/util.mjs';
import { CHANGED, FOREIGN, claimCoordinator, copyOf, createContext, findRoot, foreignState, markPlace, projectRoot, releaseCoordinator, settingsMissing } from '../src/lib/context.mjs';
import { acceptPlan, afterPlanning, initProject, noteChangedRequirements, replan, retryStage, skipStages, workflowStages } from '../src/lib/bootstrap.mjs';
import { activate, deactivate, inspectPlugins, requestRestrictionRelease, restrict, unrestrict } from '../src/lib/activation.mjs';
import { advance, reconcile, run, saveCheckpoint, setRun } from '../src/lib/engine.mjs';
import { addBlocker, addDecision, addGuidance, analyseBlocker, blockedBy, blockerView, decisionViews, openBlockers, requestGate, requestGateRemoval, resolveBlocker } from '../src/lib/blockers.mjs';
import { briefing, waitingFor } from '../src/lib/continuation.mjs';
import { finalReport, metrics, overview, progress, statusText } from '../src/lib/report.mjs';
import { WORKFLOWS, WORKFLOW_NAMES, configFile, normaliseConfig, recommendWorkflow, requestedModel, saveConfig, withWorkflow } from '../src/lib/config.mjs';
import { detectProject } from '../src/lib/detect.mjs';
import { Git } from '../src/lib/git.mjs';
import { ancestors, leaves } from '../src/lib/plan.mjs';
import { phases } from '../src/lib/lifecycle.mjs';
import { checkAmend, finishMerge, retryRoute } from '../src/lib/delivery.mjs';
import { requestDeliveryConfig } from '../src/lib/delivery-config.mjs';
import { askBranchApproval, branchText, branchView, guardOf, requestIsolation, requestAdoption } from '../src/lib/branch-policy.mjs';
import { reaskApproval, requestApproval, withdrawApproval } from '../src/lib/approvals.mjs';
import { exportCapability, rollback, runScript, unpublish } from '../src/lib/capabilities.mjs';
import { coverage, importSource } from '../src/lib/registry.mjs';
import { handOff, syncTeam } from '../src/lib/team.mjs';
import { scanRepository } from '../src/lib/identity.mjs';
import { askToAcceptRisk, findingsOf, reviewsOf } from '../src/lib/review.mjs';
import { askToAcceptStageFindings, carryStageFindings, resolveStageFinding, stageFinding, stageFindings, stageFindingsText, stageFindingsView } from '../src/lib/stage-findings.mjs';
import { GIT_BUSY, fileLocks, guidanceOutcome, reassignFiles } from '../src/lib/workers.mjs';
import { writeDocuments } from '../src/lib/documents.mjs';
import { exportProfile, loadProfile, shippedProfiles } from '../src/lib/profiles.mjs';
import { doctor } from '../src/lib/doctor.mjs';
import { exportAudit, verifyChain, verifyText } from '../src/lib/audit.mjs';
import { auditDependencies, auditText, checkLicences, inventory, licencePolicy, licenceReport, writeSbom } from '../src/lib/supply.mjs';
import { askToAcceptPolicy, checkPolicy, loadPolicies, policyText, violationText } from '../src/lib/policy.mjs';
import { SCAN_KINDS, askToAcceptSecurityRisk, assignFinding, defaultScanKinds, runScans, securityGate, securityText } from '../src/lib/security.mjs';
import { generatePipelines, pipelineText, writePipelines } from '../src/lib/cicd.mjs';
import { ciText, ciView } from '../src/lib/ci-failures.mjs';
import { checkDeployment, phaseText, readinessText, requestDeploymentApproval } from '../src/lib/readiness.mjs';
import { contractDrift, contractText } from '../src/lib/contract.mjs';
import { PARTS, crossLayer, crossLayerExit, crossLayerText } from '../src/lib/cross-layer.mjs';
import { requestBreakingApproval } from '../src/lib/api-changes.mjs';
import { dependencyGraph, graphData, graphText, impactOf, impactText, traceOf, traceText } from '../src/lib/graph.mjs';
import { knowledgeText, readKnowledge, refreshKnowledge } from '../src/lib/knowledge.mjs';
import { authorizeMigration, checkMigrations, checkText, listMigrations, migrationsListText, verifyMigrations, migrationRunText } from '../src/lib/migrations.mjs';
import { devEnvText, planDevEnv, writeDevEnv } from '../src/lib/devenv.mjs';
import { isRequirement, journalImpact, requirementImpact, requirementImpactText } from '../src/lib/change-impact.mjs';
import { migrateConfig, migrationText } from '../src/lib/migrate.mjs';
import { checkWorkflow, listTemplates, switchWorkflow, templateText, useTemplate } from '../src/lib/templates.mjs';
import { disableChanged, disableExtension, enableExtension, extensionText, listExtensions, runExtension, templateFiles } from '../src/lib/extensions.mjs';

const [, , command = 'help', ...rest] = process.argv;
const flags = {}; const words = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === '--') { flags._ = rest.slice(i + 1); break; }
  if (!a.startsWith('--')) { words.push(a); continue; }
  const eq = a.indexOf('='); const k = a.slice(2, eq < 0 ? undefined : eq);
  const v = eq >= 0 ? a.slice(eq + 1) : rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? rest[++i] : true;
  flags[k] = k in flags ? [flags[k], v].flat() : v;
}
const many = (v) => [v ?? []].flat().filter((x) => x !== true);
const str = (v) => (v === true || v === undefined ? '' : String([v].flat().at(-1)));
const write = (s) => process.stdout.write(`${s}\n`);
const print = (s) => write(redact(s));
const json = (v) => write(JSON.stringify(redactDeep(v), null, 2));
const show = (v, text) => (flags.json ? json(v) : print(text));
const project = () => { const orphan = projectRoot(process.cwd()); if (orphan?.noSettings) fail('SETTINGS_MISSING', settingsMissing(orphan.root)); const root = findRoot(process.env.CLAUDE_PROJECT_DIR && !findRoot(process.cwd()) ? process.env.CLAUDE_PROJECT_DIR : process.cwd()); if (!root) fail('NOT_INITIALISED', 'This project is not set up for DevPilot yet. Run /devpilot:start or /devpilot:init.'); const ctx = createContext(root); if (!ctx.store.exists) fail('NOT_INITIALISED', 'This folder has settings but is not set up on this computer yet. Run /devpilot:start or /devpilot:init.'); const copy = copyOf(ctx); if (copy === 'changed') fail('COPY_CHANGED', CHANGED); if (copy !== 'own') fail('FOREIGN_STATE', FOREIGN); markPlace(ctx); return ctx; };
/** Active by itself only the first time. What the user turned off stays off until they turn it on. */
const ensureActive = (ctx) => { const a = ctx.state.meta.activation; if (a?.status === 'INACTIVE') fail('INACTIVE', 'DevPilot was turned off for this project. The user can turn it on with /devpilot:activate.'); if (a?.status !== 'ACTIVE') activate(ctx); };
const need = (v, what) => v || fail('USAGE', `${what} is missing. See: devpilot help`);
/** The value of a flag that needs one. Given without a value (or empty), it is a usage error with the command's syntax. */
const valueOf = (name, syntax) => { if (!(name in flags)) return ''; const v = str(flags[name]); if (!v.trim() || many(flags[name]).length !== [flags[name]].flat().length) fail('USAGE', `--${name} needs a value. Use: ${syntax}`); return v; };
const item = (d, id) => d.items[id] ?? fail('UNKNOWN_TASK', `There is no task ${id}.`);
/** The tasks that really get built under a story or epic, or the task itself. */
const below = (d, i) => leaves(d.items).filter((l) => ancestors(d.items, l).some((n) => n.id === i.id));

/**
 * One decision of the register: its ID (the approval ID it is answered with), its state, the question, what each option
 * leads to, who decides, who decided and how, and where each affected task is. The earlier ID is the D-n older versions showed.
 */
function decisionText(q) {
  const lines = [`${q.id} [${q.state}] ${q.question}`, ...(q.aliases?.length ? [`  Earlier ID: ${q.aliases.join(', ')}`] : []), ...(q.supersedes ? [`  Replaces: ${q.supersedes}`] : []), ...(q.supersededBy ? [`  Replaced by: ${q.supersededBy}`] : []), `  Who may decide: ${q.authority}`];
  for (const c of q.consequences) lines.push(`  If ${c.option}: ${c.consequence || 'consequences not described'}`);
  lines.push(`  Recommended: ${q.recommended}${q.reason ? `. ${q.reason}` : ''}`, `  Risks: ${q.risks.join('; ') || 'none named'}`);
  lines.push(q.state === 'pending' ? `  Answer with: approve ${q.id}   or: approve ${q.id} <your own answer>` : `  Answer: ${q.answer ?? 'none'} (${q.provenance.text})`);
  if (q.state === 'active') lines.push(`  To change it: devpilot decision add --supersedes ${q.id} --recommended "<the new answer>"`);
  for (const a of q.affected) lines.push(a.missing ? `  ${a.item}: no longer in the plan` : `  ${a.item}: implementation ${a.implementation}, verification ${a.verification}, delivery ${a.delivery}${a.gate ? `, gate ${a.gate}` : ''}`);
  return lines.join('\n');
}

function nextText(ctx, r) {
  const out = [];
  if (r.run.state !== 'running') out.push(`Work is ${r.run.state}. Nothing new is started until the user resumes it.`);
  if (r.started.length) {
    out.push(`START THESE ${r.started.length} AGENT(S) NOW, all in one message, in the background. Use exactly this type for each, and as the prompt exactly the text between <prompt> and </prompt>.`);
    for (const w of r.started) out.push(`--- ${w.id}: ${w.item ?? w.stage}${w.cycle ? `, review ${w.cycle} (${w.mode})` : ''}\nsubagent_type: devpilot:${w.agent}${requestedModel(w.model) ? `\nmodel: ${requestedModel(w.model)}${w.model?.tier ? `\nwhy this model: ${w.model.tier} tier, ${w.model.reason}` : ''}` : ''}\n<prompt>\n${w.prompt}\n</prompt>`);
  }
  if (r.runner) out.push('START THE RUNNER: run "devpilot run" with Bash in the background (run_in_background). It tests, verifies, commits and delivers, and ends when you are needed and no agent works. Start it once: it is starting even before "devpilot status" shows it.');
  const fresh = r.unseen ? r.approvals.filter((a) => r.unseen.includes(a.id)) : r.approvals; const shown = r.approvals.filter((a) => !fresh.includes(a));
  if (shown.length) out.push(`STILL WAITING FOR THE USER, shown before (do not show or ask again): ${shown.map((a) => `${a.id} (${a.title})`).join('; ')}`);
  if (fresh.length) out.push(`THE USER HAS TO ANSWER. Show this and how to answer, then do not ask again:\n${fresh.map((a) => `${a.id}: ${a.title}\n${a.details.map((x) => `  - ${x}`).join('\n')}\n  Answer: approve ${a.id}   or: reject ${a.id}`).join('\n')}`);
  if (r.blockers.length) out.push(`BLOCKERS (other work goes on):\n${r.blockers.map((b) => `${b.id}${b.item ? ` ${b.item}` : ''}: ${b.title}${b.recommended ? `\n  Recommended: ${b.recommended}` : ''}`).join('\n')}`);
  const p = progress(ctx);
  if (!r.started.length && !r.runner) out.push(p.finished ? 'ALL APPROVED WORK IS FINISHED. Run "devpilot report" and tell the user the result.' : r.skipped?.some((s) => s.why === GIT_BUSY) ? 'Git work of DevPilot is running (a commit or fetch), so the next agents start after it. You can end the turn: the runner or a finished agent wakes you.' : `Nothing to start now. Waiting for: ${waitingFor(ctx)}. You can end the turn: a finished agent or the runner wakes you.`);
  if (p.total) out.push(`Progress: ${p.verified} of ${p.total} tasks verified. Workers: ${r.capacity.active} of ${r.capacity.limit}.`);
  return out.join('\n\n');
}

const commands = {
  async init() {
    const root = path.resolve(str(flags.root) || process.cwd()); let idea = flags['idea-file'] ? fs.readFileSync(path.resolve(str(flags['idea-file'])), 'utf8') : str(flags.idea) || words.join(' ');
    if (!idea && flags['idea-stdin']) idea = fs.readFileSync(0, 'utf8');
    const workflow = str(flags.workflow); if (workflow === 'recovery') fail('USAGE', 'A new setup has nothing to recover. Choose another workflow, or use: devpilot mode set recovery');
    const settings = workflow ? (({ schema, ...x }) => x)(withWorkflow({ schema: 1 }, workflow).raw) : {};
    // SS-13, SS-14: a session does not set up a project below another one, however the command is written; the user's own terminal can.
    const above = process.env.CLAUDE_CODE_SESSION_ID ? projectRoot(path.dirname(root)) : null; if (above && createContext(above.root).store.exists && !createContext(root).store.exists) fail('NESTED_INIT', `This folder is inside the DevPilot project in ${above.root}. A project of its own is not set up here from a session, because it would stand outside that project's restrictions: the user runs "devpilot init" in their own terminal.`);
    const r = initProject(root, { name: str(flags.name), idea, type: str(flags.type) || null, requirements: many(flags.requirements), instructions: many(flags.instructions), mode: str(flags.mode) || null, compact: !!flags.compact, profile: flags.profile ? loadProfile(str(flags.profile)) : null, design: !flags['no-design'], settings });
    const ctx = createContext(root); const a = activate(ctx, { disable: many(flags.disable) });
    claimCoordinator(ctx, {});
    show({ ...r, activation: a }, `${r.fresh ? 'Set up' : 'Already set up'}: ${r.config.project.name} (${r.config.project.type})\nWorkflow: ${r.config.workflow}${workflow && !r.fresh && workflow !== r.config.workflow ? ` (unchanged: the project was set up already. Change it with: devpilot mode set ${workflow})` : ''}\nFound: ${r.detected.codeFiles} code files${r.detected.stack.length ? `, ${r.detected.stack.join(', ')}` : ''}\nChecks: ${[...r.config.tests.discover.map((t) => t.pattern), ...r.config.tests.units.map((u) => u.id)].join(', ') || 'none yet'}\nMode: ${a.mode.toLowerCase().replaceAll('_', ' ')}${a.notes.length ? `\n${a.notes.map((n) => `- ${n.text}`).join('\n')}` : ''}${r.detected.requirements.length && !r.config.sources.requirements.length ? `\nPossible requirement documents: ${r.detected.requirements.join(', ')}. Import them with: devpilot import <file>` : ''}`);
  },
  async next() { const ctx = project(); ensureActive(ctx); const r = await advance(ctx, { takeover: !!flags.takeover }); show({ ...r, started: r.started.map(({ id, agent, item: i, stage, model, prompt, cycle, mode }) => ({ id, agent: `devpilot:${agent}`, item: i, stage, model: requestedModel(model), modelTier: model?.tier ?? null, modelReason: model?.reason ?? null, prompt, cycle, mode })) }, nextText(ctx, r)); },
  async run() { const ctx = project(); const stop = new AbortController(); process.on('SIGINT', () => stop.abort()); process.on('SIGTERM', () => stop.abort()); ctx.assertCoordinator(ctx.state); const why = await run(ctx, { signal: stop.signal, watch: !flags.once, log: print }); print(`Runner ended: ${why}. Run "devpilot next".`); },
  status() { const ctx = project(); show(overview(ctx), flags.wait ? waitingFor(ctx) : statusText(ctx)); },
  report() { const ctx = project(); const text = finalReport(ctx); writeDocuments(ctx); const f = path.join(ctx.root, '.devpilot', 'docs', 'REPORT.md'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, redact(text)); print(`${text}\nSaved as ${f}`); },
  metrics() { const ctx = project(); json(metrics(ctx)); },
  show() {
    const ctx = project(); const d = ctx.state; const id = need(words[0], 'An ID'); const hit = ['items', 'findings', 'reviews', 'workers', 'evidence', 'decisions', 'blockers', 'approvals', 'prs', 'commits', 'instructions', 'sources', 'capabilities', 'patterns', 'stages', 'snapshots', 'wakeups', 'security', 'ciFailures', 'migrations'].map((c) => d[c]?.[id]).find(Boolean);
    if (!hit && stageFinding(d, id)) return json(stageFinding(d, id));
    if (!hit) fail('UNKNOWN_ID', `Nothing has the ID ${id}.`); json(d.items[id] ? { ...hit, phases: phases(hit), reviews: reviewsOf(d, hit), findings: findingsOf(d, hit) } : hit);
  },
  tasks() { const ctx = project(); const o = overview(ctx); const list = o.tasks.filter((t) => !words[0] || t.group === words[0] || t.workstream === words[0]); show(list, list.map((t) => `${t.id.padEnd(10)} ${t.status.padEnd(26)} ${t.title}${t.cycle ? `  [${t.cycle}/${t.cycles} reviews${t.findings.open ? `, ${t.findings.open} open` : ''}]` : ''}${t.detail ? `\n           ${t.detail}` : ''}`).join('\n') || 'No tasks'); },
  import() { const ctx = project(); const kind = flags.instructions ? 'instructions' : 'requirements'; const raw = readJson(configFile(ctx.root)); const files = [...words, ...many(flags.instructions), ...many(flags.requirements)]; need(files.length, 'A file');
    raw.sources ??= {}; const out = []; ctx.store.transact((d, emit) => { for (const f of files) { let external = false; try { insideRoot(ctx.root, f); } catch { external = true; } const name = external ? path.resolve(f) : insideRoot(ctx.root, f).rel; out.push({ file: name, ...importSource(ctx, d, emit, f, kind, { external }) }); raw.sources[kind] = [...new Set([...(raw.sources[kind] ?? []), name])]; } if (kind === 'requirements' && Object.values(d.stages).length && Object.keys(d.items).length && !flags['no-replan'] && out.some((r) => !r.unchanged)) noteChangedRequirements(ctx, d, emit, out); });
    normaliseConfig(raw); writeJson(configFile(ctx.root), raw); show(out, out.map((r) => `${r.file}: ${r.unchanged ? 'unchanged' : `${r.added.length} new, ${r.changed.length} changed, ${r.removed.length} removed${r.affected.length ? `. Affects ${r.affected.join(', ')}` : ''}`}`).join('\n')); },
  registry() { const ctx = project(); const d = ctx.state; const c = coverage(d); show({ entries: Object.values(d.instructions), coverage: c }, `${Object.values(d.instructions).filter((r) => r.status === 'active' && (!words[0] || r.type === words[0])).map((r) => `${r.id} [${r.type}] ${clip(r.text, 160)}`).join('\n')}\n\nWithout a task: ${c.uncovered.join(', ') || 'none'}`); },
  plan() {
    const ctx = project(); claimCoordinator(ctx); const sub = words[0];
    if (sub === 'apply') { const plan = readJson(path.resolve(need(words[1], 'A plan file'))); const r = ctx.store.transact((d, emit) => { const x = acceptPlan(ctx, d, emit, plan, [], { strict: !flags.partial }); if (!Object.values(d.stages).every((s) => s.status === 'done')) skipStages(d, emit, 'A complete plan was supplied'); afterPlanning(ctx, d, emit); return x; }); return show(r, `${r.added.length} items added, ${r.changed.length} changed${r.reopened.length ? `, reopened: ${r.reopened.join(', ')}` : ''}${r.warnings.length ? `\nNotes:\n- ${r.warnings.join('\n- ')}` : ''}`); }
    if (sub === 'again') { ctx.store.transact((d, emit) => replan(d, emit, ctx.config, { idea: str(flags.idea) || words.slice(1).join(' '), from: str(flags.from) || 'requirements', compact: !!flags.compact })); return print('Planning starts again. Run: devpilot next'); }
    return print(fs.existsSync(path.join(ctx.root, '.devpilot/docs/IMPLEMENTATION_PLAN.md')) ? fs.readFileSync(path.join(ctx.root, '.devpilot/docs/IMPLEMENTATION_PLAN.md'), 'utf8') : 'There is no plan yet. Run: devpilot next');
  },
  stage() { const ctx = project(); claimCoordinator(ctx); need(words[0] === 'retry' || words[0] === 'accept', '"retry" or "accept"'); const a = ctx.store.transact((d, emit) => retryStage(ctx, d, emit, { accept: words[0] === 'accept', guidance: str(flags.guidance) || words.slice(1).join(' ') })); print(a ? `Waiting for the user: ${a.id}. Answer: approve ${a.id}. Only a typed answer lets the stages go on` : 'Done. Run: devpilot next'); },
  async pause() { const ctx = project(); setRun(ctx, 'paused', words.join(' ')); print('Paused. Running agents finish their current step and their results are kept. Nothing new starts.'); },
  async stop() { const ctx = project(); setRun(ctx, 'stopped', words.join(' ')); if (ctx.config.team.enabled) { try { await syncTeam(ctx, { release: true }); } catch { /* the claims expire by themselves */ } } releaseCoordinator(ctx, 'stopped by the user'); print('Stopped. Everything is saved. /devpilot:resume continues from here.'); },
  resume() {
    let ctx = project(); ensureActive(ctx);
    // Recovery ends with the resume: the workflow from before comes back, and with it the policy that was approved.
    if (ctx.config.workflow === 'recovery') { const back = ctx.config.recoveryFrom; saveConfig(ctx.root, withWorkflow(readJson(configFile(ctx.root)), back).raw); ctx = createContext(ctx.root); ctx.store.transact((d, emit) => emit('config.changed', { summary: `Recovery ended. The workflow is ${back} again` })); }
    claimCoordinator(ctx, { takeover: !!flags.takeover }); ctx.store.transact((d) => { delete d.meta.shown; }); setRun(ctx, 'running'); print(`${briefing(ctx, 'resume')}\n\nRun: devpilot next`); },
  activate() { const ctx = project(); const a = activate(ctx, { disable: [...many(flags.disable), ...(words[0] === 'disable' ? words.slice(1) : [])] }); show(a, `Active. Mode: ${a.mode.toLowerCase().replaceAll('_', ' ')}${a.notes.length ? `\n${a.notes.map((n) => `- ${n.text}`).join('\n')}` : ''}`); },
  deactivate() { const ctx = project(); const r = deactivate(ctx, { restore: !flags['keep-settings'] }); print(`DevPilot is off for this project. All data is kept.${r.restored.length ? ` Restored: ${r.restored.join(', ')}. They load again in the next session.` : ''}${r.kept.length ? ` Left as they are, because someone changed them since: ${r.kept.join(', ')}.` : ''}`); },
  plugins() { const ctx = project(); const r = inspectPlugins(ctx); show(r, r.plugins.map((p) => `${p.id}: ${p.enabled ? 'on' : 'off'} (${p.managed ? 'set by your organization' : p.scope}), ${p.relation}: ${p.basis}`).join('\n') || 'No other plugins are configured'); },
  restrict() {
    const ctx = project(); const list = () => ctx.state.meta.activation?.restrictions ?? [];
    if (!words[0] || words[0] === 'list') { const l = list(); return show(l, l.map((r) => `${r.id ?? r.operation} ${r.operation} ${r.owner === 'user' ? `set by the user: ${r.reason}` : `observed: ${r.evidence}`}${r.version ? ` (version ${r.version})` : ''}`).join('\n') || 'No restriction'); }
    if (words[0] === 'clear') { unrestrict(ctx, need(words[1], 'A restriction ID or operation'), { evidence: str(flags.evidence) || words.slice(2).join(' ') }); return print('Available again'); }
    if (words[0] === 'release') { const a = ctx.store.transact((d, emit) => requestRestrictionRelease(ctx, d, emit, need(words[1], 'A restriction ID or operation'), { reason: str(flags.reason) || words.slice(2).join(' ') })); return print(`Asked as ${a.id}. Only the user releases it, by typing "approve ${a.id}" in Claude Code.`); }
    const byUser = !!flags['by-user']; restrict(ctx, { operation: words[0], owner: byUser ? 'user' : 'observed', reason: str(flags.reason), evidence: str(flags.evidence) || (byUser ? '' : words.slice(1).join(' ')) });
    const r = list().find((x) => x.operation === words[0]); return print(`Recorded as ${r?.id ?? words[0]}${r?.owner === 'user' ? ', set by the user' : ''}. Other work continues`);
  },
  blockers() { const ctx = project(); const l = openBlockers(ctx.state).map((b) => blockerView(ctx, b)); show(l, l.map((b) => `${b.id} ${b.item ?? ''} [${b.kind}]${b.stale ? ' STALE' : ''} ${b.title}${b.evidence ? `\n  Evidence: ${clip(b.evidence, 300)}` : ''}${b.options?.length ? `\n  Options: ${b.options.join(' | ')}` : ''}${b.recommended ? `\n  Recommended: ${b.recommended}` : ''}${b.risks.length ? `\n  Risks: ${b.risks.join('; ')}` : ''}\n  Who has to act: ${b.owner}${b.stale ? `\n  Nothing happened since ${b.touchedAt.slice(0, 16).replace('T', ' ')}. Look at it again` : ''}${b.affects?.length ? `\n  Also waiting: ${b.affects.join(', ')}` : ''}`).join('\n') || 'No blockers'); },
  blocker() {
    const ctx = project(); const [sub, id] = words;
    if (sub === 'add') { const b = ctx.store.transact((d, emit) => { if (flags.item) item(d, str(flags.item)); return addBlocker(ctx, d, emit, { item: str(flags.item) || null, kind: str(flags.kind) || 'technical', title: need(str(flags.title) || words.slice(1).join(' '), 'A title'), evidence: str(flags.evidence), recommended: str(flags.recommended), options: many(flags.option), risks: many(flags.risk), owner: str(flags.owner) }); }); return print(`${b.id} recorded`); }
    // Records what an analysis found. It changes nothing else, so a recommendation is never carried out by this.
    if (sub === 'analyse' || sub === 'analyze') { need(id, 'A blocker ID'); const b = ctx.store.transact((d, emit) => analyseBlocker(ctx, d, emit, id, { risks: many(flags.risk), owner: str(flags.owner), options: many(flags.option), recommended: str(flags.recommended), note: str(flags.note) })); return print(`${b.id} analysis recorded`); }
    need(sub === 'resolve' && id, '"resolve <ID>"');
    // A conflict between decisions and requirements is the user's to settle, with a typed answer, never by this command (re-review RS-5).
    const conflict = ctx.state.blockers[id]; if (conflict?.source === 'decisions' && conflict.status === 'open') fail('NEEDS_USER', `${id} is a conflict between your decisions and the requirements, which only you settle. To keep or change ${(conflict.decisions ?? []).join(' or ') || 'the decision'}: devpilot decision add --supersedes <A-n> --recommended "<the answer>", then type the approval it asks for. The conflict closes by itself once it is gone.`);
    ctx.assertCoordinator(ctx.state); ctx.store.transact((d, emit) => resolveBlocker(ctx, d, emit, id, { resolution: str(flags.resolution) || words.slice(2).join(' '), evidence: str(flags.evidence) })); return print(`${id} resolved. Run: devpilot next`);
  },
  decisions() { const ctx = project(); const d = ctx.state; const l = decisionViews(d); show(l, l.map(decisionText).join('\n') || 'No decisions'); },
  decision() { const ctx = project(); need(words[0] === 'add', '"add"'); const q = ctx.store.transact((d, emit) => addDecision(ctx, d, emit, { supersedes: str(flags.supersedes), question: flags.supersedes ? str(flags.question) : need(str(flags.question), '--question'), context: str(flags.context), options: many(flags.option), recommended: flags.supersedes ? str(flags.recommended) : need(str(flags.recommended), '--recommended'), reason: str(flags.reason), items: many(flags.item), risks: many(flags.risk), consequences: many(flags.consequence), authority: str(flags.authority) })); const ref = q.approval ?? q.id; print(q.status === 'approved' ? `${ref} was already answered: ${q.answer}` : `${ref} is waiting for the user. Answer with: approve ${ref}   or: approve ${ref} <your own answer>`); },
  finding() { const ctx = project(); need(words[0] === 'accept', '"accept <finding ID> --reason <why>"'); const a = ctx.store.transact((d, emit) => (/^SF-/.test(words[1] ?? '') ? askToAcceptStageFindings(ctx, d, emit, words.slice(1), { reason: str(flags.reason) }) : askToAcceptRisk(ctx, d, emit, need(words[1], 'A finding ID'), str(flags.reason)))); print(`Waiting for the user: ${a.id}. Answer: approve ${a.id}`); },
  // Review findings of the planning stages (SF-n): list them, carry them forward without planning again, close one that does
  // not block with evidence, or ask the user to accept them (a typed approval).
  findings() {
    const ctx = project(); const sub = words[0] ?? 'list'; need(['list', 'carry', 'resolve', 'accept'].includes(sub), '"list", "carry [SF-n ...] [--to <stage>]", "resolve <SF-n> --evidence <text>" or "accept <SF-n ...> --reason <why>"');
    if (sub === 'list') { const v = stageFindingsView(ctx, ctx.state); return show(flags.all ? stageFindings(ctx.state) : v, `${stageFindingsText(v) || 'No stage finding is open'}\n${Object.entries(v.byStatus).map(([k, n]) => `${n} ${k}`).join(', ')}`); }
    if (sub === 'carry') { const r = ctx.store.transact((d, emit) => carryStageFindings(ctx, d, emit, words.slice(1), { to: str(flags.to) || null })); return print(`Carried forward to ${r.to}: ${r.findings.join(', ')}. Nothing was planned again.`); }
    if (sub === 'resolve') { const f = ctx.store.transact((d, emit) => resolveStageFinding(ctx, d, emit, need(words[1], 'A stage finding ID'), { evidence: str(flags.evidence) })); return print(`${f.id} is resolved.`); }
    const a = ctx.store.transact((d, emit) => askToAcceptStageFindings(ctx, d, emit, words.slice(1), { reason: str(flags.reason) })); return print(`Waiting for the user: ${a.id}. Answer: approve ${a.id}. Only your typed answer counts.`);
  },
  // The checked-out branch, the pull request targets and the branch policy. DevPilot never creates or switches a branch;
  // these only ask for the user's typed approval of committing or pushing on a protected branch, or of task worktrees.
  branch() {
    const ctx = project(); const sub = words[0] ?? 'status'; need(['status', 'allow-protected', 'allow-worktrees', 'adopt'].includes(sub), '"status", "adopt", "allow-protected [commit|push]" or "allow-worktrees"');
    if (sub === 'adopt') return (async () => {
      // Pull requests already open on the service from this branch are named in the request (BA-5). They are looked up
      // before the state is locked, and a failed lookup is named instead of stopping the request.
      let service = null; const branch = ctx.git.branch(); const targets = [...new Set(ctx.config.delivery.routes.map((r) => r.target))];
      if (branch && targets.length && ctx.config.delivery.authorized && ctx.config.delivery.provider !== 'none') {
        try { const { createProvider } = await import('../src/providers/index.mjs'); const p = await createProvider(ctx.config.delivery, { git: ctx.git, root: ctx.root }); service = { prs: (await Promise.all(targets.map(async (target) => (await p.findPullRequests({ source: branch, target, state: 'open' })).map((x) => ({ id: x.id ?? x.number, target }))))).flat() }; } catch (e) { service = { error: String(e?.message ?? e).slice(0, 200) }; }
      }
      const a = ctx.store.transact((d, emit) => requestAdoption(ctx, d, emit, { service })); return show({ approval: a.id, status: a.status, items: a.items }, a.status === 'approved' ? `Adopted already (${a.id}).` : `${a.title}\n${a.details.map((x) => `- ${x}`).join('\n')}\nWaiting for the user: ${a.id}. Answer: approve ${a.id}. Only a typed answer counts`);
    })();
    if (sub === 'status') { const v = branchView(ctx); return show(v, [...branchText(v), `Protected: ${v.protected.join(', ')}`, `Tasks run: ${v.worktrees.allowed ? `in separate working copies (${v.worktrees.approval ?? 'capability repository'})` : 'in the project folder; tasks whose files overlap run one after the other'}${v.worktrees.existing.length ? `. Still in a working copy of their own: ${v.worktrees.existing.join(', ')}` : ''}`].join('\n')); }
    if (sub === 'allow-worktrees') { const a = ctx.store.transact((d, emit) => requestIsolation(ctx, d, emit)); return print(a.status === 'approved' ? `Task worktrees are allowed already (${a.id}).` : `Waiting for the user: ${a.id}. Answer: approve ${a.id}. Only a typed answer counts`); }
    const action = words[1] ?? 'commit'; need(['commit', 'push'].includes(action), '"commit" or "push"'); const branch = ctx.git.branch();
    if (!branch) fail('DETACHED_HEAD', 'No branch is checked out.');
    if (!guardOf(ctx.config, branch)) return print(`"${branch}" is not protected, so no approval is needed.`);
    const a = ctx.store.transact((d, emit) => askBranchApproval(ctx, d, emit, action, branch, { force: true }));
    return print(a ? `Waiting for the user: ${a.id}. Answer: approve ${a.id}. Only a typed answer counts` : `${action === 'push' ? 'Pushing' : 'Committing on'} "${branch}" is allowed already.`);
  },
  files() {
    const ctx = project(); const sub = words[0] ?? 'list'; need(['list', 'reassign'].includes(sub), '"list" or "reassign <file...> --from <task> --to <task> --reason <why>"');
    if (sub === 'list') { const l = fileLocks(ctx.state); return show(l, l.map((x) => `${x.task}: ${x.files.join(', ') || 'no files'}`).join('\n') || 'No task holds files now'); }
    claimCoordinator(ctx);
    const r = ctx.store.transact((d, emit) => reassignFiles(ctx, d, emit, { files: words.slice(1), from: need(str(flags.from), '--from <task>'), to: need(str(flags.to), '--to <task>'), reason: need(str(flags.reason), '--reason <why>') }));
    return show(r, `Moved ${r.files.join(', ')} from ${r.from} to ${r.to}.${r.again ? ` ${r.from} is tested and reviewed again without them.` : ''}`);
  },
  approvals() { const ctx = project(); const l = Object.values(ctx.state.approvals).filter((a) => flags.all || a.status === 'pending'); show(l, l.map((a) => `${a.id} [${a.status}${a.supersededBy ? ` by ${a.supersededBy}` : ''}] ${a.title}${a.replaces ? ` (replaces ${a.replaces})` : ''}\n${a.details.map((x) => `  - ${x}`).join('\n')}${a.contradicts ? `\n  ! It names "${a.contradicts.option}", but ${a.contradicts.decision} was answered: ${a.contradicts.answer}` : ''}`).join('\n') || 'Nothing is waiting for an answer'); },
  // A pending request is withdrawn (it allows nothing) or asked again as a new request; both keep the history (DP-027).
  approval() {
    const ctx = project(); const id = need(words[1], 'An approval ID'); need(['withdraw', 'reask'].includes(words[0]), '"withdraw <A-n> --reason <why>" or "reask <A-n>"');
    const a = ctx.store.transact((d, emit) => (words[0] === 'withdraw' ? withdrawApproval(ctx, d, emit, id, { reason: str(flags.reason) }) : reaskApproval(ctx, d, emit, id)));
    return show(a, words[0] === 'withdraw' ? `${a.id} is withdrawn. It allows nothing; its history is kept` : `${a.id} asks again (it replaces ${a.replaces}). Answer: approve ${a.id}`);
  },
  gate() {
    const ctx = project(); need(['request', 'remove'].includes(words[0]), '"request <gate ID>" or "remove <gate ID> --reason <why>"');
    if (words[0] === 'remove') { const a = ctx.store.transact((d, emit) => requestGateRemoval(ctx, d, emit, need(words[1], 'A gate ID'), { reason: typeof flags.reason === 'string' ? flags.reason : '' })); return print(`Waiting for the user: ${a.id}. Only a typed "approve ${a.id}" removes the gate`); }
    const a = ctx.store.transact((d, emit) => requestGate(ctx, d, emit, need(words[1], 'A gate ID'))); return print(`Waiting for the user: ${a.id}`);
  },
  hold() { const ctx = project(); ctx.store.transact((d, emit) => { const i = item(d, need(words[0], 'A task ID')); if (flags.release) { if (i.hold?.kind !== 'on_hold') fail('NOT_HELD', i.hold?.kind === 'blocked' ? `${i.id} is blocked by ${i.hold.blocker}. Resolve that instead.` : `${i.id} is not on hold.`); i.hold = blockedBy(d, i); } else i.hold = { kind: 'on_hold', reason: words.slice(1).join(' ') || 'On hold', at: nowIso() }; emit('task.hold', { item: i.id, summary: `${i.id} ${i.hold ? 'is on hold' : 'continues'}` }); }); print('Done'); },
  urgent() { const ctx = project(); ctx.store.transact((d, emit) => { const i = item(d, need(words[0], 'A task ID')); for (const x of below(d, i)) x.priority = 'urgent'; emit('task.priority', { item: i.id, summary: `${i.id} is urgent and starts next` }); }); print('Done. Run: devpilot next'); },
  guide() { const ctx = project(); const said = ctx.store.transact((d, emit) => { const i = item(d, need(words[0], 'A task ID')); const text = need(words.slice(1).join(' '), 'The guidance'); const tasks = below(d, i); for (const x of tasks) addGuidance(x, { at: nowIso(), text, blocker: 'note' }, emit); emit('task.guidance', { item: i.id, summary: `Guidance added to ${i.id}` }); return guidanceOutcome(d, tasks); }); print(said || 'The next agent on this task gets it'); },
  delivery() {
    const ctx = project(); const [sub, id] = words; const o = overview(ctx).delivery;
    // One typed approval of the repository, remote, checked-out branch and target. DevPilot asks; only the user approves.
    if (sub === 'setup') { if (flags.target === true || flags.remote === true) fail('USAGE', 'Usage: devpilot delivery setup [--target <branch>] [--remote <name>]'); const r = ctx.store.transact((d, emit) => requestDeliveryConfig(ctx, d, emit, { target: str(flags.target) || null, remote: str(flags.remote) || null })); const v = r.approval.items; return print(r.already ? `Delivery of "${v.source}" to "${v.target}" on ${v.remote} is approved already (${r.approval.id}). Nothing is asked again` : `Waiting for the user: ${r.approval.id}, to deliver "${v.source}" to "${v.target}" on ${v.remote} automatically. Answer: approve ${r.approval.id}`); }
    if (sub === 'retry') { ctx.assertCoordinator(ctx.state); for (const r of id ? [id] : ctx.config.delivery.routes.map((x) => x.id)) retryRoute(ctx, r); return print('Tried again with the next run'); }
    if (sub === 'amend') { const pr = ctx.state.prs[id] ?? fail('UNKNOWN_PR', `There is no pull request ${id}.`); const items = words.slice(2); need(items.length, 'The task IDs to add'); checkAmend(ctx, id, items); const a = ctx.store.transact((d, emit) => { const x = requestApproval(ctx, d, emit, { kind: 'amend', title: `Add ${items.join(', ')} to the open pull request ${pr.url || pr.id}`, item: id, binding: hashOf([id, pr.head, items]), details: ['Reviewers will see additional commits. Existing commits do not change'] }); x.items = items; return x; }); return print(`Waiting for the user: ${a.id}`); }
    if (sub === 'accept') { const pr = ctx.state.prs[id]; if (!pr?.mismatch) fail('NOT_NEEDED', 'That pull request has no open difference.'); ctx.assertCoordinator(ctx.state); finishMerge(ctx, ctx.config.delivery.routes.find((r) => r.id === pr.route), id); return print('Recorded as delivered'); }
    if (sub === 'check') return import('../src/providers/index.mjs').then(async (m) => { const p = await m.createProvider(ctx.config.delivery, { git: ctx.git, root: ctx.root }); const r = await p.check(); const pol = r.ok ? await Promise.all(ctx.config.delivery.routes.map(async (x) => ({ route: x.id, ...(await p.getPolicies(x.target)) }))) : []; print(JSON.stringify({ provider: p.name, live: p.live, ...r, policies: pol }, null, 2)); });
    return show(o, o.enabled ? `${o.routes.map((r) => `${r.id} → ${r.target}: ${r.active ? `open: ${ctx.state.prs[r.active].url || r.active}` : r.hold ?? r.error ?? r.waiting ?? 'ready'}`).join('\n')}\nQueued: ${o.queued.join(', ') || 'nothing'}` : 'Pull requests are off. Verified commits stay in this repository');
  },
  capabilities() { const ctx = project(); const c = overview(ctx).capabilities; show(c, `${c.list.map((x) => `${x.id} ${x.type} "${x.name}" v${x.version} [${x.status.toLowerCase()}] used ${x.uses}, worked ${x.worked}, failed ${x.failed}`).join('\n') || 'None yet'}${c.patterns.length ? `\n\nRepeated work:\n${c.patterns.map((p) => `${p.id} "${p.name}": ${p.count} time(s)${p.capability ? `, ${p.capability}` : ''}`).join('\n')}` : ''}`); },
  capability() {
    const ctx = project(); const [sub, id, third] = words;
    if (sub === 'run') { const r = runScript(ctx, id, need(third, 'A script name'), flags._ ?? words.slice(3), { cwd: path.relative(ctx.root, process.cwd()) || '.' }); process.stdout.write(r.out); process.stderr.write(r.err); process.exitCode = r.code ?? 1; return; }
    if (sub === 'rollback') { ctx.store.transact((d, emit) => rollback(ctx, d, emit, id, Number(need(third, 'A version')))); return print('Done'); }
    if (sub === 'off') { ctx.store.transact((d, emit) => { const c = d.capabilities[id] ?? fail('UNKNOWN_CAPABILITY', `There is no capability ${id}.`); c.status = 'DEPRECATED'; unpublish(ctx, c); emit('capability.archived', { summary: `${id} is no longer used` }); }); return print('Done'); }
    if (sub === 'export') return print(`Copied to ${exportCapability(ctx, id, need(third ?? str(flags.to), 'A folder'))}`);
    return fail('USAGE', 'Use: devpilot capability run|rollback|off|export');
  },
  config() {
    // Migration of an older configuration format: a dry run unless --write. The result is validated before anything is saved.
    if (words[0] === 'migrate') { const root = findRoot(process.cwd()) ?? fail('NOT_INITIALISED', 'This project is not set up for DevPilot yet.'); const m = migrateConfig(readJson(configFile(root))); if (m.steps.length) normaliseConfig(m.raw); if (flags.write && m.steps.length) { writeJson(configFile(root), m.raw); const c = createContext(root); if (c.store.exists) c.store.transact((d, emit) => emit('config.migrated', { summary: `The configuration was migrated from format ${m.from} to ${m.to}`, steps: m.steps })); } return show(m, `${migrationText(m)}${m.steps.length ? (flags.write ? '\nSaved, and recorded in the journal.' : '\nDry run: nothing was changed. Save it with: devpilot config migrate --write') : ''}`); }
    const ctx = project(); const raw = readJson(configFile(ctx.root)); if (!words.length) return print(JSON.stringify(flags.effective ? ctx.config : raw, null, 2));
    const [key, ...v] = words; if (key === 'set') { const [named, ...val] = v; if (named === 'review.extraCycles') fail('BAD_CONFIG', 'review.extraCycles is an older name. Set the limit itself: devpilot config set review.maxRounds <rounds>'); const k = named === 'review.cycles' ? 'review.minReviews' : named; /* the older name sets the newer one, which a file read later goes by (AR-2) */ const parts = need(k, 'A setting').split('.'); if (parts.some((p) => ['__proto__', 'constructor', 'prototype'].includes(p))) fail('BAD_CONFIG', 'That is not a setting.'); let t = raw; for (const p of parts.slice(0, -1)) t = t[p] ??= {}; let value = val.join(' '); try { value = JSON.parse(value); } catch { /* plain text */ } t[parts.at(-1)] = value; saveConfig(ctx.root, raw); let kept = false; ctx.store.transact((d, emit) => { emit('config.changed', { summary: `${k} was changed` }); if (k === 'design.lifecycle') kept = !workflowStages(createContext(ctx.root), d, emit); afterPlanning(createContext(ctx.root), d, emit); });
      // The lifecycle shapes the planning stages, which are made once: after planning began they stay as they are.
      return print(`${k} = ${JSON.stringify(value)}.${kept ? ' Planning had begun, so its stages stay as they are: the new lifecycle takes effect only for a new plan ("devpilot plan again").' : ''} If this changes an approved policy, a new approval is requested.`); }
    return print(JSON.stringify(key.split('.').reduce((o, k) => o?.[k], ctx.config), null, 2));
  },
  async mode() {
    const sub = words[0] ?? 'show';
    if (sub === 'recommend') {
      const root = findRoot(process.cwd()); const facts = { goal: str(flags.goal) || words.slice(1).join(' ') };
      const found = detectProject(root ?? process.cwd(), new Git(root ?? process.cwd())); facts.codeFiles = found.codeFiles; facts.hasCode = found.codeFiles > 0;
      if (root) { const ctx = createContext(root); if (ctx.store.exists) { const d = ctx.state; const stale = ctx.now() - ctx.config.concurrency.staleMinutes * 60_000; facts.interrupted = Object.values(d.items).filter((i) => i.impl === 'interrupted' && i.hold?.kind !== 'deferred').length; facts.stale = Object.values(d.workers).filter((w) => ['reserved', 'running'].includes(w.status) && Date.parse(w.lastSeen) < stale).length; facts.run = d.meta.run?.state ?? null; } facts.teamEnabled = ctx.config.team.enabled; facts.current = ctx.config.workflow; }
      const r = recommendWorkflow(facts);
      return show(r, `Recommendation (a heuristic from project facts, not a decision): ${r.workflow}\n${WORKFLOWS[r.workflow].summary}\nWhy:\n${r.reasons.map((x) => `- ${x}`).join('\n')}${r.workflow === facts.current ? '\nThis is the current workflow already.' : `\nTo use it: devpilot mode set ${r.workflow}${root ? ' (a changed policy asks for a new approval of the scope)' : ''}`}`);
    }
    if (sub === 'show' || sub === 'list') { const ctx = findRoot(process.cwd()) ? project() : null; return show({ current: ctx?.config.workflow ?? null, mode: ctx?.config.mode ?? null, workflows: WORKFLOWS }, `${ctx ? `Workflow: ${ctx.config.workflow}${ctx.config.workflow === 'recovery' ? ` (returns to ${ctx.config.recoveryFrom} with devpilot resume)` : ''}, mode: ${ctx.config.mode}\n\n` : ''}${WORKFLOW_NAMES.map((n) => `${n.padEnd(11)} ${WORKFLOWS[n].summary}`).join('\n')}\n\nChoose one with: devpilot mode set <name>   Get a suggestion with: devpilot mode recommend --goal "..."`); }
    need(sub === 'set', '"set <workflow>", "recommend [--goal text]" or "show"'); const name = need(words[1], 'A workflow');
    const ctx = project(); const { raw, changes } = withWorkflow(readJson(configFile(ctx.root)), name);
    // Never pretend: the team workflow needs coordination that is on and a remote that exists.
    checkWorkflow(ctx, name); const said = changes.map((x) => `${x.key}: ${JSON.stringify(x.from)} → ${JSON.stringify(x.to)}`);
    if (name === 'recovery') {
      saveConfig(ctx.root, raw); const c = createContext(ctx.root);
      claimCoordinator(c, { takeover: !!flags.takeover }); c.store.transact((d, emit) => emit('config.changed', { summary: 'Recovery: nothing new starts until the user resumes' })); setRun(c, 'paused', 'recovery');
      const checks = await doctor(c, {}); reconcile(c);
      return print(`Recovery. Nothing new starts until you resume.\n\nChecks:\n${checks.map((x) => `${x.ok === true ? 'ok     ' : x.ok === false ? 'PROBLEM' : 'note   '} ${x.name}: ${x.text}`).join('\n')}\n\nAfter reconciling:\n${statusText(c)}\n\nWhen you are ready, resume with /devpilot:resume (devpilot resume). It returns to the workflow ${c.config.recoveryFrom}.`);
    }
    const done = switchWorkflow(ctx, raw, `workflow was changed to ${name}`);
    return print(`Workflow: ${name}. ${WORKFLOWS[name].summary}.${said.length ? `\nAlso set: ${said.join('; ')}` : ''}${done.note ? `\n${done.note}` : ''}\nIf this changes an approved policy, a new approval is requested.`);
  },
  profile() {
    if (words[0] === 'check') { const p = loadProfile(need(words[1], 'A profile')); return print(`${p.name}: valid`); }
    if (words[0] === 'export') { const ctx = project(); const to = path.resolve(need(words[1], 'A file')); if (fs.existsSync(to)) fail('EXISTS', `${to} exists already. Choose another name.`); writeJson(to, exportProfile(ctx, ctx.state, readJson(configFile(ctx.root)), path.basename(to, '.json'))); return print(`Saved ${to}. Add the stack and rules you want to reuse, then use it with: devpilot init --profile ${to}`); }
    return print(`Supplied profiles: ${shippedProfiles().join(', ')}. Use one with: devpilot init --profile <name or file>`);
  },
  async team() { const ctx = project(); if (!ctx.config.team.enabled) return print('Team coordination is off'); if (words[0] === 'handoff') { const r = handOff(ctx, need(words[1], 'A task ID'), need(words[2], 'A developer')); claimCoordinator(ctx); await syncTeam(ctx); return print(`${r.item} is offered to ${r.to}`); } if (words[0] === 'sync') { claimCoordinator(ctx); await syncTeam(ctx); } const t = ctx.state.meta.team; const sh = t?.shared; return show(t, t?.members ? [...t.members.map((m) => `${m.developer}: ${m.active ? `${m.workers} worker(s), ${m.items.join(', ') || 'no tasks'}` : 'not active'}`), ...(sh?.blockers?.length ? ['Blockers of others:', ...sh.blockers.map((b) => `  ${b.developer} ${b.id}${b.item ? ` ${b.item}` : ''}: ${b.title}`)] : []), ...(sh?.approvals?.length ? ['Approvals of others:', ...sh.approvals.map((a) => `  ${a.developer} [${a.status}] ${a.title}${a.signatures.length ? ` (approved by ${a.signatures.map((x) => x.by.email ?? x.by.name ?? x.by.developer).join(', ')})` : ''}`)] : []), ...(sh?.delivery?.length ? ['Pull requests of others:', ...sh.delivery.map((p) => `  ${p.developer} ${p.id} → ${p.target}: ${p.state}${p.url ? ` ${p.url}` : ''}`)] : [])].join('\n') : 'Not synchronized yet'); },
  // Workflow templates: the built-in ones and the project's own in .devpilot/templates. "apply" changes settings like "config set".
  template() {
    const ctx = project(); const sub = words[0] ?? 'list'; const extra = templateFiles(ctx);
    if (sub === 'list' || sub === 'check') { const all = listTemplates(ctx, { extra }); show({ builtIn: all.builtIn, project: all.project }, templateText(all)); if (sub === 'check' && all.project.some((t) => t.errors.length)) process.exitCode = 1; return undefined; }
    if (sub === 'show') { const all = listTemplates(ctx, { extra }); const name = need(words[1], 'A template name'); const t = [...all.builtIn, ...all.project].find((x) => x.name === name) ?? fail('UNKNOWN_TEMPLATE', `There is no template "${name}". See: devpilot template list`); return json(t); }
    if (sub === 'apply') { const r = useTemplate(ctx, need(words[1], 'A template name'), { extra }); if (r.errors.length) fail('BAD_TEMPLATE', `The template is not applied. Nothing was changed:\n- ${r.errors.join('\n- ')}`); return print(`The template ${words[1]} is applied${r.changes.length ? `: ${r.changes.map((c) => `${c.key} = ${JSON.stringify(c.to)}`).join(', ')}` : '. No setting changed'}.${r.note ? ` ${r.note}` : ''} If this changes an approved policy, a new approval is requested.`); }
    return fail('USAGE', 'Use: devpilot template [list] | check | show <name> | apply <name>');
  },
  // Local extensions (experimental). Each stays disabled until the user types an approval of its current hash.
  extension() {
    const ctx = project(); const [sub = 'list', id] = words;
    if (sub === 'list') { const l = ctx.store.transact((d, emit) => { disableChanged(ctx, d, emit); return listExtensions(ctx, d); }); return show(l.map(({ dir, ...x }) => x), extensionText(l)); }
    if (sub === 'enable') { const r = enableExtension(ctx, need(id, 'An extension ID')); return print(r.approval ? `Waiting for the user: ${r.approval.id}. ${r.approval.title}. Only a typed answer counts: approve ${r.approval.id}${r.next ? `\n${r.next}` : ''}` : r.enabled ? `Extension ${id} is enabled` : `Extension ${id} stays disabled: ${r.steps?.find((x) => !x.ok)?.error ?? 'see devpilot extension list'}`); }
    if (sub === 'disable' || sub === 'remove') { disableExtension(ctx, need(id, 'An extension ID'), { remove: sub === 'remove' }); return print(`Extension ${id} is ${sub === 'remove' ? 'removed. Its folder is left as it is' : 'disabled'}`); }
    if (sub === 'run') { const inputs = Object.fromEntries(many(flags.input).map((x) => { const i = String(x).indexOf('='); return i > 0 ? [String(x).slice(0, i), String(x).slice(i + 1)] : fail('USAGE', 'Give inputs as --input name=value'); })); const r = runExtension(ctx, need(id, 'An extension ID'), inputs); show(r, `${r.output}${r.output ? '\n' : ''}Extension ${id}: ${r.ok ? 'ok' : r.error}${r.outside.length ? `. It changed files outside its permission and is disabled: ${r.outside.join(', ')}` : ''}`); if (!r.ok) process.exitCode = 1; return undefined; }
    return fail('USAGE', 'Use: devpilot extension [list] | enable <id> | disable <id> | remove <id> | run <id> [--input name=value]');
  },
  async dashboard() {
    const ctx = project(); const { startDashboard, dashboardInfo, stopDashboard } = await import('../src/dashboard/server.mjs'); const sub = words[0];
    if (sub === 'stop') return print((await stopDashboard(ctx)) ? 'The dashboard is stopped' : 'The dashboard is not running');
    if (sub === 'serve') { const s = await startDashboard(ctx, { port: flags.port ? Number(flags.port) : undefined }); print(s.url); return undefined; }
    let info = await dashboardInfo(ctx); if (!info) { const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'dashboard', 'serve', ...(flags.port ? ['--port', str(flags.port)] : [])], { cwd: ctx.root, detached: true, stdio: 'ignore', windowsHide: true }); child.unref(); for (let i = 0; i < 50 && !info; i++) { await new Promise((r) => setTimeout(r, 100)); info = await dashboardInfo(ctx); } }
    return print(info ? `Dashboard: ${info.url}` : fail('NO_DASHBOARD', 'The dashboard did not start. Try: devpilot dashboard serve'));
  },
  // Supply chain of the project in this folder. It need not be set up for DevPilot; when it is, its settings count.
  sbom() { const root = findRoot(process.cwd()) ?? process.cwd(); const r = writeSbom(root, { format: str(flags.format) || 'cyclonedx', out: str(flags.out) || null }); show({ file: r.file, format: r.format, commit: r.inventory.git.commit, components: r.inventory.components.length, sources: r.inventory.sources, summary: r.lines }, r.lines.join('\n')); },
  licenses() { const root = findRoot(process.cwd()); const config = root ? createContext(root).config : null; const extra = loadPolicies({ config }).settings.licenses; const base = licencePolicy(config, { deny: [...many(flags.deny), ...extra.deny] }); const r = checkLicences(inventory(root ?? process.cwd()), { ...base, review: [...new Set([...base.review, ...extra.review])] }); show(r, licenceReport(r)); if (!r.ok) process.exitCode = 1; },
  async 'audit-deps'() { const r = await auditDependencies(findRoot(process.cwd()) ?? process.cwd(), { allowBuildTools: flags['allow-build-tools'] === true }); show(r, auditText(r)); process.exitCode = r.findings.length ? 1 : r.complete ? 0 : 3; },
  // Policies. The organization policy file is only read. "check" records the policy in the journal and exits 1 on a violation.
  policy() {
    const sub = words[0] ?? 'show'; const root = findRoot(process.cwd()); const ctx = root ? createContext(root) : null; const ready = !!ctx?.store.exists;
    if (sub === 'show') { const r = loadPolicies({ config: ctx?.config ?? null }); const rec = ready ? ctx.state.meta.policy ?? null : null; return show({ organization: r.org, project: r.project, effective: r.effective, settings: r.settings, recorded: rec }, `${policyText(r)}${rec ? `\nRecorded in the journal: ${rec.at}${rec.hash === r.hash ? '' : '. The policy differs from it now: run devpilot policy check'}` : ''}`); }
    if (sub === 'check') { const r = ready ? ctx.store.transact((d, emit) => checkPolicy(ctx, d, emit)) : checkPolicy(ctx); show({ ok: r.ok, violations: r.violations, effective: r.effective, settings: r.settings }, violationText(r.violations)); if (!r.ok) process.exitCode = 1; return undefined; }
    if (sub === 'accept') { const c = project(); const a = c.store.transact((d, emit) => askToAcceptPolicy(c, d, emit, loadPolicies({ config: c.config }))); return print(a ? `Waiting for the user: ${a.id}. Answer: approve ${a.id}` : 'The policy is not weaker than the one recorded, so there is nothing to accept.'); }
    return fail('USAGE', 'Use: devpilot policy [show] [--json]   or: devpilot policy check   or: devpilot policy accept');
  },
  // Security findings: scans, the delivery gate and risk acceptance, which only the user can give.
  async security() {
    const sub = words[0] ?? 'status'; const ctx = project();
    if (sub === 'scan') {
      const syntax = `devpilot security scan [--only ${SCAN_KINDS.join(',')}] [--all] [--allow-build-tools]`;
      valueOf('only', syntax); if (flags.all !== undefined && flags.all !== true) fail('USAGE', `--all takes no value. Use: ${syntax}`);
      const kinds = many(flags.only).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean); const bad = kinds.filter((k) => !SCAN_KINDS.includes(k)); if (bad.length) fail('USAGE', `Unknown scan: ${bad.join(', ')}. Use: ${SCAN_KINDS.join(', ')}`);
      if (flags.only !== undefined && !kinds.length) fail('USAGE', `--only needs at least one scan. Use: ${syntax}`);
      if (kinds.length && flags.all) fail('USAGE', `Give --only or --all, not both. Use: ${syntax}`);
      // Without --only or --all: the scans from before the code scans were added, and every scan the policy requires.
      const run = kinds.length ? kinds : flags.all ? SCAN_KINDS : defaultScanKinds(ctx); const left = SCAN_KINDS.filter((k) => !run.includes(k));
      const r = await runScans(ctx, { kinds: run, audit: { allowBuildTools: flags['allow-build-tools'] === true } }); const g = ctx.store.transact((d, emit) => securityGate(ctx, d, emit));
      show({ scans: r, gate: g, notRun: left }, `${r.map((x) => `${x.kind}: ${x.findings} finding(s), ${x.found} new, ${x.fixed} fixed${x.moved ? `, ${x.moved} continued under a new ID (line changed)` : ''}${x.complete ? '' : ', INCOMPLETE'}`).join('\n')}${left.length && !kinds.length ? `\nNot run: ${left.join(', ')}. The policy does not require them; run them with --all or --only <kinds>` : ''}\n\n${securityText(ctx.state, g)}`); if (!g.ok) process.exitCode = 1; return undefined;
    }
    if (sub === 'accept') { const id = need(words[1], 'A finding ID'); const a = ctx.store.transact((d, emit) => askToAcceptSecurityRisk(ctx, d, emit, id, { reason: str(flags.reason), days: flags.days === undefined ? null : Number(str(flags.days)) })); return print(`Waiting for the user: ${a.id}. Answer: approve ${a.id}. Until the user answers, ${id} still blocks delivery.`); }
    if (sub === 'status' || sub === 'list') { const g = ctx.store.transact((d, emit) => securityGate(ctx, d, emit)); show({ findings: Object.values(ctx.state.security), scans: ctx.state.meta.securityScans ?? {}, gate: g }, securityText(ctx.state, g)); if (!g.ok) process.exitCode = 1; return undefined; }
    if (sub === 'assign') { const id = need(words[1], 'A finding ID'); const f = ctx.store.transact((d, emit) => assignFinding(ctx, d, emit, id, str(flags.owner))); return print(`${f.id} is owned by ${f.owner}.`); }
    return fail('USAGE', `Use: devpilot security [status]   or: devpilot security scan [--only ${SCAN_KINDS.join(',')} | --all] [--allow-build-tools]   or: devpilot security accept <ID> --reason <why> [--days n]   or: devpilot security assign <ID> --owner <name>`);
  },
  // The hash chain of the state journal. Both only read the journal: a break is reported, never repaired.
  audit() {
    const ctx = project(); const sub = words[0];
    if (sub === 'verify') { const r = verifyChain(ctx.store, { anchor: flags.anchor === undefined ? null : need(str(flags.anchor), 'The anchor hash') }); show(r, verifyText(r)); if (!r.ok) process.exitCode = 1; return; }
    if (sub === 'export') { const r = exportAudit(ctx, { since: str(flags.since) || null, out: str(flags.out) || null }); show(r, `${r.records} action(s)${r.since ? ` since ${r.since}` : ''} written to ${r.file}${r.retentionDays ? ` (audit.retentionDays: ${r.retentionDays})` : ''}\nChain: ${r.chain.ok ? 'intact' : `${r.chain.breaks} break(s). See: devpilot audit verify`}. Head hash: ${r.chain.head ?? 'none yet'}`); return; }
    fail('USAGE', 'Use: devpilot audit verify [--anchor <hash>]   or: devpilot audit export [--since <ISO time>] [--out <file>]');
  },
  async doctor() { const found = projectRoot(process.cwd()); const root = found && !found.noSettings ? found.root : null; const r = await doctor(root ? createContext(root) : null, { orphan: found?.noSettings ? found.root : null, repair: !!flags.repair, restore: !!flags['restore-snapshot'] }); show(r, r.map((c) => `${c.ok === true ? 'ok     ' : c.ok === false ? 'PROBLEM' : 'note   '} ${c.name}: ${c.text}`).join('\n')); if (r.some((c) => c.ok === false)) process.exitCode = 1; },
  scan() { const ctx = project(); const r = scanRepository(ctx); print(JSON.stringify(r, null, 2)); if (!r.ok) process.exitCode = 1; },
  checkpoint() { const ctx = project(); const v = ctx.store.verify(); saveCheckpoint(ctx, 'saved with "devpilot checkpoint"', 'Checkpoint saved'); writeDocuments(ctx); print(v.ok ? `Saved. ${v.entries} entries, all intact.` : `Saved, with problems: ${v.problems.join('; ')}`); },
  // CI/CD for the project in this folder, which need not be set up for DevPilot. A dry run unless --write, which only creates new files.
  ci() {
    // The CI failures DevPilot recorded from the provider for open pull requests. Read only.
    if (words[0] === 'failures') { const v = ciView(project().state); return show(v, ciText(v)); }
    need(words[0] === 'generate', 'Use: devpilot ci generate [--provider github|azure] [--write]   or: devpilot ci failures. "generate"'); const found = findRoot(process.cwd()); const root = found ?? process.cwd();
    let config = null; try { config = found ? createContext(root).config : null; } catch { config = null; } // a broken configuration only loses its configured checks
    const r = generatePipelines(root, { provider: str(flags.provider) || null, config, git: new Git(root) }); const written = flags.write ? writePipelines(root, r) : null;
    show({ plan: r.plan, outputs: r.outputs, written }, pipelineText(r, written));
  },
  // Deployment readiness. Nothing here deploys: "authorize" asks the user, "check" runs the configured command and records what it showed.
  async readiness() {
    const ctx = project(); const sub = words[0] ?? 'show';
    if (sub === 'show') { const o = overview(ctx); return show({ readiness: o.readiness, phases: o.phases }, `${readinessText(o.readiness)}\n\n${phaseText(o.phases)}`); }
    if (sub === 'authorize') { const rec = overview(ctx).readiness; const a = ctx.store.transact((d, emit) => requestDeploymentApproval(ctx, d, emit, rec, { environment: str(flags.environment) || null })); return print(`Waiting for the user: ${a.id}. ${a.title}. Only a typed answer counts: approve ${a.id}`); }
    if (sub === 'check') { const rec = await checkDeployment(ctx, need(words[1], '"deployed" or "verified"'), overview(ctx).readiness); show(rec, `${rec.id}: ${rec.ok ? 'confirmed' : `not confirmed: ${rec.why}`}`); if (!rec.ok) process.exitCode = 1; return undefined; }
    return fail('USAGE', 'Use: devpilot readiness [show]   or: devpilot readiness authorize   or: devpilot readiness check deployed|verified');
  },
  // The code against the approved contracts. Exit 1 on drift or an unapproved breaking API change; 3 when a part was not checked, which is never a pass.
  contract() {
    const root = findRoot(process.cwd()) ?? process.cwd(); const git = new Git(root); const files = git.isRepo() ? git.zlist(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).filter((f) => !f.startsWith('.devpilot/')) : [];
    const syntax = `devpilot contract [${PARTS.join('|')}] [--against openapi.json] [--ask]`;
    const sub = words[0] ?? 'all'; if ((sub !== 'all' && !PARTS.includes(sub)) || words.length > 1) fail('USAGE', `Use: ${syntax}`);
    // --against names the newer contract to compare with: it must be given with a file that exists, or nothing is compared.
    const againstFile = valueOf('against', syntax); if (againstFile && !fs.existsSync(path.resolve(againstFile))) fail('USAGE', `${againstFile} does not exist, so it could not be compared. Use: ${syntax}`);
    if (sub === 'routes') { const r = contractDrift(root, { files }); show(r, contractText(r)); process.exitCode = crossLayerExit({ routes: r }) || undefined; return; }
    let ctx = null; try { const found = findRoot(process.cwd()); ctx = found ? createContext(found) : null; if (ctx && (!ctx.store.exists || foreignState(ctx))) ctx = null; } catch { ctx = null; } // without a set-up project only the files are compared
    if (sub === 'features' && !ctx) project();
    const against = againstFile ? { path: path.resolve(againstFile), label: againstFile } : null;
    const r = crossLayer(root, { files, state: ctx?.state ?? null, live: ['github', 'azure-devops'].includes(ctx?.config.delivery?.provider), against, parts: sub === 'all' ? PARTS : [sub] });
    if (flags.ask) {
      const b = [r.breaking?.proposed, r.breaking?.approved].find((x) => x?.checked && x.open); if (!b) fail('NOT_BREAKING', 'There is no unapproved breaking API change to ask about.');
      const pc = project(); const a = pc.store.transact((d, emit) => requestBreakingApproval(pc, d, emit, b)); return print(a.status === 'rejected' ? `${a.id} was rejected for exactly these two versions. Revise the API contract instead.` : `Waiting for the user: ${a.id}. ${a.title}. Only a typed answer counts: approve ${a.id}`);
    }
    show(sub === 'all' ? { ...r.routes, calls: r.calls, models: r.models, breaking: r.breaking, features: r.features } : r, crossLayerText(r, ctx?.state ?? null)); process.exitCode = crossLayerExit(r) || undefined;
  },
  // The knowledge model and the dependency graph. They write only .devpilot/knowledge; the state is read, never changed,
  // except that an impact assessment of requirements is recorded in the journal.
  knowledge() { const ctx = project(); const k = words[0] === 'refresh' ? refreshKnowledge(ctx) : readKnowledge(ctx); show(flags.json && !flags.facts ? { ...k, facts: k.facts.map(({ value, evidence, ...f }) => ({ ...f, evidence: evidence.length })) } : k, knowledgeText(k)); },
  graph() {
    const ctx = project(); const k = refreshKnowledge(ctx); const g = dependencyGraph(ctx, { knowledge: k }); const recheck = ctx.state.meta.recheck ?? {};
    if (words[0] === 'trace') { const t = traceOf(g, need(words[1], 'A requirement ID')); show(t, traceText(t)); if (!t.known || t.gaps.length) process.exitCode = 1; return; }
    show(graphData(g, { knowledge: k, recheck }), graphText(g, { knowledge: k, recheck }));
  },
  // Migration governance. Reads files and Git only, never a database: "verify" runs the configured command, nothing else.
  async migrations() {
    const ctx = project(); const sub = words[0] ?? 'show'; const base = valueOf('base', 'devpilot migrations check [--base <ref>]   or: devpilot migrations authorize <file> | --run [--base <ref>]   or: devpilot migrations verify [--base <ref>]') || null;
    if (sub === 'show' || sub === 'list') { const r = listMigrations(ctx); return show(r, migrationsListText(r)); }
    if (sub === 'check') { const r = checkMigrations(ctx, { base }); show(r, checkText(r, ctx.state)); if (!r.gate.ok) process.exitCode = 1; return undefined; }
    if (sub === 'authorize') { const a = authorizeMigration(ctx, { file: words[1] ?? null, run: flags.run === true, base }); return print(`Waiting for the user: ${a.id}. ${a.title}. Only a typed answer counts: approve ${a.id}`); }
    if (sub === 'verify') { const rec = await verifyMigrations(ctx, { base }); show(rec, migrationRunText(rec)); if (!rec.ok) process.exitCode = 1; return undefined; }
    return fail('USAGE', 'Use: devpilot migrations [show]   or: devpilot migrations check [--base <ref>]   or: devpilot migrations authorize <file> | --run   or: devpilot migrations verify');
  },
  // The local development environment. A dry run unless --write, which only creates files that do not exist.
  env() {
    if (words.length) fail('USAGE', `"${words[0]}" is not part of this command. Use: devpilot env [--write] [--json]`);
    const found = findRoot(process.cwd()); const root = found ?? process.cwd(); const git = new Git(root);
    const plan = planDevEnv(root, { git: git.isRepo() ? git : null }); const written = flags.write ? writeDevEnv(root, plan) : null;
    show({ ...plan, written }, devEnvText(plan, written));
  },
  impact() {
    const ctx = project(); need(words.length, 'An ID or a file'); const k = refreshKnowledge(ctx); const g = dependencyGraph(ctx, { knowledge: k });
    const reqs = words.filter((w) => isRequirement(g, ctx.state, w));
    // A mix of requirements and other words would silently become the general impact of everything named, and a mistyped
    // requirement ID would widen it to every task. Name the words that are not requirements instead.
    if (reqs.length && reqs.length < words.length) { const other = words.filter((w) => !reqs.includes(w)); fail('NOT_A_REQUIREMENT', `${other.join(', ')} ${other.length > 1 ? 'are not requirements' : 'is not a requirement'} of this project, so the impact of ${reqs.join(', ')} was not worked out or recorded. Check the ID (devpilot registry lists them), or ask about requirements and about files or other IDs in separate commands.`); }
    if (reqs.length) { const a = requirementImpact(ctx, ctx.state, words, { graph: g }); const recorded = journalImpact(ctx, a); return show({ ...a, recorded }, `${requirementImpactText(a)}${recorded ? '' : '\nNot recorded in the journal: the state was busy.'}`); }
    const r = impactOf(g, words); show(r, impactText(r));
  },
  log() { const ctx = project(); print(ctx.store.recent(Number(words[0]) || 30).map((e) => `${e.ts.slice(0, 19).replace('T', ' ')}  ${e.summary ?? e.type}`).join('\n')); },
  help() { print(`devpilot <command>

Work        next, run, status, tasks [group], show <ID>, report, log, metrics
Setup       init [--idea "..."] [--requirements file] [--profile name] [--no-design] [--mode autonomous|strict|advisory] [--workflow name], profile [check <file> | export <file>], import <file> [--instructions] [--no-replan], config [set key value], doctor [--repair | --restore-snapshot]
Planning    plan [apply <file> | again], registry, stage retry|accept (accept asks for your typed approval)
            findings [list | carry [SF-n ...] [--to <stage>] | resolve <SF-n> --evidence "..." | accept <SF-n ...> --reason "..."]: review findings of the planning stages
Workflow    mode [show], mode recommend [--goal "..."], mode set auto|quick-fix|feature|full|enterprise|team|audit|recovery
Control     pause, stop, resume [--takeover], activate [disable <plugin>], deactivate, plugins, checkpoint
            restrict [list] | <operation> --evidence "<seen>" | <operation> --by-user --reason "<why>"
            restrict clear <R-n> --evidence "<seen>" | restrict release <R-n> --reason "<why>" (the user types the approval)
Questions   approvals, decisions, decision add, gate request|remove <ID>, blockers, blocker add|analyse|resolve
Tasks       urgent <ID>, hold <ID> [--release], guide <ID> <text>
            files [list], files reassign <file>... --from <task> --to <task> --reason "<why>" (only while the task holding them has no running agent)
Delivery    delivery [check | retry | amend | accept]
            delivery setup [--target <branch>] [--remote <name>]: asks once for your typed approval of the repository, remote, checked-out branch and target.
            After it, verified commits are pushed and added to the pull request, its description is updated, CI failures get corrective tasks,
            and you are told when it is ready for a person to review and merge. Asked again only when one of the four changes. DevPilot never approves or merges
Branch      branch [status], branch adopt (continue on the checked-out branch), branch allow-protected [commit|push], branch allow-worktrees (each asks for your typed approval; DevPilot never creates or switches branches)
Own tools   capabilities, capability run|rollback|off|export
Monitoring  dashboard [stop], team [sync | handoff <task> <developer>]
Knowledge   knowledge [refresh], graph [trace <requirement>], impact <ID or file>... (experimental; an unmapped file widens the answer)
            impact <requirement>...: what a change of the requirement reaches (tasks, findings, tests, approvals, delivery); recorded in the journal
Security    sbom [--format cyclonedx|spdx] [--out file], licenses [--deny id,...], audit-deps [--allow-build-tools] (exit 1 findings, 3 not fully scanned)
            security [status], security scan [--only kinds | --all] [--allow-build-tools] (default: dependencies, licences, secrets and the scans the policy requires)
            security accept <ID> --reason "..." [--days n] (exit 1 while delivery is held), security assign <ID> --owner <name>
            (experimental: the code, container, configuration, auth and external tool scans; they hold delivery only when the policy requires them)
Policy      policy [show], policy check (exit 1 on a violation), policy accept
Templates   template [list] | check | show <name> | apply <name>, config migrate [--write] (dry run by default)
Extensions  extension [list] | enable <id> | disable <id> | remove <id> | run <id> [--input name=value] (experimental)
Audit       audit verify [--anchor <hash>] (exit 1 on a break), audit export [--since ISO] [--out file]
CI/CD       ci generate [--provider github|azure] [--write] (dry run by default; never overwrites), ci failures, contract [routes|calls|models|breaking|features] [--against openapi.json] [--ask] (exit 1 drift; 3 when a part that applies was not checked, or no part applies, e.g. without an approved API contract; experimental)
Readiness   readiness [show], readiness authorize [--environment name], readiness check deployed|verified (runs the configured command; exit 1 when not confirmed)
Migrations  migrations [show], migrations check [--base ref] (exit 1 while delivery is held), migrations authorize <file> | --run, migrations verify (experimental)
Dev env     env [--write] (dry run by default; only creates missing files, installs and starts nothing; experimental)

Add --json for machine-readable output. Approvals are given by the user in the chat: approve A-1`); },
};

try {
  const fn = Object.hasOwn(commands, command) ? commands[command] : null;
  if (!fn) fail('USAGE', `Unknown command "${command}". See: devpilot help`);
  await fn();
} catch (e) {
  if (e instanceof DevPilotError || e.name === 'DevPilotError') { process.stderr.write(`${redact(e.message)}\n`); process.exitCode = e.code === 'USAGE' ? 2 : 1; } else { process.stderr.write(`Unexpected error: ${redact(e.stack ?? e.message)}\n`); process.exitCode = 70; }
}
