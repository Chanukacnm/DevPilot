// The single entry point for all Claude Code hooks: node hook.mjs <event>. It reads the event as JSON from stdin.
//
// In a project that does not use DevPilot every hook ends at once without output. A failing hook never breaks the
// session: the error is written to .devpilot/logs/hooks.log and shown by "devpilot doctor". Only the checks that guard
// the project (agent starts and protected files) refuse an action, and they say why.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clip, matchesAny, nowIso, redact, toPosix } from '../src/lib/util.mjs';
import { continueSession, copyOf, createContext, isCoordinator, leaseHeld, markPlace, projectRoot, releaseCoordinator } from '../src/lib/context.mjs';
import { fullPath, reachesState, startsSession } from '../src/lib/guard.mjs';
import { PR_PATH, WEB_PROGRAMS, webRequestChange } from '../src/lib/webrequest.mjs';
import { shellAfter, shellBefore } from '../src/lib/workspace.mjs';
import { activate, deliveryRestriction, releaseRestriction, restricted, restrictionText, userDeliveryRestriction } from '../src/lib/activation.mjs';
import { TYPED_ONLY, closedText, looksLikeAnswer, parseAnswer, resolveApproval, typed, typedOnly, unclear } from '../src/lib/approvals.mjs';
import { agentLaunched, agentStarted, completeWorker, interruptSession, launchDecision, launchFailed, ownerOf, parseResult, settleAgent, touchWorker, workerLost } from '../src/lib/workers.mjs';
import { applyStage } from '../src/lib/bootstrap.mjs';
import { applyInbox, recordWakeups, saveCheckpoint } from '../src/lib/engine.mjs';
import { desktopNotices, takeNotices } from '../src/lib/notify.mjs';
import { briefing, isContinuePrompt, stopDecision } from '../src/lib/continuation.mjs';
import { autoRefreshKnowledge } from '../src/lib/knowledge.mjs';

let said = false; const out = (v) => { said = true; process.stdout.write(JSON.stringify(v)); };
const context = (event, text) => { if (text) out({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }); };
const deny = (reason) => out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

const plain = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const active = (ctx) => ctx.state.meta.activation?.status === 'ACTIVE';
/** While DevPilot is turned off, an answer is taken only as offRelease says, so a session started from a command cannot give one. */
const offRelease = (ctx, d, id) => {
  const q = d.approvals[id]; const a = d.meta.activation; if (a?.status !== 'INACTIVE' || q?.status !== 'pending' || q.kind === 'plugin') return null;
  // A session started from a command while DevPilot is off holds no lock that keeps it out (W4-11). Only the release of a
  // restriction is taken then, and only in the session that turned DevPilot off; a terminal does not count, because any
  // command can make itself look like one.
  if (q.kind === 'release-restriction' && a.offBy && a.offBy !== 'terminal' && a.offBy === ctx.session) return null;
  return `${id} was not recorded: DevPilot is off for this project. While it is off, only the release of a restriction is taken, in the session that turned DevPilot off. Turn DevPilot on (devpilot activate), then answer ${id} in the coordinating session`;
};
/** A release the user typed takes effect at once, also while DevPilot is off and no engine runs; the engine skips it then. */
const releaseNow = (ctx, d, emit, q) => { q.applied = nowIso(ctx.now()); try { releaseRestriction(ctx, d, emit, q); } catch (x) { q.problem = x.message; } };
// Every text in a tool's input, keys too, however deeply nested. In JSON a line break or tab between "approve" and the ID
// shows as \n or \t, so the JSON text alone would hide such an answer. A break written out as \n in the text counts as one.
const texts = (v, all = [], depth = 0) => { if (typeof v === 'string') all.push(v); else if (v && typeof v === 'object' && depth < 32) for (const [k, x] of Object.entries(v)) { all.push(k); texts(x, all, depth + 1); } return all; };
const sendsAnswer = (input) => looksLikeAnswer(JSON.stringify(input)) || texts(input).some((s) => looksLikeAnswer(s) || looksLikeAnswer(s.replace(/\\[nrt]/g, ' ').replace(/\s+/g, ' ')));
/** Typed-only answers recorded by another session, each named once to this coordinating session (W4-14). */
function answeredElsewhere(ctx) {
  const c = ctx.state.meta.coordinator; const mine = new Set([ctx.session, ...(c?.earlier ?? [])]);
  // Only what was answered since this session first coordinated: a new session is not told about the user's older answers (PS-2).
  const since = ctx.state.meta.coordinatedSince?.[ctx.session] ?? c?.since ?? '';
  const list = Object.values(ctx.state.approvals ?? {}).filter((q) => typedOnly(q.kind) && ['approved', 'rejected'].includes(q.status) && q.evidence?.session && !mine.has(q.evidence.session) && String(q.closedAt ?? '') > since && !ctx.state.meta.keys?.[`elsewhere:${q.id}:${ctx.session}`]);
  if (!list.length) return [];
  return ctx.store.transact((d, emit) => list.filter((q) => emit('approval.answered-elsewhere', { key: `elsewhere:${q.id}:${ctx.session}`, summary: `${q.id} was ${q.status} in another session` })).map((q) => `${q.id} (${q.title}) ${q.status} at ${q.closedAt}`));
}
/**
 * Why an answer given in this session is not taken, or null; the same for a typed answer and a question dialog (PS-1).
 * While a session coordinates the project, answers are taken only there: a session started from a command inside it is
 * another session. With no session holding the lock (after stop, or a lease that ran out), an answer of any kind counts
 * only in the session that coordinated last, also after it stepped back, or in one that resumed the project, as W4-11
 * does while DevPilot is off (PV-18). A session started from a command has another session ID.
 */
function notHere(ctx, ids, again) {
  if (leaseHeld(ctx, ctx.state) && !isCoordinator(ctx) && !continueSession(ctx)) return { text: `Not recorded: another session coordinates this project, so ${ids.join(', ')} can only be answered there.` };
  if (active(ctx) && !leaseHeld(ctx, ctx.state) && ctx.state.meta.coordinator?.session !== ctx.session && !continueSession(ctx)) return { block: true, text: `Not recorded: no session coordinates this project now, and this session has not resumed it. Nothing was approved or rejected. Resume the project in this session first (/devpilot:resume), then ${again}` };
  return null;
}
const bump = (ctx, key) => ctx.store.transact((d) => { d.meta.metrics = { ...d.meta.metrics, [key]: (d.meta.metrics?.[key] ?? 0) + 1 }; });

