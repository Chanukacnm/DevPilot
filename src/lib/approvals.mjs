// Approvals. The engine writes requests; only input typed or chosen by the user can answer them (see hooks/hook.mjs).
// An approval is bound to exactly what was shown: if the scope or the policies change afterwards, it no longer counts.
import { clip, fail, hashOf, nowIso, sha256 } from './util.mjs';
import { policyFingerprint, withDesignPolicy } from './config.mjs';
import { ancestors, leaves } from './plan.mjs';
import { isCapability, projectWork } from './spaces.mjs';
import { addSignature, localIdentity, progressOf, requirementText, roleGate, signatureOf, waitingText, whoText } from './roles.mjs';
import { protectedBranches, scopeBranch, targetsOf, taskStrategy } from './branch-policy.mjs';

const ID = 'A-\\d{1,6}';

/**
 * What only the user's own typed "approve A-n" answers, never a choice in a dialog. An agent puts a dialog together, so it
 * cannot show which plan, design, deployment, weaker policy or accepted risk is meant. The hook and the policy use this too.
 */
export const TYPED_ONLY = Object.freeze({ scope: 'the scope', design: 'a design', deployment: 'a deployment', 'policy-change': 'a weaker policy', 'accept-security-risk': 'a security risk acceptance', migration: 'a destructive migration, a change to migration history or a migration run outside development', 'breaking-api-change': 'a breaking API change', extension: 'an extension', 'accept-stage-findings': 'an acceptance of planning-stage review findings', isolation: 'task worktrees for parallel agents', 'protected-branch': 'a commit or push on a protected branch', 'gate-removal': 'the removal of a gate', 'release-restriction': 'the release of a restriction you set' });
export const typedOnly = (kind) => Object.hasOwn(TYPED_ONLY, kind);

export function requestApproval(ctx, d, emit, { kind, title, details = [], binding, items = null, decision = null, item = null, authors = null }) {
  const same = Object.values(d.approvals).find((a) => a.status === 'pending' && a.kind === kind && a.item === item && a.decision === decision && (!['gate', 'plugin', 'gate-removal', 'release-restriction'].includes(kind) || a.title === title) && (kind !== 'design' || a.items?.gate === items?.gate));
  if (same && same.binding === binding) return same;
  if (same) { same.status = 'superseded'; same.closedAt = nowIso(ctx.now()); }
  const n = (d.meta.approvalSeq ?? 0) + 1;
  d.meta.approvalSeq = n;
  const a = { id: `A-${n}`, kind, title, details, binding, items, decision, item, status: 'pending', requestedAt: nowIso(ctx.now()) };
  // Approval roles of the policy: who requested it and who wrote the change are kept for separation of duties.
  const req = ctx.config ? roleGate(ctx, d, a) : null;
  if (req) Object.assign(a, { details: [...details, requirementText(req)], ...(req.separate ? { requestedBy: localIdentity(ctx), authors: (authors ?? []).slice(0, 20) } : {}) });
  d.approvals[a.id] = a;
  emit('approval.requested', { summary: `${a.id}: ${title}` });
  return a;
}

/** One request that covers the scope and the policies, so ordinary tasks need no further approval. */
export function requestScopeApproval(ctx, d, emit) {
  const all = projectWork(Object.values(d.items));
  if (!all.length) fail('NO_PLAN', 'There is no plan to approve yet.');
  const c = ctx.config; const work = projectWork(leaves(d.items));
  const items = Object.fromEntries(all.map((i) => [i.id, i.scope]));
  const documents = Object.fromEntries(Object.values(d.stages).filter((s) => s.document && s.hash).map((s) => [s.document, s.hash]));
  const policy = policyFingerprint(c, d); const binding = hashOf({ items, policy, documents });
  // What the user turned down is not asked again. It is asked when the plan or the policies are different.
  const no = Object.values(d.approvals).filter((a) => a.kind === 'scope').at(-1); if (no?.status === 'rejected' && no.binding === binding) return null;
  const details = [
    `Scope: ${work.length} task(s) in ${all.filter((i) => i.kind === 'epic').length} epic(s)${work.some((w) => w.deferred) ? `, ${work.filter((w) => w.deferred).length} deferred` : ''}`,
    ...(c.deferred.length ? [`Left for later: ${c.deferred.join(', ')}`] : []),
    ...(Object.keys(documents).length ? [`Documents: ${Object.keys(documents).join(', ')}`] : []),
    `Mode: ${c.mode}${c.mode === 'strict' ? ' (each task also needs its own approval)' : ''}`,
    `Workers: at most ${c.concurrency.maxWorkers} at once, in ${taskStrategy(ctx, d) === 'worktree' ? 'separate working copies' : 'the project folder; tasks whose files overlap run one after the other'}`,
    `Reviews: ${c.review.cycles} independent cycles${c.review.earlyExit ? '. Asks to stop after the first clean review' : ''}`,
    `Testing: affected checks for each task, ${c.tests.deliveryScope === 'all' ? 'every check' : 'affected checks'} before delivery`,
    `Commits: ${c.commits.auto ? 'created automatically after verification' : 'not created automatically'}`,
    `Protected branches (commits and pushes there need their own typed approval): ${protectedBranches(c).filter((b) => !targetsOf(c).includes(b)).join(', ') || 'none besides the targets'}${targetsOf(c).length ? `. Pull request targets (commits there need their own typed approval, and DevPilot never pushes them): ${targetsOf(c).join(', ')}` : ''}`,
    ...(c.team?.enabled ? [`Team coordination: DevPilot creates and updates the branch "${c.team.branch}" on ${c.team.remote}. It holds task claims and worker counts${c.team.share?.length ? `, and also ${c.team.share.map((k) => ({ blockers: 'your open blockers', approvals: 'your approvals with who gave them', delivery: 'your pull request records' })[k] ?? k).join(', ')} (titles and links, redacted)` : ''}, no project files`] : []),
    `Own skills and agents: ${c.capabilities.enabled ? `created, reviewed and tested automatically for repeated work, at most ${c.capabilities.maxActive}. They stay in this project` : 'off'}`,
    `Pull requests: ${c.delivery.authorized && c.delivery.provider !== 'none' ? `created automatically (${c.delivery.provider}) for ${c.delivery.routes.map((r) => `${r.source || 'the working branch'} → ${r.target}`).join(', ')}. People approve and merge them` : 'off. Verified commits stay local'}`,
  ];
  const scope = requestApproval(ctx, d, emit, { kind: 'scope', title: 'Approve the project scope and execution policies', details, binding, items: { scope: items, policy, documents } });
  // BR-1: commits on a protected branch need their own approval, asked right after the scope, which names it in a warning.
  const guarded = scopeBranch(ctx, d, emit); const warning = (x) => /^Warning: .*Approving the scope does not allow commits on it/.test(x);
  if (scope.status === 'pending') scope.details = [...scope.details.filter((x) => !warning(x)), ...(guarded ? [guarded.text] : [])];
  return scope;
}

