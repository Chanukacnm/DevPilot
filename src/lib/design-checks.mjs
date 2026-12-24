// Static checks of design content: the sections of a PRD, the design system and prototype, and the deployment design.
// They only read files. Each report says what passed, what is missing and what reading cannot show, so nothing is claimed
// that was not looked at. By default the problems go to the review stage; with design.checks "enforce" they send the
// work back to its agent.
import { loadSchema, validate } from './schema.mjs';

const NOT_APPLICABLE = /^not applicable\b[\s:;,.()-]*(.*)$/i;

/** The sections a full PRD has, each recognised by words in its heading. */
export const PRD_SECTIONS = [
  ['objectives', 'Objectives', /objective|goal|purpose/],
  ['roles', 'Users and roles', /\broles?\b|personas?|\bactors?\b|\busers\b/],
  ['functional', 'Functional requirements', /(?<!non[- ]?)functional/],
  ['non-functional', 'Non-functional requirements', /non[- ]?functional|quality attributes?/],
  ['user-stories', 'User stories', /stor(?:y|ies)/],
  ['business-rules', 'Business rules', /\brules?\b/],
  ['acceptance', 'Acceptance criteria', /acceptance/],
  ['security', 'Security and privacy', /security|privacy/],
  ['data', 'Data', /\bdata\b/],
  ['integrations', 'Integrations', /integrations?|external systems?/],
  ['constraints', 'Constraints', /constraints?/],
  ['assumptions', 'Assumptions', /assumptions?/],
  ['open-decisions', 'Open decisions', /decisions?|open questions?/],
  ['exclusions', 'Exclusions', /exclusions?|excluded|out of scope|non-goals?|not included/],
];
/** An existing project may write the PRD as an amendment: what changes and what it affects. */
export const AMENDMENT_SECTIONS = [
  ['objectives', 'Objective of the change', /objective|goal|purpose|\bwhy\b/],
  ['changes', 'Changes', /chang|amend|added|modified|removed/],
  ['impact', 'Impact on what exists', /impact|affect/],
  ['acceptance', 'Acceptance criteria', /acceptance/],
  ['security', 'Security and privacy', /security|privacy/],
  ['open-decisions', 'Open decisions', /decisions?|open questions?/],
  ['exclusions', 'Exclusions', /exclusions?|excluded|out of scope|non-goals?|not included/],
];

