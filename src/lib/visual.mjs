// Design-to-code verification: screenshots of the built interface against the approved prototype, and the approved API
// contract against the routes the work names.
//
// Images are read and written here with node:zlib only. Only 8-bit RGB and RGBA without interlacing are read: anything
// else is refused with "unsupported PNG" instead of being guessed at. A comparison gives the measured share of pixels that
// differ, never a claim that two images are the same.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { approvedVersion, artifactFile, readManifest } from './artifacts.mjs';
import { uniq } from './util.mjs';

/** A pixel differs when one of its channels differs by more than this. Smoothing of edges and fonts stays below it. */
export const VISUAL_TOLERANCE = 16;
export const VISUAL_DEFAULTS = Object.freeze({ threshold: 0.02, viewports: Object.freeze([1280, 834, 390]) });
export const VISUAL_CATEGORY = 'visual difference';
export const CONTRACT_CATEGORY = 'contract drift';
const MAX_PIXELS = 40_000_000;
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const COLOR = { 0: 'greyscale', 2: 'RGB', 3: 'palette', 4: 'greyscale with alpha', 6: 'RGBA' };

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
/** CRC-32 as PNG chunks use it. zlib.crc32 is not in every Node.js version this plugin supports. */
export function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

const paeth = (a, b, c) => { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };

/**
 * Read a PNG into RGBA pixels: { ok: true, width, height, data } or { ok: false, error }. The error starts with
 * "unsupported PNG" for a valid file of a kind that is not read here, and with "not a readable PNG" for a damaged one.
 */
export function decodePng(input) {
  const no = (error) => ({ ok: false, error });
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) return no('not a readable PNG: the PNG signature is missing');
  let at = 8; let head = null; const data = []; let ended = false;
  while (at + 12 <= buf.length) {
    const len = buf.readUInt32BE(at); const type = buf.toString('latin1', at + 4, at + 8);
    if (at + 12 + len > buf.length) return no(`not a readable PNG: the ${type} chunk is cut short`);
    if (crc32(buf.subarray(at + 4, at + 8 + len)) !== buf.readUInt32BE(at + 8 + len)) return no(`not a readable PNG: the checksum of the ${type} chunk is wrong`);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') { if (len !== 13) return no('not a readable PNG: the header has the wrong length'); head = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], color: body[9], compression: body[10], filter: body[11], interlace: body[12] }; }
    else if (type === 'IDAT') data.push(body);
    else if (type === 'IEND') { ended = true; break; }
    at += 12 + len;
  }
  if (!head) return no('not a readable PNG: the header chunk is missing');
  if (!ended) return no('not a readable PNG: the end chunk is missing');
  const { width, height } = head;
  if (head.depth !== 8 || (head.color !== 2 && head.color !== 6)) return no(`unsupported PNG: ${head.depth}-bit ${COLOR[head.color] ?? `colour type ${head.color}`}. Only 8-bit RGB and RGBA images are compared`);
  if (head.interlace !== 0) return no('unsupported PNG: interlaced images are not compared');
  if (head.compression !== 0 || head.filter !== 0) return no('unsupported PNG: unknown compression or filter method');
  if (!width || !height || width * height > MAX_PIXELS) return no(`unsupported PNG: ${width}x${height} pixels is outside the size that is compared (up to ${MAX_PIXELS} pixels)`);
  const bpp = head.color === 6 ? 4 : 3; const stride = width * bpp; const size = (stride + 1) * height;
  let raw; try { raw = zlib.inflateSync(Buffer.concat(data), { maxOutputLength: size + 1 }); } catch (e) { return no(`not a readable PNG: the image data cannot be unpacked (${e.code ?? e.message})`); }
  if (raw.length !== size) return no(`not a readable PNG: the image data has ${raw.length} bytes instead of ${size}`);
  const out = Buffer.alloc(width * height * 4); let prev = Buffer.alloc(stride); let cur = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const p = y * (stride + 1); const f = raw[p];
    if (f > 4) return no(`not a readable PNG: row ${y} has the unknown filter ${f}`);
    for (let i = 0; i < stride; i++) {
      const x = raw[p + 1 + i]; const a = i >= bpp ? cur[i - bpp] : 0; const b = prev[i]; const c = i >= bpp ? prev[i - bpp] : 0;
      cur[i] = (f === 0 ? x : f === 1 ? x + a : f === 2 ? x + b : f === 3 ? x + ((a + b) >> 1) : x + paeth(a, b, c)) & 255;
    }
    for (let px = 0; px < width; px++) { const o = (y * width + px) * 4; const s = px * bpp; out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = bpp === 4 ? cur[s + 3] : 255; }
    [prev, cur] = [cur, prev];
  }
  return { ok: true, width, height, data: out };
}

const chunk = (type, body) => { const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, 'latin1'); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0); return Buffer.concat([head, body, crc]); };

/**
 * Write RGBA pixels as an 8-bit PNG. `channels: 3` leaves out the alpha channel; `filter` (0 to 4) is applied to every
 * row. Both exist so that the reader can be tested with every kind of file it accepts.
 */
