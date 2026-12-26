// Readable documents, written from the project state. They are output only: the engine never reads them back.
import fs from 'node:fs';
import path from 'node:path';
import { ancestors, criticalPath, leaves } from './plan.mjs';
import { effective, satisfiesDependents } from './lifecycle.mjs';
import { approvalCheck } from './approvals.mjs';
import { coverage } from './registry.mjs';
import { progress, statusText } from './report.mjs';
import { redact, writeFileAtomic } from './util.mjs';
import { projectWork } from './spaces.mjs';
import { currentAssumptions, decisionRecords } from './decisions.mjs';

const list = (a, empty = 'None') => (a.length ? a.map((x) => `- ${x}`).join('\n') : empty);
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
const table = (head, rows) => `| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n')}`;

/**
 * DECISIONS.md, written from the decision model (decisions.mjs) alone: every decision once, under its state, by the ID it is
 * answered with, with who decided and how, and the assumptions of the documents as they are now. Nothing in it depends on
 * the time it is written, so the same state writes the same file.
 */
export function decisionsDocument(d, name) {
  const all = decisionRecords(d); const of = (s) => all.filter((q) => q.state === s);
  const asked = (q) => `${q.question}${q.supersedes ? ` (replaces ${q.supersedes})` : ''}`;
  const earlier = (q) => q.aliases.join(', ');
  const part = (title, head, rows) => `## ${title}\n\n${rows.length ? table(head, rows) : 'None.'}`;
  const assumptions = currentAssumptions(d).map((a) => `${a.text}${a.title ? ` (${a.title})` : ''}`);
  return [
    `# ${name}: decisions`,
    'Each decision has one ID: the approval ID it is answered with (A-n). Answer an open one by typing "approve A-n", "approve A-n <your own answer>" or "reject A-n" in Claude Code. To change an answer, ask again with: devpilot decision add --supersedes A-n. The old answer holds until the new one is given. "Earlier ID" is the number versions up to 0.2.3 showed for the same decision.',
    part('Active', ['ID', 'Question', 'Answer', 'Decided', 'Earlier ID'], of('active').map((q) => [q.id, asked(q), q.answer ?? '', q.provenance.text, earlier(q)])),
    part('Waiting for an answer', ['ID', 'Question', 'Recommended', 'Asked', 'Earlier ID'], of('pending').map((q) => [q.id, asked(q), q.recommended, q.provenance.text, earlier(q)])),
    part('Rejected', ['ID', 'Question', 'Decided', 'Earlier ID'], of('rejected').map((q) => [q.id, asked(q), q.provenance.text, earlier(q)])),
    part('Superseded', ['ID', 'Question', 'Answer', 'Replaced by', 'Decided', 'Earlier ID'], of('superseded').map((q) => [q.id, asked(q), q.answer ?? '', q.supersededBy ?? '', q.provenance.text, earlier(q)])),
    `## Assumptions\n\nThe assumptions of the preparation documents as they are now. When a document is written again, its assumptions are replaced.\n\n${list(assumptions)}`,
  ].join('\n\n');
}

