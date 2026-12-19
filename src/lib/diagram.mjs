// Draws a small part of Mermaid as SVG: flowcharts (flowchart or graph), sequence diagrams and ER diagrams. No dependency,
// no script, no link, no style sheet and nothing fetched: every label is plain text, escaped and clipped, and every
// attribute is a number or a fixed word. Anything else is not drawn: the caller shows the source as text, with the reason.
// The layout is simple on purpose. It shows what is connected to what; it does not try to match Mermaid's own drawing.

export const DIAGRAM_LIMITS = Object.freeze({ bytes: 64 * 1024, line: 1000, lines: 2000, nodes: 150, edges: 300, participants: 30, messages: 300, entities: 60, attributes: 40, label: 80 });
const L = DIAGRAM_LIMITS;

class Unsupported extends Error {}
const no = (why) => { throw new Unsupported(why); };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** One line of plain text: no control characters, Mermaid's line breaks as spaces, at most n characters. */
export function cleanLabel(s, n = L.label) {
  let t = String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/<br\s?\/?>/gi, ' ').replace(/#quot;/g, '"').trim();
  if (t.length > n) t = `${t.slice(0, n - 1)}…`;
  return t;
}
const unquote = (s) => { const t = String(s).trim(); return t.length >= 2 && t[0] === '"' && t.at(-1) === '"' ? t.slice(1, -1) : t; };
const n = (x) => String(Math.round(x * 10) / 10);
const CHAR = 7; const FONT = 'font-family="system-ui, sans-serif" font-size="13"';
const width = (s) => s.length * CHAR;
/** Words into at most three lines of about `max` characters. */
function wrap(s, max = 26) {
  const out = []; let line = '';
  for (const w of s.split(' ')) { if (!line) line = w; else if (line.length + 1 + w.length <= max) line += ` ${w}`; else { out.push(line); line = w; } }
  if (line) out.push(line);
  if (out.length > 3) { out.length = 3; out[2] = `${out[2].slice(0, max - 1)}…`; }
  return out.length ? out : [''];
}
const text = (x, y, s, extra = '') => `<text x="${n(x)}" y="${n(y)}" text-anchor="middle"${extra}>${esc(s)}</text>`;
const lines = (x, y, rows, lh = 16) => rows.map((r, i) => text(x, y - ((rows.length - 1) * lh) / 2 + i * lh + 4, r)).join('');
const svg = (w, h, title, body, notes) => {
  const H = h + (notes.length ? notes.length * 16 + 8 : 0);
  const foot = notes.map((t, i) => `<text x="8" y="${n(h + 16 + i * 16)}" fill="#666" font-size="11">${esc(cleanLabel(t, 200))}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(w)}" height="${n(H)}" viewBox="0 0 ${n(w)} ${n(H)}" role="img"><title>${esc(title)}</title>`
    + '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="#444"/></marker>'
    + '<marker id="open" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,0L10,5L0,10" fill="none" stroke="#444" stroke-width="1.5"/></marker></defs>'
    + `<rect x="0" y="0" width="${n(w)}" height="${n(H)}" fill="#ffffff"/><g ${FONT} fill="#1c1c1a">${body}${foot}</g></svg>`;
};
/** Where the line from the centre of a box towards (tx, ty) leaves it. */
function border(b, tx, ty) {
  const dx = tx - b.x; const dy = ty - b.y; if (!dx && !dy) return { x: b.x, y: b.y };
  const k = Math.min(dx ? b.w / 2 / Math.abs(dx) : Infinity, dy ? b.h / 2 / Math.abs(dy) : Infinity);
  return { x: b.x + dx * k, y: b.y + dy * k };
}
const labelBox = (x, y, s) => { const w = width(s) + 8; return `<rect x="${n(x - w / 2)}" y="${n(y - 10)}" width="${n(w)}" height="18" fill="#ffffff" opacity="0.9"/>${text(x, y + 4, s, ' font-size="12"')}`; };

/** The meaningful lines of a diagram: no comments, directives or front matter, each one checked for length. */
function sourceLines(src) {
  const all = src.replace(/^\uFEFF/, '').split(/\r?\n/); let i = 0;
  if (all[0]?.trim() === '---') { i = 1; while (i < all.length && all[i].trim() !== '---') i++; i++; }
  const out = [];
  for (; i < all.length; i++) {
    const t = all[i].trim(); if (!t || t.startsWith('%%')) continue;
    if (t.length > L.line) no(`a line is longer than ${L.line} characters`);
    out.push(t);
  }
  if (out.length > L.lines) no(`more than ${L.lines} lines`);
  return out;
}

// ---- flowchart ----

const SHAPES = [['([', '])', 'stadium'], ['[(', ')]', 'cylinder'], ['((', '))', 'circle'], ['[[', ']]', 'subroutine'], ['{{', '}}', 'hexagon'], ['[', ']', 'rect'], ['(', ')', 'round'], ['{', '}', 'diamond'], ['>', ']', 'flag']];
const NODE_ID = /[A-Za-z0-9_]+/y;
const skip = (s, i) => { while (s[i] === ' ' || s[i] === '\t') i++; return i; };

function readNode(s, i) {
  NODE_ID.lastIndex = i; const m = NODE_ID.exec(s); if (!m) return null; let j = i + m[0].length; let label = null; let shape = 'rect';
  for (const [open, close, kind] of SHAPES) {
    if (!s.startsWith(open, j)) continue;
    let from = j + open.length; let k;
    if (s[from] === '"') { const q = s.indexOf('"', from + 1); if (q < 0) no('a label quote is not closed'); label = s.slice(from + 1, q); from = q + 1; k = s.indexOf(close, from); if (k !== from) no('text follows a quoted label'); }
    else { k = s.indexOf(close, from); if (k < 0) no('a node label is not closed'); label = s.slice(from, k); }
    shape = kind; j = k + close.length; break;
  }
  if (s.startsWith(':::', j)) { NODE_ID.lastIndex = j + 3; const c = NODE_ID.exec(s); j = c ? j + 3 + c[0].length : j + 3; }
  return { id: m[0], label, shape, end: j };
}
/** A link between nodes: --> --- -.-> -.- ==> ===, longer forms, and a label as |text| or "-- text -->". */
function readLink(s, i) {
  let j = i; let style = 'solid'; let label = null;
  if (s.startsWith('-- ', j) || s.startsWith('== ', j) || s.startsWith('-. ', j)) {
    const end = s[j] === '=' ? '==' : s[j] === '-' && s[j + 1] === '.' ? '.-' : '--'; const k = s.indexOf(end, j + 3); if (k < 0) no('a link label is not closed');
    label = s.slice(j + 3, k).trim(); style = end === '==' ? 'thick' : end === '.-' ? 'dotted' : 'solid'; j = k + end.length;
    while (s[j] === '-' || s[j] === '=') j++;
    const arrow = s[j] === '>'; if (arrow) j++; return { style, arrow, label, end: j };
  }
  if (s[j] === '-' && s[j + 1] === '.') { j += 2; while (s[j] === '.') j++; if (s[j] !== '-') return null; j++; style = 'dotted'; }
  else if (s[j] === '=' && s[j + 1] === '=') { while (s[j] === '=') j++; style = 'thick'; }
  else if (s[j] === '-' && s[j + 1] === '-') { while (s[j] === '-') j++; if (j - i < 2) return null; }
  else if (s[j] === '<' && s[j + 1] === '-' && s[j + 2] === '-') no('links with two arrow heads are not drawn');
  else return null;
  const arrow = s[j] === '>'; if (arrow) j++;
  if (!arrow && style === 'solid' && j - i === 2) return null; // "--" alone is not a link
  let k = skip(s, j);
  if (s[k] === '|') { const e = s.indexOf('|', k + 1); if (e < 0) no('a link label is not closed'); label = s.slice(k + 1, e); k = e + 1; j = k; }
  return { style, arrow, label, end: j };
}
function readGroup(s, i) {
  const nodes = [];
  for (;;) { i = skip(s, i); const x = readNode(s, i); if (!x) return null; nodes.push(x); i = skip(s, x.end); if (s[i] !== '&') return { nodes, end: i }; i++; }
}

/** A line split at the semicolons that end statements: not inside quotes, labels or |link text|. */
function statements(line) {
  const out = []; let quote = false; let pipe = false; let depth = 0; let from = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quote = !quote; else if (quote) continue; else if (c === '|' && !depth) pipe = !pipe; else if (pipe) continue;
    else if ('[({'.includes(c)) depth++; else if (')]}'.includes(c)) depth = Math.max(0, depth - 1); else if (c === ';' && !depth) { out.push(line.slice(from, i)); from = i + 1; }
  }
  out.push(line.slice(from));
  return out.map((x) => x.trim()).filter(Boolean);
}

