// Supply chain of the project DevPilot manages: a bill of materials read from its lockfiles, a licence policy check
// and a vulnerability scan with the project's own tools. Nothing is guessed: a licence or version that a lockfile does not
// record stays absent, a lockfile that is not read is named as such, and a scan that did not run never counts as clean.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Git, ownEnv } from './git.mjs';
import { clip, fail, nowIso, readJson, redact, redactDeep, sha256, toPosix, uniq, writeFileAtomic } from './util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const toolVersion = () => { try { return readJson(path.join(HERE, '../../package.json')).version ?? null; } catch { return null; } };

// ---- finding the lockfiles ---------------------------------------------------------------------------------------------

/** Lockfiles that are read, by file name. */
const PARSED = [
  { test: (n) => n === 'package-lock.json' || n === 'npm-shrinkwrap.json', ecosystem: 'npm', parse: parseNpmLock },
  { test: (n) => /^requirements[\w.-]*\.txt$/i.test(n), ecosystem: 'pypi', parse: parseRequirements },
  { test: (n) => n === 'packages.lock.json', ecosystem: 'nuget', parse: parseNugetLock },
];
/** Lockfiles that are recognised but not read, with the reason that is shown. */
const DETECTED = [
  { test: (n) => n === 'pnpm-lock.yaml', ecosystem: 'npm', tool: 'pnpm audit --json', why: 'a YAML file; DevPilot has no YAML reader and does not guess its contents' },
  { test: (n) => n === 'yarn.lock', ecosystem: 'npm', tool: 'yarn npm audit --json', why: 'the Yarn lockfile format is not read by DevPilot' },
  { test: (n) => n === 'bun.lock' || n === 'bun.lockb', ecosystem: 'npm', tool: 'bun audit', why: 'the Bun lockfile format is not read by DevPilot' },
  { test: (n) => ['poetry.lock', 'Pipfile.lock', 'uv.lock', 'pdm.lock'].includes(n), ecosystem: 'pypi', tool: 'pip-audit', why: 'only requirements files with == pins are read' },
  { test: (n) => ['Cargo.lock', 'go.sum', 'Gemfile.lock', 'composer.lock'].includes(n), ecosystem: 'other', tool: null, why: 'this ecosystem is not covered' },
];
const SKIP = new Set(['node_modules', '.git', '.devpilot', '.venv', 'venv', '__pycache__', 'bin', 'obj', 'dist', 'build', 'target', 'vendor', '.next', '.nuxt', 'coverage', '.tox']);

/** Every lockfile below root, at most five folders deep, in a fixed order. */
export function findLockfiles(root) {
  const out = []; let seen = 0;
  const walk = (dir, depth) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (++seen > 20_000) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 5 && !SKIP.has(e.name)) walk(abs, depth + 1); continue; }
      if (!e.isFile()) continue;
      const rel = toPosix(path.relative(root, abs));
      const p = PARSED.find((x) => x.test(e.name)); if (p) { out.push({ file: rel, ecosystem: p.ecosystem, parse: p.parse }); continue; }
      const d = DETECTED.find((x) => x.test(e.name)); if (d) out.push({ file: rel, ecosystem: d.ecosystem, tool: d.tool, why: d.why });
      // A .NET project without packages.lock.json has no fixed versions to report.
      if (/\.(cs|fs|vb)proj$/i.test(e.name) && !fs.existsSync(path.join(dir, 'packages.lock.json'))) out.push({ file: rel, ecosystem: 'nuget', tool: null, why: 'no packages.lock.json next to it (set RestorePackagesWithLockFile to true to get one)' });
    }
  };
  walk(path.resolve(root), 0);
  return out;
}

// ---- package URLs and licences -----------------------------------------------------------------------------------------

const enc = (s) => encodeURIComponent(s).replace(/%3A/gi, ':');
export function purlOf(ecosystem, name, version) {
  const v = version ? `@${enc(version)}` : '';
  if (ecosystem === 'npm') return name.startsWith('@') && name.includes('/') ? `pkg:npm/${enc(name.slice(0, name.indexOf('/')))}/${enc(name.slice(name.indexOf('/') + 1))}${v}` : `pkg:npm/${enc(name)}${v}`;
  if (ecosystem === 'pypi') return `pkg:pypi/${enc(name.toLowerCase().replace(/[-_.]+/g, '-'))}${v}`;
  return `pkg:nuget/${enc(name)}${v}`;
}

