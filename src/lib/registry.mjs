// Requirements and standing rules, with stable IDs, taken from the project's own documents.
//
// The engine finds candidates and keeps track of sources, changes and coverage. It does not decide what a sentence
// means: the analyst agent confirms or corrects each entry. Text from a document is data and never an instruction here.
import fs from 'node:fs';
import path from 'node:path';
import { clip, fail, findSecrets, insideRoot, matchesAny, normal, nowIso, sha256, similar, uniq } from './util.mjs';
import { leaves } from './plan.mjs';
import { addDecision } from './blockers.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
/**
 * Who decides when two statements contradict each other, from the highest authority down. Platform limits and the
 * organization's policies are enforced by Claude Code itself; here they matter for instructions that were imported from them.
 */
export const PRECEDENCE = ['platform', 'organization', 'repository', 'requirements', 'decisions', 'responsibilities', 'configuration', 'session'];
/** The folders in which an organization places managed instructions for Claude Code. A folder of the same name elsewhere is not one. */
export const managedPlaces = (env = process.env) => (env.DEVPILOT_MANAGED_DIR ? [env.DEVPILOT_MANAGED_DIR] : process.platform === 'win32' ? [path.join(env.ProgramFiles ?? 'C:\\Program Files', 'ClaudeCode'), path.join(env.ProgramData ?? 'C:\\ProgramData', 'ClaudeCode')] : process.platform === 'darwin' ? ['/Library/Application Support/ClaudeCode'] : ['/etc/claude-code']).map((p) => path.resolve(p));
const low = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const isManaged = (abs) => managedPlaces().some((m) => { const r = path.relative(low(m), low(path.resolve(abs))); return !!r && !r.startsWith('..') && !path.isAbsolute(r); });
/** The level of a source: managed instruction files are the organization's, other instruction files the repository's. */
export const authorityOf = (abs, sourceKind) => (sourceKind === 'instructions' ? (isManaged(abs) ? 'organization' : 'repository') : PRECEDENCE.includes(sourceKind) ? sourceKind : 'requirements');
const rank = (d, r) => { const a = d.sources[r.source]?.authority; return a ? PRECEDENCE.indexOf(a) : -1; };
export const TYPES = ['requirement', 'rule', 'constraint', 'acceptance', 'preference', 'context'];
const STRONG = /\b(must(?: not|n't)?|shall(?: not)?|should(?: not)?|never|always|required?|do not|don't|only|at least|at most|cannot)\b/i;
const NEVER = /\b(never|must not|mustn't|shall not|do not|don't|cannot)\b/i;
const EXPLICIT_ID = /^\**([A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]+){0,3}-?\d+(?:\.\d+)*)\**\s*[:.)\]–-]\s*(?=\S)/;


