// Design-to-code verification: PNG reading and writing, pixel differences, the visual check kind and the contract helper.
// Every image is made here with the plugin's own encoder; the "screenshot command" is a small Node script that draws them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeProject, tempDir, write } from './helpers.mjs';
import { createContext } from '../src/lib/context.mjs';
import { snapshotArtifact } from '../src/lib/artifacts.mjs';
import { runChecks, selectChecks, visualProblems } from '../src/lib/testing.mjs';
import { correctedOnly, isBlocking } from '../src/lib/review.mjs';
import { checkOpenApiRoutes, comparePng, crc32, decodePng, encodePng, visualSettings, visualVerdict } from '../src/lib/visual.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** An RGBA image of one colour; `paint(i)` may return another colour for pixel i. */
function image(width, height, rgba = [30, 60, 90, 255], paint = () => null) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(paint(i) ?? rgba, i * 4);
  return { width, height, data };
}
/** Change one byte of the header and write its checksum again, to make a valid file of another kind. */
function withHeader(png, offset, value) {
  const b = Buffer.from(png); b[16 + offset] = value; b.writeUInt32BE(crc32(b.subarray(12, 29)), 29); return b;
}

test('PNG files written with every filter, as RGB and RGBA, read back to the same pixels', () => {
  const img = image(7, 5, null, (i) => [(i * 37) & 255, (i * 91) & 255, (i * 13 + 200) & 255, 255 - ((i * 7) & 127)]);
  for (const filter of [0, 1, 2, 3, 4]) {
    const rgba = decodePng(encodePng(img, { filter }));
    assert.equal(rgba.ok, true, rgba.error); assert.deepEqual([rgba.width, rgba.height], [7, 5]); assert.ok(rgba.data.equals(img.data), `RGBA, filter ${filter}`);
    const rgb = decodePng(encodePng(img, { channels: 3, filter }));
    assert.equal(rgb.ok, true, rgb.error);
    for (let i = 0; i < 35; i++) assert.deepEqual([...rgb.data.subarray(i * 4, i * 4 + 4)], [...img.data.subarray(i * 4, i * 4 + 3), 255], `RGB, filter ${filter}, pixel ${i}`);
  }
});

test('files of a kind that is not read are refused as unsupported, damaged files as unreadable, and nothing is guessed', () => {
  const png = encodePng(image(4, 4));
  assert.match(decodePng(withHeader(png, 8, 16)).error, /^unsupported PNG: 16-bit RGBA/);
  assert.match(decodePng(withHeader(png, 9, 3)).error, /^unsupported PNG: 8-bit palette/);
  assert.match(decodePng(withHeader(png, 9, 0)).error, /^unsupported PNG: 8-bit greyscale/);
  assert.match(decodePng(withHeader(png, 12, 1)).error, /^unsupported PNG: interlaced/);
  assert.match(decodePng(Buffer.from('GIF89a not a png at all')).error, /^not a readable PNG: the PNG signature/);
  const broken = Buffer.from(png); broken[40] ^= 0xff; assert.match(decodePng(broken).error, /^not a readable PNG: the checksum/);
  assert.match(decodePng(png.subarray(0, png.length - 12)).error, /^not a readable PNG: the end chunk is missing/);
  const r = comparePng(png, withHeader(png, 9, 3)); assert.equal(r.ok, false); assert.equal(r.which, 'actual'); assert.match(r.error, /unsupported PNG/);
});

