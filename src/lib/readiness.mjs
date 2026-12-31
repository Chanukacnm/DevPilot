// Deployment readiness: separate states from "locally implemented" to "deployment verified", for the approved work of
// the project. Each state is reached only on recorded evidence, and each says which evidence that is:
//   - local states from the recorded worker results and test runs;
//   - CI, review and merge states only from pull request data a real provider reported (the simulated provider and a
//     project without a provider leave them unknown);
//   - "deployment authorized" only from an approval the user typed;
//   - "deployed" and "deployment verified" only from a run of a command the project configured. Never inferred.
// Progress per phase is counted here too: each task once, and deferred, cancelled and on-hold tasks never count as done.
import { approvalCheck, requestApproval } from './approvals.mjs';
import { featureStates, heldBy, isVerified, phases, rows } from './lifecycle.mjs';
import { breakingReason, breakingStatus } from './api-changes.mjs';
import { isCapability } from './spaces.mjs';
import { ancestors } from './plan.mjs';
import { execute } from './testing.mjs';
import { openCiFailures } from './ci-failures.mjs';
import { clip, fail, hashOf, nowIso, redact, sha256 } from './util.mjs';
import { valueAt } from './config.mjs';
import { loadPolicies } from './policy.mjs';
import { authorsOf } from './roles.mjs';

export const READINESS_STATES = [
  ['locally-implemented', 'Locally implemented'], ['locally-verified', 'Locally verified'], ['integration-verified', 'Integration verified'], ['ci-verified', 'CI verified'],
  ['pr-approved', 'PR approved'], ['merged', 'Merged'], ['release-prepared', 'Release prepared'], ['deployment-ready', 'Deployment ready'],
  ['deployment-authorized', 'Deployment authorized'], ['deployed', 'Deployed'], ['deployment-verified', 'Deployment verified'],
];
const TITLE = Object.fromEntries(READINESS_STATES);
/**
 * The states by level, so that local results, the combined change, the remote service, people and production are never
 * read as one. Human acceptance is not a step of the sequence: it is the user acceptance gates the plan gave tasks.
 */
export const READINESS_LEVELS = [
  ['local', 'Local verification', ['locally-implemented', 'locally-verified']], ['integration', 'Integration verification', ['integration-verified']],
  ['remote', 'Remote delivery', ['ci-verified', 'pr-approved', 'merged']], ['acceptance', 'Human acceptance', []],
  ['production', 'Production readiness', ['release-prepared', 'deployment-ready', 'deployment-authorized', 'deployed', 'deployment-verified']],
];
/** Providers whose pull request data comes from a real service. */
const LIVE = new Set(['github', 'azure-devops']);
/** Only a typed message counts for a deployment: a dialog is put together by an agent. */
export const DEPLOYMENT_SOURCES = new Set(['user-prompt']);
const RECORDS_KEPT = 50;
const pct = (a, b) => (b ? Math.floor((a / b) * 1000) / 10 : 0);

const excludedKind = (d, r) => (r.e.group === 'deferred' || heldBy(d, r.item)?.kind === 'deferred' ? 'deferred' : r.item.cancelled === true || heldBy(d, r.item)?.kind === 'cancelled' ? 'cancelled' : null);
/** The approved tasks the record is about (leaves only, each once) and the ones left out of it, with why. */
export function scopeRows(ctx, d = ctx.state, given = null) {
  const seen = new Set(); const all = (given ?? rows(d, { approved: approvalCheck(ctx, d) })).filter((r) => !isCapability(r.item) && !seen.has(r.item.id) && seen.add(r.item.id));
  const excluded = { deferred: 0, cancelled: 0 }; const scope = [];
  for (const r of all) { const k = excludedKind(d, r); if (k) excluded[k] += 1; else scope.push(r); }
  return { scope, excluded, onHold: scope.filter((r) => heldBy(d, r.item)).map((r) => r.item.id) };
}

/**
 * Progress of each phase: how many tasks the phase applies to, and how many finished it. Every task is counted once.
 * Deferred and cancelled tasks are outside every total; a task on hold stays in the total and never counts as done.
 */
