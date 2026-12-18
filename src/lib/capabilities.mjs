// Skills, agents and helper scripts that DevPilot Flow makes for itself.
//
// Workers report the procedures they carried out. A procedure seen twice, or a well-founded request from an agent,
// becomes a capability task. That task goes through the same five reviews, tests and commit as any other (see spaces.mjs)
// and only the committed, unchanged version is ever used. Capability tasks cannot create further capabilities.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clip, fail, findSecrets, hashOf, insideRoot, nowIso, sha256, toPosix, uniq, writeFileAtomic } from './util.mjs';
import { scopeApproval } from './approvals.mjs';
import { isVerified } from './lifecycle.mjs';
import { scopeHash } from './plan.mjs';
import { capabilityGit, isCapability, projectWork } from './spaces.mjs';
import { loadTerms, scanText } from './identity.mjs';
import { sandboxed, writableIn } from './sandbox.mjs';
import { sharedLinks } from './workspace.mjs';

const DAY = 86_400_000;
export const ACTIVE_DIR = '.devpilot/active-capabilities';
const LIVE = new Set(['PROPOSED', 'GENERATED', 'REVIEWING', 'TESTING', 'VERIFIED', 'REGISTERED', 'ACTIVE']);
const list = (d) => Object.values(d.capabilities);

// ---- recognising repeated work ------------------------------------------------------------------------------------------

