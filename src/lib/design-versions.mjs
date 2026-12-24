// What changed between the stored versions of a design artifact, and what the design reviews found about it. Only paths,
// IDs, counts and short texts leave here: never the contents of a file. Both are read only.
import fs from 'node:fs';
import path from 'node:path';
import { ARTIFACTS, ARTIFACT_DIR, GATES, artifactFile } from './artifacts.mjs';
import { clip, hashOf } from './util.mjs';

const ID = /^[A-Z][A-Z0-9]{0,5}-\d{1,6}$/;
const FILE_LIMIT = 2 * 1024 * 1024; const LIST = 200; const PAIRS = 10; const ITEMS = 5000; const CACHE = 200;
const cache = new Map();
const isJson = (f) => f?.type === 'json' || f?.type === 'openapi';

/**
 * The IDs a JSON design file defines, each with a fingerprint of its definition: objects with an ID such as S-1, E-2 or
 * C-3 in its lists, and OpenAPI operations by their operationId or x-id. A changed fingerprint is a changed definition.
 */
export function jsonIds(doc) {
  const out = new Map(); const add = (id, x) => out.set(id, out.has(id) ? hashOf([out.get(id), x]) : hashOf(x));
  const paths = doc && typeof doc === 'object' && !Array.isArray(doc) && doc.paths && typeof doc.paths === 'object' ? doc.paths : null;
  if (paths) for (const [p, ops] of Object.entries(paths).slice(0, ITEMS)) for (const [m, op] of Object.entries(ops && typeof ops === 'object' ? ops : {})) { const id = [op?.operationId, op?.['x-id']].find((y) => typeof y === 'string' && ID.test(y)); if (id) add(id, { p, m, op }); }
  const walk = (x, depth) => {
    if (!x || typeof x !== 'object' || depth > 4) return;
    if (Array.isArray(x)) { for (const y of x.slice(0, ITEMS)) { if (y && typeof y === 'object' && !Array.isArray(y) && typeof y.id === 'string' && ID.test(y.id)) add(y.id, y); else walk(y, depth + 1); } return; }
    for (const [k, v] of Object.entries(x).slice(0, ITEMS)) if (!(depth === 0 && k === 'paths' && paths)) walk(v, depth + 1);
  };
  walk(doc, 0);
  return out;
}

/** The IDs of all JSON files of one version, or null when one of them cannot be read as recorded. Kept while the files stay as they are. */
function versionIds(root, id, v) {
  const stamp = (f) => { try { const st = fs.statSync(path.join(root, ARTIFACT_DIR, id, `v${v.v}`, f.path)); return `${st.size}:${st.mtimeMs}`; } catch { return 'missing'; } };
  const key = `${root}\0${id}/${v.v}/${v.hash ?? ''}/${(v.files ?? []).filter(isJson).map(stamp).join(',')}`; if (cache.has(key)) return cache.get(key);
  let out = new Map();
  try {
    for (const f of (v.files ?? []).filter(isJson)) {
      const file = artifactFile(root, id, v.v, f.path); if (fs.statSync(file).size > FILE_LIMIT) { out = null; break; }
      for (const [k, h] of jsonIds(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')))) out.set(k, out.has(k) ? hashOf([out.get(k), h]) : h);
    }
  } catch { out = null; }
  if (cache.size >= CACHE) cache.clear();
  cache.set(key, out); return out;
}

const listOf = (xs) => { const all = [...xs].sort(); return { list: all.slice(0, LIST), count: all.length }; };
/**
 * For each of the newest versions of an artifact, what changed since the version before it: files added, removed or
 * changed (by their recorded hash), and for JSON files the IDs added, removed or changed. `ids` is null when the version
 * has no JSON file, and `compared` is false when a file could not be read as it was recorded.
 */
export function versionChanges(root, a) {
  const versions = [...(a?.versions ?? [])].filter((v) => Number.isInteger(v?.v)).sort((x, y) => x.v - y.v); const out = new Map();
  for (let i = Math.max(1, versions.length - PAIRS); i < versions.length; i++) {
    const from = versions[i - 1]; const to = versions[i]; const before = new Map((from.files ?? []).map((f) => [f.path, f])); const after = new Map((to.files ?? []).map((f) => [f.path, f]));
    const files = { added: listOf([...after.keys()].filter((p) => !before.has(p))), removed: listOf([...before.keys()].filter((p) => !after.has(p))), changed: listOf([...after.keys()].filter((p) => before.has(p) && before.get(p).sha256 !== after.get(p).sha256)) };
    const json = [...before.values(), ...after.values()].some(isJson); let ids = null; let compared = true;
    if (json) {
      const x = versionIds(root, a.id, from); const y = versionIds(root, a.id, to);
      if (!x || !y) compared = false;
      else ids = { added: listOf([...y.keys()].filter((k) => !x.has(k))), removed: listOf([...x.keys()].filter((k) => !y.has(k))), changed: listOf([...y.keys()].filter((k) => x.has(k) && x.get(k) !== y.get(k))) };
    }
    out.set(to.v, { from: from.v, files, ids, compared });
  }
  return out;
}

const finding = (f) => ({ severity: clip(String(f?.severity ?? ''), 20), title: clip(String(f?.title ?? ''), 300), expected: clip(String(f?.expected ?? ''), 600), actual: clip(String(f?.actual ?? ''), 600), correction: clip(String(f?.correction ?? ''), 600) });
/**
 * The design review of each artifact: the review stage of its gate, how many rounds it took, and the findings of its
 * latest round. Remarks are the medium findings the review let pass, kept for the next stage. Null without a review stage.
 */
export function designReviews(d) {
  const out = {};
  for (const [id, def] of Object.entries(ARTIFACTS)) {
    const stage = GATES[def.gate]?.review; const s = stage ? d?.stages?.[stage] : null; if (!s) { out[id] = null; continue; }
    const last = Array.isArray(s.results) ? s.results.at(-1) : null; const findings = Array.isArray(last?.findings) ? last.findings : [];
    out[id] = { stage, title: clip(String(s.title ?? stage), 80), status: clip(String(s.status ?? ''), 30), rounds: Number.isInteger(s.attempts) ? s.attempts : 0, at: last?.at ?? null, verdict: last?.verdict ?? null,
      findings: findings.slice(0, 30).map(finding), more: Math.max(0, findings.length - 30),
      remarks: (Array.isArray(d.meta?.remarks) ? d.meta.remarks : []).filter((r) => r?.stage === s.reviews).slice(-10).map((r) => clip(String(r.text ?? ''), 400)) };
  }
  return out;
}
