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
  // The checked-out branch and the pull request targets are shown apart: DevPilot works on the first and never creates one.
  const b = o.branch; if (b) {
    out.push(node('branch', `Branch: ${b.active ?? 'none (detached HEAD)'}`, { icon: 'git-branch', description: b.guard ? `${b.guard === 'target' ? 'pull request target' : 'protected'}, commits ${b.commits}` : '', tooltip: `DevPilot continues on the checked-out branch and creates no branch. Protected: ${list(b.protected).join(', ')}. Tasks run ${b.worktrees?.allowed ? 'in separate working copies (approved)' : 'in the project folder'}.` }));
    const targets = [...new Set(list(b.targets).map((t) => t.target))];
    out.push(node('target', `Pull request target: ${targets.length ? targets.join(', ') : 'none'}`, { icon: 'git-pull-request', tooltip: list(b.targets).map((t) => `${t.route}: ${t.source || 'checked-out branch'} → ${t.target}`).join('\n') }));
  }
  out.push(node('coordinator', `Coordinator ${o.coordinator ?? 'unknown'}`, { icon: o.coordinator === 'active' ? 'broadcast' : 'circle-large-outline', description: o.runner ? 'background process running' : '', tooltip: `Last progress ${time(o.lastProgress) || 'none yet'}. Last checkpoint ${o.checkpoint ? `${time(o.checkpoint.at)}, ${o.checkpoint.what}` : 'none yet'}. Beside other plugins: ${words(o.activation?.mode ?? o.activation?.status) || 'unknown'}.` }));
  for (const w of list(o.waits)) out.push(node(`wait/${w.id}`, `Waiting for ${w.what}`, { icon: 'watch', tooltip: `Since ${time(w.since)}. Ends when ${w.endsWhen}` }));
  // Unresolved review findings of the planning stages (SF-n), as the status service counts them. Read only. A review that
  // is not clean (findings carried forward, accepted risk, blocked) is shown too, also when no finding is open.
  const sf = o.stageFindings; const unclean = list(sf?.reviews).filter((r) => r?.status && r.status !== 'clean');
  if (sf && !(sf.open > 0) && unclean.length) out.push(node('stage-findings', 'Stage reviews: no open finding', { icon: unclean.some((r) => r.status === 'blocked') ? 'error' : 'info', description: unclean.map((r) => `${clip(r.title)}: ${statusWords(clip(r.status, 40))}`).join('; '), tooltip: 'The review status of the planning stages. An accepted risk was approved in a typed answer; see "devpilot findings list".' }));
  if (sf && sf.open > 0) out.push(node('stage-findings', `Stage findings: ${sf.open} open${sf.blocking ? `, ${sf.blocking} blocking` : ''}`, { icon: sf.blocking ? 'error' : 'warning', description: list(sf.reviews).filter((r) => r.status && r.status !== 'clean').map((r) => `${r.title}: ${words(r.status).replaceAll('-', ' ')}`).join('; '), tooltip: list(sf.list).slice(0, 20).map((f) => `${f.id} (${f.effective}${f.security ? ', security' : ''}${f.blocking ? ', blocking' : ''}${f.status === 'reassess' ? ', to reassess' : ''}) ${f.stageTitle || f.stage}: ${f.title}`).join('\n'), command: { id: 'devpilot.showDetails', args: [list(sf.list)[0]?.id] } }));
  return out;
}

const taskIcon = (g) => ({ active: 'sync', verified: 'pass', completed: 'pass-filled', blocked: 'error', failed: 'close', waiting: 'clock', ready: 'circle-large-outline', deferred: 'debug-step-over' }[g] ?? 'circle-large-outline');

