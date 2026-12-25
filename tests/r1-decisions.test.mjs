// R1 decisions: one decision ID in every interface (the approval ID A-n, with the earlier D-n kept as an alias), DECISIONS.md
// written from one decision model with active and superseded states and provenance, assumptions replaced when a document is
// written again, and a contradiction check between the requirements and the decisions before planning.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeProject, read, start, task, write } from './helpers.mjs';
import { addDecision, applyDecision, checkDecisions, openBlockers, resolveBlocker } from '../src/lib/blockers.mjs';
import { decisionConflicts, decisionLines, decisionState, currentAssumptions, findDecision } from '../src/lib/decisions.mjs';
import { resolveApproval } from '../src/lib/approvals.mjs';
import { writeDocuments } from '../src/lib/documents.mjs';
import { overview } from '../src/lib/report.mjs';
import { importSource } from '../src/lib/registry.mjs';
import { replan } from '../src/lib/bootstrap.mjs';
import { advance } from '../src/lib/engine.mjs';
import { startDashboard } from '../src/dashboard/server.mjs';
import { createContext } from '../src/lib/context.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const model = require(path.join(ROOT, 'extensions', 'vscode', 'lib', 'model.js'));
const cli = (root, ...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'devpilot.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });
const flat = (nodes) => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);
/** One "## " section of a Markdown document, without its heading. */
const part = (md, title) => { const s = md.split(/^## /m).find((x) => x.startsWith(`${title}\n`)); return s === undefined ? null : s.slice(title.length + 1); };
/** The first cells of the table rows of a section. */
const firstCells = (s) => String(s ?? '').split('\n').filter((l) => /^\| (?!ID |---)/.test(l)).map((l) => l.split('|')[1].trim());
/** An answer typed by the user at the start of the prompt, as the hook records it. */
const typedAnswer = (ctx, id, note = '') => ctx.store.transact((d, emit) => resolveApproval(ctx, d, emit, id, 'approved', { source: 'user-prompt', text: `approve ${id}${note ? ` ${note}` : ''}`, note }));
const ask = (ctx, q) => ctx.store.transact((d, emit) => addDecision(ctx, d, emit, q));
const apply = (ctx, key) => ctx.store.transact((d, emit) => applyDecision(ctx, d, emit, key));
const docs = (root) => read(root, '.devpilot/docs/DECISIONS.md');

/** A small stand-in for the browser's document, enough for the dashboard page to draw into. */
class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.className = ''; this.style = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...c) { for (const x of c) this.children.push(x instanceof FakeNode ? x : String(x)); }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  set textContent(x) { this.children = [String(x)]; }
  get textContent() { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
}
const nodesOf = (n) => (n instanceof FakeNode ? [n, ...n.children.flatMap(nodesOf)] : []);
/** Draws an overview with the dashboard page's own script (no network) and returns one card's table rows as texts. */
function drawnCard(o, title) {
  const page = fs.readFileSync(path.join(ROOT, 'src', 'dashboard', 'page.html'), 'utf8'); const script = page.split('<script>')[1].split('</script>')[0];
  const ids = new Map(); const document = { title: '', createElement: (t) => new FakeNode(t), getElementById: (id) => { if (!ids.has(id)) ids.set(id, new FakeNode('div')); return ids.get(id); } };
  const sandbox = { document, fetch: async () => ({ ok: false, text: async () => '', json: async () => ({}) }), EventSource: class { constructor() { this.onmessage = null; this.onerror = null; } }, matchMedia: () => ({ matches: false }), addEventListener: () => {}, URLSearchParams, console };
  vm.createContext(sandbox); vm.runInContext(`${script}\n;globalThis.__show = (o) => { data = o; draw(); };`, sandbox); sandbox.__show(o);
  const section = nodesOf(document.getElementById('top')).find((n) => n.tag === 'section' && n.children[0]?.textContent === title);
  return section ? { text: section.textContent, rows: nodesOf(section).filter((n) => n.tag === 'tr').slice(1).map((tr) => tr.children.map((td) => td.textContent)) } : null;
}

test('a changed decision supersedes the old one, gates follow it, and DECISIONS.md is written again with states and provenance', (t) => {
  const { root, ctx } = makeProject(t, { branch: 'feature' }); // on a branch of its own: no protected-branch approval shifts the A-n numbers this test reads
  // The gate names the decision by the ID people and agents see; the scope approval took A-1, so the counters differ.
  start(ctx, [task('T1', { gates: [{ kind: 'decision', title: 'Database chosen', decision: 'A-2' }] }), task('T2')]);
  const q = ask(ctx, { question: 'Which database should the service use?', options: ['PostgreSQL', 'SQLite'], recommended: 'PostgreSQL', items: ['T2'] });
  assert.equal(q.id, 'D-1', 'the record keeps its key in the state'); assert.equal(q.approval, 'A-2');
  assert.equal(findDecision(ctx.state, 'A-2')?.id, 'D-1'); assert.equal(findDecision(ctx.state, 'D-1')?.id, 'D-1');
  typedAnswer(ctx, 'A-2'); apply(ctx, 'D-1');
  assert.equal(ctx.state.items.T1.gates[0].status, 'cleared', 'a gate that names A-2 opens with the answer');
  assert.match(ctx.state.items.T1.gates[0].evidence, /^A-2: PostgreSQL/);
  writeDocuments(ctx); let md = docs(root);
  assert.deepEqual(firstCells(part(md, 'Active')), ['A-2']); assert.match(part(md, 'Active'), /PostgreSQL/);
  assert.match(part(md, 'Active'), /typed "approve A-2"/, 'who decided, and how'); assert.match(part(md, 'Active'), /D-1/, 'the earlier ID is shown beside it');
  assert.deepEqual(firstCells(part(md, 'Superseded')), []);

  // The user changes their mind: a new decision that supersedes the old one, asked through a new approval.
  const r = ask(ctx, { supersedes: 'A-2', recommended: 'SQLite', reason: 'One file is enough for the pilot' });
  assert.equal(r.question, q.question, 'the question is kept'); assert.deepEqual(r.options, q.options); assert.equal(r.supersedes, 'D-1'); assert.equal(r.approval, 'A-3');
  assert.match(ctx.state.approvals['A-3'].details.join('\n'), /replaces A-2 \(answered: PostgreSQL\)/i);
  assert.equal(decisionState(ctx.state, ctx.state.decisions['D-1']), 'active', 'the old answer holds until the new one is given');
  assert.equal(ask(ctx, { supersedes: 'A-2', recommended: 'SQLite' }).id, r.id, 'asked once');
  assert.throws(() => ask(ctx, { supersedes: 'A-3', recommended: 'SQLite' }), (e) => e.code === 'NOT_DECIDED');
  assert.throws(() => ask(ctx, { supersedes: 'A-99', recommended: 'SQLite' }), (e) => e.code === 'UNKNOWN_DECISION');
  writeDocuments(ctx); md = docs(root);
  assert.deepEqual(firstCells(part(md, 'Waiting for an answer')), ['A-3']); assert.match(part(md, 'Waiting for an answer'), /replaces A-2/i);

  typedAnswer(ctx, 'A-3', 'SQLite'); apply(ctx, r.id);
  assert.equal(decisionState(ctx.state, ctx.state.decisions['D-1']), 'superseded'); assert.equal(decisionState(ctx.state, ctx.state.decisions[r.id]), 'active');
  assert.ok(writeDocuments(ctx).includes('DECISIONS.md'), 'written again'); md = docs(root);
  assert.deepEqual(firstCells(part(md, 'Active')), ['A-3']); assert.match(part(md, 'Active'), /SQLite/); assert.match(part(md, 'Active'), /typed "approve A-3"/);
  assert.deepEqual(firstCells(part(md, 'Superseded')), ['A-2']); assert.match(part(md, 'Superseded'), /PostgreSQL[\s\S]*A-3/, 'the old answer and what replaced it');
  assert.deepEqual(firstCells(part(md, 'Waiting for an answer')), []);
  assert.equal(writeDocuments(ctx).includes('DECISIONS.md'), false, 'the same model writes the same document');
  const o = overview(ctx).decisions.map(({ id, alias, state, supersedes, supersededBy }) => ({ id, alias, state, supersedes, supersededBy }));
  assert.deepEqual(o, [{ id: 'A-2', alias: 'D-1', state: 'superseded', supersedes: null, supersededBy: 'A-3' }, { id: 'A-3', alias: 'D-2', state: 'active', supersedes: 'A-2', supersededBy: null }]);
  const card = drawnCard(JSON.parse(JSON.stringify(overview(ctx))), 'Decisions');
  assert.equal(card.rows[0][0], 'A-3 (earlier D-2)', 'the dashboard lists the active decision first'); assert.match(card.text, /Superseded \(1\)/, 'and folds the superseded one away');
  const tree = flat(model.approvalNodes(JSON.parse(JSON.stringify(overview(ctx))), null, null));
  assert.equal(tree.find((n) => n.id === 'decisions/superseded').expanded, false); assert.match(tree.find((n) => n.id === 'decisions/A-2').tooltip, /Replaced by A-3/);
  assert.throws(() => ask(ctx, { supersedes: 'A-2', recommended: 'PostgreSQL' }), (e) => e.code === 'SUPERSEDED' && /A-3/.test(e.message));
  assert.equal(ask(ctx, { question: q.question, options: q.options, recommended: 'PostgreSQL' }).id, r.id, 'the same question again gets the active answer, not the superseded one');
});

test('requirements that no longer agree with a decision, and two active answers to one question, are found before planning', (t) => {
  const { root, ctx } = makeProject(t, { files: { 'docs/req.md': '# Leave\n\n- FR-1: Staff can request leave for whole days.\n- FR-2: Guests can see the team calendar.\n' } });
  start(ctx, [task('T1')]);
  ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'docs/req.md', 'requirements'));
  const guests = ask(ctx, { question: 'Does FR-2 include guests who are not signed in?', options: ['Yes', 'No'], recommended: 'No' });
  const days = ask(ctx, { question: 'How are half days handled under FR-1?', options: ['Not at all', 'As 0.5'], recommended: 'Not at all' });
  const lib = ask(ctx, { question: 'Which calendar library?', options: ['FullCalendar', 'Own'], recommended: 'FullCalendar' });
  for (const q of [guests, days, lib]) typedAnswer(ctx, q.approval);
  assert.deepEqual(decisionConflicts(ctx.state), [], 'nothing contradicts them yet');

  // FR-1 now allows half days and FR-2 is gone. A second answer to the calendar question is recorded as an earlier version would.
  write(root, 'docs/req.md', '# Leave\n\n- FR-1: Staff can request leave for whole or half days.\n');
  ctx.store.transact((d, emit) => importSource(ctx, d, emit, 'docs/req.md', 'requirements'));
  const twin = ask(ctx, { question: 'which calendar library', options: ['FullCalendar', 'Own'], recommended: 'Own' }); typedAnswer(ctx, twin.approval);
  const found = decisionConflicts(ctx.state);
  const by = (code) => found.filter((c) => c.code === code);
  assert.deepEqual(by('REQUIREMENT_REMOVED').map((c) => [c.decision, c.requirement]), [[guests.approval, 'FR-2']]);
  assert.deepEqual(by('REQUIREMENT_CHANGED').map((c) => [c.decision, c.requirement]), [[days.approval, 'FR-1']]);
  assert.deepEqual(by('SAME_QUESTION').map((c) => c.decisions), [[lib.approval, twin.approval]]);
  assert.equal(found.length, 3);
  for (const c of found) assert.match(c.message, new RegExp(c.decision ?? c.decisions[0]), 'each says which decision');
  assert.match(by('REQUIREMENT_CHANGED')[0].message, /whole days/, 'and the text it was made against');

  // The planner sees the decisions by their A-n IDs and the conflicts; a superseded decision is left out.
  const lines = decisionLines(ctx.state).join('\n');
  assert.match(lines, new RegExp(`^- ${guests.approval} \\(active\\): Does FR-2`, 'm')); assert.doesNotMatch(lines, /^- D-\d/m);
  assert.match(lines, /Conflict: .*FR-2/);

  // Before planning: one blocker for each conflict, once. One the user settles stays settled; one that went away closes.
  let opened = ctx.store.transact((d, emit) => checkDecisions(ctx, d, emit));
  assert.equal(opened.length, 3); const mine = () => openBlockers(ctx.state).filter((b) => b.source === 'decisions');
  assert.equal(mine().length, 3); assert.ok(mine().every((b) => b.owner === 'user' && b.class === 'requirement' && !b.item));
  assert.ok(mine().some((b) => b.options.some((o) => o.includes(`devpilot decision add --supersedes ${guests.approval}`))));
  ctx.store.transact((d, emit) => checkDecisions(ctx, d, emit)); assert.equal(mine().length, 3, 'not opened twice');
  const kept = mine().find((b) => b.title.includes('FR-1'));
  ctx.store.transact((d, emit) => resolveBlocker(ctx, d, emit, kept.id, { resolution: 'Half days stay out of scope for now', by: 'user' }));
  const fix = ask(ctx, { supersedes: twin.approval, recommended: 'FullCalendar' }); typedAnswer(ctx, fix.approval);
  ctx.store.transact((d, emit) => checkDecisions(ctx, d, emit));
  assert.deepEqual(mine().map((b) => b.title.includes('FR-2')), [true], 'the settled one stays closed and the calendar conflict is gone');
  assert.equal(ctx.state.blockers[kept.id].status, 'resolved');
});

