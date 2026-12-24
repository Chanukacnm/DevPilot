// The implementation plan: epic > story > task > micro-task. This module checks structure and dependencies, and merges
// changes into existing state without losing stable IDs or history.
import { asArray, clip, fail, globsOverlap, hashOf, nowIso, uniq } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';

const PARENT_KIND = { epic: [], story: ['epic'], task: ['story', 'epic'], micro: ['task'] };
export const PRIORITY = { urgent: 0, high: 1, normal: 2, low: 3 };

/** Work happens on micro-tasks, and on tasks that have none. A parent is never counted as well as its children. */
export function leaves(items) {
  const withChildren = new Set(Object.values(items).filter((x) => x.kind === 'micro').map((x) => x.parent));
  return Object.values(items).filter((x) => x.kind === 'micro' || (x.kind === 'task' && !withChildren.has(x.id)));
}
export const isLeaf = (items, item) => leaves(items).some((l) => l.id === item.id);

export function ancestors(items, item) {
  const out = [];
  const seen = new Set();
  let node = item;
  while (node && !seen.has(node.id)) { seen.add(node.id); out.push(node); node = items[node.parent]; }
  return out;
}

/** Dependencies that apply to a leaf: its own plus those of every parent. Depending on a parent means all its leaves. */
export function effectiveDeps(items, leaf, allLeaves = leaves(items)) {
  const own = uniq(ancestors(items, leaf).flatMap((n) => asArray(n.dependsOn)));
  if (!own.length) return [];
  const out = new Set();
  for (const d of own) {
    if (!items[d]) { out.add(d); continue; } // a missing dependency stays visible and keeps the task waiting
    for (const l of allLeaves) if (l.id !== leaf.id && ancestors(items, l).some((n) => n.id === d)) out.add(l.id);
  }
  return [...out];
}

export function dependencyMap(items) {
  const all = leaves(items);
  return new Map(all.map((l) => [l.id, effectiveDeps(items, l, all)]));
}

export function findCycle(items) {
  const deps = dependencyMap(items);
  const mark = new Map();
  const trail = [];
  const visit = (id) => {
    if (mark.get(id) === 'done') return null;
    if (mark.get(id) === 'open') return [...trail.slice(trail.indexOf(id)), id];
    mark.set(id, 'open');
    trail.push(id);
    for (const d of deps.get(id) ?? []) { const c = visit(d); if (c) return c; }
    trail.pop();
    mark.set(id, 'done');
    return null;
  };
  for (const id of deps.keys()) { const c = visit(id); if (c) return c; }
  return null;
}

const BAD_PATH = /^([\\/]|[A-Za-z]:)|(^|[\\/])\.\.([\\/]|$)|^\.(git|devpilot)([\\/]|$)/i;

// Task IDs become folder and Git reference names, and Windows reserves some of them.
const UNSAFE_ID = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)|\.\.|\.$|\.lock$/i;

/** Fields that trace a task to the design. Each names IDs of the current design versions. */
export const DESIGN_REFS = ['screens', 'components', 'entities', 'dtos', 'endpoints', 'architecture'];

/** The layers a task builds when it does not say: from its role, and from the design IDs it names. */
const ROLE_LAYERS = { frontend: ['ui'], backend: ['api'], database: ['data'], integration: ['integration'] };
const REF_LAYERS = { screens: ['ui'], components: ['ui'], endpoints: ['api'], entities: ['data', 'model'], dtos: ['model'] };
/** The layers a task builds: its own "layer" or "layers", or else what its role and the design IDs it names say. */
export function taskLayers(it) {
  const own = uniq([...asArray(it.layer), ...asArray(it.layers)].filter(Boolean)); if (own.length) return own;
  return uniq([...(ROLE_LAYERS[it.role] ?? []), ...Object.entries(REF_LAYERS).flatMap(([k, l]) => (asArray(it[k]).length ? l : []))]);
}
/** A feature is a story (or epic) that is one user-visible feature, or that names the layers it spans. */
export const isFeature = (it) => !!it && (it.feature === true || (['epic', 'story'].includes(it.kind) && asArray(it.layers).length > 0));
/** The tasks below a feature, and for each layer it names the tasks that build that layer. */
export function featureLayers(items, feature, all = leaves(items)) {
  const tasks = all.filter((l) => l.id !== feature.id && ancestors(items, l).some((n) => n.id === feature.id));
  return { tasks, layers: uniq(asArray(feature.layers)).map((layer) => ({ layer, tasks: tasks.filter((l) => taskLayers(l).includes(layer)).map((l) => l.id) })) };
}