function parseFlowchart(rows) {
  const head = /^(?:flowchart|graph)(?:\s+(TB|TD|BT|LR|RL))?\s*;?$/i.exec(rows[0]); if (!head) no('the first line is not a supported flowchart header');
  const dir = (head[1] ?? 'TB').toUpperCase().replace('TD', 'TB'); const nodes = new Map(); const edges = []; const groups = []; const notes = new Set();
  const add = (x) => { let v = nodes.get(x.id); if (!v) { if (nodes.size >= L.nodes) no(`more than ${L.nodes} nodes`); v = { id: x.id, label: x.id, shape: 'rect', order: nodes.size }; nodes.set(x.id, v); } if (x.label !== null) { v.label = unquote(x.label); v.shape = x.shape; } return v; };
  let depth = 0;
  for (const s of rows.slice(1).flatMap(statements)) {
    const word = /^[a-zA-Z]+/.exec(s)?.[0] ?? '';
    if (word === 'subgraph') { depth++; const t = s.slice(8).trim(); const id = /^[A-Za-z0-9_]+/.exec(t)?.[0] ?? ''; const rest = t.slice(id.length).trim(); groups.push(cleanLabel(unquote(rest.startsWith('[') && rest.endsWith(']') ? rest.slice(1, -1) : t), 60)); continue; }
    if (s === 'end') { if (!depth) no('"end" without a subgraph'); depth--; continue; }
    if (word === 'direction') continue;
    if (['classDef', 'class', 'style', 'linkStyle'].includes(word) && /\s/.test(s[word.length] ?? '')) { notes.add('Colours and classes are not applied.'); continue; }
    if (word === 'click' && /\s/.test(s[5] ?? '')) { notes.add('Click actions and links are never applied.'); continue; }
    if (/^acc(?:Title|Descr)\s*:/.test(s)) continue;
    let g = readGroup(s, 0); if (!g) no(`a line is not understood: ${cleanLabel(s, 60)}`);
    let from = g.nodes.map(add); let i = g.end;
    while (i < s.length) {
      const link = readLink(s, i); if (!link) no(`a line is not understood: ${cleanLabel(s, 60)}`);
      g = readGroup(s, link.end); if (!g) no(`a link has no target: ${cleanLabel(s, 60)}`);
      const to = g.nodes.map(add);
      for (const a of from) for (const b of to) { if (edges.length >= L.edges) no(`more than ${L.edges} links`); edges.push({ from: a, to: b, style: link.style, arrow: link.arrow, label: link.label === null ? '' : cleanLabel(unquote(link.label), 40) }); }
      from = to; i = skip(s, g.end);
    }
  }
  if (depth) no('a subgraph is not closed with "end"');
  if (!nodes.size) no('there are no nodes');
  if (groups.length) notes.add(`Groups are not drawn as boxes: ${groups.join(', ')}.`);
  return { dir, nodes: [...nodes.values()], edges, notes: [...notes] };
}