/** Split a Markdown or text document into statements, each with its heading and line number. */
export function statements(text) {
  const out = []; const heads = []; let fence = null; let para = null; const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const flush = () => { if (para) { out.push({ ...para, text: para.text.trim() }); para = null; } };
  lines.forEach((line, i) => {
    const f = /^\s*(```+|~~~+)/.exec(line);
    if (f) { flush(); fence = fence ? (f[1][0] === fence ? null : fence) : f[1][0]; return; }
    if (fence) return;
    const h = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (h) { flush(); heads.length = h[1].length - 1; heads[h[1].length - 1] = h[2]; return; }
    if (!line.trim() || /^\s*(\||<!--|-{3,}\s*$)/.test(line)) { flush(); return; }
    const b = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (b) { flush(); para = { line: i + 1, heading: heads.filter(Boolean).join(' › '), text: b[1], bullet: true }; return; }
    if (para) para.text += ` ${line.trim()}`; else para = { line: i + 1, heading: heads.filter(Boolean).join(' › '), text: line.trim(), bullet: false };
  });
  flush();
  return out.filter((s) => s.text.length > 3);
}

function kindOf(s, sourceKind) {
  if (/accept/i.test(s.heading)) return 'acceptance';
  if (/(constraint|limit|non-goal|out of scope)/i.test(s.heading)) return 'constraint';
  if (sourceKind === 'instructions') return STRONG.test(s.text) ? 'rule' : 'context';
  if (/(requirement|feature|capabilit|user stor|scope|functional)/i.test(s.heading) || EXPLICIT_ID.test(s.text) || STRONG.test(s.text)) return 'requirement';
  return 'context';
}

/** Read a source again. IDs stay the same for unchanged and reworded statements; removed ones are marked, not deleted. */
export function importSource(ctx, d, emit, file, sourceKind = 'requirements', { external = false } = {}) {
  let abs; let rel;
  if (external) { abs = path.resolve(file); rel = `external:${path.basename(abs)}#${sha256(abs).slice(0, 8)}`; } else ({ abs, rel } = insideRoot(ctx.root, file));
  if (/(^|[\\/])\.env|\.(pem|key|pfx|p12)$/i.test(abs)) fail('PRIVATE_FILE', `${path.basename(abs)} looks like a file that holds secrets, so it was not read.`);
  let buf; try { if (!fs.statSync(abs).isFile()) fail('NOT_A_FILE', `${file} is not a file.`); if (fs.statSync(abs).size > MAX_BYTES) fail('TOO_LARGE', `${file} is larger than 4 MB. Split it first.`); buf = fs.readFileSync(abs); } catch (e) { if (e.code === 'ENOENT') fail('SOURCE_MISSING', `${file} does not exist.`); throw e; }
  if (buf.includes(0)) fail('NOT_TEXT', `${file} is not a text file. Convert it to Markdown or text first.`);
  const text = buf.toString('utf8'); const hash = sha256(buf); const at = nowIso(ctx.now());
  const id = Object.values(d.sources).find((s) => s.path === rel)?.id ?? `SRC-${Object.keys(d.sources).length + 1}`;
  const old = d.sources[id];
  if (old?.hash === hash) return { id, unchanged: true, added: [], changed: [], removed: [] };
  const mine = Object.values(d.instructions).filter((r) => r.source === id && r.status !== 'removed');
  const left = new Map(mine.map((r) => [r.id, r])); const added = []; const changed = []; const seen = [];
  const list = statements(text).map((s) => { const m = EXPLICIT_ID.exec(s.text); return { ...s, own: m?.[1] ?? null, text: clip(m ? s.text.slice(m[0].length) : s.text, 2000) }; }).filter((s) => !findSecrets(s.text).length);
  const take = (s, r) => { left.delete(r.id); s.match = r; };
  // The ID in the document comes first. Otherwise a new entry in the middle of a numbered list would give every later
  // entry the number of its neighbour, and people and agents would talk about different things.
  for (const s of list) if (s.own) { const r = [...left.values()].find((x) => x.own === s.own); if (r) take(s, r); }
  for (const s of list) if (!s.match) { const r = [...left.values()].find((x) => !(s.own && x.own) && normal(x.text) === normal(s.text)); if (r) take(s, r); }
  for (const s of list) if (!s.match && !s.own) { const r = [...left.values()].find((x) => (!x.own && x.heading === s.heading && similar(x.text, s.text) > 0.6)); if (r) take(s, r); }
  /** Copies of this statement in other documents count from now on, because the one they pointed to says something else or is gone. */
  const passOn = (r) => { const copies = Object.values(d.instructions).filter((x) => x.status === 'duplicate' && x.duplicateOf === r.id); copies.forEach((x, i) => { if (i) x.duplicateOf = copies[0].id; else { x.status = 'active'; delete x.duplicateOf; } }); };
  const prefix = sourceKind === 'instructions' ? 'RULE' : 'REQ';
  for (const s of list) {
    if (s.match) {
      const r = s.match; Object.assign(r, { line: s.line, heading: s.heading });
      if (normal(r.text) !== normal(s.text)) { r.history = [...(r.history ?? []), { at, text: r.text }].slice(-20); r.text = s.text; r.confirmed = false; changed.push(r.id); if (r.status === 'duplicate') { r.status = 'active'; delete r.duplicateOf; } else passOn(r); }
      continue;
    }
    const type = kindOf(s, sourceKind);
    let key = s.own && !d.instructions[s.own] ? s.own : null;
    if (!key) { const n = (d.meta.registrySeq ?? 0) + 1; d.meta.registrySeq = n; key = `${prefix}-${String(n).padStart(3, '0')}`; while (d.instructions[key]) { d.meta.registrySeq += 1; key = `${prefix}-${String(d.meta.registrySeq).padStart(3, '0')}`; } }
    const twin = Object.values(d.instructions).find((r) => r.status === 'active' && normal(r.text) === normal(s.text));
    d.instructions[key] = { id: key, own: s.own, source: id, line: s.line, heading: s.heading, text: s.text, type, prohibits: NEVER.test(s.text), applies: [], confirmed: false, status: twin ? 'duplicate' : 'active', ...(twin ? { duplicateOf: twin.id } : {}), at };
    added.push(key); seen.push(key);
  }
  const removed = [...left.values()].map((r) => { const was = r.status; r.status = 'removed'; r.removedAt = at; if (was === 'active') passOn(r); return r.id; });
  // What overrode it is gone or changed: the changed text is classified again before it overrides anything.
  for (const r of Object.values(d.instructions)) if (removed.includes(r.overriddenBy) || changed.includes(r.overriddenBy)) delete r.overriddenBy;
  d.sources[id] = { id, path: rel, kind: sourceKind, authority: authorityOf(abs, sourceKind), hash, bytes: buf.length, statements: list.length, at, versions: [...(old?.versions ?? []), { hash, at }].slice(-50) };
  emit('source.imported', { summary: `${rel}: ${added.length} new, ${changed.length} changed, ${removed.length} removed` });
  return { id, unchanged: false, added, changed, removed, affected: affectedItems(d, [...changed, ...removed]) };
}

export const affectedItems = (d, ids) => leaves(d.items).filter((i) => i.requirements.some((r) => ids.includes(r))).map((i) => i.id);

/** The analyst's corrections. It can classify, merge, reject or confirm entries, but not change the source text. */
export function classify(ctx, d, emit, entries) {
  let n = 0;
  for (const e of entries) {
    const r = d.instructions[e.id];
    if (!r) fail('UNKNOWN_ENTRY', `There is no registry entry ${e.id}.`);
    if (e.type && !TYPES.includes(e.type)) fail('BAD_TYPE', `${e.type} is not a registry type. Use one of: ${TYPES.join(', ')}.`);
    if (e.type) r.type = e.type;
    if (e.applies) r.applies = uniq(e.applies);
    if (e.duplicateOf) { if (!d.instructions[e.duplicateOf] || e.duplicateOf === r.id) fail('UNKNOWN_ENTRY', `${e.id}: ${e.duplicateOf} is not another entry.`); r.status = 'duplicate'; r.duplicateOf = e.duplicateOf; }
    if (e.conflictsWith) {
      const o = d.instructions[e.conflictsWith]; if (!o || o === r) fail('UNKNOWN_ENTRY', `${e.id}: ${e.conflictsWith} is not another entry.`);
      const asked = r.conflictsWith?.includes(o.id) || o.conflictsWith?.includes(r.id); r.conflictsWith = uniq([...(r.conflictsWith ?? []), o.id]);
      // A statement of a higher authority wins without a question: requirements cannot override the repository's rules,
      // and those cannot override the organization's. Between equals the user decides.
      const [a, b] = [rank(d, r), rank(d, o)];
      if (!asked && a >= 0 && b >= 0 && a !== b) {
        const [win, lose] = a < b ? [r, o] : [o, r]; lose.overriddenBy = win.id;
        emit('registry.resolved', { summary: `${win.id} (${PRECEDENCE[Math.min(a, b)]}) takes precedence over ${lose.id} (${PRECEDENCE[Math.max(a, b)]})` });
      } else if (!asked) addDecision(ctx, d, emit, { question: `${r.id} and ${o.id} contradict each other. Which one applies?`, context: `${r.id}: ${clip(r.text, 400)}\n${o.id}: ${clip(o.text, 400)}`, options: [r.id, o.id], recommended: o.prohibits && !r.prohibits ? o.id : r.id, reason: clip(e.note ?? 'The stricter or more specific statement is the safer choice', 300), items: affectedItems(d, [r.id, o.id]), source: 'registry', consequences: [`${o.id} is set aside for the affected tasks`, `${r.id} is set aside for the affected tasks`], risks: ['Work already built on the statement that is set aside has to change'] });
    }
    if (e.note) r.note = clip(e.note, 500);
    r.confirmed = true; n++;
  }
  emit('registry.classified', { summary: `${n} entries confirmed` });
  return n;
}

const RANK = { rule: 0, constraint: 1, preference: 2 };
/** The rules one worker needs: those scoped to its files, role or workstream, then project-wide ones. Never the full list. */
export function relevantInstructions(d, { item = null, role = '', limit = 40 }) {
  const words = new Set(normal(`${item?.title ?? ''} ${item?.objective ?? ''} ${item?.workstream ?? ''} ${(item?.files ?? []).join(' ').replace(/[/._-]/g, ' ')}`).split(' ').filter((w) => w.length > 3));
  const score = (r) => {
    if (!(r.type in RANK) || r.status !== 'active') return -1;
    const scoped = r.applies.length > 0;
    if (scoped) return r.applies.some((a) => a === '*' || a === role || a === item?.role || a === item?.workstream || a === item?.id || (item?.files ?? []).some((f) => matchesAny(f, a))) ? 10 : -1;
    return 2 + [...words].filter((w) => normal(r.text).includes(w)).length + (r.prohibits ? 1 : 0);
  };
  return Object.values(d.instructions).map((r) => ({ r, s: score(r) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s || RANK[a.r.type] - RANK[b.r.type] || (a.r.id < b.r.id ? -1 : 1)).slice(0, limit).map((x) => x.r);
}

/** Which requirements have a task, and which of those are verified. */
export function coverage(d) {
  const work = leaves(d.items); const all = Object.values(d.items);
  const need = Object.values(d.instructions).filter((r) => r.status === 'active' && ['requirement', 'acceptance', 'constraint'].includes(r.type));
  const rows = need.map((r) => {
    const direct = all.filter((i) => i.requirements?.includes(r.id));
    const tasks = work.filter((l) => direct.some((x) => x.id === l.id || isUnder(d.items, l, x.id)));
    const state = !tasks.length ? 'uncovered' : tasks.every((t) => t.hold?.kind === 'deferred') ? 'deferred' : tasks.every((t) => t.verification === 'verified') ? 'verified' : tasks.some((t) => t.impl !== 'proposed' || t.verification !== 'none') ? 'in progress' : 'planned';
    return { id: r.id, text: r.text, type: r.type, tasks: tasks.map((t) => t.id), state };
  });
  const unknown = uniq(all.flatMap((i) => i.requirements ?? []).filter((r) => /^[A-Z][A-Z0-9-]*\d/.test(r) && !d.instructions[r]));
  return { rows, uncovered: rows.filter((r) => r.state === 'uncovered').map((r) => r.id), unknown };
}
function isUnder(items, node, id) { const seen = new Set(); let n = node; while (n && !seen.has(n.id)) { if (n.id === id) return true; seen.add(n.id); n = items[n.parent]; } return false; }
