'use strict';
// Turns the DevPilot overview (the same data as `devpilot status` and the dashboard) into what the sidebar and the status bar show.
// Pure functions: no VS Code API, so they are tested with Node's own test runner. Nothing here invents a figure; a missing field shows as missing.

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const words = (s) => String(s ?? '').toLowerCase().replaceAll('_', ' ');
const time = (iso) => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''; };
const list = (x) => (Array.isArray(x) ? x : []);

/** The state of one project folder as the status bar shows it. `conn` is the connection state, `o` the last overview or null. */
function statusOf(conn, o) {
  if (conn === 'untrusted') return { kind: 'untrusted', icon: 'shield', text: 'DevPilot: Restricted', tooltip: 'Trust this workspace to use DevPilot.' };
  if (conn === 'none') return { kind: 'none', icon: 'circle-large-outline', text: 'DevPilot: Not set up', tooltip: 'This folder does not use DevPilot yet. Run "DevPilot: Start a Project".' };
  if (conn === 'no-cli') return { kind: 'unavailable', icon: 'warning', text: 'DevPilot: Plugin not found', tooltip: 'The DevPilot Claude Code plugin was not found. Run "DevPilot: Check Setup".' };
  if (conn === 'connecting') return { kind: 'connecting', icon: 'loading~spin', text: 'DevPilot: Connecting', tooltip: 'Connecting to the project\'s local status service.' };
  if (conn !== 'connected' || !o) return { kind: 'disconnected', icon: 'debug-disconnect', text: 'DevPilot: Disconnected', tooltip: 'No live status. The figures are not current. Click to open DevPilot, then "Connect".' };
  if (o.error) return { kind: 'error', icon: 'error', text: 'DevPilot: State unreadable', tooltip: String(o.error) };
  const p = o.progress ?? {}; const agents = list(o.workers).length; const asks = list(o.approvals).length; const blockers = list(o.blockers).length;
  const tip = [`${o.project ?? 'DevPilot'}: ${p.total ? `${p.verified} of ${p.total} tasks verified (${p.percent} %)` : 'no plan yet'}`,
    agents ? plural(agents, 'agent') + ' working' : '', asks ? `${plural(asks, 'approval')} waiting for you` : '', blockers ? plural(blockers, 'open blocker') : ''].filter(Boolean).join('\n');
  if (o.run === 'paused') return { kind: 'paused', icon: 'debug-pause', text: 'DevPilot: Paused', tooltip: tip };
  if (o.run === 'stopped') return { kind: 'stopped', icon: 'debug-stop', text: 'DevPilot: Stopped', tooltip: tip };
  if (asks && !agents) return { kind: 'approval', icon: 'bell-dot', text: 'DevPilot: Awaiting approval', tooltip: tip };
  if (p.finished) return { kind: 'completed', icon: 'pass', text: 'DevPilot: Completed', tooltip: tip };
  if (agents) return { kind: 'running', icon: 'sync~spin', text: `DevPilot: ${plural(agents, 'agent')}${asks ? ` · ${asks} for you` : ''}`, tooltip: tip };
  if (blockers && !p.active && !p.ready) return { kind: 'blocked', icon: 'warning', text: 'DevPilot: Blocked', tooltip: tip };
  if (!p.total) return { kind: 'ready', icon: 'rocket', text: 'DevPilot: Preparing', tooltip: tip };
  if (o.coordinator !== 'active' && (p.ready || p.active)) return { kind: 'idle', icon: 'debug-continue', text: 'DevPilot: Ready to continue', tooltip: `${tip}\nNo Claude Code session coordinates this project. Use "DevPilot: Continue Work".` };
  return { kind: 'running', icon: 'play', text: 'DevPilot: Running', tooltip: tip };
}

// A tree node: { id, label, description, tooltip, icon, children, command: { id, args } }. The views turn these into TreeItems.
const node = (id, label, extra = {}) => ({ id, label: String(label ?? ''), ...extra });
const section = (id, label, children, icon, empty) => node(id, label, { icon, children: children.length ? children : [node(`${id}/empty`, empty, { icon: 'circle-slash' })], expanded: true });

