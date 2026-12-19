// Audit trail. The state journal is hash-chained (see checkChain in store.mjs): this module checks the chain and turns
// the journal into a list of material actions that can be handed to someone else.
//
// The chain is tamper-evident, not tamper-proof. It shows that recorded entries were changed, removed, added or moved,
// as long as the chain was not rewritten as a whole, or a head hash recorded elsewhere earlier is checked with --anchor.
// Anyone who can write the file can rewrite every hash after a change, so a chain that checks out by itself proves only
// that the file is consistent. A break is reported, never repaired, and never stops work.
import fs from 'node:fs';
import path from 'node:path';
import { Store, checkChain } from './store.mjs';
import { fail, nowIso, redactDeep, writeFileAtomic } from './util.mjs';

const storeOf = (where) => (where instanceof Store ? where : where?.store instanceof Store ? where.store : new Store(where));

/**
 * Check the whole chain. `where` is a project folder, a Store or a context. An anchor is a head hash printed earlier: it
 * must still be in the journal, and every entry up to it must be intact.
 */
export function verifyChain(where, { anchor = null } = {}) {
  const { entries, torn } = storeOf(where).readJournal(0, { tolerant: true });
  const c = checkChain(entries);
  const out = { ok: c.breaks.length === 0, entries: entries.length, hashed: c.hashed, firstHashed: c.firstHashed, head: c.head, torn, breaks: c.breaks };
  if (anchor !== null && anchor !== undefined) {
    const a = String(anchor).trim().toLowerCase();
    if (!/^[0-9a-f]{16,64}$/.test(a)) fail('USAGE', 'An anchor is a head hash printed by "devpilot audit verify": at least its first 16 characters.');
    const at = entries.findIndex((e) => typeof e?.hash === 'string' && e.hash.startsWith(a));
    const before = at < 0 ? [] : c.breaks.filter((b) => b.index <= at + 1);
    out.anchor = { hash: a, found: at >= 0, seq: at < 0 ? null : entries[at].seq, intact: at >= 0 && !before.length };
    if (!out.anchor.intact) out.ok = false;
  }
  return out;
}

export function verifyText(r) {
  const lines = [`Audit trail: ${r.ok ? 'intact' : r.breaks.length ? `BROKEN, ${r.breaks.length} break(s)` : 'NOT CONFIRMED'}`];
  lines.push(`Entries: ${r.entries}, ${r.hashed} with a hash.${r.firstHashed > 1 ? ` The chain starts at entry ${r.firstHashed}: earlier entries were written without hashes and are not covered.` : ''}`);
  if (r.torn) lines.push('The last line was cut off by an interruption. It is not counted and is removed with the next change. This is not a change to recorded entries.');
  for (const b of r.breaks.slice(0, 20)) lines.push(`  Line ${b.index}: ${b.reason}`);
  if (r.breaks.length > 20) lines.push(`  ... and ${r.breaks.length - 20} more`);
  if (r.anchor) lines.push(r.anchor.found ? `Anchor ${r.anchor.hash.slice(0, 16)}: entry ${r.anchor.seq}${r.anchor.intact ? ', and every entry up to it is unchanged' : ', but entries up to it are broken'}` : `Anchor ${r.anchor.hash.slice(0, 16)}: NOT FOUND. The entries up to it were rewritten, or the anchor belongs to another journal (a restore from the snapshot starts a new one)`);
  lines.push(r.head ? `Head hash: ${r.head}` : 'Head hash: none yet');
  if (r.head) lines.push('Keep the head hash somewhere this project cannot change. Check later with: devpilot audit verify --anchor <hash>');
  lines.push('Tamper-evident, not tamper-proof: anyone with write access to the files can rewrite the whole chain. An anchor kept elsewhere detects that.');
  if (r.breaks.length) lines.push('Nothing was repaired. Keep a copy of .devpilot/state/journal.jsonl as it is.');
  return lines.join('\n');
}

