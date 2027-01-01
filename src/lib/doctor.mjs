// Checks the installation and the project. Reports what it saw and repairs only derived files.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadTerms } from './identity.mjs';
import { openBlockers } from './blockers.mjs';
import { runnerAlive } from './report.mjs';
import { CHANGED, FOREIGN, copyOf, settingsMissing } from './context.mjs';
import { verifyChain } from './audit.mjs';
import { branchWay, continuesItself, continuesText } from './branch-policy.mjs';

export async function doctor(ctx, { repair = false, restore = false, orphan = null } = {}) {
  const out = []; const add = (name, ok, text) => out.push({ name, ok, text });
  const [major, minor] = process.versions.node.split('.').map(Number);
  add('Node.js', major > 20 || (major === 20 && minor >= 11), `${process.version}${major < 20 ? '. Version 20.11 or later is needed' : ''}`);
  const g = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }); const v = /(\d+)\.(\d+)/.exec(g.stdout ?? ''); const okGit = v && (Number(v[1]) > 2 || (Number(v[1]) === 2 && Number(v[2]) >= 40));
  add('Git', !!okGit, okGit ? v[0] : 'Git 2.40 or later is needed');
  add('Claude Code session', process.env.CLAUDE_CODE_SESSION_ID ? true : null, process.env.CLAUDE_CODE_SESSION_ID ? 'Commands run inside a session' : 'This command runs outside a Claude Code session');
  if (!ctx && orphan) { add('Settings', false, settingsMissing(orphan)); return out; } // SS-8: a saved state without its settings file
  if (!ctx) { add('Project', null, 'This folder is not set up. Use /devpilot:start or /devpilot:init'); return out; }
  try { void ctx.config; add('Configuration', true, 'valid'); } catch (e) { add('Configuration', false, e.message); return out; }
  if (restore) {
    // Going back to the snapshot leaves out every entry after it. Say so when they may have held what the user set or answered.
    let lost = false; try { const snap = JSON.parse(fs.readFileSync(ctx.store.snapshotFile, 'utf8')); lost = ctx.store.unreadSays(Number(snap.seq) || 0); } catch { lost = true; }
    try { ctx.store.restoreFromSnapshot(); if (lost) add('Restore', null, 'Work continues from the last snapshot. The journal entries after it are left out, and they may have held restrictions you set, requests waiting for you or your answers. Look at them with "devpilot status" and set or answer them again where needed'); } catch (e) { if (e.code !== 'NOTHING_TO_RESTORE') throw e; add('Restore', null, e.message); }
  }
  let s; try { s = ctx.store.verify(); } catch (e) { s = { ok: false, problems: [e.message], entries: 0 }; }
  if (!s.ok && repair && s.repairable) { ctx.store.rebuildSnapshot(); ctx.store.transact((d, emit) => emit('state.repaired', { summary: 'The snapshot was rebuilt from the journal' })); s = ctx.store.verify(); }
  add('Saved state', s.ok, s.ok ? `${s.entries} entries, all intact` : `${s.problems.join('; ')}${s.repairable ? '. Repair with: devpilot doctor --repair' : /--restore-snapshot/.test(s.problems.join(' ')) ? '' : '. Continue from the last snapshot with: devpilot doctor --restore-snapshot'}`);
  // The hash chain is only reported. A break is evidence, so it is never repaired, and work goes on.
  try { const c = verifyChain(ctx.store); add('Audit trail', c.ok ? (c.hashed ? true : null) : false, c.ok ? (c.hashed ? `hash chain intact over ${c.hashed} entries${c.firstHashed > 1 ? ` (it starts at entry ${c.firstHashed}; earlier entries have no hashes)` : ''}, head ${c.head.slice(0, 16)}` : 'no hashed entries yet') : `${c.breaks.length} break(s) in the hash chain, first at line ${c.breaks[0].index}: ${c.breaks[0].reason}. Nothing was repaired. Details: devpilot audit verify`); } catch (e) { add('Audit trail', false, e.message); }
  // State that came with a copied or cloned repository is ignored by every command. It is a problem to look at, not a working setup.
  try { const l = ctx.store.loadAny(); const copy = copyOf(ctx, l.state); if (!l.stopped && copy !== 'own') add('Copy of the project', false, copy === 'changed' ? CHANGED : FOREIGN); } catch { /* not a repository */ }
  let d; try { d = ctx.state; } catch { return out; }
  add('Repository', ctx.git.isRepo() && !!ctx.git.head(), ctx.git.branch() ? `branch ${ctx.git.branch()}` : 'not on a branch');
  if (continuesItself(ctx, d)) add('Branch', null, continuesText(ctx, d, ctx.git.branch()));
  else if (d.meta.branch && ctx.git.branch() !== d.meta.branch.name) add('Branch', false, `Work belongs to "${d.meta.branch.name}", but "${ctx.git.branch() ?? 'no branch'}" is checked out, so verified work is not committed. ${branchWay(ctx, d)}`); /* the same advice as the blocker (BA-4) */
  const seen = d.meta.activation?.checkedAt; add('Activation', d.meta.activation?.status === 'ACTIVE' ? true : null, d.meta.activation?.status === 'ACTIVE' ? `${d.meta.activation.mode.toLowerCase().replaceAll('_', ' ')}, checked ${seen}` : 'not active. Use /devpilot:activate');
  const observed = Object.values(d.workers).some((w) => w.runtime); add('Hooks', observed ? true : null, observed ? 'Claude Code has reported finished agents' : 'No agent result has arrived through a hook yet. This is confirmed with the first agent');
  const log = path.join(ctx.root, '.devpilot', 'logs', 'hooks.log'); if (fs.existsSync(log)) { const lines = fs.readFileSync(log, 'utf8').trim().split('\n'); const recent = lines.filter((l) => Date.now() - Date.parse(l.slice(0, 24)) < 86_400_000); add('Hook errors', recent.length ? false : null, recent.length ? `${recent.length} in the last day. Latest: ${recent.at(-1).slice(0, 300)}` : `${lines.length} older entries in .devpilot/logs/hooks.log`); }
  const checks = ctx.config.tests.discover.length + ctx.config.tests.units.length; add('Checks', checks ? true : null, checks ? `${checks} configured` : 'No tests or checks are configured. A task can only be verified with at least one');
  add('Background process', null, runnerAlive(ctx, d) ? 'running' : 'not running'); add('Blockers', null, `${openBlockers(d).length} open`);
  if (ctx.config.identity.termsFile || process.env.DEVPILOT_IDENTITY_TERMS) { try { add('Protected names', true, `${loadTerms(ctx).length} terms are checked before each commit`); } catch (e) { add('Protected names', false, e.message); } }
  if (ctx.config.delivery.authorized && ctx.config.delivery.provider !== 'none') { try { const { createProvider } = await import('../providers/index.mjs'); const p = await createProvider(ctx.config.delivery, { git: ctx.git, root: ctx.root }); const r = await p.check(); add('Pull requests', r.ok, r.ok ? `${p.name}${p.live ? '' : ' (simulated, nothing leaves this machine)'}: ${r.repository}` : `${p.name}: ${r.error.message}`); } catch (e) { add('Pull requests', false, e.message); } } else add('Pull requests', null, 'off');
  return out;
}
