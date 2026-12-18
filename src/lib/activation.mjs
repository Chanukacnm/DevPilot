// Activation, and living beside other plugins.
//
// DevPilot Flow works the same way whether or not another orchestration plugin is present. It prefers to be the only one
// and can turn off an optional competitor for this project when the user has agreed. A competitor that stays on is
// reported, not obeyed and not fought: being enabled is not the same as controlling this project's work.
//
//   STANDALONE               no competing plugin was found
//   EXCLUSIVE                competitors are off, confirmed by a session that started after the change
//   INDEPENDENT_COEXISTENCE  a competitor stays on; DevPilot Flow uses only its own workflow and state
//   CONFLICT_RESTRICTED      something was seen to stop a specific operation; everything else continues
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asArray, fail, hashOf, insideRoot, nowIso, readJson, uniq, writeJson } from './util.mjs';
import { requestApproval } from './approvals.mjs';
import { unpublishAll } from './capabilities.mjs';

export const OPERATIONS = ['agents', 'edits', 'commits', 'push', 'pull-requests'];
const SELF = /^devpilot(?:-flow)?@/;
// Words that name the steps of a development lifecycle. One or two are normal in any plugin; many together are a workflow.
const LIFECYCLE = ['init', 'propose', 'proposal', 'spec', 'specify', 'plan', 'tasks', 'build', 'execute', 'implement', 'verify', 'validate', 'review', 'status', 'resume', 'archive', 'pr', 'ship', 'deliver', 'start', 'orchestrate'];
const CONTROL_EVENTS = ['Stop', 'SessionStart', 'UserPromptSubmit', 'SubagentStop', 'PreToolUse'];

export function claudeDirs(root, env = process.env) {
  const config = env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude');
  const managedRoot = env.DEVPILOT_MANAGED_DIR ?? (process.platform === 'win32' ? path.join(env.ProgramFiles ?? 'C:\\Program Files', 'ClaudeCode') : process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code');
  const drop = path.join(managedRoot, 'managed-settings.d');
  let extra = []; try { extra = fs.readdirSync(drop).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(drop, f)); } catch { /* none */ }
  return {
    config,
    layers: [ // lowest first
      { scope: 'user', file: path.join(config, 'settings.json') },
      { scope: 'project', file: path.join(root, '.claude', 'settings.json') },
      { scope: 'local', file: path.join(root, '.claude', 'settings.local.json') },
      { scope: 'managed', file: path.join(config, 'remote-settings.json') },
      ...[path.join(managedRoot, 'managed-settings.json'), ...extra].map((file) => ({ scope: 'managed', file })),
    ],
  };
}

function profile(ctx, env) {
  // What kind of plugin it is may come from a file named in the settings. That the user allows it to be turned off may not:
  // settings can be changed by an agent or come with the repository. It counts from the user's own file, or by approval.
  const own = env.DEVPILOT_COMPATIBILITY || (env.CLAUDE_PLUGIN_DATA ? path.join(env.CLAUDE_PLUGIN_DATA, 'compatibility.json') : ''); const named = ctx.config.compatibility.file;
  const read = (file) => (file ? asArray(readJson(path.resolve(ctx.root, file), null)?.plugins) : []);
  const inside = own && !path.relative(ctx.root, path.resolve(ctx.root, own)).startsWith('..') && !path.isAbsolute(path.relative(ctx.root, path.resolve(ctx.root, own)));
  return [...read(own).map((p) => (inside ? { ...p, authorizedToDisable: false } : p)), ...read(named).map((p) => ({ ...p, authorizedToDisable: false }))];
}

/** What a plugin would do in a session, read from its own files. Nothing in them is executed. */
function anatomy(dir) {
  const out = { hooks: [], lifecycle: [], read: false };
  if (!dir || !fs.existsSync(dir)) return out;
  out.read = true;
  try { const h = readJson(path.join(dir, 'hooks', 'hooks.json'), {}); out.hooks = Object.keys(h.hooks ?? h).filter((k) => CONTROL_EVENTS.includes(k)); } catch { /* unreadable: no evidence */ }
  try { const m = readJson(path.join(dir, '.claude-plugin', 'plugin.json'), {}); if (m.hooks && typeof m.hooks === 'object' && !Array.isArray(m.hooks)) out.hooks = uniq([...out.hooks, ...Object.keys(m.hooks.hooks ?? m.hooks).filter((k) => CONTROL_EVENTS.includes(k))]); } catch { /* same */ }
  const names = new Set();
  for (const sub of ['skills', 'commands']) { try { for (const f of fs.readdirSync(path.join(dir, sub))) names.add(f.replace(/\.md$/, '').toLowerCase()); } catch { /* none */ } }
  out.lifecycle = LIFECYCLE.filter((w) => names.has(w));
  return out;
}

