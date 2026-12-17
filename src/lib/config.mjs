// Project configuration: defaults, validation and the rules that keep risky settings from taking effect by accident.
import path from 'node:path';
import { fail, hashOf, readJson, writeJson } from './util.mjs';
import { loadSchema, validate, withDefaults } from './schema.mjs';

export const configFile = (root) => path.join(root, '.devpilot', 'config.json');

export function normaliseConfig(raw = {}) {
  const schema = loadSchema('config');
  const errors = validate(schema, raw);
  const config = errors.length ? null : withDefaults(schema, raw);
  if (config) errors.push(...crossChecks(config));
  if (errors.length) fail('BAD_CONFIG', `The configuration has ${errors.length} problem(s):\n- ${errors.join('\n- ')}`, errors);
  return config;
}

function crossChecks(c) {
  const errors = [];
  const units = new Set();
  if (c.concurrency.reviewers > c.concurrency.maxWorkers) errors.push('concurrency.reviewers: cannot be higher than maxWorkers');
  for (const u of c.tests.units) {
    if (units.has(u.id)) errors.push(`tests.units: duplicate id "${u.id}"`);
    units.add(u.id);
  }
  for (const d of c.tests.discover) if (!d.command.some((a) => a.includes('{file}'))) errors.push(`tests.discover: the command for "${d.pattern}" must contain {file}`);
  // A mapping may name a configured check, a test file or pattern, or "*" for everything.
  for (const m of c.tests.mappings) for (const u of m.units) if (u !== '*' && !units.has(u) && !/[/*.]/.test(u)) errors.push(`tests.mappings: unknown check "${u}"`);
  const routes = new Map();
  for (const r of c.delivery.routes) {
    if (routes.has(r.id)) errors.push(`delivery.routes: duplicate id "${r.id}"`);
    routes.set(r.id, r);
    if (r.source && r.source === r.target) errors.push(`delivery.routes: "${r.id}" has the same source and target`);
  }
  for (const r of routes.values()) for (const w of r.waitsFor) if (!routes.has(w) || w === r.id) errors.push(`delivery.routes: "${r.id}" waits for an unknown route "${w}"`);
  if (c.delivery.authorized && c.delivery.provider !== 'none' && !c.delivery.routes.length) errors.push('delivery.routes: at least one route is needed when delivery is authorized');
  if (c.delivery.autoComplete) errors.push('delivery.autoComplete: not supported. People approve and complete pull requests');
  if (c.team.enabled && !/^[A-Za-z0-9][\w.-]{0,39}$/.test(c.team.developer)) errors.push('team.developer: a short developer name is required when team coordination is on');
  return errors;
}

export function loadConfig(root) {
  const raw = readJson(configFile(root), null);
  if (!raw) fail('NOT_INITIALISED', 'This project is not set up for DevPilot Flow yet. Run /devpilot:start or /devpilot:init.');
  return normaliseConfig(raw);
}

export function saveConfig(root, raw) {
  const config = normaliseConfig(raw);
  writeJson(configFile(root), raw);
  return config;
}

/** The settings a user approves together with the scope. A change here makes the approval out of date. */
export function policyFingerprint(c) {
  const { pollSeconds, backoffSeconds, retries, simulatedStore, ...delivery } = c.delivery;
  return hashOf({ mode: c.mode, review: c.review, workspace: c.workspace.strategy, maxWorkers: c.concurrency.maxWorkers, commits: c.commits, delivery, tests: c.tests, team: c.team.enabled ? [c.team.remote, c.team.branch] : false, capabilities: c.capabilities });
}

export const modelFor = (config, role) => config.models[role] ?? null;
