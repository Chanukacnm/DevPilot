// The single entry point for all Claude Code hooks: node hook.mjs <event>. It reads the event as JSON from stdin.
//
// In a project that does not use DevPilot Flow every hook ends at once without output. A failing hook never breaks the
// session: the error is written to .devpilot/logs/hooks.log and shown by "devpilot doctor". Only the checks that guard
// the project (agent starts and protected files) refuse an action, and they say why.
import fs from 'node:fs';
import path from 'node:path';
import { clip, nowIso, redact, toPosix } from '../src/lib/util.mjs';
import { createContext, findRoot, releaseCoordinator } from '../src/lib/context.mjs';
import { activate } from '../src/lib/activation.mjs';
import { parseAnswer, resolveApproval } from '../src/lib/approvals.mjs';
import { agentStarted, completeWorker, interruptSession, launchDecision, parseResult, touchWorker, workerLost } from '../src/lib/workers.mjs';
import { applyStage } from '../src/lib/bootstrap.mjs';
import { desktopNotices, takeNotices } from '../src/lib/notify.mjs';
import { briefing, isContinuePrompt, stopDecision } from '../src/lib/continuation.mjs';

const out = (v) => { process.stdout.write(JSON.stringify(v)); };
const context = (event, text) => { if (text) out({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }); };
const deny = (reason) => out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

const active = (ctx) => ctx.state.meta.activation?.status === 'ACTIVE';
const isCoordinator = (ctx) => { const c = ctx.state.meta.coordinator; return !!c && c.session === ctx.session && !c.released; };
const bump = (ctx, key) => ctx.store.transact((d) => { d.meta.metrics = { ...d.meta.metrics, [key]: (d.meta.metrics?.[key] ?? 0) + 1 }; });

// Git commands that would bypass the engine. Agents work in their own copy and only the engine commits.
const GIT_CHANGE = /\bgit\b(?:\s+(?:-[cC]\s+\S+|--[\w-]+(?:=\S+)?))*\s+(commit|push|reset|rebase|stash|checkout|switch|merge|cherry-pick|revert|clean|worktree|branch\s+-[dDmM]|tag|update-ref|am|apply\s+--index)\b/;
const STATE = /(^|\/)\.devpilot\/(?!docs\/)/;

