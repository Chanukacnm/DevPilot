// Checks the repository before a commit or a release: syntax, generated files, plugin structure, references, secrets and
// protected names. Set DEVPILOT_IDENTITY_TERMS to a private file to include the names check.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findSecrets } from '../src/lib/util.mjs';
import { frontMatter } from '../src/lib/capabilities.mjs';
import { scanRepository } from '../src/lib/identity.mjs';
import { Git } from '../src/lib/git.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'); const bad = []; const git = new Git(root);
const files = git.zlist(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).filter((f) => fs.existsSync(path.join(root, f))); const text = (f) => fs.readFileSync(path.join(root, f), 'utf8'); const json = (f) => { try { return JSON.parse(text(f)); } catch (e) { bad.push(`${f}: ${e.message}`); return {}; } };
for (const f of files.filter((x) => x.endsWith('.mjs'))) { const r = spawnSync(process.execPath, ['--check', path.join(root, f)], { encoding: 'utf8' }); if (r.status) bad.push(`${f}: ${r.stderr.split('\n').slice(0, 4).join(' ')}`); }
for (const f of files.filter((x) => x.endsWith('.json'))) json(f);
if (spawnSync(process.execPath, [path.join(root, 'scripts/build-schemas.mjs'), '--check']).status) bad.push('schemas/: out of date. Run: node scripts/build-schemas.mjs');
const pkg = json('package.json'); const plugin = json('.claude-plugin/plugin.json'); if (pkg.version !== plugin.version) bad.push('package.json and plugin.json have different versions'); if (Object.keys(pkg.dependencies ?? {}).length) bad.push('package.json: there must be no runtime dependencies');
const agents = new Set(files.filter((f) => /^agents\/[\w-]+\.md$/.test(f)).map((f) => path.basename(f, '.md')));
for (const f of files.filter((x) => /^(skills\/[^/]+\/SKILL|agents\/[\w-]+)\.md$/.test(x))) {
  const fm = frontMatter(text(f)); const name = f.startsWith('agents/') ? path.basename(f, '.md') : f.split('/')[1]; if (!fm) { bad.push(`${f}: no front matter`); continue; } if (fm.name !== name) bad.push(`${f}: the name does not match the file`); if (!fm.description) bad.push(`${f}: no description`); if (!/^description: "/m.test(text(f))) bad.push(`${f}: put the description in quotes`);
  if (f.startsWith('agents/') && /(permissionMode|hooks|mcpServers|\bAgent\b|\bTask\b)/.test(text(f).split('---')[1])) bad.push(`${f}: agents must not change permissions or start agents`);
}
const source = files.filter((f) => f.startsWith('src/')).map(text).join('\n');
for (const m of source.matchAll(/agent: '([\w-]+)'/g)) if (!agents.has(m[1])) bad.push(`The engine uses the agent ${m[1]}, which does not exist`);
for (const a of ['builder', 'backend-builder', 'frontend-builder', 'database-builder', 'integration-builder', 'documentation-writer', 'capability-builder', 'specialist', 'fixer', 'code-reviewer', 'focused-reviewer', 'security-reviewer', 'performance-reviewer']) if (!agents.has(a)) bad.push(`agents/${a}.md is missing`);
for (const list of Object.values(json('hooks/hooks.json').hooks ?? {})) for (const h of list.flatMap((x) => x.hooks)) if (!text('hooks/hook.mjs').includes(`'${h.args[1]}'(`) && !new RegExp(`^ {2}${h.args[1]}\\(`, 'm').test(text('hooks/hook.mjs'))) bad.push(`hooks.json uses the unknown event ${h.args[1]}`);
for (const f of files.filter((x) => x.endsWith('.md'))) for (const m of text(f).replace(/```[\s\S]*?```/g, '').matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/g)) if (!fs.existsSync(path.join(root, path.dirname(f), m[1]))) bad.push(`${f}: the link to ${m[1]} is broken`);
for (const f of files) { const s = findSecrets(text(f)); if (s.length) bad.push(`${f}:${s[0].line}: looks like a ${s[0].kind}`); if (/\b(?:TODO|FIXME|XXX)\b|[Nn]ot implemented/.test(text(f)) && !['scripts/check.mjs'].includes(f)) bad.push(`${f}: contains an unfinished marker`); }
const names = scanRepository({ root, git, config: null }, {}); if (names.terms && !names.ok) bad.push(...names.matches.map((m) => `${m.where}: ${m.count} protected name(s)`));
console.log(bad.length ? bad.map((b) => `- ${b}`).join('\n') : 'No problems found'); console.log(`${files.length} files checked. Protected names: ${names.terms ? `${names.terms} terms, ${names.scanned} places` : 'not checked, no terms file was given'}`); if (bad.length) process.exitCode = 1;
