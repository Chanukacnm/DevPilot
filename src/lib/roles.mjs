// Approval roles and separation of duties. A policy can say which roles a kind of decision needs (approvals.roles), who
// holds each role (approvals.people) and that whoever requested a decision or wrote the change cannot approve it
// (approvals.separationOfDuties). Without roles and without separation of duties nothing here applies, and an approval
// needs the user's answer alone, as before.
//
// People are known by their local Git identity (user.email and user.name) or their team.developer name. That is not
// authentication: anyone who can change the Git settings of the machine can claim a name. The provider's own branch
// protection is what enforces independent review of pull requests.
//
// Every role approval (a signature) is bound to the version the request shows (its binding). A request for another
// version is a new request without signatures, so an approval of an earlier version never counts for a later one.
import { clip, nowIso, sha256, uniq } from './util.mjs';
import { valueAt } from './config.mjs';
import { loadPolicies } from './policy.mjs';
import { classifyMigration } from './migrations.mjs';

const MAX_SIGNATURES = 20;
const GATE_DECISIONS = { 'security-approval': 'security', release: 'release', uat: 'release', production: 'deployment' };
const DESIGN_DECISIONS = { requirements: 'requirements', design: 'ui-design', architecture: 'architecture' };
// Accepting the open findings of a planning-stage review is a decision about what that review checks (stage-findings.mjs).
const STAGE_REVIEW_DECISIONS = { 'requirements-review': 'requirements', 'ux-review': 'ui-design', 'architecture-review': 'architecture', 'plan-review': 'scope' };
// A planned file can be a glob. It counts as a migration when a file it could name would be one: these sample names
// are tried under its fixed folder, so migration governance (classifyMigration) decides, with migrations.paths. A sample
// that is a migration in any folder (a Flyway or Liquibase name) says nothing about the folder, so it does not count.
// The request is bound to the task's snapshot, whose real files are checked exactly.
const SAMPLES = ['0001_x.sql', '0001_x.up.sql', 'V1__x.sql', 'migration.sql', '0001_x.py', 'x.py', '1_x.rb', '1_x.cs', '1_x.js', '1_x.ts', 'changelog.xml', 'x.sql'];
const GLOB = /[*?[\]{}]/;
function isMigration(file, paths) {
  const f = String(file).replace(/\\/g, '/'); if (!GLOB.test(f)) return !!classifyMigration(f, paths);
  const parts = f.split('/'); const dir = parts.slice(0, parts.findIndex((x) => GLOB.test(x))).join('/'); const under = (x) => (dir ? `${dir}/${x}` : x);
  return SAMPLES.some((n) => !classifyMigration(`zz-anywhere/${n}`, paths) && [n, `versions/${n}`, `x/${n}`].some((x) => classifyMigration(under(x), paths)));
}

/** Who is at this machine: the local Git identity and the configured developer name. Values are short and plain. */
export function localIdentity(ctx) {
  const get = (k) => clip(String(ctx.git?.try(['config', k]) ?? '').trim(), 120) || null;
  return { email: get('user.email'), name: get('user.name'), developer: ctx.config?.team?.developer || null };
}
const names = (who) => [who?.email, who?.name, who?.developer].filter(Boolean).map((x) => String(x).toLowerCase());
/** A short stable key for a person, so the same person is counted once. */
export const personKey = (who) => sha256(String(who?.email ?? who?.name ?? who?.developer ?? '').toLowerCase()).slice(0, 16);
export const whoText = (who) => who?.email ?? who?.name ?? who?.developer ?? 'an unknown person';
/** Does a list of the policy (e-mail addresses or names) name this person? */
export const named = (who, list = []) => { const mine = new Set(names(who)); return list.some((x) => mine.has(String(x).toLowerCase())); };
/** The same person: by e-mail address where both have one, else by name, else by developer name. */
const samePerson = (a, b) => { const k = ['email', 'name', 'developer'].find((f) => a?.[f] && b?.[f]); return !!k && String(a[k]).toLowerCase() === String(b[k]).toLowerCase(); };

/**
 * The kinds of decision (see DECISIONS in policy.mjs) an approval request is. Every typed-only kind maps to one, so a
 * policy can put roles and separation of duties on it; tests/review-b3-g1.test.mjs lists the kinds that map to none.
 * `paths` are the extra migration globs of migrations.paths.
 */