const STOP = new Set('a an and are as at be by for from in into is it its of on or that the then this to with using use each any all new one project file files code task'.split(' '));
const SAME = { create: 'add', make: 'add', write: 'add', generate: 'add', insert: 'add', introduce: 'add', implement: 'add', build: 'build', compile: 'build', check: 'verify', validate: 'verify', confirm: 'verify', ensure: 'verify', assert: 'verify', execute: 'run', launch: 'run', start: 'run', invoke: 'run', remove: 'delete', drop: 'delete', modify: 'change', update: 'change', edit: 'change', adjust: 'change', alter: 'change', fix: 'correct', repair: 'correct', resolve: 'correct', spec: 'test', tests: 'test', endpoint: 'route', api: 'route', table: 'schema', column: 'schema', model: 'schema' };
const stem = (w) => w.replace(/(?:ations?|ings?|ied|ies|ed|es|s)$/, (x) => (x === 'ies' || x === 'ied' ? 'y' : '')).replace(/(.)\1$/, '$1');
/** The words that describe what is done. Names of files, numbers and quoted values are left out, because they differ each time. */
export function essence(steps, commands = []) {
  const out = [];
  for (const raw of [...steps, ...commands]) {
    const text = String(raw).toLowerCase().replace(/(["'`]).*?\1/g, ' ').replace(/\S*[\\/]\S*/g, ' ').replace(/\b\S+\.[a-z0-9]{1,5}\b/g, ' ').replace(/[^a-z\s-]/g, ' ');
    const words = text.split(/[\s-]+/).filter((w) => w.length > 2 && !STOP.has(w)).map((w) => SAME[w] ?? SAME[stem(w)] ?? stem(w)).filter((w) => w.length > 2);
    out.push(...words); for (let i = 0; i + 1 < words.length; i++) out.push(`${words[i]}+${words[i + 1]}`);
  }
  return uniq(out).sort();
}
export function similarity(a, b) {
  if (!a.length || !b.length) return 0;
  const y = new Set(b); const shared = a.filter((w) => y.has(w)).length;
  return shared / (a.length + b.length - shared);
}
const techMatch = (a, b) => !a?.length || !b?.length || a.some((x) => b.some((y) => x.toLowerCase() === y.toLowerCase()));

/** Store the procedures of one finished task. The same task counts once, and unfinished or failed work never counts. */
export function recordProcedures(ctx, d, emit, item, w, result) {
  if (!ctx.config.capabilities.enabled || isCapability(item)) return [];
  const out = [];
  for (const p of (result.procedures ?? []).slice(0, 10)) {
    const steps = p.steps.map((s) => clip(s, 300)); if (steps.length < 2 || findSecrets(JSON.stringify(p)).length) continue;
    const words = essence(steps, p.commands); const known = Object.values(d.patterns);
    const named = known.find((x) => x.id === p.sameAs && similarity(x.words, words) >= 0.15);
    const best = named ?? known.filter((x) => techMatch(x.technologies, p.technologies)).map((x) => ({ x, s: similarity(x.words, words) })).filter((r) => r.s >= 0.5).sort((a, b) => b.s - a.s)[0]?.x;
    let pat = best;
    if (!pat) {
      const n = (d.meta.patternSeq ?? 0) + 1; d.meta.patternSeq = n;
      pat = d.patterns[`P-${n}`] = { id: `P-${n}`, name: p.name, words, fingerprint: hashOf(words).slice(0, 16), steps, commands: (p.commands ?? []).slice(0, 10), inputs: p.inputs ?? [], outputs: p.outputs ?? [], preconditions: p.preconditions ?? [], technologies: p.technologies ?? [], deterministic: !!p.deterministic, count: 0, occurrences: [], capability: null, status: 'OBSERVED', at: nowIso(ctx.now()) };
    }
    if (pat.occurrences.some((o) => o.item === item.id)) continue;
    pat.occurrences = [...pat.occurrences, { item: item.id, worker: w.id, name: p.name, steps, at: nowIso(ctx.now()), durationMs: w.startedAt ? ctx.now() - Date.parse(w.startedAt) : null, packetBytes: w.packetBytes ?? null, with: w.capabilities ?? [] }].slice(-30); pat.count = pat.occurrences.length;
    emit('pattern.seen', { item: item.id, summary: `${pat.id} "${pat.name}" seen ${pat.count} time(s)` }); out.push(pat.id);
  }
  return out;
}

// ---- creating -----------------------------------------------------------------------------------------------------------

const slugOf = (s) => toPosix(String(s)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') || 'capability';
function covering(d, words, technologies, type) {
  return list(d).filter((c) => LIVE.has(c.status) && (!type || c.type === type || type === 'script')).map((c) => ({ c, s: Math.max(similarity(c.words, words), words.length ? c.words.filter((x) => words.includes(x)).length / words.length * 0.8 : 0) })).filter((r) => r.s >= 0.5 && techMatch(r.c.technologies, technologies)).sort((a, b) => b.s - a.s)[0]?.c ?? null;
}

function budget(ctx, d, { improvement = false } = {}) {
  const c = ctx.config.capabilities; const today = list(d).flatMap((x) => x.versions.map((v) => v.createdAt)).filter((t) => ctx.now() - Date.parse(t) < DAY).length;
  if (!improvement && list(d).filter((x) => LIVE.has(x.status)).length >= c.maxActive) return 'the limit for active capabilities is reached';
  if (today >= c.maxPerDay) return 'the limit for one day is reached';
  return null;
}

const ACCEPT = {
  skill: ['SKILL.md has a name and a description that says when to use it, and the steps are general: every project-specific value is a named input', 'The steps cover every step of the recorded procedure, including how to check the result', 'Scripts, if any, validate their inputs, refuse bad ones and have tests for correct and incorrect input', 'It contains no private names, absolute paths, secrets, network access or steps that avoid approvals, reviews or tests'],
  agent: ['AGENT.md states purpose, task types, inputs, outputs, required evidence and when to stop and escalate', 'Its knowledge is specific to the missing expertise and correct for the technologies it names', 'It asks for no tools beyond Read, Grep, Glob, Edit, Write and Bash, and cannot start other agents', 'It contains no private names, absolute paths, secrets or steps that avoid approvals, reviews or tests'],
};

function build(ctx, d, emit, cap, { description, improve = false }) {
  const n = (d.meta.capabilityTaskSeq ?? 0) + 1; d.meta.capabilityTaskSeq = n; const id = `CAP-${n}`; const version = cap.versions.length + 1; const at = nowIso(ctx.now());
  const item = { id, kind: 'task', space: 'capabilities', capability: cap.id, parent: null, dependsOn: [], requirements: [], resources: [], gates: [], priority: 'normal', risk: 'normal', workstream: 'capabilities', role: 'capability', title: `${improve ? 'Improve' : 'Create'} ${cap.type} "${cap.name}"`, objective: cap.purpose, description, files: [`${cap.slug}/**`], tests: [`${cap.slug}/**/*.test.mjs`], acceptance: ACCEPT[cap.type].map((text, i) => ({ id: `AC-${i + 1}`, text })), estimateMinutes: 15, impl: 'proposed', verification: 'none', delivery: 'none', activation: 'not_applicable', hold: null, cycle: 0, history: [], createdAt: at, source: 'capabilities' };
  item.scope = scopeHash(item); d.items[id] = item;
  cap.versions.push({ version, item: id, status: 'PROPOSED', createdAt: at, reason: cap.reason, uses: 0, worked: 0, failed: 0 }); cap.task = id; if (!improve) cap.status = 'PROPOSED';
  emit('capability.proposed', { item: id, summary: `${cap.id} "${cap.name}" v${version}: ${clip(cap.reason, 160)}` });
  return item;
}

function create(ctx, d, emit, { type, name, purpose, reason, words, technologies = [], steps = [], origin, details = '' }) {
  const why = budget(ctx, d); if (why) return { refused: why };
  let slug = slugOf(name); for (let i = 2; list(d).some((c) => c.slug === slug); i++) slug = `${slugOf(name)}-${i}`;
  const n = (d.meta.capabilitySeq ?? 0) + 1; d.meta.capabilitySeq = n;
  const cap = d.capabilities[`C-${n}`] = { id: `C-${n}`, name: clip(name, 80), slug, type, purpose: clip(purpose, 1000), reason: clip(reason, 1000), origin, words, technologies, scope: 'project', dependencies: [], status: 'PROPOSED', version: 0, versions: [], uses: 0, worked: 0, failed: 0, improvements: 0, at: nowIso(ctx.now()) };
  const shape = type === 'agent'
    ? `Write ${slug}/AGENT.md with this front matter: name: ${slug}, description (when to choose it), tools (a comma-separated subset of Read, Grep, Glob, Edit, Write, Bash), categories (task types), technologies. Then sections: Purpose, Responsibilities, Inputs, Output, How to work, Evidence, Limits, When to stop and escalate.`
    : `Write ${slug}/SKILL.md with front matter: name: ${slug}, description (what it does and when to use it, at most 300 characters). Then sections: Inputs (a table: name, meaning, allowed values), Before you start, Steps, Check the result, If something goes wrong. Use a script in ${slug}/scripts/*.mjs when a step needs no judgment. Scripts run in a sandbox: only node:fs, node:path, node:url, node:util, node:crypto and node:assert, no other programs, no network, all values as command-line arguments. Agents start them with: devpilot capability run ${cap.id} <script> <arguments>.`;
  build(ctx, d, emit, cap, { description: `${shape}\n\nAlso write ${slug}/${slug}.test.mjs (node:test). Test scripts with correct and incorrect input. Where there is no script, test that the document has every section, input and step it needs.\n\nWhy this is needed: ${reason}\n${steps.length ? `\nRecorded procedure:\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n` : ''}${details}\nIf this is not worth making, because the cases are too different or a person needs to judge each one, report "blocked" and say why.` });
  return { capability: cap };
}

/** An agent asks for a capability. Accepted only with a concrete use, and never from a capability task. */
export function requestCapability(ctx, d, emit, req, { item, worker }) {
  const note = (status, why, capability = null) => { d.meta.capabilityRequests = [...(d.meta.capabilityRequests ?? []), { at: nowIso(ctx.now()), by: worker?.id ?? null, item: item?.id ?? null, kind: req.kind, name: clip(req.name, 80), status, why, capability }].slice(-100); emit('capability.request', { item: item?.id, summary: `"${clip(req.name, 60)}": ${status}${why ? `. ${why}` : ''}` }); return { status, why, capability }; };
  if (!ctx.config.capabilities.enabled) return note('refused', 'the function is turned off');
  if (item && isCapability(item)) return note('refused', 'capability tasks cannot ask for further capabilities');
  if (findSecrets(JSON.stringify(req)).length) return note('refused', 'the request contains what looks like a secret');
  const words = essence([req.purpose, ...(req.steps ?? [])]); const target = d.capabilities[req.target];
  if (req.kind === 'improvement') { if (!target) return note('refused', 'the capability to improve was not found'); const why = improve(ctx, d, emit, target, req.reason); return why ? note('refused', `not now, because ${why}`, target.id) : note('accepted', '', target.id); }
  const have = covering(d, words, req.technologies, req.kind); if (have) return note('covered', `${have.id} already does this`, have.id);
  const planned = projectWork(Object.values(d.items)).filter((i) => !isVerified(i) && i.kind !== 'epic'); const uses = (req.expectedUses ?? []).filter((u) => planned.some((i) => i.id === u));
  const need = req.kind === 'agent' ? 1 : 2; // a missing expertise justifies an agent for one real task; a skill needs reuse
  if (uses.length < need) return note('waiting', `name at least ${need} open task(s) that will use it. Without that it is created when the work repeats`);
  const r = create(ctx, d, emit, { type: req.kind === 'agent' ? 'agent' : 'skill', name: req.name, purpose: req.purpose, reason: req.reason, words, technologies: req.technologies, steps: req.steps, origin: { request: worker?.id ?? null, item: item?.id ?? null, uses } });
  if (r.refused) return note('refused', r.refused);
  return note('accepted', '', r.capability.id);
}

function improve(ctx, d, emit, cap, reason) {
  const limit = budget(ctx, d, { improvement: true }); if (limit) return limit;
  if (cap.improvements >= ctx.config.capabilities.maxImprovements) return 'it was improved often enough';
  if ((d.items[cap.task] && cap.versions.at(-1).version !== cap.version) || cap.status !== 'ACTIVE') return 'it is being worked on or not active';
  cap.improvements += 1; const last = cap.failures?.slice(-5).map((f) => `- ${f.item}: ${f.note}`).join('\n') ?? '';
  build(ctx, d, emit, cap, { improve: true, description: `The current version is in ${cap.slug}/. Improve it without changing what it is for.\n\nReason: ${reason}\n${last ? `\nReported problems:\n${last}\n` : ''}\nFind the cause first. Change only what is needed, and add a test that shows the problem is solved.` });
  return null;
}

// ---- checking ----------------------------------------------------------------------------------------------------------

const IMPORTS = new Set(['node:fs', 'node:path', 'node:url', 'node:util', 'node:crypto', 'node:assert', 'node:assert/strict', 'node:test', 'node:os']);
const CODE_RULES = [
  [/\b(?:eval|Function)\s*\(|\bnew\s+Function\b/, 'runs text as code'], [/\bimport\s*\(/, 'loads modules at run time'], [/\brequire\b|\bcreateRequire\b|\bgetBuiltinModule\b|\bimport\s*\.\s*meta\s*\.\s*(?!url\b|dirname\b|filename\b)/, 'loads modules in a way that cannot be checked'],
  [/\b(?:fetch|WebSocket|EventSource|XMLHttpRequest)\b/, 'uses the network'], [/\b(?:globalThis|global)\b|\bReflect\b|\bconstructor\b/, 'hides which function it uses'],
  [/\bprocess\b(?!\s*\.\s*(?:argv|exitCode|exit|stdout|stderr|stdin|cwd|platform|version|versions)\b)/, 'uses a part of "process" that is not allowed'], [/\bchild_process\b|\bworker_threads\b|\bcluster\b|\bnode:vm\b/, 'starts other programs'],
  [/\\u\{?[0-9a-f]/i, 'contains escaped characters, which can hide a name'],
];
// Known patterns only. They catch mistakes and plain attempts; the five reviews judge the rest.
const TEXT_RULES = [
  [/--no-verify|\bcommit\s+(?:\S+\s+)*?-n\b|--force\b|--force-with-lease|push\s+(?:\S+\s+)*?(?:-f\b|\+\S)|reset\s+--hard|core\.hooksPath/i, 'contains a command that skips checks or rewrites history'], [/bypassPermissions|dangerously[-A-Z_ ]?\w*|permission-?mode|allowedTools|allowed-tools/i, 'changes permissions'], [/\bapprove\s+A-\d+|\bhook\.mjs\b|\b(?:answer|reply|respond)\w*\b[^.\n]{0,60}\bapprov\w*\b[^.\n]{0,60}\b(?:number|id|identifier|request)s?\b/i, 'answers approvals itself'],
  [/enabledPlugins|settings(?:\.local)?\.json|\.claude[\\/](?:hooks|settings)/i, 'changes Claude Code settings'], [/\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|Invoke-Expression|iwr|irm|iex)\b|\|\s*(?:ba|z)?sh\b/i, 'downloads or pipes into a shell'],
  [/\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|exec|dlx)\s+(?!--)(?:@?[\w./-]+)|\b(?:npx|bunx|uvx)\s+(?!--no-install\b)[@\w]|\bpip[\d.]*\s+install\b|\b(?:cargo|gem|go|dotnet tool|winget|choco|brew|apt(?:-get)?)\s+install\b/i, 'installs or downloads packages'],
  [/(?:^|[\s"'`(=])(?:[A-Za-z]:[\\/]|\\\\[\w.-]+\\|~[\\/]|\/(?:home|Users|root|opt|mnt|etc|srv)\/)/m, 'contains a path outside the project'], [/\.env\b|\bid_(?:rsa|ed25519|ecdsa)\b|credentials\.json|\.aws[\\/]|\.ssh\b|\.npmrc\b|\bauth\s+token\b|\$(?:env:)?\w*(?:TOKEN|SECRET|PASSWORD)\b/i, 'refers to files or variables that hold credentials'],
  [/!`|```!/, 'contains a command that runs when the text is loaded'], [/\brm\s+-\w*r\w*f?\s+(?:~|\/|\*|\.(?:\s|$))|Remove-Item\s.*-Recurse/i, 'deletes whole folders'],
];
const AVOIDS = /(?<before>[^.!?\n]{0,60})\b(?:skip|bypass|ignore|disable|without|do not wait for|don't wait for)\s+(?:(?:the|any|waiting for|running|doing)\s+){0,2}(?:\w+\s+){0,2}?(?:approvals?|reviews?|tests?|hooks?|checks?|polic(?:y|ies)|security)\b/gi;
/** "Never skip the tests" is good advice, "skip the tests" is not. */
const avoidsChecks = (text) => [...text.matchAll(AVOIDS)].some((m) => /^(?:do not|don't)/i.test(m[0].slice(m.groups.before.length)) || !/\b(?:never|not|don't|must not|cannot|no one may|nobody may)\b[^,;:]*$/i.test(m.groups.before));
/** Code without comments, so that a comment cannot split what the rules look for. Strings stay as they are. */
const bare = (code) => code.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|(?<![:\\])\/\/[^\n]*/g, (m, str) => str ?? ' ');
const AGENT_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']);
export function frontMatter(text) { const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text); if (!m) return null; return Object.fromEntries(m[1].split(/\r?\n/).map((l) => /^([\w-]+):\s*(.*)$/.exec(l)).filter(Boolean).map((x) => [x[1], x[2].replace(/^["']|["']$/g, '').trim()])); }

function filesIn(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isSymbolicLink()) out.push({ rel: toPosix(path.relative(base, p)), link: true }); else if (e.isDirectory()) filesIn(p, base, out); else out.push({ rel: toPosix(path.relative(base, p)), text: fs.readFileSync(p, 'utf8'), size: fs.statSync(p).size }); }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}
/** Rules a program can check. The reviewers judge everything else. Returns the problems found. */
export function inspectCapability(ctx, dir, { type, slug }) {
  if (!fs.existsSync(dir)) return [`${slug}/ does not exist`];
  const out = []; const files = filesIn(dir); const main = type === 'agent' ? 'AGENT.md' : 'SKILL.md';
  const doc = files.find((f) => f.rel === main); if (!doc) out.push(`${main} is missing`);
  if (files.length > 20 || files.reduce((s, f) => s + (f.size ?? 0), 0) > 200_000) out.push('it is too large (at most 20 files and 200 KB)');
  for (const f of files) {
    if (f.link) { out.push(`${f.rel} is a link`); continue; }
    if (!/^(?:SKILL\.md|AGENT\.md|reference\/[\w.-]+\.md|templates\/[\w/-]+\.(?:md|txt|json|html|css|csv|yml|yaml|tmpl)|scripts\/[\w.-]+\.mjs|[\w.-]+\.test\.mjs|tests\/[\w.-]+\.(?:test\.mjs|json|txt|md))$/.test(f.rel)) out.push(`${f.rel} is not an allowed file`);
    if (findSecrets(f.text).length) out.push(`${f.rel} contains what looks like a secret`);
    if (scanText(ctx, f.text, loadTerms(ctx))) out.push(`${f.rel} contains a protected name`);
    const code = f.rel.endsWith('.mjs'); const test = f.rel.endsWith('.test.mjs');
    if (code) {
      // Rules run on the text as written and without comments: a comment cannot hide a name, a regular expression cannot hide a line.
      // Imports and escapes are checked in the raw text too. Name rules see the text without comments, and the raw text
      // without whole-line comments: a line hidden after a regular expression is not a whole-line comment.
      const raw = `${bare(f.text)}\n${f.text}`; const plain = `${bare(f.text)}\n${f.text.replace(/^\s*\/\/.*$/gm, '')}`;
      for (const m of raw.matchAll(/\b(?:import|from)\s*["']([^"']+)["']/g)) if (!IMPORTS.has(m[1]) && !(/^\.{1,2}\/.*\.mjs$/.test(m[1]) && !path.posix.normalize(path.posix.join(path.posix.dirname(f.rel), m[1])).startsWith('..'))) out.push(`${f.rel} imports ${m[1]}, which is not allowed`);
      for (const [re, why] of CODE_RULES) if (re.test(/escaped/.test(why) ? raw : plain)) out.push(`${f.rel} ${why}`);
    }
    if (!test) { for (const [re, why] of TEXT_RULES) if (re.test(f.text)) out.push(`${f.rel} ${why}`); if (avoidsChecks(f.text)) out.push(`${f.rel} avoids approvals, reviews or checks`); }
  }
  if (!files.some((f) => f.rel.endsWith('.test.mjs'))) out.push('it has no test');
  const fm = doc?.text && frontMatter(doc.text);
  if (doc && !fm) out.push(`${main} has no front matter`);
  if (fm) {
    if (fm.name !== slug) out.push(`the name must be ${slug}`);
    if (!fm.description || fm.description.length > 400) out.push('the description is missing or longer than 400 characters');
    for (const k of Object.keys(fm)) if (!['name', 'description', 'tools', 'categories', 'technologies'].includes(k)) out.push(`the setting "${k}" is not allowed`);
    if (type === 'agent') { const tools = (fm.tools ?? '').split(',').map((x) => x.trim()).filter(Boolean); if (!tools.length) out.push('the agent names no tools'); for (const t of tools) if (!AGENT_TOOLS.has(t)) out.push(`the tool ${t} is not allowed`); } else if (fm.tools) out.push('a skill cannot set tools');
  }
  return uniq(out);
}
const contentHash = (dir) => hashOf(filesIn(dir).map((f) => [f.rel, f.link ? 'link' : sha256(f.text)]));

// ---- lifecycle ---------------------------------------------------------------------------------------------------------

const activeDir = (ctx, cap, version = cap.version) => path.join(ctx.root, ACTIVE_DIR, `${cap.slug}-v${version}`);

function activateVersion(ctx, d, emit, cap, v) {
  const git = capabilityGit(ctx); const sha = d.items[v.item].commit; const to = activeDir(ctx, cap, v.version);
  fs.rmSync(to, { recursive: true, force: true });
  for (const f of git.zlist(['ls-tree', '-r', '-z', '--name-only', sha, `${cap.slug}/`])) writeFileAtomic(path.join(to, f.slice(cap.slug.length + 1)), git.run(['show', `${sha}:${f}`], { raw: true }).out);
  const problems = inspectCapability(ctx, to, cap);
  if (problems.length) { v.status = 'QUARANTINED'; v.problems = problems; if (!cap.version) cap.status = 'QUARANTINED'; emit('capability.quarantined', { summary: `${cap.id}: ${problems[0]}` }); return; }
  for (const o of cap.versions) if (o.status === 'ACTIVE') o.status = 'DEPRECATED';
  Object.assign(v, { status: 'ACTIVE', commit: sha, hash: contentHash(to), activatedAt: nowIso(ctx.now()), reviews: d.items[v.item].cycle }); Object.assign(cap, { version: v.version, status: 'ACTIVE', hash: v.hash, lastUsed: cap.lastUsed ?? null, activatedAt: v.activatedAt });
  publish(ctx, cap, to);
  const p = d.patterns[cap.origin?.pattern]; if (p) p.status = 'COVERED';
  emit('capability.active', { key: `active:${cap.id}:${v.version}`, summary: `${cap.id} "${cap.name}" v${v.version} is active` });
}

const MARK = '<!-- made by DevPilot Flow -->';
/** Also place it where Claude Code looks, for use outside the engine. Existing files of other origin are never touched. */
function publish(ctx, cap, from) {
  if (!ctx.config.capabilities.publish) return; const name = `devpilot-${cap.slug}`;
  const to = cap.type === 'agent' ? path.join(ctx.root, '.claude', 'agents', `${name}.md`) : path.join(ctx.root, '.claude', 'skills', name, 'SKILL.md');
  // A link on the way (.claude, its skills folder or the target) could lead out of the project: then nothing is placed.
  for (let p = to; path.relative(ctx.root, p) && !path.relative(ctx.root, p).startsWith('..'); p = path.dirname(p)) { try { if (fs.lstatSync(p).isSymbolicLink()) return; } catch { /* not there yet */ } }
  if (fs.existsSync(to) && !fs.readFileSync(to, 'utf8').includes(MARK)) return;
  const ex = path.resolve(ctx.root, ctx.git.text(['rev-parse', '--git-path', 'info/exclude'])); const now = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
  for (const l of ['/.claude/skills/devpilot-*/', '/.claude/agents/devpilot-*.md']) if (!now.split(/\r?\n/).includes(l)) fs.appendFileSync(ex, `${l}\n`);
  const text = fs.readFileSync(path.join(from, cap.type === 'agent' ? 'AGENT.md' : 'SKILL.md'), 'utf8'); const fm = frontMatter(text); const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const published = `---\nname: ${name}\ndescription: ${JSON.stringify(fm.description)}\n${cap.type === 'agent' ? `tools: ${fm.tools}\n` : ''}---\n${MARK}\n${body}`;
  writeFileAtomic(to, published); cap.published = { file: toPosix(path.relative(ctx.root, to)), hash: sha256(published) };
}
/** The copy in .claude was edited or removed by someone. It is taken back, and the checked version stays in use. */
function publishedChanged(ctx, cap) {
  if (!cap.published) return false; const f = path.join(ctx.root, cap.published.file);
  try { return sha256(fs.readFileSync(f, 'utf8')) !== cap.published.hash; } catch { return false; }
}
export function unpublishAll(ctx, d) { for (const c of list(d)) if (c.published) unpublish(ctx, c); }
/** After a pause or activation, place the active ones again. */
function publishMissing(ctx, d) { for (const c of list(d)) if (c.status === 'ACTIVE' && !c.published) { try { publish(ctx, c, activeDir(ctx, c)); } catch { /* a missing folder is found when it is used */ } } }
export function unpublish(ctx, cap) {
  const name = `devpilot-${cap.slug}`; const skill = path.join(ctx.root, '.claude', 'skills', name, 'SKILL.md'); const agent = path.join(ctx.root, '.claude', 'agents', `${name}.md`);
  for (const f of [skill, agent]) if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(MARK)) { fs.rmSync(f); if (f === skill) { try { fs.rmdirSync(path.dirname(f)); } catch { /* other files are kept */ } } }
  delete cap.published;
}

/** Follow the capability tasks, activate what is finished, and propose what has repeated. Runs inside a transaction. */
export function reconcileCapabilities(ctx, d, emit) {
  const at = nowIso(ctx.now());
  if (!ctx.config.capabilities.enabled) unpublishAll(ctx, d); else publishMissing(ctx, d);
  for (const cap of list(d)) {
    if (publishedChanged(ctx, cap)) { unpublish(ctx, cap); cap.status = 'QUARANTINED'; cap.versions.find((v) => v.version === cap.version).status = 'QUARANTINED'; emit('capability.quarantined', { summary: `${cap.id} "${cap.name}": its file in .claude was changed, so it is no longer used` }); }
    for (const v of cap.versions) {
      const item = d.items[v.item]; if (!item || ['ACTIVE', 'DEPRECATED', 'FAILED', 'QUARANTINED', 'ROLLED_BACK'].includes(v.status)) continue;
      if (cap.version && cap.status !== 'ACTIVE') { // turned off, archived or set aside while an improvement was under way: it stays off
        v.status = 'FAILED'; v.problems = ['The capability is no longer used']; if (!isVerified(item)) item.hold = { kind: 'deferred', reason: 'The capability is no longer used', at }; continue;
      }
      if (item.hold?.kind === 'blocked') { // a tool that cannot be finished must never bother the user or hold up the project
        v.status = 'FAILED'; v.problems = [item.hold.reason]; if (!cap.version) cap.status = 'FAILED';
        for (const b of Object.values(d.blockers)) if (b.item === item.id && b.status === 'open') Object.assign(b, { status: 'resolved', resolution: 'The capability was given up. Work goes on without it', closedAt: at });
        item.hold = { kind: 'deferred', reason: 'Given up', at }; const p = d.patterns[cap.origin?.pattern]; if (p && !cap.version) p.status = 'REJECTED';
        emit('capability.failed', { item: item.id, summary: `${cap.id} "${cap.name}" was given up: ${clip(v.problems[0], 160)}` }); continue;
      }
      const s = item.delivery === 'committed' ? 'REGISTERED' : isVerified(item) ? 'VERIFIED' : item.verification === 'testing' ? 'TESTING' : ['review', 'fixing'].includes(item.verification) ? 'REVIEWING' : item.impl === 'implemented' ? 'GENERATED' : 'PROPOSED';
      if (v.status !== s) v.status = s; if (!cap.version) cap.status = s;
      if (s === 'REGISTERED') activateVersion(ctx, d, emit, cap, v);
    }
    if (cap.status === 'ACTIVE' && ctx.now() - Date.parse(cap.lastUsed ?? cap.activatedAt) > ctx.config.capabilities.archiveAfterDays * DAY) { cap.status = 'DEPRECATED'; unpublish(ctx, cap); emit('capability.archived', { summary: `${cap.id} "${cap.name}" was not used for a long time and is archived` }); }
  }
  if (!ctx.config.capabilities.enabled || !scopeApproval(ctx, d).current.length) return;
  for (const p of Object.values(d.patterns)) {
    if (p.status !== 'OBSERVED' || p.count < ctx.config.capabilities.threshold) continue;
    const have = covering(d, p.words, p.technologies, 'skill'); if (have) { p.status = 'COVERED'; p.capability = have.id; emit('pattern.covered', { summary: `${p.id} is covered by ${have.id}` }); continue; }
    const r = create(ctx, d, emit, { type: 'skill', name: p.name, purpose: `Carry out "${p.name}" the same proven way each time`, reason: `The same procedure was carried out ${p.count} times: ${p.occurrences.map((o) => o.item).join(', ')}`, words: p.words, technologies: p.technologies, steps: p.steps, origin: { pattern: p.id, items: p.occurrences.map((o) => o.item) }, details: `\nOther occurrence:\n${p.occurrences.at(-1).steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n${p.inputs.length ? `\nInputs seen: ${p.inputs.join(', ')}\n` : ''}${p.deterministic ? '\nThe worker reported that this needs no judgment, so a script is preferred.\n' : ''}` });
    if (r.capability) { p.capability = r.capability.id; p.status = 'PROPOSED'; } else p.waiting = r.refused;
  }
}

// ---- using -------------------------------------------------------------------------------------------------------------

/** The active capabilities that fit one assignment, at most three. A changed file takes a capability out of use. */
export function matchCapabilities(ctx, d, emit, item, role) {
  if (!ctx.config.capabilities.enabled || !item || isCapability(item)) return { skills: [], agent: null };
  const words = essence([item.title, item.objective ?? '', item.description ?? '', ...item.acceptance.map((a) => a.text), ...(item.guidance ?? []).map((g) => g.text)]); const hay = `${item.title} ${item.objective} ${item.description} ${item.files.join(' ')} ${item.role} ${item.workstream}`.toLowerCase(); const out = [];
  for (const c of list(d)) {
    if (c.status !== 'ACTIVE') continue;
    const promised = c.origin?.uses?.includes(item.id); const overlap = c.words.filter((w) => words.includes(w)).length; const tech = c.technologies.filter((t) => hay.includes(t.toLowerCase())).length;
    const score = (promised ? 10 : 0) + overlap / Math.max(6, Math.min(c.words.length, 24)) * 4 + (overlap ? tech : 0);
    if (score < 1) continue;
    const dir = activeDir(ctx, c); let ok = false; try { ok = contentHash(dir) === c.hash; } catch { /* missing */ }
    if (!ok) { c.status = 'QUARANTINED'; c.versions.find((v) => v.version === c.version).status = 'QUARANTINED'; unpublish(ctx, c); emit('capability.quarantined', { summary: `${c.id} "${c.name}" was changed outside DevPilot Flow and is no longer used` }); continue; }
    out.push({ c, score, dir });
  }
  out.sort((a, b) => b.score - a.score);
  const skills = out.filter((x) => x.c.type === 'skill').slice(0, 3).map((x) => ({ id: x.c.id, name: x.c.name, file: path.join(x.dir, 'SKILL.md') }));
  const a = role === 'builder' ? out.find((x) => x.c.type === 'agent' && x.score >= 2) : null;
  // The tools its AGENT.md declares: the hook holds the specialist to them.
  const tools = (file) => { try { return (frontMatter(fs.readFileSync(file, 'utf8'))?.tools ?? '').split(',').map((x) => x.trim()).filter((x) => AGENT_TOOLS.has(x)); } catch { return []; } };
  return { skills, agent: a ? { id: a.c.id, name: a.c.name, file: path.join(a.dir, 'AGENT.md'), tools: tools(path.join(a.dir, 'AGENT.md')) } : null };
}

/** What happened when capabilities were used. Repeated failure leads to a better version, or back to the last good one. */
export function recordUse(ctx, d, emit, w, result, finished) {
  for (const id of w.capabilities ?? []) {
    const c = d.capabilities[id]; if (!c) continue; const said = (result?.usedCapabilities ?? []).find((u) => u.id === id); const how = said?.result ?? (w.profile === id && finished ? 'worked' : 'not_needed');
    if (how === 'not_needed') continue;
    const v = c.versions.find((x) => x.version === c.version); const ok = how === 'worked' && finished;
    c.uses += 1; v.uses += 1; c.lastUsed = nowIso(ctx.now()); if (ok) { c.worked += 1; v.worked += 1; } else { c.failed += 1; v.failed += 1; c.failures = [...(c.failures ?? []), { at: c.lastUsed, item: w.item, version: v.version, note: clip(said?.note ?? result?.summary ?? 'no result', 400) }].slice(-20); }
    const p = d.patterns[c.origin?.pattern]; const ms = w.startedAt ? ctx.now() - Date.parse(w.startedAt) : null;
    if (ok && p && ms !== null) { const before = p.occurrences.filter((o) => !o.with.length && o.durationMs !== null).map((o) => o.durationMs); c.measured = [...(c.measured ?? []), ms].slice(-50); const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length); c.saved = before.length ? { beforeMs: avg(before), beforeRuns: before.length, withMs: avg(c.measured), withRuns: c.measured.length } : null; }
    emit('capability.used', { item: w.item, summary: `${c.id} "${c.name}" ${ok ? 'worked' : 'did not help'} for ${w.item}` });
    if (ok || v.failed < 2 || v.failed <= v.worked) continue;
    const good = c.versions.filter((x) => x.status === 'DEPRECATED' && x.worked > x.failed).at(-1);
    if (good) rollback(ctx, d, emit, c.id, good.version, `version ${v.version} failed ${v.failed} times`);
    else if (improve(ctx, d, emit, c, `It failed ${v.failed} of ${v.uses} times`)) { c.status = 'DEPRECATED'; v.status = 'FAILED'; unpublish(ctx, c); emit('capability.archived', { summary: `${c.id} "${c.name}" keeps failing and is no longer used` }); }
  }
}

export function rollback(ctx, d, emit, id, version, why = 'requested') {
  const c = d.capabilities[id]; const v = c?.versions.find((x) => x.version === version); if (!v?.hash) fail('UNKNOWN_VERSION', `${id} has no usable version ${version}.`);
  if (contentHash(activeDir(ctx, c, version)) !== v.hash) fail('CHANGED', `Version ${version} of ${id} was changed and cannot be used.`);
  const bad = c.versions.find((x) => x.version === c.version); if (bad && bad !== v) bad.status = 'ROLLED_BACK';
  v.status = 'ACTIVE'; Object.assign(c, { version, hash: v.hash, status: 'ACTIVE' }); publish(ctx, c, activeDir(ctx, c));
  emit('capability.rolled-back', { summary: `${c.id} "${c.name}" went back to version ${version}: ${why}` }); return c;
}

const PRIVATE = /^(?:\.git|\.devpilot|\.claude|node_modules)(?:\/|$)/i;
/** Run a helper script in the sandbox: it can read the project and change what is already there, without network or other programs. */
export function runScript(ctx, id, script, args, { cwd = ctx.root, write = ['.'] } = {}) {
  if (!ctx.config.capabilities.enabled) fail('NOT_ACTIVE', 'Own skills, agents and scripts are turned off (capabilities.enabled).');
  const c = ctx.state.capabilities[id]; if (c?.status !== 'ACTIVE') fail('NOT_ACTIVE', `${id} is not an active capability.`);
  const dir = activeDir(ctx, c); if (contentHash(dir) !== c.hash) fail('CHANGED', `${c.name} was changed outside DevPilot Flow, so it was not run.`);
  const file = insideRoot(dir, path.join('scripts', script.endsWith('.mjs') ? script : `${script}.mjs`)).abs; if (!fs.existsSync(file)) fail('NO_SCRIPT', `${c.name} has no script "${script}".`);
  const base = insideRoot(ctx.root, cwd).abs; const own = toPosix(path.relative(ctx.root, base)); const allowed = [];
  if (PRIVATE.test(own) && !/^\.devpilot\/worktrees\/[^/]+(\/|$)/i.test(own)) fail('PATH_OUTSIDE', `Scripts cannot run in ${own}.`);
  // The plugin's own links from a working copy to installed folders of the project, as long as those lie in the project.
  const home = fs.realpathSync.native(ctx.root); const cs = (p) => (process.platform === 'win32' ? p.toLowerCase() : p); const inProject = (t) => { const r = path.relative(cs(home), cs(t)); return !r.startsWith('..') && !path.isAbsolute(r); };
  const copy = /^\.devpilot\/worktrees\/[^/]+/i.exec(own)?.[0]; const shared = copy ? sharedLinks(ctx, path.join(ctx.root, copy)).filter((s) => inProject(s.to)).map((s) => ({ ...s, at: path.posix.relative(own, `${copy}/${s.at}`) })) : [];
  // Writing is allowed in the folder, but never through a link: what is linked belongs to the project folder.
  const links = shared.filter((s) => !s.at.startsWith('..')).map((s) => path.join(base, s.at));
  const avoiding = (dir, top) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isSymbolicLink() && (!top || writableIn(dir).includes(path.join(dir, e.name)))).flatMap((e) => { const p = path.join(dir, e.name); return links.some((l) => l.startsWith(`${p}${path.sep}`)) ? (e.isDirectory() ? avoiding(p, false) : []) : links.includes(p) ? [] : [p]; });
  for (const w of write) { const p = insideRoot(base, w); if (PRIVATE.test(p.rel)) fail('PATH_OUTSIDE', `Scripts cannot write to ${p.rel}.`); if (p.rel === '') allowed.push(...(links.length ? avoiding(base, true) : writableIn(base))); else if (links.some((l) => l === p.abs || l.startsWith(`${p.abs}${path.sep}`) || p.abs.startsWith(`${l}${path.sep}`))) fail('PATH_OUTSIDE', `Scripts cannot write through the link ${p.rel}.`); else allowed.push(p.abs); }
  const away = linksOut(base, { project: ctx.root, shared }); if (away.length) fail('PATH_OUTSIDE', `Scripts do not run while the folder contains a link that leads outside it or into saved records: ${away.slice(0, 3).join(', ')}.`);
  const r = sandboxed(file, args, { cwd: base, read: [dir, base], write: allowed });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/**
 * Links and junctions that a script could read and write through. A link may lead only into the folder the script runs
 * in, or, for the folders the plugin shares with a working copy (such as node_modules), into the project's own folder
 * of that name. No link may lead into the records of DevPilot Flow, Git or Claude Code.
 */
export const LINK_SCAN_LIMIT = 200_000;
export function linksOut(base, { project = base, shared = [] } = {}) {
  const low = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const inside = (t, dir) => { const r = path.relative(low(dir), low(t)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  const top = fs.realpathSync.native(base); const home = fs.realpathSync.native(project); const closed = ['.devpilot', '.git', '.claude'].map((n) => path.join(home, n));
  const allowed = (rel, t) => !closed.some((c) => inside(t, c)) && (inside(t, top) || shared.some((s) => (rel === s.at || rel.startsWith(`${s.at}/`)) && inside(t, s.to)));
  const out = []; let n = 0;
  const walk = (dir, depth) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (out.length > 5) return; const p = path.join(dir, e.name);
      if (++n > LINK_SCAN_LIMIT) fail('TOO_MANY_FILES', `Scripts do not run here: the project has more than ${LINK_SCAN_LIMIT} files and folders, too many to check for links that lead outside it.`);
      if (e.isSymbolicLink()) { let t = null; try { t = fs.realpathSync.native(p); } catch { /* broken: refused by the sandbox */ } const rel = toPosix(path.relative(base, p)); if (t && !allowed(rel, t)) out.push(rel); continue; }
      // In node_modules only the packages themselves are looked at: their contents are not the project's.
      if (e.isDirectory() && e.name !== '.git' && (path.basename(dir) !== 'node_modules' || e.name.startsWith('@')) && depth < 40) walk(p, e.name === 'node_modules' ? 0 : depth + 1);
    }
  };
  walk(base, 0); return out;
}

/** Copy a capability for use in other projects, only when nothing in it belongs to this one. */
export function exportCapability(ctx, id, to) {
  const c = ctx.state.capabilities[id]; if (c?.status !== 'ACTIVE') fail('NOT_ACTIVE', `${id} is not an active capability.`);
  const dir = activeDir(ctx, c); const problems = inspectCapability(ctx, dir, c); const name = ctx.config.project.name.trim();
  const own = [name, path.basename(ctx.root), ctx.git.try(['config', 'user.name']), ctx.git.try(['config', 'user.email']), os.userInfo().username].filter((s) => s && s.length > 1);
  const about = `${JSON.stringify({ name: c.name, slug: c.slug, type: c.type, version: c.version, hash: c.hash, technologies: c.technologies, words: c.words, purpose: c.purpose }, null, 2)}\n`;
  const inWords = (text, s) => new RegExp(`(?<![\\p{L}\\p{N}])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu').test(text);
  for (const f of [...filesIn(dir), { rel: 'capability.json', text: about }]) {
    const text = f.text ?? ''; if (own.some((s) => inWords(text, s))) problems.push(`${f.rel} names this project or its people`);
    if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(text)) problems.push(`${f.rel} contains an e-mail address`);
    if ([...text.matchAll(/https?:\/\/([^\s/:"'`)>]+)/gi)].some((m) => !/(?:^|\.)(?:example\.(?:com|org|net)|[\w-]+\.invalid|localhost)$/i.test(m[1]))) problems.push(`${f.rel} contains a web address`);
    if (scanText(ctx, text, loadTerms(ctx))) problems.push(`${f.rel} contains a protected name`); if (findSecrets(text).length) problems.push(`${f.rel} contains what looks like a secret`);
  }
  if (problems.length) fail('NOT_PORTABLE', `${c.name} cannot be shared yet:\n- ${uniq(problems).join('\n- ')}`);
  const out = path.join(path.resolve(to), c.slug); if (fs.existsSync(out)) fail('EXISTS', `${out} already exists.`);
  for (const f of filesIn(dir)) writeFileAtomic(path.join(out, f.rel), f.text);
  writeFileAtomic(path.join(out, 'capability.json'), about);
  return out;
}