/** Markdown headings with their level and the text up to the next heading of the same or a higher level. */
export function sections(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n'); const heads = []; let fence = false;
  lines.forEach((l, i) => { if (/^ {0,3}(?:```|~~~)/.test(l)) fence = !fence; const m = fence ? null : /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(l); if (m) heads.push({ level: m[1].length, title: m[2].replace(/[ \t]#+[ \t]*$/, '').trim(), line: i }); });
  return heads.map((h, k) => { const end = heads.slice(k + 1).find((x) => x.level <= h.level)?.line ?? lines.length; return { ...h, body: lines.slice(h.line + 1, end).join('\n').trim() }; });
}

/**
 * Which PRD sections are missing, empty, or marked "Not applicable" without a reason. An existing project may use the
 * amendment form, recognised by "amendment" in the first heading. The document title (a first level-1 heading) is not a section.
 */
export function prdReport(text, { existing = false } = {}) {
  const all = sections(text); const title = all[0]?.level === 1 && all.length > 1 ? all[0] : null; const list = all.filter((h) => h !== title);
  const amendment = existing && /amendment/i.test(title?.title ?? all[0]?.title ?? '');
  const wanted = amendment ? AMENDMENT_SECTIONS : PRD_SECTIONS; const problems = []; const passed = [];
  for (const [, label, re] of wanted) {
    const found = list.filter((h) => re.test(h.title.toLowerCase()));
    if (!found.length) { problems.push(`The PRD has no "${label}" section`); continue; }
    const na = found.map((h) => NOT_APPLICABLE.exec(h.body)).find(Boolean);
    if (found.every((h) => !h.body)) problems.push(`The "${label}" section of the PRD is empty`);
    else if (na && found.every((h) => NOT_APPLICABLE.test(h.body)) && na[1].trim().length < 3) problems.push(`The "${label}" section is marked "Not applicable" without a reason`);
    else passed.push(`${label}${na ? ' (not applicable, with a reason)' : ''}`);
  }
  return { form: amendment ? 'amendment' : 'full', passed, problems, notChecked: ['Sections are recognised by their headings. Whether each one says enough is for the review to judge'] };
}

const has = (v) => (Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' ? Object.keys(v).length > 0 : typeof v === 'string' ? v.trim().length > 0 : v !== undefined && v !== null);
const TOKEN_GROUPS = [['colours', /^colou?rs?$/i], ['type', /^(?:typography|type|fonts?|text)$/i], ['spacing', /^(?:spacing|space|spaces)$/i], ['icons', /^(?:icons?|iconography)$/i], ['layout', /^(?:layout|grid|breakpoints?)$/i], ['interactions', /^(?:interactions?|motion|animations?)$/i]];
const FORM_STATES = ['required', 'invalid', 'valid', 'submitting', 'failed'];
const escape = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const attr = (html, name, value) => html.includes(`${name}="${value}"`) || html.includes(`${name}='${value}'`);

/**
 * The design system and the prototype, read statically: token groups, component states, screens reachable by reference,
 * declared states, light and dark themes, breakpoints, form validation states, labels, alt text and the banner.
 */
export function designSystemReport({ screens = [], components = [], tokens = {} }, html) {
  const problems = []; const passed = []; const t = tokens && typeof tokens === 'object' ? tokens : {};
  const group = (re) => Object.entries(t).find(([k, v]) => re.test(k) && has(v))?.[1];
  for (const [name, re] of TOKEN_GROUPS) if (group(re) === undefined) problems.push(`tokens.json has no ${name} tokens`); else passed.push(`${name} tokens`);
  const colour = group(TOKEN_GROUPS[0][1]);
  for (const theme of ['light', 'dark']) if (colour && !has(colour[theme])) problems.push(`tokens.json has no colours for the ${theme} theme`);
  const layout = group(TOKEN_GROUPS[4][1]); const breakpoints = has(t.breakpoints) ? t.breakpoints : layout && typeof layout === 'object' ? layout.breakpoints ?? (Object.keys(layout).some((k) => /breakpoint/i.test(k)) ? layout : null) : null;
  if (!has(breakpoints)) problems.push('tokens.json declares no responsive breakpoints (tokens.layout.breakpoints)'); else passed.push('breakpoints declared');
  for (const c of components) if (!has(c?.states)) problems.push(`${c?.id ?? 'A component'} lists no states`);
  if (components.length && components.every((c) => has(c?.states))) passed.push('component states');
  if (typeof html !== 'string') return { passed, problems: [...problems, 'There is no prototype to check'], notChecked: [] };
  // Screens: each one other than the first is named somewhere besides its own marker, for example in a link or a script.
  screens.forEach((s, i) => {
    if (i === 0 || typeof s?.id !== 'string') return;
    const all = (html.match(new RegExp(`(?<![\\w-])${escape(s.id)}(?!\\d)`, 'g')) ?? []).length; const own = (html.match(new RegExp(`data-screen=["']${escape(s.id)}["']`, 'g')) ?? []).length;
    if (all <= own) problems.push(`Nothing in the prototype leads to ${s.id}: its ID appears only in its own data-screen marker`);
  });
  const states = [...new Set(screens.flatMap((s) => (Array.isArray(s?.states) ? s.states : [])).filter((x) => typeof x === 'string'))];
  for (const st of states) if (!attr(html, 'data-state', st)) problems.push(`No element of the prototype shows the declared state "${st}" (data-state="${st}")`);
  if (!/prefers-color-scheme/i.test(html)) problems.push('The prototype does not follow prefers-color-scheme');
  if (!/hashchange/.test(html) || !/theme/.test(html)) problems.push('The prototype does not switch theme and screen from the address fragment (#theme=dark&screen=S-n, read on hashchange)');
  // Inside a tag the attributes are read up to the next "<" or ">", so each search stops at the next tag and the time stays
  // linear even when a tag is never closed.
  if (!/<meta\b[^<>]{0,2000}\bname\s{0,20}=\s{0,20}["']?viewport/i.test(html)) problems.push('The prototype has no viewport meta tag');
  if (!/@media[^{]{0,200}width/i.test(html)) problems.push('The prototype has no width media query, so its layout does not respond to the device');
  if (!/<html\b[^<>]{0,2000}\blang\s{0,20}=/i.test(html)) problems.push('The prototype does not give its language (<html lang="...">)');
  if (/<(?:form|input|select|textarea)\b/i.test(html)) {
    for (const st of FORM_STATES) if (!attr(html, 'data-form-state', st)) problems.push(`The forms of the prototype do not show the "${st}" validation state (data-form-state="${st}")`);
    if (!/aria-invalid/i.test(html)) problems.push('No field of the prototype is marked aria-invalid in its invalid state');
  }
  // Labels: an aria-label, an aria-labelledby, a <label for> with the field's id, or a <label> around it.
  const ids = new Set([...html.matchAll(/<label\b[^<>]{0,2000}\bfor\s{0,20}=\s{0,20}["']([^"']{1,120})["']/gi)].map((m) => m[1]));
  let unlabelled = 0; let fields = 0;
  for (const m of html.matchAll(/<(input|select|textarea)\b([^<>]{0,2000})>/gi)) {
    if (fields++ > 500) break; const a = m[2];
    if (m[1].toLowerCase() === 'input' && /\btype\s*=\s*["']?(?:hidden|submit|button|reset|image)\b/i.test(a)) continue;
    const id = /\bid\s*=\s*["']([^"']{1,120})["']/i.exec(a)?.[1]; const before = html.slice(Math.max(0, m.index - 4000), m.index);
    if (/\baria-label(?:ledby)?\s*=/i.test(a) || (id && ids.has(id)) || before.lastIndexOf('<label') > before.lastIndexOf('</label')) continue;
    unlabelled++;
  }
  if (unlabelled) problems.push(`${unlabelled} field(s) of the prototype have no label`);
  const noAlt = [...html.matchAll(/<img\b([^<>]{0,2000})>/gi)].filter((m) => !/\balt\s*=/i.test(m[1])).length;
  if (noAlt) problems.push(`${noAlt} image(s) of the prototype have no alt text`);
  if (/Prototype with made-up data/i.test(html)) passed.push('made-up data banner'); else problems.push('The prototype does not show the banner "Prototype with made-up data"');
  if (!problems.some((p) => /label|alt text|lang/.test(p))) passed.push('labels, alt text and language');
  return { passed, problems, notChecked: ['Click paths were not followed in a browser: a screen counts as reachable when its ID is referenced outside its own marker', 'States are looked for in the whole prototype, not inside each screen', 'Colour contrast, focus order, keyboard use and the layout at each width were not measured. The review and the visual tests look at them'] };
}

/** The deployment design: deployment.json valid and consistent, configuration named without values, rollout and rollback written. */
export function deploymentErrors(doc, notes) {
  const errors = []; if (notes === null) errors.push('deployment/DEPLOYMENT.md was not written');
  if (doc === null) return [...errors, 'deployment/deployment.json was not written'];
  const bad = validate(loadSchema('deployment'), doc); if (bad.length) return [...errors, ...bad];
  const names = (list, what) => { const seen = new Set(); for (const x of list) { if (seen.has(x.name)) errors.push(`${what} "${x.name}" is listed twice`); seen.add(x.name); } return seen; };
  const envs = names(doc.environments, 'The environment'); const nodes = names(doc.topology, 'The part');
  for (const n of doc.topology) { for (const e of n.environments ?? []) if (!envs.has(e)) errors.push(`${n.name} runs in "${e}", which is not an environment`); for (const c of n.connectsTo ?? []) if (!nodes.has(c) && !c.startsWith('external:')) errors.push(`${n.name} connects to "${c}", which is not a part (name outside systems "external:<name>")`); }
  names(doc.configuration, 'The setting');
  for (const c of doc.configuration) {
    for (const k of ['value', 'default', 'example']) if (c[k] !== undefined && c[k] !== null && c[k] !== '') errors.push(`The setting ${c.name} has a ${k}. Name configuration only; values stay out of the design`);
    for (const e of c.environments ?? []) if (!envs.has(e)) errors.push(`The setting ${c.name} names "${e}", which is not an environment`);
  }
  // An assignment such as DATABASE_URL=postgres://... in the notes is a value too.
  const set = typeof notes === 'string' ? /^[ \t>*-]*`?([A-Z][A-Z0-9_]{2,80})`?[ \t]*=[ \t]*["'`]?[^\s"'`]/m.exec(notes) : null;
  if (set) errors.push(`deployment/DEPLOYMENT.md sets a value for ${set[1]}. Name configuration only; values stay out of the design`);
  return errors;
}