/** SPDX identifiers that are written as an ID. Any other licence text is kept as a name, exactly as the lockfile has it. */
const SPDX_IDS = ['0BSD', 'AFL-3.0', 'AGPL-3.0', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'Apache-1.1', 'Apache-2.0', 'Artistic-2.0', 'BlueOak-1.0.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BSD-3-Clause-Clear', 'BSL-1.0', 'BUSL-1.1', 'CC-BY-3.0', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'CC0-1.0', 'CDDL-1.0', 'CDDL-1.1', 'EPL-1.0', 'EPL-2.0', 'EUPL-1.1', 'EUPL-1.2', 'GPL-2.0', 'GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-2.0+', 'GPL-3.0', 'GPL-3.0-only', 'GPL-3.0-or-later', 'GPL-3.0+', 'ISC', 'LGPL-2.0', 'LGPL-2.1', 'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'MIT', 'MIT-0', 'MPL-1.1', 'MPL-2.0', 'MS-PL', 'MS-RL', 'OFL-1.1', 'PostgreSQL', 'PSF-2.0', 'Python-2.0', 'SSPL-1.0', 'Unicode-DFS-2016', 'Unlicense', 'UPL-1.0', 'W3C', 'WTFPL', 'X11', 'Zlib', 'ZPL-2.1'];
const SPDX_BY_LOWER = new Map(SPDX_IDS.map((id) => [id.toLowerCase(), id]));
const isExpression = (s) => /\s(?:OR|AND|WITH)\s/i.test(s) || /^\(.*\)$/.test(s);
/** The licence text of a lockfile entry, or undefined. Old entries may hold { type } objects. */
const licenceText = (v) => { const one = (x) => (typeof x === 'string' ? x.trim() : typeof x?.type === 'string' ? x.type.trim() : ''); const all = [v].flat().map(one).filter(Boolean); return all.length ? (all.length > 1 ? `(${all.join(' OR ')})` : all[0]) : undefined; };

function cdxLicences(text) {
  if (!text) return undefined;
  const id = SPDX_BY_LOWER.get(text.toLowerCase());
  if (id) return [{ license: { id } }];
  return isExpression(text) ? [{ expression: text }] : [{ license: { name: text } }];
}

const ALG = { sha1: 'SHA-1', sha256: 'SHA-256', sha384: 'SHA-384', sha512: 'SHA-512' };
/** Subresource-integrity strings ("sha512-<base64>") as hex digests. */
function hashesOf(integrity) {
  const out = [];
  for (const part of String(integrity ?? '').split(/\s+/)) {
    const m = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/.exec(part); if (!m) continue;
    out.push({ alg: ALG[m[1]], content: Buffer.from(m[2], 'base64').toString('hex') });
  }
  return out.length ? out : undefined;
}

// ---- reading lockfiles -------------------------------------------------------------------------------------------------

/** One inventory that collects components from all lockfiles. Equal package URLs are one component. */
function makeInventory(root) {
  const components = new Map(); const edges = new Map(); const rootDeps = new Set();
  const add = (c, file) => {
    const had = components.get(c.purl);
    if (!had) { components.set(c.purl, { ...c, files: [file] }); return c.purl; }
    if (!had.files.includes(file)) had.files.push(file);
    if (had.scope === 'optional' && c.scope === 'required') had.scope = 'required'; // needed at run time somewhere
    had.license ??= c.license; had.resolved ??= c.resolved; had.integrity ??= c.integrity;
    return c.purl;
  };
  const edge = (from, to) => { if (from === to) return; if (!edges.has(from)) edges.set(from, new Set()); edges.get(from).add(to); };
  return { root, components, edges, rootDeps, add, edge, sources: [], notes: [] };
}

/** package-lock.json and npm-shrinkwrap.json of lockfile version 2 or 3: the "packages" map. */
function parseNpmLock(inv, text, file) {
  const lock = JSON.parse(text); const pk = lock.packages;
  if (!pk || typeof pk !== 'object' || Number(lock.lockfileVersion ?? 1) < 2) return { status: 'detected', why: 'lockfile version 1 is not read; npm 7 or newer writes version 2 or 3' };
  const follow = (p) => { for (let i = 0; i < 10 && pk[p]?.link && typeof pk[p].resolved === 'string'; i++) p = toPosix(pk[p].resolved); return pk[p] ? p : null; };
  const nameAt = (p, e) => e.name ?? p.slice(p.lastIndexOf('node_modules/') + 'node_modules/'.length);
  const own = (p) => !p.includes('node_modules/'); // the project itself or one of its workspace folders
  const refs = new Map();
  let count = 0;
  for (const [p, e] of Object.entries(pk)) {
    if (own(p) || !e || e.link) continue;
    const name = nameAt(p, e); const version = typeof e.version === 'string' && e.version ? e.version : undefined;
    const ref = inv.add({ ecosystem: 'npm', name, version, purl: purlOf('npm', name, version), license: licenceText(e.license ?? e.licenses), scope: e.dev || e.devOptional ? 'optional' : 'required', resolved: typeof e.resolved === 'string' ? e.resolved : undefined, integrity: e.integrity }, file);
    refs.set(p, ref); count++;
  }
  // Node's lookup: the nearest node_modules folder upwards from the package that needs it.
  const resolve = (from, dep) => {
    let base = from;
    for (;;) {
      const hit = follow(`${base ? `${base}/` : ''}node_modules/${dep}`); if (hit) return hit;
      if (!base) return null;
      const i = base.lastIndexOf('/node_modules/'); base = i >= 0 ? base.slice(0, i) : '';
    }
  };
  let transitive = false;
  for (const [p, e] of Object.entries(pk)) {
    if (!e || e.link) continue;
    const names = Object.keys({ ...e.dependencies, ...e.optionalDependencies, ...e.peerDependencies, ...(own(p) ? e.devDependencies : {}) });
    for (const dep of names) {
      const to = resolve(p, dep); if (!to || own(to) || !refs.has(to)) continue;
      if (own(p)) inv.rootDeps.add(refs.get(to)); else { inv.edge(refs.get(p), refs.get(to)); transitive = true; }
    }
  }
  return { status: 'parsed', components: count, edges: transitive };
}

const PIN = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(===?)\s*([^\s;,]+)\s*(?:;.*)?(?:\s--hash\S*.*)?$/;
const requirementLines = (text) => text.replace(/\\\r?\n/g, ' ').split(/\r?\n/).map((raw) => raw.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean);
/** The exact pins of a requirements file as name==version lines, nothing else: no options, includes, paths or markers. */
export const pinnedRequirements = (text) => uniq(requirementLines(text).filter((l) => !l.startsWith('-')).map((l) => PIN.exec(l)).filter((m) => m && !m[3].includes('*') && /^[\w.!+-]+$/.test(m[3])).map((m) => `${m[1]}==${m[3]}`));

/** requirements*.txt: only exact pins (== or ===) give a version. Anything else is counted, not guessed. */
function parseRequirements(inv, text, file) {
  const lines = requirementLines(text);
  let count = 0; const unpinned = []; const skipped = [];
  for (const line of lines) {
    if (line.startsWith('-')) { if (/^-(?:r|c|e)\b|^--(?:requirement|constraint|editable)\b/.test(line)) skipped.push(line.split(/\s+/).slice(0, 2).join(' ')); continue; }
    const m = PIN.exec(line);
    const pinned = m && !m[3].includes('*');
    if (!pinned) { const n = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line); unpinned.push(n ? n[1] : clip(line, 40)); continue; }
    const name = m[1]; const version = m[3];
    inv.rootDeps.add(inv.add({ ecosystem: 'pypi', name, version, purl: purlOf('pypi', name, version) }, file)); count++;
  }
  return { status: 'parsed', components: count, edges: false, unpinned, skipped };
}