export function resolveApproval(ctx, d, emit, id, answer, { source, session = null, text = '', note = '', env = process.env }) {
  const a = d.approvals[id];
  if (!a) fail('UNKNOWN_APPROVAL', `There is no approval request ${id}.`);
  if (a.status !== 'pending') return { changed: false, approval: a };
  if (!['user-prompt', 'user-question'].includes(source)) fail('NOT_USER_INPUT', 'Only the user can answer an approval request. Type "approve <id>" in the chat.');
  // A design is shown as files, not in a dialog, so a choice in a dialog cannot show what is approved.
  if (a.kind === 'design' && source !== 'user-prompt') fail('NOT_USER_INPUT', `A design is approved only by typing "approve ${a.id}" or "reject ${a.id} <what to change>" in the chat.`);
  // An agent puts a dialog together. Allowing a deployment needs the user's own words.
  if (a.kind === 'deployment' && source !== 'user-prompt') fail('NOT_USER_INPUT', `A deployment is authorized only by typing "approve ${a.id}" in the chat.`);
  if (typedOnly(a.kind) && source !== 'user-prompt') fail('NOT_USER_INPUT', `${TYPED_ONLY[a.kind][0].toUpperCase()}${TYPED_ONLY[a.kind].slice(1)} is approved only by typing "approve ${a.id}" in the chat.`);
  // With approval roles or separation of duties, the answer is the signature of the person at this machine. The request is
  // approved once every role (and number of people) it needs has signed this version; until then it stays open.
  const req = answer === 'approved' && ctx.config ? roleGate(ctx, d, a, { env }) : null;
  if (req) {
    const who = localIdentity(ctx); const r = signatureOf(a, req, who, { at: nowIso(ctx.now()), source, session });
    if (r.signature) { addSignature(a, r.signature); emit('approval.signed', { summary: `${a.id}: approved by ${whoText(who)}${r.signature.roles.length ? ` as ${r.signature.roles.join(', ')}` : ''}` }); }
    const p = progressOf(a, req);
    if (!p.complete) { if (!r.signature) fail('NOT_AUTHORIZED', `${a.id} was not approved: ${r.why}. It still needs ${waitingText(p)}.`); return { changed: true, approval: a, waiting: waitingText(p) }; }
  }
  a.status = answer;
  a.closedAt = nowIso(ctx.now());
  a.note = clip(note, 1000); a.evidence = { source, session, text: clip(text, 300), hash: sha256(text) };
  emit(`approval.${answer}`, { summary: `${a.id} ${answer}: ${a.title}` });
  if (a.kind === 'decision' && a.decision && d.decisions[a.decision]) {
    const q = d.decisions[a.decision];
    q.status = answer === 'approved' || note ? 'approved' : 'rejected'; // "reject A-1 use our own server" is an answer too
    q.answer = answer === 'approved' ? note || q.recommended || 'approved' : note || null;
    q.approval = a.id; q.answeredAt = a.closedAt;
    // The decision says itself where its answer came from, so the register can be read without the approval records.
    q.approvalEvidence = { approval: a.id, answer, source, session, at: a.closedAt, hash: a.evidence.hash };
  }
  return { changed: true, approval: a };
}