test('the difference is the measured share of pixels outside the tolerance, and a different size is a layout difference', () => {
  const base = encodePng(image(10, 10));
  const near = encodePng(image(10, 10, undefined, (i) => (i < 50 ? [30 + 16, 60 - 16, 90, 255] : null)));
  const five = encodePng(image(10, 10, undefined, (i) => (i % 20 === 0 ? [30 + 17, 60, 90, 255] : null)));
  const alpha = encodePng(image(10, 10, undefined, (i) => (i < 10 ? [30, 60, 90, 200] : null)));
  assert.equal(comparePng(base, base).diffRatio, 0);
  assert.equal(comparePng(base, near).diffRatio, 0, 'within the tolerance of 16 on each channel');
  const r = comparePng(base, five, { diff: true }); assert.equal(r.diffRatio, 0.05); assert.equal(r.differing, 5);
  const marks = decodePng(encodePng(r.diffImage)); let red = 0; for (let i = 0; i < 100; i++) if (marks.data[i * 4] === 255 && marks.data[i * 4 + 1] === 0) red++; assert.equal(red, 5);
  assert.equal(comparePng(base, alpha).diffRatio, 0.1, 'transparency counts');
  assert.deepEqual(comparePng(base, encodePng(image(10, 12))).layout, { expected: { width: 10, height: 10 }, actual: { width: 10, height: 12 } });
  assert.deepEqual([visualVerdict(0.02, 0.02), visualVerdict(0.05, 0.02), visualVerdict(0.061, 0.02), visualVerdict(null, 0.02)], ['pass', 'difference', 'must-fix', 'must-fix']);
  assert.deepEqual(visualSettings({ threshold: 4, viewports: [0, 'x'] }), { threshold: 0.02, viewports: [1280, 834, 390] });
  assert.deepEqual(visualSettings({ threshold: 0.1, viewports: [800, 800, 375] }), { threshold: 0.1, viewports: [800, 375] });
});

// The project's screenshot command. It draws each screen as a plain image, a tenth of the width. src/ui.css says how the
// built screen differs from the prototype: diff=<share of pixels>, "tall" (another size), "palette" (an unsupported file)
// or "crash" (the browser fails).
const SHOT = `import fs from 'node:fs';
import path from 'node:path';
import { crc32, encodePng } from '${pathToFileURL(path.join(ROOT, 'src/lib/visual.mjs')).href}';
const proto = process.env.DEVPILOT_VISUAL_PROTOTYPE; const css = proto ? '' : fs.readFileSync('src/ui.css', 'utf8');
if (/crash/.test(css)) { console.error('the browser stopped'); process.exit(3); }
const share = Number(/diff=([0-9.]+)/.exec(css)?.[1] ?? 0);
for (const s of process.env.DEVPILOT_VISUAL_SCREENS.split(',')) for (const w of process.env.DEVPILOT_VISUAL_VIEWPORTS.split(',').map(Number)) {
  const width = w / 10; const height = /tall/.test(css) ? 30 : 20; const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(i < Math.round(share * width * height) ? [230, 60, 90, 255] : [30, 60, 90, 255], i * 4);
  let png = encodePng({ width, height, data });
  if (/palette/.test(css)) { png = Buffer.from(png); png[25] = 3; png.writeUInt32BE(crc32(png.subarray(12, 29)), 29); }
  fs.writeFileSync(path.join(process.env.DEVPILOT_VISUAL_OUT, s + '-' + w + '.png'), png);
}
console.log((proto ? 'prototype ' : 'screens ') + process.env.DEVPILOT_VISUAL_SCREENS);
`;