/** packages.lock.json of NuGet: every target framework, with the edges it records. Project references are left out. */
function parseNugetLock(inv, text, file) {
  const lock = JSON.parse(text); let count = 0; let transitive = false;
  for (const deps of Object.values(lock.dependencies ?? {})) {
    if (!deps || typeof deps !== 'object') continue;
    const refs = new Map();
    for (const [name, d] of Object.entries(deps)) {
      if (!d || d.type === 'Project') continue;
      const version = typeof d.resolved === 'string' && d.resolved ? d.resolved : undefined;
      const sri = typeof d.contentHash === 'string' ? `sha512-${d.contentHash}` : undefined;
      const ref = inv.add({ ecosystem: 'nuget', name, version, purl: purlOf('nuget', name, version), integrity: sri }, file);
      refs.set(name.toLowerCase(), ref); count++;
      if (d.type === 'Direct') inv.rootDeps.add(ref);
    }
    for (const [name, d] of Object.entries(deps)) {
      if (!d || d.type === 'Project') continue;
      for (const dep of Object.keys(d.dependencies ?? {})) { const to = refs.get(dep.toLowerCase()); if (to) { inv.edge(refs.get(name.toLowerCase()), to); transitive = true; } }
    }
  }
  return { status: 'parsed', components: count, edges: transitive };
}

/** The project's name and version from its manifest, when it has one. */
function projectOf(root) {
  const pkg = readJson(path.join(root, 'package.json'), null);
  if (pkg && typeof pkg === 'object' && typeof pkg.name === 'string') return { name: pkg.name, version: typeof pkg.version === 'string' ? pkg.version : undefined };
  return { name: path.basename(path.resolve(root)), version: undefined };
}

function gitOf(root, files) {
  try {
    const git = new Git(root); if (!git.isRepo()) return { commit: null };
    const commit = git.head();
    const changed = commit && files.length ? git.run(['status', '--porcelain=v1', '-z', '--', ...files], { ok: true }).out.split('\0').filter(Boolean).length > 0 : false;
    return { commit: commit ?? null, lockfilesChanged: changed };
  } catch { return { commit: null }; }
}

/** Everything known about the project's dependencies, with notes on what is not known. */
export function inventory(root) {
  root = path.resolve(root); const inv = makeInventory(root);
  for (const f of findLockfiles(root)) {
    if (!f.parse) { inv.sources.push({ file: f.file, ecosystem: f.ecosystem, status: 'detected', why: f.why, tool: f.tool }); continue; }
    let r; try { r = f.parse(inv, fs.readFileSync(path.join(root, f.file), 'utf8').replace(/^\uFEFF/, ''), f.file); } catch (e) { r = { status: 'error', why: `could not be read: ${clip(redact(e.message), 200)}` }; }
    inv.sources.push({ file: f.file, ecosystem: f.ecosystem, ...r });
  }
  const project = projectOf(root); const git = gitOf(root, inv.sources.map((s) => s.file));
  const components = [...inv.components.values()].sort((a, b) => (a.purl < b.purl ? -1 : a.purl > b.purl ? 1 : 0));
  const dependencies = components.map((c) => ({ ref: c.purl, dependsOn: [...(inv.edges.get(c.purl) ?? [])].sort() }));
  return { root, project, git, components, rootDependsOn: [...inv.rootDeps].sort(), dependencies, sources: inv.sources };
}

// ---- the documents -----------------------------------------------------------------------------------------------------

const ROOT_REF = 'project-root';

