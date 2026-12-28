// The visual check inside the engine: a design-first project with an approved UI design, a task that builds a screen and a
// project screenshot command (a small Node script drawing images with the plugin's own encoder). A large difference becomes
// a must-fix finding that goes to a fixer and closes when the screen matches; a medium one can be accepted by the user and
// is then not raised again; the review cycles of screen and interface work get their specialists; the dashboard shows it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approveAll, defaults, drive, makeProject, read, start, task, write } from './helpers.mjs';
import { snapshotArtifact } from '../src/lib/artifacts.mjs';
import { askToAcceptRisk, findingsOf } from '../src/lib/review.mjs';
import { loadSchema, validate, withDefaults } from '../src/lib/schema.mjs';
import { normaliseConfig, policyFingerprint } from '../src/lib/config.mjs';
import { clone } from '../src/lib/util.mjs';
import { startDashboard } from '../src/dashboard/server.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// The project's screenshot command. src/ui.css says how far the built screen is from the prototype: diff=<share of pixels>.
const SHOT = `import fs from 'node:fs';
import path from 'node:path';
import { encodePng } from '${pathToFileURL(path.join(ROOT, 'src/lib/visual.mjs')).href}';
const proto = !!process.env.DEVPILOT_VISUAL_PROTOTYPE;
const share = proto ? 0 : Number(/diff=([0-9.]+)/.exec(fs.readFileSync('src/ui.css', 'utf8'))?.[1] ?? 0);
for (const s of process.env.DEVPILOT_VISUAL_SCREENS.split(',')) for (const w of process.env.DEVPILOT_VISUAL_VIEWPORTS.split(',').map(Number)) {
  const width = w / 10; const height = 20; const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(i < Math.round(share * width * height) ? [230, 60, 90, 255] : [30, 60, 90, 255], i * 4);
  fs.writeFileSync(path.join(process.env.DEVPILOT_VISUAL_OUT, s + '-' + w + '.png'), encodePng({ width, height, data }));
}
console.log((proto ? 'prototype ' : 'screens ') + process.env.DEVPILOT_VISUAL_SCREENS);
`;
const SCREENS = { screens: [{ id: 'S-1', title: 'My requests', route: '/leave', roles: ['staff'], states: ['loading', 'empty', 'error', 'success'], components: ['C-1'], requirements: ['FR-1'] }] };
const PROTOTYPE = '<!doctype html><title>Leave</title><div class="banner">Prototype with made-up data. Nothing here is saved.</div><main data-screen="S-1">Mine</main>\n';
const doc = (root, name, text) => write(root, `.devpilot/docs/${name}`, typeof text === 'string' ? text : JSON.stringify(text, null, 2));

/** A design-first project with an approved UI design of one screen and a visual check, and one frontend task that builds it. */
function screenProject(t, { viewports = [400, 200], review = {} } = {}) {
  const unit = { id: 'visual', kind: 'visual', command: ['node', 'shot.mjs'], screens: 'auto', viewports, threshold: 0.02 };
  const { root, ctx } = makeProject(t, { init: { design: true }, settings: { review, tests: { units: [unit], discover: [{ pattern: '**/*.test.mjs', command: ['node', '--test', '{file}'] }] } }, files: { 'shot.mjs': SHOT, 'src/ui.css': 'diff=0\n' } });
  doc(root, 'design/screens.json', SCREENS); doc(root, 'design/components.json', { components: [{ id: 'C-1', name: 'Request list', variants: ['default'] }] }); doc(root, 'design/tokens.json', { tokens: { color: { light: {}, dark: {} } } }); doc(root, 'design/prototype/index.html', PROTOTYPE);
  assert.ok(snapshotArtifact(root, 'ui-design', { status: 'approved' })?.created);
  start(ctx, [task('T1', { role: 'frontend', screens: ['S-1'], components: ['C-1'], files: ['src/t1.mjs', 'tests/t1.test.mjs', 'src/ui.css'] })]);
  return { root, ctx };
}
// The stylesheet is named only when it changes: a file named as changed that keeps its content holds the task back (T8, ext2 iii).
const builderWith = (css) => (a) => { const r = defaults.builder(a); write(a.dir, 'src/ui.css', css); return { ...r, files: ['src/t1.mjs', 'tests/t1.test.mjs', ...(css === 'diff=0\n' ? [] : ['src/ui.css'])] }; };
const visualFindings = (ctx) => Object.values(ctx.state.findings).filter((f) => /^visual:/.test(f.key ?? ''));
const visualRuns = (ctx) => Object.values(ctx.state.evidence).filter((e) => e.item === 'T1' && e.visual);

