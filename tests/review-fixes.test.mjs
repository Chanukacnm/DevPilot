// Fixes of an independent review: the design settings in the scope approval (1), SVG drawings that could run code or
// reach out (5), expected images bound to their recorded hashes (4) and a design history the manifest does not list (8).
// Findings 2, 3 and the engine side of 1 and 8 are tested in design.test.mjs; 7 in supply.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeProject, tempDir, write } from './helpers.mjs';
import { activeWorkflow, normaliseConfig, policyFingerprint, withDesignPolicy } from '../src/lib/config.mjs';
import { hashOf, sha256 } from '../src/lib/util.mjs';
import { initProject, unsafeSvg } from '../src/lib/bootstrap.mjs';
import { createContext } from '../src/lib/context.mjs';
import { readManifest, snapshotArtifact, versionFolders } from '../src/lib/artifacts.mjs';
import { runChecks, selectChecks, visualProblems } from '../src/lib/testing.mjs';
import { correctedOnly, isBlocking } from '../src/lib/review.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---- 1: the design settings are part of the approved policies ----
/** The fingerprint as it was computed before the design settings counted, when an unset workspace.strategy meant worktree. */
function earlier(c) {
  const { pollSeconds, backoffSeconds, retries, simulatedStore, ...delivery } = c.delivery; const workflow = activeWorkflow(c);
  const { minReviews, maxRounds, ...review } = c.review; /* the review policy in the words it had then */
  const { deliveryEvidence, ...tests } = c.tests; /* a setting added later did not exist then */ if (deliveryEvidence !== 'content') tests.deliveryEvidence = deliveryEvidence;
  return hashOf({ mode: c.mode, review, workspace: c.workspace.strategySet ? c.workspace.strategy : 'worktree', maxWorkers: c.concurrency.maxWorkers, commits: c.commits, delivery, tests, team: c.team.enabled ? [c.team.remote, c.team.branch] : false, capabilities: c.capabilities, ...(workflow !== 'auto' ? { workflow } : {}) });
}

test('the design settings count in the scope approval only with design first or design stages; other projects keep their fingerprint (review finding 1)', () => {
  const plain = normaliseConfig({ schema: 1 }); const noStages = { stages: { plan: { id: 'plan' }, 'plan-review': { id: 'plan-review' } } };
  assert.equal(plain.design.firstEnabled, false);
  assert.equal(policyFingerprint(plain), earlier(plain), 'a configuration without design keys has the fingerprint it had');
  assert.equal(policyFingerprint(plain, noStages), earlier(plain), 'and so does a project without design stages');
  assert.equal(policyFingerprint(plain, { stages: {} }), earlier(plain));
  const on = normaliseConfig({ schema: 1, design: { firstEnabled: true } }); const off = normaliseConfig({ schema: 1, design: { firstEnabled: false } });
  const designed = { stages: { 'ux-review': { id: 'ux-review', design: true, gate: 'design', status: 'done' } } };
  assert.notEqual(policyFingerprint(on), policyFingerprint(off), 'turning design first off is a change of policy');
  assert.notEqual(policyFingerprint(off, designed), policyFingerprint(on, designed), 'also when the project already has design stages');
  assert.notEqual(policyFingerprint(off, designed), earlier(off), 'a designed project counts its design settings with design first off');
  assert.notEqual(policyFingerprint(on, designed), policyFingerprint(normaliseConfig({ schema: 1, design: { firstEnabled: true, gates: ['requirements'] } }), designed), 'the gates count');
  assert.notEqual(policyFingerprint(on, designed), policyFingerprint(normaliseConfig({ schema: 1, design: { firstEnabled: true, interface: 'none' } }), designed), 'the interface counts');
  // A capability task's context has a fingerprint made without the state; the design part is added to it the same way.
  for (const c of [on, off, plain]) for (const d of [designed, noStages]) assert.equal(withDesignPolicy(policyFingerprint(c), c, d), policyFingerprint(c, d));
});