/** CycloneDX 1.5 JSON. Timestamp and serial number are the only parts that differ between two runs on the same files. */
export function toCycloneDx(inv, { timestamp = nowIso(), serial = randomUUID(), version = toolVersion() } = {}) {
  const props = [{ name: 'devpilot:git:commit', value: inv.git.commit ?? 'none' }];
  if (inv.git.lockfilesChanged) props.push({ name: 'devpilot:git:lockfiles-changed-since-commit', value: 'true' });
  for (const s of inv.sources) props.push({ name: `devpilot:lockfile:${s.status}`, value: s.file });
  const bom = {
    bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: `urn:uuid:${serial}`, version: 1,
    metadata: { timestamp, tools: [{ name: 'devpilot', ...(version ? { version } : {}) }], component: { type: 'application', 'bom-ref': ROOT_REF, name: inv.project.name, ...(inv.project.version ? { version: inv.project.version } : {}) }, properties: props },
    components: inv.components.map((c) => {
      const out = { type: 'library', 'bom-ref': c.purl };
      if (c.ecosystem === 'npm' && c.name.startsWith('@') && c.name.includes('/')) { out.group = c.name.slice(0, c.name.indexOf('/')); out.name = c.name.slice(c.name.indexOf('/') + 1); } else out.name = c.name;
      if (c.version) out.version = c.version;
      if (c.scope) out.scope = c.scope;
      const h = hashesOf(c.integrity); if (h) out.hashes = h;
      const l = cdxLicences(c.license); if (l) out.licenses = l;
      out.purl = c.purl;
      if (c.resolved && /^https?:\/\//.test(c.resolved)) out.externalReferences = [{ type: 'distribution', url: c.resolved }];
      out.properties = c.files.map((f) => ({ name: 'devpilot:lockfile', value: f }));
      return out;
    }),
    dependencies: [{ ref: ROOT_REF, dependsOn: inv.rootDependsOn }, ...inv.dependencies],
  };
  return redactDeep(bom);
}

const spdxId = (purl) => `SPDXRef-Package-${sha256(purl).slice(0, 16)}`;
/** SPDX 2.3 JSON. Unknown values are NOASSERTION, which is how SPDX says "not known". */
export function toSpdx(inv, { timestamp = nowIso(), serial = randomUUID(), version = toolVersion() } = {}) {
  const created = `${timestamp.slice(0, 19)}Z`;
  const declared = (t) => (!t ? 'NOASSERTION' : SPDX_BY_LOWER.get(t.toLowerCase()) ?? (isExpression(t) && /^[A-Za-z0-9.+\-() ]+$/.test(t) ? t : 'NOASSERTION'));
  const rootPkg = { SPDXID: 'SPDXRef-Root', name: inv.project.name, ...(inv.project.version ? { versionInfo: inv.project.version } : {}), downloadLocation: 'NOASSERTION', filesAnalyzed: false, licenseConcluded: 'NOASSERTION', licenseDeclared: 'NOASSERTION', copyrightText: 'NOASSERTION' };
  const packages = [rootPkg, ...inv.components.map((c) => {
    const p = { SPDXID: spdxId(c.purl), name: c.name };
    if (c.version) p.versionInfo = c.version;
    p.downloadLocation = c.resolved && /^https?:\/\//.test(c.resolved) ? c.resolved : 'NOASSERTION';
    p.filesAnalyzed = false; p.licenseConcluded = 'NOASSERTION'; p.licenseDeclared = declared(c.license); p.copyrightText = 'NOASSERTION';
    if (c.license && p.licenseDeclared === 'NOASSERTION') p.comment = `Licence as the lockfile states it: ${c.license}`;
    const h = hashesOf(c.integrity); if (h) p.checksums = h.map((x) => ({ algorithm: x.alg.replace('-', ''), checksumValue: x.content }));
    p.externalRefs = [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: c.purl }];
    return p;
  })];
  const byRef = new Map(inv.components.map((c) => [c.purl, c]));
  const relationships = [{ spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: 'SPDXRef-Root' }];
  for (const r of inv.rootDependsOn) relationships.push(byRef.get(r)?.scope === 'optional' ? { spdxElementId: spdxId(r), relationshipType: 'DEV_DEPENDENCY_OF', relatedSpdxElement: 'SPDXRef-Root' } : { spdxElementId: 'SPDXRef-Root', relationshipType: 'DEPENDS_ON', relatedSpdxElement: spdxId(r) });
  for (const d of inv.dependencies) for (const to of d.dependsOn) relationships.push({ spdxElementId: spdxId(d.ref), relationshipType: 'DEPENDS_ON', relatedSpdxElement: spdxId(to) });
  return redactDeep({
    spdxVersion: 'SPDX-2.3', dataLicense: 'CC0-1.0', SPDXID: 'SPDXRef-DOCUMENT', name: `${inv.project.name} dependencies`, documentNamespace: `urn:uuid:${serial}`,
    creationInfo: { created, creators: [`Tool: devpilot${version ? `-${version}` : ''}`] }, comment: `Git commit: ${inv.git.commit ?? 'none'}${inv.git.lockfilesChanged ? ' (lockfiles changed since that commit)' : ''}`,
    packages, relationships,
  });
}