test('a must-fix visual difference goes to a fixer and closes when the screen matches; the review cycles get their specialists', async (t) => {
  const { root, ctx } = screenProject(t, { review: { minReviews: 5 } }) /* the five standard cycles */; const cycles = []; const packets = {}; let fixerPacket = '';
  await drive(ctx, {
    builder: builderWith('diff=0.1\n'),
    reviewer(a) { cycles.push([a.w.cycle, a.w.agent]); packets[a.w.agent] = read(root, a.w.packet); return defaults.reviewer(a); },
    fixer(a) { fixerPacket = read(root, a.w.packet); write(a.dir, 'src/ui.css', 'diff=0\n'); return { ...defaults.fixer(a), files: ['src/ui.css'] }; },
  });
  const item = ctx.state.items.T1;
  assert.equal(item.verification, 'verified', JSON.stringify(Object.values(ctx.state.blockers))); assert.equal(item.delivery, 'committed');
  // Two widths, ten per cent of the pixels differ: above three times the threshold, so must-fix, one finding per width.
  const found = visualFindings(ctx); assert.deepEqual(found.map((f) => f.key).sort(), ['visual:visual:S-1-200', 'visual:visual:S-1-400']);
  for (const f of found) {
    assert.deepEqual([f.source, f.category, f.severity, f.must, f.responsibility, f.status], ['test', 'visual difference', 'high', true, 'R5', 'VERIFIED'], f.id);
    assert.equal(f.measured.diffRatio, 0.1); assert.match(f.evidence, /result\.json/); assert.match(f.evidence, /\.diff\.png/);
    assert.ok(fixerPacket.includes(f.id), 'the fixer was given the finding'); assert.ok(f.fixes?.length, 'a fixer worked on it');
  }
  assert.match(fixerPacket, /S-1 at 400px: 10\.0% of pixels differ from the approved prototype/);
  assert.ok(!Object.values(ctx.state.findings).some((f) => f.key === 'test:visual'), 'the failed check is explained by the visual findings, not raised twice');
  const runs = visualRuns(ctx); assert.ok(runs.some((e) => e.status === 'FAILED') && runs.at(-1).status === 'PASSED', runs.map((e) => e.status).join());
  const last = runs.sort((a, b) => a.n - b.n).at(-1); assert.ok(last.findings?.some((id) => found.some((f) => f.id === id)), 'the passing run is linked to the findings it closed');
  // Cycle 1 is the full review; R2 and R4 of interface work go to the accessibility reviewer, R5 of a screen task to visual QA.
  const agentOf = (c) => cycles.filter(([n]) => n === c).map(([, a]) => a);
  assert.deepEqual(agentOf(1), ['code-reviewer']); assert.deepEqual(agentOf(2), ['accessibility-reviewer']); assert.deepEqual(agentOf(4), ['accessibility-reviewer']); assert.deepEqual(agentOf(5), ['visual-qa']);
  // Visual QA gets the result and image files of the newest run by path, not their contents.
  const qa = packets['visual-qa']; assert.match(qa, /## Visual check results/);
  assert.ok(qa.includes(path.join(root, last.visual.out, 'result.json')), 'result.json');
  for (const x of last.visual.results) { assert.ok(qa.includes(path.join(root, x.expected)), x.expected); assert.ok(qa.includes(path.join(root, x.actual)), x.actual); }
  assert.match(qa, /S-1 at 400px, 0\.00% of pixels differ, threshold 2\.00%, pass/); assert.doesNotMatch(qa, /IHDR|PNG\r\n/);
  assert.doesNotMatch(packets['accessibility-reviewer'], /## Visual check results/);
  // The dashboard shows the latest result of each width and serves the images that result names.
  const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const d = await (await fetch(`http://127.0.0.1:${dash.port}/api/design`)).json(); const s1 = d.visualResults['S-1'];
  // The task's checks ran in a check copy of exactly the content of its commit (T8, ext2 ii), so the branch check after the
  // commit reuses that run instead of running again. It is the newest, and the dashboard names its task.
  assert.deepEqual(s1.map((x) => [x.width, x.diffRatio, x.threshold, x.verdict, x.task]), [[400, 0, 0.02, 'pass', 'T1'], [200, 0, 0.02, 'pass', 'T1']], 'the branch check reused the run on the committed content (T8, ext2 ii)');
  const newest = Object.values(ctx.state.evidence).filter((e) => e.visual).sort((a, b) => a.n - b.n).at(-1); assert.equal(newest.item, 'T1', 'the newest visual run is the task\'s, which the branch check reused');
  assert.ok(s1.every((x) => !Number.isNaN(Date.parse(x.at)))); assert.equal(s1[0].run, path.posix.basename(newest.visual.out)); assert.deepEqual(Object.keys(s1[0].files).sort(), ['actual', 'expected']);
  const img = await fetch(`http://127.0.0.1:${dash.port}${s1[0].files.actual}`); assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), fs.readFileSync(path.join(root, newest.visual.results[0].actual)));
});