/** Write and approve a UI design version with these screens. */
function approveDesign(root, screens, note = '') {
  write(root, '.devpilot/docs/design/screens.json', JSON.stringify({ screens: screens.map((id) => ({ id, title: id, route: `/${id}` })) }));
  write(root, '.devpilot/docs/design/prototype/index.html', `<!doctype html><title>Prototype</title>${screens.map((s) => `<main data-screen="${s}">${note}</main>`).join('')}`);
  return snapshotArtifact(root, 'ui-design', { status: 'approved' }).version;
}
function visualProject(t, { unit = {}, design = ['S-1', 'S-2'] } = {}) {
  const { root, ctx: first } = makeProject(t, { files: { 'shot.mjs': SHOT, 'src/ui.css': 'diff=0\n', 'src/server.mjs': 'export const port = 1;\n', 'web/a.ts': 'export const a = 1;\n' } });
  if (design) approveDesign(root, design);
  const config = structuredClone(first.config);
  // Written as another configuration file would hold it, before the schema knows the kind: the engine reads it defensively.
  config.tests.units.push({ id: 'visual', kind: 'visual', command: ['node', 'shot.mjs'], screens: 'auto', viewports: [400, 200], threshold: 0.02, ...unit });
  return { root, ctx: createContext(root, { session: 'session-1', config }) };
}
const visualOf = (sel) => sel.selected.find((s) => s.unit.id === 'visual') ?? null;
const skippedOf = (sel) => sel.skipped.find((s) => s.unit === 'visual') ?? null;
async function runVisual(ctx, root, { changed = ['src/ui.css'], screens = ['S-1'], item = { id: 'T1', cycle: 0 } } = {}) {
  const sel = selectChecks(ctx, { dir: root, changed, screens }); sel.selected = sel.selected.filter((s) => s.unit.id === 'visual');
  assert.equal(sel.selected.length, 1, JSON.stringify(sel.skipped));
  const [r] = await runChecks(ctx, { dir: root, selection: sel, item });
  return { r, sel, e: ctx.state.evidence[r.evidence] };
}

test('a visual check is selected for tasks that build screens or change frontend files, and skipped with a reason otherwise', (t) => {
  const { root, ctx } = visualProject(t);
  const own = visualOf(selectChecks(ctx, { dir: root, changed: ['src/server.mjs'], screens: ['S-1'] }));
  assert.equal(own.reason, 'the task builds S-1'); assert.deepEqual(own.visual.screens, ['S-1']); assert.deepEqual(own.visual.viewports, [400, 200]); assert.equal(own.visual.threshold, 0.02);
  const none = selectChecks(ctx, { dir: root, changed: ['src/server.mjs'], screens: [] });
  assert.equal(visualOf(none), null); assert.equal(skippedOf(none).reason, 'the task names no screen and changes no frontend file');
  const css = visualOf(selectChecks(ctx, { dir: root, changed: ['src/ui.css'] }));
  assert.equal(css.reason, 'frontend file changed: src/ui.css'); assert.deepEqual(css.visual.screens, ['S-1', 'S-2'], 'every approved screen, as nothing says which one changed');
  assert.equal(visualOf(selectChecks(ctx, { dir: root, changed: ['src/server.mjs'], named: ['visual'] })).reason, 'named by the task');
  // A check with its own inputs uses them as the frontend patterns.
  const { root: r2, ctx: c2 } = visualProject(t, { unit: { inputs: ['web/**'] } });
  assert.match(skippedOf(selectChecks(c2, { dir: r2, changed: ['src/ui.css'] })).reason, /no frontend file/);
  assert.equal(visualOf(selectChecks(c2, { dir: r2, changed: ['web/a.ts'] })).reason, 'frontend file changed: web/a.ts');
  // Without an approved design there is nothing to compare with.
  const { root: r3, ctx: c3 } = visualProject(t, { design: null });
  assert.equal(skippedOf(selectChecks(c3, { dir: r3, changed: ['src/ui.css'], screens: ['S-1'] })).reason, 'there is no approved UI design to compare with');
});

