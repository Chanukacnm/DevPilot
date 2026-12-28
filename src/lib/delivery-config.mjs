// The delivery configuration, approved once by the user's typed "approve A-n": the repository (known by the address of its
// remote, kept only as a fingerprint), the remote, the source branch and the target. While that approval holds, verified
// commits go to the route's open pull request without an approval each (delivery.mjs), and a CI correction that changes
// only files of the pull request's tasks needs no new scope approval (approvals.mjs). It is asked again only when one of
// the four values changes. DevPilot still creates and switches no branch, and never approves or merges.
//
// The scope approval counts the delivery settings too (policyFingerprint in config.mjs), so writing a new target or remote
// would make it out of date, and the user would approve twice. When the answer changes only these values, it records that
// the fingerprint before and the one after differ in nothing else; scopeApproval follows that record. Any other change of
// the settings, such as turning delivery on or adding a route, still needs the scope approval again.
import { clip, fail, hashOf, nowIso, readJson } from './util.mjs';
import { configFile, loadConfig, policyFingerprint, saveConfig } from './config.mjs';
import { requestApproval } from './approvals.mjs';

// Which remote a record is for, without keeping its address (it can hold a token).
export const remoteIdOf = (url) => hashOf(String(url).trim()).slice(0, 16);
const bindingOf = (v) => `delivery-config:${hashOf({ repo: v.repo, remote: v.remote, source: v.source, target: v.target })}`;
// The address as shown to the user: without a user name or token in it.
const shown = (url) => clip(String(url).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1'), 200);
/** A route that passes merged work on from another route's target pushes nothing, so it has no source branch to approve. */
const relayOf = (routes, r) => !!r.source && routes.some((x) => x.id !== r.id && x.target === r.source);

/**
 * The four values a route delivers with now: the checked-out branch is the source. Null when the remote has no address,
 * no branch is checked out, or the route names another source than the checked-out branch.
 */
export function deliveryValues(ctx, route, remote = ctx.config.delivery.remote) {
  const url = ctx.git?.try(['remote', 'get-url', remote]); const source = ctx.git?.branch();
  if (!url || !source || (route.source && route.source !== source)) return null;
  return { repo: remoteIdOf(url), remote, source, target: route.target };
}

/** The user's typed approval that covers this route as it is now, or null. */
export function configApproval(ctx, d, route) {
  const list = Object.values(d.approvals ?? {}).filter((a) => a.kind === 'delivery-config' && a.status === 'approved' && a.applied && !a.problem); if (!list.length || !route) return null;
  const v = deliveryValues(ctx, route); if (!v) return null; const b = bindingOf(v);
  return list.reverse().find((a) => a.binding === b) ?? null;
}
/** The approval for the route's repository, remote and target, whatever branch it named: to say why another branch waits. */
export const configFor = (ctx, d, route, branch) => Object.values(d.approvals ?? {}).filter((a) => a.kind === 'delivery-config' && a.status === 'approved' && a.applied && !a.problem).reverse().find((a) => a.items?.source === branch && a.items?.target === route.target && a.items?.remote === ctx.config.delivery.remote) ?? null;

/**
 * Ask for the typed approval of the delivery configuration: the checked-out branch, the target (the existing route's
 * target when none is given) and the remote. Nothing is asked when an approval of exactly these values holds already.
 */
export function requestDeliveryConfig(ctx, d, emit, { target = null, remote = null } = {}) {
  const c = ctx.config.delivery; const branch = ctx.git.branch();
  if (!branch) fail('DETACHED_HEAD', 'No branch is checked out. Check out the branch pull requests should come from, then run: devpilot delivery setup');
  if (c.provider === 'none') fail('NO_PROVIDER', 'No pull request service is set. Choose one first: devpilot config set delivery.provider github (or azure-devops). It is part of the scope approval');
  remote = remote || c.remote || 'origin';
  const url = ctx.git.try(['remote', 'get-url', remote]); if (!url) fail('NO_REMOTE', `The remote "${remote}" is not set up in this repository. Add it, or name another one: devpilot delivery setup --remote <name>`);
  const pushing = c.routes.filter((r) => !relayOf(c.routes, r));
  // The route of that target, else the one route that pushes, else a new one. Only its source and target change.
  const route = (target ? pushing.find((r) => r.target === target) : null) ?? pushing.find((r) => !r.source || r.source === branch) ?? pushing[0] ?? null;
  target ||= route?.target ?? null;
  if (!target) fail('USAGE', 'Name the branch pull requests go to: devpilot delivery setup --target <branch>');
  if (!ctx.git.validBranch(target)) fail('BAD_BRANCH', `"${target}" is not a usable branch name.`);
  if (target === branch) fail('SOURCE_IS_TARGET', `"${branch}" is checked out, and it is the target. A pull request needs a source branch of its own, and DevPilot creates none. Check out your own branch, then run: devpilot delivery setup`);
  const other = c.routes.find((r) => r.target === branch && r.id !== route?.id); if (other) fail('SOURCE_IS_TARGET', `"${branch}" is the target of route ${other.id}, so nothing is delivered from it. Check out your own branch, then run: devpilot delivery setup`);
  const id = route?.id ?? newRouteId(c.routes, target); const v = { repo: remoteIdOf(url), remote, source: branch, target };
  const binding = bindingOf(v); const create = !route; const authorize = !c.authorized;
  const done = Object.values(d.approvals).filter((a) => a.kind === 'delivery-config' && a.status === 'approved' && a.applied && !a.problem && a.binding === binding).at(-1);
  if (done && route && route.target === target && (!route.source || route.source === branch) && c.remote === remote && c.authorized) return { approval: done, already: true };
  const extra = [...(create ? [`a new route "${id}"`] : []), ...(authorize ? ['turning pull requests on (delivery.authorized)'] : [])];
  const a = requestApproval(ctx, d, emit, {
    kind: 'delivery-config', title: `Deliver "${branch}" to "${target}" on ${remote} automatically`, binding, items: { ...v, route: id, create, authorize },
    details: [
      `Repository: ${shown(url)} (remote "${remote}")`,
      `Source: "${branch}", the checked-out branch. DevPilot never creates or switches branches`,
      `Target: "${target}". DevPilot never pushes it, and never approves or merges a pull request`,
      'After this approval: verified commits that pass the combined checks are pushed to the source branch and added to its open pull request, or a new one; the description is updated; CI failures get corrective tasks; and you are told when the pull request is ready for a person to review and merge. No approval is asked for each commit, push or pull request',
      'A CI correction that changes only files of the pull request\'s tasks needs no new scope approval. A change to any other file still does',
      'Every other gate stays: protected branches, security, migrations, API contract, planning-stage findings, and the check for secrets and protected names before each push',
      'Asked again only when the repository, the remote, the source branch or the target changes',
      ...(extra.length ? [`This also changes ${extra.join(' and ')}, which the scope approval covers, so the scope approval is asked again too`] : []),
    ],
  });
  return { approval: a, already: false };
}
const newRouteId = (routes, target) => { const base = (String(target).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'main').replace(/^[^a-z0-9]/, 'r'); let id = base; for (let n = 2; routes.some((r) => r.id === id); n++) id = `${base}-${n}`; return id; };

/**
 * Apply an approved delivery configuration once: checked again, then written into the settings. When only the remote and
 * the route's source and target change, the scope approval goes on with the new settings (see the top of this file).
 */
export function applyDeliveryConfig(ctx, d, emit, a) {
  if (a.kind !== 'delivery-config' || a.status !== 'approved') return;
  const { repo, remote, source, target, route: id, create, authorize } = a.items ?? {};
  const url = ctx.git.try(['remote', 'get-url', remote]);
  if (!url || remoteIdOf(url) !== repo) { a.problem = `The address of the remote "${remote}" changed after the request, so nothing was set up. Ask again: devpilot delivery setup`; return; }
  // Both fingerprints are of the settings file as it is written, not of the settings this process read when it started: a
  // change made to the file since then is on both sides, so a scope approval without it is not carried over it.
  const prints = (c) => [policyFingerprint(c, d), policyFingerprint(c)];
  let before; try { before = prints(loadConfig(ctx.root)); } catch (e) { a.problem = clip(`The settings could not be read: ${e.message}`, 600); return; }
  const raw = readJson(configFile(ctx.root), {}); const del = (raw.delivery ??= {}); const routes = (del.routes ??= []);
  const r = routes.find((x) => x.id === id);
  if (r) Object.assign(r, { source, target }); else routes.push({ id, source, target });
  del.remote = remote; if (authorize) del.authorized = true;
  let config; try { config = saveConfig(ctx.root, raw); } catch (e) { a.problem = clip(`The settings could not be saved: ${e.message}`, 600); return; }
  // This process goes on with the new values too.
  Object.assign(ctx.config.delivery, config.delivery);
  const after = prints(config);
  // Only the four approved values changed: the fingerprints before and after are recorded, and a scope approval of the one
  // counts for the other. A new route or turning delivery on is more than that.
  if (r && !authorize) a.items.carries = before.map((x, i) => [x, after[i]]).filter(([x, y]) => x !== y);
  a.items.appliedAt = nowIso(ctx.now());
  emit('delivery.configured', { key: `delivery-config:${a.id}`, summary: `Delivery of "${source}" to "${target}" on ${remote} is set up (${a.id}). Verified commits go to its pull request without an approval each. DevPilot never approves or merges` });
}