/** What was and was not known, in plain lines. */
export function summarise(inv) {
  const c = inv.components; const by = (e) => c.filter((x) => x.ecosystem === e).length;
  const eco = ['npm', 'pypi', 'nuget'].filter(by).map((e) => `${e} ${by(e)}`).join(', ');
  const parsed = inv.sources.filter((s) => s.status === 'parsed');
  const edges = parsed.some((s) => s.edges) ? `yes (${uniq(parsed.filter((s) => s.edges).map((s) => s.ecosystem)).join(', ')})` : 'no';
  const lines = [`${c.length} components${eco ? ` (${eco})` : ''}, licence unknown for ${c.filter((x) => !x.license).length}, version unknown for ${c.filter((x) => !x.version).length}, transitive edges: ${edges}`];
  if (c.some((x) => x.ecosystem !== 'npm')) lines.push('Python requirements files and NuGet lockfiles do not record licences, so those stay unknown.');
  for (const s of inv.sources) {
    if (s.status === 'parsed') lines.push(`Read ${s.file}: ${s.components} components${s.unpinned?.length ? `; ${s.unpinned.length} without an exact pin left out (${clip(s.unpinned.join(', '), 160)})` : ''}${s.skipped?.length ? `; not followed: ${s.skipped.join(', ')}` : ''}`);
    else lines.push(`${s.status === 'error' ? 'Could not read' : 'Detected, not parsed'}: ${s.file}, ${s.why}`);
  }
  if (!inv.sources.length) lines.push('No lockfile was found, so there is nothing to report. Supported: package-lock.json (v2/v3), requirements*.txt with == pins, packages.lock.json.');
  lines.push(`Git commit: ${inv.git.commit ? inv.git.commit.slice(0, 12) : 'none'}${inv.git.lockfilesChanged ? ', but the lockfiles have changes that are not committed' : ''}`);
  return lines;
}

/** Writes the bill of materials. The default place is .devpilot/reports, which DevPilot keeps out of commits. */
export function writeSbom(root, { format = 'cyclonedx', out = null, timestamp, serial } = {}) {
  if (!['cyclonedx', 'spdx'].includes(format)) fail('USAGE', `Unknown format "${format}". Use cyclonedx or spdx.`);
  const inv = inventory(root);
  const doc = format === 'spdx' ? toSpdx(inv, { timestamp, serial }) : toCycloneDx(inv, { timestamp, serial });
  const file = out ? path.resolve(out) : path.join(inv.root, '.devpilot', 'reports', `sbom-${inv.git.commit ? inv.git.commit.slice(0, 7) : 'nocommit'}.${format === 'spdx' ? 'spdx' : 'cdx'}.json`);
  writeFileAtomic(file, `${JSON.stringify(doc, null, 2)}\n`);
  const lines = summarise(inv);
  const rel = path.relative(inv.root, file);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    try { const st = new Git(inv.root).run(['status', '--porcelain=v1', '--ignored=matching', '-z', '--', toPosix(rel)], { ok: true }); if (st.code === 0 && st.out.startsWith('??')) lines.push(`Note: ${toPosix(rel)} is not ignored by Git. Add /.devpilot/ to .git/info/exclude or set the project up with devpilot init.`); } catch { /* not a repository */ }
  }
  lines.push(`Saved as ${file}`);
  return { file, format, inventory: inv, document: doc, lines };
}

// ---- licence policy ----------------------------------------------------------------------------------------------------

export const REVIEW_DEFAULT = ['AGPL-3.0', 'GPL-3.0', 'SSPL-1.0'];
/** The policy from the configuration, read defensively until the configuration schema has a security section. */
export function licencePolicy(config, { deny = [] } = {}) {
  const l = config?.security?.licenses ?? {};
  const list = (v) => [v ?? []].flat().flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
  return { deny: uniq([...list(l.deny), ...list(deny)]), review: Array.isArray(l.review) ? list(l.review) : REVIEW_DEFAULT };
}
/** "GPL-3.0" in a policy also covers GPL-3.0-only, GPL-3.0-or-later and GPL-3.0+, but not AGPL-3.0. */
const covers = (policyId, id) => { const p = policyId.toLowerCase(); const x = id.toLowerCase(); return x === p || x === `${p}-only` || x === `${p}-or-later` || x === `${p}+`; };
/** The licence alternatives of an expression, each a list of IDs. Exceptions after WITH are not licences. */
function alternatives(text) {
  if (/[()]/.test(text.replace(/^\((.*)\)$/, '$1'))) return { complex: true, alts: [text.replace(/\bWITH\s+[\w.+-]+/gi, '').split(/[\s()]+|\bOR\b|\bAND\b/i).map((x) => x.trim()).filter((x) => x && !/^(?:OR|AND)$/i.test(x))] };
  return { complex: false, alts: text.replace(/^\((.*)\)$/, '$1').split(/\s+OR\s+/i).map((a) => a.split(/\s+AND\s+/i).map((x) => x.replace(/\s+WITH\s+.*$/i, '').trim()).filter(Boolean)) };
}