test('a medium visual difference whose risk the user accepted is not raised again while it does not grow', async (t) => {
  const { ctx } = screenProject(t, { viewports: [400] }); let reviews = 0;
  const opened = (c) => visualFindings(c).some((f) => f.status === 'OPEN');
  await drive(ctx, { builder: builderWith('diff=0.05\n') }, { until: opened });
  const [f] = visualFindings(ctx); assert.equal(visualFindings(ctx).length, 1);
  assert.deepEqual([f.severity, f.must, f.status, f.measured.diffRatio], ['medium', false, 'OPEN', 0.05]);
  // Only the user's own answer accepts it.
  const a = ctx.store.transact((d, emit) => askToAcceptRisk(ctx, d, emit, f.id, 'The spacing is agreed with the designer'));
  assert.equal(ctx.state.approvals[a.id].kind, 'accept-risk'); assert.equal(ctx.state.findings[f.id].status, 'OPEN', 'nothing changes before the answer');
  approveAll(ctx); assert.equal(ctx.state.approvals[a.id].evidence.source, 'user-prompt');
  // The first review asks for another change, so the check runs again with the same difference.
  await drive(ctx, { reviewer(x) { const r = defaults.reviewer(x); if (++reviews === 1) Object.assign(r, { verdict: 'changes_requested', findings: [{ severity: 'high', title: 'The list has no empty state', file: 'src/t1.mjs', expected: 'An empty state', actual: 'Nothing is shown', correction: 'Add it', evidence: 'src/t1.mjs:1' }] }); return r; },
    fixer(x) { write(x.dir, 'src/t1.mjs', "export const t1 = () => 't1';\nexport const empty = 'No requests yet';\n"); return defaults.fixer(x); } });
  const now = ctx.state.findings[f.id];
  assert.equal(now.status, 'ACCEPTED_RISK'); assert.equal(now.acceptedIn, a.id); assert.equal(visualFindings(ctx).length, 1, 'no second finding for the same difference');
  assert.ok(visualRuns(ctx).length >= 2, 'the check ran again after the acceptance'); assert.equal(visualRuns(ctx).sort((x, y) => x.n - y.n).at(-1).visual.results[0].diffRatio, 0.05);
  assert.equal(ctx.state.items.T1.verification, 'verified', JSON.stringify(Object.values(ctx.state.blockers))); assert.ok(findingsOf(ctx.state, ctx.state.items.T1).every((x) => !['OPEN', 'REOPENED'].includes(x.status)));
});

test('a medium visual difference that the severity setting does not block is shown, not sent to a fixer', async (t) => {
  const { ctx } = screenProject(t, { viewports: [400], review: { blocking: ['critical', 'high'] } }); let fixers = 0;
  await drive(ctx, { builder: builderWith('diff=0.05\n'), fixer(a) { fixers++; return defaults.fixer(a); } });
  const [f] = visualFindings(ctx); assert.deepEqual([f.severity, f.must, f.status], ['medium', false, 'OPEN']);
  assert.equal(fixers, 0); assert.equal(ctx.state.items.T1.verification, 'verified', JSON.stringify(Object.values(ctx.state.blockers)));
});

test('the visual settings of a check have no defaults, so an existing configuration keeps its approved policy', () => {
  const raw = { tests: { units: [{ id: 'lint', command: ['npm', 'run', 'lint'] }] } };
  const before = clone(loadSchema('config')); const units = before.properties.tests.properties.units.items;
  for (const k of ['threshold', 'viewports', 'screens']) delete units.properties[k];
  units.properties.kind.enum = units.properties.kind.enum.filter((k) => k !== 'visual');
  const now = normaliseConfig(raw); const earlier = withDefaults(before, raw);
  assert.deepEqual(Object.keys(now.tests.units[0]).sort(), Object.keys(earlier.tests.units[0]).sort(), 'no setting is added to a unit');
  assert.equal(policyFingerprint(now), policyFingerprint({ ...now, tests: earlier.tests }));
  // A visual check validates with its settings, and wrong values are refused.
  const visual = { tests: { units: [{ id: 'visual', kind: 'visual', command: ['node', 'shot.mjs'], threshold: 0.05, viewports: [1280, 390], screens: 'auto' }] } };
  assert.deepEqual(validate(loadSchema('config'), visual), []); assert.deepEqual(normaliseConfig(visual).tests.units[0].viewports, [1280, 390]);
  for (const bad of [{ threshold: 2 }, { viewports: [100] }, { screens: 'all' }]) assert.ok(validate(loadSchema('config'), { tests: { units: [{ ...visual.tests.units[0], ...bad }] } }).length, JSON.stringify(bad));
});

test('AR-3: with the default of one review, a clean task that builds approved screens still gets the visual review', async (t) => {
  const { ctx } = screenProject(t); const agents = [];
  await drive(ctx, { builder: builderWith('diff=0\n'), reviewer(a) { agents.push(a.w.agent); return defaults.reviewer(a); } });
  assert.ok(agents.includes('visual-qa'), agents.join(', ')); assert.equal(ctx.state.items.T1.delivery, 'committed');
});