// Event types that record a material action. Housekeeping (state.updated, patterns, checkpoints) is left out.
const MATERIAL = /^(?:requirements|design|approval|plan|task|worker|finding|review|test|commit|pr|delivery|blocker|decision|gate|stage|config|activation|capability|source|team|coordinator|run|project|workspace|security|policy)\.|^state\.(?:restored|repaired)$/;
const SECURITY = /secur|auth|secret|credential|vulnerab|inject|xss|csrf|crypt|permission|tenant|privacy/i;
const evidenceOf = (e) => (e ? { source: e.source ?? null, session: e.session ?? null, at: e.at ?? null, hash: e.hash ?? null } : null);
/** Records whose changes are material, the fields whose changes are recorded, and what identifies a record. */
const TRACK = {
  items: { action: 'task', fields: ['impl', 'verification', 'delivery', 'activation', 'priority', 'hold', 'commit'], about: (v) => ({ title: v.title, kind: v.kind, parent: v.parent ?? null, workstream: v.workstream ?? null }) },
  approvals: { action: 'approval', fields: ['status'], about: (v) => ({ kind: v.kind, title: v.title, item: v.item ?? null, evidence: evidenceOf(v.evidence) }) },
  decisions: { action: 'decision', fields: ['status', 'answer'], about: (v) => ({ question: v.question, approval: v.approval ?? null, evidence: evidenceOf(v.approvalEvidence) }) },
  findings: { action: 'finding', fields: ['status'], about: (v) => ({ item: v.item ?? null, severity: v.severity ?? null, category: v.category || null, source: v.source ?? null, title: v.title ?? null, file: v.file || null, security: SECURITY.test(`${v.category ?? ''} ${v.title ?? ''}`) }) },
  workers: { action: 'worker', fields: ['status'], about: (v) => ({ role: v.role ?? null, agent: v.agent ?? null, item: v.item ?? null, stage: v.stage ?? null, session: v.session ?? null }) },
  evidence: { action: 'test', fields: ['state'], about: (v) => ({ unit: v.unit ?? null, item: v.item ?? null, status: v.status ?? null, exitCode: v.exitCode ?? null, counts: v.counts ?? null, commit: v.commit ?? null }) },
  commits: { action: 'commit', fields: ['status'], about: (v) => ({ sha: v.sha ?? null, item: v.item ?? null }) },
  prs: { action: 'pr', fields: ['status', 'url'], about: (v) => ({ route: v.route ?? null, url: v.url ?? null }) },
  stages: { action: 'stage', fields: ['status', 'hash'], about: (v) => ({ document: v.document ?? null }) },
  blockers: { action: 'blocker', fields: ['status'], about: (v) => ({ kind: v.kind ?? null, title: v.title ?? null, item: v.item ?? null }) },
};
const OWN = new Set(['seq', 'ts', 'actor', 'type', 'patch', 'hash', 'prev', 'summary', 'item', 'key']);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Material actions in the journal, oldest first. Each has a stable ID (AU-<entry>-<n>), the time and actor of its entry,
 * and the hash of that entry. People appear only as already recorded: session IDs and team developer names.
 */
export function auditRecords(entries, { from = null } = {}) {
  const seen = {}; const out = []; let developer = null;
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const at = typeof e.ts === 'string' ? e.ts : null; const keep = !from || (at && Date.parse(at) >= from);
    const list = [];
    const base = { seq: e.seq, at, actor: e.actor ?? null };
    if (MATERIAL.test(e.type ?? '')) list.push({ action: e.type, subject: e.item ?? null, summary: e.summary ?? null, details: Object.fromEntries(Object.entries(e).filter(([k]) => !OWN.has(k))) });
    for (const [key, value] of Object.entries(e.patch ?? {})) {
      const cut = key.indexOf('/'); const c = key.slice(0, cut); const id = key.slice(cut + 1);
      if (c === 'meta' && id === 'team') developer = value?.developer ?? developer;
      const t = TRACK[c]; if (!t) continue;
      const old = seen[key]; seen[key] = value;
      if (value === null) { if (old) list.push({ action: `${t.action}.removed`, subject: id }); continue; }
      if (!old) { list.push({ action: `${t.action}.created`, subject: id, details: { ...t.about(value), ...Object.fromEntries(t.fields.filter((f) => value[f] !== undefined).map((f) => [f, value[f]])) } }); continue; }
      for (const f of t.fields) if (!same(old[f], value[f])) list.push({ action: `${t.action}.changed`, subject: id, field: f, from: old[f] ?? null, to: value[f] ?? null, details: t.about(value) });
    }
    if (!keep) continue;
    list.forEach((r, k) => out.push(redactDeep({ kind: 'action', id: `AU-${e.seq}-${k + 1}`, ...base, ...(developer ? { developer } : {}), ...r, entry: e.hash ?? null })));
  }
  return out;
}

/** Days of history an export covers. 0, nothing or a value that is not a number means everything. */
function retentionDays(ctx) {
  let days = null; try { days = ctx.config?.audit?.retentionDays ?? null; } catch { /* the configuration is reported by doctor */ }
  return Number.isFinite(days) && days > 0 ? days : null;
}

/**
 * Write the material actions as JSON lines. The first line describes the export and the state of the chain, so it also
 * records the head hash. Older entries are left out of the file only: the journal itself is never shortened.
 */
export function exportAudit(ctx, { since = null, out = null } = {}) {
  const now = ctx.now?.() ?? Date.now(); const store = storeOf(ctx);
  let from = null;
  if (since) { from = Date.parse(since); if (Number.isNaN(from)) fail('USAGE', `--since needs a date or time such as 2026-01-31 or 2026-01-31T09:00:00Z, not "${since}".`); }
  const days = retentionDays(ctx); if (days) from = Math.max(from ?? 0, now - days * 86_400_000);
  const file = out ? path.resolve(out) : path.join(store.dir, 'audit', `audit-${nowIso(now).replace(/[:.]/g, '-')}.jsonl`);
  if (fs.existsSync(file)) fail('EXISTS', `${file} exists already. Choose another name.`);
  const chain = verifyChain(store); const { entries } = store.readJournal(0, { tolerant: true });
  const records = auditRecords(entries, { from });
  const header = { kind: 'header', format: 'devpilot-audit/1', generatedAt: nowIso(now), since: from ? nowIso(from) : null, retentionDays: days, records: records.length, chain: { ok: chain.ok, entries: chain.entries, hashed: chain.hashed, firstHashed: chain.firstHashed, head: chain.head, breaks: chain.breaks.length }, note: 'Tamper-evident, not tamper-proof. Check later with: devpilot audit verify --anchor <chain.head>' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, [header, ...records].map((r) => JSON.stringify(redactDeep(r))).join('\n') + '\n');
  return { file, records: records.length, since: header.since, retentionDays: days, chain: header.chain };
}