/** Layers by the longest path from a start, with links that close a cycle left out; one pass orders each layer by its parents. */
function layers(nodes, edges) {
  const out = nodes.map(() => []); const back = new Set();
  for (const [k, e] of edges.entries()) out[e.from.order].push([e.to.order, k]);
  const colour = new Array(nodes.length).fill(0);
  for (let s = 0; s < nodes.length; s++) {
    if (colour[s]) continue; const stack = [[s, 0]]; colour[s] = 1;
    while (stack.length) {
      const top = stack.at(-1); const [u, i] = top;
      if (i >= out[u].length) { colour[u] = 2; stack.pop(); continue; }
      top[1]++; const [v, k] = out[u][i];
      if (colour[v] === 1) back.add(k); else if (!colour[v]) { colour[v] = 1; stack.push([v, 0]); }
    }
  }
  const rank = new Array(nodes.length).fill(0); const indeg = new Array(nodes.length).fill(0);
  for (const [k, e] of edges.entries()) if (!back.has(k) && e.from !== e.to) indeg[e.to.order]++;
  const queue = nodes.map((x, i) => i).filter((i) => !indeg[i]);
  for (let q = 0; q < queue.length; q++) { const u = queue[q]; for (const [v, k] of out[u]) { if (back.has(k) || v === u) continue; rank[v] = Math.max(rank[v], rank[u] + 1); if (!--indeg[v]) queue.push(v); } }
  const byRank = []; for (const x of nodes) (byRank[rank[x.order]] ??= []).push(x);
  const pos = new Map(); const parents = nodes.map(() => []);
  for (const e of edges) if (e.from !== e.to) parents[e.to.order].push(e.from.order);
  for (const row of byRank.filter(Boolean)) {
    const score = (x) => { const p = parents[x.order].filter((i) => pos.has(i)); return p.length ? p.reduce((a, i) => a + pos.get(i), 0) / p.length : x.order; };
    row.sort((a, b) => score(a) - score(b) || a.order - b.order); row.forEach((x, i) => pos.set(x.order, i));
  }
  return byRank.filter(Boolean);
}