export function phaseProgress(ctx, d = ctx.state, { rows: given = null } = {}) {
  const { scope, excluded, onHold } = scopeRows(ctx, d, given); const held = new Set(onHold);
  const names = phases({}).map((p) => p.phase);
  return {
    tasks: scope.length, excluded, onHold: onHold.length,
    phases: names.map((phase) => {
      let applies = 0; let done = 0;
      for (const r of scope) { const p = phases(r.item).find((x) => x.phase === phase); if (!p || p.status === 'not_applicable') continue; applies += 1; if (p.status === 'done' && !held.has(r.item.id)) done += 1; }
      return { phase, applies, done, percent: pct(done, applies) };
    }),
  };
}

// ---- evidence ---------------------------------------------------------------------------------------------------------

const stateOf = (e) => e.state ?? e.status;
const newestByUnit = (list) => { const m = new Map(); for (const e of list) if (!m.has(e.unit) || m.get(e.unit).n < e.n) m.set(e.unit, e); return [...m.values()]; };
// Of integration results, the latest by sequence: a result reused for a delivery counts where it was delivered (deliveredN).
const countedAt = (e) => e.deliveredN ?? e.n;
const latestCounted = (list) => { const m = new Map(); for (const e of list) { const o = m.get(e.unit); if (!o || countedAt(e) > countedAt(o)) m.set(e.unit, e); } return [...m.values()]; };
// A reused pass ran on exactly the delivered content, so it is that delivery's result even when another task's newer content
// superseded it since.
const integState = (e) => (e.deliveredAt && e.status === 'PASSED' ? 'PASSED' : stateOf(e));
// A result reused for a delivery (testing.mjs runChecks) counts as that delivery's result.
const forDelivery = (e) => e.purpose === 'delivery' || !!e.deliveredAt;
const isIntegration = (e) => forDelivery(e) || e.kind === 'e2e' || /integration/i.test(String(e.unit ?? ''));

/** The pull request a task was delivered in last, if any: an open or merged one. One closed without a merge never counts. */
const prOf = (d, id) => Object.values(d.prs ?? {}).filter((p) => (p.items ?? []).includes(id) && !['creating', 'closed'].includes(p.state)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).at(-1) ?? null;
const prName = (p) => (p.id ? `#${p.id}` : p.key);

/** The commit a deployment would take: what the newest merged pull request was confirmed in. */
function targetOf(d, prs) {
  const merged = prs.filter((p) => p.state === 'merged' && (p.confirmedIn || p.mergeCommit)).sort((a, b) => String(a.mergedAt).localeCompare(String(b.mergedAt)));
  const p = merged.at(-1); return p ? { commit: p.confirmedIn ?? p.mergeCommit, branch: p.target, pr: prName(p) } : null;
}

/**
 * The readiness record of the project's approved work. `release` is releaseReadiness() of report.mjs, passed in so that
 * this module does not depend on it; `rows` are the task rows progress() already worked out. Each state: { id, title, status: reached | not-reached | unknown, evidence, reason }.
 * current is the last state reached with every state before it reached too. warnings lists states reached out of order.
 */