test('a difference above the threshold becomes a medium finding with the files, above three times it a failing must-fix one', async (t) => {
  const { root, ctx } = visualProject(t); const item = { id: 'T1', cycle: 0 };
  write(root, 'src/ui.css', 'diff=0.05\n');
  const { r, e } = await runVisual(ctx, root, { item });
  assert.equal(r.status, 'PASSED', e.note); assert.equal(e.exitCode, 0); assert.equal(typeof e.durationMs, 'number'); assert.equal(e.command, 'node shot.mjs');
  assert.deepEqual(e.visual.results.map((x) => [x.screen, x.width, x.diffRatio, x.verdict]), [['S-1', 400, 0.05, 'difference'], ['S-1', 200, 0.05, 'difference']]);
  const result = JSON.parse(fs.readFileSync(path.join(root, e.visual.out, 'result.json'), 'utf8'));
  assert.deepEqual(Object.keys(result.results[0]).filter((k) => ['screen', 'width', 'diffRatio', 'threshold', 'pass', 'expected', 'actual', 'diffImage'].includes(k)).sort(), ['actual', 'diffImage', 'diffRatio', 'expected', 'pass', 'screen', 'threshold', 'width']);
  for (const k of ['expected', 'actual', 'diffImage']) assert.ok(fs.existsSync(path.join(root, result.results[0][k])), k);
  assert.match(fs.readFileSync(path.join(root, e.log), 'utf8'), /S-1 at 400px: 5\.0% of pixels differ \(threshold 2\.0%\): above the threshold/);
  let p = visualProblems(ctx.state, item, [r]);
  assert.equal(p.problems.length, 2); const [f] = p.problems;
  assert.deepEqual([f.key, f.source, f.category, f.severity, f.must, f.responsibility], ['visual:visual:S-1-400', 'test', 'visual difference', 'medium', false, 'R5']);
  assert.match(f.title, /S-1 at 400px: 5\.0% of pixels differ from the approved prototype \(threshold 2\.0%\)/); assert.match(f.evidence, /result\.json/); assert.match(f.evidence, /S-1-400\.diff\.png/);
  assert.doesNotMatch(JSON.stringify(p.problems), /pixel[- ]perfect|identical/i);
  assert.equal(correctedOnly(f), false, 'the user may accept a small difference'); assert.equal(isBlocking({ config: { review: { blocking: ['critical', 'high'] } } }, f), false); assert.equal(isBlocking(ctx, f), true, 'medium blocks with the default setting');
  // An accepted difference is not raised again unless it grows.
  const d = structuredClone(ctx.state); d.findings['F-9'] = { id: 'F-9', item: 'T1', key: 'visual:visual:S-1-400', status: 'ACCEPTED_RISK', measured: { diffRatio: 0.05 } };
  assert.deepEqual(visualProblems(d, item, [r]).problems.map((x) => x.key), ['visual:visual:S-1-200']);

  write(root, 'src/ui.css', 'diff=0.1\n');
  const big = await runVisual(ctx, root, { item });
  assert.equal(big.r.status, 'FAILED'); assert.match(big.e.note, /Visual difference: S-1 at 400px: 10\.0% of pixels differ/);
  p = visualProblems(ctx.state, item, [big.r]); assert.deepEqual(p.problems.map((x) => [x.severity, x.must]), [['high', true], ['high', true]]); assert.ok(p.covers.has('visual'), 'no second finding for the failed check');
  assert.equal(correctedOnly(p.problems[0]), true);
  assert.equal(fs.readdirSync(path.join(root, big.e.visual.expected.dir)).filter((n) => /^render-/.test(n)).length, 1, 'the prototype was rendered once for this version');
  assert.equal(big.e.visual.expected.reused, true);

  write(root, 'src/ui.css', 'diff=0.01\n');
  const small = await runVisual(ctx, root, { item }); assert.equal(small.r.status, 'PASSED'); assert.equal(small.e.note, null); assert.deepEqual(visualProblems(ctx.state, item, [small.r]).problems, []);
  assert.deepEqual(small.e.visual.results.map((x) => x.pass), [true, true]);
});

test('a different size, an unsupported file or a failing command fails the check with the reason, never as a pass', async (t) => {
  const { root, ctx } = visualProject(t);
  write(root, 'src/ui.css', 'tall\n');
  const tall = await runVisual(ctx, root);
  assert.equal(tall.r.status, 'FAILED'); assert.match(tall.e.note, /layout difference: the screenshot is 40x30, the prototype 40x20/);
  assert.match(visualProblems(ctx.state, null, [tall.r]).problems[0].title, /layout difference from the approved prototype \(40x30 instead of 40x20\)/);
  write(root, 'src/ui.css', 'palette\n');
  const pal = await runVisual(ctx, root);
  assert.equal(pal.r.status, 'FAILED'); assert.match(pal.e.note, /could not be made.*actual image: unsupported PNG: 8-bit palette/);
  const none = visualProblems(ctx.state, null, [pal.r]); assert.deepEqual(none.problems, []); assert.equal(none.covers.size, 0, 'the failed check stays a finding of its own');
  write(root, 'src/ui.css', 'crash\n');
  const crash = await runVisual(ctx, root);
  assert.equal(crash.r.status, 'FAILED'); assert.equal(crash.e.exitCode, 3); assert.match(crash.e.note, /The screenshot command failed/); assert.deepEqual(crash.e.visual.results, []);
});

