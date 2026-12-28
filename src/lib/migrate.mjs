// Migration of the project configuration between format versions. Each migrator takes one version to the next and says
// what it changed; they run in order, so a file of any older version reaches the current one step by step. A migrator
// only moves or completes values: it never removes a rule or replaces a value with a weaker one. Reading migrates in
// memory; "devpilot config migrate --write" saves the result and records it in the journal.
import { clone, fail } from './util.mjs';

export const CONFIG_VERSION = 3;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** Migrators by the version they start from. Each returns the changes it made, in plain words. */
export const MIGRATORS = Object.freeze({
  // Version 2 adds settings (team.share) and policy fields (approval roles, standards, architecture, naming, deployment,
  // agent tools, fixture names). Every version 1 file is a valid version 2 file, so only the number changes. The new
  // number makes an older DevPilot refuse a file with settings it does not know, instead of reading part of it.
  1: () => [],
  // Version 3 adds review.minReviews and review.maxRounds, with one review as the new default. A project set up before
  // keeps the reviews it had: its count of review cycles becomes its minimum, and the rounds before an escalation stay.
  2: (raw) => {
    const r = raw.review && typeof raw.review === 'object' ? raw.review : {}; if (r.minReviews !== undefined) return [];
    const min = Number.isInteger(r.cycles) ? r.cycles : 5; const extra = Number.isInteger(r.extraCycles) ? r.extraCycles : 3;
    raw.review = { ...r, minReviews: min, ...(r.maxRounds === undefined ? { maxRounds: Math.min(30, min + extra) } : {}) };
    return [`review.minReviews: ${min}, the review cycles this project used (new projects start with 1; lowering it needs your typed approval of the changed scope)`, ...(r.maxRounds === undefined ? [`review.maxRounds: ${Math.min(30, min + extra)}, the rounds before an escalation as before`] : [])];
  },
});

/** The format version of a raw configuration. A file without one is version 1, the first. */
export function configVersion(raw, latest = CONFIG_VERSION) {
  const v = raw?.schema; const bad = (why) => fail('BAD_CONFIG', `The configuration has 1 problem(s):\n- schema: ${why}`, [`schema: ${why}`]);
  if (v === undefined) return 1;
  if (!Number.isInteger(v) || v < 1) bad(`must be a format version from 1 to ${latest}, found ${JSON.stringify(v)}`);
  if (v > latest) bad(`the file is format ${v}, written by a newer DevPilot. This one reads up to format ${latest}. Update DevPilot; the file was not changed`);
  return v;
}

/**
 * Migrates a raw configuration to the current version. Returns the new raw configuration (the input is not changed),
 * the version it started from, and one step per migrator that ran. `migrators` and `latest` are for tests.
 */
export function migrateConfig(input, { migrators = MIGRATORS, latest = CONFIG_VERSION } = {}) {
  if (!isObject(input)) return { raw: input, from: null, to: latest, steps: [] };
  const from = configVersion(input, latest); if (from === latest && input.schema === latest) return { raw: input, from, to: from, steps: [] };
  const raw = clone(input); const steps = [];
  for (let v = from; v < latest; v++) {
    if (typeof migrators[v] !== 'function') fail('BAD_CONFIG', `No migration from configuration format ${v} is known. The file was not changed`);
    const changes = migrators[v](raw); raw.schema = v + 1; steps.push({ from: v, to: v + 1, changes: [...changes, `schema: ${v} → ${v + 1}`] });
  }
  raw.schema = latest;
  return { raw, from, to: latest, steps };
}

export const migrationText = (m) => (m.steps.length ? [`Format ${m.from} → ${m.to}:`, ...m.steps.flatMap((s) => s.changes.map((c) => `  - ${c}`))].join('\n') : `The configuration is already format ${m.to}.`);
