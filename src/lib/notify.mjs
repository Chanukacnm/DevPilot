// Short notices for the user: what needs an answer, what went wrong and what was delivered. They come from the saved
// state, and each is given once per channel. Channels: a line in Claude Code, and a desktop notice when turned on.
import { spawn } from 'node:child_process';
import { clip, nowIso, redact } from './util.mjs';
import { isStale, openBlockers, suggestedOwner, touchedAt } from './blockers.mjs';
import { progress } from './report.mjs';

export function notices(ctx, d = ctx.state) {
  const out = []; const add = (key, text) => out.push({ key, text: redact(clip(text, 300)) });
  for (const a of Object.values(d.approvals)) if (a.status === 'pending') add(`approval:${a.id}`, `${a.kind === 'decision' ? 'A decision is needed' : 'Your approval is needed'}: ${a.title}. Answer with "approve ${a.id}" or "reject ${a.id}"`);
  for (const a of Object.values(d.approvals)) if (a.problem) add(`problem:${a.id}`, `${a.id} was approved but not applied: ${a.problem}`);
  for (const b of openBlockers(d)) if (!b.decision) add(`blocker:${b.id}`, `${b.id}${b.item ? ` (${b.item})` : ''}: ${b.title}`);
  // Told again each time a blocker goes quiet, because nothing else would bring it back to anybody's attention.
  for (const b of openBlockers(d)) if (isStale(ctx, b)) add(`stale:${b.id}:${touchedAt(b)}`, `${b.id} is stale: nothing happened since ${touchedAt(b).slice(0, 16).replace('T', ' ')}. Who has to act: ${suggestedOwner(b)}`);
  // Critical findings, and high ones about security, are told at once.
  for (const f of Object.values(d.findings)) if ((f.severity === 'critical' || (f.severity === 'high' && /security|secret|auth|permission|injection|privacy/i.test(`${f.category ?? ''} ${f.dimension ?? ''} ${f.title}`))) && ['OPEN', 'REOPENED'].includes(f.status)) add(`finding:${f.id}`, `${f.severity === 'critical' ? 'Critical' : 'High security'} finding in ${f.item}: ${f.title}`);
  for (const i of Object.values(d.items)) if (i.leftOut?.length) add(`left:${i.id}:${i.leftOut.length}`, `${i.id} leaves out ${i.leftOut.slice(0, 3).join(', ')}: changed while it ran, but not by its agent. Commit it yourself if it belongs to the change`);
  // Changes to the branch made outside DevPilot. With delivery off nobody is asked about them, so they are told here.
  const hold = d.meta.branch?.hold; if (hold) add(`hold:${hold.at}`, `Delivery is on hold: ${hold.reason}. Look at the branch, then run "devpilot delivery retry"`);
  for (const c of Object.values(d.commits ?? {})) if (c.status === 'unexpected' && !c.asked) add(`unexpected:${c.sha}`, `Commit ${c.sha.slice(0, 10)} ("${c.subject}") was not made by DevPilot. It was not reviewed and is kept out of delivery`);
  for (const w of Object.values(d.workers)) if (w.failed) add(`worker:${w.id}`, `An agent stopped without a result: ${w.item ?? w.stage}. Its task is started again`);
  for (const p of Object.values(d.prs)) if (p.id) {
    add(`pr:${p.key}:created`, `Pull request created for ${p.target}: ${p.title}${p.url ? ` (${p.url})` : ''}`);
    if (p.state === 'merged') add(`pr:${p.key}:merged`, `Pull request merged into ${p.target}: ${p.title}`);
    // Once for each head (delivery.mjs): DevPilot never approves or merges, so a person is told.
    if (p.state === 'open' && p.ready?.head && p.ready.head === p.head) add(`pr:${p.key}:ready:${p.ready.head}`, `Pull request ready for a person to review and merge: ${p.title}${p.url ? ` (${p.url})` : ''}. Its checks pass and no changes are requested`);
  }
  const p = progress(ctx, d); if (p.finished) add(`finished:${Object.keys(d.approvals).length}:${p.total}`, `All ${p.total} approved task(s) are finished`);
  return out;
}

/** Notices this channel has not given yet. They count as given from now on. */
export function takeNotices(ctx, channel) {
  if (!ctx.config.notifications.enabled) return [];
  const fresh = (d) => notices(ctx, d).filter((n) => !d.notifications[n.key]?.[channel]);
  if (!fresh(ctx.state).length) return [];
  return ctx.store.transact((d) => { const list = fresh(d); for (const n of list) d.notifications[n.key] = { ...d.notifications[n.key], [channel]: nowIso(ctx.now()) }; return list; });
}

// The text goes through the environment, so nothing in it can become part of a command.
const DESKTOP = {
  win32: ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(8000, $env:DEVPILOT_TITLE, $env:DEVPILOT_TEXT, "Info"); Start-Sleep -Seconds 9; $n.Dispose()']],
  darwin: ['osascript', ['-e', 'display notification (system attribute "DEVPILOT_TEXT") with title (system attribute "DEVPILOT_TITLE")']],
  linux: ['sh', ['-c', 'notify-send "$DEVPILOT_TITLE" "$DEVPILOT_TEXT"']],
};
export function desktopNotices(ctx, { start = spawn, platform = process.platform } = {}) {
  if (!ctx.config.notifications.desktop || !DESKTOP[platform]) return 0;
  const list = takeNotices(ctx, 'desktop'); if (!list.length) return 0;
  const [cmd, args] = DESKTOP[platform]; const text = list.slice(0, 4).map((n) => n.text).join('\n') + (list.length > 4 ? `\nand ${list.length - 4} more` : '');
  try { const c = start(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, DEVPILOT_TITLE: clip(ctx.config.project.name || 'DevPilot', 60), DEVPILOT_TEXT: clip(text, 250) } }); c.on?.('error', () => {}); c.unref?.(); } catch { /* a missing notice never stops work */ }
  return list.length;
}
