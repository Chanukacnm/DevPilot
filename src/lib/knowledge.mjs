// The project knowledge model: what DevPilot has learned about the project, each fact with the evidence it came from.
//
// A fact names its evidence: the files (or records of the saved state) it was derived from, each with its SHA-256. Before
// a fact is handed out, its evidence is hashed again. A fact whose evidence changed is stale: it is reported as stale and
// never passed on as current. A refresh derives again only what is stale or new, and records the result as a new version
// in .devpilot/knowledge (model.json, with earlier versions in history/).
//
// Stored, each path is listed once with its hash, and facts name entries of that list; a file whose size and modification
// time are as recorded is not read again. Values are redacted before they are written. Evidence that leads outside the
// project is never current.
//
// Evidence that is not a single file has a name in angle brackets: <listing> is the list of project files, <listing:dir>
// the files below one folder, <shape> the facts the stack detection depends on. state:<collection>/<id> is a record of the
// saved state.
import fs from 'node:fs';
import path from 'node:path';
import { clip, hashOf, insideRoot, nowIso, redact, redactDeep, sha256, toPosix, uniq, writeFileAtomic } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { withLock } from './store.mjs';
import { detectProject } from './detect.mjs';
import { ARTIFACT_DIR, approvedVersion, currentVersion, readManifest } from './artifacts.mjs';
import { ImpactGraph } from './impact.mjs';
import { listUnits, projectFiles } from './testing.mjs';

export const KNOWLEDGE_DIR = '.devpilot/knowledge';
export const FACT_KINDS = ['structure', 'stack', 'conventions', 'architecture', 'modules', 'components', 'models', 'schemas', 'contracts', 'tests', 'builds', 'decisions'];
// History: at most KEEP earlier versions, and fewer when together they would pass HISTORY_BYTES. The newest always stays.
const KEEP = 10; const HISTORY_BYTES = 16 * 1024 * 1024; const CLOSURE_LIMIT = 2000; const LIST_LIMIT = 400; const TEXT_LIMIT = 2 * 1024 * 1024;
const MANIFEST = `${ARTIFACT_DIR}/manifest.json`; const CONFIG = '.devpilot/config.json'; const OUTSIDE = 'outside';
// A test fact's closure is stored once: as its evidence after these two entries (see pack and unpack).
const CLOSURE_REF = '<evidence>'; const TEST_EVIDENCE = ['<listing>', CONFIG];

// Folders that hold modules rather than being one: src/orders is a module, src alone says little.
const CONTAINERS = new Set(['src', 'lib', 'libs', 'app', 'apps', 'packages', 'services', 'modules', 'pkg', 'internal', 'cmd']);
const PACKAGE_FILE = /(^|\/)(?:package\.json|pyproject\.toml|setup\.py|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|[^/]+\.csproj)$/;
const STACK_FILE = /(^|\/)(?:package\.json|pyproject\.toml|requirements[\w-]*\.txt|setup\.py|Pipfile|[^/]+\.(?:csproj|sln|slnx)|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|Gemfile|Dockerfile)$/;
const CONVENTION = /(^|\/)(?:\.editorconfig|\.eslintrc(?:\.\w+)?|eslint\.config\.[cm]?[jt]s|\.prettierrc(?:\.\w+)?|prettier\.config\.[cm]?js|biome\.jsonc?|tsconfig(?:\.[\w-]+)?\.json|jsconfig\.json|\.stylelintrc(?:\.\w+)?|ruff\.toml|\.flake8|\.pylintrc|\.rubocop\.yml|\.golangci\.ya?ml|rustfmt\.toml|\.clang-format|CLAUDE\.md|AGENTS\.md|CONTRIBUTING\.md|\.gitattributes)$/i;
const SCHEMA_FILE = /\.(?:sql|prisma)$|(^|\/)migrations?\/|(^|\/)schema\.\w+$|\.schema\.json$|(^|\/)schemas\/[^/]+\.json$/i;
const CONTRACT_FILE = /(^|\/)(?:openapi|swagger|asyncapi)[\w.-]*\.(?:json|ya?ml)$|\.proto$|\.graphqls?$/i;
const BUILD_FILE = [
  [/(^|\/)Dockerfile[\w.-]*$|\.dockerfile$/i, 'docker', true], [/(^|\/)(?:docker-)?compose[\w.-]*\.ya?ml$/i, 'compose', true],
  [/^\.github\/workflows\/[^/]+\.ya?ml$|(^|\/)azure-pipelines[\w.-]*\.ya?ml$|(^|\/)\.gitlab-ci\.yml$|(^|\/)Jenkinsfile$|(^|\/)bitbucket-pipelines\.yml$/i, 'ci', true],
  [/(^|\/)(?:k8s|kubernetes|helm|charts|manifests)\/.+\.ya?ml$|(^|\/)Chart\.yaml$/i, 'kubernetes', true],
  [/(^|\/)(?:Procfile|vercel\.json|netlify\.toml|fly\.toml|render\.yaml|serverless\.ya?ml|app\.yaml)$/i, 'platform', true],
  [/\.(?:tf|bicep)$/i, 'infrastructure', true], [/(^|\/)(?:Makefile|justfile|Taskfile\.ya?ml)$/i, 'make', false],
];
const BUILD_SCRIPT = /^(?:build|start|dev|serve|deploy|release|package|bundle|compile|preview)(?::|$)/;

