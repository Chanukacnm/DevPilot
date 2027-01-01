// Approvals. The engine writes requests; only input typed or chosen by the user can answer them (see hooks/hook.mjs).
// An approval is bound to exactly what was shown: if the scope or the policies change afterwards, it no longer counts.
import { clip, fail, hashOf, matchesAny, nowIso, sha256, uniq } from './util.mjs';
import { policyFingerprint, withDesignPolicy } from './config.mjs';
import { ancestors, leaves } from './plan.mjs';
import { isCapability, projectWork } from './spaces.mjs';
import { addSignature, localIdentity, progressOf, requirementText, roleGate, signatureOf, waitingText, whoText } from './roles.mjs';
import { protectedBranches, scopeBranch, targetsOf, taskStrategy } from './branch-policy.mjs';
import { markVersions } from './artifacts.mjs';
import { configApproval } from './delivery-config.mjs';

const ID = 'A-\\d{1,6}';

/**
 * What only the user's own typed "approve A-n" answers, never a choice in a dialog. An agent puts a dialog together, so it
 * cannot show which plan, design, deployment, weaker policy or accepted risk is meant. The hook and the policy use this too.
 */
export const TYPED_ONLY = Object.freeze({ scope: 'the scope', design: 'a design', deployment: 'a deployment', 'policy-change': 'a weaker policy', 'accept-security-risk': 'a security risk acceptance', migration: 'a destructive migration, a change to migration history or a migration run outside development', 'breaking-api-change': 'a breaking API change', extension: 'an extension', 'accept-stage-findings': 'an acceptance of planning-stage review findings', isolation: 'task worktrees for parallel agents', 'protected-branch': 'a commit or push on a protected branch', 'gate-removal': 'the removal of a gate', 'release-restriction': 'the release of a restriction you set', 'branch-adoption': 'the adoption of the checked-out branch', 'delivery-config': 'the delivery configuration' });
export const typedOnly = (kind) => Object.hasOwn(TYPED_ONLY, kind);

/**
 * The subject a request is about: a gate (by ID, so a renamed gate keeps its request's subject), a decision with its
 * version, or for other kinds the title. A pending request for the same subject with another binding is superseded.
 */
const sameSubject = (a, { kind, title, decision, item, gate, items }) => a.kind === kind && a.item === item && a.decision === decision
  && (gate ? a.gate === gate : !['gate', 'plugin', 'gate-removal', 'release-restriction'].includes(kind) || a.title === title) && (kind !== 'design' || a.items?.gate === items?.gate);
/** Close a pending request without an answer (superseded or withdrawn), with its history. */
export function closeRequest(ctx, a, status, { note = '', by = 'DevPilot', replacement = null } = {}) {
  const at = nowIso(ctx.now()); a.status = status; a.closedAt = at; if (replacement) a.supersededBy = replacement;
  a.history = [...(a.history ?? []), { at, action: status, by, note: clip(note, 300), ...(replacement ? { replacement } : {}) }].slice(-20);
  return a;
}