export function decisionsOf(a, d = null, { paths = [] } = {}) {
  switch (a.kind) {
    case 'scope': case 'task': case 'policy-change': case 'deployment': case 'extension': return [a.kind];
    case 'design': return [DESIGN_DECISIONS[a.items?.gate] ?? 'ui-design'];
    case 'accept-security-risk': case 'accept-risk': return ['security'];
    case 'accept-stage-findings': return [...(a.items?.security ? ['security'] : []), STAGE_REVIEW_DECISIONS[a.items?.review] ?? 'requirements'];
    case 'commit': return ['commit'];
    // Task worktrees change how work runs; a commit or push on a protected branch (branch-policy.mjs).
    case 'isolation': return ['policy-change'];
    case 'protected-branch': return a.items?.action === 'push' ? ['release'] : ['commit'];
    // Work continues on another branch, where the next commits are made (T9).
    case 'branch-adoption': return ['commit'];
    // Pushes and pull requests to a target without an approval each (delivery-config.mjs).
    case 'delivery-config': return ['release'];
    // A destructive migration, a change to migration history or a run outside development (migrations.mjs).
    case 'migration': return ['migration'];
    // A breaking change of an API contract is an architecture decision (api-changes.mjs).
    case 'breaking-api-change': return ['architecture'];
    case 'commit-task': {
      // The files the task really changed (its snapshot, which the request is bound to) and the files it planned.
      const files = [...(d?.snapshots?.[a.binding]?.files ?? []), ...(d?.items?.[a.item]?.files ?? []), ...(d?.items?.[a.item]?.planned ?? [])].slice(0, 500);
      return files.some((f) => isMigration(f, paths)) ? ['commit', 'migration'] : ['commit'];
    }
    // Removing a gate weakens a rule of the plan; removing a security, acceptance, release or production gate is also that decision.
    case 'release-restriction': return ['policy-change'];
    case 'gate-removal': { const kind = d?.items?.[a.item]?.gates?.find((g) => g.id === a.gate)?.kind ?? /^Type: (\S+)$/m.exec((a.details ?? []).join('\n'))?.[1]; return GATE_DECISIONS[kind] ? ['policy-change', GATE_DECISIONS[kind]] : ['policy-change']; }
    case 'gate': { const kind = d?.items?.[a.item]?.gates?.find((g) => g.id === a.gate)?.kind ?? /^Type: (\S+)$/m.exec((a.details ?? []).join('\n'))?.[1]; return GATE_DECISIONS[kind] ? [GATE_DECISIONS[kind]] : []; }
    default: return [];
  }
}

/** What the effective policy asks of one approval request: roles, a number of different people, separation of duties. */
export function requirementsOf(effective, a, d = null, { paths = [] } = {}) {
  const kinds = decisionsOf(a, d, { paths });
  const roles = uniq([...kinds.flatMap((k) => valueAt(effective, `approvals.roles.${k}`) ?? []), ...(a.kind === 'deployment' ? valueAt(effective, 'deployment.roles') ?? [] : [])]);
  const people = a.kind === 'deployment' ? valueAt(effective, 'deployment.requiredApprovals') ?? 0 : 0;
  // Separation of duties applies to the decisions above, not to questions, plugin changes or other requests.
  const separate = kinds.length > 0 && valueAt(effective, 'approvals.separationOfDuties') === true;
  return { kinds, roles, people, separate, holders: Object.fromEntries(roles.map((r) => [r, valueAt(effective, `approvals.people.${r}`) ?? []])), applies: roles.length > 0 || people > 1 || separate };
}

/**
 * The requirements of `a`, or null when nothing beyond the user's answer is needed: the stricter of the policy that
 * applies now and the policy recorded in the state. A policy weakened for a moment (an edited configuration, an
 * organization policy no longer named) is not recorded until the user approves it, so it cannot approve anything
 * meanwhile, and a weaker policy is itself approved under the rules recorded before it.
 */
export function roleGate(ctx, d, a, { env = process.env } = {}) {
  const opts = { paths: ctx.config?.migrations?.paths ?? [] };
  let req = requirementsOf(loadPolicies({ config: ctx.config, env }).effective, a, d, opts);
  const before = d?.meta?.policy?.effective;
  if (before) {
    // The union of roles, only the holders both name, the larger number of people, and separation of duties from either.
    const old = requirementsOf(before, a, d, opts); const roles = uniq([...req.roles, ...old.roles]);
    req = { ...req, roles, people: Math.max(req.people, old.people), separate: req.separate || old.separate, holders: Object.fromEntries(roles.map((r) => [r, old.holders[r] ? (req.holders[r] ?? old.holders[r]).filter((x) => old.holders[r].includes(x)) : req.holders[r] ?? []])) };
    req.applies = req.roles.length > 0 || req.people > 1 || req.separate;
  }
  return req.applies ? req : null;
}

/** The roles of `req` this person holds. */
export const rolesOf = (req, who) => req.roles.filter((r) => named(who, req.holders[r]));
/** Why this person cannot approve `a` under separation of duties, or null. */
export function conflictOf(req, a, who) {
  if (!req.separate) return null;
  if (a.requestedBy && samePerson(a.requestedBy, who)) return `${whoText(who)} requested this decision`;
  if ((a.authors ?? []).some((x) => samePerson(x, who))) return `${whoText(who)} wrote the change it is about`;
  return null;
}