/** Is this the approval of exactly this version? An approval of an earlier version does not count for a later one. */
export const approvedFor = (a, binding) => !!a && a.status === 'approved' && a.binding === binding;

/** Words after the ID are the answer to a question. For anything else they could be a condition or a doubt, so nothing is recorded. */
export function unclear(a, note) {
  const rest = String(note ?? '').replace(/^[\s.!,]*(?:please|thanks|thank you|ok(?:ay)?)?[\s.!]*$/i, ''); if (!rest) return null;
  if (a?.kind !== 'decision') return `${a?.id ?? 'It'} can only be approved or rejected as it is. The message says more ("${clip(rest, 80)}"), so nothing was recorded`;
  return /\?\s*$|^\?|\b(?:not yet|wait|have not decided|haven't decided|not sure)\b/i.test(rest) ? `The answer to ${a.id} is not clear ("${clip(rest, 80)}"), so nothing was recorded` : null;
}

/**
 * What the user typed. The VS Code extension can put the open file or the selection in front of it. Everything up to the
 * last closing mark is left out, so text inside a file can never pass as typed text.
 */
export const typed = (prompt) => { let t = String(prompt ?? '').trim(); for (let m; (m = /^<(ide_[a-z_]+)>[\s\S]*<\/\1>\s*/.exec(t));) t = t.slice(m[0].length); return t.trim(); };
/** Does this text contain an answer to a request? Used to keep Claude from sending one as if the user had typed it. */
export const looksLikeAnswer = (text) => /\b(?:approve|reject)\s+A-\d/i.test(String(text ?? ''));

/** Read an answer out of something the user typed. Only a message that starts with the answer counts. */
export function parseAnswer(prompt) {
  const text = typed(prompt);
  const m = new RegExp(`^(?:/devpilot:)?(approve|reject)\\s+(${ID}(?:(?:\\s*,\\s*|\\s+and\\s+|\\s+)${ID})*)\\b[\\s:,.-]*([\\s\\S]{0,1000})$`, 'i').exec(text);
  return m ? { answer: m[1].toLowerCase() === 'approve' ? 'approved' : 'rejected', ids: m[2].toUpperCase().match(/A-\d+/g), note: m[3].trim() } : null;
}

export function scopeApproval(ctx, d = ctx.state) {
  // A capability task has other test settings, not other policies. Its fingerprint was made without the state, so the
  // design settings of a project with design stages are added here.
  const policy = ctx.policy !== undefined ? withDesignPolicy(ctx.policy, ctx.config, d) : policyFingerprint(ctx.config, d);
  const list = Object.values(d.approvals).filter((a) => a.kind === 'scope' && a.status === 'approved');
  return { current: list.filter((a) => a.items.policy === policy), outdated: list.filter((a) => a.items.policy !== policy) };
}

/** Is this task inside what the user approved? */
export function approvalCheck(ctx, d = ctx.state) {
  if (ctx.config.mode === 'advisory') return () => false;
  const { current } = scopeApproval(ctx, d);
  const covered = (it) => current.some((a) => a.items.scope[it.id] === it.scope);
  const held = designHold(ctx, d);
  const single = new Set(Object.values(d.approvals).filter((a) => a.kind === 'task' && a.status === 'approved').map((a) => `${a.item}:${a.binding}`));
  return (item) => {
    // Improving its own tools is part of the approved policies. It never needs a separate approval and never adds scope.
    if (isCapability(item)) return ctx.config.capabilities.enabled && current.length > 0;
    if (held.length && item.verification !== 'verified' && ancestors(d.items, item).some((n) => held.some((k) => n[k]?.length))) return false;
    if (ctx.config.mode === 'strict' && !single.has(`${item.id}:${item.scope}`)) return false;
    if (covered(item)) return true;
    // A micro-task added later is a breakdown of an approved task, as long as it claims no new requirement or higher risk.
    const parent = item.kind === 'micro' ? ancestors(d.items, item)[1] : null;
    return !!parent && covered(parent) && !(item.risk === 'high' && parent.risk !== 'high') && (item.requirements ?? []).every((r) => (parent.requirements ?? []).includes(r));
  };
}

/**
 * Design IDs whose gate is not approved now, because the design changed after the approval, is being revised, or its
 * recorded files were changed outside DevPilot. Tasks that name them wait. Read from the gates in the saved state, not
 * from the setting, so turning design first off never releases work that was designed; requirement changes are handled
 * by planning again.
 */
function designHold(ctx, d) {
  const REFS = { design: ['screens', 'components'], architecture: ['entities', 'dtos', 'endpoints', 'architecture'] };
  return Object.values(d.stages ?? {}).filter((s) => REFS[s.gate] && s.status !== 'skipped' && (s.tampered?.length || !(s.status === 'done' && d.approvals[s.approval]?.status === 'approved'))).flatMap((s) => REFS[s.gate]);
}

export const earlyExitApproved = (ctx, d = ctx.state) => ctx.config.review.earlyExit && scopeApproval(ctx, d).current.length > 0;