/** The overview section: project, run state, progress, capacity and release readiness. */
function overviewNodes(o) {
  const p = o.progress ?? {}; const r = o.release ?? {}; const c = o.capacity ?? {};
  const stage = list(o.stages).find((s) => !['done', 'skipped'].includes(s.status));
  const out = [
    node('project', o.project || 'DevPilot project', { description: words(o.run), icon: 'project', tooltip: o.objective ? `Objective: ${o.objective}` : '' }),
    p.total ? node('progress', `${p.verified} of ${p.total} tasks verified`, { description: `${p.percent} %`, icon: 'pie-chart', tooltip: 'Verified tasks of the approved scope. How it is counted: docs/progress.md' })
      : node('progress', stage ? `Preparing: ${stage.title}` : 'There is no plan yet', { description: stage ? words(stage.status) : '', icon: 'list-ordered' }),
  ];
  if (p.total) {
    out.push(node('counts', `${p.active ?? 0} active · ${p.ready ?? 0} ready · ${p.waiting ?? 0} waiting · ${p.blocked ?? 0} blocked`, { icon: 'tasklist', tooltip: `Being fixed ${p.fixing ?? 0}, being tested ${p.testing ?? 0}, failed ${p.failed ?? 0}, deferred ${p.deferred ?? 0}` }));
    out.push(node('agents', `${list(o.workers).length} of ${c.limit ?? '?'} workers in use`, { icon: 'organization', tooltip: c.elsewhere === 'unknown' ? 'Agents of other sessions or machines cannot be seen.' : '' }));
    out.push(node('commits', `${p.verifiedCommits ?? 0} verified commits · ${p.delivery?.delivered ?? 0} delivered`, { icon: 'git-commit' }));
    if (r.of) out.push(node('release', `Release readiness: ${r.met} of ${r.of}`, { icon: r.ready ? 'pass' : 'circle-large-outline', tooltip: list(r.conditions).map((x) => `${x.met ? '✓' : '✗'} ${x.text}`).join('\n') }));
    // Read only, like the rest: failing CI jobs of pull requests, as DevPilot recorded them from the provider.
    if (o.ci?.open) out.push(node('ci', `CI: ${o.ci.open} failing job(s)`, { icon: 'error', description: list(o.ci.held).length ? `holding ${list(o.ci.held).join(', ')}` : '', tooltip: list(o.ci.failures).filter((x) => x.status !== 'resolved').map((x) => `${x.job}${x.test ? ` (${x.test})` : ''}: ${x.class}, ${words(x.status)}${x.task ? `, task ${x.task}` : ''}${x.blocker ? `, ${x.blocker}` : ''}`).join('\n') }));
  }
  out.push(node('coordinator', `Coordinator ${o.coordinator ?? 'unknown'}`, { icon: o.coordinator === 'active' ? 'broadcast' : 'circle-large-outline', description: o.runner ? 'background process running' : '', tooltip: `Last progress ${time(o.lastProgress) || 'none yet'}. Last checkpoint ${o.checkpoint ? `${time(o.checkpoint.at)}, ${o.checkpoint.what}` : 'none yet'}. Beside other plugins: ${words(o.activation?.mode ?? o.activation?.status) || 'unknown'}.` }));
  for (const w of list(o.waits)) out.push(node(`wait/${w.id}`, `Waiting for ${w.what}`, { icon: 'watch', tooltip: `Since ${time(w.since)}. Ends when ${w.endsWhen}` }));
  return out;
}

const taskIcon = (g) => ({ active: 'sync', verified: 'pass', completed: 'pass-filled', blocked: 'error', failed: 'close', waiting: 'clock', ready: 'circle-large-outline', deferred: 'debug-step-over' }[g] ?? 'circle-large-outline');