/** Signatures that count: for this version of the request, by people who hold a role it needs (or who count towards the number). */
export function progressOf(a, req) {
  const valid = (a.signatures ?? []).filter((s) => s.binding === a.binding);
  const covered = new Set(valid.flatMap((s) => s.roles)); const people = new Set(valid.map((s) => s.person));
  const missingRoles = req.roles.filter((r) => !covered.has(r)); const missingPeople = Math.max(0, req.people - people.size);
  // At least one signature always: with separation of duties alone, that is the approval of somebody independent.
  return { valid, missingRoles, missingPeople, complete: !missingRoles.length && !missingPeople && valid.length > 0 };
}
export const waitingText = (p) => [p.missingRoles.length ? `approval by role ${p.missingRoles.join(', ')}` : '', p.missingPeople ? `${p.missingPeople} more approver(s)` : '', !p.valid.length && !p.missingRoles.length && !p.missingPeople ? 'the approval of somebody independent' : ''].filter(Boolean).join(' and ');

/**
 * The typed answer of the person at this machine as a signature of `a`. Returns the signature, or the reason it does not
 * count. It never approves anything by itself: resolveApproval decides with progressOf.
 */
export function signatureOf(a, req, who, { at, source, session = null, shared = null }) {
  if (!names(who).length) return { why: 'nobody is known at this machine: set your name with git config user.email' };
  const conflict = conflictOf(req, a, who); if (conflict) return { why: `${conflict}, and the policy requires somebody else to approve it (separation of duties)` };
  const p = progressOf(a, req); const roles = rolesOf(req, who); const person = personKey(who);
  if (p.valid.some((s) => s.person === person)) return { why: `${whoText(who)} has already approved this version` };
  const useful = roles.some((r) => p.missingRoles.includes(r)) || p.missingPeople > 0 || (!req.roles.length && !p.valid.length);
  if (!useful) return { why: `${whoText(who)} holds none of the roles it still needs (${p.missingRoles.join(', ') || 'none'})` };
  return { signature: { person, by: { email: who.email ?? null, name: who.name ?? null, developer: who.developer ?? null }, roles, binding: a.binding, at, source, session, ...(shared ? { shared } : {}) } };
}

/** The Git authors of some commits, for separation of duties. At most 30 commits are read. */
export function authorsOf(ctx, shas) {
  const out = []; const seen = new Set();
  for (const sha of uniq(shas.filter((x) => /^[0-9a-f]{7,64}$/.test(String(x)))).slice(0, 30)) {
    const line = ctx.git?.try(['log', '-1', '--format=%ae%x1f%an', sha]); if (!line) continue;
    const [email, name] = line.trim().split('\x1f'); const who = { email: clip(email, 120) || null, name: clip(name, 120) || null };
    const k = personKey(who); if (!seen.has(k)) { seen.add(k); out.push(who); }
  }
  return out;
}

/** Adds a signature, keeping the list bounded. */
export const addSignature = (a, s) => { a.signatures = [...(a.signatures ?? []), s].slice(-MAX_SIGNATURES); };

/** Text for the request: what it needs besides the user's answer. */
export function requirementText(req) {
  const parts = [];
  if (req.roles.length) parts.push(`approval by role ${req.roles.map((r) => `${r} (${req.holders[r].length ? req.holders[r].slice(0, 3).join(', ') : 'nobody holds it'})`).join(', ')}`);
  if (req.people > 1) parts.push(`${req.people} different people`);
  if (req.separate) parts.push('not by whoever requested it or wrote the change');
  return `Needs ${parts.join('; ')}. Each person types "approve <ID>" at their own machine or in a team session`;
}

/**
 * Signatures that other developers gave for the same decision (same kind and the same version), shared through team
 * coordination. Only a signature in the name of the developer whose member file shared it counts (`s.developer`, the
 * file's owner, checked when the team branch is read), so one member cannot sign for another. Each is checked again here against this machine's policy: the roles a person holds and separation of
 * duties. A shared signature never approves by itself; the approval is completed by a typed answer here.
 */
export function adoptSignatures(ctx, d, emit, shared, { env = process.env } = {}) {
  const added = [];
  for (const a of Object.values(d.approvals).filter((x) => x.status === 'pending')) {
    const mine = shared.filter((s) => s.kind === a.kind && s.binding === a.binding); if (!mine.length) continue;
    const req = roleGate(ctx, d, a, { env }); if (!req) continue;
    for (const s of mine) {
      // A member file speaks only for its owner: a signature in another developer's name is not theirs, and is left out.
      if (!s.developer || s.by?.developer !== s.developer) continue;
      const r = signatureOf(a, req, s.by, { at: s.at ?? nowIso(ctx.now()), source: 'team', shared: s.developer }); if (!r.signature) continue;
      addSignature(a, r.signature); added.push(a.id);
      emit('approval.signed', { key: `shared:${a.id}:${r.signature.person}:${a.binding}`, summary: `${a.id}: approved by ${whoText(s.by)} (${r.signature.roles.join(', ') || 'approver'}) at the machine of ${s.developer}. It counts once the user here answers` });
    }
  }
  return uniq(added);
}
