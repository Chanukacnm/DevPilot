import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { drive, makeProject, start, task, tempDir, write } from './helpers.mjs';
import { activate, deactivate, inspectPlugins, restrict, unrestrict } from '../src/lib/activation.mjs';
import { briefing } from '../src/lib/continuation.mjs';
import { advance } from '../src/lib/engine.mjs';

const ID = 'flow-maker@sample-market';
/** A fictional Claude Code configuration with one plugin that also runs a development workflow. */
function world(t, { on = true, managed = false, competitor = true, authorized = false } = {}) {
  const p = makeProject(t); const config = tempDir(t); const man = tempDir(t); const install = path.join(config, 'plugins', 'cache', 'flow');
  write(install, '.claude-plugin/plugin.json', '{"name":"flow-maker"}'); if (competitor) { for (const s of ['plan', 'build', 'review', 'verify', 'status']) write(install, `skills/${s}/SKILL.md`, 'x'); write(install, 'hooks/hooks.json', '{"hooks":{"Stop":[],"SessionStart":[]}}'); } else write(install, 'skills/colors/SKILL.md', 'x');
  write(config, 'plugins/installed_plugins.json', JSON.stringify({ plugins: { [ID]: [{ installPath: install }] } })); write(config, 'settings.json', JSON.stringify({ theme: 'dark', enabledPlugins: { [ID]: on, 'other@x': true } }));
  if (managed) write(man, 'managed-settings.json', JSON.stringify({ enabledPlugins: { [ID]: true } })); const env = { CLAUDE_CONFIG_DIR: config, DEVPILOT_MANAGED_DIR: man };
  if (authorized) { const f = path.join(config, 'compat.json'); fs.writeFileSync(f, JSON.stringify({ plugins: [{ plugin: ID, relation: 'competitor', authorizedToDisable: true }] })); env.DEVPILOT_COMPATIBILITY = f; }
  return { ...p, env, config, man, local: path.join(p.root, '.claude', 'settings.local.json') };
}
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('standalone when no competing plugin is present', (t) => { const w = world(t, { competitor: false }); const a = activate(w.ctx, w); assert.equal(a.status, 'ACTIVE'); assert.equal(a.mode, 'STANDALONE'); assert.equal(inspectPlugins(w.ctx, w).plugins.find((p) => p.id === ID).relation, 'compatible'); assert.equal(fs.existsSync(w.local), false); });

test('an optional competitor that the user did not release stays on, and work goes on beside it', async (t) => {
  const w = world(t); const a = activate(w.ctx, w); assert.equal(a.mode, 'INDEPENDENT_COEXISTENCE'); assert.equal(fs.existsSync(w.local), false); assert.match(a.notes[0].text, /disable flow-maker/);
  start(w.ctx, [task('T1')], { env: w.env }); await drive(w.ctx); assert.equal(w.ctx.state.items.T1.delivery, 'committed'); assert.equal(w.ctx.state.items.T1.cycle, w.ctx.config.review.minReviews, 'the reviews any task gets'); assert.match(briefing(w.ctx, 'compact'), /Do not run the other plugin's steps/);
});

test('a released competitor is turned off for this project only, and exclusive needs a new session', (t) => {
  const w = world(t, { authorized: true }); write(w.root, '.claude/settings.local.json', '{"permissions":{"allow":["X"]}}'); const before = fs.readFileSync(path.join(w.config, 'settings.json'), 'utf8');
  const a = activate(w.ctx, w); assert.equal(a.status, 'ACTIVE'); assert.equal(a.mode, 'INDEPENDENT_COEXISTENCE', 'this session still has it loaded'); assert.equal(a.phase, 'RELOADING_RUNTIME'); assert.deepEqual(json(w.local), { permissions: { allow: ['X'] }, enabledPlugins: { [ID]: false } }); assert.equal(fs.readFileSync(path.join(w.config, 'settings.json'), 'utf8'), before);
  const real = Date.now; Date.now = () => real() + 5000; const later = activate({ ...w.ctx, config: w.ctx.config, now: () => real() + 5000 }, { ...w, sessionStarted: true }); Date.now = real; assert.equal(later.mode, 'EXCLUSIVE'); assert.equal(later.phase, null);
  assert.match(JSON.stringify(w.ctx.store.readJournal().entries), /Waiting for \/reload-plugins.*Checking that .* no longer runs/);
  const r = deactivate(w.ctx); assert.deepEqual(r.restored, [ID]); assert.deepEqual(json(w.local), { permissions: { allow: ['X'] } }); assert.equal(w.ctx.state.meta.activation.status, 'INACTIVE');
});

test('restoring does not overwrite what someone changed later', (t) => { const w = world(t, { authorized: true }); activate(w.ctx, w); const v = json(w.local); v.enabledPlugins[ID] = true; v.extra = 1; fs.writeFileSync(w.local, JSON.stringify(v)); const r = deactivate(w.ctx); assert.deepEqual(r.kept, [ID]); assert.deepEqual(json(w.local), v); });

test('a plugin that the organization turns on is left alone and does not block anything', async (t) => {
  const w = world(t, { managed: true, authorized: true }); const a = activate(w.ctx, { ...w, disable: [ID] }); assert.equal(a.status, 'ACTIVE'); assert.equal(a.mode, 'INDEPENDENT_COEXISTENCE'); assert.match(a.notes[0].text, /organization/); assert.equal(a.phase, 'ADMINISTRATIVE_BLOCKER'); assert.equal(fs.existsSync(w.local), false);
  start(w.ctx, [task('T1')], { env: w.env }); await drive(w.ctx); assert.equal(w.ctx.state.items.T1.delivery, 'committed');
});

test('a plugin that keeps coming back is not fought over', (t) => { const w = world(t, { authorized: true }); for (let i = 0; i < 5; i++) { activate(w.ctx, w); fs.writeFileSync(w.local, JSON.stringify({ enabledPlugins: { [ID]: true } })); } const a = activate(w.ctx, w); assert.equal(a.changes.length, 2); assert.equal(a.mode, 'INDEPENDENT_COEXISTENCE'); assert.match(a.notes.map((n) => n.text).join(), /left alone/); });

test('a real conflict stops one operation only', async (t) => {
  const w = world(t); start(w.ctx, [task('T1')], { env: w.env }); restrict(w.ctx, { operation: 'commits', evidence: 'A hook refused: no commits today' }); assert.equal(w.ctx.state.meta.activation.mode, 'CONFLICT_RESTRICTED'); await drive(w.ctx); const i = w.ctx.state.items.T1; assert.equal(i.verification, 'verified'); assert.equal(i.delivery, 'none');
  unrestrict(w.ctx, 'commits', { evidence: 'The hook allows commits again' }); await advance(w.ctx); assert.equal(w.ctx.state.items.T1.delivery, 'committed');
});
test('unreadable settings are reported and never rewritten', (t) => { const w = world(t, { authorized: true }); write(w.root, '.claude/settings.local.json', '{broken'); const a = activate(w.ctx, w); assert.equal(a.status, 'ACTIVE'); assert.equal(fs.readFileSync(w.local, 'utf8'), '{broken'); assert.ok(a.unreadable.length); });
