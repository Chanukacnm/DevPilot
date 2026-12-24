// Design artifacts: the approved versions of requirements, UI/UX design, architecture, data model, API contracts and deployment.
// Agents write working copies in .devpilot/docs. When a stage is finished, the engine copies them into
// .devpilot/artifacts/<id>/v<n>/ with a SHA-256 for each file, so an approval always names exact content.
import fs from 'node:fs';
import path from 'node:path';
import { clip, fail, hashOf, insideRoot, nowIso, readJson, sha256, shortId, toPosix, uniq, writeJson } from './util.mjs';
import { DESIGN_REFS, leaves } from './plan.mjs';

const DOCS = '.devpilot/docs';
export const ARTIFACT_DIR = '.devpilot/artifacts';
const MANIFEST = `${ARTIFACT_DIR}/manifest.json`;

/**
 * Each artifact: where its working copy is (base, inside the documents folder), which files belong to it, the stage that
 * writes it and the gate that approves it. A pattern that ends in "/" stands for the files of that folder with the given types.
 */
export const ARTIFACTS = {
  requirements: { kind: 'prd', title: 'Product requirements', stage: 'requirements', gate: 'requirements', base: '', files: ['PRD.md'] },
  'ui-design': { kind: 'ui-design', title: 'UI/UX design', stage: 'ux-design', gate: 'design', base: 'design', files: ['prototype/index.html', 'screens.json', 'components.json', 'tokens.json'] },
  architecture: { kind: 'architecture', title: 'Architecture', stage: 'architecture', gate: 'architecture', base: '', files: ['TECH_STACK.md', 'ARCHITECTURE.md', 'diagrams/', 'adr/'] },
  data: { kind: 'data-model', title: 'Data model', stage: 'data-model', gate: 'architecture', base: '', files: ['DATABASE_DESIGN.md', 'models.json', 'er.mmd', 'er.svg'] },
  api: { kind: 'api', title: 'API contracts', stage: 'architecture', gate: 'architecture', base: '', files: ['api/openapi.json', 'API_CONTRACTS.md'] },
  deployment: { kind: 'deployment', title: 'Deployment design', stage: 'deployment', gate: 'architecture', base: '', files: ['deployment/DEPLOYMENT.md', 'deployment/deployment.json'] },
};
/**
 * What each artifact is built on. A version records the current version of each of these that exists when it is made.
 * A newer version of one of them makes the versions built on the older one stale.
 */
export const UPSTREAM = { 'ui-design': ['requirements'], architecture: ['requirements', 'ui-design'], data: ['requirements', 'ui-design', 'architecture'], api: ['requirements', 'ui-design', 'architecture', 'data'], deployment: ['requirements', 'architecture'] };
export const GATES = {
  requirements: { title: 'requirements', review: 'requirements-review', refs: [] },
  design: { title: 'UI/UX design', review: 'ux-review', refs: ['screens', 'components'] },
  architecture: { title: 'architecture and data model', review: 'architecture-review', refs: ['entities', 'dtos', 'endpoints', 'architecture'] },
};
export const REF_KINDS = DESIGN_REFS;
const FOLDER = { 'diagrams/': /^[\w.-]+\.(?:mmd|svg)$/i, 'adr/': /^ADR-\d{1,5}\.md$/ };
const TYPE = (rel) => (/openapi\.json$/i.test(rel) ? 'openapi' : /\.html?$/i.test(rel) ? 'html' : /\.svg$/i.test(rel) ? 'svg' : /\.mmd$/i.test(rel) ? 'mermaid' : /\.json$/i.test(rel) ? 'json' : /\.(?:png|webp)$/i.test(rel) ? 'image' : 'markdown');
const EMPTY_IDS = () => ({ screens: [], components: [], entities: [], dtos: [], endpoints: [], decisions: [] });

export const designOn = (config) => !!config?.design?.firstEnabled;
const workDir = (root, id) => path.join(root, DOCS, ARTIFACTS[id].base);