// ---- 5: drawings that could run code or reach out ----
test('an SVG drawing with a script, handler, outside address or import is refused, also when prefixed or encoded (review finding 5)', () => {
  const svg = (body, attrs = '') => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"${attrs}>${body}</svg>`;
  const bad = {
    'prefixed script': svg('<s:script xmlns:s="http://www.w3.org/2000/svg">alert(1)</s:script>'),
    'prefixed foreign object': svg('<svg:foreignObject><div/></svg:foreignObject>'),
    iframe: svg('<iframe src="x"/>'), embed: svg('<embed src="x"/>'), object: svg('<x:object data="x"/>'),
    'set to a javascript link': svg('<a><set attributeName="href" to="javascript:alert(1)"/><text>x</text></a>'),
    'set of an xlink:href': svg('<a><set attributeName="xlink:href" to="#ok"/></a>'),
    'animate values': svg('<a><animate attributeName="x" values="0;https://x.invalid/p"/></a>'),
    'event handler': svg('<rect onclick="alert(1)"/>'), 'prefixed event handler': svg('<rect x:onload="alert(1)"/>'), 'handler on the root': svg('', ' onload="alert(1)"'),
    'style url to the network': svg('<rect style="fill:url(https://x.invalid/a.svg#p)"/>'),
    'fill url to a file': svg('<rect fill="url(other.svg#p)"/>'),
    '@import in a style': svg('<style>@import url(https://x.invalid/a.css);</style>'),
    '@import without url': svg('<style>@import "a.css";</style>'),
    'external href': svg('<image href="https://x.invalid/a.png"/>'), 'data href': svg('<image xlink:href="data:image/png;base64,AAAA"/>'),
    'encoded javascript': svg('<a><set attributeName="x" to="&#106;avascript:alert(1)"/></a>'),
    'javascript split by a tab': svg('<a><animate attributeName="x" values="java&#9;script:alert(1)"/></a>'),
    'data text/html': svg('<a><set attributeName="x" to="data:text/html,&lt;script&gt;"/></a>'),
    'entity declaration': `<!DOCTYPE svg [<!ENTITY a "javascript:alert(1)">]>${svg('<a><set attributeName="x" to="&a;"/></a>')}`,
  };
  for (const [name, text] of Object.entries(bad)) assert.ok(unsafeSvg(text), name);
  const fine = svg('<defs><linearGradient id="g"/><marker id="m"/></defs><style>.a { fill: url(#g); font-family: "trebuchet ms"; }</style><rect class="a" fill="url(#g)" style="fill:url(\'#g\')" marker-end="url(#m)"/><use xlink:href="#g"/><a href="#top"><text>Leave request</text></a><animate attributeName="opacity" from="0" to="1" begin="0s" dur="1s"/>');
  assert.equal(unsafeSvg(fine), null, 'references inside the drawing, styles and plain animations are fine');
  assert.equal(unsafeSvg(svg('')), null);
});

// ---- 8: the design history and its index ----
const PROTOTYPE = '<!doctype html><div>Prototype with made-up data.</div><main data-screen="S-1"></main>';
function uiProject(t) {
  const root = tempDir(t); initProject(root, { name: 'x', idea: 'y', settings: { capabilities: { enabled: false } }, design: true });
  const doc = (n, x) => write(root, `.devpilot/docs/design/${n}`, typeof x === 'string' ? x : JSON.stringify(x));
  doc('screens.json', { screens: [{ id: 'S-1', title: 'A', route: '/' }] }); doc('components.json', { components: [] }); doc('tokens.json', { tokens: {} }); doc('prototype/index.html', PROTOTYPE);
  return { root, doc, manifest: path.join(root, '.devpilot', 'artifacts', 'manifest.json'), v: (n, f = 'screens.json') => path.join(root, '.devpilot', 'artifacts', 'ui-design', `v${n}`, f) };
}

