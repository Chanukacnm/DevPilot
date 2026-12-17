// Reusable project profiles: settings, an approved stack, standing rules and deferred scope, applied when a project is
// set up. A profile is a plain JSON file. It never approves anything: the user still approves the plan and the policies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clip, fail, findSecrets, readJson } from './util.mjs';
import { loadSchema, validate } from './schema.mjs';
import { normaliseConfig } from './config.mjs';

const SHIPPED = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'examples', 'profiles');
// Settings that belong to one project or one person. A profile cannot carry them.
const OWN = ['project', 'sources', 'team', 'identity', 'compatibility'];

export const shippedProfiles = () => (fs.existsSync(SHIPPED) ? fs.readdirSync(SHIPPED).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : []);

export function loadProfile(nameOrFile) {
  const shipped = shippedProfiles().includes(nameOrFile) ? path.join(SHIPPED, `${nameOrFile}.json`) : null;
  const file = shipped ?? path.resolve(nameOrFile); const raw = readJson(file, null);
  if (!raw) fail('NO_PROFILE', `There is no profile "${nameOrFile}". Give a file, or one of: ${shippedProfiles().join(', ') || 'none supplied'}.`);
  const errors = validate(loadSchema('profile'), raw); if (errors.length) fail('BAD_PROFILE', `The profile is not valid:\n- ${errors.join('\n- ')}`);
  if (findSecrets(JSON.stringify(raw)).length) fail('SECRETS', 'The profile contains what looks like a secret. Remove it.');
  const bad = Object.keys(raw.settings ?? {}).filter((k) => OWN.includes(k)); if (bad.length) fail('BAD_PROFILE', `These settings belong to one project and cannot be in a profile: ${bad.join(', ')}.`);
  if (raw.settings?.delivery?.authorized) fail('BAD_PROFILE', 'A profile cannot authorize delivery. Turn that on in each project.');
  normaliseConfig({ schema: 1, project: { name: 'check' }, ...raw.settings });
  return raw;
}

/** The profile as documents: the rules become a source of standing rules, the stack replaces the stack stage. */
export function profileDocuments(p) {
  const out = {};
  if (p.rules?.length) out['PROFILE.md'] = `# Standing rules from the profile "${p.name}"\n\n## Rules\n\n${p.rules.map((r) => `- ${clip(r, 1000).replace(/\s+/g, ' ')}`).join('\n')}\n`;
  if (p.stack?.length) out['TECH_STACK.md'] = `# Technology stack\n\nApproved in advance through the profile "${p.name}".\n\n${p.stack.map((s) => `- **${s.layer}:** ${s.choice}${s.reason ? `. ${s.reason}` : ''}`).join('\n')}\n`;
  return out;
}

/** A profile made from this project, without anything that names the project, its people or its services. */
export function exportProfile(ctx, d, raw, name) {
  const settings = Object.fromEntries(Object.entries(raw).filter(([k]) => !['schema', 'delivery', ...OWN].includes(k)));
  return { schema: 1, name, description: '', settings, stack: [], rules: [] };
}