export function writeDocuments(ctx) {
  const d = ctx.state; const c = ctx.config; const dir = path.join(ctx.root, '.devpilot', 'docs'); const name = c.project.name;
  const work = projectWork(leaves(d.items)); const approved = approvalCheck(ctx, d); const order = { epic: 0, story: 1, task: 2, micro: 3 }; const written = [];
  const put = (f, body) => { const p = path.join(dir, f); const text = redact(`${body.trim()}\n`); if (fs.existsSync(p) && fs.readFileSync(p, 'utf8') === text) return; writeFileAtomic(p, text); written.push(f); };
  const tree = projectWork(Object.values(d.items)).sort((a, b) => (ancestors(d.items, a).reverse().map((x) => x.id).join('/') < ancestors(d.items, b).reverse().map((x) => x.id).join('/') ? -1 : 1));
  const cp = criticalPath(d.items, satisfiesDependents); let at = [...cp.minutes].sort((a, b) => b[1] - a[1])[0]?.[0]; const chain = [];
  while (at && !chain.includes(at)) { chain.push(at); at = (cp.dependants.get(at) ?? []).sort((a, b) => cp.minutes.get(b) - cp.minutes.get(a))[0]; }
  const cov = coverage(d);
  put('IMPLEMENTATION_PLAN.md', `# ${name}: implementation plan\n\n${d.meta.objective ?? ''}\n\n${work.length} tasks. Longest chain: ${chain.join(' → ') || 'none'}.\n\n${tree.map((i) => `${'  '.repeat(order[i.kind])}- **${i.id}** ${i.title}${work.includes(i) ? ` (${i.role}, ${i.estimateMinutes ?? '?'} min${i.risk === 'high' ? ', high risk' : ''})` : ''}${i.dependsOn.length ? `. After ${i.dependsOn.join(', ')}` : ''}`).join('\n')}\n\n## Requirements\n\n${table(['Requirement', 'Tasks', 'State'], cov.rows.map((r) => [`${r.id}: ${r.text.slice(0, 160)}`, r.tasks.join(', '), d.meta.notPlanned?.[r.id] ? `not planned: ${d.meta.notPlanned[r.id]}` : r.state]))}`);
  put('TASKS.md', `# ${name}: tasks\n\n${work.map((i) => `## ${i.id}: ${i.title}\n\nStatus: ${effective(d, i, { approved }).label}${i.commit ? ` (${i.commit.slice(0, 10)})` : ''}\n\n${i.objective ? `${i.objective}\n\n` : ''}Acceptance:\n\n${list(i.acceptance.map((a) => `${a.id}: ${a.text}${a.result ? ` (${a.result})` : ''}`))}\n\nFiles: ${i.files.join(', ')}\n\nTests: ${i.tests.join(', ') || 'chosen by the builder'}${i.gates.length ? `\n\nGates: ${i.gates.map((g) => `${g.title} (${g.status})`).join('; ')}` : ''}`).join('\n\n')}`);
  put('TEST_STRATEGY.md', `# ${name}: test strategy\n\nChecks are chosen from what a change affects. A result is reused only while everything it depends on is unchanged. When the effect is uncertain, more checks run.\n\n${table(['Check', 'Command', 'Runs'], [...c.tests.discover.map((t) => [t.pattern, t.command.join(' '), 'when affected']), ...c.tests.units.map((u) => [u.id, u.command.join(' '), u.scope === 'delivery' ? 'before delivery' : 'when affected'])])}\n\nChanges to these files affect every check: ${c.tests.broadTriggers.join(', ')}\n\nBefore delivery: ${c.tests.deliveryScope === 'all' ? 'every check' : 'affected checks'} on the combined change.`);
  put('REVIEW_POLICY.md', `# ${name}: review policy\n\n- At least ${c.review.minReviews} independent review(s) for each task; more only for findings, corrections or relevant changes, up to ${c.review.maxRounds} rounds before an escalation${c.review.earlyExit ? '. May end after a clean review, with your approval' : ''}.\n- Cycle 1 covers the whole task. Later cycles cover only what changed, open findings and what the change affects.\n- A cycle without changes is a short confirmation with one focus.\n- Findings that stop a task: ${c.review.blocking.join(', ')}.\n- At most ${c.review.attemptsPerFinding} attempts for each finding and ${c.review.extraCycles} extra cycles. After that, you are asked.\n- The agent that wrote the code never reviews it.`);
  put('DELIVERY_POLICY.md', `# ${name}: delivery policy\n\n- Commits: ${c.commits.auto ? 'one for each verified task, created automatically' : 'not created automatically'}.\n- Pull requests: ${c.delivery.authorized && c.delivery.provider !== 'none' ? `created automatically with ${c.delivery.provider}, at most one open for each route. An open pull request does not change` : 'off'}.\n${c.delivery.routes.map((r) => `- Route ${r.id}: ${r.source || 'verified commits'} → ${r.target}`).join('\n')}\n- People approve and merge. DevPilot never approves, merges or force-pushes.`);
  put('DECISIONS.md', decisionsDocument(d, name));
  put('PROJECT_STATUS.md', `# ${name}: status\n\n\`\`\`text\n${statusText(ctx, { p: progress(ctx, d), plain: true })}\n\`\`\``);
  return written;
}