test('a snapshot never deletes a version folder the manifest does not list: it refuses, or takes over an identical crash copy (review finding 8)', (t) => {
  // The manifest is lost: v1 is still there, and the next snapshot would have been v1 again.
  const a = uiProject(t); assert.equal(snapshotArtifact(a.root, 'ui-design').version.v, 1); const kept = fs.readFileSync(a.v(1), 'utf8');
  fs.rmSync(a.manifest); a.doc('screens.json', { screens: [{ id: 'S-1', title: 'B', route: '/' }] });
  assert.throws(() => snapshotArtifact(a.root, 'ui-design'), (e) => e.code === 'DESIGN_HISTORY' && /history and its index disagree/.test(e.message) && /v1/.test(e.message) && /manifest is missing/.test(e.message));
  assert.equal(fs.readFileSync(a.v(1), 'utf8'), kept); assert.deepEqual(versionFolders(a.root, 'ui-design'), [1]); assert.equal(fs.existsSync(a.manifest), false);
  // A manifest DevPilot cannot read is not overwritten either.
  fs.writeFileSync(a.manifest, JSON.stringify({ version: 2, artifacts: {} })); assert.throws(() => snapshotArtifact(a.root, 'ui-design'), /not a manifest DevPilot can read/);
  // A crash after the copy and before the manifest was written leaves v2 with exactly these files: it is taken over.
  const b = uiProject(t); snapshotArtifact(b.root, 'ui-design'); b.doc('screens.json', { screens: [{ id: 'S-1', title: 'C', route: '/' }] });
  const m = readManifest(b.root); const made = snapshotArtifact(b.root, 'ui-design'); assert.equal(made.version.v, 2);
  fs.writeFileSync(b.manifest, JSON.stringify(m)); const ino = fs.statSync(b.v(2)).ino;
  const again = snapshotArtifact(b.root, 'ui-design'); assert.equal(again.created, true); assert.equal(again.version.v, 2); assert.equal(fs.statSync(b.v(2)).ino, ino, 'the folder was kept, not copied again');
  // A leftover with other content is history nobody can explain: refused, and kept.
  fs.writeFileSync(b.manifest, JSON.stringify(m)); fs.appendFileSync(b.v(2), ' ');
  assert.throws(() => snapshotArtifact(b.root, 'ui-design'), /disagree/); assert.match(fs.readFileSync(b.v(2), 'utf8'), / $/);
});

// ---- 4: expected images are bound to the hashes recorded when they were rendered ----
// The screenshot command draws each screen a tenth of its width. With "clobber" in src/ui.css it also overwrites every
// expected image it can find, as a project script writing to a fixed folder might.
const SHOT = `import fs from 'node:fs';
import path from 'node:path';
import { encodePng } from '${pathToFileURL(path.join(ROOT, 'src/lib/visual.mjs')).href}';
const proto = process.env.DEVPILOT_VISUAL_PROTOTYPE; const css = proto ? '' : fs.readFileSync('src/ui.css', 'utf8');
const draw = (w, rgba) => { const width = w / 10; const height = 20; const data = Buffer.alloc(width * height * 4); for (let i = 0; i < width * height; i++) data.set(rgba, i * 4); return encodePng({ width, height, data }); };
for (const s of process.env.DEVPILOT_VISUAL_SCREENS.split(',')) for (const w of process.env.DEVPILOT_VISUAL_VIEWPORTS.split(',').map(Number)) fs.writeFileSync(path.join(process.env.DEVPILOT_VISUAL_OUT, s + '-' + w + '.png'), draw(w, [30, 60, 90, 255]));
if (/clobber/.test(css)) { const base = '.devpilot/artifacts/visual-tests/expected'; for (const d of fs.readdirSync(base)) for (const f of fs.readdirSync(path.join(base, d))) if (f.endsWith('.png')) fs.writeFileSync(path.join(base, d, f), draw(Number(/-(\\d+)\\.png$/.exec(f)[1]), [230, 60, 90, 255])); }
`;
function visualProject(t) {
  const { root, ctx: first } = makeProject(t, { files: { 'shot.mjs': SHOT, 'src/ui.css': 'diff=0\n' } });
  write(root, '.devpilot/docs/design/screens.json', JSON.stringify({ screens: [{ id: 'S-1', title: 'S-1', route: '/' }] })); write(root, '.devpilot/docs/design/prototype/index.html', '<!doctype html><main data-screen="S-1"></main>');
  snapshotArtifact(root, 'ui-design', { status: 'approved' });
  const config = structuredClone(first.config); config.tests.units.push({ id: 'visual', kind: 'visual', command: ['node', 'shot.mjs'], screens: 'auto', viewports: [400, 200], threshold: 0.02 });
  return { root, ctx: createContext(root, { session: 'session-1', config }) };
}
async function runVisual(ctx, root) {
  const sel = selectChecks(ctx, { dir: root, changed: ['src/ui.css'], screens: ['S-1'] }); sel.selected = sel.selected.filter((s) => s.unit.id === 'visual'); assert.equal(sel.selected.length, 1);
  const [r] = await runChecks(ctx, { dir: root, selection: sel, item: { id: 'T1', cycle: 0 }, force: true });
  return { r, e: ctx.state.evidence[r.evidence] };
}

