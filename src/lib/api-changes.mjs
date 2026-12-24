// Breaking changes between two versions of the API contract (an OpenAPI document), and the typed approval each set of
// them needs. A breaking change is one an existing consumer can notice: a removed path or operation, a new required
// parameter or request field, a removed or retyped response field, a narrowed enum, or changed authentication.
//
// An approval names the SHA-256 of both documents. It counts only when the user typed it, and only for exactly those two
// versions: any other change to either one asks again. Until then delivery is held and "release prepared" is not reached.
import fs from 'node:fs';
import path from 'node:path';
import { requestApproval } from './approvals.mjs';
import { addBlocker, openBlockers } from './blockers.mjs';
import { artifactFile, currentVersion, readManifest } from './artifacts.mjs';
import { routeShape } from './contract.mjs';
import { canonical, clip, fail, hashOf, nowIso, sha256, uniq } from './util.mjs';

export const BREAKING_KIND = 'breaking-api-change';
/** Only a typed message counts: a dialog is put together by an agent. */
export const BREAKING_SOURCES = new Set(['user-prompt']);
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const MAX_NODES = 50_000; const MAX_DEPTH = 12; const MAX_CHANGES = 500;
const FILE = 'api/openapi.json';

// ---- versions --------------------------------------------------------------------------------------------------------

const apiFile = (v) => v?.files?.find((f) => f.path === FILE) ?? null;
const wasApproved = (v) => v.status === 'approved' || (v.status === 'superseded' && !!v.approval);
/** The newest approved API contract, the one approved before it, and a newer version that is not approved yet. */
export function contractVersions(root) {
  const m = readManifest(root); const list = (m.artifacts.api?.versions ?? []).filter(apiFile); const back = [...list].reverse();
  const approved = back.find((v) => v.status === 'approved') ?? null;
  const previous = approved ? back.find((v) => v.v < approved.v && wasApproved(v)) ?? null : null;
  const cur = currentVersion(m, 'api');
  return { approved, previous, pending: cur && apiFile(cur) && cur.v > (approved?.v ?? 0) ? cur : null };
}
const parse = (text) => JSON.parse(String(text).replace(/^\uFEFF/, ''));
/** One recorded version: { doc, hash, source, version } or { reason }. The file must still have its recorded hash. */
export function loadVersion(root, v) {
  try { return { doc: parse(fs.readFileSync(artifactFile(root, 'api', v.v, FILE), 'utf8')), hash: apiFile(v).sha256, source: `${FILE} of API contracts version ${v.v}`, version: v.v }; } catch (e) { return { reason: `Version ${v.v} of the API contract could not be read: ${clip(e.message, 200)}` }; }
}
/** Any OpenAPI JSON file, for example a proposed new version: { doc, hash, source } or { reason }. */
export function loadFile(file, label = file) {
  try { const bytes = fs.readFileSync(file); return { doc: parse(bytes.toString('utf8')), hash: sha256(bytes), source: label, version: null }; } catch (e) { return { reason: `${label} could not be read as JSON: ${clip(e.message, 200)}` }; }
}
/** The working copy that the architecture stage writes, when it differs from the newest approved version. */
export const workingCopy = (root) => { const p = path.join(root, '.devpilot', 'docs', FILE); return fs.existsSync(p) ? loadFile(p, `.devpilot/docs/${FILE} (working copy)`) : null; };

// ---- comparison ------------------------------------------------------------------------------------------------------