const handlers = {
  'session-start'(ctx, e) {
    if (ctx.state.meta.activation?.status !== 'ACTIVE') return;
    // Plugins, hooks and agents are loaded when a session starts, so this is the moment to confirm what really runs.
    activate(ctx, { sessionStarted: e.source !== 'compact' });
    if (['startup', 'resume', 'clear'].includes(e.source) && isCoordinator(ctx) && e.source !== 'clear') ctx.store.transact((d, emit) => interruptSession(ctx, d, emit));
    context('SessionStart', briefing(ctx, e.source));
  },

  'user-prompt'(ctx, e) {
    const text = String(e.prompt ?? ''); const a = parseAnswer(text);
    if (a) {
      const done = []; const bad = [];
      ctx.store.transact((d, emit) => { for (const id of a.ids) { try { const r = resolveApproval(ctx, d, emit, id, a.answer, { source: 'user-prompt', session: ctx.session, text, note: a.note }); (r.changed ? done : bad).push(r.changed ? `${id} (${r.approval.title})` : `${id} was already ${r.approval.status}`); } catch (x) { bad.push(x.message); } } });
      return context('UserPromptSubmit', `${done.length ? `The user ${a.answer} ${done.join(', ')}. This is recorded. Now run "devpilot next" and continue.` : ''}${bad.length ? ` Not recorded: ${bad.join('; ')}` : ''}`.trim());
    }
    if (active(ctx) && isCoordinator(ctx) && isContinuePrompt(text)) { bump(ctx, 'manualContinues'); context('UserPromptSubmit', 'Run "devpilot next" to continue from the saved state.'); }
  },

  'pre-tool'(ctx, e) {
    const tool = e.tool_name; const input = e.tool_input ?? {}; const agent = e.agent_id ?? null;
    if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(tool)) {
      const file = input.file_path ?? input.notebook_path; if (!file) return;
      const rel = toPosix(path.relative(ctx.root, path.resolve(e.cwd ?? ctx.root, file)));
      if (STATE.test(`/${rel}`) && !/^\.devpilot\/(worktrees|config\.json)/.test(rel)) return deny('DevPilot Flow keeps its records here and changes them only itself. Use the "devpilot" command.');
      const w = agent ? Object.values(ctx.state.workers).find((x) => x.agentId === agent && x.status === 'running') : null;
      if (!w) return;
      if (w.role === 'reviewer') return deny('A reviewer does not change files. Report a finding instead.');
      const item = ctx.state.items[w.item];
      if (item?.workspace && !rel.startsWith(`${item.workspace}/`)) return deny(`Work on ${item.id} belongs in ${path.join(ctx.root, item.workspace)}. This file is outside it.`);
      if (w.stage && !rel.startsWith('.devpilot/docs/')) return deny('In this stage only documents in .devpilot/docs are written.');
      return;
    }
    if (['Agent', 'Task'].includes(tool)) {
      if (!active(ctx) || !(isCoordinator(ctx) || agent)) return;
      const parent = agent ? Object.values(ctx.state.workers).find((x) => x.agentId === agent && !x.untracked) : null;
      if (parent) return deny('Agents of DevPilot Flow do not start further agents. Do the work yourself, or say in your result what is missing.');
      const r = launchDecision(ctx, { prompt: input.prompt, agentType: input.subagent_type, toolUseId: e.tool_use_id });
      if (!r.allow) deny(r.reason);
      return;
    }
    if (['Bash', 'PowerShell'].includes(tool) && agent && Object.values(ctx.state.workers).some((x) => x.agentId === agent && x.status === 'running' && !x.untracked)) {
      const c = String(input.command ?? '');
      if (GIT_CHANGE.test(c)) return deny('DevPilot Flow makes commits and pushes itself after verification. Leave your changes in the working folder.');
      if (/\bdevpilot\b(?!\s+(capability\s+run|status|show|help))/.test(c.replace(/\.devpilot|devpilot-/g, ''))) return deny('Only the coordinator runs this command. Report your result in your final message.');
    }
  },

  'post-tool'(ctx, e) {
    if (e.agent_id) touchWorker(ctx, e.agent_id);
    if (e.tool_name !== 'AskUserQuestion') return;
    // An answer counts only when the user gave it. If the model put answers into its own question, nothing is recorded.
    if (e.tool_input?.answers && Object.keys(e.tool_input.answers).length) return;
    const answers = e.tool_response?.answers ?? {}; const told = [];
    for (const [q, v] of Object.entries(answers)) {
      const id = /\b(A-\d{1,6})\b/.exec(q)?.[1]; if (!id) continue; const value = [v].flat().join(', ');
      const yes = /^\s*approve\b/i.test(value); const no = /^\s*(reject|decline)\b/i.test(value); if (!yes && !no) continue;
      ctx.store.transact((d, emit) => { const r = resolveApproval(ctx, d, emit, id, yes ? 'approved' : 'rejected', { source: 'user-question', session: ctx.session, text: `${q} → ${value}`, note: value.replace(/^\s*(approve|reject|decline)d?[\s:,-]*/i, '') }); if (r.changed) told.push(`${id} ${r.approval.status}`); });
    }
    if (told.length) context('PostToolUse', `Recorded: ${told.join(', ')}. Run "devpilot next".`);
  },

  'agent-start'(ctx, e) { if (active(ctx) && isCoordinator(ctx)) agentStarted(ctx, { agentId: e.agent_id, agentType: e.agent_type }); },

  'agent-stop'(ctx, e) {
    const text = e.last_assistant_message ?? ''; const result = parseResult(text); const w = Object.values(ctx.state.workers).find((x) => x.agentId === e.agent_id && ['running', 'reserved'].includes(x.status));
    if (!result && (!w || w.untracked)) { if (w) workerLost(ctx, e.agent_id, 'finished'); return; }
    const own = result && (result.ticket === w?.id || !w || ctx.state.workers[result.ticket]?.agent === w.agent);
    const r = own ? completeWorker(ctx, result.ticket, result, { runtime: true, agentId: e.agent_id, applyStage }) : { accepted: false, reason: `Your final message must contain the JSON result for ${w?.id}.` };
    if (r.accepted || r.final) return;
    const tries = ctx.store.transact((d) => { const x = d.workers[result?.ticket] ?? d.workers[w?.id]; if (!x) return 99; x.corrections = (x.corrections ?? 0) + 1; x.note = clip(r.reason, 600); return x.corrections; });
    if (tries <= 3) return out({ decision: 'block', reason: `DevPilot Flow could not accept the result. ${r.reason}\n\nCorrect it and send the complete JSON block again.` });
    workerLost(ctx, e.agent_id, `no usable result after ${tries - 1} corrections: ${clip(r.reason, 300)}`);
  },

  'pre-compact'(ctx) { if (active(ctx)) ctx.store.transact((d, emit) => { d.meta.checkpoint = { at: nowIso(), session: ctx.session, head: ctx.git.head() }; emit('checkpoint.saved', { summary: 'State checked before the conversation is shortened' }); }); },
  stop(ctx) {
    const r = stopDecision(ctx); const mine = active(ctx) && isCoordinator(ctx); if (mine) desktopNotices(ctx);
    const news = mine ? takeNotices(ctx, 'chat').map((n) => n.text) : [];
    if (r.block || news.length) out({ ...(r.block ? { decision: 'block', reason: r.reason } : {}), ...(news.length ? { systemMessage: `DevPilot Flow\n${news.slice(0, 8).map((t) => `- ${t}`).join('\n')}${news.length > 8 ? `\n- and ${news.length - 8} more: /devpilot:status` : ''}` } : {}) });
  },
  'config-change'(ctx) { if (active(ctx)) activate(ctx); },
  'session-end'(ctx, e) { if (active(ctx) && e.reason !== 'clear') { ctx.store.transact((d, emit) => { if (d.meta.coordinator?.session === ctx.session) interruptSession(ctx, d, emit); }); releaseCoordinator(ctx, `session ended (${e.reason ?? 'unknown'})`); } },
};

const event = process.argv[2]; let root = null;
try {
  const raw = fs.readFileSync(0, 'utf8'); const e = raw.trim() ? JSON.parse(raw) : {};
  root = findRoot(e.cwd ?? process.cwd()) ?? (process.env.CLAUDE_PROJECT_DIR ? findRoot(process.env.CLAUDE_PROJECT_DIR) : null);
  if (root && handlers[event]) { const ctx = createContext(root, { session: e.session_id }); if (ctx.store.exists) handlers[event](ctx, e); }
} catch (err) {
  try { if (root) { const f = path.join(root, '.devpilot', 'logs', 'hooks.log'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, `${nowIso()} ${event}: ${redact(clip(err.stack ?? err.message, 1500)).replace(/\n\s*/g, ' | ')}\n`); } } catch { /* nothing else can be done here */ }
  process.stderr.write(`DevPilot Flow hook "${event}" failed: ${redact(err.message)}\n`);
  process.exitCode = 1; // shown to the user, does not block
}