/** Sorts every component into denied, needs review, unknown or allowed. Only a denied licence fails the check. */
export function checkLicences(inv, policy) {
  const denied = []; const review = []; const unknown = []; let allowed = 0;
  for (const c of inv.components) {
    const who = { name: c.name, version: c.version, purl: c.purl, license: c.license };
    if (!c.license) { unknown.push(who); continue; }
    const { complex, alts } = alternatives(c.license);
    const hit = (list, alt) => alt.filter((id) => list.some((p) => covers(p, id)));
    // With OR the project may choose: denied only when every choice is denied. A nested expression is read strictly.
    const deniedAlts = alts.map((a) => hit(policy.deny, a));
    if (complex ? deniedAlts[0].length : deniedAlts.every((d) => d.length)) { denied.push({ ...who, because: uniq(deniedAlts.flat()) }); continue; }
    const rev = uniq([...alts.flatMap((a) => hit(policy.review, a)), ...deniedAlts.flat()]);
    if (rev.length) review.push({ ...who, because: rev, note: alts.length > 1 ? 'the licence offers a choice; record which one the project uses' : undefined }); else allowed++;
  }
  return { ok: denied.length === 0, policy, denied, review, unknown, allowed, total: inv.components.length, notParsed: inv.sources.filter((s) => s.status !== 'parsed').map((s) => s.file) };
}

export function licenceReport(r) {
  const row = (x) => `  ${x.name}${x.version ? `@${x.version}` : ''}: ${x.license ?? 'unknown'}${x.because ? ` (${x.because.join(', ')})` : ''}${x.note ? `. ${x.note}` : ''}`;
  const out = [`${r.total} components: ${r.allowed} allowed, ${r.review.length} need review, ${r.denied.length} denied, ${r.unknown.length} licence unknown`];
  out.push(`Policy: deny ${r.policy.deny.join(', ') || 'nothing'}; review ${r.policy.review.join(', ') || 'nothing'}`);
  if (r.denied.length) out.push('DENIED:', ...r.denied.map(row));
  if (r.review.length) out.push('Needs review (not a failure):', ...r.review.map(row));
  if (r.unknown.length) out.push('Licence unknown (not guessed; check these by hand):', ...r.unknown.slice(0, 50).map(row), ...(r.unknown.length > 50 ? [`  and ${r.unknown.length - 50} more (use --json for all)`] : []));
  if (r.notParsed?.length) out.push(`Not checked, because DevPilot does not read them: ${r.notParsed.join(', ')}`);
  if (!r.total) out.push('No parsed dependency data, so no licence was checked.');
  return out.join('\n');
}

// ---- vulnerability scan ------------------------------------------------------------------------------------------------

const LIMIT = 32 * 1024 * 1024;
/** Runs a program without a shell, with an argument list and a time limit. */
export function runTool(cmd, args, { cwd, timeout = 180_000 } = {}) {
  return new Promise((resolve) => {
    let out = ''; let err = ''; let timedOut = false; let child;
    try { child = spawn(cmd, args, { cwd, shell: false, windowsHide: true, env: { ...ownEnv(), NO_COLOR: '1', npm_config_fund: 'false', npm_config_update_notifier: 'false' } }); } catch (e) { resolve({ code: null, stdout: '', stderr: '', error: e.code ?? e.message }); return; }
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    child.stdout.on('data', (d) => { if (out.length < LIMIT) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 1024 * 1024) err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, stdout: out, stderr: err, error: e.code ?? e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err, timedOut }); });
  });
}

/** A program on PATH that can be started without a shell, so no .cmd or .bat files on Windows. */
export function findTool(name, env = process.env) {
  const exts = process.platform === 'win32' ? ['.exe', '.com'] : [''];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const x of exts) { const f = path.join(dir, name + x); try { if (fs.statSync(f).isFile()) return f; } catch { /* not here */ } }
  }
  return null;
}
/** npm is a script of Node.js. Starting it through Node avoids the shell that npm.cmd would need on Windows. */
function npmCommand(which) {
  const near = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  const cli = near.find((f) => f && /npm-cli\.js$/.test(f) && fs.existsSync(f));
  if (cli) return [process.execPath, [cli]];
  const bin = process.platform === 'win32' ? null : which('npm');
  return bin ? [bin, []] : null;
}

const OFFLINE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|getaddrinfo|socket hang up|network|audit endpoint returned an error|Max retries exceeded|Failed to establish a new connection|NameResolutionError|Temporary failure in name resolution|Unable to load the service index|NU1301/i;
const parseJson = (s) => { try { return JSON.parse(String(s).replace(/^\uFEFF/, '').trim()); } catch { const i = String(s).indexOf('{'); try { return i >= 0 ? JSON.parse(String(s).slice(i)) : null; } catch { return null; } } };
export const findingId = (ecosystem, pkg, advisory) => `DEP-${sha256(`${ecosystem}\0${String(pkg).toLowerCase()}\0${advisory}`).slice(0, 12)}`;
const SEVERITY = { critical: 'critical', high: 'high', moderate: 'medium', medium: 'medium', low: 'low', info: 'info' };
const severityOf = (s) => SEVERITY[String(s ?? '').toLowerCase()] ?? 'unknown';
const ghsa = (url) => /GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}/i.exec(String(url ?? ''))?.[0];