export function readManifest(root) {
  const m = readJson(path.join(root, MANIFEST), null);
  return m && m.version === 1 && m.artifacts && typeof m.artifacts === 'object' ? m : { version: 1, artifacts: {} };
}
const saveManifest = (root, m) => writeJson(path.join(root, MANIFEST), m);
/** Version numbers that have a folder under .devpilot/artifacts/<id>, listed in the manifest or not. */
export function versionFolders(root, id) {
  let names = []; try { names = fs.readdirSync(path.join(root, ARTIFACT_DIR, id), { withFileTypes: true }); } catch { /* no folder yet */ }
  return names.filter((e) => e.isDirectory() && /^v\d{1,6}$/.test(e.name)).map((e) => Number(e.name.slice(1))).sort((a, b) => a - b);
}
/** Does the folder hold exactly these files with these hashes? */
function sameFiles(dir, list) {
  const found = []; const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else found.push(r); } };
  try { walk(dir, ''); } catch { return false; }
  return found.length === list.length && list.every((f) => { const p = path.join(dir, f.path); return fs.lstatSync(p, { throwIfNoEntry: false })?.isFile() && sha256(fs.readFileSync(p)) === f.sha256; });
}
/** The files of one recorded version that are missing or no longer have their recorded hash, with the reason. */
export function alteredFiles(root, id, version) {
  const out = [];
  for (const f of version?.files ?? []) { try { checkedFile(root, id, version, f.path); } catch (e) { out.push({ path: f.path, reason: e.code === 'MISSING' ? 'missing' : e.code === 'CHANGED' ? 'changed' : clip(e.message, 120) }); } }
  return out;
}
export const currentVersion = (m, id) => { const a = m.artifacts[id]; return a?.versions.find((v) => v.v === a.current) ?? null; };
/** The newest version the user approved, which builders work from. */
export const approvedVersion = (m, id) => [...(m.artifacts[id]?.versions ?? [])].reverse().find((v) => v.status === 'approved') ?? null;

