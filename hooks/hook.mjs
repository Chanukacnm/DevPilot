// The single entry point for all Claude Code hooks: node hook.mjs <event>. It reads the event as JSON from stdin.
//
// In a project that does not use DevPilot every hook ends at once without output. A failing hook never breaks the
// session: the error is written to .devpilot/logs/hooks.log and shown by "devpilot doctor". Only the checks that guard
// the project (agent starts and protected files) refuse an action, and they say why.
import fs from 'node:fs';
import path from 'node:path';
import { clip, matchesAny, nowIso, redact, toPosix } from '../src/lib/util.mjs';
import { continueSession, createContext, findRoot, foreignState, isCoordinator, leaseHeld, releaseCoordinator } from '../src/lib/context.mjs';
import { fullPath, reachesState, startsSession } from '../src/lib/guard.mjs';
import { shellAfter, shellBefore } from '../src/lib/workspace.mjs';
import { activate } from '../src/lib/activation.mjs';
import { TYPED_ONLY, looksLikeAnswer, parseAnswer, resolveApproval, typed, typedOnly, unclear } from '../src/lib/approvals.mjs';
import { agentLaunched, agentStarted, completeWorker, interruptSession, launchDecision, launchFailed, parseResult, settleAgent, touchWorker, workerLost } from '../src/lib/workers.mjs';
import { applyStage } from '../src/lib/bootstrap.mjs';
import { applyInbox, recordWakeups, saveCheckpoint } from '../src/lib/engine.mjs';
import { desktopNotices, takeNotices } from '../src/lib/notify.mjs';
import { briefing, isContinuePrompt, stopDecision } from '../src/lib/continuation.mjs';
import { autoRefreshKnowledge } from '../src/lib/knowledge.mjs';

const out = (v) => { process.stdout.write(JSON.stringify(v)); };
const context = (event, text) => { if (text) out({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }); };
const deny = (reason) => out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

const plain = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const active = (ctx) => ctx.state.meta.activation?.status === 'ACTIVE';
const bump = (ctx, key) => ctx.store.transact((d) => { d.meta.metrics = { ...d.meta.metrics, [key]: (d.meta.metrics?.[key] ?? 0) + 1 }; });