/** npm audit --json (npm 7 and later). Versions come from the lockfile, because the report names paths, not versions. */
export function fromNpmAudit(report, packages = {}) {
  const out = [];
  for (const [name, v] of Object.entries(report?.vulnerabilities ?? {})) {
    const versions = uniq((v.nodes ?? []).map((n) => packages[n]?.version).filter(Boolean));
    for (const via of v.via ?? []) {
      if (!via || typeof via !== 'object') continue; // "via another package": that package has its own entry
      const pkg = via.name ?? name; const advisory = ghsa(via.url) ?? (via.source != null ? `npm-${via.source}` : clip(via.title ?? 'advisory', 80));
      const fix = v.fixAvailable;
      out.push({ id: findingId('npm', pkg, advisory), ecosystem: 'npm', package: pkg, version: versions.length ? versions.join(', ') : undefined, severity: severityOf(via.severity ?? v.severity), advisory, title: via.title, url: via.url, affected: via.range, fixAvailable: fix === true || (fix && typeof fix === 'object'), fix: fix && typeof fix === 'object' ? `${fix.name}@${fix.version}${fix.isSemVerMajor ? ' (major version change)' : ''}` : undefined, source: 'npm audit' });
    }
  }
  return out;
}
/** pip-audit -f json: the list form of older versions and the { dependencies } form of newer ones. It names no severity. */
export function fromPipAudit(report) {
  const out = [];
  for (const d of Array.isArray(report) ? report : report?.dependencies ?? []) for (const v of d.vulns ?? []) out.push({ id: findingId('pypi', d.name, v.id), ecosystem: 'pypi', package: d.name, version: d.version, severity: 'unknown', advisory: v.id, aliases: v.aliases?.length ? v.aliases : undefined, title: v.description ? clip(v.description, 200) : undefined, fixAvailable: (v.fix_versions ?? []).length > 0, fix: v.fix_versions?.length ? v.fix_versions.join(', ') : undefined, source: 'pip-audit' });
  return out;
}
/** dotnet list package --vulnerable --format json. */
export function fromDotnet(report) {
  const out = [];
  for (const p of report?.projects ?? []) for (const f of p.frameworks ?? []) for (const pk of [...(f.topLevelPackages ?? []), ...(f.transitivePackages ?? [])]) for (const v of pk.vulnerabilities ?? []) {
    const advisory = ghsa(v.advisoryurl) ?? v.advisoryurl ?? 'advisory';
    out.push({ id: findingId('nuget', pk.id, advisory), ecosystem: 'nuget', package: pk.id, version: pk.resolvedVersion, severity: severityOf(v.severity), advisory, url: v.advisoryurl, source: 'dotnet list package --vulnerable' });
  }
  return out;
}