function shapeOf(b) {
  const { x, y, w, h } = b; const l = x - w / 2; const t = y - h / 2; const line = 'fill="#eef3f1" stroke="#1f6f5c" stroke-width="1.5"';
  if (b.shape === 'diamond') return `<polygon points="${n(x)},${n(t)} ${n(l + w)},${n(y)} ${n(x)},${n(t + h)} ${n(l)},${n(y)}" ${line}/>`;
  if (b.shape === 'circle') return `<ellipse cx="${n(x)}" cy="${n(y)}" rx="${n(w / 2)}" ry="${n(h / 2)}" ${line}/>`;
  if (b.shape === 'hexagon') return `<polygon points="${n(l + 12)},${n(t)} ${n(l + w - 12)},${n(t)} ${n(l + w)},${n(y)} ${n(l + w - 12)},${n(t + h)} ${n(l + 12)},${n(t + h)} ${n(l)},${n(y)}" ${line}/>`;
  if (b.shape === 'flag') return `<polygon points="${n(l)},${n(t)} ${n(l + w)},${n(t)} ${n(l + w)},${n(t + h)} ${n(l)},${n(t + h)} ${n(l + 12)},${n(y)}" ${line}/>`;
  if (b.shape === 'cylinder') return `<path d="M${n(l)},${n(t + 6)} v${n(h - 12)} a${n(w / 2)},6 0 0 0 ${n(w)},0 v${n(-(h - 12))} a${n(w / 2)},6 0 0 0 ${n(-w)},0 a${n(w / 2)},6 0 0 0 ${n(w)},0" ${line}/>`;
  const r = b.shape === 'stadium' ? h / 2 : b.shape === 'round' ? 10 : 3;
  return `<rect x="${n(l)}" y="${n(t)}" width="${n(w)}" height="${n(h)}" rx="${n(r)}" ${line}/>${b.shape === 'subroutine' ? `<path d="M${n(l + 8)},${n(t)} v${n(h)} M${n(l + w - 8)},${n(t)} v${n(h)}" stroke="#1f6f5c" fill="none"/>` : ''}`;
}

function drawFlowchart(g) {
  const boxes = new Map();
  for (const x of g.nodes) {
    const rows = wrap(cleanLabel(x.label)); const tw = Math.max(...rows.map(width));
    let w = Math.max(60, tw + 28); let h = 20 + rows.length * 16;
    if (x.shape === 'diamond') { w += 30; h += 20; } if (x.shape === 'circle') { w = h = Math.max(w, h); } if (x.shape === 'cylinder') h += 10;
    boxes.set(x.order, { ...x, rows, w, h });
  }
  const across = g.dir === 'LR' || g.dir === 'RL'; const rowsOf = layers(g.nodes, g.edges); const GAP = 36; const STEP = across ? 70 : 54; const M = 20;
  let main = M; let wide = 0;
  for (const row of rowsOf) {
    const bs = row.map((x) => boxes.get(x.order)); const thick = Math.max(...bs.map((b) => (across ? b.w : b.h)));
    let side = 0; for (const b of bs) { if (across) { b.y = side + b.h / 2; side += b.h + GAP; } else { b.x = side + b.w / 2; side += b.w + GAP; } if (across) b.x = main + thick / 2; else b.y = main + thick / 2; }
    row.span = side - GAP; wide = Math.max(wide, row.span); main += thick + STEP;
  }
  for (const row of rowsOf) { const shift = M + (wide - row.span) / 2; for (const x of row) { const b = boxes.get(x.order); if (across) b.y += shift; else b.x += shift; } }
  const W = across ? main - STEP + M : wide + 2 * M; const H = across ? wide + 2 * M : main - STEP + M;
  if (g.dir === 'RL' || g.dir === 'BT') for (const b of boxes.values()) { if (g.dir === 'RL') b.x = W - b.x; else b.y = H - b.y; }
  const parts = [];
  for (const e of g.edges) {
    const a = boxes.get(e.from.order); const b = boxes.get(e.to.order);
    const dash = e.style === 'dotted' ? ' stroke-dasharray="5 4"' : ''; const sw = e.style === 'thick' ? 3 : 1.5; const head = e.arrow ? ' marker-end="url(#arrow)"' : '';
    if (a === b) { const x = a.x + a.w / 2; const y = a.y; parts.push(`<path d="M${n(x)},${n(y - 6)} c30,-24 30,36 0,12" fill="none" stroke="#444" stroke-width="${sw}"${dash}${head}/>`); if (e.label) parts.push(labelBox(x + 30, y, e.label)); continue; }
    const p = border(a, b.x, b.y); const q = border(b, a.x, a.y);
    parts.push(`<line x1="${n(p.x)}" y1="${n(p.y)}" x2="${n(q.x)}" y2="${n(q.y)}" stroke="#444" stroke-width="${sw}"${dash}${head}/>`);
    if (e.label) parts.push(labelBox((p.x + q.x) / 2, (p.y + q.y) / 2, e.label));
  }
  for (const b of boxes.values()) parts.push(shapeOf(b), lines(b.x, b.y, b.rows));
  return svg(W, H, `Flowchart: ${g.nodes.length} nodes, ${g.edges.length} links`, parts.join(''), g.notes);
}