export function encodePng({ width, height, data }, { channels = 4, filter = 0 } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || data.length !== width * height * 4) throw new Error('encodePng needs width, height and width*height*4 bytes of RGBA');
  if (![3, 4].includes(channels) || ![0, 1, 2, 3, 4].includes(filter)) throw new Error('encodePng: channels is 3 or 4, filter 0 to 4');
  const bpp = channels; const stride = width * bpp; const raw = Buffer.alloc((stride + 1) * height); let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const line = Buffer.alloc(stride);
    for (let px = 0; px < width; px++) for (let k = 0; k < bpp; k++) line[px * bpp + k] = data[(y * width + px) * 4 + k];
    const p = y * (stride + 1); raw[p] = filter;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0; const b = prev[i]; const c = i >= bpp ? prev[i - bpp] : 0;
      raw[p + 1 + i] = (line[i] - (filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 255;
    }
    prev = line;
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * Compare two PNG files (as bytes). Returns one of:
 * - { ok: false, which, error }: a file could not be read; `which` is "expected" or "actual".
 * - { ok: true, layout: { expected, actual } }: the sizes differ, so pixels are not compared.
 * - { ok: true, width, height, differing, diffRatio, diffImage }: the share of pixels with a channel that differs by more
 *   than the tolerance. diffImage (with `diff: true`) marks them in red on a faded copy of the actual image.
 */
export function comparePng(expected, actual, { tolerance = VISUAL_TOLERANCE, diff = false } = {}) {
  const e = decodePng(expected); if (!e.ok) return { ok: false, which: 'expected', error: e.error };
  const a = decodePng(actual); if (!a.ok) return { ok: false, which: 'actual', error: a.error };
  if (e.width !== a.width || e.height !== a.height) return { ok: true, layout: { expected: { width: e.width, height: e.height }, actual: { width: a.width, height: a.height } }, diffRatio: null };
  const n = e.width * e.height; const mark = diff ? Buffer.alloc(n * 4) : null; let differing = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const off = Math.abs(e.data[o] - a.data[o]) > tolerance || Math.abs(e.data[o + 1] - a.data[o + 1]) > tolerance || Math.abs(e.data[o + 2] - a.data[o + 2]) > tolerance || Math.abs(e.data[o + 3] - a.data[o + 3]) > tolerance;
    if (off) differing++;
    if (!mark) continue;
    if (off) { mark[o] = 255; mark[o + 1] = 0; mark[o + 2] = 0; mark[o + 3] = 255; continue; }
    const g = 255 - Math.round((255 - (0.299 * a.data[o] + 0.587 * a.data[o + 1] + 0.114 * a.data[o + 2])) / 4); mark[o] = g; mark[o + 1] = g; mark[o + 2] = g; mark[o + 3] = 255;
  }
  return { ok: true, width: e.width, height: e.height, differing, diffRatio: differing / n, diffImage: mark ? { width: e.width, height: e.height, data: mark } : null };
}

/** pass, difference (above the threshold) or must-fix (above three times the threshold, or a different size). */
export function visualVerdict(diffRatio, threshold) {
  if (diffRatio === null || diffRatio === undefined) return 'must-fix';
  if (diffRatio <= threshold) return 'pass';
  return diffRatio > 3 * threshold ? 'must-fix' : 'difference';
}

/** Threshold and widths of a visual check, read defensively: values outside the allowed range fall back to the defaults. */
export function visualSettings(unit = {}) {
  const t = unit.threshold; const threshold = typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= 1 ? t : VISUAL_DEFAULTS.threshold;
  const list = Array.isArray(unit.viewports) ? uniq(unit.viewports.filter((w) => Number.isInteger(w) && w >= 120 && w <= 10_000)) : [];
  return { threshold, viewports: list.length ? list.slice(0, 12) : [...VISUAL_DEFAULTS.viewports] };
}

export const percent = (r) => (r === null || r === undefined ? 'n/a' : `${(r * 100).toFixed(r * 100 < 1 ? 2 : 1)}%`);

// ---- contracts ------------------------------------------------------------------------------------------------------

