// Whether a turn may end. The answer comes from the state: if an agent could start right now, or slow work has no
// process, Claude is asked to go on. It never blocks while only people or running agents are awaited, and it gives up
// after a few blocks without real progress, so it cannot loop.
import { nowIso } from './util.mjs';
import { progressMark, runnerNeeded, running, slowWork, startable } from './engine.mjs';
import { activeWorkers } from './workers.mjs';
import { openBlockers } from './blockers.mjs';
import { leaves } from './plan.mjs';
import { heldBy, isVerified, openGates } from './lifecycle.mjs';
import { progress, runnerAlive } from './report.mjs';

export function stopDecision(ctx) {
  const d = ctx.state; const allow = (why) => ({ block: false, why });
  if (!ctx.config.continuation.enabled) return allow('continuation is off');
  if (d.meta.activation?.status !== 'ACTIVE') return allow('not active');
  if (!d.meta.coordinator || d.meta.coordinator.session !== ctx.session || d.meta.coordinator.released) return allow('another session coordinates');
  if (!running(d)) return allow(d.meta.run.state);
  const todo = startable(ctx, d); const slow = runnerNeeded(ctx, d);
  if (!todo.length && !slow) return allow(waitingFor(ctx, d));
  return ctx.store.transact((x, emit) => {
    const mark = progressMark(x); const c = x.meta.continuation ?? {}; const count = c.mark === mark ? (c.blocks ?? 0) + 1 : 1; const at = nowIso(ctx.now());
    const m = { ...x.meta.metrics };
    if (count > ctx.config.continuation.blocksWithoutProgress) {
      x.meta.continuation = { mark, blocks: count, stoppedAt: at }; if (!m.idleSince) m.idleSince = at; x.meta.metrics = m;
      emit('continuation.gave-up', { key: `gaveup:${mark}`, summary: 'Work is ready, but the last attempts made no progress, so the turn was allowed to end' });
      return allow('no progress');
    }
    x.meta.continuation = { mark, blocks: count, at }; m.continuations = (m.continuations ?? 0) + 1; x.meta.metrics = m;
    emit('continuation.continued', { summary: `Continued automatically: ${todo.length ? todo.map((t) => t.id).slice(0, 6).join(', ') : 'the background process'} could start` });
    return { block: true, reason: `DevPilot Flow: work can continue without the user. ${todo.length ? `Ready to start: ${todo.map((t) => `${t.id} (${t.role})`).slice(0, 8).join(', ')}. ` : ''}${slow ? slowWork(ctx, d) ? 'Tests or delivery steps are waiting. ' : 'The background process that watches over the agents is not running. ' : ''}Run "devpilot next" and follow its output. If something prevents that, record it with "devpilot blocker add" so that the rest can go on.` };
  });
}

export function waitingFor(ctx, d = ctx.state) {
  const w = activeWorkers(d).filter((x) => x.status === 'running').length; const launched = activeWorkers(d).filter((x) => x.status === 'reserved' && x.toolUseId).length; const handed = activeWorkers(d).length - w - launched; const a = Object.values(d.approvals).filter((x) => x.status === 'pending'); const p = progress(ctx, d); const out = [];
  if (w) out.push(`${w} agent(s) working`);
  if (launched) out.push(`${launched} agent(s) launched and about to start`);
  if (handed) out.push(`${handed} agent(s) handed out but not started: run "devpilot next" and start them`);
  if (runnerAlive(ctx, d) && slowWork(ctx, d)) out.push('tests or delivery in the background');
  if (a.length) out.push(`your answer to ${a.map((x) => x.id).join(', ')}`);
  if (openBlockers(d).length) out.push(`${openBlockers(d).length} blocker(s)`);
  const list = leaves(d.items); const no = Object.values(d.approvals).filter((x) => x.kind === 'scope').at(-1);
  if (no?.status === 'rejected') out.push(`a changed plan, because the user rejected ${no.id}${no.note ? ` ("${no.note}")` : ''}. Ask what should be different`);
  const gates = [...new Set(list.filter((i) => !isVerified(i) && !heldBy(d, i)).flatMap((i) => openGates(d, i)).map((g) => `${g.id} (${g.title})`))]; if (gates.length && !a.length && !w) out.push(`gates: ${gates.slice(0, 5).join(', ')}`);
  const own = list.filter((i) => isVerified(i) && i.delivery === 'none' && i.commitAnswer?.status === 'rejected').map((i) => i.id); if (own.length && !p.finished) out.push(`a commit of ${own.join(', ')}, which the user declined`);
  if (!w && !handed && startable(ctx, d).length) out.unshift(`nothing: ${startable(ctx, d).length} task(s) can start. Run "devpilot next"`);
  if (!out.length) out.push(p.finished ? 'nothing: all approved work is finished' : p.total ? 'nothing can start yet' : 'a goal or a plan');
  return out.join(', ');
}

/** "continue", "go on" and similar messages mean that the automatic part did not do its job. They are counted. */
export const isContinuePrompt = (text) => /^\s*(please\s+)?(continue|go on|go ahead|keep going|carry on|proceed|resume|next)(\s+(please|working|with (it|the (work|plan|implementation))))?\s*[.!]*\s*$/i.test(String(text ?? ''));

/** The facts a session needs after a start, a resume or a compaction. Short on purpose: details are one command away. */
export function briefing(ctx, source = 'startup') {
  const d = ctx.state; const p = progress(ctx, d); const a = d.meta.activation ?? {}; const out = [];
  if (a.status !== 'ACTIVE') return '';
  out.push(`DevPilot Flow coordinates the development work in this project (${ctx.config.project.name}). Status: ${d.meta.run?.state ?? 'running'}${p.total ? `, ${p.verified} of ${p.total} tasks verified` : ''}. Waiting for: ${waitingFor(ctx, d)}.`);
  if (source === 'compact') out.push('The conversation was shortened. The saved state is complete and is the only source for what is done. Do not repeat finished work.');
  out.push([
    'How to work here:',
    '- Run "devpilot next" (Bash) to learn what to do. Start every agent it lists, all in one message, with exactly the agent type and prompt it gives. If it says to start the runner, run "devpilot run" in the background.',
    '- When an agent or the runner finishes, run "devpilot next" again. Do not wait for the user to say "continue".',
    '- Do not write project code yourself for planned tasks, do not review your own work, and do not commit, push or open pull requests by hand. The engine does that after verification.',
    '- Only the user can approve. Show them what is waiting and how to answer ("approve A-1"). Never answer for them.',
    '- Stop when the user says so (/devpilot:pause or /devpilot:stop).',
  ].join('\n'));
  if (['INDEPENDENT_COEXISTENCE', 'CONFLICT_RESTRICTED'].includes(a.mode)) out.push(`Another development workflow plugin is loaded in this session. Planned tasks of this project follow the DevPilot Flow workflow and its own approvals, reviews and state. Do not run the other plugin's steps for them, and do not change or turn off that plugin. Policies of your organization and the user's instructions still apply in full: if one of them requires something for this work, follow it and tell the user.${a.restrictions?.length ? ` Not available now: ${a.restrictions.map((r) => r.operation).join(', ')}.` : ''}`);
  const waiting = Object.values(d.approvals).filter((x) => x.status === 'pending'); if (waiting.length) out.push(`Waiting for the user: ${waiting.map((x) => `${x.id} (${x.title})`).join('; ')}`);
  return out.join('\n\n');
}