export function requestApproval(ctx, d, emit, { kind, title, details = [], binding, items = null, decision = null, item = null, authors = null, gate = null, subject = null }) {
  const same = Object.values(d.approvals).find((a) => a.status === 'pending' && sameSubject(a, { kind, title, decision, item, gate, items }));
  if (same && same.binding === binding) return same;
  const n = (d.meta.approvalSeq ?? 0) + 1;
  d.meta.approvalSeq = n;
  if (same) closeRequest(ctx, same, 'superseded', { note: 'what it asks about changed', replacement: `A-${n}` });
  const a = { id: `A-${n}`, kind, title, details, binding, items, decision, item, ...(gate ? { gate } : {}), ...(subject ? { subject } : {}), ...(same ? { replaces: same.id } : {}), status: 'pending', requestedAt: nowIso(ctx.now()) };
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
    `Reviews: at least ${c.review.minReviews} independent review${c.review.minReviews === 1 ? '' : 's'} of each task; more only for findings, corrections or relevant changes, up to ${c.review.maxRounds} rounds before an escalation${c.review.earlyExit && c.review.minReviews > 1 ? '. Asks to stop after the first clean review' : ''}`,
    `Testing: affected checks for each task, ${c.tests.deliveryScope !== 'all' ? 'affected checks' : c.tests.deliveryEvidence === 'tree' ? 'every check run on the delivered content' : 'every check, reusing results whose dependencies are unchanged,'} before delivery`,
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
  // "approve A-5 please" is a bare approve, not the answer "please"; but an option of the question is always that option (OK | Cancel).
  const chosen = optionOf(a?.kind === 'decision' ? d.decisions?.[a.decision]?.options : [], note);
  note = chosen ?? withoutCourtesy(note);
  if (!a) fail('UNKNOWN_APPROVAL', `There is no approval request ${id}.`);
  if (a.status !== 'pending') {
    // An answer to a request that was superseded or withdrawn is kept as a note and changes nothing.
    if (['superseded', 'withdrawn'].includes(a.status) && ['user-prompt', 'user-question'].includes(source)) a.lateAnswers = [...(a.lateAnswers ?? []), { at: nowIso(ctx.now()), answer, source, session }].slice(-5);
    return { changed: false, approval: a };
  }
  if (!['user-prompt', 'user-question'].includes(source)) fail('NOT_USER_INPUT', 'Only the user can answer an approval request. Type "approve <id>" in the chat.');
  // "reject A-5 OK" names an option: it may mean "not OK" or "OK, then". Nothing is recorded until it is clear (TS-16).
  if (answer === 'rejected' && chosen) fail('UNCLEAR_ANSWER', `The answer to ${a.id} is not clear: it rejects and names the option "${chosen}", so nothing was recorded. To choose it, type: approve ${a.id} ${chosen}. Otherwise type: reject ${a.id} <what should be done instead>`);
  // A question with options and no recommendation has no answer a bare approve could stand for (DP-027).
  const asked = a.kind === 'decision' ? d.decisions?.[a.decision] : null;
  if (asked && answer === 'approved' && !String(note ?? '').trim() && asked.options?.length && !asked.recommended) fail('NEEDS_CHOICE', `${a.id} has no recommended answer, so "approve" alone does not say which option. Type: approve ${a.id} <${asked.options.join(' | ')}>`);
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

/** Why an answer changed nothing: the request was answered, superseded (by which request) or withdrawn already. */
export const closedText = (a) => `${a.id} was ${a.status === 'superseded' ? `superseded${a.supersededBy ? ` by ${a.supersededBy}` : ''}, so nothing was recorded for it${a.supersededBy ? `. Answer ${a.supersededBy} instead` : ''}` : a.status === 'withdrawn' ? 'withdrawn, so nothing was recorded for it' : `already ${a.status}`}`;

/** The kinds of request DevPilot asks for by itself while they are needed: a withdrawal of one would not last. */
const ASKED_BY_DEVPILOT = Object.freeze({ scope: 'the scope', design: 'a design', commit: 'an unexpected commit', 'commit-task': 'a task commit', task: 'a task', 'protected-branch': 'a commit or push on a protected branch', plugin: 'turning DevPilot on', 'breaking-api-change': 'a breaking API change' });
/** Withdraw a pending request: nothing it would allow is allowed, and it is kept with its history. */
export function withdrawApproval(ctx, d, emit, id, { reason = '' } = {}) {
  const a = d.approvals[id]; if (!a) fail('UNKNOWN_APPROVAL', `There is no approval request ${clip(id, 20)}.`);
  if (a.status !== 'pending') fail('NOT_PENDING', `${a.id} is ${a.status}. Only a pending request is withdrawn.`);
  // A question would be left with no request the user can answer, and the gates waiting for it with no way on.
  if (a.kind === 'decision') fail('DECISION_REQUEST', `${a.id} asks a question. Change the question instead (devpilot decision add with the new text; the changed question supersedes ${a.id}), or ask it again: devpilot approval reask ${a.id}`);
  // DevPilot asks for the others by itself while they are needed, so a withdrawal would have no lasting effect.
  if (Object.hasOwn(ASKED_BY_DEVPILOT, a.kind)) fail('NOT_WITHDRAWABLE', `${a.id} cannot be withdrawn: DevPilot asks for ${ASKED_BY_DEVPILOT[a.kind]} by itself while it is needed, so it would be asked again. Answer it instead${a.kind === 'commit' ? ` (reject ${a.id} leaves the commit out of delivery)` : `, or reject it with what should change: reject ${a.id} <what to change>`}.`);
  const why = clip(String(reason ?? '').trim(), 300); if (!why) fail('USAGE', `Say why: devpilot approval withdraw ${a.id} --reason "<why>"`);
  closeRequest(ctx, a, 'withdrawn', { note: why, by: `session ${ctx.session}` });
  const again = a.kind === 'gate' ? `devpilot gate request ${a.gate}` : a.kind === 'gate-removal' ? `devpilot gate remove ${a.gate} --reason "<why>"` : a.kind === 'release-restriction' ? 'devpilot restrict release <restriction>' : 'run the command that asked for it again';
  emit('approval.withdrawn', { summary: `${a.id} withdrawn: ${clip(a.title, 120)} (${why}). It is not asked again by itself while it stays the same; to ask again: ${again}` });
  return a;
}

/** Ask a pending request again as a new request with the same subject and binding; the old one is superseded. */
export function reaskApproval(ctx, d, emit, id) {
  const a = d.approvals[id]; if (!a) fail('UNKNOWN_APPROVAL', `There is no approval request ${clip(id, 20)}.`);
  if (a.status !== 'pending') fail('NOT_PENDING', `${a.id} is ${a.status}. Only a pending request is asked again; ask for the thing itself again instead.`);
  const n = (d.meta.approvalSeq ?? 0) + 1; d.meta.approvalSeq = n; const next = `A-${n}`;
  const { id: _id, status: _s, requestedAt: _r, history: _h, signatures: _g, lateAnswers: _l, ...rest } = a;
  closeRequest(ctx, a, 'superseded', { note: 'asked again', by: `session ${ctx.session}`, replacement: next });
  const b = { ...rest, id: next, replaces: a.id, status: 'pending', requestedAt: nowIso(ctx.now()), history: [{ at: nowIso(ctx.now()), action: 'asked again', by: `session ${ctx.session}`, replaces: a.id }] };
  d.approvals[next] = b;
  if (a.kind === 'decision' && d.decisions[a.decision]?.approval === a.id) d.decisions[a.decision].approval = next;
  // A design: the stage and the version record in the design manifest name the request that is asked now.
  const stage = a.kind === 'design' ? d.stages?.[a.items?.stage] : null;
  if (stage?.approval === a.id) { stage.approval = next; const versions = a.items?.artifacts ?? {}; markVersions(ctx.root, Object.keys(versions), 'awaiting-approval', { versions, approval: next }); }
  emit('approval.requested', { summary: `${next}: ${b.title} (asked again, replaces ${a.id})` });
  return b;
}

/** Is this the approval of exactly this version? An approval of an earlier version does not count for a later one. */
export const approvedFor = (a, binding) => !!a && a.status === 'approved' && a.binding === binding;

/** Words after the ID are the answer to a question. For anything else they could be a condition or a doubt, so nothing is recorded. */
/** The option of a question a note names (case, end punctuation and okay for ok aside, on both sides), or null; never for an empty note. */
export const optionOf = (options, note) => { const plain = (x) => String(x ?? '').trim().replace(/[.!]+$/, '').toLowerCase().replace(/^okay$/, 'ok'); const n = plain(note); return n ? (options ?? []).find((o) => plain(o) === n) ?? null : null; };
/** A note that holds only a courtesy word (please, thanks, ok) says nothing more than the approve or reject itself. */
export const withoutCourtesy = (note) => String(note ?? '').replace(/^[\s.!,]*(?:please|thanks|thank you|ok(?:ay)?)?[\s.!]*$/i, '');
export function unclear(a, note, options = []) {
  if (optionOf(options, note)) return null; // an option of the question is a clear answer, also "Wait" or "Not sure"
  const rest = withoutCourtesy(note); if (!rest) return null;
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
  const now = (a) => a.items.policy === policy || carried(d, a.items.policy, policy);
  return { current: list.filter(now), outdated: list.filter((a) => !now(a)) };
}
/**
 * Does a typed delivery-config approval carry a scope approval of fingerprint `from` to `to`? Each records the fingerprints
 * before and after it wrote the remote and a route's source and target, and nothing else (delivery-config.mjs).
 */
function carried(d, from, to) {
  const edges = Object.values(d.approvals).filter((a) => a.kind === 'delivery-config' && a.status === 'approved' && a.items?.carries?.length).flatMap((a) => a.items.carries);
  if (!edges.length) return false;
  const seen = new Set([from]); const todo = [from];
  while (todo.length) { const x = todo.pop(); if (x === to) return true; for (const [a, b] of edges) if (a === x && !seen.has(b)) { seen.add(b); todo.push(b); } }
  return false;
}

/**
 * A CI correction (ci-failures.mjs) under the user's delivery-config approval for the route of its open pull request: covered
 * while every file it planned or changed is a file of that pull request's tasks. Any other file needs the scope approval.
 * `routeCache` keeps the answer for each route within one check, since it asks Git for the remote and the branch.
 */
export function fixCovered(ctx, d, item, routeCache = new Map()) {
  const rec = item?.ciFix ? d.prs?.[item.ciFix.pr] : null; if (rec?.state !== 'open') return false;
  const route = ctx.config.delivery.routes.find((r) => r.id === rec.route); if (!route) return false;
  if (!routeCache.has(route.id)) routeCache.set(route.id, configApproval(ctx, d, route));
  const approval = routeCache.get(route.id); if (!approval) return false;
  // Only a pull request to the target and on the repository the approval names (AD-1), and only the task as DevPilot made it:
  // a CI correction that the plan changed afterwards is new scope (AD-2).
  if (rec.target !== route.target || (rec.remoteId && rec.remoteId !== approval.items.repo)) return false;
  if (!item.ciFix.scope || item.scope !== item.ciFix.scope) return false;
  const theirs = uniq((rec.items ?? []).filter((i) => i !== item.id).flatMap((i) => d.items[i]?.files ?? []));
  const mine = uniq([...(item.planned ?? []), ...(item.files ?? []), ...(d.snapshots?.[item.snapshot]?.files ?? [])]);
  // A pattern is only covered by the same pattern: "**/*" of a correction for tasks without files covers nothing.
  return mine.length > 0 && mine.every((f) => theirs.includes(f) || (!/[*?[\]{}]/.test(f) && matchesAny(f, theirs)));
}

/** Is this task inside what the user approved? */
export function approvalCheck(ctx, d = ctx.state) {
  if (ctx.config.mode === 'advisory') return () => false;
  const { current } = scopeApproval(ctx, d);
  const covered = (it) => current.some((a) => a.items.scope[it.id] === it.scope);
  const held = designHold(ctx, d);
  const single = new Set(Object.values(d.approvals).filter((a) => a.kind === 'task' && a.status === 'approved').map((a) => `${a.item}:${a.binding}`));
  const routes = new Map();
  return (item) => {
    // The checks and review of commits DevPilot did not make were approved on their own, in the user's "Include commit" answer.
    if (item.inclusion) return true;
    // Improving its own tools is part of the approved policies. It never needs a separate approval and never adds scope.
    if (isCapability(item)) return ctx.config.capabilities.enabled && current.length > 0;
    if (held.length && item.verification !== 'verified' && ancestors(d.items, item).some((n) => held.some((k) => n[k]?.length))) return false;
    if (ctx.config.mode === 'strict' && !single.has(`${item.id}:${item.scope}`)) return false;
    if (covered(item)) return true;
    if (item.ciFix && fixCovered(ctx, d, item, routes)) return true;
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