/** `known`: the IDs of the current design, by kind. When it is given, every design ID a task names must be in it. */
export function checkPlan(plan, existing = {}, { known = null } = {}) {
  const errors = validate(loadSchema('plan'), plan);
  const warnings = [];
  if (errors.length) return { errors, warnings };
  const items = { ...existing };
  const seen = new Set();
  const byLower = new Map(Object.keys(existing).map((k) => [k.toLowerCase(), k]));
  for (const it of plan.items) {
    if (seen.has(it.id)) errors.push(`${it.id}: this ID is used twice`);
    seen.add(it.id);
    if (UNSAFE_ID.test(it.id)) errors.push(`${it.id}: this ID cannot be used as a folder or reference name`);
    const lower = it.id.toLowerCase();
    if (byLower.has(lower) && byLower.get(lower) !== it.id) errors.push(`${it.id}: differs from ${byLower.get(lower)} only by letter case`);
    byLower.set(lower, it.id);
    if (existing[it.id] && existing[it.id].kind !== it.kind) errors.push(`${it.id}: was a ${existing[it.id].kind} and cannot become a ${it.kind}`);
    items[it.id] = { ...existing[it.id], ...it };
  }
  const leafIds = new Set(leaves(items).map((l) => l.id));
  for (const it of plan.items) {
    const merged = items[it.id];
    if (it.parent && !items[it.parent]) errors.push(`${it.id}: parent ${it.parent} does not exist`);
    else if (it.parent && !PARENT_KIND[it.kind].includes(items[it.parent].kind)) errors.push(`${it.id}: a ${it.kind} cannot belong to a ${items[it.parent].kind}`);
    if (it.kind === 'micro' && !merged.parent) errors.push(`${it.id}: a micro-task needs a parent task`);
    if (known) for (const k of DESIGN_REFS) for (const x of asArray(it[k])) if (!(known[k] ?? []).includes(x)) errors.push(`${it.id}: ${x} is not in the current design (${k})`);
    if (it.feature && it.kind !== 'story') errors.push(`${it.id}: only a story can be a feature`);
    if (it.feature && !asArray(it.layers).length) errors.push(`${it.id}: a feature names its layers, for example ["ui", "api", "data"]`);
    for (const d of asArray(it.dependsOn)) {
      if (d === it.id) errors.push(`${it.id}: depends on itself`);
      else if (!items[d]) errors.push(`${it.id}: depends on ${d}, which does not exist`);
      else if (ancestors(items, merged).some((n) => n.id === d)) errors.push(`${it.id}: depends on its own parent ${d}`);
    }
    if (!leafIds.has(it.id)) continue;
    if (!asArray(merged.acceptance).length) errors.push(`${it.id}: needs at least one acceptance criterion`);
    if (!asArray(merged.files).length) errors.push(`${it.id}: needs the files it expects to change`);
    for (const f of asArray(merged.files)) if (BAD_PATH.test(f)) errors.push(`${it.id}: "${f}" is not an allowed project path`);
    if (!asArray(merged.tests).length && merged.role !== 'documentation') warnings.push(`${it.id}: names no tests`);
    if ((merged.estimateMinutes ?? 0) > 60) warnings.push(`${it.id}: estimated at ${merged.estimateMinutes} minutes. Consider splitting it`);
  }
  // Every layer a feature names needs a task that builds it, or the feature never counts as implemented (see featureState).
  const touched = new Set(plan.items.flatMap((it) => ancestors(items, items[it.id]).map((n) => n.id)));
  const all = leaves(items);
  for (const f of Object.values(items).filter((x) => isFeature(x) && touched.has(x.id))) for (const l of featureLayers(items, f, all).layers) if (!l.tasks.length) warnings.push(`${f.id}: the feature names the layer "${l.layer}", and no task below it builds that layer. Until a task with "layer": "${l.layer}" is added or the layer is taken out, the feature is never implemented`);
  if (!errors.length) {
    const cycle = findCycle(items);
    if (cycle) errors.push(`Dependencies form a loop: ${cycle.join(' → ')}`);
    const titles = new Map();
    for (const l of leaves(items)) {
      const key = `${l.parent ?? ''}|${l.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()}`;
      if (titles.has(key)) errors.push(`${l.id}: duplicates ${titles.get(key)} ("${l.title}")`);
      else titles.set(key, l.id);
    }
  }
  return { errors, warnings, items };
}