/** Status of one run of a tool, from its exit and its output. */
function judge(r, parse, normalise, { okCodes = [0, 1] } = {}) {
  const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`; const excerpt = clip(redact(String(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ')), 300);
  if (r.error) return { status: r.error === 'ENOENT' ? 'not-scanned' : 'failed', reason: r.error === 'ENOENT' ? 'the tool is not installed' : `the tool could not start (${r.error})` };
  if (r.timedOut) return { status: 'timed-out', reason: 'the scan took too long and was stopped' };
  const json = parse(r.stdout);
  const problem = json?.error ?? (Array.isArray(json?.problems) ? json.problems.find((p) => p.level === 'error') : null);
  if (problem || !json || !okCodes.includes(r.code)) {
    const said = typeof problem === 'object' && problem ? `${problem.code ?? ''} ${problem.summary ?? problem.text ?? ''} ${problem.detail ?? ''}` : '';
    if (OFFLINE.test(`${said}\n${text}`)) return { status: 'unreachable', reason: 'could not reach the advisory service (no network or the registry refused), so nothing was checked' };
    return { status: 'failed', reason: `the tool did not give a usable report (exit ${r.code})${said.trim() || excerpt ? `: ${clip(redact(said.trim() || excerpt), 300)}` : ''}` };
  }
  return { status: 'scanned', findings: normalise(json) };
}

/**
 * Scans the dependencies of the project with the tools it uses itself. Inject `run`, `which` and `npm` to test it without the
 * network. A scan that did not run says why; it never adds to "no vulnerabilities". No tool is run in a way that builds or
 * installs the project: pip-audit always gets --no-deps (so it never sets up a virtual environment or runs setup.py), and
 * dotnet, which evaluates the MSBuild project files and so runs code from the project, only with `allowBuildTools`
 * (devpilot audit-deps --allow-build-tools).
 */
export async function auditDependencies(root, { run = runTool, which = findTool, npm: npmCmd, timeout = 180_000, inv = null, allowBuildTools = false } = {}) {
  root = path.resolve(root); inv ??= inventory(root); const scans = []; const findings = new Map();
  const add = (scan, list = []) => { scans.push({ ...scan, findings: list.length }); for (const f of list) if (!findings.has(f.id)) findings.set(f.id, f); };
  const dirs = (eco, test) => uniq(inv.sources.filter((s) => s.ecosystem === eco && s.status === 'parsed' && test(path.posix.basename(s.file))).map((s) => path.posix.dirname(s.file)));

  for (const dir of dirs('npm', () => true)) {
    const base = { ecosystem: 'npm', folder: dir, tool: 'npm audit --json' };
    const npm = npmCmd === undefined ? npmCommand(which) : npmCmd; if (!npm) { add({ ...base, status: 'not-scanned', reason: 'npm was not found' }); continue; }
    const r = await run(npm[0], [...npm[1], 'audit', '--json', '--package-lock-only'], { cwd: path.join(root, dir), timeout });
    const lockFile = ['package-lock.json', 'npm-shrinkwrap.json'].map((f) => path.join(root, dir, f)).find((f) => fs.existsSync(f));
    const pk = lockFile ? (readJson(lockFile, {})?.packages ?? {}) : {};
    const j = judge(r, parseJson, (json) => fromNpmAudit(json, pk));
    if (j.status === 'scanned' && !parseJson(r.stdout)?.vulnerabilities) { add({ ...base, status: 'failed', reason: 'npm gave a report in a format DevPilot does not read (npm 7 or newer is needed)' }); continue; }
    add({ ...base, status: j.status, reason: j.reason }, j.findings);
  }
  const reqs = inv.sources.filter((s) => s.ecosystem === 'pypi' && s.status === 'parsed');
  if (reqs.length) {
    const pip = which('pip-audit');
    for (const s of reqs) {
      const base = { ecosystem: 'pypi', folder: path.posix.dirname(s.file), file: s.file, tool: 'pip-audit -f json' };
      if (!pip) { add({ ...base, status: 'not-scanned', reason: 'pip-audit is not installed. Install it (pip install pip-audit) to scan Python dependencies' }); continue; }
      // Without --no-deps pip-audit resolves the requirements by installing them into a temporary environment, which can run
      // a package's setup.py, and an "-e ." line builds the project. So pip-audit never reads the project's file: it gets a
      // file of the exact pins DevPilot read, always with --no-deps. Unpinned lines are reported as not scanned.
      const loose = Array.isArray(s.unpinned) ? s.unpinned : [];
      if (loose.length) add({ ...base, status: 'not-scanned', reason: `not scanned (unpinned): ${loose.length} requirement(s) name no single version (${loose.slice(0, 5).map((x) => clip(String(x), 60)).join(', ')}${loose.length > 5 ? ', ...' : ''}). Pin them with == to scan them` });
      let pins = []; try { pins = pinnedRequirements(fs.readFileSync(path.join(root, s.file), 'utf8')); } catch { /* reported below */ }
      if (!pins.length) { if (!loose.length) add({ ...base, status: 'not-scanned', reason: 'the file pins no requirement, so there is nothing to scan' }); continue; }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-pip-')); const list = path.join(tmp, 'requirements.txt');
      try {
        fs.writeFileSync(list, `${pins.join('\n')}\n`);
        const args = ['-f', 'json', '--progress-spinner', 'off', '--no-deps', '-r', list];
        const j = judge(await run(pip, args, { cwd: tmp, timeout }), parseJson, fromPipAudit);
        add({ ...base, status: j.status, reason: j.reason }, j.findings);
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
  }
  const nets = dirs('nuget', (n) => n === 'packages.lock.json');
  if (nets.length) {
    const dotnet = which('dotnet');
    for (const dir of nets) {
      const base = { ecosystem: 'nuget', folder: dir, tool: 'dotnet list package --vulnerable --format json' };
      if (!allowBuildTools) { add({ ...base, status: 'not-scanned', reason: 'dotnet list evaluates the MSBuild project files, which runs code from the project. Run "devpilot audit-deps --allow-build-tools" to allow it' }); continue; }
      if (!dotnet) { add({ ...base, status: 'not-scanned', reason: 'the .NET SDK (dotnet) is not installed' }); continue; }
      const j = judge(await run(dotnet, ['list', path.join(root, dir), 'package', '--vulnerable', '--include-transitive', '--format', 'json'], { cwd: root, timeout }), parseJson, fromDotnet, { okCodes: [0] });
      add({ ...base, status: j.status, reason: j.reason }, j.findings);
    }
  }
  for (const s of inv.sources.filter((x) => x.status !== 'parsed' && x.ecosystem !== 'other')) add({ ecosystem: s.ecosystem, folder: path.posix.dirname(s.file), file: s.file, tool: s.tool ?? null, status: 'not-scanned', reason: `DevPilot does not read ${s.file} (${s.why}), so it does not scan it${s.tool ? `. The tool for it would be: ${s.tool}` : ''}` });
  const list = [...findings.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  return redactDeep({ scans, findings: list, complete: scans.length > 0 && scans.every((s) => s.status === 'scanned'), scannedAt: nowIso() });
}

/**
 * The normalised dependency findings of the project, for review and delivery gates. A gate must also look at
 * `complete`: false means at least one ecosystem was not scanned, which is not the same as clean.
 */
export async function scanFindings(ctx, opts = {}) { return auditDependencies(ctx.root, opts); }

export function auditText(r) {
  const out = [];
  if (!r.scans.length) out.push('No supported lockfile was found, so nothing was scanned. This is not a clean result.');
  for (const s of r.scans) out.push(`${s.ecosystem} in ${s.folder}: ${s.status === 'scanned' ? `scanned with ${s.tool}, ${s.findings} finding(s)` : `NOT SCANNED (${s.status}): ${s.reason}`}`);
  for (const f of r.findings) out.push(`${f.id} [${f.severity}] ${f.package}${f.version ? `@${f.version}` : ''}: ${f.advisory}${f.title ? ` ${f.title}` : ''}${f.fixAvailable ? `. Fix: ${f.fix ?? 'available'}` : ''}`);
  if (r.scans.length || r.findings.length) out.push(r.findings.length ? `${r.findings.length} finding(s).` : r.complete ? 'No known vulnerabilities in the scanned dependencies.' : 'No findings from the scans that ran, but the scan is incomplete.');
  return out.join('\n');
}