/** Module folders: project packages, top-level folders, and the folders inside common source containers. */
export function moduleFolders(files) {
  const out = new Set();
  for (const f of files) {
    const parts = toPosix(f).split('/'); if (parts.length < 2) continue;
    out.add(parts[0]); if (CONTAINERS.has(parts[0]) && parts.length > 2) out.add(`${parts[0]}/${parts[1]}`);
    if (PACKAGE_FILE.test(f)) { const d = path.posix.dirname(toPosix(f)); if (d !== '.') out.add(d); }
  }
  return [...out].sort();
}
/** The deepest module folder that holds a file, or "." for a file at the top. Unknown folders count by their path. */
export function moduleOf(file, modules = []) {
  const f = toPosix(file).replace(/^\.\//, ''); let best = null;
  for (const m of modules) if (f.startsWith(`${m}/`) && (!best || m.length > best.length)) best = m;
  const parts = f.split('/'); if (best && !(CONTAINERS.has(best) && parts.length > 2)) return best; // a new folder in src is a module of its own
  if (parts.length < 2) return '.';
  return CONTAINERS.has(parts[0]) && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

/** How a file looks on the disk, recorded only when it was last changed long enough ago (see `known` in environment). */
const stampOf = (st) => `${st.mtimeMs}:${st.size}`;
const SETTLED_MS = 2000;

/**
 * What the extractors read: project files, hashed once each and always from the bytes that were read. A file is read
 * only through its real path inside the project: a path that leads outside, through a link or otherwise, gets the hash
 * "outside", which never counts as unchanged.
 *
 * `known` holds the hashes recorded last time with the size and modification time the file had then. A file that still
 * has both is not hashed again. A stamp is recorded only for a file that had not changed for a while when it was hashed,
 * so a write within the same moment as the recording cannot keep its old stamp.
 */
function environment(ctx, state, known = new Map()) {
  const root = ctx.root; let files = null; let byDir = null; const memo = new Map(); const stamps = new Map(); const texts = new Map();
  const list = () => (files ??= projectFiles(ctx.git, ctx.config.workspace?.link ?? []).sort());
  const under = (dir) => { if (!byDir) { byDir = new Map(); for (const f of list()) { let d = path.posix.dirname(f); while (d !== '.') { if (!byDir.has(d)) byDir.set(d, []); byDir.get(d).push(f); d = path.posix.dirname(d); } } } return byDir.get(dir) ?? []; };
  const shape = () => { const l = list(); return { manifests: l.filter((f) => STACK_FILE.test(f)), extensions: uniq(l.map((f) => path.posix.extname(f).toLowerCase())).sort(), python: l.filter((f) => f.endsWith('.py')).length > 2, migrations: l.some((f) => /(^|\/)(migrations?|db\/migrate)\//i.test(f)) }; };
  // Where a project path really is ({ abs, st }), or null when it leads outside. A path without links on the way is checked
  // by its name alone; any link (or junction) on the way is resolved by insideRoot. Folders are looked at once. `st` is
  // the file's state, taken once before any of its bytes are read.
  let realBase = null; const places = new Map(); const plain = new Map();
  const plainDir = (d) => {
    if (d === realBase) return true; if (plain.has(d)) return plain.get(d); const up = path.dirname(d);
    const st = fs.lstatSync(d, { throwIfNoEntry: false }); const ok = up !== d && !st?.isSymbolicLink() && plainDir(up); plain.set(d, ok); return ok;
  };
  const locate = (rel) => {
    if (places.has(rel)) return places.get(rel); let at = null;
    try {
      realBase ??= fs.realpathSync.native(root); const lexical = path.resolve(realBase, rel); const r = path.relative(realBase, lexical);
      const named = r && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r) && !(process.platform !== 'win32' && /^(?:[A-Za-z]:|\\\\)/.test(rel));
      const own = named && plainDir(path.dirname(lexical)) ? fs.lstatSync(lexical, { throwIfNoEntry: false }) : undefined;
      if (named && own !== undefined && !own?.isSymbolicLink()) at = { abs: lexical, st: own };
      else if (named) { const abs = insideRoot(root, rel).abs; at = { abs, st: fs.statSync(abs, { throwIfNoEntry: false }) ?? null }; }
    } catch { at = null; }
    places.set(rel, at); return at;
  };
  /** The bytes of a project file. The first read of a path sets its hash, from these bytes; the size and time are taken before. */
  const load = (rel) => {
    const at = locate(rel); if (!at) { if (!memo.has(rel)) memo.set(rel, OUTSIDE); return null; }
    const { abs, st } = at; let buf = null;
    if (st?.isFile()) { try { buf = fs.readFileSync(abs); } catch { /* gone or unreadable: missing */ } }
    if (!memo.has(rel)) { memo.set(rel, buf ? sha256(buf) : 'missing'); if (buf && Date.now() - st.mtimeMs > SETTLED_MS) stamps.set(rel, stampOf(st)); }
    return buf;
  };
  const hash = (p) => {
    if (memo.has(p)) return memo.get(p); let h;
    if (p === '<listing>') h = sha256(list().join('\n'));
    else if (p.startsWith('<listing:')) h = sha256(under(p.slice(9, -1)).join('\n'));
    else if (p === '<shape>') h = hashOf(shape());
    else if (p.startsWith('state:')) { const [c, ...id] = p.slice(6).split('/'); h = hashOf(state?.[c]?.[id.join('/')] ?? null); }
    else {
      const k = known.get(p); const st = k?.stamp ? locate(p)?.st : null;
      if (st?.isFile() && stampOf(st) === k.stamp) { memo.set(p, k.sha256); stamps.set(p, k.stamp); return k.sha256; }
      load(p); return memo.get(p);
    }
    memo.set(p, h); return h;
  };
  const read = (rel) => {
    if (texts.has(rel)) return texts.get(rel);
    const buf = load(rel); const t = buf && buf.length <= TEXT_LIMIT ? buf.toString('utf8') : null;
    texts.set(rel, t); return t;
  };
  const json = (rel) => { try { return JSON.parse((read(rel) ?? '').replace(/^\uFEFF/, '')); } catch { return null; } };
  /** Whether a recorded hash no longer holds. "outside" never holds. */
  const changed = (e) => { const h = hash(e.path); return h === OUTSIDE || h !== e.sha256; };
  const stampFor = (p, sha) => (memo.get(p) === sha ? stamps.get(p) ?? null : null);
  /** One shared { path, sha256 } for each path, as every fact that names it records it. */
  const entries = new Map(); const entry = (p) => { let e = entries.get(p); if (!e) { e = { path: p, sha256: hash(p) }; entries.set(p, e); } return e; };
  return { root, ctx, state, get files() { return list(); }, under, hash, read, json, changed, stampFor, entry, manifest: readManifest(root) };
}

const art = (id, v, rel) => `${ARTIFACT_DIR}/${id}/v${v}/${rel}`;
/** The version of a design artifact that knowledge comes from: the approved one, or else the newest. */
const chosen = (m, id) => approvedVersion(m, id) ?? currentVersion(m, id);
const fact = (kind, subject, value, evidence) => ({ kind, subject: String(subject), value, evidence: uniq(evidence) });
const designKey = (env) => hashOf([env.hash(MANIFEST), env.hash('.devpilot/docs/ARCHITECTURE.md')]);
const versionInfo = (v) => ({ version: v.v, status: v.status });

function settingsOf(file, text) {
  if (/\.editorconfig$/.test(file)) return Object.fromEntries(['indent_style', 'indent_size', 'end_of_line', 'charset'].map((k) => [k, new RegExp(`^[ \\t]*${k}[ \\t]*=[ \\t]*(\\S+)`, 'm').exec(text)?.[1] ?? null]).filter(([, v]) => v));
  if (/(?:ts|js)config[\w.-]*\.json$/.test(file)) { try { const o = JSON.parse(text.replace(/^[ \t]*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/,(\s*[}\]])/g, '$1')).compilerOptions ?? {}; return { strict: o.strict ?? null, module: o.module ?? null, target: o.target ?? null }; } catch { return {}; } }
  if (/\.md$/i.test(file)) return { title: clip(/^#[ \t]+(.+)$/m.exec(text)?.[1] ?? '', 120) };
  return {};
}
const conventionKind = (f) => (/eslint|biome|stylelint|ruff|flake8|pylint|rubocop|golangci/i.test(f) ? 'lint' : /prettier|rustfmt|clang-format/i.test(f) ? 'format' : /editorconfig|gitattributes/i.test(f) ? 'editor' : /config[\w.-]*\.json$/i.test(f) ? 'types' : 'guide');

/**
 * Each extractor owns its facts. `key` names what it would read: when the key and every fact's evidence are unchanged,
 * its facts are kept as they are. `run` gets the facts it owns that are still current, so it can keep them too.
 */
const EXTRACTORS = [
  { name: 'structure', key: (env) => env.hash('<listing>'), run(env) {
    const tops = new Map(); const ext = new Map();
    for (const f of env.files) { const t = f.includes('/') ? f.split('/')[0] : '.'; tops.set(t, (tops.get(t) ?? 0) + 1); const e = path.posix.extname(f).toLowerCase() || '(none)'; ext.set(e, (ext.get(e) ?? 0) + 1); }
    return [fact('structure', 'project', { files: env.files.length, folders: Object.fromEntries([...tops].sort()), extensions: Object.fromEntries([...ext].sort((a, b) => b[1] - a[1]).slice(0, 20)) }, ['<listing>'])];
  } },
  { name: 'modules', key: (env) => hashOf([moduleFolders(env.files), env.files.filter((f) => PACKAGE_FILE.test(f))]), run(env) {
    const pkgFiles = env.files.filter((f) => /(^|\/)package\.json$/.test(f)); const pkgs = new Map();
    for (const f of pkgFiles) { const p = env.json(f); if (typeof p?.name === 'string') pkgs.set(p.name, path.posix.dirname(f)); }
    return moduleFolders(env.files).slice(0, LIST_LIMIT).map((m) => {
      const own = env.under(m); const manifest = own.find((f) => PACKAGE_FILE.test(f) && path.posix.dirname(f) === m) ?? null; const p = manifest?.endsWith('package.json') ? env.json(manifest) : null;
      const needs = p ? Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.peerDependencies }).filter((n) => pkgs.has(n)).map((n) => pkgs.get(n)) : [];
      return fact('modules', m, { path: m, kind: manifest ? 'package' : 'folder', manifest, name: typeof p?.name === 'string' ? p.name : null, files: own.length, needs }, [`<listing:${m}>`, ...(manifest ? [manifest] : []), ...(p ? pkgFiles : [])]);
    });
  } },
  { name: 'stack', key: (env) => env.hash('<shape>'), run(env) {
    // Hashed before the detection reads them, so a change while it runs makes the fact stale instead of wrong.
    const manifests = env.files.filter((f) => STACK_FILE.test(f)).slice(0, LIST_LIMIT); for (const f of manifests) env.hash(f); env.hash('<shape>');
    const found = detectProject(env.root, env.ctx.git);
    return [fact('stack', 'project', { stack: found.stack, type: found.type }, ['<shape>', ...manifests])];
  } },
  { name: 'conventions', key: (env) => hashOf([env.files.filter((f) => CONVENTION.test(f)), env.files.includes('package.json')]), run(env) {
    const out = env.files.filter((f) => CONVENTION.test(f)).slice(0, LIST_LIMIT).map((f) => fact('conventions', f, { file: f, kind: conventionKind(f), settings: settingsOf(f, env.read(f) ?? '') }, [f]));
    const pkg = env.files.includes('package.json') ? env.json('package.json') : null;
    if (pkg) out.push(fact('conventions', 'package.json#modules', { file: 'package.json', kind: 'modules', settings: { type: pkg.type ?? 'commonjs', engines: pkg.engines ?? null } }, ['package.json']));
    return out;
  } },
  // Design facts name the manifest too: a newer approved version makes them stale even when their own file is unchanged.
  { name: 'architecture', key: designKey, run(env) {
    const v = chosen(env.manifest, 'architecture'); const out = [];
    const doc = v?.files.some((f) => f.path === 'ARCHITECTURE.md') ? art('architecture', v.v, 'ARCHITECTURE.md') : fs.existsSync(path.join(env.root, '.devpilot/docs/ARCHITECTURE.md')) ? '.devpilot/docs/ARCHITECTURE.md' : null;
    const info = v ? versionInfo(v) : { version: null, status: 'working copy' };
    for (const line of (doc ? env.read(doc) ?? '' : '').split(/\r?\n/)) {
      const m = /^\s*(?:[-*]\s*)?\**(AC-\d+)\**\s*[:.)-]\s*(.+)$/.exec(line); if (!m) continue;
      out.push(fact('architecture', m[1], { text: clip(m[2].trim(), 300), mentions: uniq(line.match(/\b(?:API|E|D|S|C|AC|ADR)-\d+\b/g) ?? []).filter((x) => x !== m[1]), ...info }, [doc, MANIFEST]));
    }
    for (const f of v?.files ?? []) { const a = /^adr\/(ADR-\d+)\.md$/.exec(f.path); if (!a) continue; const rel = art('architecture', v.v, f.path); out.push(fact('decisions', a[1], { title: clip(/^#[ \t]+(.+)$/m.exec(env.read(rel) ?? '')?.[1] ?? a[1], 200), source: 'adr', ...info }, [rel, MANIFEST])); }
    return out;
  } },
  { name: 'components', key: (env) => env.hash(MANIFEST), run(env) {
    const v = chosen(env.manifest, 'ui-design'); if (!v) return []; const out = []; const info = versionInfo(v);
    const sc = art('ui-design', v.v, 'screens.json'); const co = art('ui-design', v.v, 'components.json');
    for (const s of env.json(sc)?.screens ?? []) if (/^S-\d+$/.test(s?.id ?? '')) out.push(fact('components', s.id, { type: 'screen', title: clip(s.title ?? '', 200), route: s.route ?? null, components: Array.isArray(s.components) ? s.components : [], requirements: Array.isArray(s.requirements) ? s.requirements : [], ...info }, [sc, MANIFEST]));
    for (const c of env.json(co)?.components ?? []) if (/^C-\d+$/.test(c?.id ?? '')) out.push(fact('components', c.id, { type: 'component', name: clip(c.name ?? '', 200), variants: Array.isArray(c.variants) ? c.variants : [], ...info }, [co, MANIFEST]));
    return out;
  } },
  { name: 'models', key: (env) => env.hash(MANIFEST), run(env) {
    const v = chosen(env.manifest, 'data'); if (!v) return []; const rel = art('data', v.v, 'models.json'); const m = env.json(rel) ?? {}; const info = versionInfo(v); const names = (l) => (Array.isArray(l) ? l.map((f) => f?.name).filter((x) => typeof x === 'string') : []);
    return [
      ...(Array.isArray(m.entities) ? m.entities : []).filter((e) => /^E-\d+$/.test(e?.id ?? '')).map((e) => fact('models', e.id, { type: 'entity', name: clip(e.name ?? '', 200), fields: names(e.fields), relations: (e.relations ?? []).map((r) => r?.to).filter(Boolean), requirements: Array.isArray(e.requirements) ? e.requirements : [], ...info }, [rel, MANIFEST])),
      ...(Array.isArray(m.dtos) ? m.dtos : []).filter((x) => /^D-\d+$/.test(x?.id ?? '')).map((x) => fact('models', x.id, { type: 'dto', name: clip(x.name ?? '', 200), fields: names(x.fields), entities: Array.isArray(x.entities) ? x.entities : [], ...info }, [rel, MANIFEST])),
    ];
  } },
  { name: 'contracts', key: (env) => hashOf([env.hash(MANIFEST), env.files.filter((f) => CONTRACT_FILE.test(f))]), run(env) {
    const out = []; const v = chosen(env.manifest, 'api');
    if (v?.files.some((f) => f.path === 'api/openapi.json')) {
      const rel = art('api', v.v, 'api/openapi.json'); const doc = env.json(rel);
      for (const [p, ops] of Object.entries(doc?.paths ?? {})) for (const [method, op] of Object.entries(ops ?? {})) { const id = [op?.operationId, op?.['x-id']].find((x) => /^API-\d+$/.test(x ?? '')); if (id) out.push(fact('contracts', id, { method: method.toUpperCase(), path: p, summary: clip(op.summary ?? '', 200), ...versionInfo(v) }, [rel, MANIFEST])); }
    }
    for (const f of env.files.filter((x) => CONTRACT_FILE.test(x)).slice(0, LIST_LIMIT)) out.push(fact('contracts', f, { file: f, type: /\.proto$/i.test(f) ? 'protobuf' : /\.graphqls?$/i.test(f) ? 'graphql' : /asyncapi/i.test(f) ? 'asyncapi' : 'openapi' }, [f]));
    return out;
  } },
  { name: 'schemas', key: (env) => hashOf(env.files.filter((f) => SCHEMA_FILE.test(f))), run(env) {
    return env.files.filter((f) => SCHEMA_FILE.test(f)).slice(0, LIST_LIMIT).map((f) => fact('schemas', f, { file: f, type: /\.sql$/i.test(f) ? (/migrations?\//i.test(f) ? 'migration' : 'sql') : /\.prisma$/i.test(f) ? 'prisma' : /migrations?\//i.test(f) ? 'migration' : /\.json$/i.test(f) ? 'json-schema' : 'schema' }, [f]));
  } },
  { name: 'builds', key: (env) => hashOf([env.files.filter((f) => BUILD_FILE.some(([re]) => re.test(f))), env.files.filter((f) => /(^|\/)package\.json$/.test(f))]), run(env) {
    const out = [];
    for (const f of env.files) { const b = BUILD_FILE.find(([re]) => re.test(f)); if (b && out.length < LIST_LIMIT) out.push(fact('builds', f, { file: f, kind: b[1], deploy: b[2] }, [f])); }
    for (const f of env.files.filter((x) => /(^|\/)package\.json$/.test(x)).slice(0, 50)) {
      const scripts = Object.fromEntries(Object.entries(env.json(f)?.scripts ?? {}).filter(([k, v]) => BUILD_SCRIPT.test(k) && typeof v === 'string').map(([k, v]) => [k, clip(v, 200)]));
      if (Object.keys(scripts).length) out.push(fact('builds', `${f}#scripts`, { file: f, kind: 'scripts', deploy: Object.keys(scripts).some((k) => /^(?:deploy|release)/.test(k)), scripts }, [f]));
    }
    return out;
  } },
  // A unit's closure depends on the file list too (how imports resolve, which files a pattern names), so the list is evidence.
  { name: 'tests', key: (env) => hashOf([env.hash('<listing>'), env.hash(CONFIG)]), run(env, kept) {
    const config = env.ctx.config; const units = listUnits(config, env.files); let graph = null;
    const out = [fact('tests', 'configuration', { discover: config.tests.discover.map((d) => d.pattern), units: config.tests.units.map((u) => u.id), mappings: config.tests.mappings.length }, [CONFIG])];
    for (const u of units.slice(0, 2000)) {
      const prev = kept.get(`tests:${u.id}`); if (prev) { out.push(prev); continue; }
      if (!graph) { for (const f of env.files) env.hash(f); graph = new ImpactGraph(env.root, env.files, config.tests); }
      const whole = !u.file && (u.inputs ?? ['**']).includes('**');
      const c = whole ? { files: new Set(), uncertain: 'it runs on the whole project' } : graph.closure(u); const files = [...c.files].sort();
      const uncertain = c.uncertain ?? (files.length > CLOSURE_LIMIT ? `its closure has ${files.length} files` : null);
      out.push(fact('tests', u.id, { file: u.file ?? null, kind: u.kind ?? 'test', command: clip((u.command ?? []).join(' '), 300), uncertain, closure: uncertain ? [] : files }, [...TEST_EVIDENCE, ...(uncertain ? (u.file ? [u.file] : []) : files)]));
    }
    return out;
  } },
  { name: 'decisions', key: (env) => hashOf(Object.keys(env.state?.decisions ?? {}).sort()), run(env) {
    return Object.values(env.state?.decisions ?? {}).slice(0, LIST_LIMIT).map((q) => fact('decisions', q.id, { question: clip(q.question, 300), status: q.status, answer: q.answer ? clip(q.answer, 300) : null, source: 'decision register' }, [`state:decisions/${q.id}`]));
  } },
];

const dir = (root) => path.join(root, KNOWLEDGE_DIR);

// Stored form. Every path a fact names, with its hash, is listed once in `evidence`; a fact names its evidence by the
// position in that list. A test fact's closure is the rest of its evidence, so it is not written twice.
const sameList = (a, b, from) => a.length === b.length + from && b.every((x, i) => a[i + from] === x);
/** The model as written: facts refer to one shared list of evidence. Stamps let the next read skip unchanged files. */
function pack(head, facts, env) {
  // Facts share entry objects (kept ones those read with the model, new ones env.entry), so most are found by identity.
  const byKey = new Map(); const pos = new Map();
  for (const f of Object.values(facts)) for (const e of f.evidence) if (!pos.has(e)) { const k = `${e.path}\0${e.sha256}`; if (!byKey.has(k)) byKey.set(k, e); pos.set(e, k); }
  const keys = [...byKey.keys()].sort(); const index = new Map(keys.map((k, i) => [k, i])); for (const [e, k] of pos) pos.set(e, index.get(k));
  const evidence = keys.map((k) => { const e = byKey.get(k); const stamp = env.stampFor(e.path, e.sha256); return stamp ? { path: e.path, sha256: e.sha256, stamp } : { path: e.path, sha256: e.sha256 }; });
  const out = {};
  for (const f of Object.values(facts).sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const paths = f.evidence.map((e) => e.path); let { value } = f;
    if (f.kind === 'tests' && Array.isArray(value?.closure) && value.closure.length && TEST_EVIDENCE.every((p, i) => paths[i] === p) && sameList(paths, value.closure, TEST_EVIDENCE.length)) value = { ...value, closure: CLOSURE_REF };
    out[f.id] = { ...f, value, evidence: f.evidence.map((e) => pos.get(e)) };
  }
  return { ...head, evidence, facts: out };
}
/** One fact or evidence entry per line: small, and still readable and comparable as text. */
const modelText = (m) => {
  const block = (open, rows, close) => (rows.length ? `${open}\n${rows.join(',\n')}\n${close}` : `${open}${close}`);
  const lines = (o, open, close) => block(open, Array.isArray(o) ? o.map((x) => JSON.stringify(x)) : Object.entries(o).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`), close);
  return `{"schema":${m.schema},"version":${m.version},"builtAt":${JSON.stringify(m.builtAt)},"extractors":${JSON.stringify(m.extractors)},\n"evidence":${lines(m.evidence, '[', ']')},\n"facts":${lines(m.facts, '{', '}')}}\n`;
};

/** The stored model, checked against its schema. A model that cannot be read or is not valid is not used at all. */
function loadModel(root) {
  const file = path.join(dir(root), 'model.json'); if (!fs.existsSync(file)) return { model: null, damaged: null };
  let m; try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { model: null, damaged: `model.json is not valid JSON: ${clip(e.message, 160)}` }; }
  // The positions are checked here, not one by one by the schema: a test fact can name thousands.
  const positions = (f) => (Array.isArray(f?.evidence) && f.evidence.every((i) => Number.isInteger(i) && i >= 0) ? [] : f?.evidence);
  const shallow = m && typeof m === 'object' && m.facts && typeof m.facts === 'object' && !Array.isArray(m.facts) ? { ...m, facts: Object.fromEntries(Object.entries(m.facts).map(([k, f]) => [k, f && typeof f === 'object' ? { ...f, evidence: positions(f) } : f])) } : m;
  const errors = validate(loadSchema('knowledge'), shallow); if (errors.length) return { model: null, damaged: `model.json does not match its schema: ${clip(errors.slice(0, 3).join('; '), 300)}` };
  // Every fact holds the same objects of the evidence list, so each is checked once however many facts name it.
  const table = m.evidence.map((e) => ({ path: e.path, sha256: e.sha256 })); const facts = {};
  for (const [id, f] of Object.entries(m.facts)) {
    if (id !== f.id) return { model: null, damaged: `model.json lists ${clip(id, 80)} under another ID` };
    if (f.evidence.some((i) => i >= table.length)) return { model: null, damaged: `${clip(id, 80)} in model.json names evidence that is not listed` };
    const evidence = f.evidence.map((i) => table[i]); let { value } = f;
    if (value?.closure === CLOSURE_REF) value = { ...value, closure: evidence.slice(TEST_EVIDENCE.length).map((e) => e.path) };
    facts[id] = { ...f, value, evidence };
  }
  const known = new Map(m.evidence.filter((e) => e.stamp).map((e) => [e.path, e]));
  return { model: { ...m, evidence: table, facts }, known, damaged: null };
}
/** The entries of the evidence list that no longer hold. */
const changedEntries = (env, table) => new Set(table.filter((e) => env.changed(e)));
const changedOf = (f, bad) => f.evidence.filter((e) => bad.has(e)).map((e) => e.path);

/**
 * The knowledge as stored, with every fact checked against its evidence now. Writes nothing. `outdated` names extractors
 * whose inputs changed (for example a new file), so facts may be missing until the next refresh.
 */
export function readKnowledge(ctx, { state = ctx.state } = {}) {
  const { model, known, damaged } = loadModel(ctx.root);
  if (!model) return { version: 0, builtAt: null, facts: [], stale: [], outdated: EXTRACTORS.map((x) => x.name), missing: !damaged, damaged };
  const env = environment(ctx, state, known); const bad = changedEntries(env, model.evidence);
  const facts = Object.values(model.facts).map((f) => { const changed = changedOf(f, bad); return changed.length ? { ...f, status: 'stale', changed } : { ...f, status: 'current' }; });
  const outdated = EXTRACTORS.filter((x) => { try { return model.extractors[x.name]?.key !== x.key(env); } catch { return true; } }).map((x) => x.name);
  return { version: model.version, builtAt: model.builtAt, facts, stale: facts.filter((f) => f.status === 'stale').map((f) => f.id), outdated, missing: false, damaged: null };
}

/** Stored values are redacted like everything else DevPilot writes. A closure is a list of project paths, as the evidence is. */
const clean = (kind, value) => (kind === 'tests' && Array.isArray(value?.closure) ? { ...redactDeep({ ...value, closure: [] }), closure: value.closure } : redactDeep(value));

/** Earlier versions, newest first: at most KEEP, and only as many as fit in HISTORY_BYTES. The newest is always kept. */
function pruneHistory(base, names) {
  let total = 0;
  names.sort((a, b) => Number(b.slice(1, -5)) - Number(a.slice(1, -5))).forEach((n, i) => {
    const file = path.join(base, 'history', n); let size = 0; try { size = fs.statSync(file).size; } catch { return; }
    total += size; if (i >= KEEP || (i > 0 && total > HISTORY_BYTES)) fs.rmSync(file, { force: true });
  });
}

/**
 * Bring the knowledge up to date. Facts whose evidence is unchanged are kept; an extractor runs again only when one of its
 * facts is stale or its inputs changed. A changed result is stored as a new version. Returns what was done.
 */
export function refreshKnowledge(ctx, { state = ctx.state } = {}) {
  const base = dir(ctx.root); fs.mkdirSync(base, { recursive: true });
  return withLock(path.join(base, 'refresh.lock'), () => {
    // A damaged model is not used, and its history is kept: the numbering goes on after the highest version recorded.
    let names = []; try { names = fs.readdirSync(path.join(base, 'history')).filter((x) => /^v\d+\.json$/.test(x)); } catch { /* none yet */ }
    const { model: old, known, damaged } = loadModel(ctx.root); const prev = old ?? { schema: 1, version: Math.max(0, ...names.map((n) => Number(n.slice(1, -5)))), builtAt: null, extractors: {}, evidence: [], facts: {} };
    const env = environment(ctx, state, known); const at = nowIso(ctx.now?.() ?? Date.now());
    const fresh = new Map(); const stale = []; const bad = changedEntries(env, prev.evidence);
    for (const f of Object.values(prev.facts)) { const changed = changedOf(f, bad); if (changed.length) stale.push({ id: f.id, changed }); else fresh.set(f.id, f); }
    const staleOwners = new Set(stale.map((s) => prev.facts[s.id].owner));
    const facts = {}; const extractors = {}; const ran = []; const errors = []; let derived = 0; let reused = 0; let differs = false;
    for (const x of EXTRACTORS) {
      const mine = [...fresh.values()].filter((f) => f.owner === x.name); const before = prev.extractors[x.name];
      let key = null; try { key = x.key(env); } catch (e) { errors.push(`${x.name}: ${clip(redact(e.message), 200)}`); }
      if (key && before?.key === key && !before.error && !staleOwners.has(x.name)) { for (const f of mine) facts[f.id] = f; extractors[x.name] = before; reused += mine.length; continue; }
      ran.push(x.name); let list;
      try { list = x.run(env, new Map(mine.map((f) => [f.id, f]))); } catch (e) {
        // What it had and is still current stays. The extractor is tried again next time, and readers see it as outdated.
        errors.push(`${x.name}: ${clip(redact(e.message), 200)}`); for (const f of mine) facts[f.id] = f; extractors[x.name] = { key: '', ranAt: at, facts: mine.length, error: clip(redact(e.message), 300) }; continue;
      }
      for (const f of list) {
        if (f.owner === x.name && f.since) { facts[f.id] = f; reused++; continue; } // kept by the extractor itself
        const subject = redact(f.subject); const value = clean(f.kind, f.value);
        const id = `${f.kind}:${subject}`; const was = prev.facts[id]; const evidence = f.evidence.map((p) => env.entry(p)); const same = was && hashOf(was.value) === hashOf(value);
        facts[id] = { id, kind: f.kind, owner: x.name, subject, value, evidence, since: same ? was.since : prev.version + 1, derivedAt: at }; derived++;
        if (!same || was.evidence.length !== evidence.length || was.evidence.some((e, i) => e.path !== evidence[i].path || e.sha256 !== evidence[i].sha256)) differs = true;
      }
      extractors[x.name] = { key: key ?? '', ranAt: at, facts: list.length };
    }
    // Kept facts are the same objects as before, so only derived ones can differ; and a fact may have gone.
    const changed = !old || differs || Object.keys(prev.facts).some((id) => !facts[id]);
    const head = { schema: 1, version: changed ? prev.version + 1 : prev.version, builtAt: changed ? at : prev.builtAt ?? at, extractors };
    const stored = pack(head, facts, env);
    // Written again also when files became stamped since: the next reads then need not hash them.
    const stamped = (m) => m.evidence.filter((e) => e.stamp).length;
    if (changed || hashOf(extractors) !== hashOf(prev.extractors) || stamped(stored) > (known?.size ?? 0)) writeFileAtomic(path.join(base, 'model.json'), modelText(stored));
    if (changed) {
      writeFileAtomic(path.join(base, 'history', `v${stored.version}.json`), modelText(stored)); names = [...new Set([...names, `v${stored.version}.json`])];
      pruneHistory(base, names);
    }
    const removed = Object.keys(prev.facts).filter((id) => !facts[id]);
    return { version: stored.version, builtAt: stored.builtAt, changed, ran, derived, reused, stale, removed, errors, damaged, facts: Object.values(facts).map((f) => ({ ...f, status: 'current' })), outdated: errors.length ? ran.filter((n) => errors.some((e) => e.startsWith(`${n}:`))) : [] };
  }, { what: 'The knowledge model' });
}

/** Facts of one kind that are current. Stale facts are left out: they are never used as if they still held. */
export const currentFacts = (k, kind) => (k?.facts ?? []).filter((f) => f.status === 'current' && (!kind || f.kind === kind));

/** A short text for the command line. */
export function knowledgeText(k) {
  if (k.damaged) return `The knowledge model could not be used: ${k.damaged}. Run "devpilot knowledge refresh" to build it again.`;
  if (k.missing) return 'No knowledge has been recorded yet. Run "devpilot knowledge refresh".';
  const by = new Map(); for (const f of k.facts) { const x = by.get(f.kind) ?? { current: 0, stale: 0 }; x[f.status === 'stale' ? 'stale' : 'current']++; by.set(f.kind, x); }
  return [`Knowledge version ${k.version}, built ${k.builtAt ?? 'never'}${k.ran ? `. This refresh ran: ${k.ran.join(', ') || 'nothing'} (${k.derived} derived, ${k.reused} kept)` : ''}`,
    ...FACT_KINDS.filter((x) => by.has(x)).map((x) => `  ${x.padEnd(12)} ${by.get(x).current} current${by.get(x).stale ? `, ${by.get(x).stale} STALE` : ''}`),
    ...(k.stale?.length && !k.ran ? [`Stale (their evidence changed, so they are not used): ${k.stale.slice(0, 12).join(', ')}${k.stale.length > 12 ? ', ...' : ''}`] : []),
    ...(k.outdated?.length ? [`Inputs changed since the last refresh: ${k.outdated.join(', ')}`] : []),
    ...(k.errors?.length ? [`Problems: ${k.errors.join('; ')}`] : [])].join('\n');
}