export function readinessRecord(ctx, d = ctx.state, { release = null, rows: given = null } = {}) {
  const { scope, excluded, onHold } = scopeRows(ctx, d, given); const n = scope.length; const ids = scope.map((r) => r.item.id); const held = new Set(onHold);
  const states = []; const put = (id, status, evidence = [], reason = '') => states.push({ id, title: TITLE[id], status, evidence, reason });
  const none = !n ? 'there are no approved tasks' : '';

  const impl = scope.filter((r) => r.item.impl === 'implemented' && !held.has(r.item.id));
  // A feature that names a layer no task builds is never implemented, however many of its tasks are.
  const gaps = featureStates(d).filter((f) => f.missing.length).map((f) => `feature ${f.id} has no task for the layer(s) ${f.missing.join(', ')}`);
  put('locally-implemented', n && impl.length === n && !gaps.length ? 'reached' : 'not-reached', [`${impl.length} of ${n} approved task(s) implemented, from recorded worker results`], [none || (onHold.length ? `on hold: ${onHold.slice(0, 6).join(', ')}` : impl.length < n ? `implementation still open: ${ids.filter((x) => !impl.some((r) => r.item.id === x)).slice(0, 6).join(', ')}` : ''), ...gaps.slice(0, 6)].filter(Boolean).join('; '));

  const ev = Object.values(d.evidence ?? {}); const latest = newestByUnit(ev);
  const verified = scope.filter((r) => isVerified(r.item) && !held.has(r.item.id));
  const passing = latest.filter((e) => stateOf(e) === 'PASSED'); const open = latest.filter((e) => stateOf(e) !== 'PASSED');
  put('locally-verified', n && verified.length === n && passing.length && !open.length ? 'reached' : 'not-reached',
    [`${verified.length} of ${n} task(s) verified`, `${passing.length} check(s) whose latest recorded run passed${passing.length ? `: ${passing.slice(0, 6).map((e) => `${e.unit} (${e.id})`).join(', ')}` : ''}`],
    none || (!passing.length ? 'no passing test run is recorded' : open.length ? `latest runs not passing: ${open.slice(0, 6).map((e) => `${e.unit} ${String(stateOf(e)).toLowerCase()}`).join(', ')}` : verified.length < n ? 'not every task is verified' : ''));

  // Without pull requests every check runs on the committed branch instead. That run counts while the branch is still at the
  // commit it checked, and when it covers every approved task. Of that run and a check for delivery, the later one decides.
  // Where that run is no longer made (pull requests on, or only affected checks), an old one says nothing.
  const w = d.meta?.wholeChecked; const wholeBad = [...(w?.failed ?? []), ...(w?.alreadyFailing ?? [])]; const del = ctx.config.delivery ?? {};
  const delivers = del.authorized && (del.provider ?? 'none') !== 'none' && (del.routes?.length ?? 0) > 0; const applies = !delivers && (ctx.config.tests?.deliveryScope ?? 'all') === 'all'; const deliveryRuns = ev.filter(forDelivery);
  const whole = applies && w?.commits && (w.checks > 0 || wholeBad.length) && !deliveryRuns.some((e) => !((e.deliveredAt ?? e.endedAt) < w.at)) ? w : null;
  const integ = latestCounted(ev.filter(isIntegration)).filter((e) => !(whole && forDelivery(e))); const integOk = integ.filter((e) => integState(e) === 'PASSED');
  const tip = whole ? ctx.git?.head?.() : null; const moved = !!tip && tip !== whole.head;
  const uncovered = whole ? scope.filter((r) => !whole.commits.includes(r.item.commit)).map((r) => r.item.id) : [];
  const why = integOk.length < integ.length ? 'a combined, integration or end-to-end check did not pass in its latest run'
    : !whole ? (integ.length ? '' : 'no run of the combined change, an integration check or an end-to-end check is recorded')
      : none || (moved ? `the branch has moved since every check ran on it at ${String(whole.head).slice(0, 10)}`
        : wholeBad.length ? `checks failed on the committed branch: ${wholeBad.slice(0, 6).join(', ')}`
          : uncovered.length ? `the run on the committed branch does not cover: ${uncovered.slice(0, 6).join(', ')}` : '');
  put('integration-verified', why ? 'not-reached' : 'reached',
    [...integ.map((e) => `${e.unit}: ${String(integState(e)).toLowerCase()} (${e.id}${e.purpose === 'delivery' ? ', combined change before delivery' : e.deliveredAt ? ', reused for the combined change before delivery' : ''})`),
      ...(whole ? [`${whole.checks} check(s) on the committed branch at ${String(whole.head).slice(0, 10)}${whole.executed != null ? ` (${whole.executed} run, ${whole.checks - whole.executed} reused)` : ''}, ${wholeBad.length} failed`] : [])], why);

  // Pull request facts, from the provider only.
  const provider = ctx.config.delivery?.provider ?? 'none'; const live = LIVE.has(provider);
  const unread = provider === 'simulated' ? 'the simulated provider is not a real service, so its pull request data does not count' : 'no pull request provider is configured, so check results, reviews and merges cannot be read';
  const prs = ids.map((id) => prOf(d, id)); const known = [...new Set(prs.filter(Boolean))]; const without = ids.filter((_, k) => !prs[k]);
  const fromProvider = (id, field, good, what) => {
    if (!live) return put(id, 'unknown', [], unread);
    if (!n) return put(id, 'not-reached', [], none);
    if (without.length) return put(id, 'not-reached', [], `not in a pull request: ${without.slice(0, 6).join(', ')}`);
    const facts = known.map((p) => `${prName(p)} ${field} ${p[field] ?? 'unknown'}${p.checkedAt ? `, read from ${provider} at ${String(p.checkedAt).slice(0, 16).replace('T', ' ')}` : ''}`);
    const bad = known.filter((p) => !good.has(p[field]) && p[field] !== 'unknown'); const unknown = known.filter((p) => p[field] === 'unknown' || p[field] === undefined);
    if (bad.length) return put(id, 'not-reached', facts, `${bad.map(prName).join(', ')}: ${what} ${bad.map((p) => p[field]).join(', ')}`);
    if (unknown.length) return put(id, 'unknown', facts, `${provider} did not report ${what} for ${unknown.map(prName).join(', ')}`);
    return put(id, 'reached', facts);
  };
  fromProvider('ci-verified', 'checks', new Set(['passed']), 'checks');
  // A failing required check recorded for a change in scope keeps "CI verified" back, whatever the summary says.
  const failing = openCiFailures(d).filter((f) => f.required && (f.items ?? []).some((x) => ids.includes(x)));
  if (failing.length) { const s = states.find((x) => x.id === 'ci-verified'); Object.assign(s, { status: 'not-reached', reason: `required CI check failing: ${failing.slice(0, 6).map((f) => `${f.job} (${f.id}, ${f.status}) for ${f.items.filter((x) => ids.includes(x)).join(', ')}`).join('; ')}` }); }
  fromProvider('pr-approved', 'review', new Set(['approved']), 'review');
  if (!live) put('merged', 'unknown', [], unread);
  else {
    const merged = scope.filter((r) => r.item.delivery === 'merged');
    put('merged', n && merged.length === n ? 'reached' : 'not-reached', known.filter((p) => p.state === 'merged').map((p) => `${prName(p)} merged into ${p.target}${p.confirmedIn ? `, content confirmed at ${p.confirmedIn.slice(0, 12)}` : ''}`), none || (merged.length < n ? `not merged yet: ${ids.filter((x) => !merged.some((r) => r.item.id === x)).slice(0, 6).join(', ')}` : ''));
  }

  const gates = scope.flatMap((r) => (r.item.gates ?? []).filter((g) => g.kind === 'release' && g.status !== 'cleared').map((g) => `${r.item.id}: ${g.title}`));
  if (!release) put('release-prepared', 'unknown', [], 'release conditions were not evaluated');
  else {
    // A release is made from merged work, so it needs the merge confirmed by the provider first.
    const mergedOk = states.find((s) => s.id === 'merged').status === 'reached';
    // A breaking change to the approved API contract is released only with the user's typed approval of exactly that change.
    const breaking = ctx.root ? breakingReason(breakingStatus(ctx.root, d)) : ''; // without a project folder there is no recorded contract
    put('release-prepared', release.ready && !gates.length && mergedOk && !breaking ? 'reached' : 'not-reached', [`${release.met} of ${release.of} release conditions met`], [...release.conditions.filter((c) => !c.met).map((c) => c.text), ...gates, ...(mergedOk ? [] : ['the merge is not confirmed from pull request data']), ...(breaking ? [breaking] : [])].join('; '));
  }

  const target = live ? targetOf(d, known) : null; const before = (k) => states.slice(0, k).every((s) => s.status === 'reached');
  put('deployment-ready', before(7) && target ? 'reached' : 'not-reached', target ? [`would deploy ${target.branch} at ${target.commit.slice(0, 12)} (${target.pr})`] : [], before(7) ? (target ? '' : 'the merged commit is not known') : 'every earlier state has to be reached first');

  const auth = Object.values(d.approvals ?? {}).filter((a) => a.kind === 'deployment');
  const typed = auth.filter((a) => a.status === 'approved' && DEPLOYMENT_SOURCES.has(a.evidence?.source));
  const forTarget = target ? typed.filter((a) => a.items?.commit === target.commit).at(-1) : null;
  const ignored = auth.filter((a) => a.status === 'approved' && !DEPLOYMENT_SOURCES.has(a.evidence?.source)).map((a) => `${a.id} is not counted: it was not typed by the user`);
  const pending = auth.filter((a) => a.status === 'pending').map((a) => `waiting for the user: approve ${a.id}`);
  const other = typed.filter((a) => a !== forTarget && a.items?.commit).map((a) => `${a.id} authorized ${String(a.items.commit).slice(0, 12)}, not the commit that would be deployed`);
  put('deployment-authorized', forTarget ? 'reached' : 'not-reached', forTarget ? [`${forTarget.id}, typed by the user at ${String(forTarget.closedAt).slice(0, 16).replace('T', ' ')}`] : [], forTarget ? '' : [...pending, ...ignored, ...other].join('; ') || (target ? 'no authorization was given. Ask for one with: devpilot readiness authorize' : 'nothing can be authorized before the merged commit is known'));

  const recs = (d.meta?.readiness?.records ?? []).filter((r) => target && r.commit === target.commit);
  const lastOf = (state) => recs.filter((r) => r.state === state).at(-1) ?? null;
  const cfg = ctx.config.readiness ?? {};
  const dep = lastOf('deployed');
  put('deployed', dep?.ok ? 'reached' : 'not-reached', dep ? [`${dep.id}: ${dep.command} exited ${dep.exitCode} at ${String(dep.at).slice(0, 16).replace('T', ' ')}`] : [],
    dep?.ok ? '' : dep ? dep.why : !cfg.deployedCommand?.length ? 'never inferred: configure readiness.deployedCommand, a command that reports the deployed commit' : 'no deployment check was recorded. Run: devpilot readiness check deployed');
  const ver = lastOf('verified'); const verOk = ver?.ok && dep?.ok && ver.at >= dep.at;
  put('deployment-verified', verOk ? 'reached' : 'not-reached', ver ? [`${ver.id}: ${ver.command} exited ${ver.exitCode} at ${String(ver.at).slice(0, 16).replace('T', ' ')}`] : [],
    verOk ? '' : ver && !ver.ok ? ver.why : ver && !dep?.ok ? 'the verification ran without a recorded deployment of this commit' : !cfg.verifyCommand?.length ? 'never inferred: configure readiness.verifyCommand, a check of the deployed system' : 'no verification was recorded. Run: devpilot readiness check verified');

  // Acceptance by people: only gates of kind uat count, on the task or a parent, and only once cleared.
  const uat = scope.flatMap((r) => ancestors(d.items, r.item).flatMap((x) => (x.gates ?? []).filter((g) => g.kind === 'uat').map((g) => ({ item: r.item.id, g }))));
  const accepted = uat.filter((x) => x.g.status === 'cleared');
  const acceptance = !uat.length ? { status: 'not-required', evidence: [], reason: 'no approved task has a user acceptance gate, so no acceptance by people was asked for' }
    : { status: accepted.length === uat.length ? 'reached' : 'not-reached', evidence: accepted.slice(0, 6).map((x) => `${x.item}: ${x.g.title ?? 'user acceptance'} cleared${x.g.evidence ? ` (${clip(x.g.evidence, 120)})` : ''}`), reason: accepted.length === uat.length ? '' : `waiting for people: ${uat.filter((x) => x.g.status !== 'cleared').slice(0, 6).map((x) => `${x.item}: ${x.g.title ?? 'user acceptance'}`).join('; ')}` };
  let current = null; for (const s of states) { if (s.status !== 'reached') break; current = s.id; }
  const at = current ? states.findIndex((s) => s.id === current) + 1 : 0;
  const warnings = states.slice(at + 1).filter((s) => s.status === 'reached').map((s) => `${s.title} is recorded while ${states[at].title.toLowerCase()} is not`);
  return { scope: { tasks: n, ids, excluded, onHold }, provider, target, current, currentTitle: current ? TITLE[current] : null, states, acceptance: { title: 'User acceptance', ...acceptance }, warnings, note: 'Counted from recorded evidence only. CI passing never means a deployment.' };
}

