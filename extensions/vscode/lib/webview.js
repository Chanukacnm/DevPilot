'use strict';
// The artifact preview: a webview panel that frames one stored design file from the project's status service.
// Pure functions, tested with Node's own test runner: the panel's state, its HTML, its content security policy and the
// check of every message the panel sends. The artifact itself runs in a sandboxed frame with an opaque origin; the panel's
// own small script is the only one with a nonce. No message can approve anything or reach the plugin's command-line tool.

const { changeText } = require('./model');

const DEVICES = { desktop: 1280, tablet: 834, mobile: 390 };
const ARTIFACT_ID = /^[a-z][a-z0-9-]{0,40}$/;
const SCREEN = /^S-\d{1,5}$/;
const APPROVAL = /^A-\d{1,6}$/;
const NONCE = /^[A-Za-z0-9]{16,64}$/;

/** The messages a panel may send, with the type of each field. Anything else is dropped. */
const MESSAGES = {
  setDevice: { device: (x) => typeof x === 'string' && Object.hasOwn(DEVICES, x) },
  setTheme: { theme: (x) => x === 'light' || x === 'dark' },
  setScreen: { screen: (x) => typeof x === 'string' && (x === '' || SCREEN.test(x)) },
  setVersion: { version: (x) => Number.isInteger(x) && x >= 1 && x <= 999_999 },
  copyApprove: {},
  copyReject: {},
};

/** A copy of a valid message, or null. Exactly the fields of its type, each of the right type; no other type is known. */
function validateMessage(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const proto = Object.getPrototypeOf(m); if (proto !== Object.prototype && proto !== null) return null;
  if (typeof m.type !== 'string' || !Object.hasOwn(MESSAGES, m.type)) return null;
  const spec = MESSAGES[m.type]; const keys = Object.keys(m);
  if (Object.getOwnPropertySymbols(m).length || keys.length !== Object.keys(spec).length + 1) return null;
  const out = { type: m.type };
  for (const k of keys) { if (k === 'type') continue; if (!Object.hasOwn(spec, k) || !spec[k](m[k])) return null; out[k] = m[k]; }
  return out;
}