test('one decision ID in the command line, the status service, the VS Code model, DECISIONS.md and agent prompts', async (t) => {
  const { root, ctx } = makeProject(t, { branch: 'feature' }); start(ctx, [task('T1'), task('T2')]);
  const q = ask(ctx, { question: 'Which date format do the screens use?', options: ['ISO', 'Local'], recommended: 'ISO', items: ['T1'] });
  typedAnswer(ctx, q.approval); apply(ctx, q.id);
  const p = ask(ctx, { question: 'Who may see the leave reason?', options: ['Managers', 'Everyone'], recommended: 'Managers' });
  assert.deepEqual([q.id, q.approval, p.id, p.approval], ['D-1', 'A-2', 'D-2', 'A-3'], 'the two counters differ');
  const want = ['A-2', 'A-3'];

  // Command line.
  const j = cli(root, 'decisions', '--json'); assert.equal(j.status, 0, j.stderr);
  const list = JSON.parse(j.stdout); assert.deepEqual(list.map((x) => x.id), want); assert.deepEqual(list.map((x) => x.alias), ['D-1', 'D-2']);
  const text = cli(root, 'decisions').stdout; assert.match(text, /^A-2 \[active\] Which date format/m); assert.match(text, /^A-3 \[pending\] Who may see/m);
  assert.doesNotMatch(text, /^D-\d/m, 'D-n is never the heading'); assert.match(text, /Earlier ID: D-1/); assert.match(text, /approve A-3/);

  // The status service, as the dashboard and the extension read it.
  const dash = await startDashboard(ctx, { port: 0 }); t.after(() => dash.close());
  const o = await (await fetch(`http://127.0.0.1:${dash.port}/api/overview`)).json();
  assert.deepEqual(o.decisions.map((x) => x.id), want); assert.deepEqual(o.decisions.map((x) => x.state), ['active', 'pending']);
  assert.deepEqual(o.approvals.map((a) => a.id), ['A-3'], 'the open question has the same ID as its approval');
  const card = drawnCard(o, 'Decisions'); assert.ok(card, 'the dashboard draws a decisions card');
  assert.deepEqual(card.rows.map((r) => r[0]), ['A-2 (earlier D-1)', 'A-3 (earlier D-2)']); assert.equal(card.rows[1][3], 'approve A-3');

  // The VS Code model.
  const nodes = flat(model.approvalNodes(o, null, null));
  assert.deepEqual(nodes.filter((n) => /^decisions\/A-\d+$/.test(n.id)).map((n) => n.label.split(' ')[0]), want);
  assert.ok(nodes.some((n) => n.id === 'approvals/A-3'), 'the pending one is also waiting for an answer, with the same ID');
  assert.match(nodes.find((n) => n.id === 'decisions/A-2').tooltip, /Earlier ID: D-1/);
  assert.deepEqual(flat(model.approvalNodes({}, null, null)).map((n) => n.id), ['approvals/pending', 'approvals/pending/empty'], 'no decisions, no section');

  // DECISIONS.md.
  writeDocuments(ctx); const md = docs(root);
  assert.deepEqual([...firstCells(part(md, 'Active')), ...firstCells(part(md, 'Waiting for an answer'))], want);

  // Agent prompts: the planner's decision list and a builder's guidance.
  assert.deepEqual(decisionLines(ctx.state).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).split(' ')[0]), want);
  const r = await advance(ctx); const w = r.started.find((x) => x.item === 'T1'); assert.ok(w, 'a builder starts for T1');
  const packet = read(root, w.packet); assert.match(packet, /^- A-2: Which date format/m); assert.doesNotMatch(packet, /^- D-1:/m);
});

