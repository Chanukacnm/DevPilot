// The dependency graph: requirements, design, plan, findings, tests and deployment as typed nodes and typed edges.
//
// An edge points from a node to what it needs: "S-1 uses C-1" means a change to C-1 can affect S-1. impactOf() walks the
// edges backwards from what changed and gives each affected node with the chain of reasons. Where the graph cannot say
// (a file no task, test or design maps, an unknown ID, a test whose closure is uncertain or whose knowledge is stale) the
// answer gets wider, never narrower: to the file's module, or to everything. Callers only ever add what it returns to
// what their own rules already include.
//
// It is built from the saved state, the design manifest with the files of its recorded versions, and (when given) the
// knowledge model for tests, modules and deployment files. The parts taken from the knowledge model are as incremental as
// that model; the rest is cheap to read again.
import fs from 'node:fs';
import path from 'node:path';
import { clip, globsOverlap, hashOf, matchesAny, nowIso, toPosix, uniq } from './util.mjs';
import { ARTIFACTS, REF_KINDS, approvedVersion, artifactFile, currentVersion, gateArtifacts, readManifest, refsOf } from './artifacts.mjs';
import { dependencyMap, effectiveDeps, leaves } from './plan.mjs';
import { currentFacts, moduleFolders, moduleOf } from './knowledge.mjs';

export const NODE_TYPES = ['requirement', 'screen', 'component', 'architecture', 'decision', 'entity', 'dto', 'endpoint', 'artifact', 'approval', 'task', 'finding', 'test', 'file', 'module', 'deployment'];
/** Edge types, read as "from <type> to". */
export const EDGE_TYPES = {
  implements: 'a task builds a design element or requirement; a screen or entity serves a requirement',
  uses: 'a screen uses a component or endpoint; a component an endpoint; an endpoint a DTO; a DTO an entity',
  exposes: 'an architecture component exposes an endpoint',
  persists: 'an architecture component or endpoint stores an entity',
  tests: 'a test checks a task, or reads a file (its closure)',
  'depends-on': 'a task needs another task; a story or epic needs its parts; an entity refers to another; a deployment ships a module',
  'found-in': 'a finding was raised in a task or a file',
  'defined-in': 'a design element is defined in a recorded artifact version',
  approves: 'an approval approved an artifact version',
  owns: 'a task changed a file',
  contains: 'a module holds a file',
};
const KIND_TYPE = { screens: 'screen', components: 'component', entities: 'entity', dtos: 'dto', endpoints: 'endpoint' };
const DESIGN_TYPES = new Set(['screen', 'component', 'architecture', 'decision', 'entity', 'dto', 'endpoint']);
const TWO_WAY = new Set(['exposes', 'persists']);
const designNode = (k, x) => (k === 'architecture' ? (/^ADR-/.test(x) ? `decision:${x}` : `architecture:${x}`) : `${KIND_TYPE[k]}:${x}`);
const idType = (x) => (/^S-\d+$/.test(x) ? 'screen' : /^C-\d+$/.test(x) ? 'component' : /^E-\d+$/.test(x) ? 'entity' : /^D-\d+$/.test(x) ? 'dto' : /^API-\d+$/.test(x) ? 'endpoint' : /^ADR-\d+$/.test(x) ? 'decision' : /^AC-\d+$/.test(x) ? 'architecture' : null);
const artifactNode = (id, v) => `artifact:${id}@v${v}`;