const unescape = (k) => k.replace(/~1/g, '/').replace(/~0/g, '~');
function resolver(doc) {
  return (x) => {
    let n = x;
    for (let i = 0; i < 20 && n && typeof n === 'object' && typeof n.$ref === 'string'; i++) { if (!n.$ref.startsWith('#/')) return { $unresolved: n.$ref }; n = n.$ref.slice(2).split('/').reduce((o, k) => (o && typeof o === 'object' ? o[unescape(k)] : undefined), doc); }
    return n && typeof n === 'object' ? n : {};
  };
}
/** allOf parts are merged, so their properties and required lists count as one schema. */
function flat(s, res) {
  if (!Array.isArray(s.allOf)) return s;
  const out = { ...s, properties: { ...(s.properties ?? {}) }, required: [...(s.required ?? [])] }; delete out.allOf;
  for (const p of s.allOf.slice(0, 50)) { const r = res(p); Object.assign(out.properties, r.properties ?? {}); out.required.push(...(Array.isArray(r.required) ? r.required : [])); if (!out.type && r.type) out.type = r.type; if (!out.enum && r.enum) out.enum = r.enum; if (!out.items && r.items) out.items = r.items; }
  return out;
}
const typeOf = (s) => { const t = Array.isArray(s.type) ? s.type.filter((x) => x !== 'null').sort().join('|') : s.type; return t || (s.properties ? 'object' : s.items ? 'array' : null); };
/** A wider type in a request, or a narrower one in a response, does not break a consumer. */
const compatible = (a, b, side) => a === b || (side === 'request' ? a === 'integer' && b === 'number' : a === 'number' && b === 'integer');
const ops = (doc) => {
  const out = new Map();
  for (const [p, item] of Object.entries(doc?.paths ?? {})) for (const m of METHODS) if (item?.[m] && typeof item[m] === 'object') out.set(`${m.toUpperCase()} ${routeShape(p)}`, { method: m.toUpperCase(), path: p, op: item[m], item });
  return out;
};
const params = (o, res) => { const m = new Map(); for (const p of [...(Array.isArray(o.item.parameters) ? o.item.parameters : []), ...(Array.isArray(o.op.parameters) ? o.op.parameters : [])]) { const r = res(p); if (r?.name && r.in) m.set(`${r.in}:${r.name}`, r); } return m; };
const securityOf = (doc, op) => { const req = Array.isArray(op.security) ? op.security : Array.isArray(doc?.security) ? doc.security : []; return req.map((r) => Object.entries(r ?? {}).map(([k, v]) => `${k}${Array.isArray(v) && v.length ? `[${[...v].sort().join(',')}]` : ''}`).sort().join('+') || 'none').sort(); };
const authText = (list) => (!list.length || list.every((x) => x === 'none') ? 'no authentication' : list.join(' or '));
const media = (content) => Object.keys(content && typeof content === 'object' ? content : {});

/**
 * Compare two OpenAPI documents. `before` and `after` are { doc, hash, source }. Returns { checked, breaking, info,
 * partial } where each change is { key, code, method, path, where, text }. A comparison that ran out of its budget says
 * so in `partial`; what it found up to then is still listed.
 */