const STATE = /(^|\/)\.devpilot\/(?!docs\/)/i;
/** The copy ID in the Git folder (context.mjs). It decides whose the saved state is, so no tool writes it. */
const ID_FILE = /(^|\/)devpilot-id(?::.*)?$/i; // also a Windows stream name of it (devpilot-id::$DATA)
// Branch continuity (BR-1): while DevPilot runs, no session or agent creates, switches, renames, copies or deletes a branch
// (here or on a remote), makes or moves a worktree, writes a branch ref or HEAD by command (update-ref, symbolic-ref, a
// fetch into a local branch, branch -f, rebase --update-refs), starts a bisect, or pushes, and no EnterWorktree or agent with
// worktree isolation makes a worktree. Only the user does that, outside the session's tools;
// DevPilot delivers through its own approved path. DevPilot's own agents also leave commits, resets, stashes and the like
// to the engine: agents work in their own copy and only the engine commits.
// A command is read the way a shell reads it: split into simple commands at ; | & newlines, { } and parentheses, with
// quotes, escapes and comments taken out and redirections (2>/dev/null, > out) left out. Commands substituted with $( ) or
// backticks are read too, wherever they stand, and so are here-documents and here-strings given to a shell. Where the
// reading is not certain, the backstop further down refuses a command that names a branch-changing git or gh command. A word that holds a command of its own (sh -c "...") is read again. A second reading takes backslashes
// literally, joins lines continued with ` or ^ and drops ` and ^, as PowerShell and cmd do. Words given to a program that
// only shows or searches text (echo, grep, git commit -m) are not read as commands, unless the command also runs a shell or
// xargs that could run them. Git aliases from the settings, variables and scripts are not followed.
const prog = (w) => {
  for (let i = 0; i < w.length; i++) { const c = w.charCodeAt(i); if (c === 47 || c === 92 || c === 46 || (c >= 65 && c <= 90)) return w.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/, ''); }
  return w; // a plain lower-case word is its own name
};
const ESC = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
/** bash's $'...' from its opening quote at i: the text with its escapes read, and the index of its closing quote. */
function ansi(s, i) {
  let t = ''; let e = i + 1;
  while (e < s.length && s[e] !== "'") {
    if (s[e] !== '\\' || e + 1 >= s.length) { t += s[e++]; continue; }
    const m = /^(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/.exec(s.slice(e + 1, e + 11));
    const cp = m[1] ? parseInt(m[1], 16) : m[2] || m[3] ? parseInt(m[2] || m[3], 16) : m[4] ? parseInt(m[4], 8) : -1;
    t += cp >= 0 ? (cp <= 0x10ffff ? String.fromCodePoint(cp) : '') : ESC[m[5]] ?? m[5]; e += 1 + m[0].length;
  }
  return [t, e];
}
// What a character is to the shell: 1 ends a word, 2 starts a quote, 3 escapes, 4 redirects, 5 ends a simple command.
const KIND = new Uint8Array(128); for (const [chars, k] of [[' \t\r', 1], ['\'"', 2], ['\\', 3], ['<>', 4], [';|&\n()`{}', 5]]) for (const ch of chars) KIND[ch.charCodeAt(0)] = k;
const DQ_STOP = (c) => c === 34 || c === 92 || c === 36 || c === 96;
/**
 * Reads a command from `from` the way a shell does (bash; with `literal`, PowerShell and cmd). Returns its simple commands
 * as lists of words (segs; a segment joined to the one before by a pipe has `pipe`), the commands substituted with $( ) or
 * backticks (subs, read the same way), the text given to commands on standard input by here-documents and here-strings
 * (feeds, with the segment they belong to), where it ended (inside "$(", at its closing parenthesis), and `unsure`: the
 * first reason why this reading may not be what the shell does (blocks, groups, substitutions outside quotes, comments,
 * here-documents without their exact end line, quotes left open). More than 64 substitutions inside each other are too deep.
 */
// What one reading shares with the readings inside it. Once a here-document or a PowerShell here-string has no end line,
// later ones are not searched for again: the reading is unsure already, and what follows is read as commands. The lines
// searched for end words are capped too, so that the reading stays linear in the length of the command.
let ends = null;
function lex(s, literal, from = 0, inner = 0, doc = false, arith = false) {
  if (!inner || !ends) ends = { doc: false, here: {}, scanned: 0, cap: 4 * s.length + 1_000_000 };
  const r = { segs: [], subs: [], feeds: [], end: s.length, deep: inner > 64, unsure: null, writes: false }; if (r.deep) return r;
  let seg = []; let w = ''; let has = false; let q = doc ? 34 : 0; let skip = false; let quoted = false; let delim = 0; let feed = false; let paren = 0; let pipe = false; let data = false; let writing = false; let brace = false; const docs = [];
  const doubt = (why) => { r.unsure ??= why; };
  const end = () => {
    if (has) { if (delim) { docs.push({ word: w, strip: delim === 2, quoted, seg }); delim = 0; } else if (feed) { r.feeds.push({ text: w, seg }); feed = false; } else if (skip) { skip = false; if (writing && !/^(?:&?\d*-?|\/dev\/(?:null|stdout|stderr)|nul|\$null)$/i.test(w)) r.writes = true; writing = false; } else { if (data) (seg.data ??= new Set()).add(seg.length); if (brace) (seg.brace ??= new Set()).add(seg.length); seg.push(w); } }
    w = ''; has = false; quoted = false; data = false; brace = false;
  };
  const cut = (piped = false) => { end(); if (seg.length) { if (pipe) seg.pipe = true; r.segs.push(seg); seg = []; pipe = piped; } else if (piped) pipe = true; skip = false; writing = false; feed = false; delim = 0; };
  const sub = (x) => { r.subs.push(x); if (x.deep) r.deep = true; if (x.unsure) doubt(x.unsure); };
  const n = s.length;
  // $( ) or $(( )) from i: read as a command of its own, kept in the word.
  const dollar = (i) => { const math = s[i + 2] === '('; if (math) doubt('arithmetic'); const x = lex(s, literal, i + 2, inner + 1, false, math); sub(x); if (x.end >= n) doubt('a substitution that is not closed'); w += s.slice(i, x.end + 1); has = true; return x.end; };
  const tick = (i) => { let e = i + 1; while (e < n && s[e] !== '`') e += s[e] === '\\' ? 2 : 1; if (e >= n) doubt('a backtick that is not closed'); sub(lex(s.slice(i + 1, Math.min(e, n)), literal, 0, inner + 1)); w += s.slice(i, e + 1); has = true; return e; };
  // The lines after the one that starts here-documents are their text, up to each end word. Without its exact end line
  // a here-document is not taken as text: what follows is read as commands. Inside $( ), bash also ends it at "EOF)".
  const bodies = (i) => {
    let pos = i + 1;
    for (const d of docs) {
      let body = ''; let found = false;
      while (pos < n && !ends.doc) {
        let e = s.indexOf('\n', pos); if (e < 0) e = n; if ((ends.scanned += e - pos + 1) > ends.cap) break; const line = s.slice(pos, e).replace(/\r$/, ''); const bare = d.strip ? line.replace(/^\t+/, '') : line;
        if (bare === d.word) { found = true; pos = e + 1; break; }
        if (inner && bare.startsWith(`${d.word})`)) { doubt('a here-document whose end line is not exact'); r.feeds.push({ text: body, seg: d.seg }); if (!d.quoted) sub(lex(body, literal, 0, inner + 1, true)); docs.length = 0; return pos + line.length - bare.length + d.word.length - 1; }
        body += `${line}\n`; pos = e + 1;
      }
      if (!found) { ends.doc = true; doubt('a here-document without its exact end line: the end word must stand alone on its line, with nothing before it'); docs.length = 0; return i; }
      r.feeds.push({ text: body, seg: d.seg }); if (!d.quoted) sub(lex(body, literal, 0, inner + 1, true)); // an end word without quotes lets $( ) run
    }
    docs.length = 0; return pos - 1;
  };
  for (let i = from; i < n; i++) {
    const c = s.charCodeAt(i);
    if (q === 39) { let e = s.indexOf("'", i); if (e < 0) { e = n; doubt('a quote that is not closed'); } w += s.slice(i, e); i = e; q = 0; continue; }
    if (q === 34) {
      if (c === 34 && !doc) q = 0;
      else if (c === 36 && s[i + 1] === '(') i = dollar(i);
      else if (c === 96 && !literal) i = tick(i);
      else if (c === 92 && !literal && i + 1 < n && '"\\$`'.includes(s[i + 1])) w += s[++i];
      else { let e = i + 1; while (e < n && !DQ_STOP(s.charCodeAt(e))) e++; w += s.slice(i, e); i = e - 1; }
      continue;
    }
    const k = c < 128 ? KIND[c] : 0;
    if (c === 36 && s[i + 1] === '(') { doubt('a substitution outside quotes'); i = dollar(i); continue; }
    if (c === 123 && has && s[i - 1] === '$') { // ${name}; in bash a substitution inside ${x:-...} runs, so it is read, and the reading is unsure
      let e = i; let from2 = i;
      for (; e < n && s[e] !== '}'; e++) {
        if (literal || (s[e] !== '$' || s[e + 1] !== '(') && s[e] !== '`') continue;
        w += s.slice(from2, e); doubt('a substitution inside ${ }'); e = s[e] === '$' ? dollar(e) : tick(e); from2 = e + 1;
      }
      if (e >= n) doubt('a ${ } that is not closed');
      w += s.slice(from2, Math.min(e + 1, n)); has = true; i = e; continue;
    }
    if (literal && c === 64 && !has && (s[i + 1] === "'" || s[i + 1] === '"') && /^[ \t]*\r?\n/.test(s.slice(i + 2, i + 40))) { // PowerShell's here-string @' ... '@
      const open = s[i + 1]; const start = s.indexOf('\n', i) + 1; const e = ends.here[open] ? -1 : s.indexOf(`\n${open}@`, start - 1);
      if (e >= 0) { const text = s.slice(start, Math.max(start, e)).replace(/\r$/, ''); if (open === '"') sub(lex(text, literal, 0, inner + 1, true)); w += text; has = true; quoted = true; data = true; i = e + 2; continue; }
      ends.here[open] = true; doubt('a here-string without its end line');
    }
    if (c === 35 && !has) { let e = s.indexOf('\n', i); if (e < 0) e = n; doubt('a comment'); i = e - 1; continue; }
    // bash's $'...' (escapes read) and $"..." (locale quoting, the same as "..."), taken at the $ so that the word is never rebuilt
    if (c === 36 && !literal && s[i + 1] === "'") { const [t, e] = ansi(s, i + 1); w += t; has = true; quoted = true; i = e; continue; }
    if (c === 36 && !literal && s[i + 1] === '"') { has = true; continue; }
    if (k === 0 || (k === 3 && literal)) { let e = i + 1; while (e < n && (s.charCodeAt(e) >= 128 || !KIND[s.charCodeAt(e)]) && s.charCodeAt(e) !== 36) e++; w += s.slice(i, e); has = true; i = e - 1; continue; }
    if (k === 1) { end(); continue; }
    if (k === 2) { q = c; has = true; quoted = true; continue; }
    if (k === 3) { if (i + 1 < n && s[i + 1] !== '\n') { w += s[i + 1]; has = true; quoted = true; } i++; continue; }
    if (k === 4 || (c === 38 && s[i + 1] === '>')) {
      if (arith) { w += s[i]; has = true; continue; } // a shift inside $(( )), not a redirection
      if (literal && c === 60 && s[i + 1] === '#') { doubt('a comment'); const e = s.indexOf('#>', i + 2); i = e < 0 ? n : e + 1; continue; }
      if (has && /^\d+$/.test(w)) { w = ''; has = false; } else end();
      if (s.startsWith('<<<', i)) { i += 2; feed = true; continue; }
      if (s.startsWith('<<', i)) { const strip = s[i + 2] === '-'; i += strip ? 2 : 1; delim = strip ? 2 : 1; continue; }
      writing = c === 62 || s[i + 1] === '>'; while (i + 1 < n && '<>&|'.includes(s[i + 1])) i++; skip = true; continue;
    }
    if (c === 10) { end(); if (docs.length) i = bodies(i); cut(); continue; }
    if (c === 96) { doubt('a substitution outside quotes'); i = tick(i); continue; }
    if (c === 123 && !literal) { // bash: {a,b} and {1..3} make several words; other braces inside a word are text (gh api repos/{owner}/{repo})
      const m = /^\{[^\s;|&()<>{}]{0,256}\}/.exec(s.slice(i, i + 260));
      if (m && /,|\.\./.test(m[0])) { doubt('brace expansion'); brace = true; w += m[0]; has = true; i += m[0].length - 1; continue; }
      if (has) { w += '{'; continue; }
    }
    if (c === 125 && has && !literal) { w += '}'; continue; }
    if (c === 123 || c === 125) { doubt('a { } block'); cut(); continue; }
    if (c === 40 || c === 41) {
      if (inner && c === 41 && !paren) { cut(); r.end = i; return r; }
      doubt('parentheses'); if (inner) paren += c === 40 ? 1 : -1; if (c === 40) { end(); if (seg.length) seg.paren = true; } cut(); continue;
    }
    cut(c === 124 && s[i + 1] !== '|' && s[i - 1] !== '|'); // ; | &
  }
  if (q && !doc) doubt('a quote that is not closed');
  cut(); return r;
}
const BRANCH_READ = /^(?:-[arvli]+|-h|--(?:show-current|all|remotes|verbose|no-color|color(?:=.*)?|format(?:=.*)?|sort(?:=.*)?|column(?:=.*)?|no-column|abbrev=.*|no-abbrev|ignore-case|omit-empty|list|contains(?:=.*)?|no-contains(?:=.*)?|merged(?:=.*)?|no-merged(?:=.*)?|points-at(?:=.*)?|help))$/;
const BRANCH_LIST = /^(?:-[arvi]*l[arvli]*|--(?:list|contains|no-contains|merged|no-merged|points-at)(?:=.*)?)$/;
/** git branch only lists: every option reads, and names are patterns of list mode. Words added by xargs count as names. */
function branchReads(args) {
  const list = args.some((a) => BRANCH_LIST.test(a));
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') return list || k === args.length - 1;
    if (!a.startsWith('-')) { if (!list) return false; continue; }
    if (!BRANCH_READ.test(a)) return false;
    if (['--format', '--sort', '--points-at'].includes(a)) k++;
  }
  return true;
}
// A fetch refspec whose destination is a local branch makes or moves that branch; remote-tracking refs, tags and DevPilot's own refs do not.
const LOCAL_DST = (spec) => { const k = spec.indexOf(':'); const dst = k < 0 ? '' : spec.slice(k + 1); return dst !== '' && !/^refs\/(?:remotes|tags|devpilot)\//i.test(dst); };
const FETCH_VALUE = new Set(['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '-j', '--jobs', '--upload-pack', '-o', '--server-option', '--negotiation-tip', '--filter', '--recurse-submodules-default', '--submodule-prefix']);
function fetchMakesBranch(args) {
  let pos = 0; let rest = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (!rest && a === '--') { rest = true; continue; }
    if (!rest && a === '--refmap') { if (LOCAL_DST((args[++k] ?? '').replace(/^\+/, ''))) return true; continue; }
    if (!rest && a.startsWith('--refmap=')) { if (LOCAL_DST(a.slice(9).replace(/^\+/, ''))) return true; continue; }
    if (!rest && a.startsWith('-')) { if (FETCH_VALUE.has(a)) k++; continue; }
    if (pos++ > 0 && LOCAL_DST(a.replace(/^\+/, ''))) return true; // the first word names the repository
  }
  return false;
}
const positional = (args, valued) => { const p = []; for (let k = 0; k < args.length; k++) { const a = args[k]; if (a === '--') { p.push(...args.slice(k + 1)); break; } if (valued.includes(a)) k++; else if (!a.startsWith('-')) p.push(a); } return p; };
const TEXT_GIT = new Set(['commit', 'log', 'grep', 'show', 'shortlog', 'notes', 'tag', 'blame']);
const BRANCH_SUBS = new Set(['push', 'send-pack', 'http-push', 'switch', 'checkout', 'filter-branch', 'branch', 'worktree', 'stash', 'subtree', 'rebase', 'fetch', 'pull', 'update-ref', 'symbolic-ref', 'bisect', 'flow', 'lfs']);
// What DevPilot's own agents leave to the engine: commits, history and working-copy changes.
const AGENT_SUBS = new Set(['commit', 'commit-tree', 'push', 'pull', 'reset', 'restore', 'rebase', 'stash', 'checkout', 'checkout-index', 'switch', 'merge', 'merge-file', 'merge-index', 'cherry-pick', 'revert', 'clean', 'rm', 'mv', 'worktree', 'tag', 'update-ref', 'symbolic-ref', 'reflog', 'am']);
const GLOBAL_VALUE = ['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--attr-source'];
// Settings that can run anything (an alias, an included file) and settings whose value is a command that git runs.
const RUN_ANY = /^(?:alias\..+|include\.path$|includeif\..+\.path$|core\.(?:alternaterefscommand|hookspath|sshcommand)|uploadpack\.packobjectshook|remote\..+\.(?:uploadpack|receivepack))$/i;
const CMD_KEY = /^(?:core\.(?:pager|editor|fsmonitor|askpass)|pager\..+|sequence\.editor|diff\.external|diff\..+\.(?:textconv|command)|(?:diff|merge)tool\..+\.cmd|merge\..+\.driver|filter\..+\.(?:clean|smudge|process)|credential(?:\..+)?\.helper|gpg(?:\..+)?\.program|interactive\.difffilter|sendemail\..+)$/i;
// rebase.updateRefs moves the other branches of a rebased history; a credential helper or alias starting with ! is a shell command.
function configChange(key, value, depth, evals, agent) {
  const k = key.trim();
  if (RUN_ANY.test(k) || (/^credential(?:\..+)?\.helper$/i.test(k) && value.trim().startsWith('!'))) return 'command';
  if (/^rebase\.updaterefs$/i.test(k)) return /^(?:false|no|off|0)$/i.test(value.trim()) ? null : local('branch');
  return CMD_KEY.test(k) ? (depth < 4 ? branchChange(value, depth + 1, evals, agent) : 'branch') : null;
}
// Environment variables whose value is a command that git runs.
const ENV_CMD = /^(?:\$env:)?(?:GIT_PAGER|PAGER|GIT_EDITOR|EDITOR|VISUAL|GIT_SEQUENCE_EDITOR|GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|GIT_PROXY_COMMAND)=([\s\S]*)$/i;
// GIT_SSH_COMMAND and GIT_SSH are refused whole, like core.sshCommand.
const envWord = (w, depth, evals, agent) => { if (w.includes('=') && /^(?:\$env:)?GIT_SSH(?:_COMMAND)?=/i.test(w)) return 'command'; const m = w.includes('=') && ENV_CMD.exec(w); return m ? (depth < 4 ? branchChange(m[1], depth + 1, evals, agent) : 'branch') : null; };
/** Settings given through GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n or GIT_CONFIG_PARAMETERS anywhere in the command. */
function envConfig(segs, depth, evals, agent) {
  let keys = null;
  for (const seg of segs) for (const w of seg) {
    if (w.length < 18 || !/GIT_CONFIG_/i.test(w)) continue;
    const m = /^(?:\$env:)?GIT_CONFIG_(KEY|VALUE)_(\d+)=([\s\S]*)$/i.exec(w); if (m) { keys ??= {}; keys[m[2]] = { ...keys[m[2]], [m[1].toLowerCase()]: m[3] }; continue; }
    const p = /^(?:\$env:)?GIT_CONFIG_PARAMETERS=([\s\S]*)$/i.exec(w); if (p && /alias\.|include|pager|editor|fsmonitor|sshcommand|external|helper|textconv|driver|smudge|clean|process|program|cmd|hookspath|alternaterefs|packobjectshook|uploadpack|receivepack|updaterefs/i.test(p[1])) return 'command';
  }
  for (const { key = '', value = '' } of Object.values(keys ?? {})) { const v = configChange(key, value, depth, evals, agent); if (v) return v; }
  return null;
}
/** git config that writes a setting (an agent may read one: git config user.name, --get, --list). */
function configWrites(args) {
  if (args.some((a) => /^(?:--(?:add|replace-all|unset|unset-all|rename-section|remove-section|edit)|-e)$/.test(a))) return true;
  const p = positional(args, ['-f', '--file', '--blob', '--type', '--default', '--comment', '--value']);
  if (args.some((a) => /^(?:--get|--list$|-l$)/.test(a)) || ['get', 'list'].includes(p[0])) return false;
  return p.length >= 2 || ['set', 'unset', 'edit', 'rename-section', 'remove-section'].includes(p[0]);
}
/** Reading forms of commands that DevPilot's agents otherwise leave to the engine: stash list/show, worktree list, the reflog, tag listing. */
function agentReads(sub, args) {
  const first = positional(args, [])[0];
  if (sub === 'stash') return first === 'list' || first === 'show';
  if (sub === 'worktree') return first === 'list';
  if (sub === 'reflog') return !['expire', 'delete', 'drop'].includes(first);
  if (sub !== 'tag' || args.some((a) => /^(?:-[^-]*[dasfmFuec]|--(?:delete|annotate|sign|force|message|file|local-user|edit|create-reflog|cleanup|trailer|no-sign))/.test(a))) return false;
  return args.some((a) => a === '-l' || a === '--list') || positional(args, ['--sort', '--format', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--color', '--column']).length === 0;
}
// Programs that git runs, named in options of commands that reach another repository.
const RUN_OPTION = /^--(?:upload-pack|receive-pack|exec)(?:=|$)/;
/** What one git invocation does: 'push', 'branch', for DevPilot's agents 'agent', or null. Its subcommand is returned too. */
function gitInvocation(ws, i, added, depth, evals, agent) {
  let j = i;
  for (; j < ws.length && ws[j].startsWith('-') && ws[j] !== '--'; j++) {
    if (j - i > 256) return { kind: 'branch', sub: '' }; // more than 256 options are not read one by one
    const o = ws[j]; let kv = null;
    if (o === '-c') kv = ws[++j] ?? ''; else if (o.startsWith('-c') && !o.startsWith('--')) kv = o.slice(2);
    else if (o === '--config-env' || o.startsWith('--config-env=')) { const key = (o === '--config-env' ? ws[++j] ?? '' : o.slice(13)).split('=')[0]; if (RUN_ANY.test(key) || CMD_KEY.test(key) || /^(?:credential(?:\..+)?\.helper|rebase\.updaterefs)$/i.test(key)) return { kind: 'command', sub: '' }; } // the value is hidden in a variable
    else if (GLOBAL_VALUE.includes(o)) j++;
    if (kv !== null) { const e = kv.indexOf('='); const v = configChange(e < 0 ? kv : kv.slice(0, e), e < 0 ? '' : kv.slice(e + 1), depth, evals, agent); if (v) return { kind: v, sub: '' }; }
  }
  const sub = (ws[j] ?? '').toLowerCase(); const a0 = ws[j + 1];
  // A subcommand from a variable, a substitution, a PowerShell splat or an expression in parentheses is not known.
  if (/[$`]|^@/.test(sub) || (j >= ws.length && ws.paren)) return { kind: 'unclear', sub: '' };
  if (a0 === '--help' || (a0 === '-h' && ws.length === j + 2)) return { kind: null, sub }; // only shows the help
  if (['fetch', 'pull', 'clone', 'ls-remote', 'archive', 'push', 'remote'].includes(sub) && ws.slice(j + 1, j + 258).some((a) => RUN_OPTION.test(a) || (/^-u/.test(a) && ['clone', 'ls-remote'].includes(sub)))) return { kind: 'command', sub };
  if (agent && ((AGENT_SUBS.has(sub) && !agentReads(sub, ws.slice(j + 1, j + 64))) || (sub === 'apply' && ws.slice(j + 1, j + 258).includes('--index')) || (sub === 'config' && configWrites(ws.slice(j + 1, j + 64))))) return { kind: 'agent', sub };
  if (sub === 'config') { // an alias or a command-running setting saved for later commands
    const args = ws.slice(j + 1, j + 64); const p = positional(args, ['-f', '--file', '--blob', '--type', '--default', '--comment', '--value']);
    if (args.some((a) => /^(?:--get|--list$|-l$|--unset|--show|--rename-section|--remove-section)/.test(a)) || ['get', 'list'].includes(p[0])) return { kind: null, sub };
    const [key = '', value = ''] = p[0] === 'set' ? p.slice(1) : p; return { kind: configChange(key, value, depth, evals, agent) ?? null, sub };
  }
  if (!BRANCH_SUBS.has(sub)) return { kind: null, sub };
  if (sub === 'push' || sub === 'send-pack' || sub === 'http-push') return { kind: pushed(), sub };
  if (ws.paren) return { kind: 'unclear', sub }; // PowerShell: git fetch origin (Get-Content spec.txt)
  if (ws.length - j > 257) return { kind: 'branch', sub }; // more than 256 words after such a subcommand are not read one by one
  const args = ws.slice(j + 1); if (added) args.push('\0');
  const first = positional(args, [])[0];
  if ((sub === 'subtree' || sub === 'lfs') && first === 'push') return { kind: pushed(), sub };
  let change = false;
  if (['switch', 'checkout', 'filter-branch'].includes(sub)) change = true;
  else if (sub === 'branch') change = !branchReads(args);
  else if (sub === 'worktree') change = ['add', 'move'].includes(first);
  else if (sub === 'stash') change = first === 'branch';
  else if (sub === 'bisect') change = first !== undefined && !['log', 'view', 'visualize', 'help'].includes(first);
  else if (sub === 'flow') change = args.some((a) => ['init', 'start', 'finish', 'publish', 'delete', 'rebase', 'checkout', 'co', 'track', 'pull', 'rename', 'update'].includes(a));
  else if (sub === 'subtree') change = args.includes('split') && args.some((a) => /^(?:-b|--branch(?:=|$))/.test(a));
  else if (sub === 'rebase') change = args.some((a) => /^--update-refs$/.test(a)) || positional(args, ['--onto', '-s', '--strategy', '-X', '--strategy-option', '-x', '--exec']).length >= (args.includes('--root') ? 1 : 2);
  else if (sub === 'fetch' || sub === 'pull') change = fetchMakesBranch(args);
  else if (sub === 'update-ref') { const p = positional(args, ['-m']); change = args.includes('--stdin') || /^(?:refs\/heads\/|head$)/i.test(p[0] ?? ''); }
  else if (sub === 'symbolic-ref') { const p = positional(args, ['-m']); change = /^(?:head$|refs\/heads\/)/i.test(p[0] ?? '') && (p.length >= 2 || args.some((a) => a === '-d' || a === '--delete')); }
  // Words that xargs adds are not known, so they may name what the command changes.
  if (added && (['subtree', 'update-ref', 'symbolic-ref', 'fetch', 'pull', 'bisect', 'flow', 'lfs'].includes(sub) || (['worktree', 'stash'].includes(sub) && first === '\0'))) change = true;
  return { kind: change ? local('branch') : null, sub };
}
const GH_VALUE = ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', '-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--hostname', '--cache', '-R', '--repo'];
/**
 * gh and glab commands that check out, delete or write a branch ('branch'), push ('push'), make an alias ('command'), or
 * whose command is named by a variable or substitution ('unclear'), here or on the hosting service; otherwise null.
 * gh pr create pushes the branch when it is not pushed yet, unless --head names it (gh's manual: "Use --head to explicitly
 * skip any forking or pushing behavior"; --dry-run "may still push"). glab mr create --fill pushes unless --push=false.
 */
// Set only for the second reading the hook makes while pushing or pull requests are restricted (DP-028): then making,
// merging or reopening a pull request is 'pr'. The first reading never returns it, so a 'pr' word cannot hide a push after it.
let prKinds = false;
// In that reading, whether a push ends it (pushing is restricted) or is read past (only pull requests are). A branch change
// made here never ends it, so a command after it is read too (git switch f && git push). Changes to a branch on the remote
// count as pushes. What is too long or deep to read stays 'branch', and is refused while DevPilot is off.
let pushStops = true;
const local = (k) => (prKinds ? null : k);
const remote = () => (prKinds ? (pushStops ? 'push' : null) : 'branch');
const pushed = () => (prKinds && !pushStops ? null : 'push');
const PR_WRITES = { gh: ['create', 'new', 'merge', 'ready', 'reopen', 'edit'], glab: ['create', 'new', 'merge', 'accept', 'update', 'for', 'reopen'] };
// Whether the command being read is read as PowerShell, and whether the lexer was unsure of its words (a PowerShell
// expression in parentheses, for one): web requests are read with both in mind (webRequestChange).
let psReading = false; let unsureReading = false;
function forgeChange(p, rest) {
  const [a = '', b = ''] = positional(rest, GH_VALUE).map((x) => x.toLowerCase()); const has = (re) => rest.some((x) => re.test(x));
  if (/[$`]|^@/.test(a) || (a !== 'api' && /[$`]|^@/.test(b))) return 'unclear'; // gh api's target is checked below
  if (prKinds && ((p === 'gh' && a === 'pr') || (p === 'glab' && a === 'mr')) && PR_WRITES[p].includes(b)) return 'pr';
  if (a === 'alias' && ['set', 'import'].includes(b)) return 'command';
  if (p === 'gh' && a === 'pr' && ['create', 'new'].includes(b) && !has(/^(?:-H|--head)(?:=|$)|^-H./)) return 'push';
  if (((p === 'gh' && a === 'repo') || (p === 'glab' && (a === 'repo' || a === 'mr'))) && b === 'create' && (has(/^--push(?:=(?!false\b).*)?$/) || (p === 'glab' && a === 'mr' && has(/^(?:--fill|-f)$/) && !has(/^--push=false$/)))) return pushed();
  if ((p === 'gh' && a === 'co') || ((a === 'pr' || a === 'mr') && b === 'checkout') || (p === 'gh' && a === 'repo' && b === 'set-default')) return local('branch');
  if (p === 'gh' && a === 'repo' && b === 'sync') return prKinds ? remote() ?? local('branch') : 'branch';
  if (((p === 'gh' && a === 'pr') || (p === 'glab' && a === 'mr')) && b === 'merge' && has(/^(?:-[mrs]*d[mrsd]*|--(?:delete-branch|remove-source-branch)(?:=(?!false\b).*)?)$/)) return 'branch';
  if (p === 'gh' && a === 'pr' && b === 'update-branch') return prKinds ? 'pr' : 'branch';
  if (p === 'gh' && a === 'issue' && b === 'develop' && !has(/^(?:-l|--list)$/)) return remote();
  if (a !== 'api') return null;
  let method = null; let fields = false; let target = null;
  for (let k = 0; k < rest.length; k++) {
    const x = rest[k];
    if (x === '-X' || x === '--method') method = rest[++k] ?? ''; else if (/^-X./.test(x)) method = x.slice(2); else if (x.startsWith('--method=')) method = x.slice(9);
    else if (['-f', '-F', '--field', '--raw-field', '--input'].includes(x)) { fields = true; k++; } else if (/^(?:-[fF].|--(?:field|raw-field|input)=)/.test(x)) fields = true;
    else if (GH_VALUE.includes(x)) k++; else if (!x.startsWith('-') && x.toLowerCase() !== 'api' && target === null) target = x;
  }
  const writes = !/^(?:GET|HEAD)$/i.test(method ?? (fields ? 'POST' : 'GET'));
  if (writes && /git\/refs|\/branches\/[^/?]+\/rename|\/merges(?:$|[/?])|merge-upstream|repository\/branches/i.test(target ?? '')) return remote();
  if (writes && /[$`]/.test(target ?? '')) return 'unclear';
  // A graphql request whose query comes from a file, or that holds any mutation, is not read further while delivery is restricted.
  if (prKinds && /^graphql$/i.test(target ?? '') && rest.some((x, j) => /\bmutation\b|\b(?:createPullRequest|mergePullRequest|markPullRequestReadyForReview|reopenPullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/i.test(x) || /^(?:--input)(?:=|$)/.test(x) || (/^(?:-[fF]|--field|--raw-field)$/.test(rest[j - 1] ?? '') && /^query=@/.test(x)) || /^(?:-[fF]|--field=|--raw-field=)query=@/.test(x))) return 'pr';
  if (prKinds && writes && PR_PATH.test(target ?? '')) return 'pr';
  return /^graphql$/i.test(target ?? '') && rest.some((x) => /\b(?:createRef|deleteRef|updateRefs?|createCommitOnBranch|mergeBranch)\b/.test(x)) ? remote() : null;
}
const TEXT = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'findstr', 'select-string', 'sls', 'write-output', 'write-host', 'write-verbose', 'gh', 'glab']);
const EVAL = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd', 'eval', 'iex', 'invoke-expression', 'source', 'xargs', 'parallel', 'ssh', 'wsl', 'busybox']);
// Programs in front of a command that run it (sudo git ...); their options and numbers are skipped too.
const PREFIX = new Set(['sudo', 'doas', 'env', 'command', 'builtin', 'exec', 'nohup', 'time', 'timeout', 'nice', 'ionice', 'stdbuf', 'chrt', 'taskset']);
/** Where the program of a simple command stands: after assignments (FOO=1), PowerShell's $name= and prefixes such as sudo. */
function headOf(ws) {
  let h = 0;
  for (;;) {
    while (h < ws.length && ws[h].includes('=') && /^(?:[A-Za-z_]\w*|\$[\w:]+)=/.test(ws[h]) && !/^\$[\w:]+=./.test(ws[h])) h++;
    if (h < ws.length && PREFIX.has(prog(ws[h]))) { h++; while (h < ws.length && /^(?:-|\d)/.test(ws[h])) h++; continue; }
    return h;
  }
}
const bare = (w) => (w.startsWith('$') ? w.replace(/^\$[\w:]+=/, '') : w); // PowerShell's $out=git ... runs git
function segmentChange(ws, depth, evals, agent, anyEval = evals) {
  const h = headOf(ws);
  for (let i = 0; i < h; i++) { const v = envWord(ws[i], depth, evals, agent); if (v) return v; }
  let text = !evals && TEXT.has(prog(bare(ws[h] ?? ''))); let added = false;
  // A brace word whose expansion names git, gh or glab ({g,}it, env {X=1,git} switch) can run them.
  const bs = ws.brace ? [...ws.brace].sort((x, y) => x - y) : null; let bp = 0;
  if (bs) for (const k of bs) { const v = ws[k]; if (NAMES_GIT.test(v.replace(/[{},]/g, '')) || NAMES_GIT.test(v.replace(/[{},]/g, ' '))) return 'brace'; }
  // powershell -EncodedCommand: the command is Base64 of UTF-16LE text, read the PowerShell way.
  if (['powershell', 'pwsh'].includes(prog(bare(ws[h] ?? '')))) for (let k = h + 1; k < ws.length - 1 && k < h + 64; k++) {
    const o = ws[k].toLowerCase().replace(/^\//, '-'); if (o !== '-ec' && (o.length < 2 || !'-encodedcommand'.startsWith(o))) continue;
    const v = depth < 4 ? branchChange(Buffer.from(ws[k + 1], 'base64').toString('utf16le'), depth + 1, true, agent, 'PowerShell') : 'branch'; if (v) return v;
  }
  for (let i = h; i < ws.length; i++) {
    const v0 = envWord(ws[i], depth, evals, agent); if (v0) return v0;
    const p = prog(bare(ws[i])); const alone = p.startsWith('git-') && (BRANCH_SUBS.has(p.slice(4)) || (agent && AGENT_SUBS.has(p.slice(4)))); // git-switch, git-core's own programs
    if (bs && (p === 'git' || alone || p === 'gh' || p === 'glab')) { // bash brace expansion where git or gh, its subcommand or a branch-changing command's arguments stand
      while (bp < bs.length && bs[bp] < i) bp++;
      if (bp < bs.length) {
        if (p === 'gh' || p === 'glab') return 'brace';
        let j = p === 'git' ? i + 1 : i; for (; j < ws.length && j < i + 300 && ws[j].startsWith('-') && ws[j] !== '--'; j++) if (ws[j] === '-c' || ws[j] === '--config-env' || GLOBAL_VALUE.includes(ws[j])) j++;
        if (bs[bp] <= j || BRANCH_SUBS.has(p === 'git' ? (ws[j] ?? '').toLowerCase() : p.slice(4))) return 'brace';
      }
    }
    if (p === 'git' || alone) { const r = p === 'git' ? gitInvocation(ws, i + 1, added, depth, evals, agent) : gitInvocation([p.slice(4), ...ws.slice(i + 1, i + 300)], 0, added, depth, evals, agent); if (r.kind) return r.kind; if (i === h && !evals && TEXT_GIT.has(r.sub)) text = true; }
    else if (p === 'gh' || p === 'glab') { const v = forgeChange(p, ws.slice(i + 1, i + 65)); if (v) return v; }
    else if (prKinds && (p === 'az' || WEB_PROGRAMS.has(p))) { const v = webRequestChange(p, [...(ws.more && ws.at(-1) === '@' ? ws.slice(i + 1, -1) : ws.slice(i + 1)).slice(0, 64), ...(ws.more ?? [])], { powershell: psReading, unsure: unsureReading, fed: added }); if (v) return v; }
    else if (p === 'xargs' || p === 'parallel') added = true;
    if (text) return null;
    if (depth < 4 && !(ws.data?.has(i) && !anyEval) && /[\s;|&()`<>{}]/.test(ws[i]) && /g/i.test(ws[i])) { const v = branchChange(ws[i], depth + 1, evals, agent); if (v) return v; }
  }
  return null;
}
/** Whether each segment's pipeline runs a shell or another program that runs the text it is given. */
function shells(r, evals) {
  const ev = new Map(); let group = [];
  const close = () => { const on = evals || group.some((seg) => seg[0] === '.' || EVAL.has(prog(bare(seg[headOf(seg)] ?? '')))); for (const seg of group) ev.set(seg, on); group = []; };
  for (const seg of r.segs) { if (!seg.pipe) close(); group.push(seg); }
  close(); return ev;
}
/** xargs or parallel running git without a subcommand or with one that can change a branch, or running gh or glab. */
function xargsBrace(seg) {
  const h = headOf(seg); if (!['xargs', 'parallel'].includes(prog(bare(seg[h] ?? '')))) return false;
  for (let i = h + 1; i < seg.length && i < h + 64; i++) {
    const p = prog(bare(seg[i])); if (p === 'gh' || p === 'glab') return true; if (p !== 'git' && !p.startsWith('git-')) continue;
    if (p !== 'git') return BRANCH_SUBS.has(p.slice(4));
    let j = i + 1; for (; j < seg.length && j < i + 300 && seg[j].startsWith('-') && seg[j] !== '--'; j++) if (seg[j] === '-c' || seg[j] === '--config-env' || GLOBAL_VALUE.includes(seg[j])) j++;
    return j >= seg.length || BRANCH_SUBS.has(seg[j].toLowerCase());
  }
  return false;
}
/** xargs or parallel with a placeholder or an input file (-I %, -a f) running git, gh or glab: its input may be put anywhere. */
function xargsPlaceholder(seg) {
  const h = headOf(seg); if (!['xargs', 'parallel'].includes(prog(bare(seg[h] ?? '')))) return false;
  let marked = false;
  for (let i = h + 1; i < seg.length && i < h + 64; i++) {
    if (/^(?:-[Iia]|--replace|--arg-file)/.test(seg[i])) marked = true;
    else if (marked && ['git', 'gh', 'glab'].includes(prog(bare(seg[i])))) return true;
  }
  return false;
}
/**
 * PowerShell: the lexer ends a segment at a group, ( ) or @{ }, so the parameters after it (-Method Post -Uri ...) stand in
 * segments of their own. For a web request, the segments after it that start with a parameter, or with an address right
 * after a group, are joined to it again (seg.more), each group before them standing as one unreadable value; a group with
 * nothing joined after it is left out. A segment that starts with a command (Get-ChildItem -Path x) or an assignment
 * ($r = irm ...) stays apart.
 */
const ADDRESS_START = /^(?:https?:\/\/|\$|`|%\w+%)/i;
/** An assignment of a web request ($r = irm ...). "$u=1" right after a group is an address, not an assignment, so only a request counts. */
const ASSIGNED = /^\$(?:\{[^}]*\}|[\w:]+)(?:\.\w+|\[[^\]]*\])*\s*(?:[-+*\/%]|\?\?)?=\s*(\S+)/;
const assigns = (seg) => { const m = ASSIGNED.exec(seg.slice(0, 3).join(' ')); return !!m && WEB_PROGRAMS.has(prog(bare(m[1]))); };
function joinGroups(segs) {
  segs.forEach((seg, at) => {
    if (!seg.some((w) => WEB_PROGRAMS.has(prog(bare(w))))) return;
    const more = []; let group = /^@$/.test(seg.at(-1) ?? '');
    for (const next of segs.slice(at + 1)) {
      const first = next[0] ?? '';
      if (assigns(next) || (!/^-[A-Za-z]/.test(first) && !(group && (ADDRESS_START.test(first) || PR_PATH.test(first))))) { group = true; continue; }
      if (group) more.push('$(group)');
      more.push(...next); group = false;
    }
    if (more.length) seg.more = more;
  });
}
/** What a read command does, with its substituted commands and, where a shell runs, the text it is given. */
function scriptChange(r, depth, evals, agent) {
  if (r.deep) return 'branch';
  const ev = shells(r, evals); const any = evals || [...ev.values()].some(Boolean);
  const env = envConfig(r.segs, depth, any, agent); if (env) return env;
  const wasUnsure = unsureReading; unsureReading = wasUnsure || !!r.unsure;
  if (prKinds && psReading && r.unsure) joinGroups(r.segs);
  try { for (const seg of r.segs) { const v = segmentChange(seg, depth, ev.get(seg), agent, any); if (v) return v; } } finally { unsureReading = wasUnsure; } // here-string text is data unless the command runs a shell
  // echo {sw,}itch | xargs git, or through a file (> f; xargs git < f): the expanded words may become git's subcommand or arguments
  if (r.segs.some((seg) => seg.brace)) for (const seg of r.segs) if (xargsBrace(seg) || xargsPlaceholder(seg)) return 'brace';
  for (const x of r.subs) { const v = scriptChange(x, depth, any, agent); if (v) return v; }
  for (const f of r.feeds) if (ev.get(f.seg) ?? evals) { const v = depth < 4 ? branchChange(f.text, depth + 1, true, agent) : 'branch'; if (v) return v; }
  return null;
}
/**
 * Does this command change a branch or worktree ('branch'), push ('push') or, for DevPilot's agents (agent true), do what
 * only the engine does ('agent')? null when it does none of these. A command of the PowerShell tool is read the PowerShell
 * way only; others both ways. Quoted commands are read again up to four levels deep; a command that would need more than
 * 2 million characters of reading, or more than 64 substitutions inside each other, is refused.
 */
let reading = 0;
// The Bash tool's command is read the PowerShell way too only when it holds a Windows path (C:\\...\\git.exe); nested commands both ways.
const PS_WORD = /(?:^|[^\w.-])(?:powershell|pwsh)(?:\.exe)?(?![\w.-])/i;
// The text in which names are looked for: line continuations (\, ` or ^ before a line break) joined, then quotes and escapes
// taken out. It may join more than a shell does (inside single quotes), which only lets more commands be read in full.
const names = (s) => s.replace(/[\\`^]\r?\n/g, '').replace(/[\\`^"']/g, '');
const NAMES_GIT = /(?:^|[^\w.-])(?:git|gh|glab)(?:\.exe)?(?![\w.-])|(?:^|[^\w.-])git-[a-z]/i;
const UNI = /[\f\v\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff\u2018\u2019\u201a\u201b\u201c\u201d\u201e]/;
const readings = (s, tool) => (tool === 'PowerShell' ? [true] : !/[\\`^]/.test(s) && !(tool === null && UNI.test(s)) ? [false] : tool && /[A-Za-z]:\\/.test(s) ? [false, true] : tool ? [false] : [false, true]);
// PowerShell takes Unicode spaces as spaces and typographic quotes as quotes.
const literalText = (s) => s.replace(/[`^]\r?\n/g, '').replace(/[`^]/g, '').replace(/[\f\v\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g, ' ').replace(/[\u2018\u2019\u201a\u201b]/g, "'").replace(/[\u201c\u201d\u201e]/g, '"');
function branchChange(command, depth = 0, evals = false, agent = false, tool = null) {
  // While delivery is restricted (prKinds) Azure DevOps' az and web request programs are read too.
  const s = String(command ?? ''); if (!s.includes("$'") && !/\s[-/]e/i.test(s) && ((!prKinds && !/g/i.test(s)) || !(prKinds ? /git|gh|glab|az|curl|wget|http|irm|iwr|invoke-(?:rest|web)/i : /git|gh|glab/i).test(names(s).replace(/[{},]/g, '')))) return null;
  if (depth === 0) reading = 0;
  for (const literal of readings(s, tool)) {
    if ((reading += s.length) > 2_000_000) return 'branch';
    const was = psReading; psReading = literal;
    let v; try { v = scriptChange(lex(literal ? literalText(s) : s, literal), depth, evals, agent); } finally { psReading = was; }
    if (v) return v;
  }
  return null;
}
// The backstop. A command that names git or gh together with a word that changes a branch, and whose reading is not
// certain, is refused even when the reading above finds no change: blocks, groups, substitutions outside quotes or inside
// ${ }, arithmetic, comments with quotes or separators, here-documents without their exact end line, quotes left open, a
// here-document given to a program that may run it, a script written and run by the same command, a command given to a
// shell, eval, xargs or Start-Process, a program named by a variable or substitution, a variable or substitution among
// the words of a branch-changing git command, PowerShell variables and aliases. Commands that name no such word are never
// refused by it.
const GIT_WORD = /(?:^|[^\w.-])git(?:\.exe)?(?![\w.-])|(?:^|[^\w.-])git-[a-z]/i;
// branch, fetch, pull and rebase count only when what follows them (up to 16 words) could change a branch, so that reading
// forms such as `$branch = git branch --show-current` or `git fetch origin` after a substitution are not refused. Options
// stop at ; | & ) and }, and a redirection (2>/dev/null, >x, 2>$null) or the end of the command is never a branch name.
const BRANCH_WORD = new RegExp([
  String.raw`(?:^|\W)(?:push|switch|checkout|worktree|filter-branch|subtree|update-ref|symbolic-ref|bisect|flow|send-pack|http-push|update-refs|hookspath)(?![\w-])`,
  String.raw`(?:^|[^\w$])branch(?:[ \t]+-[^\s|;&)}]*){0,16}?[ \t]+(?:-[^-\s|;&)}]*[dDmMcCfut]|--(?:delete|move|copy|force|track|no-track|set-upstream|unset-upstream|edit-description|create-reflog)|(?!\d*[<>])[^-\s|;&)}#<>=])`,
  String.raw`(?:^|[^\w$])(?:fetch|pull)(?:[ \t]+[^\s|;&)]+){0,16}?[ \t]+(?:(?!\d*[<>])[^\s|;&<>)]*[:$]|--(?:upload-pack|receive-pack|refmap|exec))`,
  String.raw`(?:^|[^\w$])rebase(?:[ \t]+[^\s|;&)]+){0,16}?[ \t]+(?:(?!\d*[<>])[^-\s|;&)}#<>]|--(?:update-refs|onto|root|exec)|-x)`,
].join('|'), 'i');
const AGENT_WORD = /(?:^|\W)(?:commit|reset|restore|rebase|stash|merge|cherry-pick|revert|clean|tag|reflog|am|apply|config|pull)(?![\w-])/i;
const FORGE_WORD = /(?:^|[^\w.-])(?:gh|glab)(?:\.exe)?(?![\w.-])/i;
const FORGE_CHANGE = /(?:^|\W)(?:checkout|co|develop|set-default|delete-branch|remove-source-branch|merge|push|api|update-branch|sync|create|new|alias|fill)(?![\w-])/i;
const RUNNERS = new Set([...EVAL, 'start-process', 'saps', 'start', 'start-job', 'invoke-command', 'icm', 'foreach-object', 'alias', 'set-alias', 'new-alias', 'sal', 'nal', 'function', 'filter', 'doskey', 'su', 'runuser', 'osascript']);
// Interpreters count when they are given code in the command itself (-c, -e) or on standard input (-).
const INTERP = new Set(['python', 'python3', 'py', 'node', 'perl', 'ruby', 'php', 'deno', 'bun']);
RUNNERS.delete('source');
// A shell counts when it is given a command (-c, /c, -Command) or reads standard input; a script it runs is not followed.
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd', 'busybox']); for (const x of SHELLS) RUNNERS.delete(x);
// Programs that write a file, and words that run a script: a script written and run by the same command is not followed.
const WRITERS = new Set(['tee', 'set-content', 'add-content', 'out-file', 'sc', 'ac', 'new-item', 'ni', 'cp', 'copy', 'copy-item', 'cpi', 'mv', 'move', 'move-item', 'mi', 'install', 'dd']);
const runsScript = (seg) => { const w = seg[headOf(seg)] ?? ''; const p = prog(bare(w)); return w === '.' || p === 'source' || SHELLS.has(p) || INTERP.has(p) || /^\.{0,2}[\\/]|\.(?:sh|bash|ps1|bat|cmd|py|pl|rb|js|mjs)$/i.test(w); };
// A variable, a substitution or a PowerShell splat in a word.
const DYNAMIC = /\$[\w{(@*#?!$-]|`|^@\w/;
const CONSUMERS = new Set(['', 'cat', 'tee', 'git', 'gh', 'glab', 'grep', 'egrep', 'fgrep', 'rg', 'head', 'tail', 'wc', 'sort', 'uniq', 'jq', 'base64', 'less', 'more', 'set-content', 'add-content', 'out-file']);
/** The first reason why a read command may not be what the shell runs, or null. */
function unsure(r) {
  if (r.unsure) return r.unsure; if (r.deep) return 'too many substitutions inside each other';
  for (const seg of r.segs) {
    const h = headOf(seg); const p = prog(bare(seg[h] ?? '')); const args = seg.slice(h + 1);
    if (SHELLS.has(p) ? seg.pipe || !args.some((a) => !a.startsWith('-')) || args.some((a) => /^(?:-\w*c\w*|\/[ck]|-command|-encodedcommand|-ec?|-s)$/i.test(a)) : RUNNERS.has(p) || (INTERP.has(p) && args.some((w) => /^(?:-[cep]|--eval|--print|-)$/.test(w)))) return `a command run by ${p}`;
    if (seg.some((w, i) => /^\$env:/i.test(w) || /^\$[\w:]+=/.test(w) || (w === '=' && i > 0 && seg[i - 1].startsWith('$')))) return 'a PowerShell variable';
    if (DYNAMIC.test(bare(seg[h] ?? ''))) return 'a program named by a variable or substitution';
    if (p === 'git' || p.startsWith('git-')) {
      let j = p === 'git' ? h + 1 : h; for (; j < seg.length && j < h + 300 && seg[j].startsWith('-') && seg[j] !== '--'; j++) if (seg[j] === '-c' || seg[j] === '--config-env' || GLOBAL_VALUE.includes(seg[j])) j++;
      const sub = p === 'git' ? (seg[j] ?? '').toLowerCase() : p.slice(4);
      if (BRANCH_SUBS.has(sub) && seg.slice(j + 1, j + 258).some((w) => DYNAMIC.test(w))) return 'a variable or substitution in a git command that can change a branch';
    }
  }
  for (const seg of r.segs) if (xargsPlaceholder(seg)) return 'xargs that puts its input into a git, gh or glab command';
  for (const f of r.feeds) { const p = prog(bare(f.seg[headOf(f.seg)] ?? '')); if (!CONSUMERS.has(p)) return `a here-document or here-string given to ${p}`; }
  if ((r.feeds.length || r.writes || r.segs.some((seg) => WRITERS.has(prog(bare(seg[headOf(seg)] ?? ''))))) && r.segs.some(runsScript)) return 'a script written and run by the same command';
  for (const x of r.subs) { const why = unsure(x); if (why) return why; }
  return null;
}
/** The backstop's answer: why the command cannot be checked reliably, or null. */
function doubtful(command, tool = null, agent = false) {
  const s = String(command ?? ''); const flat = names(s);
  if (!((GIT_WORD.test(flat) && (BRANCH_WORD.test(flat) || (agent && AGENT_WORD.test(flat)))) || (FORGE_WORD.test(flat) && FORGE_CHANGE.test(flat)))) return null;
  if (s.length > 1_000_000) return 'a very long command';
  if (tool !== 'PowerShell' && UNI.test(s) && PS_WORD.test(flat)) return 'Unicode spaces or typographic quotes in a command given to PowerShell';
  for (const literal of tool === 'PowerShell' ? [true] : tool ? [false] : readings(s, null)) { const why = unsure(lex(literal ? literalText(s) : s, literal)); if (why) return why; }
  return null;
}
const encFlag = (w) => { const o = w.toLowerCase().replace(/^\//, '-'); return o === '-ec' || (o.length >= 2 && o[0] === '-' && '-encodedcommand'.startsWith(o)); };
const ENC_IN_TEXT = /(?:^|\s)[-/](?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)(?=\s|$)/i;
/**
 * An encoded PowerShell command (-EncodedCommand, -enc, -e, -ec) that the parser does not decode: anywhere but right after
 * powershell or pwsh at the start of a simple command (after cmd /c, in Start-Process -ArgumentList, from xargs, inside
 * quotes or a substitution). Its text cannot be checked, so it is refused while DevPilot runs. null when there is none.
 */
function encodedHidden(command, tool) {
  const s = String(command ?? ''); const n = names(s); const named = PS_WORD.test(n); const net = s.search(/process\]::start\s*\(|processstartinfo/i);
  if (!named && net < 0 && !/start|saps/i.test(s)) return null;
  // .NET starts a program too: refused when the text names a shell or git, or the call holds a variable or an expression.
  if (net >= 0 && (/(?:^|[^\w.-])(?:powershell|pwsh|cmd|bash|sh|git)(?:\.exe)?(?![\w.-])/i.test(n) || /[$+]/.test(s.slice(net)))) return 'variable';
  let held = false; // a variable or an expression may hold -ec and its text, or the name of PowerShell
  const look = (r) => {
    for (const seg of r.segs) {
      let h = headOf(seg); if ((seg[h] === '&' || seg[h] === '.') && h + 1 < seg.length) h++; // & powershell ..., & $p ...
      const hp = prog(bare(seg[h] ?? '')); const ps = ['powershell', 'pwsh'].includes(hp);
      if (h + 1 < seg.length && (ps ? seg.slice(h + 1).some((w) => DYNAMIC.test(w)) : named && DYNAMIC.test(bare(seg[h] ?? '')))) { held = true; return true; } // powershell $a ..., $p -ec ...
      if (START.has(hp) && startHidden(seg, h)) { held = true; return true; }
      for (let k = h; k < seg.length; k++) {
        // Text that names an encoded flag counts too, also when only shown: it can be run later (x=$(echo ...); $x, iex (Write-Output ...)).
        if (encFlag(seg[k]) ? !(ps && k > h && k + 1 < seg.length) : (/\s/.test(seg[k]) && ENC_IN_TEXT.test(seg[k])) || (seg[k].includes(',') && seg[k].split(',').some(encFlag))) return true; // also a list: -ArgumentList "-NoProfile","-ec","..."
        if (ps && encFlag(seg[k])) k++; // the Base64 text that the parser decodes
      }
    }
    return r.subs.some(look) || r.feeds.some((x) => ENC_IN_TEXT.test(x.text));
  };
  return (tool === 'PowerShell' ? [true] : [false, true]).some((literal) => look(lex(literal ? literalText(s) : s, literal))) ? (held ? 'variable' : 'encoded') : null;
}
const START = new Set(['start-process', 'saps', 'start']);
/** Start-Process with powershell or pwsh and a variable after it, or with a program from a variable or an expression and arguments. */
function startHidden(seg, h) {
  if (seg.some((w, k) => k > h && /(?:^|,)(?:powershell|pwsh)(?:\.exe)?(?:,|$)/i.test(prog(bare(w)))) && seg.slice(h + 1).some((w) => DYNAMIC.test(w))) return true;
  let program; let args = false; let positional = 0;
  for (let k = h + 1; k < seg.length && k < h + 64; k++) {
    const w = seg[k].toLowerCase();
    if (/^-(?:f|fi|fil|file|filep|filepa|filepat|filepath|path|pspath|lp|literalpath)$/.test(w)) { program ??= seg[k + 1] ?? ''; k++; continue; }
    if (w === '-args' || (w.length >= 2 && '-argumentlist'.startsWith(w))) { args = true; k++; continue; }
    if (w.startsWith('-')) continue;
    if (++positional === 1) program ??= seg[k]; else args = true;
  }
  if (seg.paren && !program) return true; // Start-Process -FilePath ('power'+'shell') -ArgumentList ...: the rest of the command follows the expression
  return args && (!program || DYNAMIC.test(program) || program.includes('+') || !!seg.paren);
}
// Commands longer than this that name git, gh or glab are refused before they are read: whatever the parser does with them,
// no slow path can then keep the hook past its time limit, after which Claude Code would let the command run.
const CAP = 65_536;
const tooLong = (c) => { const s = String(c ?? ''); return s.length > CAP && NAMES_GIT.test(names(s).replace(/[{},]/g, '')); };
// The same bound for the state guard: a command over 64 KB that names devpilot (outside a task's working copy or the
// documents, as flat() below leaves them out) is refused before it is read.
// Any shell command over 256 KB is refused: the check for paths into the saved state looks at every word, about 10 µs
// each, so a much longer command could outlast the hook's time limit, after which it would run unchecked.
const HUGE = 4 * CAP;
const tooLongState = (c) => { const s = String(c ?? ''); return s.length > CAP && /devpilot/i.test(flat(s.replace(/[\\`^]\r?\n/g, '').replace(/[{},]/g, ''), true)); };
// Saved state is changed by the engine only, and hooks are started by Claude Code only. This stops mistakes and plain
// attempts. It cannot stop a program that hides what it does, because agents run with the rights of the user.
// The second form sees spellings that put the words together only when the shell runs: quotes, escapes and variables.
// Working copies and documents of the plugin are ordinary work, so they are left out first.
const flat = (c, slash) => String(c).replace(/\\/g, slash ? '/' : '').replace(/["'`^]/g, '').replace(/\/\.(?=\/)/g, '').replace(/\.devpilot\/+(?:worktrees|docs)\/[^\s;|&]*/gi, (w) => (/(^|\/)\.\.(\/|$)|[*?[\]{]/.test(w) ? w : ' '));
const EVENT = '(?:session-start|user-prompt|pre-tool|post-tool|agent-start|agent-stop|pre-compact|config-change|session-end)';
const FORGED_FLAT = new RegExp(String.raw`hooks/+hook(?:\.mjs)?(?![\w.])|^(?=[\s\S]*\b(?:node|hook)\b)(?=[\s\S]*(?:^|[\s=;|&(])${EVENT}(?=$|[\s;|&)]))|\.devpilot/+(?:state|inbox)\b`, 'i');
// A variable set to .devpilot and used later in front of /state or /inbox (d=.devpilot; echo x > $d/state/...). Assignments
// and uses are each found in one pass, so that a long word costs no more than its length.
// One pass over assignments (= and +=), .devpilot and the ends of commands (; and line breaks): a variable assigned in a
// command that also names .devpilot after the assignment counts ($PWD/.devpilot, $(cd .devpilot && pwd), D+=.devpilot).
const STATE_SCAN = /(?<![\w$])\$?(\w{1,256})\s*\+?=|\.devpilot\b|[;\n]/gi;
const USES_STATE = /\$(?:\{(\w{1,256})\}\/*|(\w{1,256})\/+)(?:state|inbox)\b/gi;
function viaVariable(t) {
  if (!/\.devpilot/i.test(t)) return false;
  const first = new Map(); let pending = [];
  for (const m of t.matchAll(STATE_SCAN)) {
    if (m[1] !== undefined) pending.push([m[1].toLowerCase(), m.index]);
    else if (m[0] === ';' || m[0] === '\n') pending = [];
    else { for (const [k, at] of pending) if (!first.has(k)) first.set(k, at); pending = []; }
  }
  if (first.size) for (const m of t.matchAll(USES_STATE)) { const at = first.get((m[1] ?? m[2]).toLowerCase()); if (at !== undefined && at < m.index) return true; }
  return false;
}
// hook.mjs and an event name later in the same simple command, found in one pass.
function forgedRaw(s) {
  if (/\.devpilot[\\/]+(?:state|inbox)\b|devpilot-id\b/i.test(s)) return true;
  if (!/hook\.mjs/i.test(s)) return false;
  let open = false; FORGED.lastIndex = 0;
  for (const m of s.matchAll(FORGED)) { const x = m[0]; if (/^hook\.mjs$/i.test(x)) open = true; else if (/^[|;&\n]$/.test(x)) open = false; else if (open) return true; }
  return false;
}
const forged = (c) => { const s = String(c ?? ''); return forgedRaw(s) || [flat(s, false), flat(s, true)].some((t) => FORGED_FLAT.test(t) || viaVariable(t)); };
const FORGED = /\bhook\.mjs\b|[|;&\n]|\b(?:session-start|user-prompt|pre-tool|post-tool|agent-start|agent-stop|pre-compact|stop|config-change|session-end)\b/gi;

/** An agent of the plugin whose start was not reported is matched to its ticket at its first step. */
function lateStart(ctx, e) {
  if (e.agent_id && active(ctx) && /^devpilot:/.test(String(e.agent_type ?? '')) && !Object.values(ctx.state.workers).some((x) => x.agentId === e.agent_id) && isCoordinator(ctx)) agentStarted(ctx, { agentId: e.agent_id, agentType: e.agent_type });
}
/**
 * A generated agent declares its tools, and the policy can limit each kind of worker. MultiEdit and NotebookEdit count as
 * Edit, PowerShell and Monitor as Bash. Edits, shell commands, WebFetch and WebSearch are checked; Read, Grep and Glob are not.
 */
const outsideTools = (w, tool) => Array.isArray(w.tools) && (w.tools.length > 0 || !!w.policyTools) && !w.tools.includes({ MultiEdit: 'Edit', NotebookEdit: 'Edit', PowerShell: 'Bash', Monitor: 'Bash' }[tool] ?? tool);
const toolsText = (w, tool) => (w.policyTools ? `The policy allows ${w.stage ? 'a stage agent' : `a ${w.role}`} only these tools: ${w.policyTools.join(', ') || 'none'}. ${tool} is not one of them, so say in your result what is missing.` : `Your specialization ${w.profile} does not use ${tool}. Work with the tools it names, or say in your result what is missing.`);
const WEB = ['WebFetch', 'WebSearch'];
// Tools that run a shell command given as tool_input.command. Monitor runs it in the same shell as Bash.
const SHELL = ['Bash', 'PowerShell', 'Monitor'];
const UNCLEAR = (why) => `This command cannot be checked reliably (${why}), and it names a git or gh command that can change a branch or push, which nothing in this session does while DevPilot runs. Write it as plain commands, one per line, without that construct; or, if the user wants it run, they run it in their own terminal.`;
// Claude Code's worktree isolation and EnterWorktree make a worktree and a branch for it.
const WORKTREE_TOOL = 'While DevPilot runs, nothing in this session makes a worktree or a branch, and Claude Code\'s worktree isolation and EnterWorktree make both. DevPilot makes separate working copies for tasks itself, on a detached commit, and only after the user approves task worktrees. Start the agent without isolation, or work in the current folder.';
const last = (ctx, agent) => Object.values(ctx.state.workers).filter((x) => x.agentId === agent).at(-1) ?? null;
const WITHDRAWN = (w) => `Your assignment ${w.id} is over (${w.status}${w.note ? `: ${clip(w.note, 200)}` : ''}). Its work may have been handed to another agent, so change nothing more. Stop and say so in one sentence.`;

/** Hand over what an agent returned, or ask it to correct its answer. */
function finished(ctx, e) {
  const text = e.last_assistant_message ?? ''; const result = parseResult(text); const w = Object.values(ctx.state.workers).find((x) => x.agentId === e.agent_id && ['running', 'reserved'].includes(x.status));
  if (!result && (!w || w.untracked)) { if (w) workerLost(ctx, e.agent_id, 'finished'); return; }
  const own = result && (result.ticket === w?.id || !w || ctx.state.workers[result.ticket]?.agent === w.agent);
  const r = own ? completeWorker(ctx, result.ticket, result, { runtime: true, agentId: e.agent_id, applyStage }) : { accepted: false, reason: `Your final message must contain the JSON result for ${w?.id}.` };
  if (r.accepted || r.final) return;
  const tries = ctx.store.transact((d) => { const x = d.workers[result?.ticket] ?? d.workers[w?.id]; if (!x) return 99; x.corrections = (x.corrections ?? 0) + 1; x.note = clip(r.reason, 600); return x.corrections; });
  if (tries <= 3) return out({ decision: 'block', reason: `DevPilot could not accept the result. ${r.reason}\n\nCorrect it and send the complete JSON block again.` });
  workerLost(ctx, e.agent_id, `no usable result after ${tries - 1} corrections: ${clip(r.reason, 300)}`);
}

const sharedItem = (ctx, w) => { const item = w.status === 'running' && ctx.state.items[w.item]; return item && !item.workspace ? item : null; };
/** In the shared folder, an edit the agent made (reported after it succeeded) tells its changes apart from the user's. */
function noteEdit(ctx, e) {
  const w = Object.values(ctx.state.workers).find((x) => x.agentId === e.agent_id && x.status === 'running' && !x.untracked); const item = w && sharedItem(ctx, w);
  let files = [];
  if (['Bash', 'PowerShell'].includes(e.tool_name)) {
    // Another agent of the shared folder may have saved a file meanwhile: what it edited or its task names stays its own.
    const others = Object.values(ctx.state.workers).filter((x) => x.agentId !== e.agent_id && x.status === 'running' && !x.untracked).map((x) => sharedItem(ctx, x)).filter(Boolean);
    files = (shellAfter(ctx, `${e.agent_id}-${e.tool_use_id ?? ''}`) ?? []).filter((f) => !others.some((o) => (o.edited ?? []).includes(f) || (matchesAny(f, o.files ?? []) && !(item && matchesAny(f, item.files ?? []))))); 
  } else {
    const file = e.tool_input?.file_path ?? e.tool_input?.notebook_path; if (!['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(e.tool_name) || !file) return;
    // The name as it is on disk: an edit of src/Base.mjs is one of src/base.mjs on Windows.
    const real = (p) => { try { return fs.realpathSync.native(p); } catch { return fullPath(p); } };
    files = [toPosix(path.relative(real(ctx.root), real(path.resolve(e.cwd ?? ctx.root, file))))];
  }
  const add = item ? files.filter((f) => !(item.edited ?? []).includes(f)) : [];
  if (add.length) ctx.store.transact((d) => { const i = d.items[item.id]; if (i) i.edited = [...new Set([...(i.edited ?? []), ...add])].slice(-300); });
}

/** True only when the saved summary can be read and says that orchestration is off. */
function inactive(root) {
  try { const s = JSON.parse(fs.readFileSync(path.join(root, '.devpilot', 'state', 'snapshot.json'), 'utf8')); const a = (s.state ?? s).meta?.activation; return !!a && a.status !== 'ACTIVE'; } catch { return false; }
}

const handlers = {
  'session-start'(ctx, e) {
    if (ctx.state.meta.activation?.status !== 'ACTIVE') return;
    const same = continueSession(ctx); // after "/clear" or a resume the same process goes on with a new session ID
    // Plugins, hooks and agents are loaded when a session starts, so this is the moment to confirm what really runs.
    activate(ctx, { sessionStarted: e.source !== 'compact' });
    if (['startup', 'resume'].includes(e.source) && !same && isCoordinator(ctx)) ctx.store.transact((d, emit) => interruptSession(ctx, d, emit));
    if (isCoordinator(ctx)) recordWakeups(ctx); // interrupted agents no longer count as awaited
    // A new, resumed or shortened conversation has not seen the questions: "devpilot next" shows each in full again (CG-2).
    if (isCoordinator(ctx) && ctx.state.meta.shown) ctx.store.transact((d) => { delete d.meta.shown; });
    context('SessionStart', briefing(ctx, e.source));
    // The knowledge model is brought up to date within a second; a refresh already running is not waited for. Never fails the start.
    if (e.source !== 'compact') autoRefreshKnowledge(ctx, { trigger: `session ${e.source ?? 'start'}`, budgetMs: 1000 });
  },

  'user-prompt'(ctx, e) {
    const text = typed(e.prompt); const a = parseAnswer(text);
    // While a session coordinates the project, answers are taken only there. A session started from a command inside it
    // (claude -p "approve ...") is another session and cannot answer for the user.
    const away = a ? notHere(ctx, a.ids, `type the answer again: ${a.answer === 'approved' ? 'approve' : 'reject'} ${a.ids.join(' ')}`) : null;
    if (away) return away.block ? out({ decision: 'block', reason: away.text }) : context('UserPromptSubmit', away.text);
    // W4-14: typed answers recorded in another session since this one last looked are named once, with the way back.
    const elsewhere = a || !isCoordinator(ctx) ? [] : answeredElsewhere(ctx);
    const notice = elsewhere.length ? `Answered in another session: ${elsewhere.join('; ')}. If you did not give these answers, run "devpilot stop" now; what they allowed may have happened already. ` : '';
    if (a) {
      const done = []; const bad = [];
      ctx.store.transact((d, emit) => { for (const id of a.ids) { try { const off = offRelease(ctx, d, id); if (off) { bad.push(off); continue; } const doubt = a.answer === 'approved' && d.approvals[id]?.status === 'pending' ? unclear(d.approvals[id], a.note, d.decisions?.[d.approvals[id].decision]?.options) : null; if (doubt) { bad.push(doubt); continue; } const r = resolveApproval(ctx, d, emit, id, a.answer, { source: 'user-prompt', session: ctx.session, text, note: a.note }); if (r.changed && r.approval.kind === 'release-restriction' && r.approval.status === 'approved') releaseNow(ctx, d, emit, r.approval); (r.changed ? done : bad).push(r.changed ? `${id} (${r.approval.title})${r.waiting ? `, which still needs ${r.waiting} before it counts` : ''}` : closedText(r.approval)); } catch (x) { bad.push(x.message); } } });
      if (a.answer === 'approved' && a.ids.some((id) => ctx.state.approvals[id]?.kind === 'plugin' && ctx.state.approvals[id].status === 'approved')) activate(ctx);
      return context('UserPromptSubmit', `${done.length ? `The user ${a.answer} ${done.join(', ')}. This is recorded. Now run "devpilot next" and continue.` : ''}${bad.length ? ` Not recorded: ${bad.join('; ')}` : ''}`.trim());
    }
    if (active(ctx) && isCoordinator(ctx) && isContinuePrompt(text)) { bump(ctx, 'manualContinues'); context('UserPromptSubmit', `${notice}Run "devpilot next" to continue from the saved state.`); } else if (notice) context('UserPromptSubmit', notice.trim());
  },

  'pre-tool'(ctx, e) {
    const tool = e.tool_name; const input = e.tool_input ?? {}; const agent = e.agent_id ?? null;
    lateStart(ctx, e);
    if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(tool)) {
      const file = input.file_path ?? input.notebook_path; if (!file) return;
      const rel = toPosix(path.relative(fullPath(ctx.root), fullPath(path.resolve(e.cwd ?? ctx.root, file))));
      if ((STATE.test(`/${rel}`) && !(agent ? /^\.devpilot\/worktrees\//i : /^\.devpilot\/(worktrees\/|config\.json$)/i).test(rel)) || ID_FILE.test(rel)) return deny('DevPilot keeps its records here and changes them only itself. Use the "devpilot" command.');
      const w = agent ? settleAgent(ctx, agent, path.resolve(e.cwd ?? ctx.root, file)) ?? last(ctx, agent) : null;
      if ((!w || w.untracked) && /^devpilot:/.test(String(e.agent_type ?? '')) && active(ctx)) return deny('This agent has no current assignment of DevPilot, so it changes nothing. Stop and say so in one sentence.');
      if (!w || w.untracked) return;
      if (w.status !== 'running') return deny(WITHDRAWN(w));
      if (w.role === 'reviewer') return deny('A reviewer does not change files. Report a finding instead.');
      if (outsideTools(w, tool)) return deny(toolsText(w, tool));
      const item = ctx.state.items[w.item];
      // An agent that has not yet shown which ticket it holds may hold another of the same type, so no folder is named.
      const twin = !w.bound && Object.values(ctx.state.workers).some((x) => x.id !== w.id && x.agent === w.agent && x.toolUseId && ['reserved', 'running'].includes(x.status));
      if (item?.workspace && !rel.toLowerCase().startsWith(`${item.workspace}/`.toLowerCase())) return deny(!twin ? `Work on ${item.id} belongs in ${path.join(ctx.root, item.workspace)}. This file is outside it.` : 'Work only in the folder that your packet names. Read your packet first.');
      if (w.stage && !rel.toLowerCase().startsWith('.devpilot/docs/')) return deny('In this stage only documents in .devpilot/docs are written.');
      // A file another task holds in the shared folder until its commit exists is refused when it is written (T8). A shell
      // command is not parsed beforehand: what it changed is found after it, when the work is recorded and at the commit.
      const owner = item && !item.workspace && !w.stage && !matchesAny(rel, item.files ?? []) ? ownerOf(ctx.state, item, rel) : null;
      if (owner) return deny(`${rel} belongs to ${owner.id}, which is not committed yet, so ${item.id} does not change it. If ${item.id} needs a change there, say so in your summary and do not name the file in your result.`);
      return;
    }
    // Fetching or searching the web: refused only for an agent of DevPilot whose policy or specialization leaves it out.
    if (WEB.includes(tool)) {
      if (!agent) return;
      const w = last(ctx, agent); if (!w || w.untracked || !['running', 'reserved'].includes(w.status)) return;
      if (outsideTools(w, tool)) return deny(toolsText(w, tool));
      return;
    }
    if (tool === 'AskUserQuestion') { if (input.answers && Object.keys(input.answers).length) deny('Only the user answers questions. Ask again without answers.'); return; }
    if (['CronCreate', 'ScheduleWakeup', 'SendMessage', 'RemoteTrigger'].includes(tool)) { if (sendsAnswer(input)) deny('An answer to an approval request can only be typed or chosen by the user. It cannot be scheduled or sent.'); return; }
    if (tool === 'EnterWorktree') { if (active(ctx)) deny(WORKTREE_TOOL); return; }
    if (['Agent', 'Task'].includes(tool)) {
      if (input.isolation === 'worktree' && active(ctx)) return deny(WORKTREE_TOOL);
      if (!active(ctx) || !(isCoordinator(ctx) || agent)) return;
      const parent = agent ? Object.values(ctx.state.workers).find((x) => x.agentId === agent && !x.untracked) : null;
      if (parent) return deny('Agents of DevPilot do not start further agents. Do the work yourself, or say in your result what is missing.');
      const r = launchDecision(ctx, { prompt: input.prompt, agentType: input.subagent_type, toolUseId: e.tool_use_id, model: input.model });
      if (!r.allow) deny(r.reason);
      return;
    }
    const shell = SHELL.includes(tool);
    if (shell && String(input.command ?? '').length > HUGE) return deny(`This command is too long to check (more than ${HUGE / 1024} KB), so it is not run. Split it into shorter commands, or write long text with the Write tool; or, if the user wants it run, they run it in their own terminal.`);
    if (shell && tooLongState(input.command)) return deny(`This command is too long to check (more than ${CAP / 1024} KB) and it names devpilot, so it is not run: DevPilot's saved state and hooks are not used from the command line. Split it into shorter commands; or, if the user wants it run, they run it in their own terminal.`);
    if (shell && active(ctx) && tooLong(input.command)) return deny(`This command is too long to check (more than ${CAP / 1024} KB) and it names git, gh or glab, so nothing in this session runs it while DevPilot runs. Split it into shorter commands; or, if the user wants it run, they run it in their own terminal.`);
    const hidden = shell && active(ctx) ? encodedHidden(input.command, tool) : null;
    if (hidden === 'variable') return deny('This command starts PowerShell or another program (directly, with Start-Process or through .NET) with a variable or an expression as the program or among its arguments, which may hold an encoded command that cannot be checked, so nothing in this session runs it while DevPilot runs. Write the command out in plain text; or, if the user wants it run, they run it in their own terminal.');
    if (hidden) return deny('This command gives PowerShell an encoded command in a way that cannot be decoded and checked, so nothing in this session runs it while DevPilot runs. Write the PowerShell command out in plain text; or, if the user wants it run, they run it in their own terminal.');
    const change = shell && active(ctx) ? branchChange(input.command, 0, false, false, tool) : null;
    const unclear = shell && active(ctx) ? doubtful(input.command, tool) : null;
    // Text after a here-document without its exact end line is read as commands; the reason says what is wrong with it.
    if (change && /^a here-(?:document|string)/.test(unclear ?? '')) return deny(UNCLEAR(unclear));
    // While pushing or pull requests are restricted, nothing in any session makes, merges, reopens or changes a pull request
    // (DP-028). A restriction the user set holds also while DevPilot is off, so stepping back does not release it; then a
    // push is refused too when the user restricted pushing, and a command whose git or gh part cannot be read.
    const off = shell && !active(ctx) ? userDeliveryRestriction(ctx.state) : null;
    const limit = shell && active(ctx) && !change ? deliveryRestriction(ctx.state) : off;
    if (limit) {
      const push = off && restricted(ctx.state, 'push')?.owner === 'user' ? restricted(ctx.state, 'push') : null;
      prKinds = true; pushStops = !off || !!push; let pr = null; try { pr = branchChange(input.command, 0, false, false, tool); } finally { prKinds = false; pushStops = true; }
      const how = (r) => (r.owner === 'user' ? `Only the user releases it: devpilot restrict release ${r.id} --reason "<why>", then they type the approval${off ? '. This works while DevPilot is off too' : ''}.` : `When it works again: devpilot restrict clear ${r.id ?? r.operation} --evidence "<what shows it>"`);
      const unseen = 'DevPilot cannot stop what the user runs in their own terminal, and it does not see scripts, MCP tools or web requests it does not recognise.';
      if (pr === 'pr') return deny(`No pull request is made, merged, reopened or changed while ${restrictionText(limit)} is in force. ${how(limit)} ${unseen}`);
      if (push && pr === 'push') return deny(`Nothing is pushed while ${restrictionText(push)} is in force. ${how(push)} ${unseen}`);
      if (off && (['unclear', 'brace', 'command', 'branch'].includes(pr) || doubtful(input.command, tool))) return deny(`While ${restrictionText(limit)} is in force, a git, gh or glab command that cannot be read fully is not run, because it could push or change a pull request. ${how(limit)}`);
    }
    if (change === 'push') return deny('Nothing in this session pushes while DevPilot runs: DevPilot delivers verified work through its own approved path. gh pr create pushes too unless --head names a branch that is pushed already. If you want to push yourself, do it in your own terminal.');
    if (change === 'unclear') return deny(UNCLEAR('the git or gh subcommand comes from a variable, a substitution or an expression'));
    if (change === 'brace') return deny(UNCLEAR('bash brace expansion where git or gh, its subcommand or the arguments of a git command that can change a branch stand'));
    if (change === 'command') return deny('This git or gh command runs a command named in an option or setting (an alias, a hook folder, an upload or receive program, an SSH command and the like), which could change a branch or push, so nothing in this session runs it while DevPilot runs. If the user wants it, they run it in their own terminal.');
    if (change) return deny('DevPilot keeps working on the branch that is checked out, and nothing in this session creates, switches, renames or deletes a branch, makes a worktree or moves other branches by command while it runs (DevPilot makes separate working copies for tasks itself, only after the user approves them). If another branch is needed, the user creates and checks it out in their own terminal; work then continues there.');
    if (unclear) return deny(UNCLEAR(unclear));
    if (shell && active(ctx) && startsSession(input.command)) return deny('Starting another Claude Code session from a command is not allowed while DevPilot runs: nobody would coordinate it, and it could answer approvals that only the user gives. Do the work in this session.');
    // Also while DevPilot is not running, as long as a request waits for the user or a restriction of the user is in force:
    // such a session could type an answer that only the user gives (W4-11, W4-12).
    if (shell && !active(ctx) && (Object.values(ctx.state.approvals).some((a) => a.status === 'pending') || (ctx.state.meta.activation?.restrictions ?? []).some((r) => r.owner === 'user')) && startsSession(input.command)) return deny('Starting another Claude Code session from a command is not allowed in this project while a request waits for the user or a restriction of the user is in force, also while DevPilot is off: it could type an answer that only the user gives. Do the work in this session.');
    if (shell && (forged(input.command) || reachesState(input.command, e.cwd, ctx.root, 0, !!agent))) return deny('Saved state and hooks of DevPilot are not used from the command line. To read, use "devpilot show" or "devpilot log". Only the user can approve.');
    if (shell && agent) {
      // Where the agent works, or its packet, shows its ticket. A command that names another copy proves nothing.
      const c = String(input.command ?? ''); let w = e.cwd ? settleAgent(ctx, agent, path.resolve(e.cwd)) : null; if (!w?.bound) w = settleAgent(ctx, agent, c, { packetOnly: true }) ?? w; w = w ?? last(ctx, agent); const ours = /^devpilot:/.test(String(e.agent_type ?? ''));
      if ((!w || w.untracked) && !(ours && active(ctx))) return;
      if (w && !w.untracked && w.status !== 'running') return deny(WITHDRAWN(w));
      if (w && !w.untracked && outsideTools(w, tool)) return deny(toolsText(w, tool));
      if (branchChange(c, 0, false, true, tool) || doubtful(c, tool, true)) return deny('DevPilot makes commits and pushes itself after verification. Leave your changes in the working folder.');
      if (/\bdevpilot\b(?!\s+(capability\s+run|status|show|help))/.test(c.replace(/\.devpilot|devpilot-/g, ''))) return deny('Only the coordinator runs this command. Report your result in your final message.');
      if (tool !== 'Monitor' && w && !w.untracked && sharedItem(ctx, w)) { try { shellBefore(ctx, `${agent}-${e.tool_use_id ?? ''}`); } catch { /* without a note the command's files count as the user's */ } }
    }
  },

  'post-tool'(ctx, e) {
    if (e.agent_id) { lateStart(ctx, e); touchWorker(ctx, e.agent_id); noteEdit(ctx, e); }
    // Reading its packet shows which ticket an agent holds. Reading other files shows nothing about that.
    if (e.agent_id && e.tool_name === 'Read' && e.tool_input?.file_path) { settleAgent(ctx, e.agent_id, path.resolve(e.cwd ?? ctx.root, String(e.tool_input.file_path)), { packetOnly: true }); return; }
    if (['Agent', 'Task'].includes(e.tool_name)) { if (active(ctx)) agentLaunched(ctx, { toolUseId: e.tool_use_id, agentId: e.tool_response?.agentId ?? null }); return; }
    if (e.tool_name !== 'AskUserQuestion') return;
    const answers = e.tool_response?.answers ?? {}; const told = [];
    const asked = Object.keys(answers).map((q) => /\b(A-\d{1,6})\b/.exec(q)?.[1]).filter((id) => ctx.state.approvals[id]);
    const away = asked.length ? notHere(ctx, asked, 'answer the question again') : null; if (away) return context('PostToolUse', away.text);
    for (const [q, v] of Object.entries(answers)) {
      // The question has to show what is approved: the ID and the title. Other dialogs never count as an approval.
      const id = /\b(A-\d{1,6})\b/.exec(q)?.[1]; const ap = ctx.state.approvals[id]; if (!ap || !plain(q).includes(plain(ap.title))) continue;
      // An agent puts the dialog together. The scope's title is the same for every plan, and a design, a deployment, a
      // weaker policy or an accepted security risk needs the user's own words, so none of them is answered in a dialog.
      if (typedOnly(ap.kind)) { told.push(`not ${id}: ${TYPED_ONLY[ap.kind]} is approved only by typing "approve ${id}"`); continue; } const value = [v].flat().join(', ');
      const yes = /^\s*approved?\b/i.test(value); const no = /^\s*(reject|decline)d?\b/i.test(value); if (!yes && !no) continue;
      // "Approve (Recommended)" is the recommended answer, not the answer "(Recommended)" (TS-17); "Approve OK (Recommended)" is OK (TS-18).
      const note = value.replace(/^\s*(approve|reject|decline)d?[\s:,-]*/i, '').replace(/\s*\(recommended\)\s*$/i, '');
      if (yes && unclear(ap, note, ctx.state.decisions?.[ap.decision]?.options)) continue;
      try { ctx.store.transact((d, emit) => { const r = resolveApproval(ctx, d, emit, id, yes ? 'approved' : 'rejected', { source: 'user-question', session: ctx.session, text: `${q} → ${value}`, note }); told.push(r.changed ? `${id} ${r.approval.status}` : `not ${closedText(r.approval)}`); }); } catch (x) { told.push(`not ${id}: ${x.message}`); }
    }
    if (told.length) context('PostToolUse', `Recorded: ${told.join(', ')}. Run "devpilot next".`);
  },

  'tool-failed'(ctx, e) {
    if (e.agent_id && ['Bash', 'PowerShell'].includes(e.tool_name)) return noteEdit(ctx, e); // a failing command may have changed files too
    if (active(ctx) && ['Agent', 'Task'].includes(e.tool_name)) launchFailed(ctx, e.tool_use_id);
  },
  // SubagentStart has no model field in the documented input. If Claude Code ever sends one, it is recorded as reported.
  'agent-start'(ctx, e) { if (active(ctx) && isCoordinator(ctx)) agentStarted(ctx, { agentId: e.agent_id, agentType: e.agent_type, model: typeof e.model === 'string' ? e.model : null }); },

  'agent-stop'(ctx, e) {
    // Kept until the result is handed over. If the state is locked too long or this process is stopped, the next step uses the file.
    const box = path.join(ctx.root, '.devpilot', 'inbox'); const file = path.join(box, `${String(e.agent_id ?? '').replace(/[^\w-]/g, '_')}.json`);
    if (!Object.values(ctx.state.workers).some((x) => x.agentId === e.agent_id && !x.untracked) && !parseResult(e.last_assistant_message)) return finished(ctx, e);
    fs.mkdirSync(box, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ agentId: e.agent_id, pid: process.pid, at: nowIso(), text: e.last_assistant_message ?? '' }));
    try { finished(ctx, e); } catch (x) {
      if (x.code === 'LOCKED') throw x; // the file stays for the next step
      workerLost(ctx, e.agent_id, `its result could not be used: ${clip(x.message, 300)}`); fs.rmSync(file, { force: true }); throw x;
    }
    fs.rmSync(file, { force: true });
  },
  'pre-compact'(ctx) { if (active(ctx)) saveCheckpoint(ctx, 'before the conversation was shortened', 'State checked before the conversation is shortened'); },
  stop(ctx) {
    if (active(ctx) && isCoordinator(ctx)) applyInbox(ctx);
    const r = stopDecision(ctx); const mine = active(ctx) && isCoordinator(ctx); if (mine) desktopNotices(ctx);
    const news = mine ? takeNotices(ctx, 'chat').map((n) => n.text) : [];
    if (r.block || news.length) out({ ...(r.block ? { decision: 'block', reason: r.reason } : {}), ...(news.length ? { systemMessage: `DevPilot\n${news.slice(0, 8).map((t) => `- ${t}`).join('\n')}${news.length > 8 ? `\n- and ${news.length - 8} more: /devpilot:status` : ''}` } : {}) });
  },
  'config-change'(ctx) { if (active(ctx)) activate(ctx); },
  'session-end'(ctx, e) { if (active(ctx) && e.reason !== 'clear') { ctx.store.transact((d, emit) => { if (d.meta.coordinator?.session === ctx.session) interruptSession(ctx, d, emit); }); releaseCoordinator(ctx, `session ended (${e.reason ?? 'unknown'})`); } },
};

// The watchdog. A shell command longer than 16 KB is checked by a copy of this hook in a child process, which is stopped
// after 8 seconds: no slow path then keeps the hook past Claude Code's time limit (15 seconds), after which the command
// would run unchecked. A check that does not finish in time refuses the command, for every caller. The child is marked by
// both an argument and an environment variable, so it never starts another child. This process waits for the child
// without blocking, so its own timer answers at 8 seconds even when the stopped child or a process it started still holds
// its pipes open (HS-1). DEVPILOT_HOOK_TEST_DELAY_MS (in milliseconds) is for tests only: it makes such a child wait first,
// to show that the timeout refuses; DEVPILOT_HOOK_TEST_HOLD_MS makes it first start a process that keeps its pipes open.
const WATCH_OVER = 16_384; const WATCH_MS = 8_000; const WATCH_BUFFER = 64 * 1024 * 1024;
const CHILD = process.argv[3] === '--watched' && process.env.DEVPILOT_HOOK_CHILD === '1';
const TIMED_OUT = 'This command could not be checked in time, so it is not run. Split it into shorter commands; or, if the user wants it run, they run it in their own terminal.';
const LOCK_HELD = 'DevPilot could not check this step (its state is locked, for example while an extension runs). Try again in a moment.';
/** Time marks on stderr, only when DEVPILOT_HOOK_TRACE is 1: milliseconds since the process started, to find where a hook run waits. */
const trace = process.env.DEVPILOT_HOOK_TRACE === '1' ? (mark) => { try { fs.writeSync(2, `devpilot-trace ${CHILD ? 'child' : 'hook'} ${mark} ${Math.round(performance.now())}\n`); } catch { /* tracing never fails the hook */ } } : () => {};
/** The watchdog's child while it runs. */
let watching = null;
/** Stops the watchdog's child, without waiting for it or its pipes. */
function letGo(child) { if (!child) return; try { child.kill('SIGKILL'); } catch { /* already gone */ } for (const s of [child.stdin, child.stdout, child.stderr]) s?.destroy(); child.unref(); }
/** Ends this process once what it has written is out, without waiting for a stopped check, its pipes or the input. */
function endNow(code = 0) { letGo(watching); const quit = () => process.exit(code); process.stdout.write('', quit); setTimeout(quit, 1_000).unref(); }
/** Resolves to false when the command is checked in this process, true when the child answered, 'ended' when it was refused at the time limit. */
function watched(raw, e, root) {
  if (CHILD || process.argv[2] !== 'pre-tool' || !SHELL.includes(e.tool_name) || String(e.tool_input?.command ?? '').length <= WATCH_OVER) return false;
  return new Promise((resolve) => {
    let child = null; let done = false; let size = 0; const out = []; const err = [];
    const finish = (status, signal, late) => {
      if (done) return; done = true; clearTimeout(timer);
      // The hook's own limit answered already: nothing more is written, so the output stays one answer.
      if (said) { letGo(child); watching = null; return resolve('ended'); }
      // An agent of DevPilot whose check waited for the state lock is told so, as in process.
      if (late || signal || status === null) {
        deny(/^devpilot:/.test(String(e.agent_type ?? '')) && fs.existsSync(path.join(root, '.devpilot', 'state', 'state.lock')) ? LOCK_HELD : TIMED_OUT); trace('watch-refused');
        letGo(child); watching = null;
        return resolve('ended');
      }
      watching = null; if (out.length) process.stdout.write(Buffer.concat(out)); if (err.length) process.stderr.write(Buffer.concat(err)); process.exitCode = status; trace('watch-answered');
      resolve(true);
    };
    const timer = setTimeout(() => finish(null, null, true), WATCH_MS);
    trace('watch-start');
    try { child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'pre-tool', '--watched'], { windowsHide: true, env: { ...process.env, DEVPILOT_HOOK_CHILD: '1' } }); watching = child; } catch { return finish(null, null, true); }
    const take = (list) => (b) => { size += b.length; if (size > WATCH_BUFFER) finish(null, null, true); else list.push(b); };
    child.stdout.on('data', take(out)); child.stderr.on('data', take(err));
    child.on('error', () => finish(null, null, true)); child.on('close', (code, signal) => finish(code, signal, false));
    child.stdin.on('error', () => { /* a child that ends early answers through close */ }); child.stdin.end(raw);
  });
}
if (CHILD && Number(process.env.DEVPILOT_HOOK_TEST_HOLD_MS) > 0) spawn(process.execPath, ['-e', `setTimeout(() => {}, ${Math.min(Number(process.env.DEVPILOT_HOOK_TEST_HOLD_MS), 60_000)})`], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }).unref();
if (CHILD && Number(process.env.DEVPILOT_HOOK_TEST_DELAY_MS) > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(Number(process.env.DEVPILOT_HOOK_TEST_DELAY_MS), 60_000));
// The tools of an agent of the plugin that are refused when its step cannot be checked.
const GUARDED = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Bash', 'PowerShell', 'Monitor', ...WEB];
/**
 * PV-13: the saved state cannot be used. It cannot be loaded (an unreadable journal entry, a newer schema), or this copy had
 * a state of its own and the saved one does not carry its ID. Nothing is recorded then. Unless the last checked state shows
 * DevPilot clearly off (turned off, with no restriction of the user and no request waiting, as for W4-11), nothing in any
 * session pushes, commits or otherwise changes the history or a branch, changes a pull request, starts another Claude Code
 * session or writes to .devpilot; an agent of the plugin changes nothing. Reading, "devpilot doctor" and "devpilot status"
 * stay allowed. Until the state carries a check of its own (DP-027b), a state that only says it is off is believed.
 */
const clearlyOff = (s) => { const a = s?.meta?.activation; return !!a && a.status !== 'ACTIVE' && ![a.restrictions].flat().some((r) => r?.owner === 'user') && !Object.values(s.approvals ?? {}).some((q) => q?.status === 'pending'); };
const STOPPED = 'The user runs "devpilot doctor" in their own terminal to see what is wrong and how to go on.'; const STOPPED_WAY = STOPPED;
/** SS-11: a separate repository with settings but no saved state, or a copied state, inside a project. Its guards apply; nothing is recorded. */
const insideHead = (root, inside) => `The folder ${redact(inside)} is inside the DevPilot project in ${redact(root)} without being a set-up project of its own (a separate repository with settings but no saved state, or a saved state that came from elsewhere), so that project's guards apply here`;
const INSIDE_WAY = 'Nothing here is recorded for that project. To make this folder a project of its own, the user runs "devpilot init" in it.';
/** Why the state cannot be used, as a session is told it. The restore command is not named: only the user decides to go back. */
const stoppedText = (s) => (s.code === 'JOURNAL_CORRUPT' ? (/unreadable entry after sequence \S+/.exec(s.message) ? `its journal has an ${/unreadable entry after sequence \S+/.exec(s.message)[0]}` : 'its journal is missing or shorter than it was') : s.code === 'SCHEMA_NEWER' ? s.message : `it cannot be read (${s.code})`);
function unusable(ctx, e, l, why, head = null, way = STOPPED) {
  // "Off" is believed only when the unread part of the journal says nothing about activation, restrictions or requests (SS-1).
  if (clearlyOff(l.state) && !l.stopped?.unread) return;
  const reason = head ?? `DevPilot cannot use its saved state (${clip(redact(why), 300)})`;
  if (event === 'session-start') return out({ systemMessage: `${reason}. Until that is put right, pushes, commits, branch changes, other sessions started from a command and changes to .devpilot are refused in this project. ${way}` });
  if (event === 'user-prompt') { if (parseAnswer(typed(e.prompt))) out({ decision: 'block', reason: `${reason}, so this answer was not recorded. Nothing was approved or rejected. ${way} Then type the answer again.` }); return; }
  if (event === 'post-tool') { if (e.tool_name === 'AskUserQuestion' && Object.keys(e.tool_response?.answers ?? {}).some((q) => /\bA-\d{1,6}\b/.test(q))) context('PostToolUse', `Not recorded: ${reason}. Nothing was approved or rejected. ${way}`); return; }
  if (event !== 'pre-tool') return;
  const tool = e.tool_name; const input = e.tool_input ?? {}; const no = (what) => deny(`${reason}, so ${what}. ${way}`);
  if (/^devpilot:/.test(String(e.agent_type ?? '')) && GUARDED.includes(tool)) return no('this agent changes nothing. Stop and say so in one sentence');
  if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(tool)) {
    const file = input.file_path ?? input.notebook_path; if (!file) return;
    const rel = toPosix(path.relative(fullPath(ctx.root), fullPath(path.resolve(e.cwd ?? ctx.root, file))));
    // The user's own session may still put its settings right; they hold no restriction and no approval.
    if ((STATE.test(`/${rel}`) && !(!e.agent_id && /^\.devpilot\/config\.json$/i.test(rel))) || ID_FILE.test(rel)) return no('nothing in .devpilot and no copy ID is changed');
    return;
  }
  if (tool === 'AskUserQuestion') { if (input.answers && Object.keys(input.answers).length) deny('Only the user answers questions. Ask again without answers.'); return; }
  if (['CronCreate', 'ScheduleWakeup', 'SendMessage', 'RemoteTrigger'].includes(tool)) { if (sendsAnswer(input)) deny('An answer to an approval request can only be typed or chosen by the user. It cannot be scheduled or sent.'); return; }
  if (tool === 'EnterWorktree' || (['Agent', 'Task'].includes(tool) && input.isolation === 'worktree')) return no('no worktree is made');
  if (!SHELL.includes(tool)) return;
  const c = String(input.command ?? '');
  if (c.length > HUGE || tooLong(c) || tooLongState(c)) return no('a command this long is not run');
  if (encodedHidden(c, tool)) return no('a command whose PowerShell part cannot be read is not run');
  if (/\bdoctor\b[^;&|]*--(?:restore-snapshot|repair)/i.test(c)) return no('its saved state is not put back from this session');
  let change = null; prKinds = true; try { change = branchChange(c, 0, false, true, tool); } finally { prKinds = false; pushStops = true; }
  change ||= branchChange(c, 0, false, false, tool);
  if (change || doubtful(c, tool, true)) return no('nothing in this session pushes, commits or otherwise changes the history or a branch, or changes a pull request');
  if (startsSession(c)) return no('no other Claude Code session is started from a command');
  if (forged(c) || reachesState(c, e.cwd, ctx.root, 0, !!e.agent_id)) return no('its saved state and hooks are not used from the command line');
}
/**
 * SS-13: "devpilot init" run by a session for a folder below a project with a saved state would make a project of its own
 * there, outside that project's restrictions. Only the user sets one up, in their own terminal. Setting up the project
 * itself again stays allowed. A command that changes folder first cannot be told apart, so it counts. Only a command that
 * starts with devpilot is read here; "devpilot init" itself refuses a session for such a folder, however it is called (SS-14).
 */
const INIT = /(?:^|[;&|(\n]\s*)(?:(?:sudo|env|npx|&)\s+)*(?:node(?:\.exe)?\s+)?["']?(?:[^\s"';&|]*[\\/])?devpilot(?:\.mjs|\.cmd|\.ps1)?["']?\s+(?:[^;&|\n]*\s)?["']?init\b/i;
function initsBelow(c, cwd, root) {
  if (!INIT.test(c)) return false;
  if (/(?:^|[;&|(\s])(?:cd|pushd|popd|chdir|set-location|push-location|sl)(?:\s|$)/i.test(c)) return true;
  const m = /--root(?:=|\s+)("[^"]*"|'[^']*'|\S+)/.exec(c); const target = path.resolve(cwd ?? root, m ? m[1].replace(/^["']|["']$/g, '') : '.');
  return path.relative(fullPath(root), fullPath(target)) !== '';
}
const NESTED_INIT = 'A new DevPilot project is not set up from a session inside another project: it would stand outside that project\'s restrictions. If a separate project is wanted here, the user runs "devpilot init" in their own terminal.';
// Shorter than the time limits in hooks.json, so that a hook can still say what went wrong.
const WAIT = { 'user-prompt': 40_000, 'agent-stop': 40_000 };
const event = process.argv[2]; let root = null; let e = {};
/**
 * HS-1: the hook's own limit. While a PreToolUse hook waits, for its input from Claude Code or for the watchdog's child,
 * it answers by itself 12 seconds after it started, before Claude Code's 15 seconds, after which the step would go ahead
 * unchecked. In a DevPilot project the step is refused then; elsewhere the hook ends without a word, as it always does
 * there. Work that runs in this process (Node.js starting, a check of a command of 16 KB or less) is not covered: a timer
 * cannot answer while it runs. DEVPILOT_HOOK_TEST_STALL_MS is for tests only and can only make the limit shorter.
 */
const STALL_MS = Math.min(12_000, Number(process.env.DEVPILOT_HOOK_TEST_STALL_MS) > 0 ? Number(process.env.DEVPILOT_HOOK_TEST_STALL_MS) : 12_000);
function stalled() {
  trace('stalled');
  let at = root; if (!at) { try { at = (projectRoot(process.cwd()) ?? (process.env.CLAUDE_PROJECT_DIR ? projectRoot(process.env.CLAUDE_PROJECT_DIR) : null))?.root ?? null; } catch { at = null; } }
  if (at && !said) deny(TIMED_OUT);
  endNow(0);
}
// Counted from the start of the process (performance.now()), so that the time Node.js takes to start counts too.
const stall = event === 'pre-tool' && !CHILD ? setTimeout(stalled, Math.max(0, STALL_MS - performance.now())) : null; stall?.unref();
/** The event as Claude Code sends it, read without blocking, so that the hook's own limit can answer meanwhile. */
const input = () => new Promise((resolve, reject) => {
  const parts = []; process.stdin.on('data', (b) => parts.push(b)); process.stdin.on('error', reject);
  process.stdin.on('end', () => { try { process.stdin.destroy(); } catch { /* already closed */ } resolve(Buffer.concat(parts).toString('utf8')); });
});
trace('start');
try {
  const raw = await input(); e = raw.trim() ? JSON.parse(raw) : {}; trace('input');
  // A project whose settings file is gone still has its saved state, and that state stops work as one that cannot be read (SS-4, SS-9).
  const found = projectRoot(e.cwd ?? process.cwd()) ?? (process.env.CLAUDE_PROJECT_DIR ? projectRoot(process.env.CLAUDE_PROJECT_DIR) : null);
  root = found?.root ?? null; trace('root');
  if (root && handlers[event]) { const w = await watched(raw, e, root); if (w === 'ended') { clearTimeout(stall); endNow(0); } else if (!w) hookIn(found, raw); }
} catch (err) {
  failed(err);
}
clearTimeout(stall); trace('done');
/** Runs the hook in the project found. A saved state that came with a copied folder inside another project is ignored, and that project's guards apply there (SS-11). */
function hookIn(found, raw) {
  root = found.root; const noSettings = !!found.noSettings; const inside = found.inside ?? null;
  { const ctx = createContext(root, { session: e.session_id }); ctx.store.lockWaitMs = CHILD ? 5_000 : WAIT[event] ?? 8_000; /* a child gives up on the lock before the watchdog stops it */ if (ctx.store.exists) {
    // State that cannot be loaded, or that is not this copy's own although this copy had one, stops work (PV-13).
    const l = ctx.store.loadAny(); const copy = copyOf(ctx, l.state);
    let settings = noSettings ? 'its settings file .devpilot/config.json is missing' : null; if (!settings) { try { void ctx.config; } catch (x) { settings = `its settings file .devpilot/config.json cannot be used: ${x.message}`; } }
    if (copy !== 'foreign' && event === 'pre-tool' && SHELL.includes(e.tool_name) && initsBelow(String(e.tool_input?.command ?? ''), e.cwd, root)) deny(NESTED_INIT);
    else if (copy !== 'foreign' && (l.stopped || copy === 'changed' || settings || inside)) {
      const why = l.stopped ? stoppedText(l.stopped) : copy === 'changed' ? 'this copy of the project had a saved state of its own, and the saved state now in .devpilot does not carry its ID' : settings;
      const head = why ? null : insideHead(root, inside);
      try {
        unusable(ctx, e, l, why, head, head ? INSIDE_WAY : STOPPED);
        // Where nothing was refused or said, the problem is still shown to the user, without blocking, as a failed hook is.
        if (!said) { process.stderr.write(`DevPilot hook "${event}" failed: ${head ? `${head}. ${INSIDE_WAY}` : `DevPilot cannot use its saved state (${redact(why)})`}\n`); process.exitCode = 1; }
      } catch (x) {
        // A check that fails here refuses what it guards, for every session; it never lets it through.
        const why = `DevPilot cannot use its saved state, and this step could not be checked (${clip(redact(x.message), 200)}). ${STOPPED_WAY}`;
        if (event === 'pre-tool' && [...GUARDED, 'EnterWorktree', 'Agent', 'Task'].includes(e.tool_name)) deny(why);
        else if (event === 'user-prompt' && looksLikeAnswer(typed(e.prompt))) out({ decision: 'block', reason: `${why} Nothing was approved or rejected.` });
        else throw x;
      }
    }
    else if (copy === 'own') { if (event === 'session-start') markPlace(ctx, l.state); handlers[event](ctx, e); }
    else if (projectRoot(path.dirname(root))) { const up = projectRoot(path.dirname(root)); return hookIn({ ...up, inside: up.inside ?? root }, raw); }
    // State that came with a cloned or copied repository was not approved here. Nothing is done with it.
    // The copy ID of an active project is gone or changed: an agent of the plugin changes nothing until "devpilot doctor" has looked.
    else if (event === 'pre-tool' && l.state.meta?.copy && l.state.meta.activation?.status === 'ACTIVE' && /^devpilot:/.test(String(e.agent_type ?? '')) && GUARDED.includes(e.tool_name)) deny('The saved state of DevPilot does not match this copy of the project any more, so this agent changes nothing. Stop and say so; the user runs "devpilot doctor".');
    else if (event === 'session-start') out({ systemMessage: 'DevPilot: the saved state in .devpilot did not come from this copy of the project, so it is ignored. To work here, delete .devpilot/state and run /devpilot:start.' });
  } }
}
function failed(err) {
  try { if (root) { const f = path.join(root, '.devpilot', 'logs', 'hooks.log'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, `${nowIso()} ${event}: ${redact(clip(err.stack ?? err.message, 1500)).replace(/\n\s*/g, ' | ')}\n`); } } catch { /* nothing else can be done here */ }
  process.stderr.write(`DevPilot hook "${event}" failed: ${redact(err.message)}\n`);
  // An agent of the plugin whose step could not be checked does not change anything, unless the last saved summary shows
  // that DevPilot is not active here. Other tools and the user's own work go on.
  if (event === 'pre-tool' && root && !inactive(root) && e.agent_id && /^devpilot:/.test(String(e.agent_type ?? '')) && GUARDED.includes(e.tool_name)) deny(`DevPilot could not check this step (${clip(redact(err.message), 200)}). ${err.code === 'LOCKED' ? 'Try again in a moment.' : 'Stop and say so in one sentence. The user can run "devpilot doctor".'}`);
  // An approval typed while DevPilot's state is locked (an extension run holds it) cannot be recorded. The prompt is held
  // back with the reason, so the answer is not taken as given; the user types it again once the work is done.
  else if (event === 'user-prompt' && err.code === 'LOCKED' && looksLikeAnswer(typed(e.prompt))) out({ decision: 'block', reason: 'DevPilot could not record this answer: its state is locked, for example while an extension runs. Nothing was approved or rejected. Type the answer again when that work is done.' });
  else process.exitCode = 1; // shown to the user, does not block
}