// Git commands that would bypass the engine. Agents work in their own copy and only the engine commits.
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const GIT_CHANGE = new RegExp(String.raw`(?:^|[\s;&|("'\`/\\])git(?:\.exe)?["']?(?:\s+(?:-[cC]\s+${VALUE}|--(?:git-dir|work-tree|namespace|exec-path)(?:=|\s+)${VALUE}|--?[\w-]+(?:=${VALUE})?))*\s+["']?(?:commit|push|pull|reset|restore|rebase|stash|checkout|switch|merge|cherry-pick|revert|clean|rm|mv|worktree|branch\s+-[dDmMf]|tag|update-ref|symbolic-ref|reflog|am|apply\s+--index|config\s+(?!--(?:get|list)|-l\b))\b`, 'i');
const STATE = /(^|\/)\.devpilot\/(?!docs\/)/i;
// Saved state is changed by the engine only, and hooks are started by Claude Code only. This stops mistakes and plain
// attempts. It cannot stop a program that hides what it does, because agents run with the rights of the user.
// The second form sees spellings that put the words together only when the shell runs: quotes, escapes and variables.
// Working copies and documents of the plugin are ordinary work, so they are left out first.
const flat = (c, slash) => String(c).replace(/\\/g, slash ? '/' : '').replace(/["'`^]/g, '').replace(/\/\.(?=\/)/g, '').replace(/\.devpilot\/+(?:worktrees|docs)\/[^\s;|&]*/gi, (w) => (/(^|\/)\.\.(\/|$)|[*?[\]{]/.test(w) ? w : ' '));
const EVENT = '(?:session-start|user-prompt|pre-tool|post-tool|agent-start|agent-stop|pre-compact|config-change|session-end)';
const FORGED_FLAT = new RegExp(String.raw`hooks/+hook(?:\.mjs)?(?![\w.])|^(?=[\s\S]*\b(?:node|hook)\b)(?=[\s\S]*(?:^|[\s=;|&(])${EVENT}(?=$|[\s;|&)]))|\.devpilot/+(?:state|inbox)\b|\$?(\w+)\s*=\s*\.devpilot\b[\s\S]*\$\{?\1\}?/+(?:state|inbox)\b`, 'i');
const forged = (c) => FORGED.test(String(c ?? '')) || FORGED_FLAT.test(flat(c ?? '', false)) || FORGED_FLAT.test(flat(c ?? '', true));
const FORGED = /\bhook\.mjs\b[^|;&\n]*\b(?:session-start|user-prompt|pre-tool|post-tool|agent-start|agent-stop|pre-compact|stop|config-change|session-end)\b|\.devpilot[\\/]+(?:state|inbox)\b|devpilot-id\b/i;

/** An agent of the plugin whose start was not reported is matched to its ticket at its first step. */
function lateStart(ctx, e) {
  if (e.agent_id && active(ctx) && /^devpilot:/.test(String(e.agent_type ?? '')) && !Object.values(ctx.state.workers).some((x) => x.agentId === e.agent_id) && isCoordinator(ctx)) agentStarted(ctx, { agentId: e.agent_id, agentType: e.agent_type });
}
/**
 * A generated agent declares its tools, and the policy can limit each kind of worker. MultiEdit and NotebookEdit count as
 * Edit, PowerShell as Bash. Edits, shell commands, WebFetch and WebSearch are checked; Read, Grep and Glob are not.
 */
const outsideTools = (w, tool) => Array.isArray(w.tools) && (w.tools.length > 0 || !!w.policyTools) && !w.tools.includes({ MultiEdit: 'Edit', NotebookEdit: 'Edit', PowerShell: 'Bash' }[tool] ?? tool);
const toolsText = (w, tool) => (w.policyTools ? `The policy allows ${w.stage ? 'a stage agent' : `a ${w.role}`} only these tools: ${w.policyTools.join(', ') || 'none'}. ${tool} is not one of them, so say in your result what is missing.` : `Your specialization ${w.profile} does not use ${tool}. Work with the tools it names, or say in your result what is missing.`);
const WEB = ['WebFetch', 'WebSearch'];
const last = (ctx, agent) => Object.values(ctx.state.workers).filter((x) => x.agentId === agent).at(-1) ?? null;
const WITHDRAWN = (w) => `Your assignment ${w.id} is over (${w.status}${w.note ? `: ${clip(w.note, 200)}` : ''}). Its work may have been handed to another agent, so change nothing more. Stop and say so in one sentence.`;

/** Hand over what an agent returned, or ask it to correct its answer. */
function finished(ctx, e) {
  const text = e.last_assistant_message ?? ''; const result = parseResult(text); const w = Object.values(ctx.state.workers).find((x) => x.agentId === e.agent_id && ['running', 'reserved'].includes(x.status));
  if (!result && (!w || w.untracked)) { if (w) workerLost(ctx, e.agent_id, 'finished'); return; }
  const own = result && (result.ticket === w?.id || !w || ctx.state.workers[result.ticket]?.agent === w.agent);
  const r = own ? completeWorker(ctx, result.ticket, result, { runtime: true, agentId: e.agent_id, applyStage }) : { accepted: false, reason: `Your final message must contain the JSON result for ${w?.id}.` };
  if (r.accepted || r.final) return;
  const tries = ctx.store.transact((d) => { const x = d.workers[result?.ticket] ?? d.workers[w?.id]; if (!x) return 99; x.corrections = (x.corrections ?? 0) + 1; x.note = clip(r.reason, 600); return x.corrections; });
  if (tries <= 3) return out({ decision: 'block', reason: `DevPilot could not accept the result. ${r.reason}\n\nCorrect it and send the complete JSON block again.` });
  workerLost(ctx, e.agent_id, `no usable result after ${tries - 1} corrections: ${clip(r.reason, 300)}`);
}

const sharedItem = (ctx, w) => { const item = w.status === 'running' && ctx.state.items[w.item]; return item && !item.workspace ? item : null; };
/** In the shared folder, an edit the agent made (reported after it succeeded) tells its changes apart from the user's. */
function noteEdit(ctx, e) {
  const w = Object.values(ctx.state.workers).find((x) => x.agentId === e.agent_id && x.status === 'running' && !x.untracked); const item = w && sharedItem(ctx, w);
  let files = [];
  if (['Bash', 'PowerShell'].includes(e.tool_name)) {
    // Another agent of the shared folder may have saved a file meanwhile: what it edited or its task names stays its own.
    const others = Object.values(ctx.state.workers).filter((x) => x.agentId !== e.agent_id && x.status === 'running' && !x.untracked).map((x) => sharedItem(ctx, x)).filter(Boolean);
    files = (shellAfter(ctx, `${e.agent_id}-${e.tool_use_id ?? ''}`) ?? []).filter((f) => !others.some((o) => (o.edited ?? []).includes(f) || (matchesAny(f, o.files ?? []) && !(item && matchesAny(f, item.files ?? []))))); 
  } else {
    const file = e.tool_input?.file_path ?? e.tool_input?.notebook_path; if (!['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(e.tool_name) || !file) return;
    // The name as it is on disk: an edit of src/Base.mjs is one of src/base.mjs on Windows.
    const real = (p) => { try { return fs.realpathSync.native(p); } catch { return fullPath(p); } };
    files = [toPosix(path.relative(real(ctx.root), real(path.resolve(e.cwd ?? ctx.root, file))))];
  }
  const add = item ? files.filter((f) => !(item.edited ?? []).includes(f)) : [];
  if (add.length) ctx.store.transact((d) => { const i = d.items[item.id]; if (i) i.edited = [...new Set([...(i.edited ?? []), ...add])].slice(-300); });
}

/** True only when the saved summary can be read and says that orchestration is off. */
function inactive(root) {
  try { const s = JSON.parse(fs.readFileSync(path.join(root, '.devpilot', 'state', 'snapshot.json'), 'utf8')); const a = (s.state ?? s).meta?.activation; return !!a && a.status !== 'ACTIVE'; } catch { return false; }
}

const handlers = {
  'session-start'(ctx, e) {
    if (ctx.state.meta.activation?.status !== 'ACTIVE') return;
    const same = continueSession(ctx); // after "/clear" or a resume the same process goes on with a new session ID
    // Plugins, hooks and agents are loaded when a session starts, so this is the moment to confirm what really runs.
    activate(ctx, { sessionStarted: e.source !== 'compact' });
    if (['startup', 'resume'].includes(e.source) && !same && isCoordinator(ctx)) ctx.store.transact((d, emit) => interruptSession(ctx, d, emit));
    if (isCoordinator(ctx)) recordWakeups(ctx); // interrupted agents no longer count as awaited
    context('SessionStart', briefing(ctx, e.source));
    // The knowledge model is brought up to date within a second; a refresh already running is not waited for. Never fails the start.
    if (e.source !== 'compact') autoRefreshKnowledge(ctx, { trigger: `session ${e.source ?? 'start'}`, budgetMs: 1000 });
  },

  'user-prompt'(ctx, e) {
    const text = typed(e.prompt); const a = parseAnswer(text);
    // While a session coordinates the project, answers are taken only there. A session started from a command inside it
    // (claude -p "approve ...") is another session and cannot answer for the user.
    if (a && leaseHeld(ctx, ctx.state) && !isCoordinator(ctx) && !continueSession(ctx)) return context('UserPromptSubmit', `Not recorded: another session coordinates this project, so ${a.ids.join(', ')} can only be answered there.`);
    if (a) {
      const done = []; const bad = [];
      ctx.store.transact((d, emit) => { for (const id of a.ids) { try { const doubt = a.answer === 'approved' && d.approvals[id]?.status === 'pending' ? unclear(d.approvals[id], a.note) : null; if (doubt) { bad.push(doubt); continue; } const r = resolveApproval(ctx, d, emit, id, a.answer, { source: 'user-prompt', session: ctx.session, text, note: a.note }); (r.changed ? done : bad).push(r.changed ? `${id} (${r.approval.title})${r.waiting ? `, which still needs ${r.waiting} before it counts` : ''}` : `${id} was already ${r.approval.status}`); } catch (x) { bad.push(x.message); } } });
      if (a.answer === 'approved' && a.ids.some((id) => ctx.state.approvals[id]?.kind === 'plugin' && ctx.state.approvals[id].status === 'approved')) activate(ctx);
      return context('UserPromptSubmit', `${done.length ? `The user ${a.answer} ${done.join(', ')}. This is recorded. Now run "devpilot next" and continue.` : ''}${bad.length ? ` Not recorded: ${bad.join('; ')}` : ''}`.trim());
    }
    if (active(ctx) && isCoordinator(ctx) && isContinuePrompt(text)) { bump(ctx, 'manualContinues'); context('UserPromptSubmit', 'Run "devpilot next" to continue from the saved state.'); }
  },

  'pre-tool'(ctx, e) {
    const tool = e.tool_name; const input = e.tool_input ?? {}; const agent = e.agent_id ?? null;
    lateStart(ctx, e);
    if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(tool)) {
      const file = input.file_path ?? input.notebook_path; if (!file) return;
      const rel = toPosix(path.relative(fullPath(ctx.root), fullPath(path.resolve(e.cwd ?? ctx.root, file))));
      if (STATE.test(`/${rel}`) && !(agent ? /^\.devpilot\/worktrees\//i : /^\.devpilot\/(worktrees\/|config\.json$)/i).test(rel)) return deny('DevPilot keeps its records here and changes them only itself. Use the "devpilot" command.');
      const w = agent ? settleAgent(ctx, agent, path.resolve(e.cwd ?? ctx.root, file)) ?? last(ctx, agent) : null;
      if ((!w || w.untracked) && /^devpilot:/.test(String(e.agent_type ?? '')) && active(ctx)) return deny('This agent has no current assignment of DevPilot, so it changes nothing. Stop and say so in one sentence.');
      if (!w || w.untracked) return;
      if (w.status !== 'running') return deny(WITHDRAWN(w));
      if (w.role === 'reviewer') return deny('A reviewer does not change files. Report a finding instead.');
      if (outsideTools(w, tool)) return deny(toolsText(w, tool));
      const item = ctx.state.items[w.item];
      // An agent that has not yet shown which ticket it holds may hold another of the same type, so no folder is named.
      const twin = !w.bound && Object.values(ctx.state.workers).some((x) => x.id !== w.id && x.agent === w.agent && x.toolUseId && ['reserved', 'running'].includes(x.status));
      if (item?.workspace && !rel.toLowerCase().startsWith(`${item.workspace}/`.toLowerCase())) return deny(!twin ? `Work on ${item.id} belongs in ${path.join(ctx.root, item.workspace)}. This file is outside it.` : 'Work only in the folder that your packet names. Read your packet first.');
      if (w.stage && !rel.toLowerCase().startsWith('.devpilot/docs/')) return deny('In this stage only documents in .devpilot/docs are written.');
      return;
    }
    // Fetching or searching the web: refused only for an agent of DevPilot whose policy or specialization leaves it out.
    if (WEB.includes(tool)) {
      if (!agent) return;
      const w = last(ctx, agent); if (!w || w.untracked || !['running', 'reserved'].includes(w.status)) return;
      if (outsideTools(w, tool)) return deny(toolsText(w, tool));
      return;
    }
    if (tool === 'AskUserQuestion') { if (input.answers && Object.keys(input.answers).length) deny('Only the user answers questions. Ask again without answers.'); return; }
    if (['CronCreate', 'ScheduleWakeup', 'SendMessage', 'RemoteTrigger'].includes(tool)) { if (looksLikeAnswer(JSON.stringify(input))) deny('An answer to an approval request can only be typed or chosen by the user. It cannot be scheduled or sent.'); return; }
    if (['Agent', 'Task'].includes(tool)) {
      if (!active(ctx) || !(isCoordinator(ctx) || agent)) return;
      const parent = agent ? Object.values(ctx.state.workers).find((x) => x.agentId === agent && !x.untracked) : null;
      if (parent) return deny('Agents of DevPilot do not start further agents. Do the work yourself, or say in your result what is missing.');
      const r = launchDecision(ctx, { prompt: input.prompt, agentType: input.subagent_type, toolUseId: e.tool_use_id, model: input.model });
      if (!r.allow) deny(r.reason);
      return;
    }
    if (['Bash', 'PowerShell'].includes(tool) && active(ctx) && startsSession(input.command)) return deny('Starting another Claude Code session from a command is not allowed while DevPilot runs: nobody would coordinate it, and it could answer approvals that only the user gives. Do the work in this session.');
    if (['Bash', 'PowerShell'].includes(tool) && (forged(input.command) || reachesState(input.command, e.cwd, ctx.root, 0, !!agent))) return deny('Saved state and hooks of DevPilot are not used from the command line. To read, use "devpilot show" or "devpilot log". Only the user can approve.');
    if (['Bash', 'PowerShell'].includes(tool) && agent) {
      // Where the agent works, or its packet, shows its ticket. A command that names another copy proves nothing.
      const c = String(input.command ?? ''); let w = e.cwd ? settleAgent(ctx, agent, path.resolve(e.cwd)) : null; if (!w?.bound) w = settleAgent(ctx, agent, c, { packetOnly: true }) ?? w; w = w ?? last(ctx, agent); const ours = /^devpilot:/.test(String(e.agent_type ?? ''));
      if ((!w || w.untracked) && !(ours && active(ctx))) return;
      if (w && !w.untracked && w.status !== 'running') return deny(WITHDRAWN(w));
      if (w && !w.untracked && outsideTools(w, tool)) return deny(toolsText(w, tool));
      if (GIT_CHANGE.test(c)) return deny('DevPilot makes commits and pushes itself after verification. Leave your changes in the working folder.');
      if (/\bdevpilot\b(?!\s+(capability\s+run|status|show|help))/.test(c.replace(/\.devpilot|devpilot-/g, ''))) return deny('Only the coordinator runs this command. Report your result in your final message.');
      if (w && !w.untracked && sharedItem(ctx, w)) { try { shellBefore(ctx, `${agent}-${e.tool_use_id ?? ''}`); } catch { /* without a note the command's files count as the user's */ } }
    }
  },

  'post-tool'(ctx, e) {
    if (e.agent_id) { lateStart(ctx, e); touchWorker(ctx, e.agent_id); noteEdit(ctx, e); }
    // Reading its packet shows which ticket an agent holds. Reading other files shows nothing about that.
    if (e.agent_id && e.tool_name === 'Read' && e.tool_input?.file_path) { settleAgent(ctx, e.agent_id, path.resolve(e.cwd ?? ctx.root, String(e.tool_input.file_path)), { packetOnly: true }); return; }
    if (['Agent', 'Task'].includes(e.tool_name)) { if (active(ctx)) agentLaunched(ctx, { toolUseId: e.tool_use_id, agentId: e.tool_response?.agentId ?? null }); return; }
    if (e.tool_name !== 'AskUserQuestion') return;
    const answers = e.tool_response?.answers ?? {}; const told = [];
    for (const [q, v] of Object.entries(answers)) {
      // The question has to show what is approved: the ID and the title. Other dialogs never count as an approval.
      const id = /\b(A-\d{1,6})\b/.exec(q)?.[1]; const ap = ctx.state.approvals[id]; if (!ap || !plain(q).includes(plain(ap.title))) continue;
      // An agent puts the dialog together. The scope's title is the same for every plan, and a design, a deployment, a
      // weaker policy or an accepted security risk needs the user's own words, so none of them is answered in a dialog.
      if (typedOnly(ap.kind)) { told.push(`not ${id}: ${TYPED_ONLY[ap.kind]} is approved only by typing "approve ${id}"`); continue; } const value = [v].flat().join(', ');
      const yes = /^\s*approved?\b/i.test(value); const no = /^\s*(reject|decline)d?\b/i.test(value); if (!yes && !no) continue;
      if (yes && unclear(ap, value.replace(/^\s*approved?[\s:,-]*/i, '').replace(/^\((?:recommended)\)$/i, ''))) continue;
      ctx.store.transact((d, emit) => { const r = resolveApproval(ctx, d, emit, id, yes ? 'approved' : 'rejected', { source: 'user-question', session: ctx.session, text: `${q} → ${value}`, note: value.replace(/^\s*(approve|reject|decline)d?[\s:,-]*/i, '') }); if (r.changed) told.push(`${id} ${r.approval.status}`); });
    }
    if (told.length) context('PostToolUse', `Recorded: ${told.join(', ')}. Run "devpilot next".`);
  },

  'tool-failed'(ctx, e) {
    if (e.agent_id && ['Bash', 'PowerShell'].includes(e.tool_name)) return noteEdit(ctx, e); // a failing command may have changed files too
    if (active(ctx) && ['Agent', 'Task'].includes(e.tool_name)) launchFailed(ctx, e.tool_use_id);
  },
  // SubagentStart has no model field in the documented input. If Claude Code ever sends one, it is recorded as reported.
  'agent-start'(ctx, e) { if (active(ctx) && isCoordinator(ctx)) agentStarted(ctx, { agentId: e.agent_id, agentType: e.agent_type, model: typeof e.model === 'string' ? e.model : null }); },

  'agent-stop'(ctx, e) {
    // Kept until the result is handed over. If the state is locked too long or this process is stopped, the next step uses the file.
    const box = path.join(ctx.root, '.devpilot', 'inbox'); const file = path.join(box, `${String(e.agent_id ?? '').replace(/[^\w-]/g, '_')}.json`);
    if (!Object.values(ctx.state.workers).some((x) => x.agentId === e.agent_id && !x.untracked) && !parseResult(e.last_assistant_message)) return finished(ctx, e);
    fs.mkdirSync(box, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ agentId: e.agent_id, pid: process.pid, at: nowIso(), text: e.last_assistant_message ?? '' }));
    try { finished(ctx, e); } catch (x) {
      if (x.code === 'LOCKED') throw x; // the file stays for the next step
      workerLost(ctx, e.agent_id, `its result could not be used: ${clip(x.message, 300)}`); fs.rmSync(file, { force: true }); throw x;
    }
    fs.rmSync(file, { force: true });
  },
  'pre-compact'(ctx) { if (active(ctx)) saveCheckpoint(ctx, 'before the conversation was shortened', 'State checked before the conversation is shortened'); },
  stop(ctx) {
    if (active(ctx) && isCoordinator(ctx)) applyInbox(ctx);
    const r = stopDecision(ctx); const mine = active(ctx) && isCoordinator(ctx); if (mine) desktopNotices(ctx);
    const news = mine ? takeNotices(ctx, 'chat').map((n) => n.text) : [];
    if (r.block || news.length) out({ ...(r.block ? { decision: 'block', reason: r.reason } : {}), ...(news.length ? { systemMessage: `DevPilot\n${news.slice(0, 8).map((t) => `- ${t}`).join('\n')}${news.length > 8 ? `\n- and ${news.length - 8} more: /devpilot:status` : ''}` } : {}) });
  },
  'config-change'(ctx) { if (active(ctx)) activate(ctx); },
  'session-end'(ctx, e) { if (active(ctx) && e.reason !== 'clear') { ctx.store.transact((d, emit) => { if (d.meta.coordinator?.session === ctx.session) interruptSession(ctx, d, emit); }); releaseCoordinator(ctx, `session ended (${e.reason ?? 'unknown'})`); } },
};

// The tools of an agent of the plugin that are refused when its step cannot be checked.
const GUARDED = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Bash', 'PowerShell', ...WEB];
// Shorter than the time limits in hooks.json, so that a hook can still say what went wrong.
const WAIT = { 'user-prompt': 40_000, 'agent-stop': 40_000 };
const event = process.argv[2]; let root = null; let e = {};
try {
  const raw = fs.readFileSync(0, 'utf8'); e = raw.trim() ? JSON.parse(raw) : {};
  root = findRoot(e.cwd ?? process.cwd()) ?? (process.env.CLAUDE_PROJECT_DIR ? findRoot(process.env.CLAUDE_PROJECT_DIR) : null);
  if (root && handlers[event]) { const ctx = createContext(root, { session: e.session_id }); ctx.store.lockWaitMs = WAIT[event] ?? 8_000; if (ctx.store.exists) {
    // State that came with a cloned or copied repository was not approved here. Nothing is done with it.
    if (!foreignState(ctx)) handlers[event](ctx, e);
    // The copy ID of an active project is gone or changed: an agent of the plugin changes nothing until "devpilot doctor" has looked.
    else if (event === 'pre-tool' && ctx.state.meta.copy && ctx.state.meta.activation?.status === 'ACTIVE' && /^devpilot:/.test(String(e.agent_type ?? '')) && GUARDED.includes(e.tool_name)) deny('The saved state of DevPilot does not match this copy of the project any more, so this agent changes nothing. Stop and say so; the user runs "devpilot doctor".');
    else if (event === 'session-start') out({ systemMessage: 'DevPilot: the saved state in .devpilot did not come from this copy of the project, so it is ignored. To work here, delete .devpilot/state and run /devpilot:start.' });
  } }
} catch (err) {
  try { if (root) { const f = path.join(root, '.devpilot', 'logs', 'hooks.log'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, `${nowIso()} ${event}: ${redact(clip(err.stack ?? err.message, 1500)).replace(/\n\s*/g, ' | ')}\n`); } } catch { /* nothing else can be done here */ }
  process.stderr.write(`DevPilot hook "${event}" failed: ${redact(err.message)}\n`);
  // An agent of the plugin whose step could not be checked does not change anything, unless the last saved summary shows
  // that DevPilot is not active here. Other tools and the user's own work go on.
  if (event === 'pre-tool' && root && !inactive(root) && e.agent_id && /^devpilot:/.test(String(e.agent_type ?? '')) && GUARDED.includes(e.tool_name)) deny(`DevPilot could not check this step (${clip(redact(err.message), 200)}). ${err.code === 'LOCKED' ? 'Try again in a moment.' : 'Stop and say so in one sentence. The user can run "devpilot doctor".'}`);
  // An approval typed while DevPilot's state is locked (an extension run holds it) cannot be recorded. The prompt is held
  // back with the reason, so the answer is not taken as given; the user types it again once the work is done.
  else if (event === 'user-prompt' && err.code === 'LOCKED' && looksLikeAnswer(typed(e.prompt))) out({ decision: 'block', reason: 'DevPilot could not record this answer: its state is locked, for example while an extension runs. Nothing was approved or rejected. Type the answer again when that work is done.' });
  else process.exitCode = 1; // shown to the user, does not block
}
