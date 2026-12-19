// The built-in diagram renderer: a small part of Mermaid drawn as SVG with every label escaped, no script, no link and no
// external reference, a bounded input, and a fallback to the source text for anything it does not draw.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DIAGRAM_LIMITS, cleanLabel, diagramFallback, diagramKind, renderMermaid } from '../src/lib/diagram.mjs';

/** Every tag of the SVG, with its attributes: only these elements and attributes may appear, and only fixed URLs. */
const ELEMENTS = new Set(['svg', 'title', 'defs', 'marker', 'path', 'rect', 'g', 'text', 'line', 'polygon', 'ellipse']);
const ATTRIBUTES = new Set(['xmlns', 'width', 'height', 'viewBox', 'role', 'id', 'refX', 'refY', 'markerWidth', 'markerHeight', 'orient', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'rx', 'ry', 'points', 'opacity', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'marker-end']);
function assertSafe(svg, what) {
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" /, what);
  for (const [tag] of svg.matchAll(/<[^>]*>/g)) {
    const name = /^<\/?([a-zA-Z]+)/.exec(tag)?.[1]; assert.ok(ELEMENTS.has(name), `${what}: element ${name} in ${tag}`);
    for (const [, attr, value] of tag.matchAll(/\s([\w:-]+)="([^"]*)"/g)) {
      assert.ok(ATTRIBUTES.has(attr), `${what}: attribute ${attr} in ${tag}`);
      if (attr === 'marker-end') assert.match(value, /^url\(#(?:arrow|open)\)$/, what);
      if (attr === 'xmlns') assert.equal(value, 'http://www.w3.org/2000/svg');
      if (!['xmlns', 'font-family', 'marker-end', 'd', 'points', 'viewBox', 'stroke-dasharray'].includes(attr)) assert.match(value, /^(?:-?[\d.]+|#[0-9a-f]{6}|#444|#999|#888|#666|[a-z-]+|none)$/, `${what}: ${attr}="${value}"`);
    }
  }
  // Markup is only what the renderer writes; whatever the source said is in text nodes, with < > " ' & escaped.
  const tags = svg.match(/<[^>]*>/g).join('');
  assert.doesNotMatch(tags, /<script|<style|<a[\s>]|<image|<foreignObject|<use|href|javascript:|data:|https?:\/\/(?!www\.w3\.org\/2000\/svg")/i, what);
  for (const t of svg.split(/<[^>]*>/)) assert.doesNotMatch(t, /[<>"']|&(?!(?:amp|lt|gt|quot|#39);)/, `${what}: text ${t}`);
}

const FLOW = 'flowchart LR\n  user[User] --> app(Leave app)\n  app -->|reads and writes| db[(Database)]\n  app -.-> mail{{Mail}}\n  app == audit ==> log>Audit log]\n  db --- app';
const SEQUENCE = 'sequenceDiagram\n  autonumber\n  participant U as Staff member\n  actor M as Manager\n  U->>+API: POST /leave\n  API-->>-U: 201 Created\n  Note over U,API: Checked on the server\n  loop Every morning\n    API-)M: Reminder\n  end\n  alt approved\n    M->>API: approve\n  else rejected\n    M--xAPI: reject\n  end';
const ER = 'erDiagram\n  EMPLOYEE ||--o{ LEAVE_REQUEST : files\n  LEAVE_REQUEST {\n    uuid id PK\n    uuid employee_id FK "who asked"\n    date start\n  }\n  MANAGER }|..|{ EMPLOYEE : manages';

test('flowcharts, sequence diagrams and ER diagrams are drawn as SVG with only fixed elements and attributes', () => {
  for (const [src, kind, words] of [[FLOW, 'flowchart', ['User', 'Leave app', 'reads and writes', 'Database', 'Mail', 'audit', 'Audit log']], [SEQUENCE, 'sequence', ['Staff member', 'Manager', '1. POST /leave', '2. 201 Created', 'Checked on the server', 'loop [Every morning]', 'alt [approved]', 'else [rejected]']], [ER, 'er', ['EMPLOYEE', 'LEAVE_REQUEST', 'uuid id PK', 'uuid employee_id FK', 'files', '0..*', '1..*', 'manages']]]) {
    const r = renderMermaid(src); assert.equal(r.ok, true, `${kind}: ${r.reason}`); assert.equal(r.kind, kind); assertSafe(r.svg, kind);
    for (const w of words) assert.ok(r.svg.includes(`>${w}<`) || r.svg.includes(w), `${kind} shows ${w}`);
  }
  assert.equal(diagramKind('graph TD'), 'flowchart'); assert.equal(diagramKind('sequenceDiagram'), 'sequence'); assert.equal(diagramKind('erDiagram'), 'er'); assert.equal(diagramKind('pie'), null);
  // Several statements on one line, groups of nodes, longer links and a cycle are all drawn; the cycle does not loop forever.
  const r = renderMermaid('graph TD;\n  A-->B; B-->C; C-->A\n  A & B --> D\n  D ---> E\n  E -- yes --> A\n  A-->A');
  assert.equal(r.ok, true, r.reason); for (const x of ['A', 'B', 'C', 'D', 'E']) assert.match(r.svg, new RegExp(`>${x}</text>`)); assert.match(r.svg, /Flowchart: 5 nodes, 8 links/);
});

test('labels are text: script, javascript: links, event attributes and broken markup in any label never become markup', () => {
  const evil = ['<script>alert(1)</script>', 'javascript:alert(1)', '" onload="alert(1)', "' onclick='alert(1)", '<img src=x onerror=alert(1)>', '</text><script>alert(1)</script>', '<a href="https://evil.example">x</a>', '&lt;b&gt;', 'url(https://evil.example/x.png)', '<foreignObject><iframe src="https://evil.example"/></foreignObject>'];
  for (const e of evil) {
    const cases = [`flowchart TD\n  a["${e.replaceAll('"', '#quot;')}"] -->|${e.replaceAll('|', '')}| b(${e.replace(/[()"]/g, '')})`, `sequenceDiagram\n  participant A as ${e}\n  A->>B: ${e}\n  Note right of B: ${e}\n  loop ${e}\n  B-->>A: ok\n  end`, `erDiagram\n  A ||--o{ B : "${e.replaceAll('"', '')}"\n  A {\n    string name "${e.replaceAll('"', '')}"\n  }`];
    for (const src of cases) { const r = renderMermaid(src); assert.equal(r.ok, true, `${src}: ${r.reason}`); assertSafe(r.svg, src); }
  }
  const r = renderMermaid('flowchart TD\n  a["<script>alert(1)</script>"] --> b');
  assert.match(r.svg, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/); assert.doesNotMatch(r.svg, /<script/);
  // Click actions and styles are never applied: no link, no colour from the source, and a note says so.
  const c = renderMermaid('flowchart TD\n  a --> b\n  click a "javascript:alert(1)" "tip"\n  click b href "https://evil.example"\n  style a fill:url(https://evil.example/x)\n  classDef x fill:#f00\n  linkStyle 0 stroke:red');
  assert.equal(c.ok, true, c.reason); assertSafe(c.svg, 'click'); assert.match(c.svg, /Click actions and links are never applied/); assert.match(c.svg, /Colours and classes are not applied/); assert.doesNotMatch(c.svg, /#f00|red|evil/);
  assert.equal(cleanLabel('a\u0000b\u2028c<br/>d'), 'a b c d'); assert.equal(cleanLabel('x'.repeat(500)).length, DIAGRAM_LIMITS.label);
});

test('the input is bounded: too large, too long a line, too many nodes or entities is not drawn, and the reason says which', () => {
  const big = `flowchart TD\n${'  a --> b\n'.repeat(Math.ceil(DIAGRAM_LIMITS.bytes / 10) + 10)}`;
  assert.deepEqual(renderMermaid(big), { ok: false, kind: null, reason: 'the diagram is larger than 64 KB' });
  assert.match(renderMermaid(`flowchart TD\n  a["${'x'.repeat(DIAGRAM_LIMITS.line)}"]`).reason, /longer than 1000 characters/);
  assert.match(renderMermaid(`flowchart TD\n${Array.from({ length: DIAGRAM_LIMITS.nodes + 1 }, (_, i) => `  n${i}`).join('\n')}`).reason, /more than 150 nodes/);
  assert.match(renderMermaid(`erDiagram\n${Array.from({ length: DIAGRAM_LIMITS.entities + 1 }, (_, i) => `  E${i}`).join('\n')}`).reason, /more than 60 entities/);
  assert.match(renderMermaid(`sequenceDiagram\n${Array.from({ length: DIAGRAM_LIMITS.participants + 1 }, (_, i) => `  participant P${i}`).join('\n')}`).reason, /more than 30 participants/);
  // Long labels are clipped, so the drawing stays small.
  const r = renderMermaid(`flowchart TD\n  a["${'word '.repeat(150)}"]`); assert.equal(r.ok, true); assert.ok(r.svg.length < 3000, `${r.svg.length}`);
  // Hostile input of the largest allowed size is handled quickly: the parsers read each line once.
  const t0 = process.hrtime.bigint();
  for (const src of [`flowchart TD\n${`  ${'['.repeat(900)}\n`.repeat(60)}`, `flowchart TD\n${`  a${'-'.repeat(900)}\n`.repeat(60)}`, `sequenceDiagram\n${`  A${' '.repeat(900)}->>B\n`.repeat(60)}`, `erDiagram\n${`  A ${'|'.repeat(900)}\n`.repeat(60)}`, `flowchart TD\n${`  a -- ${'-'.repeat(890)}\n`.repeat(60)}`, `flowchart TD\n${'  a["'.repeat(200)}`]) assert.equal(typeof renderMermaid(src).ok, 'boolean');
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 2000, 'hostile input is handled in linear time');
});

test('what is not drawn comes back with its reason, and the fallback shows the source unchanged', () => {
  const no = { pie: 'pie title Pets\n  "Dogs" : 386', gantt: 'gantt\n  title A', class: 'classDiagram\n  A <|-- B', unclosed: 'flowchart TD\n  a[open', quote: 'flowchart TD\n  a["open] --> b', sub: 'flowchart TD\n  subgraph X\n  a --> b', end: 'flowchart TD\n  end', both: 'flowchart TD\n  a <--> b', words: 'flowchart TD\n  this is not a link', seq: 'sequenceDiagram\n  A =>> B: x', block: 'sequenceDiagram\n  loop x\n  A->>B: y', er: 'erDiagram\n  A {\n    string', empty: '%% nothing here\n\n', front: '---\ntitle: x\n---\npie' };
  for (const [what, src] of Object.entries(no)) { const r = renderMermaid(src); assert.equal(r.ok, false, what); assert.equal(typeof r.reason, 'string', what); assert.ok(r.reason.length > 5 && r.reason.length < 200, `${what}: ${r.reason}`); }
  assert.match(renderMermaid(no.pie).reason, /only flowcharts, sequence diagrams and ER diagrams are drawn, and this one starts with "pie title Pets"/);
  assert.match(renderMermaid(no.unclosed).reason, /not closed/); assert.match(renderMermaid(no.sub).reason, /subgraph is not closed/);
  for (const x of [null, undefined, 42, {}, ['graph TD'], Buffer.from('graph TD')]) assert.equal(renderMermaid(x).ok, false);
  const text = diagramFallback(renderMermaid(no.pie), no.pie); assert.match(text, /^Not drawn: only flowcharts/); assert.ok(text.endsWith(no.pie)); assert.match(text, /shown as its Mermaid source/);
  // Comments, directives and front matter are skipped; groups are named in a note instead of being drawn wrongly.
  const ok = renderMermaid('---\ntitle: Data flow\n---\n%%{init: {"theme": "dark"}}%%\nflowchart LR\n  subgraph backend [Back end]\n    api --> db\n  end\n  web --> api');
  assert.equal(ok.ok, true, ok.reason); assert.match(ok.svg, /Groups are not drawn as boxes: Back end\./); assertSafe(ok.svg, 'groups');
});