class Graph {
  constructor(root) { this.root = root; this.nodes = new Map(); this.edges = []; this.out = new Map(); this.in = new Map(); this.keys = new Set(); this.incomplete = []; this.modules = []; this.current = {}; }
  node(id, type, label = '', data = {}) {
    const n = this.nodes.get(id);
    if (n) { if (n.missing && !data.missing) delete n.missing; if (label && !n.label) n.label = label; Object.assign(n, data); return n; }
    const x = { id, type, label: clip(label, 200), ...data }; this.nodes.set(id, x); return x;
  }
  /** A node something refers to, made when it is not defined anywhere. */
  ensure(id, type) { return this.nodes.get(id) ?? this.node(id, type, id.slice(id.indexOf(':') + 1), { missing: true }); }
  edge(from, to, type) {
    const k = `${from}|${type}|${to}`; if (from === to || this.keys.has(k)) return; this.keys.add(k);
    const e = { from, to, type }; this.edges.push(e);
    if (!this.out.has(from)) this.out.set(from, []); this.out.get(from).push(e); if (!this.in.has(to)) this.in.set(to, []); this.in.get(to).push(e);
  }
  file(rel) { const f = toPosix(rel).replace(/^\.\//, ''); const id = `file:${f}`; if (!this.nodes.has(id)) { this.node(id, 'file', f); const m = moduleOf(f, this.modules); if (m !== '.') { this.node(`module:${m}`, 'module', m); this.edge(`module:${m}`, id, 'contains'); } } return id; }
}

/** Read one file of a recorded version. A file that is missing or changed since it was recorded is not used. */
function versionFile(g, id, v, rel, parse = true) {
  try { const text = fs.readFileSync(artifactFile(g.root, id, v.v, rel), 'utf8'); return parse ? JSON.parse(text.replace(/^\uFEFF/, '')) : text; } catch (e) { g.incomplete.push(`${id} version ${v.v}, ${rel}: ${clip(e.message, 160)}`); return null; }
}
const has = (v, rel) => v.files.some((f) => f.path === rel);
const list = (x) => (Array.isArray(x) ? x.filter((y) => typeof y === 'string') : []);
const mentions = (text, re) => uniq(String(text).match(re) ?? []);

/** The design of the current versions: what is defined where, and how the parts use each other. */
function addDesign(g, m) {
  const versions = (id) => uniq([currentVersion(m, id), approvedVersion(m, id)].filter(Boolean));
  for (const id of Object.keys(m.artifacts)) {
    if (!ARTIFACTS[id]) continue;
    for (const v of versions(id)) g.node(artifactNode(id, v.v), 'artifact', `${ARTIFACTS[id].title}, version ${v.v}`, { artifact: id, v: v.v, status: v.status, current: v.v === m.artifacts[id].current });
    if (m.artifacts[id].current) g.current[id] = artifactNode(id, m.artifacts[id].current);
  }
  const def = (node, type, label, id, v, data = {}) => { g.node(node, type, label, data); g.edge(node, artifactNode(id, v.v), 'defined-in'); };
  // Requirements of the requirements artifact: "- FR-1: ..." lines.
  const req = currentVersion(m, 'requirements');
  if (req && has(req, 'PRD.md')) { const text = versionFile(g, 'requirements', req, 'PRD.md', false) ?? ''; for (const l of text.split(/\r?\n/)) { const x = /^\s*[-*]\s*\**((?:FR|NFR|SEC|AC|REQ)-\d+)\**\s*[:.)-]\s*(.+)$/.exec(l); if (x) def(`requirement:${x[1]}`, 'requirement', x[2], 'requirements', req); } }
  // The data model first: endpoints name DTOs by their names too.
  const dtoByName = new Map(); const data = currentVersion(m, 'data');
  if (data) {
    const doc = has(data, 'models.json') ? versionFile(g, 'data', data, 'models.json') : null;
    if (doc) {
      for (const e of Array.isArray(doc.entities) ? doc.entities : []) {
        if (!/^E-\d+$/.test(e?.id ?? '')) continue; def(`entity:${e.id}`, 'entity', e.name ?? e.id, 'data', data);
        for (const r of list(e.requirements)) g.edge(`entity:${e.id}`, g.ensure(`requirement:${r}`, 'requirement').id, 'implements');
        for (const to of uniq([...(e.relations ?? []).map((r) => r?.to), ...(e.fields ?? []).map((f) => f?.references)].filter((x) => /^E-\d+$/.test(x ?? '')))) g.edge(`entity:${e.id}`, g.ensure(`entity:${to}`, 'entity').id, 'depends-on');
      }
      for (const x of Array.isArray(doc.dtos) ? doc.dtos : []) {
        if (!/^D-\d+$/.test(x?.id ?? '')) continue; def(`dto:${x.id}`, 'dto', x.name ?? x.id, 'data', data); if (typeof x.name === 'string') dtoByName.set(x.name, x.id);
        for (const to of uniq([...list(x.entities), ...(x.fields ?? []).map((f) => f?.references)].filter((y) => /^E-\d+$/.test(y ?? '')))) g.edge(`dto:${x.id}`, g.ensure(`entity:${to}`, 'entity').id, 'uses');
      }
    } else for (const [k, type] of [['entities', 'entity'], ['dtos', 'dto']]) for (const x of data.ids?.[k] ?? []) def(`${type}:${x}`, type, x, 'data', data, { partial: true });
  }
  const ui = currentVersion(m, 'ui-design');
  if (ui) {
    const screens = has(ui, 'screens.json') ? versionFile(g, 'ui-design', ui, 'screens.json') : null; const comps = has(ui, 'components.json') ? versionFile(g, 'ui-design', ui, 'components.json') : null;
    const uses = (from, x) => { for (const c of list(x.components)) g.edge(from, g.ensure(`component:${c}`, 'component').id, 'uses'); for (const a of uniq([...list(x.endpoints), ...list(x.api)]).filter((y) => /^API-\d+$/.test(y))) g.edge(from, g.ensure(`endpoint:${a}`, 'endpoint').id, 'uses'); };
    for (const c of Array.isArray(comps?.components) ? comps.components : []) if (/^C-\d+$/.test(c?.id ?? '')) { def(`component:${c.id}`, 'component', c.name ?? c.id, 'ui-design', ui); uses(`component:${c.id}`, c); }
    for (const s of Array.isArray(screens?.screens) ? screens.screens : []) if (/^S-\d+$/.test(s?.id ?? '')) { def(`screen:${s.id}`, 'screen', s.title ?? s.id, 'ui-design', ui); uses(`screen:${s.id}`, s); for (const r of list(s.requirements)) g.edge(`screen:${s.id}`, g.ensure(`requirement:${r}`, 'requirement').id, 'implements'); }
    if (!screens || !comps) for (const [k, type] of [['screens', 'screen'], ['components', 'component']]) for (const x of ui.ids?.[k] ?? []) if (!g.nodes.has(`${type}:${x}`)) def(`${type}:${x}`, type, x, 'ui-design', ui, { partial: true });
  }
  const api = currentVersion(m, 'api');
  if (api) {
    const doc = has(api, 'api/openapi.json') ? versionFile(g, 'api', api, 'api/openapi.json') : null; const schemas = doc?.components?.schemas ?? {};
    for (const [p, ops] of Object.entries(doc?.paths ?? {})) for (const [method, op] of Object.entries(ops ?? {})) {
      const id = [op?.operationId, op?.['x-id']].find((x) => /^API-\d+$/.test(x ?? '')); if (!id) continue;
      def(`endpoint:${id}`, 'endpoint', `${method.toUpperCase()} ${p}`, 'api', api); const text = JSON.stringify(op);
      // DTOs by ID, by an x-dtos list, or by the name of a referenced schema; one level of referenced schemas is read too.
      const refs = mentions(text, /#\/components\/schemas\/[\w.-]+/g).map((r) => r.split('/').pop()); const deep = refs.map((r) => JSON.stringify(schemas[r] ?? '')).join(' ');
      for (const d of uniq([...mentions(`${text} ${deep}`, /\bD-\d+\b/g), ...refs.map((r) => dtoByName.get(r)).filter(Boolean)])) g.edge(`endpoint:${id}`, g.ensure(`dto:${d}`, 'dto').id, 'uses');
      for (const e of mentions(`${text} ${deep}`, /\bE-\d+\b/g)) g.edge(`endpoint:${id}`, g.ensure(`entity:${e}`, 'entity').id, 'persists');
    }
    if (!doc) for (const x of api.ids?.endpoints ?? []) if (!g.nodes.has(`endpoint:${x}`)) def(`endpoint:${x}`, 'endpoint', x, 'api', api, { partial: true });
    const md = has(api, 'API_CONTRACTS.md') ? versionFile(g, 'api', api, 'API_CONTRACTS.md', false) ?? '' : '';
    for (const l of md.split(/\r?\n/)) for (const a of mentions(l, /\bAPI-\d+\b/g)) { g.ensure(`endpoint:${a}`, 'endpoint'); for (const d of mentions(l, /\bD-\d+\b/g)) g.edge(`endpoint:${a}`, g.ensure(`dto:${d}`, 'dto').id, 'uses'); for (const e of mentions(l, /\bE-\d+\b/g)) g.edge(`endpoint:${a}`, g.ensure(`entity:${e}`, 'entity').id, 'persists'); }
  }
  const arch = currentVersion(m, 'architecture');
  if (arch) {
    const text = has(arch, 'ARCHITECTURE.md') ? versionFile(g, 'architecture', arch, 'ARCHITECTURE.md', false) ?? '' : '';
    // "- AC-1: Orders service, serves API-1 and API-2 and stores E-1": the IDs on a component's own line are what it relates to.
    for (const l of text.split(/\r?\n/)) {
      const x = /^\s*(?:[-*]\s*)?\**(AC-\d+)\**\s*[:.)-]\s*(.+)$/.exec(l); if (!x) continue; const from = `architecture:${x[1]}`; def(from, 'architecture', x[2], 'architecture', arch);
      for (const y of mentions(l, /\b(?:API|E|S|C|AC|ADR|D)-\d+\b/g)) { const t = idType(y); if (!t || y === x[1]) continue; g.edge(from, g.ensure(`${t}:${y}`, t).id, t === 'endpoint' ? 'exposes' : t === 'entity' ? 'persists' : ['screen', 'component', 'dto'].includes(t) ? 'uses' : 'depends-on'); }
    }
    for (const f of arch.files) { const a = /^adr\/(ADR-\d+)\.md$/.exec(f.path); if (a) def(`decision:${a[1]}`, 'decision', a[1], 'architecture', arch); }
    for (const a of arch.ids?.decisions ?? []) if (!g.nodes.has(`decision:${a}`)) def(`decision:${a}`, 'decision', a, 'architecture', arch, { partial: true });
  }
}

/**
 * Build the graph. `knowledge` (from readKnowledge or refreshKnowledge) adds tests with their closures, modules and
 * deployment files. Without it, tests are only those the tasks name, and the graph says so in `incomplete`.
 */
export function dependencyGraph(ctx, { state = ctx.state, knowledge = null } = {}) {
  const g = new Graph(ctx.root); const m = readManifest(ctx.root); const items = state.items ?? {};
  g.modules = knowledge ? currentFacts(knowledge, 'modules').map((f) => f.subject) : [];
  if (knowledge) { const files = currentFacts(knowledge, 'tests').flatMap((f) => f.value?.closure ?? []); if (!g.modules.length) g.modules = moduleFolders(files); }
  for (const r of Object.values(state.instructions ?? {})) if (r.status === 'active' && ['requirement', 'acceptance', 'constraint'].includes(r.type)) g.node(`requirement:${r.id}`, 'requirement', r.text ?? r.id, { requirementType: r.type });
  addDesign(g, m);
  for (const a of Object.values(state.approvals ?? {})) {
    if (a.kind !== 'design' || !a.items?.artifacts) continue; g.node(`approval:${a.id}`, 'approval', a.title, { status: a.status, gate: a.items.gate ?? null });
    for (const [id, v] of Object.entries(a.items.artifacts)) g.edge(`approval:${a.id}`, g.ensure(artifactNode(id, v), 'artifact').id, 'approves');
  }
  const leafIds = new Set(leaves(items).map((i) => i.id));
  for (const it of Object.values(items)) {
    const id = `task:${it.id}`; const files = uniq([...(it.planned ?? []), ...(it.files ?? [])]).map(toPosix);
    g.node(id, 'task', it.title ?? it.id, { kind: it.kind, leaf: leafIds.has(it.id), status: it.verification === 'verified' ? 'verified' : it.impl ?? 'proposed', verification: it.verification ?? 'none', delivery: it.delivery ?? 'none', deferred: !!it.deferred, files, tests: list(it.tests) });
    const refs = refsOf(items, it); for (const k of REF_KINDS) for (const x of refs[k]) g.edge(id, g.ensure(designNode(k, x), k === 'architecture' && /^ADR-/.test(x) ? 'decision' : KIND_TYPE[k] ?? 'architecture').id, 'implements');
    for (const r of list(it.requirements)) g.edge(id, g.ensure(`requirement:${r}`, 'requirement').id, 'implements');
    if (it.parent && items[it.parent]) g.edge(`task:${it.parent}`, id, 'depends-on');
    for (const dep of list(it.dependsOn)) g.edge(id, g.ensure(`task:${dep}`, 'task').id, 'depends-on');
    for (const f of state.snapshots?.[it.snapshot]?.files ?? []) g.edge(id, g.file(f), 'owns');
  }
  for (const f of Object.values(state.findings ?? {})) {
    g.node(`finding:${f.id}`, 'finding', f.title ?? f.id, { status: f.status, severity: f.severity ?? null }); if (f.item) g.edge(`finding:${f.id}`, g.ensure(`task:${f.item}`, 'task').id, 'found-in'); if (f.file) g.edge(`finding:${f.id}`, g.file(f.file), 'found-in');
  }
  // Tests: with knowledge, every check with the files it reads; otherwise only what the tasks name.
  const units = [];
  if (knowledge) {
    for (const f of (knowledge.facts ?? []).filter((x) => x.kind === 'tests' && x.subject !== 'configuration')) {
      const v = f.value ?? {}; const id = `test:${f.subject}`; const stale = f.status !== 'current';
      const uncertain = stale ? `its recorded closure is stale (${(f.changed ?? []).slice(0, 3).join(', ') || 'evidence changed'})` : v.uncertain ?? null;
      g.node(id, 'test', f.subject, { file: v.file ?? null, uncertain }); units.push({ id: f.subject, file: v.file ?? null, node: id });
      if (!uncertain) for (const x of v.closure ?? []) g.edge(id, g.file(x), 'tests');
    }
    if (knowledge.missing || knowledge.damaged) g.incomplete.push(`No usable knowledge model${knowledge.damaged ? `: ${knowledge.damaged}` : ''}. Tests are only those the tasks name`);
    else if (knowledge.outdated?.includes('tests')) g.incomplete.push('Test files or test settings changed after the knowledge was refreshed. Tests added since are not in the graph');
  } else g.incomplete.push('Built without the knowledge model: tests are only those the tasks name, and modules come from file paths');
  for (const it of Object.values(items)) for (const p of list(it.tests)) {
    const hit = units.filter((u) => u.id === p || (u.file && matchesAny(u.file, p)));
    if (hit.length) for (const u of hit) g.edge(u.node, `task:${it.id}`, 'tests');
    else { g.node(`test:${p}`, 'test', p, { file: /[*?{]/.test(p) ? null : p, named: true, ...(knowledge ? { uncertain: 'no check of the project matches this name' } : {}) }); g.edge(`test:${p}`, `task:${it.id}`, 'tests'); }
  }
  // Deployment files ship the modules. Which module a deployment really needs is not worked out, so it depends on all.
  for (const f of [...currentFacts(knowledge, 'builds').filter((x) => x.value?.deploy), ...currentFacts(knowledge, 'deployment')]) {
    const id = `deployment:${f.subject}`; g.node(id, 'deployment', f.subject, { kind: f.value.kind, ...(f.value.tool ? { tool: f.value.tool } : {}) });
    for (const mod of g.modules) { g.node(`module:${mod}`, 'module', mod); g.edge(id, `module:${mod}`, 'depends-on'); }
  }
  g.items = items; // the plan itself, for conflictsOf: the same rule as the scheduler
  g.builtAt = nowIso(ctx.now?.() ?? Date.now());
  return g;
}

/** Tasks a file belongs to: by the files a task changed, or the paths and patterns it was given. */
function ownersOf(g, f) {
  const out = []; for (const n of g.nodes.values()) if (n.type === 'task' && !n.missing && n.files?.some((p) => p === f || matchesAny(f, p))) out.push(n.id);
  for (const e of g.in.get(`file:${f}`) ?? []) if (e.type === 'owns') out.push(e.from);
  return uniq(out);
}
/** The working copy of a design artifact a path is part of, as the node of its current version. */
function artifactOf(g, f) {
  const m = /^\.devpilot\/docs\/(.+)$/.exec(f); if (!m) return null;
  for (const [id, a] of Object.entries(ARTIFACTS)) { const base = a.base ? `${a.base}/` : ''; if (!m[1].startsWith(base)) continue; const rel = m[1].slice(base.length); if (a.files.some((x) => (x.endsWith('/') ? rel.startsWith(x) : rel === x)) && g.current[id]) return g.current[id]; }
  return null;
}
/** What lies in a module: its files, the tasks whose paths reach into it and the tests that live there. */
function membersOf(g, mod) {
  const out = [];
  for (const e of g.out.get(`module:${mod}`) ?? []) if (e.type === 'contains') out.push(e.to);
  for (const n of g.nodes.values()) {
    if (n.type === 'task' && !n.missing && n.files?.some((p) => globsOverlap(`${mod}/**`, p))) out.push(n.id);
    if (n.type === 'test' && n.file && n.file.startsWith(`${mod}/`)) out.push(n.id);
  }
  return uniq(out);
}

/** What an input names: node IDs (with or without their type), or a project file. */
function resolve(g, raw) {
  let s = String(raw).trim(); if (!s) return { nodes: [] };
  // A file is always resolved as a file, so the tasks that own it count too.
  if (s.startsWith('file:')) s = s.slice(5); else if (g.nodes.has(s)) return { nodes: [s] };
  const named = NODE_TYPES.filter((t) => t !== 'file').map((t) => `${t}:${s}`).filter((id) => g.nodes.has(id)); if (named.length) return { nodes: named };
  let rel = toPosix(s).replace(/^\.\//, '');
  if (path.isAbsolute(s)) { const r = toPosix(path.relative(g.root, s)); if (!r.startsWith('..') && !path.isAbsolute(r)) rel = r; }
  if (/\//.test(rel) || /\.\w{1,8}$/.test(rel) || fs.existsSync(path.join(g.root, rel))) return { nodes: [], file: rel };
  return { nodes: [] };
}

/**
 * What a change to these IDs or files can affect, transitively, each with the chain that leads to it.
 * scope: "exact" (everything was mapped), "module" (an unmapped file widened to its module) or "all".
 * Rules: anything that needs a changed or affected node is affected. A task whose code changed also changes the design
 * elements it builds. An architecture component that changed affects what it exposes and stores. Tests with an uncertain
 * or stale closure are affected by every change.
 */
export function impactOf(g, inputs, { allowWiden = true } = {}) {
  const hit = new Map(); const queue = []; const unknown = []; const widened = []; let scope = 'exact';
  const reach = (id, mode, reason, from = null) => { const prev = hit.get(id); if (prev && (prev.mode === 'changed' || mode === 'affected')) return; hit.set(id, { id, mode, reason, from }); queue.push(id); };
  const widen = (to) => { scope = to === 'all' || scope === 'all' ? 'all' : 'module'; };
  for (const raw of inputs ?? []) {
    const r = resolve(g, raw);
    if (r.nodes.length) { for (const id of r.nodes) reach(id, 'changed', `named: ${raw}`); continue; }
    if (!r.file) { unknown.push(String(raw)); if (allowWiden) { widen('all'); widened.push({ input: String(raw), to: 'all', why: 'it is not an ID or file the graph knows' }); } continue; }
    const f = r.file; let known = false;
    if (g.nodes.has(`file:${f}`)) { reach(`file:${f}`, 'changed', `changed: ${f}`); known = true; }
    for (const o of ownersOf(g, f)) { reach(o, 'changed', `${f} is part of ${o.slice(5)}`, g.nodes.has(`file:${f}`) ? `file:${f}` : null); known = true; }
    const a = artifactOf(g, f); if (a) { reach(a, 'changed', `${f} is a working file of ${a.slice(9)}`); known = true; }
    if (known || !allowWiden) continue;
    const mod = moduleOf(f, g.modules); const members = mod === '.' ? [] : membersOf(g, mod);
    if (members.length) { widen('module'); widened.push({ input: f, to: `module ${mod}`, why: 'no task, test or design names this file' }); for (const x of members) reach(x, 'changed', `${f} is not mapped, so everything in module ${mod} counts as changed`); }
    else { widen('all'); widened.push({ input: f, to: 'all', why: mod === '.' ? 'it is at the top of the project, outside every module' : `nothing in module ${mod} is known either` }); }
  }
  while (queue.length) {
    const id = queue.shift(); const h = hit.get(id); const n = g.nodes.get(id);
    for (const e of g.in.get(id) ?? []) reach(e.from, 'affected', `${e.from} ${e.type} ${id}`, id);
    if (h.mode !== 'changed' || !n) continue;
    for (const e of g.out.get(id) ?? []) {
      if (n.type === 'task' && e.type === 'implements' && DESIGN_TYPES.has(g.nodes.get(e.to)?.type)) reach(e.to, 'changed', `${id} builds ${e.to}, and its code changed`, id);
      else if (TWO_WAY.has(e.type)) reach(e.to, 'affected', `${id} ${e.type} ${e.to}`, id);
    }
  }
  if (scope === 'all') for (const id of g.nodes.keys()) reach(id, 'affected', 'the change could not be mapped, so everything counts as affected');
  if (inputs?.length) for (const n of g.nodes.values()) if (n.type === 'test' && n.uncertain && !hit.has(n.id)) hit.set(n.id, { id: n.id, mode: 'affected', reason: `its impact is uncertain: ${n.uncertain}`, from: null });
  const chain = (h) => { const out = [h.id]; let x = h; for (let i = 0; i < 25 && x.from && hit.has(x.from); i++) { x = hit.get(x.from); out.unshift(x.id); } return out; };
  const nodes = [...hit.values()].map((h) => { const n = g.nodes.get(h.id) ?? { type: h.id.split(':')[0], label: '' }; return { id: h.id, type: n.type, label: n.label ?? '', mode: h.mode, reason: h.reason, path: chain(h), ...(n.missing ? { missing: true } : {}) }; }).sort((a, b) => (a.id < b.id ? -1 : 1));
  const byType = {}; for (const x of nodes) (byType[x.type] ??= []).push(x.id);
  return { scope, inputs: [...(inputs ?? [])].map(String), unknown, widened, incomplete: g.incomplete, count: nodes.length, nodes, byType };
}

/** From a requirement to the design that serves it, the tasks that build it and the tests that check those tasks. */
export function traceOf(g, requirement) {
  const id = String(requirement).startsWith('requirement:') ? String(requirement) : `requirement:${requirement}`; const r = g.nodes.get(id);
  if (!r) return { requirement: String(requirement), known: false, design: [], tasks: [], tests: [], gaps: ['The graph has no such requirement'] };
  const design = new Set(); const tasks = new Set();
  for (const e of g.in.get(id) ?? []) if (e.type === 'implements') (g.nodes.get(e.from)?.type === 'task' ? tasks : design).add(e.from);
  // What the requirement's screens and entities use belongs to it too.
  const queue = [...design]; while (queue.length) { const x = queue.shift(); for (const e of g.out.get(x) ?? []) if (['uses', 'exposes', 'persists'].includes(e.type) && DESIGN_TYPES.has(g.nodes.get(e.to)?.type) && !design.has(e.to)) { design.add(e.to); queue.push(e.to); } }
  for (const d of design) for (const e of g.in.get(d) ?? []) if (e.type === 'implements' && g.nodes.get(e.from)?.type === 'task') tasks.add(e.from);
  const tests = new Set();
  for (const t of tasks) { for (const e of g.in.get(t) ?? []) if (e.type === 'tests') tests.add(e.from); for (const o of g.out.get(t) ?? []) if (o.type === 'owns') for (const e of g.in.get(o.to) ?? []) if (e.type === 'tests') tests.add(e.from); }
  const gaps = [];
  if (!design.size && !tasks.size) gaps.push('Nothing in the design or the plan serves it');
  if (!tasks.size) gaps.push('No task builds it'); else if (!tests.size) gaps.push('No test checks the tasks that build it');
  for (const t of tasks) if (g.nodes.get(t)?.leaf && ![...(g.in.get(t) ?? [])].some((e) => e.type === 'tests')) gaps.push(`${t.slice(5)} names no test`);
  const sorted = (s) => [...s].sort();
  return { requirement: r.id.slice(12), known: !r.missing, text: r.label, design: sorted(design), tasks: sorted(tasks), tests: sorted(tests), gaps };
}

// ---- tasks that build the same design element ---------------------------------------------------------------------
// One rule, used by the scheduler (designOverlap) and by the views (conflictsOf): two tasks build the same element when
// both name it themselves (an entity, DTO, endpoint or component) and neither waits for the other. Elements a parent
// names are shared context and do not count.

const OVERLAP_KINDS = [['entities', 'entity'], ['dtos', 'dto'], ['endpoints', 'endpoint'], ['components', 'component']];
/** The design elements a task names itself, as node IDs. */
export const ownElements = (x) => uniq(OVERLAP_KINDS.flatMap(([k, t]) => list(x?.[k]).map((y) => `${t}:${y}`)));

/**
 * What the rule needs to know about a plan, worked out at most once per pass over it: each leaf's dependencies, what each
 * task waits for (all the way down, made on first use and kept), and each task's own elements. The plan's dependencies do
 * not change while the scheduler fills its workers, so one index serves a whole dispatch. Asking whether a waits for b is
 * then a set lookup instead of a walk through the plan for every pair.
 */
export function overlapIndex(items) {
  let deps = null; const reach = new Map(); const own = new Map();
  const depsOf = (id) => { deps ??= dependencyMap(items); return deps.get(id) ?? (items[id] ? effectiveDeps(items, items[id]) : []); };
  const reachOf = (id) => {
    let r = reach.get(id); if (r) return r; r = new Set(); const q = [...depsOf(id)];
    while (q.length) { const x = q.pop(); if (r.has(x)) continue; r.add(x); const done = reach.get(x); if (done) { for (const y of done) r.add(y); continue; } for (const y of depsOf(x)) q.push(y); }
    reach.set(id, r); return r;
  };
  return { items, waits: (a, b) => reachOf(a).has(b), ownOf: (x) => { let e = own.get(x.id); if (!e) { e = ownElements(x); own.set(x.id, e); } return e; } };
}

/** The elements both tasks build themselves, in the order `b` names them; none when one waits for the other. */
export function sharedElements(index, a, b) {
  if (a.id === b.id) return []; const mine = new Set(index.ownOf(a)); const shared = index.ownOf(b).filter((e) => mine.has(e));
  return shared.length && !index.waits(a.id, b.id) && !index.waits(b.id, a.id) ? shared : [];
}

/**
 * For scheduling: the first task holding work that builds a design element this task builds too, when neither waits for
 * the other. Such tasks run one after the other. Null when there is none. Pass the `index` of the pass (overlapIndex) when
 * asking for many tasks of one plan.
 */
export function designOverlap(items, item, holders, index = overlapIndex(items)) {
  const mine = new Set(index.ownOf(item)); if (!mine.size) return null;
  for (const o of holders) {
    if (o.id === item.id || !index.ownOf(o).some((e) => mine.has(e))) continue;
    const shared = sharedElements(index, item, o)[0]; if (shared) return { task: o.id, element: shared };
  }
  return null;
}

/**
 * Unfinished tasks that build the same design element and do not wait for each other, by the rule above. The scheduler
 * runs each such pair one after the other, so this lists where their changes would collide if run together.
 */
export function conflictsOf(g) {
  const items = g.items ?? {}; const index = overlapIndex(items);
  const open = (x) => { const n = g.nodes.get(`task:${x.id}`); return n?.type === 'task' && n.leaf && !n.deferred && n.verification !== 'verified'; };
  // Tasks by element, so only tasks that share one are compared.
  const by = new Map(); for (const x of leaves(items)) if (open(x)) for (const e of index.ownOf(x)) { if (!by.has(e)) by.set(e, []); by.get(e).push(x); }
  const pairs = new Map();
  for (const holders of by.values()) {
    const sorted = [...holders].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) pairs.set(`${sorted[i].id}\0${sorted[j].id}`, [sorted[i], sorted[j]]);
  }
  const out = [];
  for (const [a, b] of pairs.values()) for (const e of sharedElements(index, a, b)) out.push({ tasks: [a.id, b.id], shared: e });
  const key = (c) => `${c.tasks.join('\0')}\0${c.shared}`;
  return out.sort((x, y) => (key(x) < key(y) ? -1 : 1));
}

// ---- what changed with a new design version --------------------------------------------------------------------------

/** The elements one version defines, each with a hash of its definition. Null when a file cannot be read as recorded. */
function definitions(root, id, v) {
  const out = new Map(); const read = (rel, parse = true) => { const text = fs.readFileSync(artifactFile(root, id, v.v, rel), 'utf8'); return parse ? JSON.parse(text.replace(/^\uFEFF/, '')) : text; };
  try {
    if (id === 'ui-design') { for (const s of read('screens.json').screens ?? []) if (s?.id) out.set(`screen:${s.id}`, hashOf(s)); if (has(v, 'components.json')) for (const c of read('components.json').components ?? []) if (c?.id) out.set(`component:${c.id}`, hashOf(c)); }
    if (id === 'data') { const m = read('models.json'); for (const e of m.entities ?? []) if (e?.id) out.set(`entity:${e.id}`, hashOf(e)); for (const x of m.dtos ?? []) if (x?.id) out.set(`dto:${x.id}`, hashOf(x)); }
    if (id === 'api') {
      if (has(v, 'api/openapi.json')) for (const [p, ops] of Object.entries(read('api/openapi.json').paths ?? {})) for (const [method, op] of Object.entries(ops ?? {})) { const x = [op?.operationId, op?.['x-id']].find((y) => /^API-\d+$/.test(y ?? '')); if (x) out.set(`endpoint:${x}`, hashOf({ p, method, op })); }
      if (has(v, 'API_CONTRACTS.md')) for (const l of read('API_CONTRACTS.md', false).split(/\r?\n/)) for (const x of mentions(l, /\bAPI-\d+\b/g)) out.set(`endpoint:${x}`, hashOf([out.get(`endpoint:${x}`) ?? null, l]));
    }
    if (id === 'architecture') {
      if (has(v, 'ARCHITECTURE.md')) for (const l of read('ARCHITECTURE.md', false).split(/\r?\n/)) { const x = /^\s*(?:[-*]\s*)?\**(AC-\d+)\**\s*[:.)-]/.exec(l); if (x) out.set(`architecture:${x[1]}`, hashOf(l.trim())); }
      for (const f of v.files) { const a = /^adr\/(ADR-\d+)\.md$/.exec(f.path); if (a) out.set(`decision:${a[1]}`, f.sha256); }
    }
    if (id === 'requirements' && has(v, 'PRD.md')) for (const l of read('PRD.md', false).split(/\r?\n/)) { const x = /^\s*[-*]\s*\**((?:FR|NFR|SEC|AC|REQ)-\d+)\**\s*[:.)-]/.exec(l); if (x) out.set(`requirement:${x[1]}`, hashOf(l.trim())); }
  } catch { return null; }
  return out;
}
/** Every element an artifact version names, from the manifest. Used when its files cannot be compared. */
const namedIn = (id, v) => [...Object.entries(v.ids ?? {}).flatMap(([k, xs]) => (k === 'decisions' ? xs.map((x) => `decision:${x}`) : KIND_TYPE[k] ? xs.map((x) => `${KIND_TYPE[k]}:${x}`) : [])), ...(id === 'requirements' ? (v.requirements ?? []).map((r) => `requirement:${r}`) : [])];

/**
 * After a gate's design got a newer version than the one approved: the elements that changed, the approvals that were
 * given for the old version, and the tasks the change can affect through the graph. Null when nothing is newer.
 * Elements that cannot be compared count as changed.
 */
export function revisionImpact(ctx, state, gate) {
  const m = readManifest(ctx.root); const artifacts = []; const starts = new Set(); const approvals = new Set();
  for (const id of gateArtifacts(m, gate)) {
    const from = approvedVersion(m, id); const to = currentVersion(m, id); if (!from || !to || to.v <= from.v) continue;
    const a = definitions(ctx.root, id, from); const b = definitions(ctx.root, id, to); const widened = !a || !b;
    const changed = widened ? uniq([...namedIn(id, from), ...namedIn(id, to), ...(a ? [...a.keys()] : []), ...(b ? [...b.keys()] : [])]) : uniq([...a.keys(), ...b.keys()]).filter((k) => a.get(k) !== b.get(k));
    artifacts.push({ id, from: from.v, to: to.v, changed: changed.map((x) => x.slice(x.indexOf(':') + 1)).sort(), widened }); changed.forEach((x) => starts.add(x));
    if (from.approval) approvals.add(from.approval);
    for (const ap of Object.values(state.approvals ?? {})) if (ap.kind === 'design' && ap.status === 'approved' && ap.items?.artifacts?.[id] === from.v) approvals.add(ap.id);
  }
  if (!artifacts.length) return null;
  const g = dependencyGraph(ctx, { state }); const r = impactOf(g, [...starts].filter((x) => g.nodes.has(x)), { allowWiden: false });
  // Only leaf tasks: a parent is reached through its children and holds no work of its own.
  const tasks = r.nodes.filter((n) => n.type === 'task' && !n.missing && g.nodes.get(n.id)?.leaf && state.items?.[n.id.slice(5)]).map((n) => ({ id: n.id.slice(5), reason: n.path.join(' <- ') }));
  return { gate, artifacts, approvals: [...approvals].sort(), tasks };
}

/**
 * Called by the design gate check on each pass. Keeps d.meta.recheck[gate] in line with revisionImpact and says once when
 * it changes. It only lists: holding tasks and asking for approval again stay with the gate check. Never throws.
 */
export function noteDesignRevision(ctx, d, emit, gate) {
  try {
    const r = revisionImpact(ctx, d, gate); const before = d.meta.recheck?.[gate];
    if (!r) { if (before) { delete d.meta.recheck[gate]; emit('design.recheck', { summary: `The ${gate} design is approved as it is now. Nothing is left to re-check` }); } return null; }
    const key = hashOf(r); if (before?.key === key) return before;
    d.meta.recheck = { ...d.meta.recheck, [gate]: { ...r, key, at: nowIso(ctx.now()) } };
    emit('design.recheck', { summary: `The ${gate} design has a newer version than the approved one (${r.artifacts.map((a) => `${a.id} v${a.from} → v${a.to}: ${a.changed.slice(0, 8).join(', ') || 'no element changed'}`).join('; ')}). To re-check: approvals ${r.approvals.join(', ') || 'none'}; tasks ${r.tasks.map((t) => t.id).join(', ') || 'none'}` });
    return d.meta.recheck[gate];
  } catch (e) { return { error: clip(e.message, 200) }; }
}

// ---- additions to review scope and test selection --------------------------------------------------------------------

/** Other tasks that a change to this task can affect, by the plan and the design. Meant to be added to a scope, never to replace it. */
export function relatedWork(ctx, d, item, files = []) {
  try {
    const g = dependencyGraph({ ...ctx, state: d }, { state: d }); const r = impactOf(g, [`task:${item.id}`, ...files]);
    const tasks = r.nodes.filter((n) => n.type === 'task' && n.id !== `task:${item.id}` && !n.missing && g.nodes.get(n.id)?.leaf).map((n) => ({ id: n.id.slice(5), title: n.label, status: g.nodes.get(n.id).status, reason: n.path.map((x) => x.replace(/^[a-z]+:/, '')).join(' <- '), files: (d.snapshots?.[d.items[n.id.slice(5)]?.snapshot]?.files ?? g.nodes.get(n.id).files ?? []).slice(0, 12) }));
    return { scope: r.scope, widened: r.widened, tasks, design: r.nodes.filter((n) => DESIGN_TYPES.has(n.type)).map((n) => n.id.replace(/^[a-z]+:/, '')) };
  } catch (e) {
    // A graph that cannot be built maps nothing, so every other task counts as possibly affected. Nothing is dropped.
    const why = `the dependency graph could not be built (${clip(e.message, 160)})`;
    const tasks = leaves(d.items ?? {}).filter((x) => x.id !== item.id).map((x) => ({ id: x.id, title: x.title, status: x.verification === 'verified' ? 'verified' : x.impl ?? 'proposed', reason: why, files: (d.snapshots?.[x.snapshot]?.files ?? x.files ?? []).slice(0, 12) }));
    return { scope: 'all', error: clip(e.message, 200), widened: [{ input: `task:${item.id}`, to: 'all', why }], tasks, design: [] };
  }
}
/**
 * Tests of verified tasks that a change to this task can affect: regression checks the selection adds. Unfinished tasks
 * are left out, because their tests are expected to fail until they are built.
 */
export function relatedTests(ctx, item, files = []) {
  const r = relatedWork(ctx, ctx.state, item, files); const d = ctx.state; const out = [];
  for (const t of r.tasks) { const x = d.items[t.id]; if (x?.verification !== 'verified') continue; for (const p of list(x.tests)) out.push({ pattern: p, reason: `dependency graph: ${t.id} is verified and may be affected (${clip(t.reason, 160)})` }); }
  // Where the graph had to widen to everything (a change it cannot map, or no graph at all), every check is added.
  if (r.scope === 'all') out.push({ pattern: '**', all: true, reason: `dependency graph: widened to every check, because ${clip(r.widened?.[0]?.why ?? r.error ?? 'the change could not be mapped', 160)}` });
  return out;
}

// ---- views ------------------------------------------------------------------------------------------------------------

const LIMIT = 5000;
/** The graph as data, for --json and the dashboard. */
export function graphData(g, { knowledge = null, recheck = null } = {}) {
  const count = (xs, k) => xs.reduce((o, x) => ({ ...o, [x[k]]: (o[x[k]] ?? 0) + 1 }), {});
  const nodes = [...g.nodes.values()]; const truncated = nodes.length > LIMIT || g.edges.length > LIMIT;
  return {
    builtAt: g.builtAt, summary: { nodes: count(nodes, 'type'), edges: count(g.edges, 'type') }, incomplete: g.incomplete, truncated,
    nodes: nodes.slice(0, LIMIT), edges: g.edges.slice(0, LIMIT), conflicts: conflictsOf(g), recheck: recheck ?? {},
    knowledge: knowledge ? { version: knowledge.version, builtAt: knowledge.builtAt, facts: knowledge.facts.length, stale: knowledge.stale ?? [], outdated: knowledge.outdated ?? [], missing: !!knowledge.missing, damaged: knowledge.damaged ?? null } : null,
  };
}
export function graphText(g, { knowledge = null, recheck = null } = {}) {
  const x = graphData(g, { knowledge, recheck }); const line = (o) => Object.entries(o).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  return [`Nodes: ${line(x.summary.nodes)}`, `Edges: ${line(x.summary.edges)}`,
    ...(x.knowledge ? [`Knowledge: version ${x.knowledge.version}, ${x.knowledge.facts} facts${x.knowledge.stale.length ? `, ${x.knowledge.stale.length} stale` : ''}`] : []),
    ...(x.incomplete.length ? [`Incomplete (impact is widened where these matter):\n${x.incomplete.map((i) => `  - ${i}`).join('\n')}`] : []),
    ...(x.conflicts.length ? [`Possible conflicts (unfinished tasks that name the same element themselves and do not wait for each other; they run one after the other):\n${x.conflicts.slice(0, 20).map((c) => `  - ${c.tasks.join(' and ')}: ${c.shared}`).join('\n')}`] : []),
    ...Object.values(x.recheck).filter((r) => r?.artifacts).map((r) => `To re-check after a design revision (${r.gate}): approvals ${r.approvals.join(', ') || 'none'}; tasks ${r.tasks.map((t) => t.id).join(', ') || 'none'}`),
  ].join('\n');
}
export function impactText(r) {
  const head = `Impact of ${r.inputs.join(', ')}: ${r.count} node(s), scope ${r.scope}`;
  const notes = [...r.widened.map((w) => `Widened to ${w.to} for ${w.input}: ${w.why}`), ...r.incomplete.map((i) => `Incomplete: ${i}`)];
  const order = ['requirement', 'screen', 'component', 'architecture', 'decision', 'endpoint', 'dto', 'entity', 'artifact', 'approval', 'task', 'test', 'finding', 'deployment', 'module', 'file'];
  const body = order.filter((t) => r.byType[t]).map((t) => `${t}:\n${r.nodes.filter((n) => n.type === t).slice(0, 60).map((n) => `  ${n.id.slice(t.length + 1)}${n.label && n.label !== n.id.slice(t.length + 1) ? ` (${clip(n.label, 60)})` : ''}: ${n.path.length > 1 ? n.path.map((p) => p.replace(/^[a-z]+:/, '')).join(' <- ') : n.reason}`).join('\n')}${r.byType[t].length > 60 ? `\n  ... and ${r.byType[t].length - 60} more` : ''}`);
  return [head, ...notes, ...body].join('\n');
}
export function traceText(t) {
  return [`${t.requirement}${t.text ? `: ${clip(t.text, 160)}` : ''}${t.known ? '' : ' (not a known requirement)'}`, `Design: ${t.design.map((x) => x.replace(/^[a-z]+:/, '')).join(', ') || 'none'}`, `Tasks: ${t.tasks.map((x) => x.slice(5)).join(', ') || 'none'}`, `Tests: ${t.tests.map((x) => x.slice(5)).join(', ') || 'none'}`, ...(t.gaps.length ? [`Gaps:\n${t.gaps.map((x) => `  - ${x}`).join('\n')}`] : [])].join('\n');
}
