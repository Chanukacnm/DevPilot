// Migration governance. Finds the migration files of common tools, reads every statement for destructive operations and
// says what a change needs before it goes anywhere: the user's typed approval of exactly this content for anything
// destructive or for an edit to migration history, and, when the project configures one, a passing run of its own
// verification command against a disposable development database.
//
// DevPilot never connects to a database, never reads .env files or secret values, never takes a backup and never writes
// a down migration. It reports what exists: a missing way back is reported as missing.
import fs from 'node:fs';
import path from 'node:path';
import { clip, fail, hashOf, matchesAny, nowIso, redact, sha256, toPosix, uniq } from './util.mjs';
import { requestApproval } from './approvals.mjs';
import { addBlocker, openBlockers } from './blockers.mjs';
import { byUser } from './policy.mjs';
import { execute } from './testing.mjs';

const MAX_FILE = 2 * 1024 * 1024; const MAX_FILES = 20_000; const MAX_OPS = 40; const RUNS_KEPT = 20; const HISTORY = 20; const RECORDS = 500;

/** What each operation does. `approval`: it needs the user's typed approval. `dataLoss`: a backup is needed first. */
export const OPERATIONS = Object.freeze({
  'drop-table': { approval: true, dataLoss: true, text: 'drops a table with all its rows' },
  'drop-schema': { approval: true, dataLoss: true, text: 'drops a schema or database with everything in it' },
  'drop-column': { approval: true, dataLoss: true, text: 'drops a column and its values' },
  truncate: { approval: true, dataLoss: true, text: 'deletes every row of a table' },
  'delete-all': { approval: true, dataLoss: true, text: 'deletes rows without a condition, so every row goes' },
  'update-all': { approval: true, dataLoss: true, text: 'rewrites every row: an update without a condition' },
  'type-change': { approval: true, dataLoss: true, text: 'changes a column type. The current type is not read here, so it counts as narrowing, which can cut values or fail' },
  rename: { approval: true, dataLoss: false, text: 'renames a table or column. Code that still uses the old name stops working' },
  'not-null': { approval: true, dataLoss: false, text: 'makes a column required without a default. It fails on existing rows without a value' },
  'drop-object': { approval: false, dataLoss: false, text: 'drops an index, constraint, view or other object. No rows are lost, but behaviour or speed can change' },
  // A "down" marker that the tool does not honour hides nothing: the statements after it run with the migration, so they
  // are counted, and the file needs a typed approval because its author meant them as a way back, not as a change.
  'down-part': { approval: true, dataLoss: false, text: 'has statements after a "down" marker that its tool runs with the rest of the file, so they count as part of the change' },
});

// ---- finding migration files -------------------------------------------------------------------------------------------

const SKIP = /(?:^|\/)(?:node_modules|vendor|\.devpilot|\.git|dist|build|out|target|bin|obj|\.venv|venv|__pycache__)\//;
// File paths are short, so these run on names only, never on file content.
const RULES = [
  ['prisma', /(?:^|\/)prisma\/migrations\/[^/]+\/migration\.sql$/],
  ['golang-migrate', /(?:^|\/)\d+_[^/]+\.(?:up|down)\.sql$/],
  ['flyway', /(?:^|\/)(?:[VU]\d+(?:[._]\d+)*|R)__[^/]+\.sql$/],
  ['liquibase', /(?:^|\/)(?:db\.)?changelog[^/]*\.(?:xml|ya?ml|json|sql)$|(?:^|\/)(?:changelogs?|changesets?)\/[^/]+\.(?:xml|ya?ml|json|sql)$/i],
  ['rails', /(?:^|\/)db\/migrate\/\d+_[^/]+\.rb$/],
  ['alembic', /(?:^|\/)(?:alembic|migrations)\/versions\/[^/]+\.py$/],
  ['django', /(?:^|\/)migrations\/\d{4}_[^/]+\.py$/],
  ['ef-core', /(?:^|\/)Migrations\/[^/]+\.cs$/],
  ['js', /(?:^|\/)(?:db\/)?migrations?\/[^/]+\.[cm]?[jt]s$/],
  ['sql', /(?:^|\/)(?:migrations?|migrate|db\/migrations?|schema\/migrations?|sql\/migrations?)\/(?:[^/]+\/)?[^/]+\.sql$/i],
];
const BY_EXT = { '.sql': 'sql', '.py': 'python', '.rb': 'rails', '.cs': 'ef-core', '.xml': 'liquibase', '.yaml': 'liquibase', '.yml': 'liquibase' };

/** The tool and role of a migration file, or null. `extra` are globs from migrations.paths. */
export function classifyMigration(file, extra = []) {
  const f = toPosix(file); if (SKIP.test(f)) return null;
  let tool = RULES.find(([, re]) => re.test(f))?.[0] ?? null;
  if (tool === 'ef-core' && /(?:\.Designer|ModelSnapshot)\.cs$/.test(f)) return null;
  if (!tool && extra.length && matchesAny(f, extra, { nocase: false })) tool = BY_EXT[path.posix.extname(f).toLowerCase()] ?? (/\.[cm]?[jt]s$/.test(f) ? 'js' : null);
  if (!tool) return null;
  const base = path.posix.basename(f);
  const role = /\.down\.sql$|^down\.sql$/i.test(base) || (tool === 'flyway' && /^U\d/.test(base)) ? 'down' : tool === 'flyway' && /^R__/.test(base) ? 'repeatable' : 'up';
  return { tool, role, lang: langOf(f) };
}
const langOf = (f) => (/\.sql$/i.test(f) ? 'sql' : /\.py$/.test(f) ? 'py' : /\.rb$/.test(f) ? 'rb' : /\.(?:xml|ya?ml|json)$/i.test(f) ? 'xml' : 'js');
/** A JavaScript or TypeScript migration is named after the library it uses. */
const jsTool = (text) => (/\bqueryInterface\b|\bSequelize\b/.test(text) ? 'sequelize' : /\bMigrationInterface\b|\bQueryRunner\b/.test(text) ? 'typeorm' : /\bknex\b|\bKnex\b/.test(text) ? 'knex' : 'js');

/** Content hash of a migration. Line endings and trailing newlines do not count, so a checkout on Windows has the same hash. */
export const migrationHash = (text) => { const s = String(text).replace(/\r\n?/g, '\n'); let e = s.length; while (e && s[e - 1] === '\n') e--; return sha256(s.slice(0, e)); };

function projectFiles(root, git) {
  if (git?.isRepo()) { const f = git.try(['ls-files', '-z', '--cached', '--others', '--exclude-standard']); if (f !== null) return f.split('\0').filter(Boolean).map(toPosix).slice(0, MAX_FILES); }
  const out = []; const walk = (dir) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) { if (out.length >= MAX_FILES) return; const p = path.join(dir, e.name); const rel = toPosix(path.relative(root, p)); if (e.isDirectory()) { if (!SKIP.test(`${rel}/`)) walk(p); } else if (e.isFile()) out.push(rel); }
  };
  walk(root); return out;
}
const readText = (root, f) => { try { const st = fs.statSync(path.join(root, f)); if (!st.isFile() || st.size > MAX_FILE) return null; return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return null; } };

// ---- statements ----------------------------------------------------------------------------------------------------------

const DOLLAR = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;
const GO_LINE = /[ \t]*GO[ \t]*(?:\r?\n|$)/iy;
/**
 * SQL text split into statements, in one pass: comments are left out, string contents become '', and quoted names stay.
 * A dollar-quoted body (a function or DO block) is split too, and its statements are marked as nested. A line with only
 * GO ends a statement, as in SQL Server scripts. Each statement has the line it starts on.
 */
export function splitStatements(text, { depth = 0, line: first = 1 } = {}) {
  const s = String(text); const n = s.length; const out = []; let parts = []; let seg = 0; let line = first; let at = null; let i = 0;
  const flush = (to) => { if (to > seg) parts.push(s.slice(seg, to)); };
  const end = () => { const t = parts.join('').trim(); if (t) out.push({ text: t, line: at ?? line }); parts = []; at = null; };
  const count = (a, b) => { for (let k = a; k < b; k++) if (s.charCodeAt(k) === 10) line++; };
  while (i < n) {
    const c = s[i];
    if (c === '\n') { line++; i++; GO_LINE.lastIndex = i; const go = GO_LINE.exec(s); if (go) { flush(i); end(); if (go[0].endsWith('\n')) line++; i = seg = GO_LINE.lastIndex; } continue; }
    if (c === '-' && s[i + 1] === '-') { flush(i); const j = s.indexOf('\n', i); i = seg = j < 0 ? n : j; continue; }
    if (c === '/' && s[i + 1] === '*') { flush(i); const j = s.indexOf('*/', i + 2); const e = j < 0 ? n : j + 2; count(i, e); parts.push(' '); i = seg = e; continue; }
    if (c === ';') { flush(i); end(); i = seg = i + 1; continue; }
    if (at === null && c !== ' ' && c !== '\t' && c !== '\r') at = line;
    if (c === "'") {
      flush(i); let j = i + 1;
      for (;;) { const k = s.indexOf("'", j); if (k < 0) { j = n; break; } if (s[k + 1] === "'") { j = k + 2; continue; } j = k + 1; break; }
      count(i, j); parts.push("''"); i = seg = j; continue;
    }
    if (c === '"' || c === '`' || c === '[') { const k = s.indexOf(c === '[' ? ']' : c, i + 1); const e = k < 0 ? n : k + 1; count(i, e); i = e; continue; }
    if (c === '$' && depth < 3) {
      DOLLAR.lastIndex = i; const m = DOLLAR.exec(s);
      if (m) {
        flush(i); const open = DOLLAR.lastIndex; const k = s.indexOf(m[0], open); const e = k < 0 ? n : k + m[0].length;
        for (const x of splitStatements(s.slice(open, k < 0 ? n : k), { depth: depth + 1, line })) out.push({ ...x, nested: true });
        count(i, e); parts.push('$$'); i = seg = e; continue;
      }
    }
    i++;
  }
  flush(n); end();
  return out;
}