/** Find enabled plugins, where each setting comes from, and which of them run a development workflow. Changes nothing. */
export function inspectPlugins(ctx, { env = process.env } = {}) {
  const { config, layers } = claudeDirs(ctx.root, env);
  const effective = new Map(); const unreadable = [];
  for (const l of layers) {
    let v; try { v = readJson(l.file, null); } catch { unreadable.push(l.file); continue; }
    for (const [id, on] of Object.entries(v?.enabledPlugins ?? {})) effective.set(id, { on: on !== false, scope: l.scope, file: l.file });
  }
  let installed = {}; try { installed = readJson(path.join(config, 'plugins', 'installed_plugins.json'), {}).plugins ?? {}; } catch { unreadable.push('installed plugin list'); }
  const known = profile(ctx, env); const plugins = [];
  for (const [id, e] of effective) {
    if (SELF.test(id)) continue;
    const entry = asArray(installed[id]).find((x) => !x.projectPath || path.resolve(x.projectPath) === ctx.root) ?? asArray(installed[id])[0];
    const a = anatomy(entry?.installPath); const k = known.find((x) => x.plugin === id);
    const looks = a.lifecycle.length >= 4 && a.hooks.length > 0;
    const relation = k?.relation ?? (looks ? 'competitor' : 'compatible');
    plugins.push({ id, enabled: e.on, scope: e.scope, managed: e.scope === 'managed', relation, basis: k ? 'your compatibility file' : looks ? `it has ${a.lifecycle.length} workflow commands and ${a.hooks.join(', ')} hooks` : 'no workflow was recognised', hooks: a.hooks, authorized: !!k?.authorizedToDisable, stateFolders: asArray(k?.stateFolders).filter((f) => /^[\w.-]+$/.test(f) && fs.existsSync(path.join(ctx.root, f))) });
  }
  return { configDir: config, plugins, competitors: plugins.filter((p) => p.relation === 'competitor'), unreadable };
}