/** Agents, tasks and reviews. */
function workNodes(o) {
  const agents = list(o.workers).map((w) => node(`agent/${w.id}`, `${w.agent}`, { description: `${w.item ?? ''} ${w.title ?? ''}`.trim(), icon: w.status === 'running' ? 'sync~spin' : 'warning', tooltip: `${w.id}: ${w.status}${w.cycle ? `, review ${w.cycle}` : ''}${w.elapsed ? `, ${w.elapsed}` : ''}` }));
  const order = ['active', 'ready', 'waiting', 'blocked', 'failed', 'verified', 'completed', 'deferred'];
  const tasks = [...list(o.tasks)].sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group)).map((t) => node(`task/${t.id}`, `${t.id} ${t.title}`, {
    description: t.status, icon: taskIcon(t.group), command: { id: 'devpilot.showDetails', args: [t.id] },
    tooltip: [t.detail, t.testing ? `Checks: ${t.testing.run} run, ${t.testing.reused} reused` : '', t.cycle ? `Review ${t.cycle} of ${t.cycles}` : '', t.commit ? `Commit ${t.commit}` : ''].filter(Boolean).join('\n'),
  }));
  const reviews = list(o.tasks).filter((t) => t.cycle && !['completed', 'verified'].includes(t.group)).map((t) => node(`review/${t.id}`, `${t.id} review ${t.cycle} of ${t.cycles}`, {
    description: `${t.findings?.open ?? 0} open · ${t.findings?.fixed ?? 0} fixed · ${t.findings?.verified ?? 0} checked`, icon: 'checklist', command: { id: 'devpilot.showDetails', args: [t.id] },
  }));
  const m = o.metrics ?? {}; const ts = o.tests ?? {};
  const tests = [
    node('tests/run', `${m.tests?.executed ?? 0} checks run · ${m.tests?.reused ?? 0} reused · ${m.tests?.avoided ?? 0} not needed`, { icon: 'beaker' }),
    node('tests/failing', `${list(ts.failing).length} failing`, { icon: list(ts.failing).length ? 'error' : 'pass', tooltip: list(ts.failing).join(', ') }),
    node('tests/pending', `${list(ts.retest).length + list(ts.rerun).length} regression checks pending`, { icon: 'history', tooltip: [...list(ts.retest).map((x) => `re-test of ${x}`), ...list(ts.rerun).map((x) => `${x} again`)].join(', ') }),
    node('tests/invalidated', `${ts.invalidated ?? 0} results invalidated by changes`, { icon: 'discard' }),
    node('reviews/total', `Reviews: ${m.reviews?.full ?? 0} complete · ${m.reviews?.changeOnly ?? 0} changes only · ${m.reviews?.confirmations ?? 0} confirmations`, { icon: 'eye' }),
  ];
  return [section('agents', `Agents (${agents.length})`, agents, 'organization', 'No agents are running'), section('tasks', `Tasks (${tasks.length})`, tasks, 'tasklist', 'No tasks yet'),
    section('reviews', `Reviews (${reviews.length})`, reviews, 'checklist', 'Nothing is in review'), section('tests', 'Tests and evidence', tests, 'beaker', '')];
}

/** What waits for the user: approvals and decisions, and blockers. Approving is never done here: the item copies the text to type. */
function attentionNodes(o) {
  const asks = list(o.approvals).map((a) => node(`approval/${a.id}`, `${a.id} ${a.title}`, {
    description: `type: approve ${a.id}`, icon: 'bell-dot', tooltip: `${list(a.details).join('\n')}\n\nApprove by typing "approve ${a.id}" in Claude Code. Click to copy it.`, command: { id: 'devpilot.copyApproval', args: [a.id] }, contextValue: 'approval',
  }));
  const blockers = list(o.blockers).map((b) => node(`blocker/${b.id}`, `${b.id}${b.item ? ` (${b.item})` : ''} ${b.title}`, {
    description: b.stale ? 'stale' : words(b.owner), icon: 'error', tooltip: [b.recommended ? `Recommended: ${b.recommended}` : '', list(b.risks).length ? `Risks: ${list(b.risks).join('; ')}` : '', b.owner ? `Who has to act: ${b.owner}` : ''].filter(Boolean).join('\n'), command: { id: 'devpilot.showDetails', args: [b.id] },
  }));
  return [section('approvals', `Waiting for you (${asks.length})`, asks, 'bell', 'Nothing waits for you'), section('blockers', `Blockers (${blockers.length})`, blockers, 'error', 'No open blockers')];
}