// ---- sequence diagram ----

const PARTICIPANT = /^(participant|actor)\s+([A-Za-z0-9_]+)(?:\s+as\s+(.+))?$/i;
const MESSAGE = /^([A-Za-z0-9_]+)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*([+-]\s*)?([A-Za-z0-9_]+)\s*(?::(.*))?$/;
const NOTE = /^note\s+(left of|right of|over)\s+([A-Za-z0-9_]+)(?:\s*,\s*([A-Za-z0-9_]+))?\s*:(.*)$/i;
const BLOCK = /^(loop|alt|opt|par|critical|break|rect)\b\s*(.*)$/; const SPLIT = /^(else|and|option)\b\s*(.*)$/;

function parseSequence(rows) {
  if (!/^sequenceDiagram\s*$/.test(rows[0])) no('the first line is not a sequence diagram header');
  const people = new Map(); const steps = []; let number = 0; let auto = false; let title = ''; const notes = new Set(); let open = 0;
  const who = (id, label = null) => { let p = people.get(id); if (!p) { if (people.size >= L.participants) no(`more than ${L.participants} participants`); p = { id, label: id, i: people.size }; people.set(id, p); } if (label !== null) p.label = cleanLabel(label, 40); return p; };
  for (const s of rows.slice(1)) {
    let m;
    if (steps.length > L.messages) no(`more than ${L.messages} messages`);
    if ((m = PARTICIPANT.exec(s))) { who(m[2], m[3] ?? null); continue; }
    if (s === 'autonumber' || /^autonumber\s/.test(s)) { auto = true; continue; }
    if (/^title\s*:?\s/.test(s)) { title = cleanLabel(s.replace(/^title\s*:?\s*/, ''), 80); continue; }
    if (/^(activate|deactivate)\s+[A-Za-z0-9_]+$/.test(s) || /^acc(?:Title|Descr)\s*:/.test(s)) continue;
    if ((m = MESSAGE.exec(s))) { const a = who(m[1]); const b = who(m[4]); const t = cleanLabel(m[5] ?? '', 60); steps.push({ kind: 'message', a, b, dashed: m[2].startsWith('--'), head: m[2].includes('>>') ? 'arrow' : /x$/.test(m[2]) ? 'cross' : m[2].endsWith(')') ? 'open' : 'none', text: auto ? `${++number}. ${t}` : t }); continue; }
    if ((m = NOTE.exec(s))) { steps.push({ kind: 'note', where: m[1].toLowerCase(), a: who(m[2]), b: m[3] ? who(m[3]) : null, text: cleanLabel(m[4], 60) }); continue; }
    if ((m = BLOCK.exec(s))) { open++; steps.push({ kind: 'start', word: m[1], text: m[1] === 'rect' ? '' : cleanLabel(m[2], 50) }); if (m[1] === 'rect') notes.add('Background colours are not applied.'); continue; }
    if ((m = SPLIT.exec(s))) { if (!open) no(`"${m[1]}" outside a block`); steps.push({ kind: 'split', word: m[1], text: cleanLabel(m[2], 50) }); continue; }
    if (s === 'end') { if (!open) no('"end" without a block'); open--; steps.push({ kind: 'end' }); continue; }
    no(`a line is not understood: ${cleanLabel(s, 60)}`);
  }
  if (open) no('a block is not closed with "end"');
  if (!people.size) no('there are no participants');
  return { people: [...people.values()], steps, title, notes: [...notes] };
}