const portOk = (port) => Number.isInteger(port) && port >= 1 && port <= 65_535;
/** The panel's policy: nothing but frames and pictures from the artifact path of this port, and its own nonce for style and script. */
function artifactCsp(port, nonce) {
  if (!portOk(port)) throw new Error('Not a port');
  if (!NONCE.test(String(nonce))) throw new Error('Not a nonce');
  const base = `http://127.0.0.1:${port}/artifact/`;
  return `default-src 'none'; frame-src ${base}; img-src ${base} data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
}

const clip = (s, n = 120) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n) : '');
const list = (x) => (Array.isArray(x) ? x : []);
const safePath = (p) => typeof p === 'string' && p.length <= 300 && /^[\w.-]+(?:\/[\w.-]+)*$/.test(p) && !p.split('/').some((s) => s === '..' || s === '.');

/**
 * What one panel shows, from the design answer and the overview: only checked IDs, numbers and short texts.
 * view: { v, file, screen, device, theme } as the user left it. Null when the artifact or version is unknown.
 */
function panelState({ design, overview, id, view = {}, labels = null }) {
  if (!ARTIFACT_ID.test(String(id))) return null;
  const a = list(design?.artifacts).find((x) => x?.id === id); if (!a) return null;
  const versions = list(a.versions).filter((v) => Number.isInteger(v?.v));
  const v = versions.find((x) => x.v === view.v) ?? versions.find((x) => x.v === a.current) ?? versions.at(-1); if (!v) return null;
  const files = list(v.files).filter((f) => safePath(f?.path)).map((f) => ({ path: f.path, type: clip(f.type, 20) }));
  const pick = files.find((f) => f.path === view.file) ?? files.find((f) => f.type === 'html') ?? files.find((f) => f.type === 'svg') ?? files[0] ?? null;
  const approval = APPROVAL.test(String(v.approval ?? '')) ? v.approval : null;
  // The manifest is written apart from the state, so the ID it names could belong to another request. The answer is offered
  // only for a pending design request that asks about exactly this artifact version.
  const pending = v.status === 'awaiting-approval' && !!approval && list(overview?.approvals).some((x) => x?.id === approval && x.kind === 'design' && x.items?.artifacts && typeof x.items.artifacts === 'object' && Object.hasOwn(x.items.artifacts, id) && x.items.artifacts[id] === v.v);
  const trace = design?.trace ?? {}; const shots = new Map(list(design?.visualTests).filter((x) => SCREEN.test(String(x?.screen)) && ARTIFACT_ID.test(String(x?.artifact)) && Number.isInteger(x?.v) && safePath(x?.path)).map((x) => [x.screen, { artifact: x.artifact, v: x.v, path: x.path }]));
  const screens = id === 'ui-design' ? list(v.ids?.screens).filter((s) => SCREEN.test(String(s))).map((s) => {
    const x = labels?.screens?.get?.(s);
    return { id: s, title: clip(x?.title, 120), requirements: list(x?.requirements).map((r) => clip(r, 20)), tasks: list(trace.screens?.[s]).filter((t) => typeof t?.id === 'string').map((t) => ({ id: clip(t.id, 20), status: clip(t.status, 40) })), shot: shots.get(s) ?? null };
  }) : [];
  // The design review of this artifact, next to it: short texts only, shown with textContent like everything else here.
  const r = a.review && typeof a.review === 'object' ? a.review : null;
  const review = r ? { title: clip(r.title, 80), status: clip(r.status, 30), rounds: Number.isInteger(r.rounds) ? r.rounds : 0, verdict: clip(r.verdict, 30), reviewed: typeof r.at === 'string',
    findings: list(r.findings).slice(0, 30).map((f) => ({ severity: clip(f?.severity, 20), title: clip(f?.title, 300), expected: clip(f?.expected, 600), actual: clip(f?.actual, 600), correction: clip(f?.correction, 600) })) } : null;
  return {
    artifact: { id, title: clip(a.title, 80) || id }, current: a.current, v: v.v, status: clip(v.status, 30), approval, pending,
    versions: versions.map((x) => ({ v: x.v, status: clip(x.status, 30) })), files, file: pick?.path ?? null, change: changeText(v), summary: clip(v.summary, 500), review,
    screens, screen: screens.some((s) => s.id === view.screen) ? view.screen : '',
    device: Object.hasOwn(DEVICES, view.device) ? view.device : 'desktop', theme: view.theme === 'light' || view.theme === 'dark' ? view.theme : 'dark',
  };
}

// The panel's own script. It builds the page from the state with textContent only, and sends the messages listed above.
const SCRIPT = `(() => {
'use strict';
const vscode = acquireVsCodeApi();
const st = JSON.parse(document.getElementById('state').textContent);
const W = { desktop: 1280, tablet: 834, mobile: 390 }; const H = 760;
const el = (t, attrs = {}, ...kids) => { const e = document.createElement(t); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); for (const k of kids) if (k !== null && k !== undefined && k !== '') e.append(k); return e; };
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
const url = (a, v, p) => st.origin + '/artifact/' + encodeURIComponent(a) + '/' + Number(v) + '/' + enc(p);
const isHtml = (p) => /\\.html?$/i.test(p);
const isMermaid = (p) => /\\.mmd$/i.test(p);
let frame = null; let shown = '';
function frameUrl() { let u = url(st.artifact.id, st.v, st.file); if (isMermaid(st.file)) return u + '?view=svg'; if (isHtml(st.file)) { const h = new URLSearchParams({ theme: st.theme }); if (st.screen) h.set('screen', st.screen); u += '#' + h.toString(); } return u; }
function fit() {
  if (!frame) return; const box = document.getElementById('stage'); const w = isHtml(st.file) ? W[st.device] : box.clientWidth; const k = Math.min(1, (box.clientWidth || w) / w);
  frame.style.width = w + 'px'; frame.style.height = H + 'px'; frame.style.transform = 'scale(' + k + ')'; box.style.height = Math.ceil(H * k) + 'px';
}
function show() {
  const box = document.getElementById('stage'); if (!st.file) { box.replaceChildren(el('p', {}, 'This version has no file to show.')); return; }
  const u = frameUrl();
  if (!frame || frame.dataset.file !== st.file) { frame = el('iframe', { sandbox: isHtml(st.file) ? 'allow-scripts' : '', title: st.file, referrerpolicy: 'no-referrer' }); frame.dataset.file = st.file; box.replaceChildren(frame); shown = ''; }
  if (u !== shown) { shown = u; frame.src = u; } fit();
}
function seg(name, values, current, pick) {
  const g = el('span', { class: 'seg', role: 'group', 'aria-label': name });
  for (const [k, text] of values) { const b = el('button', { type: 'button', 'aria-pressed': String(k === current) }, text); b.addEventListener('click', () => pick(k)); g.append(b); }
  return g;
}
function select(name, values, current, pick) {
  const s = el('select', { 'aria-label': name }); for (const [k, text] of values) { const o = el('option', { value: String(k) }, text); o.selected = String(k) === String(current); s.append(o); }
  s.addEventListener('change', () => pick(s.value)); return s;
}
function draw() {
  const html = isHtml(st.file || '');
  const tools = document.getElementById('tools'); tools.replaceChildren(
    html ? seg('Device width', [['desktop', 'Desktop 1280'], ['tablet', 'Tablet 834'], ['mobile', 'Mobile 390']], st.device, (k) => { st.device = k; vscode.postMessage({ type: 'setDevice', device: k }); draw(); }) : '',
    html ? seg('Theme', [['light', 'Light'], ['dark', 'Dark']], st.theme, (k) => { st.theme = k; vscode.postMessage({ type: 'setTheme', theme: k }); draw(); }) : '',
    html && st.screens.length ? select('Screen', [['', 'As it opens'], ...st.screens.map((s) => [s.id, s.id + (s.title ? ' ' + s.title : '')])], st.screen, (k) => { st.screen = k; vscode.postMessage({ type: 'setScreen', screen: k }); draw(); }) : '',
    select('Version', st.versions.map((x) => [x.v, 'v' + x.v + ' · ' + x.status.replaceAll('-', ' ') + (x.v === st.current ? ' (current)' : '')]), st.v, (k) => vscode.postMessage({ type: 'setVersion', version: Number(k) })),
    st.files.length > 1 ? select('File', st.files.map((f) => [f.path, f.path]), st.file, (k) => { st.file = k; draw(); }) : '');
  const ap = document.getElementById('approval');
  const copy = el('button', { type: 'button', class: 'primary' }, 'Copy approval command'); copy.disabled = !st.pending; copy.addEventListener('click', () => vscode.postMessage({ type: 'copyApprove' }));
  const reject = el('button', { type: 'button' }, 'Request changes…'); reject.disabled = !st.pending; reject.addEventListener('click', () => vscode.postMessage({ type: 'copyReject' }));
  ap.replaceChildren(el('span', { class: 'badge ' + st.status }, st.status.replaceAll('-', ' ')), ' ', st.pending ? 'Waiting for your answer in Claude Code (' + st.approval + ').' : st.approval ? 'Approval ' + st.approval + '.' : 'No approval asked for this version.', ' ', copy, ' ', reject);
  const ch = document.getElementById('changes');
  ch.replaceChildren(el('p', {}, el('b', {}, 'v' + st.v + ': '), st.change || 'No change summary.', st.summary ? el('span', { class: 'soft' }, ' ' + st.summary) : ''),
    isMermaid(st.file || '') ? el('p', { class: 'soft' }, 'Drawn by the simple built-in DevPilot renderer (flowchart, sequence and ER diagrams). Anything else is shown as its Mermaid source, with the reason.') : '');
  show(); drawScreens(); drawReview();
}
function drawReview() {
  const box = document.getElementById('review'); const r = st.review; if (!r) { box.replaceChildren(); return; }
  const items = r.findings.map((f) => el('li', {}, el('b', {}, f.severity + ' '), f.title, el('div', { class: 'soft' }, 'Expected: ' + f.expected + ' Found: ' + f.actual + (f.correction ? ' Correction: ' + f.correction : ''))));
  box.replaceChildren(el('h2', {}, r.title + ' (' + r.rounds + ' round' + (r.rounds === 1 ? '' : 's') + (r.verdict ? ', latest verdict: ' + r.verdict.replaceAll('_', ' ') : '') + ')'), items.length ? el('ul', {}, ...items) : el('p', { class: 'soft' }, r.reviewed ? 'No findings in the latest round.' : 'Not reviewed yet.'));
}
function drawScreens() {
  const box = document.getElementById('screens'); if (!st.screens.length) { box.replaceChildren(); return; }
  const rows = st.screens.map((s) => {
    const go = el('button', { type: 'button', class: 'link' }, s.id); go.addEventListener('click', () => { st.screen = s.id; vscode.postMessage({ type: 'setScreen', screen: s.id }); draw(); });
    return el('tr', {}, el('td', {}, go), el('td', {}, s.title), el('td', {}, s.requirements.join(', ')), el('td', {}, s.tasks.map((t) => t.id + ' ' + t.status).join(', ') || 'no task yet'), el('td', {}, s.shot ? 'visual test v' + s.shot.v : 'no visual test yet'));
  });
  const cur = st.screens.find((s) => s.id === st.screen);
  const shot = cur ? (cur.shot ? el('iframe', { sandbox: '', class: 'shot', title: 'Latest visual test of ' + cur.id, referrerpolicy: 'no-referrer', src: url(cur.shot.artifact, cur.shot.v, cur.shot.path) }) : el('p', { class: 'soft' }, cur.id + ': no visual test yet.')) : el('p', { class: 'soft' }, 'Choose a screen to compare the approved design with the latest visual test.');
  box.replaceChildren(el('h2', {}, 'Approved vs implemented'), el('table', {}, el('tr', {}, ...['Screen', 'Title', 'Requirements', 'Tasks', 'Visual test'].map((h) => el('th', {}, h))), ...rows), shot);
}
addEventListener('resize', fit); draw();
})();`;

const STYLE = `
body { margin: 0; padding: 10px 16px 24px; color: var(--vscode-foreground); background: var(--vscode-editor-background); font: var(--vscode-font-size, 13px)/1.5 var(--vscode-font-family, system-ui); }
h1 { font-size: 15px; margin: 0 0 4px; } h2 { font-size: 13px; margin: 18px 0 6px; } .soft { color: var(--vscode-descriptionForeground); }
#tools, #approval { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; margin: 8px 0; }
.seg { display: inline-flex; border: 1px solid var(--vscode-panel-border, #8884); border-radius: 4px; overflow: hidden; }
button { font: inherit; color: var(--vscode-button-secondaryForeground, inherit); background: var(--vscode-button-secondaryBackground, transparent); border: 0; padding: 3px 10px; cursor: pointer; }
button.primary, .seg button[aria-pressed="true"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:disabled { opacity: .5; cursor: default; } button.link { background: none; color: var(--vscode-textLink-foreground); padding: 0; }
button:focus-visible, select:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
select { font: inherit; color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); border: 1px solid var(--vscode-dropdown-border, transparent); padding: 2px 4px; }
.badge { border: 1px solid currentColor; border-radius: 9px; padding: 0 8px; font-size: 12px; } .badge.approved { color: var(--vscode-testing-iconPassed, #3a3); } .badge.awaiting-approval { color: var(--vscode-editorWarning-foreground, #c80); } .badge.rejected { color: var(--vscode-errorForeground, #c33); }
#stage { overflow: hidden; border: 1px solid var(--vscode-panel-border, #8884); background: #fff; }
#stage iframe { display: block; border: 0; background: #fff; transform-origin: 0 0; } iframe.shot { width: 100%; height: 420px; border: 1px solid var(--vscode-panel-border, #8884); background: #fff; margin-top: 8px; }
table { border-collapse: collapse; width: 100%; } th { text-align: left; font-weight: 500; color: var(--vscode-descriptionForeground); } th, td { padding: 3px 10px 3px 0; border-top: 1px solid var(--vscode-panel-border, #8884); vertical-align: top; }
`;

const jsonForScript = (x) => JSON.stringify(x).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The whole panel. The state goes in as JSON that no script runs; the panel's script reads it. */
function panelHtml({ port, nonce, state }) {
  const csp = artifactCsp(port, nonce);
  const data = { ...state, origin: `http://127.0.0.1:${port}` };
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(state.artifact.title)}</title>
<style nonce="${nonce}">${STYLE}</style>
</head><body>
<h1>${esc(state.artifact.title)}, version ${Number(state.v)}</h1>
<div class="soft">Stored design, shown sandboxed: it cannot reach VS Code, the project or the network. Approving is done only by typing in Claude Code.</div>
<div id="approval"></div>
<div id="tools"></div>
<div id="changes"></div>
<div id="stage"></div>
<div id="review"></div>
<div id="screens"></div>
<script type="application/json" id="state">${jsonForScript(data)}</script>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
}

/** A panel without a connection or without the artifact: text only, and no script at all. */
function messageHtml(text) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><title>DevPilot</title></head><body><p>${esc(text)}</p></body></html>`;
}

module.exports = { DEVICES, MESSAGES, validateMessage, artifactCsp, panelState, panelHtml, messageHtml, safePath };