/** Pull requests and the queue. Only https links are opened. */
function deliveryNodes(o) {
  const d = o.delivery ?? {};
  if (!d.enabled) return [node('delivery/off', 'Pull requests are off', { icon: 'circle-slash', tooltip: 'Verified tasks are committed on the branch. Turn pull requests on with "delivery" in the settings.' })];
  const prs = list(d.prs).slice(-10).reverse().map((x) => node(`pr/${x.key}`, x.id ? `#${x.id} ${x.title ?? ''}` : x.key, {
    description: `${words(x.state)} · review ${words(x.review)}`, icon: x.state === 'merged' ? 'git-merge' : x.state === 'open' ? 'git-pull-request' : 'git-pull-request-closed',
    tooltip: `To ${x.target}. Checks: ${x.checks ?? 'unknown'}${/^https:\/\//.test(x.url ?? '') ? '' : `\n${x.url ?? ''}`}`, command: /^https:\/\//.test(x.url ?? '') ? { id: 'devpilot.openPullRequest', args: [x.url] } : undefined,
  }));
  const queue = list(d.queued).map((id) => node(`queue/${id}`, id, { icon: 'inbox', command: { id: 'devpilot.showDetails', args: [id] } }));
  const routes = list(d.routes).filter((r) => r.hold || r.error).map((r) => node(`route/${r.id}`, `${r.id}: ${r.hold ? 'on hold' : 'error'}`, { icon: 'warning', tooltip: String(r.hold ?? r.error) }));
  return [section('prs', `Pull requests (${prs.length})`, prs, 'git-pull-request', 'None yet'), section('queue', `Queued for the next one (${queue.length})`, queue, 'inbox', 'Nothing queued'), ...routes];
}

/** Generated skills, agents and scripts. */
function capabilityNodes(o) {
  const c = o.capabilities ?? {};
  if (!c.enabled) return [node('cap/off', 'Generated capabilities are off', { icon: 'circle-slash' })];
  const caps = list(c.list).map((x) => node(`cap/${x.id ?? x.name}`, `${x.name} v${x.version}`, { description: `${x.type} · ${words(x.status)}`, icon: x.status === 'ACTIVE' ? 'tools' : 'circle-large-outline', tooltip: `Used ${x.uses ?? 0} times, helped ${x.worked ?? 0} times` }));
  const seen = list(c.patterns).map((p, i) => node(`pattern/${i}`, p.name ?? p.id ?? 'Repeated work', { description: p.count ? `seen ${p.count} times` : '', icon: 'history' }));
  return [section('caps', `Skills and agents (${caps.length})`, caps, 'tools', 'None made yet'), ...(seen.length ? [section('patterns', 'Repeated work seen', seen, 'history', '')] : [])];
}

// ---- Design Studio ----
// `design` is the status service's /api/design answer with `docs`: the parsed screens.json, components.json, models.json and
// openapi.json of the current versions, keyed "<artifact>/<version>/<path>". All of it was written by agents: only short,
// checked strings are taken from it, and they are shown as plain text.

const clip = (s, n = 120) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n) : '');
const idOk = (re) => (x) => typeof x === 'string' && re.test(x);
const SCREEN = /^S-\d{1,5}$/; const COMPONENT = /^C-\d{1,5}$/; const ENTITY = /^E-\d{1,5}$/; const DTO = /^D-\d{1,5}$/; const ENDPOINT = /^API-\d{1,5}$/; const ADR = /^ADR-\d{1,5}$/;
const REQ = /^[A-Z]{1,4}-\d{1,5}$/;
const statusWords = (s) => words(s || 'none').replaceAll('-', ' ');
const METHODS = ['get', 'put', 'post', 'patch', 'delete', 'head', 'options', 'trace'];

/** The current version of an artifact in the design answer, or null. */
function currentOf(design, id) {
  const a = list(design?.artifacts).find((x) => x?.id === id); if (!a) return null;
  return list(a.versions).find((v) => v?.v === a.current) ?? list(a.versions).at(-1) ?? null;
}

