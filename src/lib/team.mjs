// Team coordination through one Git branch. Each developer owns one small file with the tasks they hold and how many
// workers they run. Updates are compare-and-swap: Git refuses a push that is not based on the newest version, so two
// developers cannot hold the same task. Only IDs, names chosen in the settings, counts and times are shared.
// With team.share a developer also shares open blockers, approvals (with who approved them) and pull requests, in the
// same file and by the same compare-and-swap. Titles are redacted and everything is bounded. An approval is shared with
// the developer name of the machine where it was typed, never an e-mail address.
import { clip, fail, nowIso, redact } from './util.mjs';
import { openBlockers } from './blockers.mjs';
import { adoptSignatures } from './roles.mjs';
import { leaves } from './plan.mjs';
import { isVerified } from './lifecycle.mjs';
import { activeWorkers, candidates } from './workers.mjs';
import { projectWork, isCapability } from './spaces.mjs';
import { gitLock } from './commit.mjs';
import { restricted } from './activation.mjs';

const ID = { GIT_AUTHOR_NAME: 'DevPilot', GIT_AUTHOR_EMAIL: 'team@devpilot.invalid', GIT_COMMITTER_NAME: 'DevPilot', GIT_COMMITTER_EMAIL: 'team@devpilot.invalid' };
const NAME = /^[A-Za-z0-9][\w.-]{0,39}$/;
const SHARED = 50;
const list = (x, n = SHARED) => (Array.isArray(x) ? x.slice(0, n).filter((o) => o && typeof o === 'object' && !Array.isArray(o)) : []);
const txt = (v, n) => (typeof v === 'string' && v ? clip(v, n) : null);
const person = (b) => ({ email: null, name: null, developer: NAME.test(String(b?.developer ?? '')) ? b.developer : null }); // only the developer name counts
/** What another developer shared, read defensively: unknown fields are dropped, lengths and counts are bounded. */
export function readShared(v) {
  return {
    blockers: list(v.blockers).map((b) => ({ id: txt(b.id, 40), title: txt(b.title, 160), item: txt(b.item, 80), kind: txt(b.kind, 40), at: txt(b.at, 40) })).filter((b) => b.id),
    approvals: list(v.approvals).filter((a) => typeof a.kind === 'string' && typeof a.binding === 'string').map((a) => ({ kind: clip(a.kind, 40), binding: clip(a.binding, 200), status: a.status === 'approved' ? 'approved' : 'pending', title: txt(a.title, 160), item: txt(a.item, 80), signatures: list(a.signatures, 20).map((x) => ({ by: person(x.by), roles: Array.isArray(x.roles) ? x.roles.filter((r) => typeof r === 'string').slice(0, 10).map((r) => clip(r, 40)) : [], at: txt(x.at, 40) })) })),
    delivery: list(v.delivery).map((p) => ({ id: txt(p.id, 80), route: txt(p.route, 60), target: txt(p.target, 200), state: txt(p.state, 40), url: /^https?:\/\//.test(String(p.url ?? '')) ? clip(p.url, 300) : null, items: Array.isArray(p.items) ? p.items.filter((i) => typeof i === 'string').slice(0, SHARED).map((i) => clip(i, 80)) : [] })).filter((p) => p.id),
  };
}
/** What this developer shares besides claims: only the kinds named in team.share. */
export function sharedOf(ctx, d) {
  const share = new Set(ctx.config.team.share ?? []);
  return {
    blockers: share.has('blockers') ? openBlockers(d).slice(-SHARED).map((b) => ({ id: b.id, title: clip(redact(b.title), 160), item: b.item ?? null, kind: b.kind ?? null, at: b.createdAt ?? b.at ?? null })) : [],
    approvals: share.has('approvals') ? Object.values(d.approvals).filter((a) => ['pending', 'approved'].includes(a.status)).slice(-SHARED).map((a) => ({ kind: a.kind, binding: clip(String(a.binding ?? ''), 200), status: a.status, title: clip(redact(a.title), 160), item: a.item ?? null, signatures: (a.signatures ?? []).filter((x) => x.binding === a.binding && !x.shared && x.by?.developer && x.by.developer === ctx.config.team.developer).slice(0, 1).map((x) => ({ by: { developer: x.by.developer }, roles: x.roles, at: x.at })) })) : [],
    delivery: share.has('delivery') ? Object.values(d.prs ?? {}).slice(-SHARED).map((p) => ({ id: p.key ?? p.id, route: p.route ?? null, target: p.target ?? null, state: p.state ?? null, url: p.url ?? null, items: (p.items ?? []).slice(0, SHARED) })) : [],
  };
}

function readBoard(ctx) {
  const { remote, branch } = ctx.config.team; const head = ctx.git.remoteHead(remote, branch);
  if (!head.ok) fail('TEAM_UNREACHABLE', `The team branch could not be read: ${clip(head.error, 200)}`);
  if (!head.sha) return { tip: null, people: [] };
  gitLock(ctx, () => ctx.git.run(['fetch', '--quiet', '--no-tags', remote, `refs/heads/${branch}`]));
  const people = [];
  for (const f of ctx.git.zlist(['ls-tree', '-z', '--name-only', head.sha, 'members/'])) {
    let v; try { v = JSON.parse(ctx.git.fileAt(head.sha, f)); } catch { continue; } // one broken file must not stop everyone
    if (!NAME.test(v?.developer ?? '') || f !== `members/${v.developer}.json` || typeof v.items !== 'object' || Number.isNaN(Date.parse(v.expires))) continue;
    const handoffs = Object.fromEntries(Object.entries(v.handoffs && typeof v.handoffs === 'object' ? v.handoffs : {}).filter(([k, to]) => k.length < 80 && NAME.test(String(to))));
    // The file speaks only for its owner: a shared signature in another developer's name is dropped here.
    const shared = readShared(v); shared.approvals = shared.approvals.map((a) => ({ ...a, signatures: a.signatures.filter((x) => x.by.developer === v.developer).slice(0, 1) }));
    people.push({ developer: v.developer, at: v.at, expires: v.expires, workers: Math.max(0, Math.min(500, Number(v.workers) || 0)), items: Object.keys(v.items).filter((k) => typeof k === 'string' && k.length < 80), done: v.done && typeof v.done === 'object' ? v.done : {}, skills: Array.isArray(v.skills) ? v.skills.filter((s) => NAME.test(String(s))).slice(0, 50) : [], handoffs, ...shared });
  }
  return { tip: head.sha, people };
}

function publish(ctx, tip, mine) {
  const blob = ctx.git.text(['hash-object', '-w', '--stdin'], { input: `${JSON.stringify(mine, null, 2)}\n` });
  const tree = ctx.git.withIndex((env) => {
    if (tip) ctx.git.run(['read-tree', tip], { env }); else ctx.git.run(['read-tree', '--empty'], { env });
    ctx.git.run(['update-index', '--add', '--cacheinfo', `100644,${blob},members/${mine.developer}.json`], { env });
    return ctx.git.text(['write-tree'], { env });
  });
  const commit = ctx.git.commitTree(tree, tip ? [tip] : [], `Update ${mine.developer}\n`, ID);
  return ctx.git.run(['push', '--quiet', '--no-follow-tags', ctx.config.team.remote, `${commit}:refs/heads/${ctx.config.team.branch}`], { ok: true, timeout: 60_000 }).code === 0;
}

/** Read what others hold, claim what this session wants next, and publish it. Tasks are started only after this succeeds. */
export async function syncTeam(ctx, { release = false } = {}) {
  const me = ctx.config.team.developer; const lease = ctx.config.team.leaseMinutes * 60_000;
  // While pushing is restricted the team branch is read, never written. Claims are then not shared, so no new task is
  // claimed (another developer could start it too); tasks already running continue (DP-028).
  const held = restricted(ctx.state, 'push');
  const notShared = held ? `Team claims are not shared while ${held.id ?? 'push'} (push${held.owner === 'user' ? `, set by the user: ${held.reason}` : held.evidence ? `: ${held.evidence}` : ''}) is in force, so no new task is started here. Tasks already running continue, and claims published earlier end after their lease` : null;
  for (let i = 0; i < 6; i++) {
    const { tip, people } = readBoard(ctx); const d = ctx.state; const now = ctx.now();
    const others = people.filter((p) => p.developer !== me && Date.parse(p.expires) > now); const claims = {};
    for (const p of others) for (const id of p.items) claims[id] ??= { developer: p.developer, expires: p.expires };
    const used = others.reduce((s, p) => s + p.workers, 0); const shared = ctx.config.team.sharedLimit;
    const busy = projectWork(leaves(d.items)).filter((x) => !isVerified(x) && ['assigned', 'in_progress', 'implemented', 'interrupted'].includes(x.impl)).map((x) => x.id);
    const room = Math.max(0, Math.min(ctx.config.concurrency.maxWorkers, shared ? shared - used : Infinity) - activeWorkers(d).length); // never hold more than can start
    const elsewhere = new Set(people.filter((p) => p.developer !== me).flatMap((p) => Object.keys(p.done))); // finished by somebody else: pulled, never built again
    // Skills and handoffs: a task handed to somebody is theirs to take; a workstream only another active developer names is left to them.
    const skills = ctx.config.team.skills ?? []; const handed = {}; for (const p of people) for (const [id, to] of Object.entries(p.handoffs)) if (p.developer !== me || to !== me) handed[id] = { from: p.developer, to };
    const mineToGive = d.meta.team?.handoffs ?? {};
    const leftToOthers = (it) => { const h = handed[it.id] ?? (mineToGive[it.id] ? { to: mineToGive[it.id] } : null); if (h) return h.to !== me; const ws = it.workstream ?? 'default'; return !skills.includes(ws) && others.some((p) => p.skills.includes(ws)); };
    const rank = (it) => (handed[it.id]?.to === me ? 0 : skills.includes(it.workstream ?? 'default') ? 1 : 2);
    const want = release || held ? [] : candidates(ctx, d).filter((c) => c.role === 'builder' && !isCapability(c.item) && !claims[c.item.id] && !elsewhere.has(c.item.id) && !leftToOthers(c.item)).sort((x, y) => rank(x.item) - rank(y.item)).map((c) => c.item.id).slice(0, room);
    const lost = busy.filter((id) => claims[id]);
    const expires = nowIso(release ? now : now + lease); const items = Object.fromEntries((release ? [] : [...busy.filter((id) => !claims[id]), ...want]).map((id) => [id, nowIso(now)]));
    const done = Object.fromEntries(projectWork(leaves(d.items)).filter((x) => isVerified(x) && x.commit).map((x) => [x.id, x.commit]));
    // A handoff ends once the other developer holds the task or has finished it.
    const handoffs = Object.fromEntries(Object.entries(mineToGive).filter(([id, to]) => !(claims[id]?.developer === to) && !elsewhere.has(id)));
    const extra = sharedOf(ctx, d); const share = ctx.config.team.share ?? [];
    const mine = { developer: me, at: nowIso(now), expires, workers: activeWorkers(d).length, items, done, skills, handoffs, ...Object.fromEntries(Object.entries(extra).filter(([k]) => share.includes(k))) }; const old = people.find((p) => p.developer === me);
    const same = old && JSON.stringify(readShared(mine)) === JSON.stringify({ blockers: old.blockers, approvals: old.approvals, delivery: old.delivery }) && old.workers === mine.workers && JSON.stringify(old.items) === JSON.stringify(Object.keys(items)) && JSON.stringify(old.done) === JSON.stringify(done) && JSON.stringify(old.skills) === JSON.stringify(skills) && JSON.stringify(old.handoffs) === JSON.stringify(handoffs) && Date.parse(old.expires) - now > lease / 2;
    if (!same && !held && !publish(ctx, tip, mine)) { await new Promise((r) => setTimeout(r, 50 + Math.random() * 250)); continue; }
    for (const id of Object.keys(items)) claims[id] = { developer: me, expires };
    return ctx.store.transact((x, emit) => {
      // What the others share. Approvals they gave for the same decision count here only as described in roles.mjs.
      const from = people.filter((p) => p.developer !== me);
      const fromOthers = { blockers: from.flatMap((p) => p.blockers.map((b) => ({ developer: p.developer, ...b }))).slice(0, 200), approvals: from.flatMap((p) => p.approvals.map((a) => ({ developer: p.developer, ...a }))).slice(0, 200), delivery: from.flatMap((p) => p.delivery.map((r) => ({ developer: p.developer, ...r }))).slice(0, 200) };
      if (share.includes('approvals')) adoptSignatures(ctx, x, emit, fromOthers.approvals.flatMap((a) => a.signatures.map((sg) => ({ kind: a.kind, binding: a.binding, by: sg.by, at: sg.at, developer: a.developer }))));
      x.meta.team = { at: nowIso(now), developer: me, notShared, shared: fromOthers, claims, handoffs, handedToMe: Object.keys(handed).filter((id) => handed[id].to === me), others: used, sharedRemaining: shared ? Math.max(0, shared - used - activeWorkers(x).length) : null, members: people.map((p) => ({ developer: p.developer, workers: p.workers, items: p.items, skills: p.skills, active: Date.parse(p.expires) > now })), doneElsewhere: Object.assign({}, ...people.filter((p) => p.developer !== me).map((p) => Object.fromEntries(Object.keys(p.done).map((k) => [k, p.developer])))), conflicts: lost, error: null };
      return x.meta.team;
    });
  }
  return fail('TEAM_BUSY', 'The team branch changes too quickly. It is tried again on the next step.');
}

/** Offer a task that has not started here to another developer. It is published at the next sync, and only they take it. */
export function handOff(ctx, id, to) {
  if (!NAME.test(String(to ?? ''))) fail('BAD_NAME', 'Name the developer as in their team settings.');
  if (to === ctx.config.team.developer) fail('BAD_NAME', 'A task is handed to somebody else.');
  return ctx.store.transact((d, emit) => {
    const i = d.items[id]; if (!i) fail('UNKNOWN_ID', `There is no task ${id}.`);
    if (!['proposed', 'ready', 'interrupted', 'failed'].includes(i.impl) || isVerified(i)) fail('STARTED', `${id} has work here. Finish it, or stop it first with: devpilot hold ${id}`);
    d.meta.team = { ...(d.meta.team ?? {}), handoffs: { ...(d.meta.team?.handoffs ?? {}), [id]: to } };
    emit('team.handoff', { item: id, summary: `${id} is offered to ${to}` });
    return { item: id, to };
  });
}

/** A task another developer finished counts here only when its commit is really part of this branch. */
export function adoptFinished(ctx) {
  const found = new Map(); const want = new Set(Object.keys(ctx.state.meta.team?.doneElsewhere ?? {})); if (!want.size) return [];
  for (const l of ctx.git.lines(['log', '-n', '2000', '--format=%H%x1f%(trailers:key=DevPilot-Task,valueonly,separator=%x2C)'])) { const [sha, t] = l.split('\x1f'); for (const id of (t ?? '').split(',')) if (want.has(id.trim()) && !found.has(id.trim())) found.set(id.trim(), sha); }
  return ctx.store.transact((d, emit) => {
    const out = [];
    for (const [id, sha] of found) {
      const i = d.items[id]; if (!i || isVerified(i) || i.impl !== 'proposed') continue;
      Object.assign(i, { impl: 'implemented', verification: 'verified', delivery: 'committed', commit: sha, elsewhere: d.meta.team.doneElsewhere[id] });
      i.history.push({ at: nowIso(ctx.now()), event: `finished by ${i.elsewhere}`, note: sha.slice(0, 10) });
      emit('task.adopted', { item: id, key: `adopt:${id}:${sha}`, summary: `${id} was finished by ${i.elsewhere} and is part of this branch` }); out.push(id);
    }
    return out;
  });
}
