// What the views say while a first review runs (VF-2), what a verified task whose content is in a commit DevPilot has not
// verified waits for (VF-1), and that "devpilot resume" shows every open question in full again. Synthetic projects only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { drive, makeProject, start, task } from './helpers.mjs';
import { advance } from '../src/lib/engine.mjs';
import { overview } from '../src/lib/report.mjs';
import { effective } from '../src/lib/lifecycle.mjs';
import { holdTask } from '../src/lib/commit.mjs';

const require = createRequire(import.meta.url);
const model = require('../extensions/vscode/lib/model.js');
const ROOT = path.resolve('.');
const flat = (nodes) => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);

class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this.style = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...c) { for (const x of c) this.children.push(x instanceof FakeNode ? x : String(x)); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  set textContent(x) { this.children = [String(x)]; }
  get textContent() { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
}
const nodesOf = (n) => (n instanceof FakeNode ? [n, ...n.children.flatMap(nodesOf)] : []);
/** The dashboard page's own script, given one overview as the live service would send it. */
function drawPage(o) {
  const page = fs.readFileSync(path.join(ROOT, 'src', 'dashboard', 'page.html'), 'utf8'); const script = page.split('<script>')[1].split('</script>')[0];
  const ids = new Map(); const document = { title: '', createElement: (t) => new FakeNode(t), getElementById: (id) => { if (!ids.has(id)) ids.set(id, new FakeNode('div')); return ids.get(id); } };
  const sources = [];
  const sandbox = { document, fetch: async () => ({ ok: false, text: async () => '' }), EventSource: class { constructor(u) { this.url = u; sources.push(this); } }, matchMedia: () => ({ matches: false }), addEventListener: () => {}, URLSearchParams, console, setTimeout: () => 0, clearTimeout: () => {} };
  vm.createContext(sandbox); vm.runInContext(script, sandbox);
  sources[0].onmessage({ data: JSON.stringify(o) });
  return Object.fromEntries(nodesOf(document.getElementById('body')).filter((n) => n.tag === 'section').map((s) => [s.children[0].textContent, s.textContent]));
}

test('VF-2: a task in its first review is shown as in review, in the dashboard and in VS Code', async (t) => {
  const { ctx } = makeProject(t); start(ctx, [task('T1')]);
  await drive(ctx, { reviewer: () => null });
  const item = ctx.state.items.T1; assert.equal(item.verification, 'review'); assert.equal(item.cycle, 0, 'the first review has not ended');
  const o = JSON.parse(JSON.stringify(overview(ctx)));
  const reviews = flat(model.workNodes(o)).filter((n) => n.id.startsWith('review/'));
  assert.deepEqual(reviews.map((n) => n.label.split(',')[0]), ['T1 review 1']);
  assert.equal(model.workNodes(o).find((n) => n.id === 'reviews').label, 'Reviews (1)');
  assert.match(flat(model.workNodes(o)).find((n) => n.id === 'task/T1').tooltip, /^Review 1\b/m, 'the task tooltip names the same review');
  const card = drawPage(o)['Reviews and fixes'];
  assert.doesNotMatch(card, /Nothing is in review/); assert.match(card, /T11.*Review 1/);
  // A verified task is not in review.
  ctx.store.transact((d) => { d.items.T1.verification = 'verified'; d.items.T1.cycle = 1; });
  const after = JSON.parse(JSON.stringify(overview(ctx)));
  assert.equal(flat(model.workNodes(after)).filter((n) => n.id.startsWith('review/')).length, 0);
  assert.match(drawPage(after)['Reviews and fixes'], /Nothing is in review/);
});

test('VF-1: a verified task whose content is in a commit DevPilot has not verified says what that commit waits for', () => {
  const sha = 'a'.repeat(40); const two = 'b'.repeat(40); const item = { id: 'T1', verification: 'verified', delivery: 'none', inCommit: { sha, label: 'hook-changed' } };
  const label = (status, blockers = {}) => effective({ commits: status ? { [sha]: { sha, status } } : {}, items: { T1: item }, blockers }, item).label;
  assert.equal(label('held'), `Verified; its content is in commit ${sha.slice(0, 10)}, which is held`, 'no blocker is named when none is open');
  const open = { 'B-1': { id: 'B-1', status: 'open', source: 'commit-held', commit: sha } };
  assert.equal(label('held', open), `Verified; its content is in commit ${sha.slice(0, 10)}, which is held; see its blocker`);
  assert.equal(label('held', { 'B-1': { ...open['B-1'], status: 'resolved' } }), label('held'), 'a resolved blocker is not named');
  assert.match(label('unexpected'), /which DevPilot did not make and has not checked or reviewed yet$/);
  assert.match(label('evaluating'), /whose checks and review are running$/);
  assert.match(label('verified'), /which is verified$/);
  assert.match(label(null), /which DevPilot has not checked or reviewed yet$/);
  for (const s of ['held', 'unexpected', 'evaluating', 'included', 'in-target', 'excluded', 'verified', null]) assert.doesNotMatch(label(s), /waits for review/, String(s));
  // With several commits, the least cleared one is named, with the count.
  const other = { id: 'T2', verification: 'verified', delivery: 'none', contentIn: { commits: [sha, two] } };
  const state = { commits: { [sha]: { sha, status: 'included' }, [two]: { sha: two, status: 'unexpected' } }, items: { T2: other }, blockers: {} };
  assert.equal(effective(state, other).label, `Verified; its content is in 2 commits; commit ${two.slice(0, 10)}, which DevPilot did not make and has not checked or reviewed yet`);
  assert.equal(effective(state, other).group, 'verified');
  // The activity line says "held" only of a commit that is held.
  const said = []; const emit = (type, e) => { said.push(e.summary); return true; };
  holdTask({ commits: { [sha]: { sha, status: 'held' } } }, emit, { id: 'T3' }, sha, 'hook-changed', () => 0);
  holdTask({ commits: {} }, emit, { id: 'T4' }, two, 'needs-review', () => 0);
  assert.equal(said[0], `T3 is verified; its content is in commit ${sha.slice(0, 10)} (changed by a commit hook), which is held. It is not committed again`);
  assert.equal(said[1], `T4 is verified; its content is in commit ${two.slice(0, 10)} (needs review). It is not committed again`);
});

test('"devpilot resume" shows every open question in full again, in the same session', async (t) => {
  const { ctx, root } = makeProject(t); start(ctx, [task('T1')], { approve: false });
  const first = await advance(ctx); assert.ok(first.unseen.length > 0); assert.deepEqual((await advance(ctx)).unseen, [], 'shown once');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'devpilot.mjs'), 'resume'], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', CLAUDE_CODE_SESSION_ID: ctx.session, CLAUDE_CONFIG_DIR: path.join(root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(root, '.no-managed') } });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Run: devpilot next/);
  assert.deepEqual((await advance(ctx)).unseen.sort(), first.unseen.sort(), 'shown in full again after the resume');
  assert.deepEqual((await advance(ctx)).unseen, []);
});