test('expected images are reused only with the hash recorded when they were rendered; a changed one is rendered again and reported (review finding 4)', async (t) => {
  const { root, ctx } = visualProject(t);
  const first = await runVisual(ctx, root); assert.equal(first.r.status, 'PASSED', first.e.note); assert.equal(first.e.visual.expected.reused, false);
  const hashes = first.e.visual.expected.hashes; assert.deepEqual(Object.keys(hashes).sort(), ['S-1-200.png', 'S-1-400.png']); assert.ok(Object.values(hashes).every((h) => /^[0-9a-f]{64}$/.test(h)));
  assert.equal(first.e.visual.expected.changed, undefined); assert.deepEqual(visualProblems(ctx.state, { id: 'T1' }, [first.r]).problems, []);
  const again = await runVisual(ctx, root); assert.equal(again.e.visual.expected.reused, true, 'unchanged images are reused');
  // Changed outside DevPilot between runs: rendered again, compared with the new render, and reported.
  const dir = path.join(root, first.e.visual.expected.dir); fs.copyFileSync(path.join(dir, 'S-1-400.png'), path.join(dir, 'S-1-200.png')); // another, valid image
  const swapped = await runVisual(ctx, root); assert.equal(swapped.r.status, 'PASSED', swapped.e.note);
  assert.equal(swapped.e.visual.expected.reused, false); assert.deepEqual(swapped.e.visual.expected.changed, ['S-1-200.png']); assert.deepEqual(swapped.e.visual.expected.hashes, hashes, 'the render gives the recorded images again');
  const p = visualProblems(ctx.state, { id: 'T1' }, [swapped.r]).problems; assert.deepEqual(p.map((x) => [x.key, x.severity, x.must]), [['visual-expected:visual', 'low', false]]); assert.match(p[0].title, /changed outside DevPilot: S-1-200\.png/);
  assert.equal(correctedOnly(p[0]), false); assert.equal(isBlocking(ctx, p[0]), false, 'nothing for a fixer to change');
  // The screenshot command overwrites the expected images while it runs: the comparison uses the checked copies, which are put back.
  write(root, 'src/ui.css', 'clobber\n');
  const clobbered = await runVisual(ctx, root); assert.equal(clobbered.r.status, 'PASSED', clobbered.e.note); assert.deepEqual(clobbered.e.visual.results.map((x) => x.verdict), ['pass', 'pass']);
  assert.deepEqual([...clobbered.e.visual.expected.changed].sort(), ['S-1-200.png', 'S-1-400.png']);
  assert.deepEqual(Object.fromEntries(Object.keys(hashes).map((n) => [n, sha256(fs.readFileSync(path.join(dir, n)))])), hashes, 'the images are put back');
});