/** Names, routes and methods from the design files, by ID. Anything malformed is left out. */
function designLabels(design) {
  const doc = (id, file) => { const v = currentOf(design, id); const docs = design?.docs; return v && docs && typeof docs === 'object' && Object.hasOwn(docs, `${id}/${v.v}/${file}`) ? docs[`${id}/${v.v}/${file}`] : null; };
  const out = { screens: new Map(), components: new Map(), entities: new Map(), dtos: new Map(), endpoints: new Map() };
  for (const s of list(doc('ui-design', 'screens.json')?.screens)) if (idOk(SCREEN)(s?.id)) out.screens.set(s.id, { title: clip(s.title), route: clip(s.route, 200), requirements: list(s.requirements).filter(idOk(REQ)).slice(0, 40) });
  for (const c of list(doc('ui-design', 'components.json')?.components)) if (idOk(COMPONENT)(c?.id)) out.components.set(c.id, { name: clip(c.name), variants: list(c.variants).map((x) => clip(x, 40)).filter(Boolean).slice(0, 20) });
  const m = doc('data', 'models.json');
  for (const e of list(m?.entities)) if (idOk(ENTITY)(e?.id)) out.entities.set(e.id, { name: clip(e.name), fields: list(e.fields).length });
  for (const d of list(m?.dtos)) if (idOk(DTO)(d?.id)) out.dtos.set(d.id, { name: clip(d.name), fields: list(d.fields).length });
  const api = doc('api', 'api/openapi.json'); const paths = api?.paths && typeof api.paths === 'object' && !Array.isArray(api.paths) ? api.paths : {};
  const auth = (op) => { const s = Array.isArray(op?.security) ? op.security : Array.isArray(api?.security) ? api.security : null; if (!s) return 'not stated'; const k = s.flatMap((x) => (x && typeof x === 'object' ? Object.keys(x) : [])); return k.length ? k.map((x) => clip(x, 40)).join(' or ') : 'none'; };
  for (const [p, ops] of Object.entries(paths)) for (const method of METHODS) {
    const op = ops && typeof ops === 'object' ? ops[method] : null; if (!op || typeof op !== 'object') continue;
    const id = [op.operationId, op['x-id']].find(idOk(ENDPOINT)); if (id && !out.endpoints.has(id)) out.endpoints.set(id, { method: method.toUpperCase(), path: clip(p, 200), summary: clip(op.summary, 200), auth: auth(op) });
  }
  return out;
}

const openNode = (id, v, file, screen) => ({ id: 'devpilot.openArtifact', args: screen ? [id, v, file, screen] : [id, v, file] });
const taskList = (trace, k, x) => list(trace?.[k]?.[x]).filter((t) => typeof t?.id === 'string').map((t) => `${clip(t.id, 20)} ${clip(t.status, 40)}`.trim());
const versionText = (v) => (v ? `v${v.v} · ${statusWords(v.status)}${v.approval ? ` (${clip(v.approval, 20)})` : ''}` : 'not designed yet');
const fileIcon = (f) => ({ html: 'browser', svg: 'file-media', mermaid: 'type-hierarchy-sub', json: 'json', openapi: 'json', markdown: 'markdown' }[f?.type] ?? 'file');

/** The Design Studio view: requirements, screens, design system, architecture, data model and API, each with its version and approval. */
const pct = (r) => (typeof r === 'number' && Number.isFinite(r) ? `${(r * 100).toFixed(r * 100 < 1 ? 2 : 1)}%` : 'n/a');
const VERDICT = { pass: 'pass', difference: 'difference', 'must-fix': 'must fix' };
/** The latest visual check of a screen as /api/design gives it: one text per width, with the measured share and the verdict. */
function visualTexts(design, screen) {
  const v = design?.visualResults; const rows = v && typeof v === 'object' && Object.hasOwn(v, screen) ? list(v[screen]) : [];
  return rows.slice(0, 12).filter((x) => Number.isInteger(x?.width)).map((x) => `${x.width}px ${x.error ? 'not compared' : x.layout ? 'layout differs' : `${pct(x.diffRatio)} (threshold ${pct(x.threshold)})`}${VERDICT[x.verdict] ? ` ${VERDICT[x.verdict]}` : ''}`);
}