// ---- actions ---------------------------------------------------------------------------------------------------------

/** Ask the user to authorize deploying the commit the record names. Only when every earlier state is reached. */
export function requestDeploymentApproval(ctx, d, emit, record, { environment = null, env = process.env } = {}) {
  const ready = record.states.find((s) => s.id === 'deployment-ready');
  if (ready.status !== 'reached' || !record.target) fail('NOT_READY', `Deployment is not ready: ${ready.reason || 'an earlier state is not reached'}.`);
  const t = record.target;
  // The deployment policy: the environments a deployment may be authorized for. A named environment is part of what is approved.
  const allowed = valueAt(loadPolicies({ config: ctx.config, env }).effective, 'deployment.environments');
  if (allowed && !allowed.includes(environment)) fail('ENVIRONMENT', environment ? `The policy allows deployments only to ${allowed.join(', ') || 'no environment'}, not to "${environment}".` : `The policy requires the environment of a deployment. Name one of ${allowed.join(', ') || 'none'}: devpilot readiness authorize --environment <name>`);
  const authors = authorsOf(ctx, record.scope.ids.map((id) => d.items[id]?.commit).filter(Boolean));
  return requestApproval(ctx, d, emit, {
    kind: 'deployment', title: `Authorize deployment of ${t.branch} at ${t.commit.slice(0, 12)}${environment ? ` to ${environment}` : ''}`, binding: hashOf({ commit: t.commit, tasks: record.scope.ids, ...(environment ? { environment } : {}) }), items: { commit: t.commit, branch: t.branch, pr: t.pr, tasks: record.scope.ids, ...(environment ? { environment } : {}) }, authors,
    details: [`Commit ${t.commit} on ${t.branch}, from ${t.pr}`, ...(environment ? [`Environment: ${environment}`] : []), `${record.scope.tasks} approved task(s): ${record.scope.ids.slice(0, 12).join(', ')}${record.scope.ids.length > 12 ? ', …' : ''}`, 'DevPilot does not deploy. This records that you allow the deployment of exactly this commit', 'Only a typed answer counts: approve <ID> in the chat'],
  });
}