/** Agents, tasks and reviews. */
function workNodes(o) {
  const agents = list(o.workers).map((w) => node(`agent/${w.id}`, `${w.agent}`, { description: `${w.item ?? ''} ${w.title ?? ''}`.trim(), icon: w.status === 'running' ? 'sync~spin' : 'warning', tooltip: `${w.id}: ${w.status}${w.cycle ? `, review ${w.cycle}` : ''}${w.elapsed ? `, ${w.elapsed}` : ''}` }));
  const order = ['active', 'ready', 'waiting', 'blocked', 'failed', 'verified', 'completed', 'deferred'];
  const tasks = [...list(o.tasks)].sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group)).map((t) => node(`task/${t.id}`, `${t.id} ${t.title}`, {
    description: t.status, icon: taskIcon(t.group), command: { id: 'devpilot.showDetails', args: [t.id] },
    tooltip: [t.detail, t.testing ? `Checks: ${t.testing.run} run, ${t.testing.reused} reused` : '', t.cycle || t.key === 'review' ? `Review ${t.cycle + (t.key === 'review' ? 1 : 0)}${t.cycles > 1 ? ` (minimum ${t.cycles})` : ''}${t.rounds ? `, escalation after ${t.rounds}` : ''}` : '', t.commit ? `Commit ${t.commit}` : '', ...list(t.gates).map((g) => `Gate ${clip(g.id, 30)} (${clip(g.kind, 30)}): ${clip(g.title, 120)}, ${clip(g.status, 20)}${g.approval ? `, ${clip(g.approval, 20)}` : ''}`)].filter(Boolean).join('\n'),
  }));
  // A first review counts too: cycle is 0 until it ends (VF-2). The number is the review that runs or last ran.
  const reviews = list(o.tasks).filter((t) => (t.cycle || t.key === 'review') && !['completed', 'verified'].includes(t.group)).map((t) => node(`review/${t.id}`, `${t.id} review ${t.cycle + (t.key === 'review' ? 1 : 0)}${t.cycles > 1 ? ` (minimum ${t.cycles})` : ''}${t.rounds ? `, escalation after ${t.rounds}` : ''}`, {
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
/** What the views say about a request that replaces another one or names an option a decision did not choose (DP-027). */
const noteOf = (a) => `${typeof a?.replaces === 'string' ? `\nReplaces ${clip(a.replaces, 20)}` : ''}${a?.contradicts?.option ? `\nNote: it names "${clip(a.contradicts.option, 80)}", but ${clip(a.contradicts.decision, 20)} was answered: ${clip(a.contradicts.answer, 120)}` : ''}`;
function attentionNodes(o) {
  const asks = list(o.approvals).map((a) => node(`approval/${a.id}`, `${a.id} ${a.title}`, {
    description: `type: approve ${a.id}`, icon: 'bell-dot', tooltip: `${list(a.details).join('\n')}${noteOf(a)}\n\nApprove by typing "approve ${a.id}" in Claude Code. Click to copy it.`, command: { id: 'devpilot.copyApproval', args: [a.id] }, contextValue: 'approval',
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
  const routes = list(d.routes).filter((r) => r.hold || r.error || (r.waiting && !r.active)).map((r) => node(`route/${r.id}`, `${r.id}: ${r.hold ? 'on hold' : r.error ? 'error' : 'waiting'}`, { icon: 'warning', tooltip: String(r.hold?.reason ?? r.hold ?? r.error ?? r.waiting) }));
  // Whether each route delivers by itself, and from which branch to which target (VF-3).
  // A runtime that does not send it shows nothing, rather than a guess.
  const how = list(d.routes).filter((r) => typeof r.how === 'string').map((r) => node(`route-auto/${r.id}`, r.auto ? `${r.id}: automatic, ${clip(r.auto.source, 80)} → ${clip(r.auto.target, 80)}` : `${r.id}: to ${clip(r.target, 80)}`, {
    description: { manual: 'commits added on request', relay: 'passes merged work on', 'other-branch': 'for another branch', none: 'nothing delivered' }[r.kind] ?? '', icon: r.auto ? 'rocket' : 'circle-large-outline',
    tooltip: `${clip(r.how, 400)}. DevPilot never approves or merges.`,
  }));
  return [...how, section('prs', `Pull requests (${prs.length})`, prs, 'git-pull-request', 'None yet'), section('queue', `Queued for the next one (${queue.length})`, queue, 'inbox', 'Nothing queued'), ...routes];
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
const versionText = (v) => (v ? `v${v.v} · ${statusWords(v.status)}${v.approval ? ` (${clip(v.approval, 20)})` : ''}${staleText(v) ? ' · stale' : ''}` : 'not designed yet');
/** A version built on an older version of an artifact it depends on, as /api/design gives it (`stale`), or ''. */
const staleText = (v) => (v?.stale && typeof v.stale === 'object' && typeof v.stale.id === 'string' ? `Built on an older ${clip(v.stale.id, 40)}: v${Number(v.stale.v) || '?'} is newer${typeof v.stale.via === 'string' ? ` (through ${clip(v.stale.via, 40)})` : ''}` : '');
const fileIcon = (f) => ({ html: 'browser', svg: 'file-media', mermaid: 'type-hierarchy-sub', json: 'json', openapi: 'json', markdown: 'markdown' }[f?.type] ?? 'file');

/** The Design Studio view: requirements, screens, design system, architecture, data model, API and deployment, each with its version and approval. */
const pct = (r) => (typeof r === 'number' && Number.isFinite(r) ? `${(r * 100).toFixed(r * 100 < 1 ? 2 : 1)}%` : 'n/a');
const VERDICT = { pass: 'pass', difference: 'difference', 'must-fix': 'must fix' };
/** The latest visual check of a screen as /api/design gives it: one text per width, with the measured share and the verdict. */
function visualTexts(design, screen) {
  const v = design?.visualResults; const rows = v && typeof v === 'object' && Object.hasOwn(v, screen) ? list(v[screen]) : [];
  return rows.slice(0, 12).filter((x) => Number.isInteger(x?.width)).map((x) => `${x.width}px ${x.error ? 'not compared' : x.layout ? 'layout differs' : `${pct(x.diffRatio)} (threshold ${pct(x.threshold)})`}${VERDICT[x.verdict] ? ` ${VERDICT[x.verdict]}` : ''}`);
}

function designNodes(o, design) {
  if (!o?.design?.enabled) return [node('design/off', 'Design first is off in this project', { icon: 'circle-slash', tooltip: 'Projects set up with design first show their requirements, screens, architecture, data model, API and deployment design here.' })];
  if (!design || design.error) return [node('design/wait', design?.error ? 'The design cannot be read' : 'Reading the design…', { icon: design?.error ? 'error' : 'loading~spin', tooltip: design?.error ? String(design.error) : '' })];
  const L = designLabels(design); const trace = design.trace ?? {}; const cov = design.coverage ?? {};
  const shots = new Map(list(design.visualTests).filter((x) => idOk(SCREEN)(x?.screen)).map((x) => [x.screen, x]));
  const files = (v) => list(v?.files).filter((f) => typeof f?.path === 'string');
  const fileNode = (id, v, f, extra = {}) => node(`design/${id}/file/${f.path}`, f.path, { icon: fileIcon(f), description: f.type === 'mermaid' ? 'diagram' : '', command: openNode(id, v.v, f.path), tooltip: f.type === 'mermaid' ? `Open ${f.path} of version ${v.v}, drawn by DevPilot's simple built-in renderer (flowchart, sequence and ER diagrams), or shown as its source when it cannot be drawn` : `Open ${f.path} of version ${v.v} in a sandboxed preview`, ...extra });
  // Every version of an artifact with what changed since the one before, and the findings of its design review.
  const history = (key, id) => {
    const a = list(design.artifacts).find((x) => x?.id === id); if (!a) return [];
    const vs = list(a.versions).filter((x) => Number.isInteger(x?.v)).slice(-20).reverse().map((x) => node(`design/${key}/version/${x.v}`, `v${x.v}`, { icon: x.v === a.current ? 'circle-filled' : 'circle-outline', description: `${statusWords(x.status)}${x.v === a.current ? ' · current' : ''}${staleText(x) ? ' · stale' : ''}`,
      tooltip: [changeText(x), staleText(x), clip(x.summary, 500)].filter(Boolean).join('\n'), command: list(x.files).some((f) => typeof f?.path === 'string') ? openNode(id, x.v, list(x.files).find((f) => typeof f?.path === 'string').path) : undefined }));
    const r = a.review && typeof a.review === 'object' ? a.review : null;
    const found = r ? list(r.findings).slice(0, 30).map((f, i) => node(`design/${key}/finding/${i}`, clip(f?.title, 120), { icon: ['critical', 'high'].includes(f?.severity) ? 'error' : f?.severity === 'medium' ? 'warning' : 'info', description: clip(f?.severity, 20), tooltip: [`Expected: ${clip(f?.expected, 600)}`, `Found: ${clip(f?.actual, 600)}`, f?.correction ? `Correction: ${clip(f.correction, 600)}` : ''].filter(Boolean).join('\n') })) : [];
    return [node(`design/${key}/versions`, `Versions (${vs.length})`, { icon: 'versions', children: vs.length ? vs : [node(`design/${key}/versions/none`, 'No version yet', { icon: 'circle-slash' })] }),
      ...(r ? [node(`design/${key}/review`, clip(r.title, 80) || 'Design review', { icon: 'eye', description: r.at ? `${list(r.findings).length} finding(s) · ${statusWords(r.verdict)}` : 'not reviewed yet', tooltip: `${Number(r.rounds) || 0} round(s). The findings of the latest round.${list(r.remarks).length ? `\nRemarks passed on: ${list(r.remarks).map((x) => clip(x, 200)).join('; ')}` : ''}`, children: found.length ? found : [node(`design/${key}/review/none`, r.at ? 'No findings in the latest round' : 'Not reviewed yet', { icon: 'pass' })] })] : [])];
  };
  const group = (key, title, id, icon, children, empty) => {
    const v = currentOf(design, id);
    return node(`design/${key}`, title, { icon, description: versionText(v), expanded: key !== 'system', contextValue: v ? 'artifact' : undefined, artifact: v ? { id, v: v.v } : undefined,
      tooltip: v ? [`Version ${v.v}, ${statusWords(v.status)}${v.status === 'awaiting-approval' && v.approval ? `. Approve by typing "approve ${clip(v.approval, 20)}" in Claude Code` : v.approval ? `, approval ${clip(v.approval, 20)}` : ''}`, staleText(v)].filter(Boolean).join('\n') : 'Not designed yet',
      children: children.length ? children : [node(`design/${key}/empty`, empty, { icon: 'circle-slash' })] });
  };
  const out = [];
  const c = (k, n) => (cov[k] ? `${cov[k].planned ?? 0} of ${cov[k].total ?? 0} ${n} planned, ${cov[k].verified ?? 0} verified` : '');
  if (cov.screens || cov.entities || cov.endpoints) out.push(node('design/coverage', `Coverage: ${[c('screens', 'screens'), c('entities', 'entities'), c('endpoints', 'endpoints')].filter(Boolean).join(' · ')}`, { icon: 'checklist', tooltip: 'Screens, entities and endpoints of the current design that tasks of the plan build, and of those, how many are verified.' }));

  const prd = currentOf(design, 'requirements'); const coveredBy = new Map();
  for (const [s, x] of L.screens) for (const r of x.requirements) coveredBy.set(r, [...(coveredBy.get(r) ?? []), s]);
  out.push(group('requirements', 'Requirements (PRD)', 'requirements', 'book', prd ? [...files(prd).map((f) => fileNode('requirements', prd, f)), ...list(prd.requirements).filter(idOk(REQ)).map((r) => node(`design/req/${r}`, r, { icon: 'circle-small-filled', description: coveredBy.has(r) ? `screens ${coveredBy.get(r).join(', ')}` : '' })), ...history('requirements', 'requirements')] : [], 'No PRD stored yet'));

  const ui = currentOf(design, 'ui-design'); const proto = files(ui).find((f) => f.type === 'html');
  const screens = list(ui?.ids?.screens).filter(idOk(SCREEN)).map((s) => {
    const x = L.screens.get(s); const t = taskList(trace, 'screens', s); const shot = shots.get(s); const vis = visualTexts(design, s);
    return node(`design/screen/${s}`, `${s}${x?.title ? ` ${x.title}` : ''}`, { icon: 'device-desktop', description: [x?.requirements.join(', '), t.join(', ') || 'no task yet', vis.join(', ')].filter(Boolean).join(' · '),
      tooltip: [x?.route ? `Route ${x.route}` : '', x?.requirements.length ? `Requirements: ${x.requirements.join(', ')}` : '', `Tasks: ${t.join(', ') || 'none yet'}`, vis.length ? `Latest visual check: ${vis.join('; ')}` : shot ? `Latest visual test: ${clip(shot.path, 200)} (version ${shot.v})` : 'No visual test yet'].filter(Boolean).join('\n'),
      command: proto ? openNode('ui-design', ui.v, proto.path, s) : undefined });
  });
  out.push(group('ui', 'UI/UX Designs', 'ui-design', 'device-desktop', ui ? [...(proto ? [fileNode('ui-design', ui, proto, { label: 'Prototype', description: proto.path })] : []), ...screens, ...history('ui', 'ui-design')] : [], 'No screens designed yet'));

  const sys = ui ? [...files(ui).filter((f) => f.path === 'tokens.json' || f.path === 'components.json').map((f) => fileNode('ui-design', ui, f)), ...list(ui.ids?.components).filter(idOk(COMPONENT)).map((k) => { const x = L.components.get(k); const t = taskList(trace, 'components', k); return node(`design/component/${k}`, `${k}${x?.name ? ` ${x.name}` : ''}`, { icon: 'symbol-class', description: [x?.variants.join(', '), t.join(', ')].filter(Boolean).join(' · ') }); })] : [];
  out.push(group('system', 'Design System', 'ui-design', 'symbol-color', sys, 'No tokens or components yet'));

  const arch = currentOf(design, 'architecture');
  const archNodes = arch ? [...files(arch).filter((f) => !/^adr\//.test(f.path)).map((f) => fileNode('architecture', arch, f)), ...files(arch).filter((f) => /^adr\/ADR-\d+\.md$/.test(f.path)).map((f) => { const id = f.path.slice(4, -3); return fileNode('architecture', arch, f, { label: id, icon: 'law', description: taskList(trace, 'architecture', id).join(', ') }); }).filter((n) => ADR.test(n.label))] : [];
  out.push(group('architecture', 'Architecture', 'architecture', 'type-hierarchy', arch ? [...archNodes, ...history('architecture', 'architecture')] : [], 'No architecture stored yet'));

  const dm = currentOf(design, 'data');
  const dataNodes = dm ? [...list(dm.ids?.entities).filter(idOk(ENTITY)).map((e) => { const x = L.entities.get(e); return node(`design/entity/${e}`, `${e}${x?.name ? ` ${x.name}` : ''}`, { icon: 'symbol-structure', description: taskList(trace, 'entities', e).join(', ') || 'no task yet', tooltip: x ? `${x.fields} fields` : '' }); }),
    ...list(dm.ids?.dtos).filter(idOk(DTO)).map((e) => { const x = L.dtos.get(e); return node(`design/dto/${e}`, `${e}${x?.name ? ` ${x.name}` : ''}`, { icon: 'symbol-interface', description: taskList(trace, 'dtos', e).join(', ') }); }),
    ...files(dm).filter((f) => f.path !== 'models.json').map((f) => fileNode('data', dm, f, /^er\./.test(f.path) ? { label: `ER diagram (${f.path})` } : {})), ...files(dm).filter((f) => f.path === 'models.json').map((f) => fileNode('data', dm, f))] : [];
  out.push(group('data', 'Data Model', 'data', 'database', dm ? [...dataNodes, ...history('data', 'data')] : [], 'No data model stored yet'));

  const api = currentOf(design, 'api');
  const apiNodes = api ? [...list(api.ids?.endpoints).filter(idOk(ENDPOINT)).map((e) => { const x = L.endpoints.get(e); return node(`design/endpoint/${e}`, `${e}${x ? ` ${x.method} ${x.path}` : ''}`, { icon: 'symbol-method', description: taskList(trace, 'endpoints', e).join(', ') || 'no task yet', tooltip: x ? [x.summary, `Auth: ${x.auth}`].filter(Boolean).join('\n') : '' }); }), ...files(api).map((f) => fileNode('api', api, f))] : [];
  out.push(group('api', 'API', 'api', 'plug', api ? [...apiNodes, ...history('api', 'api')] : [], 'No API contract stored yet'));

  const dep = currentOf(design, 'deployment');
  out.push(group('deployment', 'Deployment', 'deployment', 'rocket', dep ? [...files(dep).map((f) => fileNode('deployment', dep, f)), ...history('deployment', 'deployment')] : [], 'No deployment design stored yet'));
  return out;
}

/** What changed in a version since the one before, as /api/design gives it: files, and the IDs of its JSON files. */
function changeText(v) {
  const c = v?.changes; if (!c || typeof c !== 'object') return v?.v === 1 ? 'The first version.' : '';
  const part = (name, x) => (Number.isInteger(x?.count) && x.count ? `${name} ${list(x.list).map((y) => clip(y, 120)).filter(Boolean).join(', ')}${x.count > list(x.list).length ? ` and ${x.count - list(x.list).length} more` : ''}` : '');
  const three = (o) => [part('added', o?.added), part('removed', o?.removed), part('changed', o?.changed)].filter(Boolean).join('; ');
  const ids = c.ids ? (three(c.ids) || 'none changed') : c.compared === false ? 'not compared: a file is not as it was recorded' : '';
  return `Since v${Number(c.from)}: files ${three(c.files) || 'unchanged'}${ids ? `. IDs ${ids}` : ''}.`;
}

// ---- Approvals, plan, testing, graph and impact, security, team, policies and deployment readiness ----
// `v` is the status service's /api/views answer: null while it is read, or from a service too old to give it. Each section
// shows what is there and says so when nothing is. None of them approves anything: an approval is copied for the user to
// send in Claude Code, and every other command only shows or asks.

/** The approval kinds that count only when the user types the answer. The service's own list wins when it gives one. */
const TYPED_KINDS = ['scope', 'design', 'deployment', 'policy-change', 'accept-security-risk', 'migration', 'breaking-api-change', 'extension', 'accept-stage-findings', 'isolation', 'protected-branch', 'gate-removal', 'release-restriction', 'branch-adoption', 'delivery-config'];
/** How the help text names each typed-only kind. A kind it does not know is shown by its name. */
const KIND_WORDS = { scope: 'the scope', design: 'designs', deployment: 'deployments', 'policy-change': 'weaker policies', 'accept-security-risk': 'accepted security risks', migration: 'destructive migrations, migration history changes and runs outside development', 'breaking-api-change': 'breaking API changes', extension: 'extensions', 'accept-stage-findings': 'accepted review findings of planning stages', isolation: 'task worktrees for parallel agents', 'protected-branch': 'commits and pushes on a protected branch', 'gate-removal': 'removals of gates', 'release-restriction': 'releases of restrictions you set', 'branch-adoption': 'adoptions of the checked-out branch', 'delivery-config': 'the delivery configuration' };
const kindWords = (k) => (Object.hasOwn(KIND_WORDS, k) ? KIND_WORDS[k] : words(k).replaceAll('-', ' '));
/** "a, b and c" */
const joinWords = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const wait = (id, what) => [node(`${id}/wait`, `Reading ${what}…`, { icon: 'loading~spin', tooltip: 'The status service has not answered yet, or is too old to show this.' })];
const broken = (id, what, x) => [node(`${id}/error`, `${what} cannot be read`, { icon: 'error', tooltip: clip(x?.error, 300) })];

/** Pending approvals, with the ones that only a typed answer can give marked. Clicking copies the text; nothing is sent. */
function approvalNodes(o, _design, v) {
  const typed = new Set(Array.isArray(v?.typedOnly) ? v.typedOnly.filter((x) => typeof x === 'string') : TYPED_KINDS);
  const asks = list(o?.approvals).filter((a) => typeof a?.id === 'string').map((a) => {
    const only = typed.has(a.kind);
    return node(`approvals/${a.id}`, `${clip(a.id, 20)} ${clip(a.title)}`, { description: `${words(a.kind) || 'question'}${only ? ' · typed answer only' : ''}`, icon: only ? 'shield' : 'bell-dot', contextValue: 'approval', command: { id: 'devpilot.copyApproval', args: [a.id] },
      tooltip: [...list(a.details).slice(0, 12).map((x) => clip(x, 300)), ...(noteOf(a) ? [noteOf(a).trim()] : []), only ? `Only an answer you type in Claude Code counts: "approve ${clip(a.id, 20)}". A dialog or an agent cannot give it.` : `Answer in Claude Code: "approve ${clip(a.id, 20)}" or "reject ${clip(a.id, 20)}".`, 'Click to copy the text. The extension never sends an answer.'].join('\n') });
  });
  const n = asks.filter((x) => x.icon === 'shield').length;
  return [section('approvals/pending', `Waiting for your answer (${asks.length})`, asks, 'bell', 'Nothing waits for an approval'), ...(n ? [node('approvals/typed', `${plural(n, 'approval')} need a typed answer`, { icon: 'shield', tooltip: `Approvals of ${joinWords([...typed].map((k) => clip(kindWords(k), 80)))} count only when you type the answer yourself.` })] : []), ...decisionNodes(o)];
}

/**
 * The decisions, by the ID they are answered with (A-n), with their state, answer and who decided. The earlier ID (the D-n of
 * versions up to 0.2.3) is in the tooltip, and superseded decisions are folded into one collapsed node. Nothing is answered
 * here: a pending one copies the text to type, like an approval. No decisions, no section.
 */
function decisionNodes(o) {
  const all = list(o?.decisions).filter((q) => typeof q?.id === 'string');
  if (!all.length) return [];
  const one = (q) => { const id = clip(q.id, 20); const pending = q.state === 'pending';
    return node(`decisions/${id}`, `${id} ${clip(q.question)}`, { description: [words(q.state), pending ? `type: approve ${id}` : clip(q.answer, 60)].filter(Boolean).join(' · '), icon: { active: 'pass', pending: 'bell-dot', rejected: 'close', superseded: 'history' }[q.state] ?? 'question',
      tooltip: [clip(q.question, 300), pending ? `Recommended: ${clip(q.recommended, 200)}` : `Answer: ${clip(q.answer, 200) || 'none'}`, q.provenance?.text ? `${pending ? 'Asked' : 'Decided'}: ${clip(q.provenance.text, 200)}` : '', list(q.aliases).length ? `Earlier ID: ${list(q.aliases).map((x) => clip(x, 20)).join(', ')}` : '', q.supersedes ? `Replaces ${clip(q.supersedes, 20)}` : '', q.supersededBy ? `Replaced by ${clip(q.supersededBy, 20)}` : '', pending ? `Answer in Claude Code: "approve ${id}" or "approve ${id} <your own answer>". Click to copy it.` : q.state === 'active' ? `To change it: devpilot decision add --supersedes ${id}` : ''].filter(Boolean).join('\n'),
      ...(pending ? { command: { id: 'devpilot.copyApproval', args: [q.id] }, contextValue: 'approval' } : {}) });
  };
  const live = all.filter((q) => q.state !== 'superseded').map(one); const old = all.filter((q) => q.state === 'superseded').map(one);
  return [section('decisions', `Decisions (${live.length})`, [...live, ...(old.length ? [node('decisions/superseded', `Superseded (${old.length})`, { icon: 'history', children: old, expanded: false })] : [])], 'law', 'No decisions')];
}

/** The implementation plan: planning stages, then the tasks by workstream, then progress by phase. */
function planNodes(o) {
  const stageIcon = (st) => ({ done: 'pass', skipped: 'debug-step-over', running: 'sync', blocked: 'error', pending: 'circle-large-outline' }[st] ?? 'circle-large-outline');
  // A stage's review status (stages[].review) is shown beside its own status when it is not clean, so a review whose
  // findings were carried forward or accepted as a risk does not look merely "done".
  const reviewed = (x) => (typeof x.review === 'string' && x.review && x.review !== 'clean' ? `review: ${statusWords(clip(x.review, 40))}` : '');
  const stages = list(o?.stages).filter((x) => typeof x?.id === 'string').map((x) => node(`plan/stage/${x.id}`, clip(x.title) || x.id, { description: [statusWords(x.status), reviewed(x)].filter(Boolean).join(' · '), icon: stageIcon(x.status) }));
  const groups = new Map(); for (const t of list(o?.tasks).filter((x) => typeof x?.id === 'string')) { const k = clip(t.workstream, 60) || 'default'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
  const ws = [...groups].map(([k, ts]) => node(`plan/ws/${k}`, k, { icon: 'symbol-namespace', description: `${ts.filter((t) => ['verified', 'completed'].includes(t.group)).length} of ${ts.length} done`,
    children: ts.map((t) => node(`plan/task/${t.id}`, `${clip(t.id, 20)} ${clip(t.title)}`, { description: clip(t.status, 60), icon: taskIcon(t.group), command: { id: 'devpilot.showDetails', args: [t.id] } })) }));
  const phases = list(o?.phases?.phases).filter((x) => x?.applies).map((x) => node(`plan/phase/${clip(x.phase, 40)}`, clip(x.phase, 60), { description: `${Number(x.done) || 0} of ${Number(x.applies) || 0} (${Number(x.percent) || 0} %)`, icon: 'milestone' }));
  return [section('plan/stages', `Planning stages (${stages.length})`, stages, 'list-ordered', 'No planning stage'), section('plan/workstreams', `Tasks by workstream (${ws.length})`, ws, 'tasklist', 'There is no plan yet'), ...(phases.length ? [section('plan/phases', 'Progress by phase', phases, 'milestone', '')] : [])];
}

const seconds = (ms) => (Number.isFinite(ms) && ms >= 0 ? (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`) : '');
/** One check's latest result in a line: state, counts, a pass on a retry, the failure class, attempts and the time all attempts took. */
function testText(e) {
  const state = e.outcome === 'passed-on-retry' && e.state === 'PASSED' ? 'passed on a retry' : words(e.state);
  const cls = typeof e.failureClass === 'string' && e.failureClass && !(e.failureClass === 'flaky' && e.state === 'FLAKY') ? `${clip(e.failureClass, 40).replaceAll('-', ' ')} failure` : '';
  const n = Number.isInteger(e.attempts) && e.attempts > 1 ? `${e.attempts} attempts` : '';
  return [state, e.counts ? `${Number(e.counts.passed) || 0} passed, ${Number(e.counts.failed) || 0} failed` : '', e.flaky && e.state !== 'FLAKY' ? 'flaky' : '', cls, n, seconds(e.elapsedMs)].filter(Boolean).join(' · ');
}

/** Test results: checks run and reused, failing checks, pending regression checks, the latest result of each check and CI failures by class. */
function testingNodes(o, _design, v) {
  const m = o?.metrics ?? {}; const ts = o?.tests ?? {};
  // A pass on a retry is not shown as a plain pass, and a flaky result never as a pass at all.
  const stateIcon = (e) => (e.outcome === 'passed-on-retry' && e.state === 'PASSED' ? 'debug-restart' : { PASSED: 'pass', VALID_REUSED: 'pass', FAILED: 'error', FLAKY: 'warning', REQUIRES_RETEST: 'history', INVALIDATED: 'discard' }[e.state] ?? 'circle-large-outline');
  const failing = list(ts.failing).map((u) => node(`testing/failing/${clip(u, 80)}`, clip(u, 80), { icon: 'error' }));
  const pending = [...list(ts.retest).map((x) => `re-test of ${clip(x, 40)}`), ...list(ts.rerun).map((x) => `${clip(x, 80)} again`)].map((x, i) => node(`testing/pending/${i}`, x, { icon: 'history' }));
  const results = list(v?.tests).filter((e) => typeof e?.unit === 'string').map((e) => node(`testing/unit/${e.unit}`, clip(e.unit, 80), { icon: stateIcon(e),
    description: testText(e),
    tooltip: [clip(e.failureReason, 300) ? `Why: ${clip(e.failureReason, 300)}` : '', e.item ? `Task ${clip(e.item, 40)}` : '', e.at ? `Ended ${time(e.at)}` : ''].filter(Boolean).join('\n') }));
  const ci = list(o?.ci?.failures).map((x, i) => node(`testing/ci/${clip(x.id, 40) || i}`, `${clip(x.job, 80)}${x.test ? ` (${clip(x.test, 80)})` : ''}`, { icon: ['resolved', 'closed'].includes(x.status) ? 'pass' : 'error', description: `${words(x.class) || 'unclassified'} · ${statusWords(x.status)}`, tooltip: [x.reason ? `Why: ${clip(x.reason, 300)}` : '', x.task ? `Corrective task ${clip(x.task, 40)}` : '', `${Number(x.runs) || 0} run(s) on ${Number(x.commits) || 0} commit(s)`].filter(Boolean).join('\n') }));
  return [node('testing/summary', `${m.tests?.executed ?? 0} checks run · ${m.tests?.reused ?? 0} reused · ${m.tests?.avoided ?? 0} not needed`, { icon: 'beaker', tooltip: `${ts.invalidated ?? 0} result(s) invalidated by changes` }),
    section('testing/failing', `Failing (${failing.length})`, failing, 'error', 'No failing check'), section('testing/pending', `Regression checks pending (${pending.length})`, pending, 'history', 'None pending'),
    ...(v ? [section('testing/results', `Latest result of each check (${results.length})`, results, 'checklist', 'No check has run yet')] : wait('testing/results', 'the latest results')),
    section('testing/ci', `CI failures (${ci.length})`, ci, 'error', 'None recorded')];
}

/** The dependency graph in numbers, its gaps and possible conflicts, and the impact of design revisions. Impact of one ID asks for it. */
function graphNodes(_o, _design, v) {
  if (!v) return wait('graph', 'the dependency graph'); const g = v.graph;
  const ask = node('impact/ask', 'Show the impact of an ID or file…', { icon: 'search', command: { id: 'devpilot.showImpact', args: [] }, tooltip: 'Runs "devpilot impact" for an ID or a project file you type, and shows the answer in the DevPilot output. It may refresh the project knowledge, and for a requirement it records the assessment in the journal; it changes no plan, task or approval.' });
  if (!g) return [node('graph/none', 'No dependency graph yet', { icon: 'circle-slash', tooltip: 'The graph is built from the plan, the design and the knowledge of the project.' }), ask];
  if (g.error) return [...broken('graph', 'The dependency graph', g), ask];
  const counts = (key, o) => Object.entries(o && typeof o === 'object' ? o : {}).sort((a, b) => b[1] - a[1]).map(([k, n]) => node(`graph/${key}/${clip(k, 40)}`, clip(k, 40), { description: String(Number(n) || 0) }));
  const k = g.knowledge;
  const recheck = list(g.recheck).map((r, i) => node(`impact/recheck/${i}`, `Design revision of ${clip(r.gate, 40)}`, { icon: 'warning', description: `${list(r.tasks).length} task(s) to re-check`, tooltip: `Approvals given for the earlier version: ${list(r.approvals).join(', ') || 'none'}`,
    children: list(r.tasks).map((t) => node(`impact/recheck/${i}/${clip(t.id, 40)}`, clip(t.id, 40), { icon: 'debug-restart', tooltip: clip(t.reason, 300), command: { id: 'devpilot.showDetails', args: [t.id] } })) }));
  const conflicts = list(g.conflicts).map((c, i) => node(`impact/conflict/${i}`, list(c.tasks).map((x) => clip(x, 40)).join(' and '), { icon: 'git-compare', description: clip(c.shared, 120), tooltip: 'Unfinished tasks that each name the same design element and do not wait for each other. DevPilot runs them one after the other.' }));
  return [section('graph/nodes', 'Elements', counts('nodes', g.summary?.nodes), 'type-hierarchy', 'None yet'), { ...section('graph/edges', 'Links', counts('edges', g.summary?.edges), 'references', 'None yet'), expanded: false },
    ...(list(g.incomplete).length ? [node('graph/incomplete', 'The graph is incomplete', { icon: 'warning', tooltip: list(g.incomplete).join('\n'), description: 'impact is widened' })] : []),
    k ? node('graph/knowledge', `Knowledge version ${Number(k.version) || 0}: ${Number(k.facts) || 0} facts`, { icon: k.missing || k.damaged ? 'warning' : 'book', description: k.missing ? 'not built yet' : k.damaged ? 'damaged' : Number(k.stale) ? `${Number(k.stale)} stale` : '', tooltip: k.damaged ? clip(k.damaged, 200) : list(k.outdated).length ? `Inputs changed since for: ${list(k.outdated).join(', ')}` : '' }) : node('graph/knowledge', 'No knowledge yet', { icon: 'circle-slash' }),
    section('impact/recheck', `Impact of design revisions (${recheck.length})`, recheck, 'warning', 'Nothing to re-check'), section('impact/conflicts', `Possible conflicts (${conflicts.length})`, conflicts, 'git-compare', 'None between unfinished tasks'), ask];
}

// An ID or a relative project path. Never an option: it cannot start with "-", and it has no spaces or "..". A Windows path
// as "Copy Relative Path" gives it (src\app.js) is turned into the project path the plugin knows (src/app.js) first.
const IMPACT_RE = /^(?![-./])(?!.*\.\.)[\w.\-/]{1,200}$/;
/** What "Show the impact" runs "devpilot impact" for, or null when the text is not one ID or relative project path. */
function impactTarget(input) { const t = String(input ?? '').trim().replaceAll('\\', '/'); return IMPACT_RE.test(t) ? t : null; }

const SEVERITY_ICON = { critical: 'error', high: 'error', medium: 'warning', low: 'info' };
/** Open and accepted security findings, worst first, and the last scan of each kind. Accepting a risk is a typed answer. */
function securityNodes(_o, _design, v) {
  if (!v) return wait('security', 'the security findings'); const s = v.security; if (!s) return [node('security/none', 'No security data', { icon: 'circle-slash' })]; if (s.error) return broken('security', 'The security findings', s);
  const c = s.counts ?? {};
  const found = list(s.findings).filter((f) => typeof f?.id === 'string').map((f) => node(`security/finding/${f.id}`, `${clip(f.id, 40)} ${clip(f.title)}`, { icon: SEVERITY_ICON[f.severity] ?? 'warning',
    description: `${clip(f.severity, 20)} · ${f.status === 'accepted' ? `accepted until ${clip(f.until, 10)}` : f.status === 'fix-review' ? 'waiting for a re-review' : statusWords(f.status)}${f.above ? ' · above the policy limit, holds delivery' : ''}`,
    tooltip: [f.status === 'fix-review' ? `The scan no longer reports it. It closes after ${clip(f.task, 40) || 'its fix task'} has an independent re-review and a regression test, and holds delivery until then.` : '', f.remediation ? `Remedy: ${clip(f.remediation, 300)}` : '', f.status === 'accepted' ? `Accepted by you in ${clip(f.approval, 20)}.` : 'A risk is accepted only by your typed answer in Claude Code.'].filter(Boolean).join('\n') }));
  const scans = list(s.scans).map((x) => node(`security/scan/${clip(x.kind, 30)}`, clip(x.kind, 30), { icon: !x.at ? 'circle-slash' : x.complete ? 'pass' : 'warning', description: x.at ? `${time(x.at)} · ${Number(x.findings) || 0} finding(s)${x.complete ? '' : ' · incomplete'}` : 'never run', tooltip: clip(x.summary, 300) }));
  // The pass icon only when nothing found holds delivery. A service too old to count it gives no "blocking": then any open
  // finding, or one waiting for its re-review, is taken to hold it.
  const holding = Number.isInteger(s.blocking) ? s.blocking : (Number(c.open) || 0) + (Number(c.review) || 0);
  const scansDue = list(s.requiredScans).filter((x) => typeof x?.kind === 'string').map((x) => `${clip(x.kind, 30)} ${x.missing ? 'never run' : 'incomplete'}`);
  return [node('security/counts', `${c.open ?? 0} open · ${c.review ?? 0} waiting for a re-review · ${c.accepted ?? 0} accepted · ${c.fixed ?? 0} fixed`, { icon: holding ? 'shield' : scansDue.length ? 'warning' : 'pass',
    description: holding ? `${plural(holding, 'finding')} ${holding === 1 ? 'holds' : 'hold'} delivery` : scansDue.length ? 'required scans due' : '',
    tooltip: [`Findings above ${clip(s.limit, 20)} hold delivery under the policy, also while they wait for their re-review, unless you accepted the risk.`, scansDue.length ? `Required scans that hold delivery: ${scansDue.join(', ')}.` : '', 'The full gate: devpilot security.'].filter(Boolean).join('\n') }),
    section('security/findings', `Findings (${found.length})`, found, 'shield', 'No open or accepted findings'), { ...section('security/scans', 'Scans', scans, 'search', 'No scan recorded'), expanded: false }];
}

/** The team board as the last synchronization saw it. Empty when team coordination is off. */
function teamNodes(_o, _design, v) {
  if (!v) return wait('team', 'the team'); const t = v.team;
  if (!t) return [node('team/off', 'Team coordination is off', { icon: 'circle-slash', tooltip: 'Several developers share one plan through a Git branch when "team" is turned on in the settings.' })];
  if (t.error && !t.synced) return [node('team/error', 'The team branch cannot be read', { icon: 'error', tooltip: clip(t.error, 300) })];
  const members = list(t.members).map((m) => node(`team/member/${clip(m.developer, 40)}`, clip(m.developer, 40), { icon: m.active ? 'person' : 'circle-outline', description: m.active ? `${Number(m.workers) || 0} worker(s) · ${list(m.items).length} task(s)` : 'not active', tooltip: list(m.items).join(', ') }));
  return [node('team/me', `You: ${clip(t.developer, 40) || 'not named'}`, { icon: 'account', description: t.synced ? `synchronized ${time(t.synced)}` : 'not synchronized yet', tooltip: t.error ? clip(t.error, 300) : '' }),
    section('team/members', `Developers (${members.length})`, members, 'organization', 'No one on the team branch yet'),
    ...(list(t.conflicts).length ? [node('team/conflicts', `Held elsewhere: ${list(t.conflicts).map((x) => clip(x, 40)).join(', ')}`, { icon: 'warning' })] : []), ...(list(t.handedToMe).length ? [node('team/handed', `Handed to you: ${list(t.handedToMe).map((x) => clip(x, 40)).join(', ')}`, { icon: 'arrow-right' })] : [])];
}

/** The policies that apply, the security gate they set, and their violations. */
function policyNodes(_o, _design, v) {
  if (!v) return wait('policy', 'the policies'); const p = v.policies; if (!p) return [node('policy/none', 'No policy data', { icon: 'circle-slash' })]; if (p.error) return broken('policy', 'The policies', p);
  const st = p.settings ?? {};
  const violations = list(p.violations).map((x, i) => node(`policy/violation/${i}`, clip(x.message, 160), { icon: 'error', description: clip(x.code, 60), tooltip: clip(x.message, 400) }));
  const more = Number.isInteger(p.more) && p.more > 0 ? p.more : 0; if (more) violations.push(node('policy/violation/more', `${more} more: devpilot policy check`, { icon: 'error' }));
  return [node('policy/org', p.organization ? `Organization policy: ${clip(p.organization.file, 120)}` : 'No organization policy', { icon: p.organization ? (p.organization.readable ? 'law' : 'error') : 'circle-slash', description: p.organization ? (p.organization.readable ? clip(p.organization.revision, 40) : 'cannot be used') : '' }),
    node('policy/project', p.project ? 'Project policy in the settings' : 'No project policy', { icon: p.project ? 'law' : 'circle-slash', description: p.project ? clip(p.project.revision, 40) : '' }),
    node('policy/gate', `Security gate: above ${clip(st.maxAllowedSeverity, 20) || '?'} holds delivery`, { icon: 'shield', tooltip: `Risk acceptance: ${st.allowRiskAcceptance ? `allowed for at most ${Number(st.maxAcceptanceDays) || 0} day(s), by you only` : 'not allowed'}. Required scans: ${list(st.scans).join(', ') || 'none'}.` }),
    { ...section('policy/violations', `Violations (${violations.length - (more ? 1 : 0) + more})`, violations, 'error', 'No violations'), tooltip: `The violations that hold delivery, as "devpilot policy check" counts them.${p.checkedAt ? ` Project files checked ${time(p.checkedAt)}.` : ''}` },
    node('policy/recorded', p.recorded ? `Recorded ${time(p.recorded.at)}` : 'Not recorded in the journal yet', { icon: p.recorded && !p.recorded.current ? 'warning' : 'history', description: p.recorded ? (p.recorded.current ? (p.recorded.approval ? `approved by you in ${clip(p.recorded.approval, 20)}` : '') : 'differs from the policy now') : '' })];
}

/** Deployment readiness from recorded evidence only: the state reached and each state's evidence. Nothing here deploys. */
function readinessNodes(o) {
  const r = o?.readiness; if (!r) return [node('readiness/none', 'No readiness record yet', { icon: 'circle-slash', tooltip: 'Readiness is counted from recorded evidence once there is a plan.' })];
  const states = list(r.states).map((x, i) => node(`readiness/state/${clip(x.id, 40) || i}`, clip(x.title, 80), { icon: x.status === 'reached' ? 'pass' : x.status === 'unknown' ? 'question' : 'circle-large-outline', description: statusWords(x.status), tooltip: [...list(x.evidence).map((e) => clip(e, 300)), x.reason ? clip(x.reason, 300) : ''].filter(Boolean).join('\n') }));
  return [node('readiness/current', `Reached: ${clip(r.currentTitle, 80) || 'no state yet'}`, { icon: 'rocket', tooltip: clip(r.note, 300) || 'Counted from recorded evidence only. CI passing never means a deployment.' }), section('readiness/states', 'States', states, 'checklist', 'No states'),
    ...list(r.warnings).map((w, i) => node(`readiness/warning/${i}`, clip(w, 160), { icon: 'warning' }))];
}

module.exports = { statusOf, overviewNodes, workNodes, attentionNodes, deliveryNodes, capabilityNodes, designNodes, decisionNodes, designLabels, currentOf, plural, changeText, approvalNodes, planNodes, testingNodes, graphNodes, securityNodes, teamNodes, policyNodes, readinessNodes, impactTarget, TYPED_KINDS };