/** The working files of an artifact that exist now, as paths relative to its base. Links and folders are left out. */
export function workingFiles(root, id) {
  const base = workDir(root, id); const out = [];
  const isFile = (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isFile();
  for (const f of ARTIFACTS[id].files) {
    if (!f.endsWith('/')) { if (isFile(path.join(base, f))) out.push(f); continue; }
    let names = []; try { names = fs.readdirSync(path.join(base, f)); } catch { /* no such folder */ }
    for (const n of names.sort()) if (FOLDER[f].test(n) && isFile(path.join(base, f, n))) out.push(`${f}${n}`);
  }
  return out;
}

const fileHashes = (root, id, files) => files.map((rel) => ({ path: rel, sha256: sha256(fs.readFileSync(path.join(workDir(root, id), rel))), type: TYPE(rel) }));
const versionHash = (files) => hashOf(files.map((f) => [f.path, f.sha256]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
/** Does the working copy differ from the current version? */
export function workingHash(root, id) { const files = workingFiles(root, id); return files.length ? versionHash(fileHashes(root, id, files)) : null; }

const json = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const idsIn = (list, re) => uniq((Array.isArray(list) ? list : []).map((x) => x?.id).filter((x) => typeof x === 'string' && re.test(x)));
/** The stable IDs an artifact defines, and the requirements it names. Read from the files as they are copied. */
function idsOf(dir, id, files) {
  const ids = EMPTY_IDS(); let requirements = []; const has = (f) => files.includes(f); const text = (f) => (has(f) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  if (id === 'ui-design') {
    const s = json(path.join(dir, 'screens.json'))?.screens ?? []; const c = json(path.join(dir, 'components.json'))?.components ?? [];
    ids.screens = idsIn(s, /^S-\d+$/); ids.components = idsIn(c, /^C-\d+$/); requirements = uniq(s.flatMap((x) => (Array.isArray(x?.requirements) ? x.requirements : [])));
  }
  if (id === 'data') {
    const m = json(path.join(dir, 'models.json')) ?? {};
    ids.entities = idsIn(m.entities, /^E-\d+$/); ids.dtos = idsIn(m.dtos, /^D-\d+$/); requirements = uniq((m.entities ?? []).flatMap((x) => (Array.isArray(x?.requirements) ? x.requirements : [])));
  }
  if (id === 'api') ids.endpoints = uniq([...endpointIds(has('api/openapi.json') ? json(path.join(dir, 'api/openapi.json')) : null), ...(text('API_CONTRACTS.md').match(/\bAPI-\d+\b/g) ?? [])]);
  if (id === 'architecture') ids.decisions = files.map((f) => /^adr\/(ADR-\d+)\.md$/.exec(f)?.[1]).filter(Boolean);
  if (id === 'requirements') requirements = uniq(text('PRD.md').match(/\b(?:FR|NFR|SEC|AC)-\d+\b/g) ?? []);
  return { ids, requirements: requirements.filter((r) => typeof r === 'string').slice(0, 500) };
}
/** Endpoint IDs in an OpenAPI document: the operationId, or an x-id, of the form API-n. */
export function endpointIds(doc) {
  const out = [];
  for (const ops of Object.values(doc?.paths ?? {})) for (const op of Object.values(ops ?? {})) for (const v of [op?.operationId, op?.['x-id']]) if (typeof v === 'string' && /^API-\d+$/.test(v)) out.push(v);
  return uniq(out);
}

/**
 * Copy the working files of an artifact into a new version, unless they equal the current one. The copy is written to a
 * temporary folder and renamed, and only then entered in the manifest, so a crash leaves no half version behind.
 */
export function snapshotArtifact(root, id, { at = Date.now(), summary = '', status = 'draft', checks = null } = {}) {
  const def = ARTIFACTS[id]; const files = workingFiles(root, id); if (!files.length) return null;
  const list = fileHashes(root, id, files); const hash = versionHash(list); const m = readManifest(root);
  if (fs.existsSync(path.join(root, MANIFEST)) && readJson(path.join(root, MANIFEST), null)?.version !== 1) fail('DESIGN_HISTORY', `The design history and its index disagree: ${MANIFEST} is not a manifest DevPilot can read. Nothing was copied or deleted. Restore it from a backup`);
  const cur = currentVersion(m, id); if (cur?.hash === hash) return { version: cur, created: false };
  const a = m.artifacts[id] ??= { id, kind: def.kind, stage: def.stage, title: def.title, current: 0, versions: [] };
  const v = Math.max(0, ...a.versions.map((x) => x.v)) + 1; const dir = path.join(root, ARTIFACT_DIR, id, `v${v}`); const tmp = `${dir}.${shortId()}.tmp`;
  // A version folder the manifest does not list is history the index lost (a missing or damaged manifest), or a copy
  // left by a crash before the manifest was written. Nothing is ever deleted: a crash copy of exactly these files is
  // taken over, and anything else stops the snapshot until a person looks.
  const listed = new Set(a.versions.map((x) => x.v)); const unlisted = versionFolders(root, id).filter((n) => !listed.has(n));
  const adopt = unlisted.length === 1 && unlisted[0] === v && sameFiles(dir, list);
  if (unlisted.length && !adopt) fail('DESIGN_HISTORY', `The design history and its index disagree: ${ARTIFACT_DIR}/${id} has version folder(s) ${unlisted.map((n) => `v${n}`).join(', ')} that ${MANIFEST} does not list${fs.existsSync(path.join(root, MANIFEST)) ? '' : ' (the manifest is missing)'}. Nothing was copied or deleted. Restore the manifest, or move those folders out after checking them`);
  if (!adopt) {
    try {
      for (const f of list) { const to = path.join(tmp, f.path); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(workDir(root, id), f.path), to); if (sha256(fs.readFileSync(to)) !== f.sha256) fail('CHANGED', `${f.path} changed while it was copied. Try again.`); }
      fs.renameSync(tmp, dir);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  // Earlier versions that were never approved are replaced. An approved one stays until a newer one is approved.
  for (const x of a.versions) if (['draft', 'in-review', 'awaiting-approval'].includes(x.status)) x.status = 'superseded';
  const dependsOn = (UPSTREAM[id] ?? []).filter((u) => currentVersion(m, u)).map((u) => ({ id: u, v: m.artifacts[u].current }));
  const version = { v, at: nowIso(at), hash, status, approval: null, summary: clip(summary, 500), files: list, ...idsOf(dir, id, files), dependsOn, ...(checks ? { checks: boundChecks(checks) } : {}) };
  a.versions.push(version); a.current = v; markStale(m, id, v, at); saveManifest(root, m);
  return { version, created: true };
}
/** A static check report as stored: what passed, what is missing and what could not be checked, each list kept short. */
export const boundChecks = (c) => Object.fromEntries(['passed', 'problems', 'notChecked'].map((k) => [k, (Array.isArray(c?.[k]) ? c[k] : []).slice(0, 40).map((x) => clip(String(x), 300))]));
/**
 * A new version of `id`: the current versions built on an older one are stale, and so is what is built on those in turn.
 * Only a flag: statuses and approvals stay as they are, and a new version of the stale artifact has no flag.
 */
function markStale(m, id, v, at) {
  const queue = [id]; const seen = new Set(queue);
  while (queue.length) {
    const up = queue.shift();
    for (const a of Object.values(m.artifacts)) {
      const cur = seen.has(a.id) ? null : currentVersion(m, a.id); const dep = (cur?.dependsOn ?? []).find((x) => x?.id === up);
      if (!dep || (up === id && dep.v >= v)) continue;
      cur.stale = { id, v, ...(up !== id ? { via: up } : {}), at: nowIso(at) }; seen.add(a.id); queue.push(a.id);
    }
  }
}
/** Current versions that were built on an older version of something they depend on. */
export const staleArtifacts = (m) => Object.keys(m.artifacts).map((id) => ({ id, version: currentVersion(m, id) })).filter((x) => x.version?.stale).map((x) => ({ id: x.id, v: x.version.v, stale: x.version.stale }));

/** Change the status of the current versions of some artifacts, for example when they are reviewed or answered. */
export function markVersions(root, ids, status, { approval, only = null, versions = null } = {}) {
  const m = readManifest(root); let changed = false;
  for (const id of ids) {
    const a = m.artifacts[id]; if (!a) continue;
    const v = versions ? a.versions.find((x) => x.v === versions[id]) : currentVersion(m, id); if (!v || (only && !only.includes(v.status))) continue;
    v.status = status; if (approval !== undefined) v.approval = approval; changed = true;
    // A newly approved version replaces the one approved before it.
    if (status === 'approved') for (const x of a.versions) if (x !== v && x.status === 'approved') x.status = 'superseded';
  }
  if (changed) saveManifest(root, m);
  return changed;
}

/**
 * The absolute path of one file of one version, for showing it. Only files listed in the manifest are served, and only
 * while their content still has the recorded hash.
 */
export function artifactFile(root, id, v, rel) {
  const m = readManifest(root);
  if (typeof id !== 'string' || !Object.hasOwn(m.artifacts, id)) fail('UNKNOWN_ARTIFACT', `There is no artifact ${clip(id, 60)}.`);
  const version = m.artifacts[id].versions.find((x) => x.v === Number(v) && Number.isInteger(Number(v)));
  if (!version) fail('UNKNOWN_VERSION', `${id} has no version ${clip(v, 20)}.`);
  return checkedFile(root, id, version, rel);
}
function checkedFile(root, id, version, rel) {
  const entry = typeof rel === 'string' ? version.files.find((f) => f.path === rel) : null;
  if (!entry || /(^|[\\/])\.\.([\\/]|$)|^[\\/]|^[A-Za-z]:|\\|\0/.test(rel)) fail('NOT_LISTED', `${clip(rel, 120)} is not a file of ${id} version ${version.v}.`);
  const dir = insideRoot(root, `${ARTIFACT_DIR}/${id}/v${version.v}`).abs; const file = insideRoot(root, `${ARTIFACT_DIR}/${id}/v${version.v}/${rel}`);
  const inside = path.relative(dir, file.abs); if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) fail('PATH_OUTSIDE', `${clip(rel, 120)} is outside the version.`);
  if (!fs.lstatSync(file.abs, { throwIfNoEntry: false })?.isFile()) fail('MISSING', `${rel} of ${id} version ${version.v} is missing.`);
  if (sha256(fs.readFileSync(file.abs)) !== entry.sha256) fail('CHANGED', `${rel} of ${id} version ${version.v} was changed after it was recorded.`);
  return file.abs;
}

/** The artifacts a gate approves, as they are now in the manifest. */
export const gateArtifacts = (m, gate) => Object.keys(ARTIFACTS).filter((id) => ARTIFACTS[id].gate === gate && m.artifacts[id]);
export const gateBinding = (m, ids) => hashOf(Object.fromEntries(ids.map((id) => [id, currentVersion(m, id)?.hash ?? null])));

/** IDs a plan may refer to, from the current versions. */
export function knownIds(root) {
  const m = readManifest(root); const cur = (id) => currentVersion(m, id); const ids = (id, k) => cur(id)?.ids[k] ?? [];
  const arch = cur('architecture'); const doc = arch?.files.some((f) => f.path === 'ARCHITECTURE.md') ? safeRead(root, 'architecture', arch.v, 'ARCHITECTURE.md') : '';
  return {
    screens: ids('ui-design', 'screens'), components: ids('ui-design', 'components'), entities: ids('data', 'entities'), dtos: ids('data', 'dtos'), endpoints: ids('api', 'endpoints'),
    architecture: uniq([...ids('architecture', 'decisions'), ...(doc.match(/\bAC-\d+\b/g) ?? [])]),
  };
}
const safeRead = (root, id, v, rel) => { try { return fs.readFileSync(artifactFile(root, id, v, rel), 'utf8'); } catch { return ''; } };

/** Design IDs a task or its parents name. */
export function refsOf(items, item) {
  const chain = []; const seen = new Set(); for (let n = item; n && !seen.has(n.id); n = items[n.parent]) { seen.add(n.id); chain.push(n); }
  return Object.fromEntries(REF_KINDS.map((k) => [k, uniq(chain.flatMap((n) => (Array.isArray(n[k]) ? n[k] : [])))]));
}
const ARTIFACT_OF = { screens: 'ui-design', components: 'ui-design', entities: 'data', dtos: 'data', endpoints: 'api', architecture: 'architecture' };

/**
 * For a builder or reviewer: the approved files to work from, as paths and IDs only. Null when the task names no design.
 * Each file is checked against its recorded hash first. A version with a changed or missing file is not handed out: its
 * paths are left out with the reason (the gate check raises the blocker and holds the tasks that name it).
 */
export function designReferences(root, items, item) {
  const refs = refsOf(items, item); const need = uniq(REF_KINDS.filter((k) => refs[k].length).map((k) => ARTIFACT_OF[k])); if (!need.length) return null;
  const m = readManifest(root); const out = [];
  for (const id of need) {
    const v = approvedVersion(m, id) ?? currentVersion(m, id); if (!v) continue;
    const dir = path.join(root, ARTIFACT_DIR, id, `v${v.v}`); const named = REF_KINDS.filter((k) => ARTIFACT_OF[k] === id && refs[k].length).map((k) => `${k}: ${refs[k].join(', ')}`);
    const altered = alteredFiles(root, id, v);
    if (altered.length) { out.push(`${ARTIFACTS[id].title}, version ${v.v}: NOT USABLE. ${altered.map((f) => `${f.path} is ${f.reason}`).join(', ')} since it was recorded, so its files are not given. Do not work from copies of them; stop and report it as blocked`); continue; }
    out.push(`${ARTIFACTS[id].title}, version ${v.v}${v.status === 'approved' ? `, approved${v.approval ? ` in ${v.approval}` : ''}` : ' (not approved yet)'}. For this task: ${named.join('; ')}\n${v.files.map((f) => `- ${path.join(dir, f.path)}`).join('\n')}`);
  }
  return out.length ? out.join('\n\n') : null;
}
/** The recorded versions of the artifacts a gate approves (the approved one and the current one) whose files were changed. */
export function alteredGate(root, gate) {
  const m = readManifest(root); const out = [];
  for (const id of gateArtifacts(m, gate)) for (const v of uniq([approvedVersion(m, id), currentVersion(m, id)].filter(Boolean))) for (const f of alteredFiles(root, id, v)) out.push({ id, v: v.v, ...f });
  return out;
}

/** What the dashboard and the editor views show about the design: gates, versions and how far the plan covers it. */
export function designOverview(ctx, d = ctx.state) {
  const m = readManifest(ctx.root); const c = ctx.config.design ?? {};
  const iface = c.interface && c.interface !== 'auto' ? { kind: c.interface, reason: 'Set in the configuration' } : d.meta?.interface ?? null;
  const gates = (c.gates ?? []).map((gate) => {
    const s = Object.values(d.stages ?? {}).find((x) => x.gate === gate); const a = s?.approval ? d.approvals?.[s.approval] : null;
    const status = !s ? 'off' : s.status === 'skipped' ? 'skipped' : s.status !== 'done' ? (a?.status === 'rejected' ? 'rejected' : 'not-ready') : !a ? 'not-ready' : a.status === 'pending' ? 'awaiting-approval' : a.status === 'approved' ? 'approved' : a.status;
    return { gate, stage: s?.id ?? GATES[gate]?.review ?? null, approval: a?.id ?? null, status };
  });
  // Versions recorded before dependencies were kept have no dependsOn; they are shown with an empty list.
  const artifacts = Object.values(m.artifacts).map((a) => { const cur = currentVersion(m, a.id); return { id: a.id, kind: a.kind, title: a.title, current: a.current, status: cur?.status ?? null, approval: cur?.approval ?? null, stale: cur?.stale ?? null, checks: cur?.checks ?? null, versions: a.versions.map((v) => ({ v: v.v, at: v.at, status: v.status, approval: v.approval, dependsOn: v.dependsOn ?? [], stale: v.stale ?? null, files: v.files.map((f) => ({ path: f.path, type: f.type })) })), ids: cur?.ids ?? EMPTY_IDS() }; });
  const items = Object.values(d.items ?? {}).filter((i) => !i.deferred); const done = new Set(leaves(d.items ?? {}).filter((i) => i.verification === 'verified').map((i) => i.id));
  const cover = (id, k) => {
    const all = currentVersion(m, id)?.ids[k] ?? []; const planned = new Set(); const verified = new Set();
    for (const i of items) for (const x of Array.isArray(i[k]) ? i[k] : []) { planned.add(x); if (done.has(i.id)) verified.add(x); }
    return { total: all.length, planned: all.filter((x) => planned.has(x)).length, verified: all.filter((x) => verified.has(x)).length };
  };
  return { enabled: designOn(ctx.config), interface: iface, gates, artifacts, coverage: { screens: cover('ui-design', 'screens'), entities: cover('data', 'entities'), endpoints: cover('api', 'endpoints') } };
}

/** Relative path of an artifact's working file, for messages. */
export const workingPath = (id, rel) => toPosix(path.posix.join(DOCS, ARTIFACTS[id].base, rel));