const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
/** A path with every parameter written the same way: /users/{id}, /users/:id and /users/<id> are one shape. */
const shape = (p) => { const s = String(p).split(/[?#]/)[0].replace(/\{[^}/]+\}|:[A-Za-z_][\w-]*|<[^>/]+>|\[[^\]/]+\]/g, '{}').replace(/\/{2,}/g, '/'); return s.length > 1 ? s.replace(/\/$/, '') : s; };
function parseHint(h) {
  if (typeof h === 'string') {
    const s = h.trim(); if (!s) return null;
    const m = /^([A-Za-z]+)\s+(\S+)$/.exec(s);
    if (m && METHODS.has(m[1].toLowerCase())) return { method: m[1].toUpperCase(), path: m[2], text: s };
    if (s.startsWith('/')) return { method: null, path: s, text: s };
    if (/^[\w.-]+$/.test(s)) return { operationId: s, text: s };
    return null;
  }
  if (!h || typeof h !== 'object') return null;
  const method = typeof h.method === 'string' && METHODS.has(h.method.toLowerCase()) ? h.method.toUpperCase() : null;
  const p = typeof h.path === 'string' && h.path.startsWith('/') ? h.path : null; const id = typeof h.operationId === 'string' && h.operationId ? h.operationId : null;
  if (!p && !id) return null;
  return { method, path: p, operationId: id, source: typeof h.source === 'string' ? h.source : null, text: [method, p, id && `(${id})`].filter(Boolean).join(' ') };
}

/**
 * Compare the routes the work names with the approved OpenAPI document. `openapi` is the parsed document, or null to read
 * the approved version of the api artifact. `routeHints` are routes from task results or test evidence: "GET /users/{id}",
 * "/users", an operationId, or { method, path, operationId, source }.
 *
 * Returns { checked: false, reason } when there is nothing reliable to compare: no approved contract or no list of routes.
 * That never means "no drift". Otherwise { checked: true, operations, hints, matched, drift, unseen, findings }: drift is
 * a route that the contract does not have, or has with another method. unseen lists operations no hint named; it is not
 * drift, because the hints may cover only part of the code.
 */
export function checkOpenApiRoutes(root, openapi, routeHints) {
  let doc = openapi; let source = 'the given OpenAPI document';
  if (!doc) {
    const v = approvedVersion(readManifest(root), 'api');
    if (!v?.files.some((f) => f.path === 'api/openapi.json')) return { checked: false, reason: 'There is no approved api/openapi.json to compare with' };
    try { doc = JSON.parse(fs.readFileSync(artifactFile(root, 'api', v.v, 'api/openapi.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return { checked: false, reason: `The approved api/openapi.json could not be read: ${e.message}` }; }
    source = `api/openapi.json of API contracts version ${v.v}`;
  }
  if (!doc || typeof doc.paths !== 'object' || doc.paths === null) return { checked: false, reason: 'The OpenAPI document has no paths' };
  const ops = [];
  for (const [p, item] of Object.entries(doc.paths)) for (const [m, op] of Object.entries(item ?? {})) if (METHODS.has(m.toLowerCase())) ops.push({ method: m.toUpperCase(), path: p, shape: shape(p), ids: [op?.operationId, op?.['x-id']].filter((x) => typeof x === 'string' && x) });
  if (!ops.length) return { checked: false, reason: 'The OpenAPI document has no operations' };
  const hints = (Array.isArray(routeHints) ? routeHints : []).map(parseHint).filter(Boolean);
  if (!hints.length) return { checked: false, reason: 'No reliable list of the routes the code serves or calls was given (from task results or test evidence), so drift cannot be ruled out' };
  // A server URL with a path, such as /api/v1, may be part of the routes the code names.
  const bases = uniq((Array.isArray(doc.servers) ? doc.servers : []).map((s) => { try { return new URL(s?.url ?? '', 'http://host.invalid').pathname.replace(/\/$/, ''); } catch { return ''; } }).filter((b) => b && b !== '/'));
  const shapes = (p) => uniq([shape(p), ...bases.filter((b) => p === b || p.startsWith(`${b}/`)).map((b) => shape(p.slice(b.length) || '/'))]);
  const matched = []; const drift = []; const seen = new Set();
  for (const h of hints) {
    let reason = null; let hit = null;
    if (h.operationId) {
      hit = ops.find((o) => o.ids.includes(h.operationId));
      if (!hit) reason = `operation ${h.operationId} is not in the approved contract`;
      else if (h.path && !shapes(h.path).includes(hit.shape)) reason = `${h.operationId} is ${hit.method} ${hit.path} in the contract, not ${h.path}`;
      else if (h.method && h.method !== hit.method) reason = `${h.operationId} is ${hit.method} in the contract, not ${h.method}`;
    } else {
      const same = ops.filter((o) => shapes(h.path).includes(o.shape));
      hit = (h.method ? same.find((o) => o.method === h.method) : same[0]) ?? null;
      if (!same.length) reason = `${h.path} is not a path of the approved contract`;
      else if (!hit) reason = `${h.path} has ${same.map((o) => o.method).join(', ')} in the contract, not ${h.method}`;
    }
    if (reason) drift.push({ hint: h.text, source: h.source ?? null, reason });
    else { matched.push({ hint: h.text, operation: `${hit.method} ${hit.path}` }); seen.add(hit); }
  }
  const findings = drift.map((x) => ({ key: `contract:${x.hint}`, severity: 'high', category: CONTRACT_CATEGORY, responsibility: 'R5', title: `Contract drift: ${x.reason}`, expected: `Every route the code serves or calls is in ${source}`, actual: x.reason, evidence: `${x.source ? `${x.source}; ` : ''}${source}`, correction: 'Use the route of the approved contract, or ask for a revision of the API contract if the change is intended' }));
  return { checked: true, source, operations: ops.length, hints: hints.length, matched, drift, unseen: ops.filter((o) => !seen.has(o)).map((o) => `${o.method} ${o.path}`), findings };
}