const contract = (it) => ({
  kind: it.kind, title: it.title, objective: it.objective ?? '', requirements: asArray(it.requirements), acceptance: asArray(it.acceptance).map((a) => a.text ?? a),
  gates: asArray(it.gates).map((g) => [g.kind, g.title, g.decision ?? '']), deferred: !!it.deferred, risk: it.risk ?? 'normal',
});
/** What was agreed for an item, including what its builder is told and may change. A change here needs a new approval. */
export const scopeHash = (it) => hashOf({ ...contract(it), description: it.description ?? '', files: asArray(it.planned ?? it.files), tests: asArray(it.tests), design: designRefs(it) });
// Only tasks that name a design carry it in their hash, so that plans made before design first keep their approvals.
const designRefs = (it) => { const r = Object.fromEntries(DESIGN_REFS.filter((k) => asArray(it[k]).length).map((k) => [k, asArray(it[k])])); return Object.keys(r).length ? r : undefined; };
export const planHash = (items) => hashOf(Object.values(items).map((i) => [i.id, scopeHash(i)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));

export function applyPlan(state, plan, { now = Date.now(), source = 'plan' } = {}) {
  const { errors, warnings } = checkPlan(plan, state.items);
  if (errors.length) fail('BAD_PLAN', `The plan has ${errors.length} problem(s):\n- ${errors.slice(0, 40).join('\n- ')}`, errors);
  const added = []; const changed = []; const reopened = [];
  for (const raw of plan.items) {
    const old = state.items[raw.id];
    const acceptance = raw.acceptance ? raw.acceptance.map((t, i) => (old?.acceptance?.[i]?.text === t ? old.acceptance[i] : { id: `AC-${i + 1}`, text: t })) : old?.acceptance ?? [];
    const next = {
      parent: null, dependsOn: [], requirements: [], files: [], resources: [], tests: [], gates: [], priority: 'normal', risk: 'normal', workstream: 'default', role: 'builder', objective: '', description: '',
      impl: 'proposed', verification: 'none', delivery: 'none', activation: 'not_applicable', hold: null, cycle: 0, history: [], createdAt: nowIso(now), source,
      ...old, ...raw, acceptance,
    };
    next.gates = asArray(next.gates).map((g, i) => {
      const before = old?.gates?.find((x) => x.title === g.title && x.kind === g.kind);
      return { status: 'open', ...before, ...g, id: `${raw.id}-G${i + 1}` };
    });
    if (next.gates.some((g) => g.kind === 'production') && next.activation === 'not_applicable') next.activation = 'gated';
    if (next.deferred) next.hold = { kind: 'deferred', reason: next.hold?.reason ?? 'Deferred in the plan', at: nowIso(now) };
    else if (next.hold?.kind === 'deferred') next.hold = null;
    // "files" grows while the task is worked on. The agreement is about the files that were planned.
    next.planned = raw.files ?? old?.planned ?? old?.files ?? [];
    if (old && raw.files && hashOf(raw.files) === hashOf(old.planned ?? old.files)) next.files = old.files;
    // Finished work stays finished when only its instructions are worded differently.
    if (old?.verification === 'verified' && hashOf(contract(old)) === hashOf(contract(next))) Object.assign(next, { description: old.description, files: old.files, planned: old.planned ?? old.files, tests: old.tests });
    next.scope = scopeHash(next);
    if (!old) added.push(raw.id);
    else if (old.scope !== next.scope) {
      changed.push(raw.id);
      // A yes to a risk was given for the task as it was. The user is asked again for the new one.
      for (const g of next.gates) if (['security-approval', 'uat', 'release', 'production'].includes(g.kind) && g.status === 'cleared') Object.assign(g, { status: 'open', evidence: '' });
      if (next.activation !== 'not_applicable') next.activation = 'gated';
      next.history = [...old.history, { at: nowIso(now), event: 'scope changed', note: clip(source, 120) }];
      // Work that has begun gets a new round of reviews for the new scope. Committed work starts from the newest commit,
      // and unfinished work keeps its working copy. A running agent still has the old assignment, so its result no longer counts.
      if (old.verification === 'verified' && old.delivery !== 'none') Object.assign(next, { impl: 'proposed', verification: 'none', delivery: 'none', cycle: 0, round: (old.round ?? 0) + 1, snapshot: null, base: null, workspace: '', commit: null, retests: 0, earlierCommits: [...(old.earlierCommits ?? []), ...(old.commit ? [old.commit] : [])] });
      else if (!['proposed', 'ready'].includes(old.impl)) Object.assign(next, { impl: 'interrupted', verification: 'none', cycle: 0, round: (old.round ?? 0) + 1, retests: 0 });
      if (!['proposed', 'ready'].includes(old.impl)) {
        reopened.push(raw.id); next.acceptance = acceptance.map(({ id, text }) => ({ id, text }));
        for (const w of Object.values(state.workers)) if (w.item === raw.id && ['reserved', 'running'].includes(w.status)) Object.assign(w, { status: 'discarded', endedAt: nowIso(now), note: 'The scope of the task changed' });
      }
    }
    state.items[raw.id] = next;
  }
  if (plan.objective) state.meta.objective = plan.objective;
  return { added, changed, reopened, warnings };
}

export const filesConflict = (a, b) => asArray(a).some((x) => asArray(b).some((y) => globsOverlap(x, y)));

/** Remaining minutes on the longest chain that starts at each leaf. Longest first shortens the whole plan. */
export function criticalPath(items, isDone) {
  const deps = dependencyMap(items);
  const dependants = new Map([...deps.keys()].map((id) => [id, []]));
  for (const [id, ds] of deps) for (const d of ds) dependants.get(d)?.push(id);
  const memo = new Map();
  const depth = (id) => {
    if (memo.has(id)) return memo.get(id);
    memo.set(id, 0); // guards against loops, which checkPlan already rejects
    const own = isDone(items[id]) ? 0 : items[id].estimateMinutes ?? 15;
    const v = own + Math.max(0, ...dependants.get(id).map(depth));
    memo.set(id, v);
    return v;
  };
  for (const id of deps.keys()) depth(id);
  return { minutes: memo, dependants };
}