function drawSequence(g) {
  const M = 20; const top = g.title ? 34 : 10; const boxH = 34; const noted = (w) => g.steps.some((s) => s.kind === 'note' && s.where === w); let x = M + (noted('left of') ? 140 : 0); const cols = [];
  for (const p of g.people) { const w = Math.max(100, width(p.label) + 24); cols.push({ ...p, w, x: x + w / 2 }); x += w + 40; }
  const at = (p) => cols[p.i];
  // Space for messages longer than the gap between two neighbours.
  for (const s of g.steps) if (s.kind === 'message' && s.a !== s.b) { const [l, r] = [at(s.a), at(s.b)].sort((u, v) => u.x - v.x); const need = width(s.text) + 30 - (r.x - l.x); if (need > 0) for (const c of cols) if (c.x >= r.x) c.x += need; }
  const W = Math.max(...cols.map((c) => c.x + c.w / 2)) + M + (noted('right of') ? 160 : 60); const parts = []; let y = top + boxH + 24; const stack = [];
  const left = Math.min(...cols.map((c) => c.x - c.w / 2)) - 8; const right = Math.max(...cols.map((c) => c.x + c.w / 2)) + 8;
  for (const s of g.steps) {
    if (s.kind === 'message') {
      const a = at(s.a); const b = at(s.b); const dash = s.dashed ? ' stroke-dasharray="6 4"' : ''; const head = s.head === 'arrow' ? ' marker-end="url(#arrow)"' : s.head === 'open' ? ' marker-end="url(#open)"' : '';
      if (a === b) { parts.push(`<path d="M${n(a.x)},${n(y)} h34 v18 h-34" fill="none" stroke="#444" stroke-width="1.5"${dash}${head}/>`, `<text x="${n(a.x + 40)}" y="${n(y + 4)}">${esc(s.text)}</text>`); y += 44; continue; }
      parts.push(text((a.x + b.x) / 2, y - 6, s.text), `<line x1="${n(a.x)}" y1="${n(y)}" x2="${n(b.x)}" y2="${n(y)}" stroke="#444" stroke-width="1.5"${dash}${head}/>`);
      if (s.head === 'cross') { const d = b.x > a.x ? -6 : 6; parts.push(`<path d="M${n(b.x + d - 5)},${n(y - 5)} l10,10 M${n(b.x + d - 5)},${n(y + 5)} l10,-10" stroke="#b3372b" stroke-width="2"/>`); }
      y += 36; continue;
    }
    if (s.kind === 'note') {
      const a = at(s.a); const b = s.b ? at(s.b) : a; const w = Math.max(width(s.text) + 20, s.where === 'over' ? Math.abs(b.x - a.x) + 40 : 0);
      const cx = s.where === 'over' ? (a.x + b.x) / 2 : s.where === 'left of' ? a.x - 20 - w / 2 : a.x + 20 + w / 2;
      parts.push(`<rect x="${n(cx - w / 2)}" y="${n(y - 14)}" width="${n(w)}" height="26" fill="#fff6d5" stroke="#c9a227"/>`, text(cx, y + 3, s.text)); y += 38; continue;
    }
    if (s.kind === 'start') { stack.push({ y0: y - 18, word: s.word, text: s.text, splits: [] }); parts.push(`<text x="${n(left + 8 + stack.length * 6)}" y="${n(y)}" font-size="12" font-weight="bold">${esc(s.word === 'rect' ? '' : `${s.word}${s.text ? ` [${s.text}]` : ''}`)}</text>`); y += 24; continue; }
    if (s.kind === 'split') { const b = stack.at(-1); parts.push(`<line x1="${n(left + stack.length * 6)}" y1="${n(y - 14)}" x2="${n(right - stack.length * 6)}" y2="${n(y - 14)}" stroke="#888" stroke-dasharray="4 3"/>`, `<text x="${n(left + 8 + stack.length * 6)}" y="${n(y)}" font-size="12">${esc(`${s.word}${s.text ? ` [${s.text}]` : ''}`)}</text>`); b.splits.push(y); y += 24; continue; }
    if (s.kind === 'end') { const depth = stack.length; const b = stack.pop(); parts.push(`<rect x="${n(left + depth * 6 - 6)}" y="${n(b.y0)}" width="${n(right - left - depth * 12 + 12)}" height="${n(y - 10 - b.y0)}" fill="none" stroke="#888"/>`); y += 10; }
  }
  const bottom = y + 6; const head = [];
  for (const c of cols) head.push(`<line x1="${n(c.x)}" y1="${n(top + boxH)}" x2="${n(c.x)}" y2="${n(bottom)}" stroke="#999" stroke-dasharray="4 4"/>`, `<rect x="${n(c.x - c.w / 2)}" y="${n(top)}" width="${n(c.w)}" height="${boxH}" rx="3" fill="#eef3f1" stroke="#1f6f5c" stroke-width="1.5"/>`, text(c.x, top + boxH / 2 + 4, c.label));
  const titleText = g.title ? `<text x="${n(M)}" y="22" font-weight="bold">${esc(g.title)}</text>` : '';
  return svg(Math.max(W, right + M), bottom + M, `Sequence diagram: ${g.people.length} participants`, titleText + head.join('') + parts.join(''), g.notes);
}