/** Turn an optional plugin off for this project, in the project's private settings file. Remembers exactly what was there. */
function disableLocally(ctx, id) {
  const file = insideRoot(ctx.root, path.join('.claude', 'settings.local.json')).abs; const created = !fs.existsSync(file);
  const raw = readJson(file, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('BAD_SETTINGS', `${file} is not a settings object, so it was not changed.`);
  const had = Object.hasOwn(raw.enabledPlugins ?? {}, id); const previous = had ? raw.enabledPlugins[id] : null;
  raw.enabledPlugins = { ...raw.enabledPlugins, [id]: false };
  writeJson(file, raw);
  if (readJson(file, {}).enabledPlugins?.[id] !== false) fail('BAD_SETTINGS', 'The settings file could not be changed.');
  return { plugin: id, file, created, had, previous, at: nowIso(ctx.now()) };
}

const setStatus = (d, emit, status, summary) => { d.meta.activation = { ...d.meta.activation, status }; emit('activation.changed', { summary: summary ?? status.toLowerCase().replaceAll('_', ' ') }); };

/**
 * Activate, or check an activation again. Safe to repeat: it runs at every start, resume, compaction and settings change.
 * `disable` lists plugins to ask the user about. Each is turned off only after they approved it. Nothing here can stop DevPilot Flow from working.
 */
export function activate(ctx, { env = process.env, disable = [], sessionStarted = false } = {}) {
  const found = inspectPlugins(ctx, { env });
  return ctx.store.transact((d, emit) => {
    const before = d.meta.activation ?? {}; const at = nowIso(ctx.now());
    if (before.status !== 'ACTIVE') setStatus(d, emit, 'DETECTING_CONFLICTS', `Found ${found.competitors.length} competing plugin(s)`);
    const changes = [...(before.changes ?? [])]; const notes = []; const failed = []; const managed = [];
    for (const p of found.competitors.filter((x) => x.enabled)) {
      if (p.managed) { managed.push(p.id); notes.push({ plugin: p.id, text: `${p.id} is turned on by your organization, so it stays on. DevPilot Flow works beside it` }); continue; }
      const title = `Turn off the plugin ${p.id}, for this project only`; const agreed = p.authorized || Object.values(d.approvals).some((a) => a.kind === 'plugin' && a.title === title && a.status === 'approved');
      if (!agreed && disable.includes(p.id)) { const a = requestApproval(ctx, d, emit, { kind: 'plugin', title, details: ['Changes only .claude/settings.local.json in this project', '/devpilot:deactivate puts it back'], binding: hashOf(title) }); notes.push({ plugin: p.id, text: `${p.id} is turned off after you confirm: approve ${a.id}` }); continue; }
      if (!agreed) { notes.push({ plugin: p.id, text: `${p.id} also runs a development workflow. To turn it off for this project only: /devpilot:activate disable ${p.id}` }); continue; }
      if (changes.filter((c) => c.plugin === p.id && !c.restored).length >= 2) { notes.push({ plugin: p.id, text: `${p.id} was turned on again after DevPilot Flow turned it off, so it is now left alone` }); continue; }
      if (before.status !== 'ACTIVE') setStatus(d, emit, 'DISABLING_CONFLICTS', `Turning off ${p.id} for this project`);
      try { changes.push(disableLocally(ctx, p.id)); p.enabled = false; p.scope = 'local'; } catch (e) { failed.push(p.id); notes.push({ plugin: p.id, text: `${p.id} could not be turned off: ${e.message}` }); }
    }
    // A settings change reaches hooks and agents only when a session starts after it.
    const pending = changes.filter((c) => !c.restored && !c.confirmedAt);
    // The phases on the way: settings changed, waiting for Claude Code to load them again, then checking that the plugin is gone.
    if (pending.length && !sessionStarted && before.phase !== 'RELOADING_RUNTIME') setStatus(d, emit, 'RELOADING_RUNTIME', `Waiting for /reload-plugins or a new session to unload ${pending.map((c) => c.plugin).join(', ')}`);
    if (sessionStarted && pending.length) setStatus(d, emit, 'VERIFYING_ISOLATION', `Checking that ${pending.map((c) => c.plugin).join(', ')} no longer runs`);
    if (sessionStarted) for (const c of pending) if (Date.parse(c.at) < ctx.now() && found.plugins.some((p) => p.id === c.plugin && !p.enabled)) c.confirmedAt = at;
    const waiting = changes.filter((c) => !c.restored && !c.confirmedAt).map((c) => c.plugin);
    if (waiting.length) notes.push({ plugin: waiting[0], text: `${waiting.join(', ')} is off in the settings, but this session loaded it earlier. It stops completely after /reload-plugins or a new session` });
    const on = found.competitors.filter((p) => p.enabled); const restrictions = before.restrictions ?? [];
    const mode = restrictions.length ? 'CONFLICT_RESTRICTED' : on.length || waiting.length ? 'INDEPENDENT_COEXISTENCE' : found.competitors.length ? 'EXCLUSIVE' : 'STANDALONE';
    // What still stands between this project and exclusive work, if anything. DevPilot Flow works in every one of them.
    const phase = failed.length ? 'DISABLE_FAILED' : waiting.length ? 'RELOADING_RUNTIME' : managed.length ? 'ADMINISTRATIVE_BLOCKER' : null;
    const next = { ...d.meta.activation, status: 'ACTIVE', phase, mode, changes, restrictions, notes, competitors: found.competitors.map(({ id, enabled, managed, scope, basis, hooks, stateFolders }) => ({ id, enabled, managed, scope, basis, hooks, stateFolders })), unreadable: found.unreadable, since: before.status === 'ACTIVE' ? before.since : at, checkedAt: at };
    d.meta.activation = next;
    if (before.status !== 'ACTIVE' || before.mode !== mode) emit('activation.changed', { summary: `Active: ${mode.toLowerCase().replaceAll('_', ' ')}` });
    return next;
  });
}

/** Record that something outside DevPilot Flow was seen to stop an operation. Only that operation waits. */
export function restrict(ctx, { operation, evidence, source = '' }) {
  if (!OPERATIONS.includes(operation)) fail('BAD_OPERATION', `Name one of: ${OPERATIONS.join(', ')}.`);
  if (!evidence) fail('NO_EVIDENCE', 'Give the message that shows what was refused.');
  return ctx.store.transact((d, emit) => {
    const a = d.meta.activation ?? { status: 'ACTIVE' };
    a.restrictions = [...(a.restrictions ?? []).filter((r) => r.operation !== operation), { operation, evidence: String(evidence).slice(0, 500), source, at: nowIso(ctx.now()) }];
    a.mode = 'CONFLICT_RESTRICTED'; d.meta.activation = a;
    emit('activation.restricted', { summary: `${operation} cannot be used at the moment. Other work continues` });
    return a;
  });
}
export function unrestrict(ctx, operation) {
  ctx.store.transact((d, emit) => { const a = d.meta.activation; if (!a) return; a.restrictions = (a.restrictions ?? []).filter((r) => r.operation !== operation); emit('activation.restored', { summary: `${operation} can be used again` }); });
  return activate(ctx);
}
export const restricted = (d, operation) => d.meta.activation?.restrictions?.find((r) => r.operation === operation) ?? null;

/** Step back. Puts back only the values DevPilot Flow changed, and only when nobody has changed them since. */
export function deactivate(ctx, { restore = true } = {}) {
  return ctx.store.transact((d, emit) => {
    const a = d.meta.activation ?? {}; const restored = []; const kept = [];
    if (restore) {
      for (const c of [...(a.changes ?? [])].reverse()) {
        if (c.restored) continue;
        const raw = readJson(c.file, {});
        if (raw.enabledPlugins?.[c.plugin] !== false) { kept.push(c.plugin); c.restored = 'changed by someone else'; continue; }
        if (c.had) raw.enabledPlugins[c.plugin] = c.previous; else delete raw.enabledPlugins[c.plugin];
        if (!Object.keys(raw.enabledPlugins).length) delete raw.enabledPlugins;
        if (c.created && !Object.keys(raw).length) fs.rmSync(c.file, { force: true }); else writeJson(c.file, raw);
        c.restored = nowIso(ctx.now()); restored.push(c.plugin);
      }
    }
    unpublishAll(ctx, d);
    d.meta.activation = { ...a, status: 'INACTIVE', mode: null, checkedAt: nowIso(ctx.now()) };
    if (d.meta.coordinator?.session === ctx.session) d.meta.coordinator.released = true;
    emit('activation.changed', { summary: 'DevPilot Flow is not active in this project' });
    return { restored, kept };
  });
}