export function compareContracts(before, after) {
  const A = before.doc; const B = after.doc;
  if (!A || typeof A.paths !== 'object' || !B || typeof B.paths !== 'object') return { checked: false, reason: 'Both documents need "paths"', breaking: [], info: [] };
  const ra = resolver(A); const rb = resolver(B); const breaking = []; const info = []; const st = { nodes: 0, partial: null, oneOf: 0 };
  const add = (list, code, o, where, text) => { if (breaking.length + info.length >= MAX_CHANGES) { st.partial ??= `more than ${MAX_CHANGES} changes; the rest were not listed`; return; } list.push({ key: `${code}:${o.method} ${o.path}${where ? `:${where}` : ''}`, code, method: o.method, path: o.path, where, text: clip(`${o.method} ${o.path}: ${text}`, 400) }); };

  // A pair of named schemas is compared once for each operation and side, so recursive schemas stay linear.
  const done = new Set();
  function schema(a0, b0, side, o, where, depth) {
    if (typeof a0?.$ref === 'string' && typeof b0?.$ref === 'string') { const k = `${o.method} ${o.path}|${side}|${a0.$ref}|${b0.$ref}`; if (done.has(k)) return; done.add(k); }
    if (++st.nodes > MAX_NODES) { st.partial ??= `the documents are larger than ${MAX_NODES} schema nodes`; return; }
    if (depth > MAX_DEPTH) return;
    const a = flat(ra(a0), ra); const b = flat(rb(b0), rb);
    if (a.$unresolved || b.$unresolved) { add(info, 'not-compared', o, where, `the schema refers to ${a.$unresolved ?? b.$unresolved}, outside the document, so it was not compared`); return; }
    if (a.oneOf || a.anyOf || b.oneOf || b.anyOf) { st.oneOf += 1; add(info, 'not-compared', o, where, 'oneOf or anyOf schemas are not compared'); return; }
    const ta = typeOf(a); const tb = typeOf(b); const name = where || 'the body';
    if (ta && tb && !compatible(ta, tb, side)) { add(breaking, 'retyped', o, where, `${side === 'request' ? 'request' : 'response'} field ${name} changed type from ${ta} to ${tb}`); return; }
    if (Array.isArray(a.enum) || Array.isArray(b.enum)) {
      const ea = Array.isArray(a.enum) ? a.enum.map((x) => canonical(x)) : null; const eb = Array.isArray(b.enum) ? b.enum.map((x) => canonical(x)) : null;
      if (side === 'request' && eb && (!ea || ea.some((x) => !eb.includes(x)))) add(breaking, 'narrowed-enum', o, where, `${name} no longer accepts ${ea ? ea.filter((x) => !eb.includes(x)).slice(0, 8).join(', ') : 'every value it accepted'}`);
      if (side === 'response' && ea && (!eb || eb.some((x) => !ea.includes(x)))) add(info, 'widened-enum', o, where, `${name} may now return ${eb ? eb.filter((x) => !ea.includes(x)).slice(0, 8).join(', ') : 'any value'}`);
    }
    const pa = a.properties && typeof a.properties === 'object' ? a.properties : {}; const pb = b.properties && typeof b.properties === 'object' ? b.properties : {};
    const qa = new Set(Array.isArray(a.required) ? a.required : []); const qb = new Set(Array.isArray(b.required) ? b.required : []);
    const at = (k) => (where ? `${where}.${k}` : k);
    if (side === 'request') { for (const k of qb) if (!qa.has(k)) add(breaking, 'new-required-field', o, at(k), `request field ${at(k)} is ${Object.hasOwn(pa, k) ? 'now required' : 'new and required'}`); }
    else for (const k of Object.keys(pa)) { if (!Object.hasOwn(pb, k)) add(breaking, 'removed-field', o, at(k), `response field ${at(k)} was removed`); else if (qa.has(k) && !qb.has(k)) add(breaking, 'optional-response-field', o, at(k), `response field ${at(k)} is no longer always present`); }
    for (const k of Object.keys(pa)) if (Object.hasOwn(pb, k)) schema(pa[k], pb[k], side, o, at(k), depth + 1);
    if (a.items && b.items) schema(a.items, b.items, side, o, `${where || 'body'}[]`, depth + 1);
  }
  function content(ca, cb, side, o, where) {
    const ma = media(ca); const mb = media(cb);
    for (const k of ma) { if (!mb.includes(k)) { add(breaking, 'removed-media-type', o, where, `${where} no longer accepts or returns ${k}`); continue; } schema(ca[k]?.schema ?? {}, cb[k]?.schema ?? {}, side, o, '', 0); }
  }

  const oa = ops(A); const ob = ops(B); const shapesB = new Set([...ob.values()].map((o) => routeShape(o.path)));
  for (const [k, o] of oa) {
    const n = ob.get(k);
    if (!n) { add(breaking, shapesB.has(routeShape(o.path)) ? 'removed-operation' : 'removed-path', o, '', shapesB.has(routeShape(o.path)) ? 'the operation was removed' : 'the path was removed'); continue; }
    const xa = params(o, ra); const xb = params(n, rb);
    // Path parameters come with the path, which matched by its shape: a renamed one is not new.
    for (const [pk, p] of xb) { const was = xa.get(pk); if (p.in !== 'path' && p.required === true && was?.required !== true) add(breaking, 'new-required-parameter', o, `${p.in} ${p.name}`, `${p.in} parameter ${p.name} is ${was ? 'now required' : 'new and required'}`); if (was) schema(was.schema ?? {}, p.schema ?? {}, 'request', o, `${p.in} parameter ${p.name}`, 0); }
    const ba = ra(o.op.requestBody ?? {}); const bb = rb(n.op.requestBody ?? {});
    if (bb.required === true && ba.required !== true) add(breaking, 'new-required-field', o, 'request body', o.op.requestBody ? 'the request body is now required' : 'a required request body was added');
    if (o.op.requestBody && n.op.requestBody) content(ba.content, bb.content, 'request', o, 'the request body');
    const sa = o.op.responses && typeof o.op.responses === 'object' ? o.op.responses : {}; const sb = n.op.responses && typeof n.op.responses === 'object' ? n.op.responses : {};
    for (const code of Object.keys(sa)) {
      if (!/^(?:2\d\d|2XX)$/i.test(code)) continue;
      if (!Object.hasOwn(sb, code)) { add(breaking, 'removed-response', o, `response ${code}`, `the ${code} response was removed`); continue; }
      content(ra(sa[code]).content, rb(sb[code]).content, 'response', o, `the ${code} response`);
    }
    const aa = securityOf(A, o.op); const ab = securityOf(B, n.op);
    if (canonical(aa) !== canonical(ab)) add(breaking, 'changed-auth', o, 'security', `authentication changed from ${authText(aa)} to ${authText(ab)}`);
    else {
      const names = uniq(ab.flatMap((x) => x.split('+')).map((x) => x.replace(/\[.*$/, '')).filter((x) => x !== 'none'));
      for (const s of names) { const da = A.components?.securitySchemes?.[s]; const db = B.components?.securitySchemes?.[s]; if (canonical(ra(da ?? {})) !== canonical(rb(db ?? {}))) add(breaking, 'changed-auth', o, `scheme ${s}`, `the security scheme ${s} changed`); }
    }
  }
  for (const [k, o] of ob) if (!oa.has(k)) add(info, 'added-operation', o, '', 'a new operation');
  const by = (x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0);
  return { checked: true, from: meta(before), to: meta(after), breaking: dedupe(breaking).sort(by), info: dedupe(info).sort(by), partial: st.partial };
}
const meta = (x) => ({ hash: x.hash ?? null, source: x.source ?? null, version: x.version ?? null });
const dedupe = (list) => { const seen = new Set(); return list.filter((c) => !seen.has(c.key) && seen.add(c.key)); };

// ---- approvals -------------------------------------------------------------------------------------------------------

export const breakingBinding = (from, to) => hashOf({ kind: BREAKING_KIND, from, to });
/** The typed approval of the breaking changes from one exact document to another, or null. */
export function breakingApproval(d, from, to) {
  return Object.values(d.approvals ?? {}).filter((a) => a.kind === BREAKING_KIND && a.status === 'approved' && BREAKING_SOURCES.has(a.evidence?.source) && a.items?.from?.hash === from && a.items?.to?.hash === to && a.binding === breakingBinding(from, to)).at(-1) ?? null;
}
/** Ask the user to approve the breaking changes of one comparison. What they turned down for the same pair is not asked again. */
export function requestBreakingApproval(ctx, d, emit, r) {
  if (!r?.checked || !r.breaking.length) fail('NOT_BREAKING', 'There is no breaking change to approve.');
  const binding = breakingBinding(r.from.hash, r.to.hash);
  const no = Object.values(d.approvals).filter((a) => a.kind === BREAKING_KIND && a.binding === binding).at(-1); if (no?.status === 'rejected') return no;
  return requestApproval(ctx, d, emit, {
    kind: BREAKING_KIND, title: `Approve ${r.breaking.length} breaking API change(s) from ${r.from.source} to ${r.to.source}`, binding,
    items: { from: r.from, to: r.to, changes: r.breaking.slice(0, 40).map((c) => c.text) },
    details: [`From ${r.from.source} (SHA-256 ${String(r.from.hash).slice(0, 12)})`, `To ${r.to.source} (SHA-256 ${String(r.to.hash).slice(0, 12)})`, ...r.breaking.slice(0, 12).map((c) => c.text), ...(r.breaking.length > 12 ? [`and ${r.breaking.length - 12} more`] : []), 'Existing consumers of the API can break. Any other change to either version asks again', 'Only a typed answer counts: approve <ID> in the chat'],
  });
}

// ---- the gate --------------------------------------------------------------------------------------------------------

const cache = new Map();
const compared = (a, b) => { const k = `${a.hash}:${b.hash}`; if (!cache.has(k)) { if (cache.size >= 20) cache.delete(cache.keys().next().value); cache.set(k, compareContracts(a, b)); } return cache.get(k); };

/**
 * The breaking changes from the API contract approved before to the one approved now, and whether a typed approval
 * covers them. { applies: false } when fewer than two versions were ever approved. `open` is true while delivery waits.
 */
export function breakingStatus(root, d) {
  const v = contractVersions(root); if (!v.approved || !v.previous) return { applies: false, reason: 'fewer than two versions of the API contract were approved, so there is nothing to compare' };
  const a = loadVersion(root, v.previous); const b = loadVersion(root, v.approved);
  if (a.reason || b.reason) return { applies: true, checked: false, open: true, reason: a.reason ?? b.reason };
  const r = compared(a, b);
  if (!r.checked || (r.partial && !r.breaking.length)) return { applies: true, ...r, checked: false, open: true, reason: r.reason ?? `the comparison is incomplete: ${r.partial}` };
  const approval = r.breaking.length ? breakingApproval(d, a.hash, b.hash) : null;
  return { applies: true, ...r, approval: approval?.id ?? null, open: r.breaking.length > 0 && !approval };
}

/**
 * The breaking changes from the newest approved API contract to a newer one: `against` ({ path, label }) when given, else
 * a newer recorded version that is not approved yet, else the working copy when it differs. null when there is none.
 */
export function proposedChange(root, d = null, { against = null } = {}) {
  const v = contractVersions(root); if (!v.approved) return against ? { applies: true, checked: false, reason: `there is no approved API contract to compare ${against.label ?? against.path} with, so it was not read` } : null;
  const a = loadVersion(root, v.approved); if (a.reason) return { applies: true, checked: false, reason: a.reason };
  const w = against || v.pending ? null : workingCopy(root);
  const b = against ? loadFile(against.path, against.label ?? against.path) : v.pending ? loadVersion(root, v.pending) : w && (w.reason || w.hash !== a.hash) ? w : null;
  if (!b) return null; if (b.reason) return { applies: true, checked: false, reason: b.reason };
  const r = compared(a, b); const approval = d && r.checked && r.breaking.length ? breakingApproval(d, a.hash, b.hash) : null;
  return { applies: true, ...r, approval: approval?.id ?? null, open: !r.checked || (r.breaking.length > 0 && !approval) };
}

/** Why delivery or a release waits, in one line, or '' when nothing does. */
export function breakingReason(s) {
  if (!s?.applies || !s.open) return '';
  if (!s.checked) return `breaking API changes cannot be ruled out: ${s.reason}`;
  return `${s.breaking.length} breaking API change(s) from ${s.from.source} to ${s.to.source} are not approved by the user (${s.breaking.slice(0, 3).map((c) => c.text).join('; ')}${s.breaking.length > 3 ? '; …' : ''})`;
}

/** The gate for one delivery route: holds delivery with one blocker while a breaking change is not approved, and asks for the approval. */
export function contractGate(ctx, route) {
  return ctx.store.transact((d, emit) => {
    const s = breakingStatus(ctx.root, d); const mine = openBlockers(d).filter((b) => b.contractGate);
    if (!s.open) { for (const b of mine) { Object.assign(b, { status: 'resolved', resolution: s.approval ? `The breaking API changes were approved in ${s.approval}` : 'No unapproved breaking API change', closedAt: nowIso(ctx.now()) }); emit('blocker.resolved', { summary: `${b.id} resolved: no unapproved breaking API change` }); } return { ok: true, status: s }; }
    const a = s.checked ? requestBreakingApproval(ctx, d, emit, s) : null; const why = breakingReason(s);
    const remedy = a?.status === 'pending' ? `Type "approve ${a.id}" to accept the breaking changes, or revise the API contract so existing consumers keep working` : a?.status === 'rejected' ? `${a.id} was rejected. Revise the API contract so existing consumers keep working` : 'Restore the recorded API contract versions, then run: devpilot contract breaking';
    const b = addBlocker(ctx, d, emit, { kind: 'technical', title: `Delivery to ${route.target} is held by an unapproved breaking API change`, source: 'delivery', evidence: [why, ...(s.breaking ?? []).slice(0, 20).map((c) => c.text)].join('\n'), recommended: remedy, risks: ['Existing consumers of the API stop working'] });
    b.route = route.id; b.contractGate = true;
    return { ok: false, status: s, approval: a?.id ?? null, reasons: [{ code: 'BREAKING_API_CHANGE', text: why, remedy }] };
  });
}

/** The comparison as text. */
export function breakingText(r, d = null) {
  if (!r) return 'Breaking API changes: nothing to compare';
  if (r.applies === false) return `Breaking API changes: not applicable. ${r.reason[0].toUpperCase()}${r.reason.slice(1)}`;
  if (!r.checked) return `Breaking API changes not checked: ${r.reason}`;
  const approval = d && r.breaking.length ? breakingApproval(d, r.from.hash, r.to.hash) : null;
  return [`Breaking API changes from ${r.from.source} to ${r.to.source}: ${r.breaking.length}${r.breaking.length ? (approval ? `, approved by the user in ${approval.id}` : ', not approved') : ''}`,
    ...r.breaking.map((c) => `  ${c.text}`), ...(r.info.length ? [`Other changes: ${r.info.length}`, ...r.info.slice(0, 20).map((c) => `  ${c.text}`)] : []), ...(r.partial ? [`Incomplete: ${r.partial}`] : [])].join('\n');
}