/** Top-level clauses of an ALTER TABLE statement, split at commas outside parentheses. */
function clauses(t) {
  const out = []; let depth = 0; let from = 0;
  for (let i = 0; i < t.length; i++) { const c = t[i]; if (c === '(') depth++; else if (c === ')') depth = Math.max(0, depth - 1); else if (c === ',' && !depth) { out.push(t.slice(from, i).trim()); from = i + 1; } }
  out.push(t.slice(from).trim()); return out;
}
const KEEPS = /^DROP (?:CONSTRAINT|PRIMARY KEY|FOREIGN KEY|INDEX|KEY|CHECK|DEFAULT|NOT NULL|PARTITION|IDENTITY|EXPRESSION|TRIGGER|PERIOD|SYSTEM)\b/;
const ADD_OBJECT = /^ADD (?:CONSTRAINT|INDEX|PRIMARY|FOREIGN|UNIQUE|KEY|CHECK|PARTITION)\b/;

/** The operations of one SQL statement that matter for data, as codes of OPERATIONS. */
export function sqlOperations(statement) {
  const t = String(statement).replace(/\s+/g, ' ').trim().toUpperCase().replace(/^BEGIN (?:ATOMIC )?/, '');
  if (/^DROP (?:TABLE|COLLECTION)\b/.test(t)) return ['drop-table'];
  if (/^DROP (?:SCHEMA|DATABASE)\b/.test(t)) return ['drop-schema'];
  if (/^DROP [A-Z]/.test(t)) return ['drop-object'];
  if (/^TRUNCATE\b/.test(t)) return ['truncate'];
  if (/^DELETE\b/.test(t)) return /\bWHERE\b/.test(t) ? [] : ['delete-all'];
  if (/^UPDATE\b/.test(t)) return /\bWHERE\b/.test(t) ? [] : ['update-all'];
  if (/^(?:RENAME TABLE|EXEC(?:UTE)? SP_RENAME|SP_RENAME)\b/.test(t)) return ['rename'];
  if (!/^ALTER TABLE\b/.test(t)) return [];
  const ops = [];
  const rest = t.replace(/^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:"[^"]*"|`[^`]*`|\[[^\]]*\]|[^ ]+) ?/, '');
  for (const c of clauses(rest)) {
    if (/^DROP COLUMN\b/.test(c) || (/^DROP [A-Z_"`[]/.test(c) && !KEEPS.test(c))) ops.push('drop-column');
    else if (KEEPS.test(c) && !/^DROP (?:DEFAULT|NOT NULL)\b/.test(c)) ops.push('drop-object');
    if (/^RENAME\b/.test(c) || /^CHANGE\b/.test(c)) ops.push('rename');
    if (/^(?:MODIFY|CHANGE)\b/.test(c) || /^ALTER (?:COLUMN )?[^ ]+ (?:SET DATA )?TYPE\b/.test(c) || (/^ALTER COLUMN [^ ]+ [A-Z]/.test(c) && !/^ALTER COLUMN [^ ]+ (?:SET|DROP|ADD|RESET|RESTART|TYPE)\b/.test(c))) ops.push('type-change');
    if (/^ALTER (?:COLUMN )?[^ ]+ SET NOT NULL\b/.test(c) || (/^ADD\b/.test(c) && !ADD_OBJECT.test(c) && /\bNOT NULL\b/.test(c) && !/\bDEFAULT\b/.test(c))) ops.push('not-null');
  }
  return uniq(ops);
}

// ---- code migrations -------------------------------------------------------------------------------------------------------

const HEREDOC = /<<[~-]?(['"]?)([A-Z_][A-Z0-9_]*)\1/y;
/**
 * Code with string contents and comments blanked (newlines kept, so lines stay where they were), and the string literals
 * with the line they start on. One pass. `lang` is js (also TypeScript and C#), py or rb.
 */
export function codeScan(text, lang) {
  const s = String(text); const n = s.length; const mask = []; const literals = []; let seg = 0; let i = 0; let line = 1;
  const hashComments = lang === 'py' || lang === 'rb';
  while (i < n) {
    const c = s[i]; let e = -1; let lit = null;
    if (c === '\n') { line++; i++; continue; }
    if (!hashComments && c === '/' && s[i + 1] === '/') { const j = s.indexOf('\n', i); e = j < 0 ? n : j; }
    else if (!hashComments && c === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); e = j < 0 ? n : j + 2; }
    else if (hashComments && c === '#') { const j = s.indexOf('\n', i); e = j < 0 ? n : j; }
    else if (lang === 'rb' && c === '<' && s[i + 1] === '<') {
      HEREDOC.lastIndex = i; const m = HEREDOC.exec(s);
      if (m) { const nl = s.indexOf('\n', i); let k = nl < 0 ? n : nl + 1; const body = k; let stop = n;
        while (k < n) { const j = s.indexOf('\n', k); const to = j < 0 ? n : j; if (s.slice(k, to).trim() === m[2]) { stop = k; e = to; break; } k = to + 1; }
        if (e < 0) e = n; lit = { text: s.slice(body, stop), line: line + 1 }; }
    } else if (c === '"' || c === "'" || c === '`') {
      const triple = lang !== 'rb' && c !== '`' && s[i + 1] === c && s[i + 2] === c; const q = triple ? c.repeat(3) : c;
      const multi = triple || c === '`' || lang === 'rb'; let j = i + q.length; let found = -1;
      while (j < n) { const ch = s[j]; if (ch === '\\') { j += 2; continue; } if (ch === c && (!triple || (s[j + 1] === c && s[j + 2] === c))) { found = j; break; } if (ch === '\n' && !multi) break; j++; }
      e = found < 0 ? Math.min(j, n) : found + q.length; lit = { text: s.slice(i + q.length, found < 0 ? Math.min(j, n) : found), line };
    }
    if (e < 0) { i++; continue; }
    if (i > seg) mask.push(s.slice(seg, i));
    const gap = s.slice(i, e); mask.push(gap.replace(/[^\n]/g, ' '));
    if (lit) literals.push({ ...lit, before: s.slice(Math.max(0, i - 40), i) });
    for (let k = 0; k < gap.length; k++) if (gap.charCodeAt(k) === 10) line++;
    seg = i = e;
  }
  if (seg < n) mask.push(s.slice(seg));
  return { mask: mask.join(''), literals };
}

// ---- runners that split one SQL file ----------------------------------------------------------------------------------------

// The only runners that run the parts of one SQL file apart, with the markers each one reads. A marker is a whole line
// that starts with the runner's own comment prefix: goose and sql-migrate read "-- +goose " and "-- +migrate " (one space
// after the dashes), dbmate reads "--", optional spaces and "migrate:down". The case is the one the runners document, and
// goose takes no text after the marker. Where a runner version would also accept another form, that form is not
// honoured here, so the statements after it count (the safe side). Flyway, Prisma, Liquibase, golang-migrate (which
// keeps the way back in a separate .down.sql file) and plain SQL runners execute the whole file, marker or not.
const RUNNERS = {
  goose: { up: /^-- \+goose [ \t]*Up[ \t\r]*$/, down: /^-- \+goose [ \t]*Down[ \t\r]*$/ },
  dbmate: { up: /^--[ \t]*migrate:up(?:[ \t\r]|$)/, down: /^--[ \t]*migrate:down(?:[ \t\r]|$)/ },
  'sql-migrate': { up: /^-- \+migrate [ \t]*Up(?:[ \t\r]|$)/, down: /^-- \+migrate [ \t]*Down(?:[ \t\r]|$)/ },
};

// What shows that a project really uses one of these runners: a declared dependency, the runner's own configuration or
// a command that runs it. A word in a comment, a description, an echo or any other text is no evidence. Without
// evidence a down marker is not honoured, so a DROP after it needs the typed approval like any other.
/** Project files read for that evidence, in the migration's folder and every folder above it. */
const RUNNER_FILES = ['go.mod', 'package.json', 'Makefile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml', 'dbconfig.yml'];
const EVIDENCE = {
  goose: 'go.mod requiring github.com/pressly/goose, or a Makefile recipe that runs goose',
  dbmate: 'go.mod requiring github.com/amacneil/dbmate, dbmate in the dependencies or devDependencies of package.json, a compose service with the amacneil/dbmate image, or a Makefile recipe that runs dbmate',
  'sql-migrate': 'go.mod requiring github.com/rubenv/sql-migrate, a dbconfig.yml environment with a sql-migrate dialect and a datasource, or a Makefile recipe that runs sql-migrate',
};
const GO_MODULES = { goose: 'github\\.com/pressly/goose', dbmate: 'github\\.com/amacneil/dbmate', 'sql-migrate': 'github\\.com/rubenv/sql-migrate' };
const GO_REQUIRE = Object.entries(GO_MODULES).map(([name, m]) => [name, new RegExp(`^${m}(?:/v\\d+)?$`)]);
const GO_TOOL = Object.entries(GO_MODULES).map(([name, m]) => [name, new RegExp(`^${m}(?:/v\\d+)?(?:/|$)`)]);
const SQL_MIGRATE_DIALECTS = new Set(['sqlite3', 'postgres', 'mysql', 'mssql', 'oci8', 'godror', 'snowflake']);
const linesOf = (s) => s.split('\n').map((l) => l.replace(/\r$/, ''));
const unquote = (v) => v.replace(/^(["'])(.*)\1$/, '$2');

/** go.mod: a direct requirement (not marked indirect) of the runner's module, or a Go 1.24 tool directive for it. */
function goModRunners(s) {
  const out = []; let block = null;
  for (const raw of linesOf(s)) {
    const at = raw.indexOf('//'); const comment = at < 0 ? '' : raw.slice(at + 2); const line = (at < 0 ? raw : raw.slice(0, at)).trim();
    if (!line) continue;
    let verb = block; let rest = line;
    if (block) { if (line === ')') { block = null; continue; } }
    else { const m = /^([a-z]+)[ \t]*(\(?)[ \t]*(.*)$/.exec(line); if (!m) continue; if (m[2]) { block = m[1]; if (!m[3]) continue; } verb = m[1]; rest = m[3]; }
    const p = unquote(rest.split(/[ \t]+/)[0] ?? '');
    if (verb === 'require' && !/^[ \t]*indirect\b/.test(comment)) { for (const [name, re] of GO_REQUIRE) if (re.test(p)) out.push(name); }
    else if (verb === 'tool') { for (const [name, re] of GO_TOOL) if (re.test(p)) out.push(name); }
  }
  return out;
}

/** package.json: dbmate in dependencies or devDependencies. Text that does not parse as JSON shows nothing. */
function packageRunners(s) {
  let j; try { j = JSON.parse(s.replace(/^\uFEFF/, '')); } catch { return []; }
  const has = (k) => !!j && typeof j[k] === 'object' && j[k] !== null && !Array.isArray(j[k]) && Object.hasOwn(j[k], 'dbmate') && typeof j[k].dbmate === 'string';
  return has('dependencies') || has('devDependencies') ? ['dbmate'] : [];
}

/** YAML lines with comment lines and the contents of block scalars (`key: |` or `key: >`) left out. */
function yamlLines(s) {
  const out = []; let scalar = -1;
  for (const line of linesOf(s)) {
    const indent = /^[ ]*/.exec(line)[0].length;
    if (scalar >= 0) { if (!line.trim() || indent > scalar) continue; scalar = -1; }
    if (/^[ \t]*#/.test(line) || !line.trim()) continue;
    if (/(?::|^[ \t]*-)[ \t]*[|>][-+0-9]*[ \t]*(?:#.*)?$/.test(line)) scalar = indent;
    out.push(line);
  }
  return out;
}

/** A compose file: a service whose image is amacneil/dbmate, from any registry, with any tag or digest. */
function composeRunners(s) {
  for (const line of yamlLines(s)) {
    const m = /^[ \t]*(?:-[ \t]+)?image[ \t]*:[ \t]*(["']?)([^\s"'#]+)\1[ \t]*(?:#.*)?$/.exec(line); if (!m) continue;
    const repo = m[2].replace(/@.*$/, '').replace(/:[^/:]*$/, '');
    if (/(?:^|\/)amacneil\/dbmate$/.test(repo)) return ['dbmate'];
  }
  return [];
}

/** dbconfig.yml in the shape sql-migrate reads: a top-level environment with a known dialect and a datasource. */
function dbconfigRunners(s) {
  let env = false; let dialect = false; let source = false;
  for (const line of yamlLines(s)) {
    const m = /^([ \t]*)([A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]+(.*?))?[ \t]*$/.exec(line.replace(/[ \t]+#.*$/, '')); if (!m) continue;
    const value = unquote(m[3] ?? '');
    if (!m[1]) { env = !value; dialect = false; source = false; continue; }
    if (!env) continue;
    if (m[2] === 'dialect' && SQL_MIGRATE_DIALECTS.has(value)) dialect = true;
    if (m[2] === 'datasource' && value) source = true;
    if (dialect && source) return ['sql-migrate'];
  }
  return [];
}

// A recipe command that runs a runner: its first word, after make's @, - and + prefixes, after variable assignments
// such as GOOSE_DRIVER=postgres and after one "cd <folder> &&". The runner may be named by a path (./bin/goose).
const ASSIGN_VALUE = String.raw`(?:"[^"]*"|'[^']*'|\$\$?(?:\([^)\s]*\)|\{[^}\s]*\}|[A-Za-z_][A-Za-z0-9_]*)|[^\s"'\`$;&|<>()])*`;
const RECIPE_RUN = new RegExp(String.raw`^(?:cd[ \t]+[^\s;&|"'\`]+[ \t]*&&[ \t]*)?(?:[A-Za-z_][A-Za-z0-9_]*=${ASSIGN_VALUE}[ \t]+)*(?:[^\s="'\`;&|]*/)?(goose|dbmate|sql-migrate)(?:[ \t]|$)`);
const MAKE_MODIFIERS = String.raw`^[ \t]*(?:(?:export|override|private)[ \t]+)*`;
const MAKE_ASSIGN = new RegExp(String.raw`${MAKE_MODIFIERS}[^\s:#=]+[ \t]*(?::{1,3}=|\?=|\+=|!=|=)`);
const MAKE_DEFINE = new RegExp(String.raw`${MAKE_MODIFIERS}define\b`);
/** Makefile: a recipe line (tab-led, inside a rule) whose command runs the runner. Comments and variables do not count. */
function makeRunners(s) {
  const out = new Set(); let rule = false; let cont = false; let define = false;
  for (const line of linesOf(s)) {
    // The body of a define block is a variable's value, whatever it looks like.
    if (define) { if (/^[ \t]*endef\b/.test(line)) define = false; continue; }
    // A line continued from the one before belongs to it: a variable value, a comment or the rest of a command.
    const continued = cont; cont = /(?:^|[^\\])(?:\\\\)*\\$/.test(line); if (continued) continue;
    if (MAKE_DEFINE.test(line)) { define = true; rule = false; cont = false; continue; }
    if (line.startsWith('\t')) { if (rule) { const m = RECIPE_RUN.exec(line.slice(1).replace(/^[ \t@+-]*/, '')); if (m) out.add(m[1]); } continue; }
    if (!line.trim() || /^[ \t]*#/.test(line)) continue; // blank and comment lines do not end a recipe
    rule = !MAKE_ASSIGN.test(line) && !/^[ \t]*(?:define|endef|ifn?eq|ifn?def|else|endif|include|-include|sinclude|vpath|export|unexport)\b/.test(line) && /^[^\s#][^#]*?:/.test(line);
  }
  return [...out];
}

/** The runners one project file shows the project uses. */
function runnersUsed(name, text) {
  const s = String(text).slice(0, 512 * 1024);
  if (name === 'go.mod') return goModRunners(s);
  if (name === 'package.json') return packageRunners(s);
  if (name === 'Makefile') return makeRunners(s);
  if (name === 'dbconfig.yml') return dbconfigRunners(s);
  return composeRunners(s);
}

/** For each line of SQL text, whether it starts outside a string, quoted name, block comment or dollar-quoted body. */
function topLevelLines(text) {
  const s = String(text); const n = s.length; const out = [true]; let i = 0;
  while (i < n) {
    const c = s[i]; let e = -1;
    if (c === '\n') { out.push(true); i++; continue; }
    if (c === '-' && s[i + 1] === '-') { const j = s.indexOf('\n', i); i = j < 0 ? n : j; continue; }
    if (c === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); e = j < 0 ? n : j + 2; }
    else if (c === "'") { let j = i + 1; for (;;) { const k = s.indexOf("'", j); if (k < 0) { j = n; break; } if (s[k + 1] === "'") { j = k + 2; continue; } j = k + 1; break; } e = j; }
    else if (c === '"' || c === '`' || c === '[') { const k = s.indexOf(c === '[' ? ']' : c, i + 1); e = k < 0 ? n : k + 1; }
    else if (c === '$') { DOLLAR.lastIndex = i; const m = DOLLAR.exec(s); if (m) { const k = s.indexOf(m[0], DOLLAR.lastIndex); e = k < 0 ? n : k + m[0].length; } }
    if (e < 0) { i++; continue; }
    for (let k = i; k < e; k++) if (s.charCodeAt(k) === 10) out.push(false);
    i = e;
  }
  return out;
}
/**
 * Which runners a migration's project uses, from the project files in its folder and the folders above it. `read(rel)`
 * gives a file's text, or null when it does not exist. Each folder is read once.
 */
export function runnerFinder(read) {
  const seen = new Map();
  const at = (dir) => {
    if (seen.has(dir)) return seen.get(dir); const found = new Set();
    for (const name of RUNNER_FILES) { const text = read(dir ? `${dir}/${name}` : name); if (text != null) for (const r of runnersUsed(name, text)) found.add(r); }
    seen.set(dir, found); return found;
  };
  return (file) => { const out = new Set(); let dir = path.posix.dirname(toPosix(file)); for (let k = 0; k < 16; k++) { for (const r of at(dir === '.' ? '' : dir)) out.add(r); if (dir === '.' || dir === '/' || !dir) break; dir = path.posix.dirname(dir); } return [...out]; };
}
/**
 * Runners that the project used already at the base and still uses: evidence added in the same change as a migration does
 * not count, so a change cannot make its own down marker count by naming a runner. Without a base, only `now` is read.
 */
export function runnersBoth(now, before) {
  if (!before) return now;
  return (file) => { const was = new Set(before(file)); return now(file).filter((r) => was.has(r)); };
}
const TOOL_NAMES = { prisma: 'Prisma', 'golang-migrate': 'golang-migrate', flyway: 'Flyway', liquibase: 'Liquibase', sql: 'a plain SQL runner' };
/**
 * The part (up or down) of each line of a SQL migration. A marker counts only for a generic SQL folder whose project
 * shows that it uses that runner (`runners`), and a down marker only after an up marker, as those runners require.
 * A marker line that starts inside a string, quoted name, block comment or dollar-quoted body is no marker here.
 * Every other marker hides nothing: what follows it runs with the file. Such markers are returned with the reason.
 */
function sqlSections(lines, tool, runners = []) {
  let cur = 'up'; let up = false; const ignored = []; const top = topLevelLines(lines.join('\n'));
  const part = lines.map((l, i) => {
    if (!top[i]) return cur;
    for (const [name, m] of Object.entries(RUNNERS)) {
      const isUp = m.up.test(l); const isDown = !isUp && m.down.test(l); if (!isUp && !isDown) continue;
      if (tool !== 'sql' || !runners.includes(name)) { if (isDown) ignored.push({ line: i + 1, runner: name, why: tool !== 'sql' ? `${TOOL_NAMES[tool] ?? tool} runs the whole file, so the ${name} "down" marker on line ${i + 1} does not stop the statements after it` : `nothing in the project (${EVIDENCE[name]}, in the migration's folder or above) shows that it uses ${name}, so the "down" marker on line ${i + 1} is counted as a comment and the statements after it as part of the migration` }); break; }
      if (isUp) up = true; if (up) cur = isUp ? 'up' : 'down'; break;
    }
    return cur;
  });
  return { part, ignored };
}

const PREFIX = /^(?:(?:export|public|private|protected|internal|static|async|override|function|def|void|const|let|var)\b ?|self\.)/;
/** Which part of a code migration a line starts: 'up', 'down' or null (the line starts nothing). */
function marker(line) {
  if (/\b(?:module\.)?exports\.down\b|\bdir\.down\b/.test(line)) return 'down';
  if (/\b(?:module\.)?exports\.up\b|\bdir\.up\b/.test(line)) return 'up';
  let t = line.trim(); for (let k = 0; k < 6; k++) { const m = PREFIX.exec(t); if (!m) break; t = t.slice(m[0].length).trimStart(); }
  if (/^(?:down|downgrade|Down)\b[ \t]*(?:[(=:<]|$)/.test(t) || /^\*?[ \t]*down[ \t]*\(/.test(t)) return 'down';
  if (/^(?:up|upgrade|Up|change)\b[ \t]*(?:[(=:<]|$)/.test(t)) return 'up';
  return null;
}
/**
 * The part (up or down) of each line of a code or Liquibase migration. Liquibase rollback blocks (XML elements or
 * indented YAML keys) are down. SQL files are split by sqlSections.
 */
function sections(lines, lang) {
  let cur = 'up'; let xml = false; let yaml = -1;
  return lines.map((l) => {
    if (lang !== 'xml') { const m = marker(l); if (m) cur = m; return cur; }
    if (xml) { if (/<\/rollback>/.test(l)) xml = false; return 'down'; }
    const indent = /^[ \t]*/.exec(l)[0].length;
    if (yaml >= 0) { if (!l.trim() || indent > yaml) return 'down'; yaml = -1; }
    if (/<rollback\b/.test(l)) { xml = !/<\/rollback>|<rollback\b[^>]*\/>/.test(l); return 'down'; }
    if (/^[ \t]*-?[ \t]*"?rollback"?[ \t]*:/.test(l)) { yaml = indent; return 'down'; }
    return 'up';
  });
}

// Calls of migration libraries (Knex, Sequelize, TypeORM, Django, Alembic, Rails, EF Core, Liquibase) that matter for data.
const CALL = /\b(?:dropTable(?:IfExists)?|drop_table|DropTable|DeleteModel|dropCollection|drop_collection|dropColumns?|removeColumn|remove_columns?|drop_column|DropColumn|RemoveField|renameColumn|renameTable|rename_column|rename_table|RenameColumn|RenameTable|RenameField|RenameModel|changeColumn|change_column_null|change_column|AlterColumn|AlterField|alter_column|modifyDataType|addNotNullConstraint|add_column|addColumn|AddColumn|truncate_table|truncate|delete_all|destroy_all|alter|del|delete)\b/g;
const KIND = { dropTable: 'drop-table', dropTableIfExists: 'drop-table', drop_table: 'drop-table', DropTable: 'drop-table', DeleteModel: 'drop-table', dropCollection: 'drop-table', drop_collection: 'drop-table', dropColumn: 'drop-column', dropColumns: 'drop-column', removeColumn: 'drop-column', remove_column: 'drop-column', remove_columns: 'drop-column', drop_column: 'drop-column', DropColumn: 'drop-column', RemoveField: 'drop-column', renameColumn: 'rename', renameTable: 'rename', rename_column: 'rename', rename_table: 'rename', RenameColumn: 'rename', RenameTable: 'rename', RenameField: 'rename', RenameModel: 'rename', truncate_table: 'truncate' };
const ALTERS = new Set(['changeColumn', 'change_column', 'AlterColumn', 'AlterField', 'alter_column', 'modifyDataType']);
const ADDS = new Set(['add_column', 'addColumn', 'AddColumn']);
const NOT_NULL = /nullable[ \t]*[=:][ \t]*(?:False|false)|\bnull[ \t]*[:=][ \t]*(?:false|False)|allowNull[ \t]*:[ \t]*false|\.notNullable\(|nullable="false"|NOT NULL/;
const HAS_DEFAULT = /\bdefault(?:Value|To|NullValue|ValueSql)?\b|server_default/i;

/** The text of a call: its parentheses when it has them (at most 800 characters), otherwise the rest of the line. */
function callText(mask, from) {
  let i = from; while (i < mask.length && (mask[i] === ' ' || mask[i] === '\t')) i++;
  if (mask[i] !== '(' && mask[i] !== '<') { const j = mask.indexOf('\n', from); return mask.slice(from, j < 0 ? mask.length : j); }
  let depth = 0; const stop = Math.min(mask.length, i + 800);
  for (let k = i; k < stop; k++) { const c = mask[k]; if (c === '(') depth++; else if (c === ')' && --depth <= 0) return mask.slice(from, k + 1); }
  return mask.slice(from, stop);
}
const WORK = /\b(?:create|drop|add|remove|rename|alter|change|execute|exec|raw|query|insert|update|delete|run|sql)/i;
/** A statement as it is kept: one line, short, and with anything that looks like a secret taken out. */
const shown = (text) => clip(redact(String(text).slice(0, 400).replace(/\s+/g, ' ').trim()), 160);
const lineAt = (s, from, to, line) => { for (let k = from; k < to; k++) if (s.charCodeAt(k) === 10) line++; return line; };

function codeOperations(text, lang) {
  const { mask, literals } = lang === 'xml' ? { mask: String(text), literals: [] } : codeScan(text, lang);
  const lines = mask.split('\n'); const part = sections(lines, lang); const ops = []; const kinds = new Set(); let reversal = 0; let more = 0;
  // Every operation counts; only the first ones keep their text, so a file with very many of them stays linear.
  const add = (op, line, statement) => { if (part[line - 1] === 'down') { reversal++; return; } kinds.add(op); if (ops.length < MAX_OPS) ops.push({ op, line, statement: shown(statement) }); else more++; };
  let last = 0; let line = 1;
  for (const m of mask.matchAll(CALL)) {
    line = lineAt(mask, last, m.index, line); last = m.index; const name = m[0]; const prev = mask[m.index - 1];
    const lineText = lines[line - 1] ?? ''; const call = lang === 'xml' ? mask.slice(m.index, Math.min(mask.length, m.index + 800)).split(/<\/|\/>|changeSet/)[0] : callText(mask, m.index + name.length);
    if (KIND[name]) { add(KIND[name], line, `${name}${call}`); continue; }
    if (name === 'truncate') { if (prev === '.') add('truncate', line, lineText); continue; }
    if (name === 'del' || name === 'delete') { if (prev === '.' && /^[ \t]*\([ \t]*\)/.test(call) && /\bknex\b|\.from\(|\.table\(|\.objects\.all\(\)/.test(lineText) && !/\bwhere/i.test(lineText)) add('delete-all', line, lineText); continue; }
    if (name === 'delete_all' || name === 'destroy_all') { if (!/\bwhere\b/.test(lineText)) add('delete-all', line, lineText); continue; }
    if (name === 'alter') { if (prev === '.' && /^\(/.test(call)) { add('type-change', line, lineText); if (/\.notNullable\(/.test(lineText) && !HAS_DEFAULT.test(lineText)) add('not-null', line, lineText); } continue; }
    if (name === 'change_column_null') { if (/\bfalse\b/.test(call)) add('not-null', line, `${name}${call}`); continue; }
    if (name === 'addNotNullConstraint') { if (!/defaultNullValue/.test(call)) add('not-null', line, `${name}${call}`); continue; }
    if (ADDS.has(name)) { if (NOT_NULL.test(call) && !HAS_DEFAULT.test(call)) add('not-null', line, `${name}${call}`); continue; }
    if (ALTERS.has(name)) {
      const renames = /new_column_name|newColumnName/.test(call); const required = NOT_NULL.test(call) && !HAS_DEFAULT.test(call);
      if (renames) add('rename', line, `${name}${call}`);
      if (required) add('not-null', line, `${name}${call}`);
      if (name === 'change_column' || name === 'modifyDataType' || name === 'AlterField' || /\btype_?[ \t]*[=:]|<[ \t]*\w|\btype=/.test(call) || (!renames && !required)) add('type-change', line, `${name}${call}`);
    }
  }
  // SQL inside strings: raw queries, Rails heredocs, Django RunSQL. A reverse_sql argument is the way back, not the change.
  for (const l of literals) {
    if (!/^\s*(?:DROP|TRUNCATE|DELETE|UPDATE|ALTER|RENAME|EXEC|SP_RENAME)\b/i.test(l.text.slice(0, 200))) continue;
    const reverse = /reverse_sql[ \t]*=[ \t]*[[(]?[ \t]*$/.test(l.before);
    for (const st of splitStatements(l.text, { line: l.line })) for (const op of sqlOperations(st.text)) { if (reverse) reversal++; else add(op, st.line, st.text); }
  }
  return { ops, kinds, more, reversal, mask, lines, part };
}

// ---- one migration -------------------------------------------------------------------------------------------------------

/**
 * Reads one migration: its destructive operations (outside its down part), what would undo it, and whether a backup is
 * needed. `files` are the other files of the project, to find a separate down migration. `runners` are the runners that
 * split one SQL file which the project shows it uses (see runnerFinder); without them no SQL "down" marker is honoured.
 */
export function analyseMigration(file, text, { tool = null, role = 'up', lang = langOf(file), files = [], runners = [] } = {}) {
  const f = toPosix(file); const s = String(text); let ops = []; let kinds = new Set(); let more = 0; let statements = 0; let down = 0; let code = null; let sql = null; let downPart = null;
  tool = tool === 'js' ? jsTool(s) : tool;
  if (lang === 'sql') {
    sql = sqlSections(s.split('\n'), tool, runners); const { part, ignored } = sql;
    const add = (op, line, statement, extra = {}) => { if (kinds.add(op) && ops.length < MAX_OPS) ops.push({ op, line, statement, ...extra }); else more++; };
    for (const st of splitStatements(s)) {
      statements++; const inDown = role === 'down' || part[st.line - 1] === 'down'; if (inDown) down++;
      // A statement after a marker its tool does not honour runs with the file: counted, and the file needs an approval.
      const after = !inDown && ignored.find((m) => m.line < st.line);
      if (after && !kinds.has('down-part')) { downPart = after.why; add('down-part', after.line, shown(st.text), { why: after.why }); }
      const found = sqlOperations(st.text); if (!found.length || inDown) continue;
      for (const op of found) add(op, st.line, shown(st.text), st.nested ? { nested: true } : {});
    }
  } else { code = codeOperations(s, lang); ops = role === 'down' ? [] : code.ops; more = role === 'down' ? 0 : code.more; kinds = role === 'down' ? new Set() : code.kinds; }
  ops = ops.map((o) => ({ ...o, approval: OPERATIONS[o.op].approval, dataLoss: OPERATIONS[o.op].dataLoss }));
  // Decided on every operation found, not only on the ones whose text is kept.
  const all = [...kinds];
  return { file: f, tool, role, statements, operations: ops, more, kinds: all, destructive: all.some((k) => OPERATIONS[k].approval), dataLoss: all.some((k) => OPERATIONS[k].dataLoss), ...(downPart ? { downPart } : {}), rollback: rollbackOf(f, s, { tool, role, lang, code, sql, down, files }) };
}

/** What would undo a migration, from what exists. Nothing is written or guessed: a missing way back is reported as missing. */
function rollbackOf(file, text, { tool, role, lang, code, sql, down, files }) {
  const r = (status, evidence) => ({ status, text: evidence });
  if (role === 'down') return r('is-reversal', 'This file is itself a down or undo migration');
  if (role === 'repeatable') return r('none', 'A repeatable migration runs again whenever it changes. It has no down migration');
  if (tool === 'prisma') return r('none', 'Prisma Migrate writes no down migrations. A way back would be a new migration, written and reviewed by a person');
  const dir = path.posix.dirname(file); const base = path.posix.basename(file); const set = new Set(files.map(toPosix));
  const sibling = (name) => { const p = dir === '.' ? name : `${dir}/${name}`; return set.has(p) ? p : null; };
  if (lang === 'sql') {
    if (sql?.part.includes('down')) return down ?r('present', 'The file has its own down part') : r('none', 'The down part of the file is empty');
    const flyway = /^V(\d+(?:[._]\d+)*)__/.exec(base); if (flyway) { const u = files.map(toPosix).find((x) => path.posix.dirname(x) === dir && new RegExp(`^U${flyway[1].replace(/\./g, '\\.')}__`).test(path.posix.basename(x))); if (u) return r('present', `Undo migration ${u}`); return r('none', `No undo migration (U${flyway[1]}__…) next to it`); }
    const found = [base.replace(/\.up\.sql$/i, '.down.sql'), base === 'up.sql' ? 'down.sql' : null, base.replace(/\.sql$/i, '.down.sql'), base.replace(/\.sql$/i, '_down.sql'), base.replace(/\.sql$/i, '.rollback.sql'), base.replace(/\.sql$/i, '_rollback.sql'), base.replace(/(^|[._-])up([._-])/i, '$1down$2')].filter((x) => x && x !== base).map(sibling).find(Boolean);
    if (found) return r('present', `Down migration ${found}`);
    if (tool === 'liquibase' && /--[ \t]*rollback\b/i.test(text)) return r('present', 'The changesets have rollback statements');
    return r('none', 'No down migration was found for it');
  }
  if (lang === 'xml') return /<rollback\b|^[ \t]*-?[ \t]*rollback:/m.test(text) ? r('present', 'The changesets have rollback blocks') : r('partial', 'No rollback blocks. Liquibase can undo some change types by itself, but not drops, deletes or raw SQL');
  const downLines = code.lines.filter((_, i) => code.part[i] === 'down').join('\n');
  if (/IrreversibleMigration|NotImplementedError|NotSupportedException|throw new Error|\braise\b/.test(downLines)) return r('irreversible', 'The down part says the migration cannot be undone');
  if (code.part.includes('down')) return WORK.test(downLines) ? r('present', 'The file has a down part') : r('none', 'The down part is empty');
  if (tool === 'rails' && code.lines.some((l) => /^[ \t]*def[ \t]+change\b/.test(l))) return /\bexecute\b|\bchange_column\b|\bremove_column[ \t]+:[a-z_]+,[ \t]*:[a-z_]+[ \t]*$/m.test(code.mask) ? r('partial', 'Rails undoes "change" by itself, except execute, change_column and remove_column without a type') : r('automatic', 'Rails undoes "change" by itself');
  if (tool === 'django') { const one = /RunPython\(/.test(code.mask) && !/reverse_code|RunPython\.noop/.test(code.mask) ? 'RunPython without reverse_code' : /RunSQL\(/.test(code.mask) && !/reverse_sql/.test(code.mask) ? 'RunSQL without reverse_sql' : null; return one ? r('partial', `Django undoes most operations by itself, but not ${one}`) : r('automatic', 'Django undoes these operations by itself'); }
  return r('none', 'No down part was found');
}

// ---- pending changes against the base --------------------------------------------------------------------------------------

/** The commit whose migrations count as history: the merge base of HEAD with the base branch. */
export function resolveBase(ctx, ref = null) {
  const git = ctx.git; if (!git?.isRepo() || !git.head()) return { ref: null, commit: null, note: 'Not a Git repository with commits, so migration history is not checked' };
  const targets = (ctx.config?.delivery?.routes ?? []).map((r) => r.target).filter(Boolean);
  const cands = uniq([ref, ctx.config?.migrations?.baseBranch, ...targets.flatMap((t) => [`origin/${t}`, t]), 'origin/main', 'main', 'origin/master', 'master'].filter(Boolean));
  for (const c of cands) { const sha = git.resolve(c); if (!sha) { if (c === ref) fail('BAD_BASE', `"${clip(ref, 80)}" is not a branch or commit here.`); continue; } const mb = git.mergeBase(sha, 'HEAD') ?? sha; return { ref: c, commit: mb, note: mb === git.head() ? `${c} is this branch's own commit, so only uncommitted migrations are new` : null }; }
  return { ref: 'HEAD', commit: git.head(), note: 'No base branch was found, so migrations are compared with HEAD: only uncommitted ones are new' };
}

/** One changed migration. `now` is null for a removed file, `before` null for a new one. Returns null when nothing changed. */
function entryOf(file, cls, { now, before }, files, runners = []) {
  if (now == null && before == null) return null;
  const hash = now == null ? `deleted:${migrationHash(before)}` : migrationHash(now);
  if (before != null && now != null && migrationHash(before) === hash) return null;
  const history = before == null ? null : now == null ? 'deleted' : 'edited';
  const analysis = now == null ? null : analyseMigration(file, now, { ...cls, files, runners });
  return { file: toPosix(file), tool: analysis?.tool ?? cls.tool, role: cls.role, hash, inBase: before != null, history, analysis };
}

/** Does this change need the user's typed approval? Anything destructive, and any change to migration history. */
export const needsApproval = (e) => !!e.history || !!e.analysis?.destructive;
export const backupNeeded = (e) => !!e.analysis?.dataLoss;

/** Every migration file of the project, read as it is now. For "devpilot migrations show". */
export function listMigrations(ctx) {
  const extra = ctx.config?.migrations?.paths ?? []; const files = projectFiles(ctx.root, ctx.git); const list = []; let unread = 0; const runners = runnerFinder((f) => readText(ctx.root, f));
  for (const f of files) { const cls = classifyMigration(f, extra); if (!cls) continue; const text = readText(ctx.root, f); if (text === null) { unread++; continue; } list.push(analyseMigration(f, text, { ...cls, files, runners: runners(f) })); }
  return { migrations: list, unread, tools: uniq(list.map((m) => m.tool)) };
}

/** Migrations changed in the working folder compared with the base: committed on this branch, uncommitted or untracked. */
export function pendingMigrations(ctx, { base = null } = {}) {
  const extra = ctx.config?.migrations?.paths ?? []; const files = projectFiles(ctx.root, ctx.git); const b = resolveBase(ctx, base); const notes = b.note ? [b.note] : [];
  let changed;
  if (b.commit) changed = uniq([...ctx.git.zlist(['diff', '--relative', '--name-only', '--no-renames', '-z', b.commit]), ...ctx.git.zlist(['ls-files', '-z', '--others', '--exclude-standard'])].map(toPosix));
  else changed = files;
  const entries = []; const runners = runnersBoth(runnerFinder((f) => readText(ctx.root, f)), b.commit ? runnerFinder((f) => ctx.git.fileAt(b.commit, `./${f}`)) : null);
  for (const f of changed) {
    const cls = classifyMigration(f, extra); if (!cls) continue;
    const exists = fs.existsSync(path.join(ctx.root, f)); const now = exists ? readText(ctx.root, f) : null;
    if (exists && now === null) { notes.push(`${f} is larger than 2 MB or unreadable, so it was not checked`); continue; }
    const e = entryOf(f, cls, { now, before: b.commit ? ctx.git.fileAt(b.commit, `./${f}`) : null }, files, runners(f)); if (e) entries.push(e);
  }
  return { base: b, entries, notes };
}

/** Migrations changed between two commits, read from Git, for the delivery gate. */
export function changedMigrations(ctx, base, head) {
  const extra = ctx.config?.migrations?.paths ?? []; const list = ctx.git.changedBetween(base, head).filter((f) => classifyMigration(f, extra));
  if (!list.length) return [];
  const tree = ctx.git.zlist(['ls-tree', '-r', '-z', '--name-only', head]).map(toPosix); const inTree = new Set(tree);
  // The project files are read as they are in the delivered commit, like the migrations themselves, and a runner counts
  // only when the base used it too.
  const before = new Set(ctx.git.zlist(['ls-tree', '-r', '-z', '--name-only', base]).map(toPosix));
  const runners = runnersBoth(runnerFinder((f) => (inTree.has(f) ? ctx.git.fileAt(head, f) : null)), runnerFinder((f) => (before.has(f) ? ctx.git.fileAt(base, f) : null)));
  return list.map((f) => entryOf(f, classifyMigration(f, extra), { now: ctx.git.fileAt(head, f), before: ctx.git.fileAt(base, f) }, tree, runners(f))).filter(Boolean);
}

// ---- approvals -------------------------------------------------------------------------------------------------------------

const fileDecision = (file) => `file:${file}`;
const bindingOf = (e) => `${e.file}#${e.hash}`;
/** Only the user's own typed answer counts. A choice in a dialog, an agent's answer or a forged record does not. */
const typedByUser = (a) => byUser(a) && a.evidence?.source === 'user-prompt';

/** The state of the approval for one change: current (typed, for this exact content), pending, outdated or not typed. */
export function migrationApproval(d, e) {
  const list = Object.values(d.approvals ?? {}).filter((a) => a.kind === 'migration' && a.decision === fileDecision(e.file)); const mine = (a) => a.binding === bindingOf(e);
  return { current: list.filter((a) => mine(a) && typedByUser(a)).at(-1) ?? null, pending: list.find((a) => mine(a) && a.status === 'pending') ?? null, outdated: list.filter((a) => !mine(a) && a.status === 'approved').at(-1) ?? null, notTyped: list.filter((a) => mine(a) && a.status === 'approved' && !typedByUser(a)).at(-1) ?? null };
}

const what = (e) => [e.history === 'edited' ? 'changes a migration that already exists on the base branch' : e.history === 'deleted' ? 'removes a migration that exists on the base branch' : null, ...(e.analysis?.kinds ?? []).filter((k) => OPERATIONS[k].approval).map((k) => (k === 'down-part' && e.analysis.downPart ? `${OPERATIONS[k].text} (${e.analysis.downPart})` : OPERATIONS[k].text))].filter(Boolean).join('; ');

/** Asks the user to allow one destructive migration or history change, bound to the file's content hash. */
export function askToAllowMigration(ctx, d, emit, e) {
  if (!needsApproval(e)) fail('NOT_NEEDED', `${e.file} has no destructive operation and changes no migration history, so it needs no approval.`);
  const st = migrationApproval(d, e); if (st.current) return st.current;
  const ops = (e.analysis?.operations ?? []).filter((o) => o.approval);
  const details = [
    `File: ${e.file} (${e.tool}), content ${e.hash.slice(0, 20)}. The approval counts only for exactly this content: any later edit needs a new one`,
    ...ops.slice(0, 10).map((o) => `Line ${o.line}: ${OPERATIONS[o.op].text}${o.why ? ` (${o.why})` : ''}${o.nested ? ' (inside a function or block)' : ''}. ${o.statement}`), ...(ops.length > 10 ? [`and ${ops.length - 10} more`] : []),
    ...(e.history ? [`History: ${e.history === 'edited' ? 'this migration exists on the base branch and is changed. A database that ran the old version will not run it again' : 'this migration exists on the base branch and is removed. Databases that ran it keep its changes'}`] : []),
    `Way back: ${e.analysis?.rollback.text ?? 'not applicable, the file is removed'}`,
    backupNeeded(e) ? 'Backup: needed. Approving also confirms that a current backup of the affected data exists, or that losing it is acceptable. DevPilot takes no backup' : 'Backup: not needed for this change, as no rows or values are removed or rewritten',
    'DevPilot runs no migration. It is checked against a development database only through migrations.verifyCommand',
  ];
  return requestApproval(ctx, d, emit, { kind: 'migration', title: `Allow the ${e.history ? 'change to migration history' : 'destructive migration'} ${e.file}`, decision: fileDecision(e.file), binding: bindingOf(e), items: { file: e.file, hash: e.hash, tool: e.tool, operations: uniq(ops.map((o) => o.op)), history: e.history, backupNeeded: backupNeeded(e) }, details });
}

const LOCAL = new Set(['development', 'test']);
const SHARED_WORDS = /(?:^|[^a-z])(prod|production|live|staging|stage|uat|preprod|shared)(?:[^a-z]|$)/i;
/** Where migrations.verifyCommand runs, as configured. A command that names another environment counts as that one. */
export function targetOf(cfg = {}) {
  const environment = cfg.environment ?? 'development'; const named = SHARED_WORDS.exec((cfg.verifyCommand ?? []).join(' '))?.[1]?.toLowerCase() ?? null;
  // The configured name is always shown, and so is a target the command names: a title that only said "development"
  // would ask the user to approve the opposite of what the command may reach.
  const text = named ? `the ${environment} database as configured, though the command names "${named}", so it may reach a non-development database` : `the ${environment} database`;
  return { environment, named, text, local: LOCAL.has(environment) && !named, why: !LOCAL.has(environment) ? `migrations.environment is "${environment}"${named ? ` and the command names "${named}"` : ''}` : named ? `the command names "${named}"` : `migrations.environment is "${environment}"` };
}
/** What a verification run ran: the command and its environment. A run of another command verifies nothing now. */
const setupOf = (cfg) => hashOf({ command: cfg.verifyCommand ?? [], environment: cfg.environment ?? 'development' });
const runBinding = (cfg, entries) => hashOf({ command: cfg.verifyCommand ?? [], environment: cfg.environment ?? 'development', files: Object.fromEntries(entries.map((e) => [e.file, e.hash])) });

/** Asks the user to allow one run of the verification command against a database that is not a disposable development one. */
export function askToRunMigrations(ctx, d, emit, entries) {
  const cfg = ctx.config.migrations ?? {}; const t = targetOf(cfg);
  if (!(cfg.verifyCommand ?? []).length) fail('NOT_CONFIGURED', 'migrations.verifyCommand is not set, so there is nothing to run.');
  if (t.local) fail('NOT_NEEDED', 'The command runs against a development database, which needs no approval. Run: devpilot migrations verify');
  const risky = entries.filter(needsApproval);
  return requestApproval(ctx, d, emit, { kind: 'migration', title: `Run the migrations against ${t.text} once`, decision: `run:${t.environment}`, binding: runBinding(cfg, entries), items: { command: cfg.verifyCommand, environment: t.environment, named: t.named, files: Object.fromEntries(entries.map((e) => [e.file, e.hash])) },
    details: [`Command: ${clip(redact(cfg.verifyCommand.join(' ')), 300)}`, `Target: not a disposable development database (${t.why})`, `${entries.length} changed migration(s)${risky.length ? `, ${risky.length} destructive or changing history: ${risky.slice(0, 5).map((e) => e.file).join(', ')}` : ''}`,
      risky.some(backupNeeded) ? 'Backup: needed. Approving also confirms that a current backup of this database exists' : 'Backup: no data-losing operation was found, but a backup of a shared database is still advised',
      'The approval counts for one run of exactly this command and these files'] });
}

// ---- the gate --------------------------------------------------------------------------------------------------------------

/** Why delivery of these changes must wait: missing typed approvals and, when a command is configured, missing verification. */
export function migrationGate(ctx, d, entries) {
  const reasons = []; const cfg = ctx.config.migrations ?? {};
  for (const e of entries.filter(needsApproval)) {
    const st = migrationApproval(d, e); if (st.current) continue;
    reasons.push({ code: 'MIGRATION_APPROVAL', file: e.file, text: `${e.file} ${what(e)}. It needs the user's typed approval of this exact content${backupNeeded(e) ? ' and a confirmed backup' : ''}${st.outdated ? `. ${st.outdated.id} approved an earlier version of the file and does not count` : ''}${st.notTyped ? `. ${st.notTyped.id} was not typed by the user and does not count` : ''}${st.pending ? `. ${st.pending.id} is asked and not answered yet` : ''}`, remedy: st.pending ? `The user types: approve ${st.pending.id}` : `devpilot migrations authorize ${e.file}` });
  }
  let verification = null;
  if ((cfg.verifyCommand ?? []).length) {
    // A run counts only for the command and environment configured now: a no-op command run once and then put back
    // verifies nothing. Runs recorded before the command was kept with them do not count either.
    const runs = d.meta.migrationRuns?.runs ?? []; const setup = setupOf(cfg); const wanted = entries.filter((e) => e.analysis && e.role !== 'down');
    const runOf = (e) => runs.filter((r) => r.ok && r.setup === setup && r.files?.[e.file] === e.hash).at(-1) ?? null;
    const covered = wanted.map((e) => ({ file: e.file, run: runOf(e)?.id ?? null })); const open = covered.filter((c) => !c.run);
    const other = runs.some((r) => r.ok && r.setup !== setup && open.some((c) => r.files?.[c.file] === wanted.find((e) => e.file === c.file).hash));
    verification = { wanted: wanted.length, runs: uniq(covered.map((c) => c.run).filter(Boolean)), open: open.map((c) => c.file) };
    if (open.length) reasons.push({ code: 'MIGRATION_UNVERIFIED', text: `${open.length} changed migration(s) have no passing run of migrations.verifyCommand with their current content: ${open.slice(0, 5).map((c) => c.file).join(', ')}${other ? '. A passing run of another command or environment does not count' : ''}`, remedy: 'devpilot migrations verify' });
  }
  return { ok: reasons.length === 0, reasons, checked: entries.length, verification };
}

/** The migration gate of one delivery route, like the security gate: one blocker while it fails, resolved once it passes. */
export function migrationDeliveryGate(ctx, route, { base, head }) {
  const entries = changedMigrations(ctx, base, head); const title = `Delivery to ${route.target} is held by migration governance`;
  // Nothing to decide and nothing to resolve: the state is left alone.
  if (!entries.length && !openBlockers(ctx.state).some((x) => x.migrationGate && x.title === title)) return { ok: true, reasons: [], checked: 0 };
  return ctx.store.transact((d, emit) => {
    const g = migrationGate(ctx, d, entries);
    if (g.ok) { for (const b of openBlockers(d).filter((x) => x.migrationGate && x.title === title)) { Object.assign(b, { status: 'resolved', resolution: 'The migrations are approved and verified as required', closedAt: nowIso(ctx.now()) }); emit('blocker.resolved', { summary: `${b.id} resolved: the migrations are approved and verified as required` }); } return g; }
    const evidence = clip(g.reasons.map((r) => `${r.text}. Remedy: ${r.remedy}`).join('\n'), 2000);
    const b = addBlocker(ctx, d, emit, { kind: 'technical', class: 'approval', title, source: 'delivery', evidence, recommended: g.reasons[0].remedy, risks: ['Delivering now could lose data, or break databases that already ran a migration'] });
    b.route = route.id; b.migrationGate = true; b.evidence = evidence;
    return g;
  });
}

// ---- records ---------------------------------------------------------------------------------------------------------------

export const migrationId = (file) => `MIG-${sha256(toPosix(file)).slice(0, 12)}`;

/** Records a check: one record for each changed migration. Earlier records that are no longer changed are marked settled. */
export function recordCheck(ctx, d, emit, p, gate) {
  const at = nowIso(ctx.now()); const seen = new Set(); d.migrations ??= {};
  for (const e of p.entries) {
    const id = migrationId(e.file); seen.add(id); const st = migrationApproval(d, e); const cur = d.migrations[id];
    const rec = { id, file: e.file, tool: e.tool, role: e.role, hash: e.hash, status: 'pending', inBase: e.inBase, history: e.history, operations: e.analysis?.operations ?? [], more: e.analysis?.more ?? 0, destructive: needsApproval(e), rollback: e.analysis?.rollback ?? null,
      backup: { needed: backupNeeded(e), confirmed: backupNeeded(e) && st.current ? st.current.id : null }, approval: st.current?.id ?? null, base: p.base.commit, checkedAt: at };
    const changed = !cur || cur.hash !== e.hash || cur.status !== 'pending' || cur.approval !== rec.approval;
    d.migrations[id] = { ...rec, firstSeen: cur?.firstSeen ?? at, history: changed ? [...(cur?.history ?? []), { at, event: cur ? 'changed' : 'found', hash: e.hash.slice(0, 20), approval: rec.approval }].slice(-HISTORY) : cur.history };
    if (changed) emit('migrations.checked', { summary: `${e.file}: ${needsApproval(e) ? `${what(e)}${rec.approval ? `, approved by the user in ${rec.approval}` : ', needs a typed approval'}` : 'no destructive operation'}` });
  }
  for (const r of Object.values(d.migrations)) if (!seen.has(r.id) && r.status === 'pending') { r.status = 'settled'; r.history = [...(r.history ?? []), { at, event: 'no longer changed against the base' }].slice(-HISTORY); }
  const all = Object.values(d.migrations); if (all.length > RECORDS) for (const r of all.filter((x) => x.status !== 'pending').sort((a, b) => (a.checkedAt < b.checkedAt ? -1 : 1)).slice(0, all.length - RECORDS)) delete d.migrations[r.id];
  d.meta.migrationCheck = { at, base: p.base.commit, ref: p.base.ref, changed: p.entries.length, ok: gate.ok, reasons: gate.reasons.length };
}

/** "devpilot migrations check": the changes against the base, recorded, with the gate's answer. */
export function checkMigrations(ctx, { base = null } = {}) {
  const p = pendingMigrations(ctx, { base });
  const gate = ctx.store.transact((d, emit) => { const g = migrationGate(ctx, d, p.entries); recordCheck(ctx, d, emit, p, g); return g; });
  return { ...p, gate, target: targetOf(ctx.config.migrations ?? {}), verifyCommand: (ctx.config.migrations?.verifyCommand ?? []).length > 0 };
}

/** Asks for the approval a change needs. `run` asks to run the verification command against a non-development database. */
export function authorizeMigration(ctx, { file = null, run = false, base = null } = {}) {
  const p = pendingMigrations(ctx, { base });
  if (run) return ctx.store.transact((d, emit) => askToRunMigrations(ctx, d, emit, p.entries));
  if (!file) fail('USAGE', 'Name the migration file: devpilot migrations authorize <file>');
  const want = toPosix(path.relative(ctx.root, path.resolve(ctx.root, file))); const e = p.entries.find((x) => x.file === want);
  if (!e) fail('NOT_PENDING', `${want} is not a changed migration compared with ${p.base.ref ?? 'the base'}, so there is nothing to approve.`);
  return ctx.store.transact((d, emit) => askToAllowMigration(ctx, d, emit, e));
}

/**
 * Runs migrations.verifyCommand and records the command, exit code and redacted output as evidence. It runs at once
 * against a development database; any other target needs the user's typed approval of this exact run, used once.
 */
export async function verifyMigrations(ctx, { base = null } = {}) {
  const cfg = ctx.config.migrations ?? {}; const command = cfg.verifyCommand ?? [];
  if (!command.length) fail('NOT_CONFIGURED', 'migrations.verifyCommand is not set. DevPilot never connects to a database itself: set a command that applies the migrations to a disposable development database and checks the result. Until then nothing is verified.');
  const p = pendingMigrations(ctx, { base }); const t = targetOf(cfg); const binding = runBinding(cfg, p.entries); let approval = null;
  if (!t.local) {
    // Found and used in one step, before the run starts: two runs at once, or a run stopped halfway, cannot use it again.
    approval = ctx.store.transact((d) => { const a = Object.values(d.approvals).filter((x) => x.kind === 'migration' && x.decision === `run:${t.environment}` && x.binding === binding && typedByUser(x) && !x.migrationRunUsed).at(-1); if (a) a.migrationRunUsed = nowIso(ctx.now()); return a ?? null; });
    if (!approval) fail('NEEDS_APPROVAL', `The command would run against a database that is not a disposable development one (${t.why}). That needs the user's typed approval of exactly this run: devpilot migrations authorize --run, then the user types the answer. Nothing was run.`);
  }
  const r = await execute({ id: 'migrations-verify', command, cwd: '.', timeoutSeconds: cfg.timeoutSeconds ?? 600 }, ctx.root, { DEVPILOT_MIGRATIONS_ENVIRONMENT: t.environment });
  const out = r.output ?? ''; const ok = r.exitCode === 0;
  return ctx.store.transact((d, emit) => {
    const box = (d.meta.migrationRuns ??= { seq: 0, runs: [] }); box.seq = (box.seq ?? 0) + 1;
    const rec = { id: `MV-${box.seq}`, at: nowIso(ctx.now()), environment: t.environment, named: t.named, target: t.text, local: t.local, setup: setupOf(cfg), command: clip(redact(command.join(' ')), 500), exitCode: r.exitCode, status: r.status, ok, note: r.note ?? null, durationMs: r.durationMs, outputHash: sha256(out), output: clip(redact(out), 2000), files: Object.fromEntries(p.entries.filter((e) => e.analysis).slice(0, 200).map((e) => [e.file, e.hash])), approval: approval?.id ?? null, base: p.base.commit };
    box.runs = [...(box.runs ?? []), rec].slice(-RUNS_KEPT);
    emit('migrations.verified', { summary: `${rec.id}: migrations.verifyCommand ${ok ? 'passed' : `failed (exit code ${r.exitCode ?? 'none'}${r.note ? `, ${r.note}` : ''})`} against ${t.text}, ${Object.keys(rec.files).length} changed migration(s)` });
    return rec;
  });
}

// ---- text ------------------------------------------------------------------------------------------------------------------

const opsText = (a) => (a.operations.length ? a.operations.map((o) => `    line ${o.line}: ${o.op}${o.approval ? '' : ' (no approval needed)'}${o.why ? ` (${o.why})` : ''}. ${o.statement}`).join('\n') + (a.more ? `\n    and ${a.more} more` : '') : '    no destructive operation');

export function migrationsListText(r) {
  if (!r.migrations.length) return `No migration files found${r.unread ? ` (${r.unread} too large or unreadable)` : ''}. Tools looked for: Prisma, Knex, Sequelize, TypeORM, Django, Alembic, Rails, Flyway, Liquibase, EF Core, golang-migrate and SQL folders. More places: migrations.paths`;
  return [`${r.migrations.length} migration file(s): ${r.tools.join(', ')}${r.unread ? `. ${r.unread} too large or unreadable` : ''}`, ...r.migrations.map((m) => `  ${m.file} [${m.tool}${m.role === 'up' ? '' : `, ${m.role}`}] ${m.destructive ? `DESTRUCTIVE: ${m.kinds.filter((k) => OPERATIONS[k].approval).join(', ')}` : m.kinds.length ? m.kinds.join(', ') : 'nothing destructive'}. Way back: ${m.rollback.status}`)].join('\n');
}

export function checkText(r, d = null) {
  const lines = [`Base: ${r.base.ref ? `${r.base.ref}${r.base.commit ? ` (${r.base.commit.slice(0, 10)})` : ''}` : 'none'}${r.notes.length ? `\n${r.notes.map((n) => `Note: ${n}`).join('\n')}` : ''}`, `Changed migrations: ${r.entries.length}`];
  for (const e of r.entries) {
    const st = d ? migrationApproval(d, e) : null;
    lines.push(`  ${e.file} [${e.tool}]${e.history ? ` HISTORY: ${e.history === 'edited' ? 'changes a migration that exists on the base branch' : 'removes a migration that exists on the base branch'}` : e.inBase ? '' : ' new'}`);
    if (e.analysis) { lines.push(opsText(e.analysis)); lines.push(`    Way back: ${e.analysis.rollback.status}. ${e.analysis.rollback.text}`); }
    if (needsApproval(e)) lines.push(`    Approval: ${st?.current ? `given by the user in ${st.current.id}` : st?.pending ? `asked in ${st.pending.id}, not answered` : 'needed, typed by the user, for this exact content'}`);
    if (backupNeeded(e)) lines.push(`    Backup: needed${st?.current ? `, confirmed by the user in ${st.current.id}` : ', not confirmed'}. DevPilot takes none`);
  }
  const v = r.gate.verification;
  // What the runs cover now, so a passing run is not followed by the same request to run it.
  const state = !v ? 'Run: devpilot migrations verify' : !v.wanted ? 'No changed migration needs a run' : !v.open.length ? `Verified by ${v.runs.join(', ')} for the current content of every changed migration` : `${v.open.length} of ${v.wanted} changed migration(s) not yet verified with this command and their current content. Run: devpilot migrations verify`;
  lines.push(r.verifyCommand ? `Verification: migrations.verifyCommand against ${r.target.text ?? `the ${r.target.environment} database`}${r.target.local ? '' : ` (not local: ${r.target.why}; each run needs a typed approval)`}. ${state}` : 'Verification: not configured (migrations.verifyCommand). Nothing was run against a database');
  lines.push(r.gate.ok ? 'Delivery gate: passes' : `Delivery gate: HOLDS delivery\n${r.gate.reasons.map((x) => `  - ${x.text}\n    Remedy: ${x.remedy}`).join('\n')}`);
  return lines.join('\n');
}

export const migrationRunText = (rec) => `${rec.id}: migrations.verifyCommand ${rec.ok ? 'passed' : 'FAILED'} against ${rec.target ?? `the ${rec.environment} database`} (exit code ${rec.exitCode ?? 'none'}${rec.note ? `, ${rec.note}` : ''}). Command: ${rec.command}\nCovers ${Object.keys(rec.files).length} changed migration(s). Output (redacted):\n${rec.output}`;