/** Commit IDs in a text that name `commit`: the whole SHA or a prefix of at least 7 characters. */
const names = (text, commit) => [...String(text).matchAll(/\b[0-9a-f]{7,40}\b/g)].some((m) => commit.startsWith(m[0]));

/**
 * Run the configured command for "deployed" or "verified" and record what it showed. "deployed" counts only when the
 * command exits 0 and its output names the commit that would be deployed. "verified" counts only when it passes after a
 * recorded deployment of that commit. The result is recorded either way.
 */
export async function checkDeployment(ctx, which, record) {
  if (!['deployed', 'verified'].includes(which)) fail('USAGE', '"deployed" or "verified"');
  const cfg = ctx.config.readiness ?? {}; const command = which === 'deployed' ? cfg.deployedCommand : cfg.verifyCommand;
  if (!Array.isArray(command) || !command.length) fail('NOT_CONFIGURED', `readiness.${which === 'deployed' ? 'deployedCommand' : 'verifyCommand'} is not set. Without it, "${which === 'deployed' ? 'deployed' : 'deployment verified'}" is never recorded.`);
  const t = record.target; if (!t?.commit) fail('NO_TARGET', 'There is no merged commit to check. "Merged" has to be reached first, from pull request data of a real provider.');
  const dep = (ctx.state.meta?.readiness?.records ?? []).filter((r) => r.state === 'deployed' && r.commit === t.commit && r.ok).at(-1);
  if (which === 'verified' && !dep) fail('NOT_DEPLOYED', `No deployment of ${t.commit.slice(0, 12)} is recorded. Run first: devpilot readiness check deployed`);
  const r = await execute({ id: `readiness-${which}`, command, cwd: '.', timeoutSeconds: cfg.timeoutSeconds ?? 600 }, ctx.root, { DEVPILOT_EXPECTED_COMMIT: t.commit, DEVPILOT_EXPECTED_BRANCH: t.branch });
  const out = r.output ?? '';
  let ok; let why = '';
  if (which === 'deployed') { ok = r.exitCode === 0 && r.status !== 'FAILED' && names(out, t.commit); if (!ok) why = r.exitCode !== 0 || r.status === 'FAILED' ? `the command failed: ${r.note ?? `exit code ${r.exitCode}`}` : `the output does not name the commit ${t.commit.slice(0, 12)}`; }
  else { ok = r.status === 'PASSED'; if (!ok) why = `the check did not pass: ${r.note ?? `exit code ${r.exitCode}`}`; }
  return ctx.store.transact((d, emit) => {
    const box = (d.meta.readiness ??= { records: [], seq: 0 }); box.records ??= []; box.seq = (box.seq ?? 0) + 1;
    const rec = { id: `R-${box.seq}`, state: which, commit: t.commit, branch: t.branch, ok, why, command: command.join(' '), exitCode: r.exitCode, status: r.status, outputHash: sha256(out), output: clip(redact(out), 2000), at: nowIso(ctx.now()) };
    box.records = [...box.records, rec].slice(-RECORDS_KEPT);
    emit('readiness.recorded', { summary: `${rec.id}: ${which === 'deployed' ? 'deployment check' : 'deployment verification'} of ${t.commit.slice(0, 12)} ${ok ? 'confirmed' : `not confirmed: ${why}`}` });
    return rec;
  });
}