test('state and DECISIONS.md written by 0.2.3 still load, and assumptions are replaced when a document is written again', (t) => {
  const { root, ctx } = makeProject(t, { init: { idea: 'A leave tool' } });
  // A decision as 0.2.3 wrote it, one without the fields of later versions, and the old document on disk.
  ctx.store.transact((d) => {
    d.meta.decisionSeq = 2; d.meta.approvalSeq = 3;
    d.approvals['A-3'] = { id: 'A-3', kind: 'decision', title: 'Which queue?', details: [], binding: 'x', items: null, decision: 'D-1', item: null, status: 'approved', requestedAt: '2026-12-01T10:00:00.000Z', closedAt: '2026-12-01T10:05:00.000Z', note: '', evidence: { source: 'user-prompt', session: 's', text: 'approve A-3', hash: 'h' }, applied: '2026-12-01T10:05:00.000Z' };
    d.decisions['D-1'] = { id: 'D-1', question: 'Which queue?', context: '', options: ['Redis', 'None'], recommended: 'Redis', reason: '', items: [], sensitive: false, source: 'stack', risks: [], consequences: [{ option: 'Redis', consequence: '' }, { option: 'None', consequence: '' }], authority: 'user', status: 'approved', answer: 'Redis', at: '2026-12-01T10:00:00.000Z', approval: 'A-3', answeredAt: '2026-12-01T10:05:00.000Z', applied: '2026-12-01T10:05:01.000Z', approvalEvidence: { approval: 'A-3', answer: 'approved', source: 'user-prompt', session: 's', at: '2026-12-01T10:05:00.000Z', hash: 'h' } };
    d.decisions['D-2'] = { id: 'D-2', question: 'Which region?', options: [], recommended: 'EU', status: 'approved', answer: 'EU', at: '2026-11-01T10:00:00.000Z' };
    d.meta.assumptions = ['Old assumption of an earlier requirements run'];
  });
  write(root, '.devpilot/docs/DECISIONS.md', '# Sample: decisions\n\n| ID | Question | Recommended | Status | Answer |\n|---|---|---|---|---|\n| D-1 | Which queue? | Redis | approved | Redis |\n\n## Assumptions\n\n- Old assumption of an earlier requirements run\n');
  const again = createContext(root); assert.ok(writeDocuments(again).includes('DECISIONS.md'));
  let md = docs(root);
  assert.deepEqual(firstCells(part(md, 'Active')), ['A-3', 'D-2'], 'a decision without an approval keeps its own ID');
  assert.match(part(md, 'Active'), /typed "approve A-3"/); assert.match(part(md, 'Active'), /recorded by an earlier version/i);
  assert.match(part(md, 'Assumptions'), /Old assumption/, 'state without assumptions per document keeps the list it has');

  // Assumptions per document: a document written again replaces its assumptions; the list in meta only grows.
  const s = again.state.stages.requirements; assert.ok(s, 'the idea gives the project a requirements stage');
  again.store.transact((d) => { Object.assign(d.stages.requirements, { status: 'done', assumptions: ['Passwords are stored as bcrypt hashes'] }); d.meta.assumptions = ['Passwords are stored as bcrypt hashes']; });
  writeDocuments(again); assert.match(part(docs(root), 'Assumptions'), /bcrypt/);
  again.store.transact((d, emit) => replan(d, emit, again.config, { from: 'requirements' }));
  assert.deepEqual(currentAssumptions(again.state), [], 'a document being written again has no assumptions yet');
  again.store.transact((d) => { Object.assign(d.stages.requirements, { status: 'done', assumptions: ['Passwords are stored as Argon2id hashes'] }); d.meta.assumptions = [...d.meta.assumptions, 'Passwords are stored as Argon2id hashes']; });
  writeDocuments(again); md = docs(root);
  assert.match(part(md, 'Assumptions'), /Argon2id/); assert.doesNotMatch(part(md, 'Assumptions'), /bcrypt/, 'replaced, not accumulated');
  assert.deepEqual(currentAssumptions(again.state).map((a) => a.text), ['Passwords are stored as Argon2id hashes']);
});