test('a new approved design version makes earlier visual results invalid and renders the prototype again', async (t) => {
  const { root, ctx } = visualProject(t);
  const first = await runVisual(ctx, root); assert.equal(first.r.status, 'PASSED');
  const again = visualOf(selectChecks(ctx, { dir: root, changed: ['src/ui.css'], screens: ['S-1'] }));
  assert.equal(again.action, 'reuse'); assert.equal(again.fingerprint, first.sel.selected[0].fingerprint);
  approveDesign(root, ['S-1', 'S-2'], 'revised');
  const after = visualOf(selectChecks(ctx, { dir: root, changed: ['src/ui.css'], screens: ['S-1'] }));
  assert.equal(after.action, 'run'); assert.notEqual(after.fingerprint, first.sel.selected[0].fingerprint); assert.equal(after.visual.design.v, 2);
  const second = await runVisual(ctx, root); assert.equal(second.e.visual.expected.reused, false); assert.notEqual(second.e.visual.expected.dir, first.e.visual.expected.dir);
  // A changed screen of the project makes it run again too, under the same design.
  write(root, 'src/ui.css', 'diff=0\n/* new rule */\n');
  assert.equal(visualOf(selectChecks(ctx, { dir: root, changed: ['src/ui.css'], screens: ['S-1'] })).action, 'run');
});

test('the contract check compares named routes with the approved OpenAPI document and says when it cannot check', (t) => {
  const root = tempDir(t);
  assert.deepEqual(checkOpenApiRoutes(root, null, ['GET /leave']), { checked: false, reason: 'There is no approved api/openapi.json to compare with' });
  const doc = { openapi: '3.0.3', servers: [{ url: 'https://example.invalid/api' }], paths: { '/leave': { get: { operationId: 'API-1' }, post: { operationId: 'API-2' } }, '/leave/{leaveId}': { delete: { operationId: 'API-3' } } } };
  for (const hints of [undefined, [], ['', 42, null]]) { const r = checkOpenApiRoutes(root, doc, hints); assert.equal(r.checked, false); assert.match(r.reason, /drift cannot be ruled out/); }
  assert.match(checkOpenApiRoutes(root, { paths: {} }, ['GET /x']).reason, /no operations/);
  const r = checkOpenApiRoutes(root, doc, ['GET /leave', 'DELETE /api/leave/:id', { operationId: 'API-2', method: 'POST', source: 'T1 result' }, 'PUT /leave', 'GET /holidays', 'API-9']);
  assert.equal(r.checked, true); assert.deepEqual(r.matched.map((m) => m.operation), ['GET /leave', 'DELETE /leave/{leaveId}', 'POST /leave']);
  assert.deepEqual(r.drift.map((x) => x.reason), ['/leave has GET, POST in the contract, not PUT', '/holidays is not a path of the approved contract', 'operation API-9 is not in the approved contract']);
  assert.deepEqual(r.unseen, []); assert.deepEqual([...new Set(r.findings.map((f) => `${f.category}/${f.responsibility}`))], ['contract drift/R5']);
  // The approved version is read from the manifest when no document is given.
  write(root, '.devpilot/docs/api/openapi.json', JSON.stringify(doc)); snapshotArtifact(root, 'api', { status: 'approved' });
  const m = checkOpenApiRoutes(root, null, ['GET /leave']); assert.equal(m.checked, true); assert.match(m.source, /version 1/); assert.deepEqual(m.unseen, ['POST /leave', 'DELETE /leave/{leaveId}']); assert.deepEqual(m.drift, []);
});