/** The record as text, for the terminal and the report. */
export function readinessText(rec) {
  const mark = { reached: '[x]', 'not-reached': '[ ]', unknown: '[?]', 'not-required': '[-]' };
  const lines = [`Deployment readiness of ${rec.scope.tasks} approved task(s)${rec.scope.excluded.deferred || rec.scope.excluded.cancelled ? ` (not counted: ${rec.scope.excluded.deferred} deferred, ${rec.scope.excluded.cancelled} cancelled)` : ''}: ${rec.currentTitle ?? 'no state reached yet'}`];
  const line = (s) => `  ${mark[s.status]} ${s.title}${s.status === 'unknown' ? ' (unknown)' : s.status === 'not-required' ? ' (not required)' : ''}${s.evidence.length ? `: ${s.evidence.join('; ')}` : ''}${s.reason ? `${s.evidence.length ? '. ' : ': '}${s.reason}` : ''}`;
  for (const [key, title, ids] of READINESS_LEVELS) {
    const list = key === 'acceptance' ? (rec.acceptance ? [rec.acceptance] : []) : rec.states.filter((s) => ids.includes(s.id));
    if (list.length) lines.push(`${title}:`, ...list.map(line));
  }
  for (const w of rec.warnings) lines.push(`Note: ${w}`);
  lines.push(rec.note);
  return lines.join('\n');
}

export const phaseText = (p) => `Progress by phase (${p.tasks} task(s), each counted once${p.onHold ? `, ${p.onHold} on hold and not done` : ''}${p.excluded.deferred || p.excluded.cancelled ? `; not counted: ${p.excluded.deferred} deferred, ${p.excluded.cancelled} cancelled` : ''}):\n${p.phases.filter((x) => x.applies).map((x) => `  ${x.phase}: ${x.done} of ${x.applies} (${x.percent} %)`).join('\n') || '  none yet'}`;