// ---- ER diagram ----

const ENTITY = /^([A-Za-z0-9_-]+)\s*\{\s*(\})?$/;
const RELATION = /^([A-Za-z0-9_-]+)\s+(\|o|\|\||\}o|\}\|)(--|\.\.)(o\||\|\||o\{|\|\{)\s+([A-Za-z0-9_-]+)\s*:\s*(.+)$/;
const CARD = { '|o': '0..1', 'o|': '0..1', '||': '1', '}o': '0..*', 'o{': '0..*', '}|': '1..*', '|{': '1..*' };

function parseEr(rows) {
  if (!/^erDiagram\s*$/.test(rows[0])) no('the first line is not an ER diagram header');
  const ents = new Map(); const rels = []; let inside = null; const notes = new Set();
  const ent = (id) => { let e = ents.get(id); if (!e) { if (ents.size >= L.entities) no(`more than ${L.entities} entities`); e = { id, attrs: [], more: 0, order: ents.size }; ents.set(id, e); } return e; };
  for (const s of rows.slice(1)) {
    let m;
    if (inside) {
      if (s === '}') { inside = null; continue; }
      const parts = /^(\S+)\s+(\S+)(.*)$/.exec(s); if (!parts) no(`an attribute is not understood: ${cleanLabel(s, 60)}`);
      const rest = parts[3]; const keys = [...new Set(rest.replace(/"[^"]*"/g, '').match(/\b(?:PK|FK|UK)\b/g) ?? [])];
      if (inside.attrs.length >= L.attributes) inside.more++; else inside.attrs.push({ type: cleanLabel(parts[1], 30), name: cleanLabel(parts[2], 40), keys });
      continue;
    }
    if (/^acc(?:Title|Descr)\s*:/.test(s)) continue;
    if ((m = ENTITY.exec(s))) { const e = ent(m[1]); if (!m[2]) inside = e; continue; }
    if ((m = RELATION.exec(s))) { if (rels.length >= L.edges) no(`more than ${L.edges} relationships`); rels.push({ a: ent(m[1]), b: ent(m[5]), left: CARD[m[2]], right: CARD[m[4]], dashed: m[3] === '..', label: cleanLabel(unquote(m[6]), 40) }); continue; }
    if (/^[A-Za-z0-9_-]+$/.test(s)) { ent(s); continue; }
    no(`a line is not understood: ${cleanLabel(s, 60)}`);
  }
  if (inside) no('an entity is not closed with "}"');
  if (!ents.size) no('there are no entities');
  return { ents: [...ents.values()], rels, notes: [...notes] };
}

function drawEr(g) {
  const cols = Math.max(1, Math.ceil(Math.sqrt(g.ents.length))); const M = 20; const GX = 110; const GY = 80;
  const boxes = g.ents.map((e) => {
    const rows = e.attrs.map((a) => `${a.type} ${a.name}${a.keys.length ? ` ${a.keys.join(',')}` : ''}`); if (e.more) rows.push(`… ${e.more} more`);
    return { e, rows, w: Math.max(140, width(cleanLabel(e.id)) + 30, ...rows.map((r) => width(r) + 20)), h: 28 + rows.length * 18 + (rows.length ? 6 : 0) };
  });
  const colW = []; const rowH = [];
  boxes.forEach((b, i) => { const c = i % cols; const r = Math.floor(i / cols); colW[c] = Math.max(colW[c] ?? 0, b.w); rowH[r] = Math.max(rowH[r] ?? 0, b.h); });
  const xs = colW.reduce((a, w, i) => [...a, a[i] + w + GX], [M]); const ys = rowH.reduce((a, h, i) => [...a, a[i] + h + GY], [M]);
  boxes.forEach((b, i) => { const c = i % cols; const r = Math.floor(i / cols); b.x = xs[c] + colW[c] / 2; b.y = ys[r] + b.h / 2; });
  const W = xs.at(-1) - GX + M; const H = ys.at(-1) - GY + M; const parts = []; const by = new Map(boxes.map((b) => [b.e, b]));
  for (const r of g.rels) {
    const a = by.get(r.a); const b = by.get(r.b); const dash = r.dashed ? ' stroke-dasharray="6 4"' : '';
    if (a === b) { const x = a.x + a.w / 2; parts.push(`<path d="M${n(x)},${n(a.y - 8)} c40,-30 40,46 0,16" fill="none" stroke="#444" stroke-width="1.5"${dash}/>`, labelBox(x + 44, a.y, `${r.label} (${r.left} to ${r.right})`)); continue; }
    const p = border(a, b.x, b.y); const q = border(b, a.x, a.y); const len = Math.hypot(q.x - p.x, q.y - p.y) || 1; const ux = (q.x - p.x) / len; const uy = (q.y - p.y) / len;
    parts.push(`<line x1="${n(p.x)}" y1="${n(p.y)}" x2="${n(q.x)}" y2="${n(q.y)}" stroke="#444" stroke-width="1.5"${dash}/>`,
      text(p.x + ux * 18 - uy * 10, p.y + uy * 18 + ux * 10 + 4, r.left, ' font-size="11" fill="#1f6f5c"'), text(q.x - ux * 18 - uy * 10, q.y - uy * 18 + ux * 10 + 4, r.right, ' font-size="11" fill="#1f6f5c"'));
    if (r.label) parts.push(labelBox((p.x + q.x) / 2, (p.y + q.y) / 2, r.label));
  }
  for (const b of boxes) {
    const l = b.x - b.w / 2; const t = b.y - b.h / 2;
    parts.push(`<rect x="${n(l)}" y="${n(t)}" width="${n(b.w)}" height="${n(b.h)}" fill="#ffffff" stroke="#1f6f5c" stroke-width="1.5"/>`, `<rect x="${n(l)}" y="${n(t)}" width="${n(b.w)}" height="26" fill="#eef3f1" stroke="#1f6f5c" stroke-width="1.5"/>`, text(b.x, t + 18, cleanLabel(b.e.id), ' font-weight="bold"'));
    b.rows.forEach((r, i) => parts.push(`<text x="${n(l + 10)}" y="${n(t + 44 + i * 18)}">${esc(r)}</text>`));
  }
  return svg(W, H, `ER diagram: ${g.ents.length} entities, ${g.rels.length} relationships`, parts.join(''), g.notes);
}

const KINDS = { flowchart: [parseFlowchart, drawFlowchart], sequence: [parseSequence, drawSequence], er: [parseEr, drawEr] };
/** Which kind of diagram the first line names, or null. */
export function diagramKind(first) {
  const t = String(first ?? '').trim();
  return /^(?:flowchart|graph)\b/i.test(t) ? 'flowchart' : /^sequenceDiagram\b/.test(t) ? 'sequence' : /^erDiagram\b/.test(t) ? 'er' : null;
}

/**
 * A Mermaid source as SVG: { ok: true, kind, svg } or { ok: false, kind, reason }. Never throws. The SVG has a white
 * background, no script, no link, no external reference and no style element; its notes say what was left out.
 */
export function renderMermaid(source) {
  if (typeof source !== 'string') return { ok: false, kind: null, reason: 'there is no diagram text' };
  if (Buffer.byteLength(source, 'utf8') > L.bytes) return { ok: false, kind: null, reason: `the diagram is larger than ${L.bytes / 1024} KB` };
  let kind = null;
  try {
    const rows = sourceLines(source); if (!rows.length) no('the diagram is empty');
    kind = diagramKind(rows[0]); if (!kind) no(`only flowcharts, sequence diagrams and ER diagrams are drawn, and this one starts with "${cleanLabel(rows[0], 40)}"`);
    const [parse, draw] = KINDS[kind];
    return { ok: true, kind, svg: draw(parse(rows)) };
  } catch (e) {
    if (e instanceof Unsupported) return { ok: false, kind, reason: e.message };
    return { ok: false, kind, reason: 'the diagram could not be read' };
  }
}

/** The text shown instead of a diagram that is not drawn: why, and the source unchanged. */
export const diagramFallback = (r, source) => `Not drawn: ${r.reason}. DevPilot draws flowcharts, sequence diagrams and ER diagrams in a simple form; anything else is shown as its Mermaid source.\n\n${String(source ?? '').slice(0, L.bytes)}`;