function designNodes(o, design) {
  if (!o?.design?.enabled) return [node('design/off', 'Design first is off in this project', { icon: 'circle-slash', tooltip: 'Projects set up with design first show their requirements, screens, architecture, data model and API here.' })];
  if (!design || design.error) return [node('design/wait', design?.error ? 'The design cannot be read' : 'Reading the design…', { icon: design?.error ? 'error' : 'loading~spin', tooltip: design?.error ? String(design.error) : '' })];
  const L = designLabels(design); const trace = design.trace ?? {}; const cov = design.coverage ?? {};
  const shots = new Map(list(design.visualTests).filter((x) => idOk(SCREEN)(x?.screen)).map((x) => [x.screen, x]));
  const files = (v) => list(v?.files).filter((f) => typeof f?.path === 'string');
  const fileNode = (id, v, f, extra = {}) => node(`design/${id}/file/${f.path}`, f.path, { icon: fileIcon(f), description: f.type === 'mermaid' ? 'Mermaid source' : '', command: openNode(id, v.v, f.path), tooltip: `Open ${f.path} of version ${v.v} in a sandboxed preview`, ...extra });
  const group = (key, title, id, icon, children, empty) => {
    const v = currentOf(design, id);
    return node(`design/${key}`, title, { icon, description: versionText(v), expanded: key !== 'system', contextValue: v ? 'artifact' : undefined, artifact: v ? { id, v: v.v } : undefined,
      tooltip: v ? `Version ${v.v}, ${statusWords(v.status)}${v.status === 'awaiting-approval' && v.approval ? `. Approve by typing "approve ${clip(v.approval, 20)}" in Claude Code` : v.approval ? `, approval ${clip(v.approval, 20)}` : ''}` : 'Not designed yet',
      children: children.length ? children : [node(`design/${key}/empty`, empty, { icon: 'circle-slash' })] });
  };
  const out = [];
  const c = (k, n) => (cov[k] ? `${cov[k].planned ?? 0} of ${cov[k].total ?? 0} ${n} planned, ${cov[k].verified ?? 0} verified` : '');
  if (cov.screens || cov.entities || cov.endpoints) out.push(node('design/coverage', `Coverage: ${[c('screens', 'screens'), c('entities', 'entities'), c('endpoints', 'endpoints')].filter(Boolean).join(' · ')}`, { icon: 'checklist', tooltip: 'Screens, entities and endpoints of the current design that tasks of the plan build, and of those, how many are verified.' }));

  const prd = currentOf(design, 'requirements'); const coveredBy = new Map();
  for (const [s, x] of L.screens) for (const r of x.requirements) coveredBy.set(r, [...(coveredBy.get(r) ?? []), s]);
  out.push(group('requirements', 'Requirements (PRD)', 'requirements', 'book', prd ? [...files(prd).map((f) => fileNode('requirements', prd, f)), ...list(prd.requirements).filter(idOk(REQ)).map((r) => node(`design/req/${r}`, r, { icon: 'circle-small-filled', description: coveredBy.has(r) ? `screens ${coveredBy.get(r).join(', ')}` : '' }))] : [], 'No PRD stored yet'));

  const ui = currentOf(design, 'ui-design'); const proto = files(ui).find((f) => f.type === 'html');
  const screens = list(ui?.ids?.screens).filter(idOk(SCREEN)).map((s) => {
    const x = L.screens.get(s); const t = taskList(trace, 'screens', s); const shot = shots.get(s); const vis = visualTexts(design, s);
    return node(`design/screen/${s}`, `${s}${x?.title ? ` ${x.title}` : ''}`, { icon: 'device-desktop', description: [x?.requirements.join(', '), t.join(', ') || 'no task yet', vis.join(', ')].filter(Boolean).join(' · '),
      tooltip: [x?.route ? `Route ${x.route}` : '', x?.requirements.length ? `Requirements: ${x.requirements.join(', ')}` : '', `Tasks: ${t.join(', ') || 'none yet'}`, vis.length ? `Latest visual check: ${vis.join('; ')}` : shot ? `Latest visual test: ${clip(shot.path, 200)} (version ${shot.v})` : 'No visual test yet'].filter(Boolean).join('\n'),
      command: proto ? openNode('ui-design', ui.v, proto.path, s) : undefined });
  });
  out.push(group('ui', 'UI/UX Designs', 'ui-design', 'device-desktop', ui ? [...(proto ? [fileNode('ui-design', ui, proto, { label: 'Prototype', description: proto.path })] : []), ...screens] : [], 'No screens designed yet'));

  const sys = ui ? [...files(ui).filter((f) => f.path === 'tokens.json' || f.path === 'components.json').map((f) => fileNode('ui-design', ui, f)), ...list(ui.ids?.components).filter(idOk(COMPONENT)).map((k) => { const x = L.components.get(k); const t = taskList(trace, 'components', k); return node(`design/component/${k}`, `${k}${x?.name ? ` ${x.name}` : ''}`, { icon: 'symbol-class', description: [x?.variants.join(', '), t.join(', ')].filter(Boolean).join(' · ') }); })] : [];
  out.push(group('system', 'Design System', 'ui-design', 'symbol-color', sys, 'No tokens or components yet'));

  const arch = currentOf(design, 'architecture');
  const archNodes = arch ? [...files(arch).filter((f) => !/^adr\//.test(f.path)).map((f) => fileNode('architecture', arch, f)), ...files(arch).filter((f) => /^adr\/ADR-\d+\.md$/.test(f.path)).map((f) => { const id = f.path.slice(4, -3); return fileNode('architecture', arch, f, { label: id, icon: 'law', description: taskList(trace, 'architecture', id).join(', ') }); }).filter((n) => ADR.test(n.label))] : [];
  out.push(group('architecture', 'Architecture', 'architecture', 'type-hierarchy', archNodes, 'No architecture stored yet'));

  const dm = currentOf(design, 'data');
  const dataNodes = dm ? [...list(dm.ids?.entities).filter(idOk(ENTITY)).map((e) => { const x = L.entities.get(e); return node(`design/entity/${e}`, `${e}${x?.name ? ` ${x.name}` : ''}`, { icon: 'symbol-structure', description: taskList(trace, 'entities', e).join(', ') || 'no task yet', tooltip: x ? `${x.fields} fields` : '' }); }),
    ...list(dm.ids?.dtos).filter(idOk(DTO)).map((e) => { const x = L.dtos.get(e); return node(`design/dto/${e}`, `${e}${x?.name ? ` ${x.name}` : ''}`, { icon: 'symbol-interface', description: taskList(trace, 'dtos', e).join(', ') }); }),
    ...files(dm).filter((f) => f.path !== 'models.json').map((f) => fileNode('data', dm, f, /^er\./.test(f.path) ? { label: `ER diagram (${f.path})` } : {})), ...files(dm).filter((f) => f.path === 'models.json').map((f) => fileNode('data', dm, f))] : [];
  out.push(group('data', 'Data Model', 'data', 'database', dataNodes, 'No data model stored yet'));

  const api = currentOf(design, 'api');
  const apiNodes = api ? [...list(api.ids?.endpoints).filter(idOk(ENDPOINT)).map((e) => { const x = L.endpoints.get(e); return node(`design/endpoint/${e}`, `${e}${x ? ` ${x.method} ${x.path}` : ''}`, { icon: 'symbol-method', description: taskList(trace, 'endpoints', e).join(', ') || 'no task yet', tooltip: x ? [x.summary, `Auth: ${x.auth}`].filter(Boolean).join('\n') : '' }); }), ...files(api).map((f) => fileNode('api', api, f))] : [];
  out.push(group('api', 'API', 'api', 'plug', apiNodes, 'No API contract stored yet'));
  return out;
}

module.exports = { statusOf, overviewNodes, workNodes, attentionNodes, deliveryNodes, capabilityNodes, designNodes, designLabels, currentOf, plural };
