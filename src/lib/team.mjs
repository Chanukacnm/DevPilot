// Team coordination through one Git branch. Each developer owns one small file with the tasks they hold and how many
// workers they run. Updates are compare-and-swap: Git refuses a push that is not based on the newest version, so two
// developers cannot hold the same task. Only IDs, names chosen in the settings, counts and times are shared.
import { clip, fail, nowIso } from './util.mjs';
import { leaves } from './plan.mjs';
import { isVerified } from './lifecycle.mjs';
import { activeWorkers, candidates } from './workers.mjs';
import { projectWork, isCapability } from './spaces.mjs';
import { gitLock } from './commit.mjs';

const ID = { GIT_AUTHOR_NAME: 'DevPilot Flow', GIT_AUTHOR_EMAIL: 'team@devpilot.invalid', GIT_COMMITTER_NAME: 'DevPilot Flow', GIT_COMMITTER_EMAIL: 'team@devpilot.invalid' };
const NAME = /^[A-Za-z0-9][\w.-]{0,39}$/;

function readBoard(ctx) {
  const { remote, branch } = ctx.config.team; const head = ctx.git.remoteHead(remote, branch);
  if (!head.ok) fail('TEAM_UNREACHABLE', `The team branch could not be read: ${clip(head.error, 200)}`);
  if (!head.sha) return { tip: null, people: [] };
  gitLock(ctx, () => ctx.git.run(['fetch', '--quiet', '--no-tags', remote, `refs/heads/${branch}`]));
  const people = [];
  for (const f of ctx.git.zlist(['ls-tree', '-z', '--name-only', head.sha, 'members/'])) {
    let v; try { v = JSON.parse(ctx.git.fileAt(head.sha, f)); } catch { continue; } // one broken file must not stop everyone
    if (!NAME.test(v?.developer ?? '') || f !== `members/${v.developer}.json` || typeof v.items !== 'object' || Number.isNaN(Date.parse(v.expires))) continue;
    people.push({ developer: v.developer, at: v.at, expires: v.expires, workers: Math.max(0, Math.min(500, Number(v.workers) || 0)), items: Object.keys(v.items).filter((k) => typeof k === 'string' && k.length < 80), done: v.done && typeof v.done === 'object' ? v.done : {} });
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
  for (let i = 0; i < 6; i++) {
    const { tip, people } = readBoard(ctx); const d = ctx.state; const now = ctx.now();
    const others = people.filter((p) => p.developer !== me && Date.parse(p.expires) > now); const claims = {};
    for (const p of others) for (const id of p.items) claims[id] ??= { developer: p.developer, expires: p.expires };
    const used = others.reduce((s, p) => s + p.workers, 0); const shared = ctx.config.team.sharedLimit;
    const busy = projectWork(leaves(d.items)).filter((x) => !isVerified(x) && ['assigned', 'in_progress', 'implemented', 'interrupted'].includes(x.impl)).map((x) => x.id);
    const room = Math.max(0, Math.min(ctx.config.concurrency.maxWorkers, shared ? shared - used : Infinity) - activeWorkers(d).length); // never hold more than can start
    const elsewhere = new Set(people.filter((p) => p.developer !== me).flatMap((p) => Object.keys(p.done))); // finished by somebody else: pulled, never built again
    const want = release ? [] : candidates(ctx, d).filter((c) => c.role === 'builder' && !isCapability(c.item) && !claims[c.item.id] && !elsewhere.has(c.item.id)).map((c) => c.item.id).slice(0, room);
    const lost = busy.filter((id) => claims[id]);
    const expires = nowIso(release ? now : now + lease); const items = Object.fromEntries((release ? [] : [...busy.filter((id) => !claims[id]), ...want]).map((id) => [id, nowIso(now)]));
    const done = Object.fromEntries(projectWork(leaves(d.items)).filter((x) => isVerified(x) && x.commit).map((x) => [x.id, x.commit]));
    const mine = { developer: me, at: nowIso(now), expires, workers: activeWorkers(d).length, items, done }; const old = people.find((p) => p.developer === me);
    const same = old && old.workers === mine.workers && JSON.stringify(old.items) === JSON.stringify(Object.keys(items)) && JSON.stringify(old.done) === JSON.stringify(done) && Date.parse(old.expires) - now > lease / 2;
    if (!same && !publish(ctx, tip, mine)) { await new Promise((r) => setTimeout(r, 50 + Math.random() * 250)); continue; }
    for (const id of Object.keys(items)) claims[id] = { developer: me, expires };
    return ctx.store.transact((x) => {
      x.meta.team = { at: nowIso(now), developer: me, claims, others: used, sharedRemaining: shared ? Math.max(0, shared - used - activeWorkers(x).length) : null, members: people.map((p) => ({ developer: p.developer, workers: p.workers, items: p.items, active: Date.parse(p.expires) > now })), doneElsewhere: Object.assign({}, ...people.filter((p) => p.developer !== me).map((p) => Object.fromEntries(Object.keys(p.done).map((k) => [k, p.developer])))), conflicts: lost, error: null };
      return x.meta.team;
    });
  }
  return fail('TEAM_BUSY', 'The team branch changes too quickly. It is tried again on the next step.');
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
