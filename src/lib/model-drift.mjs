// Model drift: the approved data model (models.json) against the database schema and the types in the code.
//
// Read by a static scan, in one pass over each file: Prisma schemas, CREATE TABLE and ALTER TABLE in SQL files (in file
// order, so later migrations win), TypeORM entities, Sequelize models, SQLAlchemy and Django models for the database;
// TypeScript interfaces and object types, Python dataclasses and Pydantic models for the types. Only declarations with
// the name of an entity or DTO are compared. A schema written in a way this scan does not read is "not checked", never
// "no drift".
import fs from 'node:fs';
import path from 'node:path';
import { approvedVersion, artifactFile, readManifest } from './artifacts.mjs';
import { clip, toPosix, uniq } from './util.mjs';

const SKIP = /(?:^|\/)(?:node_modules|dist|build|out|\.next|\.nuxt|coverage|vendor|\.venv|venv|__pycache__|\.devpilot|site-packages|\.git)\//;
const TEST = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|cypress|playwright|fixtures?|mocks?|__mocks__)\/|\.(?:test|spec|e2e|stories)\.[^/]+$|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/i;
const JS = /\.(?:m?[jt]sx?|c[jt]s)$/i; const TS = /\.(?:tsx?|mts|cts)$/i; const PY = /\.py$/i; const SQL = /\.sql$/i; const PRISMA = /\.prisma$/i;
const FRONTEND = /\.[jt]sx$|(?:^|\/)(?:frontend|client|web|ui|pages|components|views|app\/(?:routes|pages)|apps\/web)\//i;
const MAX_FILE = 1024 * 1024; const MAX_FILES = 5000; const MAX_BLOCK = 200_000;
export const DATABASE_KINDS = { prisma: 'Prisma schema', sql: 'SQL', typeorm: 'TypeORM', sequelize: 'Sequelize', sqlalchemy: 'SQLAlchemy', django: 'Django' };
export const TYPE_KINDS = { typescript: 'TypeScript', python: 'Python dataclass or Pydantic' };

const read = (dir, f) => { try { const p = path.join(dir, f); const st = fs.statSync(p); return st.isFile() && st.size <= MAX_FILE ? fs.readFileSync(p, 'utf8') : ''; } catch { return ''; } };
/** Line numbers by binary search over the line starts, so a file with many declarations stays linear. */
const lineFinder = (text) => { const starts = [0]; for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1); return (at) => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= at) lo = mid; else hi = mid - 1; } return lo + 1; }; };
/**
 * Comments replaced by spaces, newlines kept, so positions and line numbers stay the same. An apostrophe in a comment ("the
 * user's record") would otherwise be read as the start of a quoted text and swallow the declarations after it. 'js' removes
 * // and /* *\/ comments (also used for Prisma), 'sql' removes -- and /* *\/ comments. Quoted text is kept; in 'js' a ' or
 * " quote ends at the end of its line, as it does in the language. One pass, so linear.
 */
export function stripComments(text, style = 'js') {
  const out = []; let from = 0; let quote = null; const n = text.length;
  const blank = (a, b) => { out.push(text.slice(from, a), text.slice(a, b).replace(/[^\n]/g, ' ')); from = b; };
  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (quote) { if (ch === '\\' && style === 'js') i += 1; else if (ch === quote || (ch === '\n' && style === 'js' && quote !== '`')) quote = null; continue; }
    if (ch === '"' || ch === "'" || (ch === '`' && style === 'js')) { quote = ch; continue; }
    const next = text[i + 1];
    if ((style === 'js' && ch === '/' && next === '/') || (style === 'sql' && ch === '-' && next === '-')) { let e = text.indexOf('\n', i); if (e < 0) e = n; blank(i, e); i = e - 1; continue; }
    if (ch === '/' && next === '*') { let e = text.indexOf('*/', i + 2); e = e < 0 ? n : e + 2; blank(i, e); i = e - 1; }
  }
  out.push(text.slice(from)); return out.join('');
}
/**
 * How much block() may read in one file: a few times its length. Each declaration's block is read once in a normal file;
 * unclosed or deeply nested heads in a hostile file would otherwise read the rest of the file once per head.
 */
const budgetFor = (text) => ({ left: Math.max(MAX_BLOCK, 4 * text.length), out: false });
/** The text between a bracket at `open` and its partner, skipping quoted text. null when it is not closed or the budget is spent. */
function block(text, open, pair = '{}', budget = null) {
  const [o, c] = pair; let depth = 0; let quote = null;
  for (let i = open; i < text.length && i - open < MAX_BLOCK; i++) {
    if (budget && --budget.left < 0) { budget.out = true; return null; }
    const ch = text[i];
    if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === o) depth += 1;
    else if (ch === c && --depth === 0) return { body: text.slice(open + 1, i), end: i };
  }
  return null;
}
/** Split at commas (or another mark) outside brackets and quotes. */
function topLevel(text, marks = ',') {
  const out = []; let depth = 0; let quote = null; let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if ('([{<'.includes(ch)) depth += 1;
    else if (')]}>'.includes(ch) && !(ch === '>' && text[i - 1] === '=')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && marks.includes(ch)) { out.push(text.slice(from, i)); from = i + 1; }
  }
  out.push(text.slice(from)); return out.map((x) => x.trim()).filter(Boolean);
}
const skipSpace = (text, i) => { while (i < text.length && /\s/.test(text[i])) i += 1; return i; };
const unquote = (s) => String(s).replace(/^[`"'[]+|[`"'\]]+$/g, '');
const lastPart = (s) => unquote(String(s).split('.').at(-1));

// ---- names and types -------------------------------------------------------------------------------------------------

export const nameKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const singular = (k) => (k.endsWith('ies') && k.length > 4 ? `${k.slice(0, -3)}y` : k.endsWith('sses') ? k.slice(0, -2) : k.endsWith('s') && !k.endsWith('ss') && k.length > 2 ? k.slice(0, -1) : k);
export const sameName = (a, b) => singular(nameKey(a)) === singular(nameKey(b));

const FAMILIES = [
  ['uuid', /^(?:uuid|guid|uniqueidentifier|uuidfield|uuidv4)$/],
  ['string', /^(?:string|str|text|varchar|char|nvarchar|nchar|citext|charfield|textfield|emailfield|slugfield|urlfield|email|url|character|clob|tinytext|mediumtext|longtext|ntext|enum)$/],
  ['int', /^(?:int|integer|int2|int4|int8|bigint|smallint|tinyint|mediumint|serial|bigserial|smallserial|integerfield|bigintegerfield|smallintegerfield|positiveintegerfield|positivesmallintegerfield|autofield|bigautofield|long|short|biginteger|smallinteger)$/],
  ['decimal', /^(?:decimal|numeric|float|double|real|money|float4|float8|floatfield|decimalfield|bigdecimal)$/],
  ['num', /^(?:number)$/],
  ['bool', /^(?:bool|boolean|bit|booleanfield|nullbooleanfield)$/],
  ['time', /^(?:date|datetime|timestamp|timestamptz|time|timetz|datetimefield|datefield|timefield|instant|datetime2|smalldatetime|datetimeoffset)$/],
  ['json', /^(?:json|jsonb|object|dict|record|map|jsonfield|any|unknown|hstore)$/],
  ['bytes', /^(?:bytes|bytea|blob|binary|varbinary|buffer|uint8array|binaryfield|largebinary)$/],
];
/** { family, array } of a type as written in any of the supported languages. family null: not compared. */
export function typeFamily(raw, enums = new Set()) {
  let t = String(raw ?? '').trim(); let array = false;
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t.replace(/^(?:Optional|Mapped|Annotated)\[(.*)\]$/i, '$1').replace(/^(?:readonly[ \t]+)/, '').trim();
    const parts = t.includes('|') ? topLevel(t, '|').filter((x) => !/^(?:null|undefined|None)$/.test(x)) : [t];
    if (parts.length > 1) return { family: parts.every((x) => /^['"]/.test(x)) ? 'string' : null, array };
    t = parts[0] ?? '';
    if (/\[\]$/.test(t)) { array = true; t = t.slice(0, -2); } else if (/^(?:Array|ReadonlyArray|List|list|Set|set|Sequence|tuple)[<[](.*)[>\]]$/.test(t)) { array = true; t = t.replace(/^\w+[<[](.*)[>\]]$/, '$1'); } else if (/^ARRAY\b/i.test(t)) { array = true; t = t.replace(/^ARRAY\b/i, ''); }
    if (t === before) break;
  }
  if (/^['"]/.test(t)) return { family: 'string', array };
  const word = /[A-Za-z][A-Za-z0-9_]*/.exec(t.replace(/^(?:DataTypes|Sequelize|models|db|sa|sqlalchemy|types|fields)\./, ''))?.[0] ?? '';
  if (enums.has(nameKey(word))) return { family: 'enum', array };
  const k = word.toLowerCase(); const hit = FAMILIES.find(([, re]) => re.test(k));
  return { family: hit ? hit[0] : null, array };
}
/** In types, a date travels as a string in JSON, so a string type for a date field is not a mismatch. */
const fits = (a, b, types = false) => (types && [a, b].includes('time') && [a, b].includes('string')) || a === b || (a === 'num' && ['int', 'decimal'].includes(b)) || (b === 'num' && ['int', 'decimal'].includes(a)) || ([a, b].includes('uuid') && [a, b].includes('string')) || ([a, b].includes('enum') && [a, b].includes('string')) || a === 'json' || b === 'json';

// ---- parsers ---------------------------------------------------------------------------------------------------------

function prisma(text, file, budget = budgetFor(text)) {
  const out = []; const at = lineFinder(text);
  const enums = new Set([...text.matchAll(/^[ \t]*enum[ \t]+(\w+)[ \t]*\{/gm)].map((m) => nameKey(m[1])));
  const models = [...text.matchAll(/^[ \t]*(?:model|type|view)[ \t]+(\w+)[ \t]*\{/gm)];
  const names = new Set(models.map((m) => nameKey(m[1])));
  for (const m of models) {
    const b = block(text, m.index + m[0].length - 1, '{}', budget); if (!b) continue; const fields = []; let table = null;
    for (const raw of b.body.split('\n')) {
      const l = raw.trim(); const map = /^@@map\([ \t]*["']([^"']+)["']/.exec(l); if (map) { table = map[1]; continue; }
      const f = /^(\w+)[ \t]+(\w+)(\[\])?(\?)?/.exec(l); if (!f || l.startsWith('//') || l.startsWith('@')) continue;
      fields.push({ name: f[1], type: `${f[2]}${f[3] ?? ''}`, optional: !!f[4], relation: names.has(nameKey(f[2])), enum: enums.has(nameKey(f[2])) });
    }
    out.push({ name: m[1], table, kind: 'prisma', file, line: at(m.index), fields });
  }
  return out;
}

const SQL_NOT_COLUMN = /^(?:constraint|primary|foreign|unique|check|index|key|exclude|like|fulltext|spatial|period)\b/i;
function sqlColumn(def) {
  const d = def.trim(); const m = /^([`"[]?[\w$]+[`"\]]?)[ \t\r\n]+([A-Za-z]\w*)/.exec(d); if (!m || SQL_NOT_COLUMN.test(d)) return null;
  const rest = d.slice(m[0].length);
  return { name: unquote(m[1]), type: /^(?:\([^)]*\))?\[\]/.test(rest) ? `${m[2]}[]` : m[2], optional: !/\bnot[ \t\r\n]+null\b|\bprimary[ \t\r\n]+key\b/i.test(rest) };
}
/** CREATE, ALTER and DROP TABLE in order. `tables` carries the state from earlier files; each table keeps its fields in a Map by nameKey. */
function sql(text, file, tables, budget = budgetFor(text)) {
  const at = lineFinder(text); const events = []; let semi = -2;
  for (const m of text.matchAll(/\bcreate[ \t]+(?:(?:global[ \t]+|local[ \t]+)?(?:temporary|temp)[ \t]+)?table[ \t]+(?:if[ \t]+not[ \t]+exists[ \t]+)?([\w$."`[\]]+)/gi)) events.push({ at: m.index, kind: 'create', name: lastPart(m[1]), end: m.index + m[0].length });
  for (const m of text.matchAll(/\balter[ \t]+table[ \t]+(?:if[ \t]+exists[ \t]+)?(?:only[ \t]+)?([\w$."`[\]]+)/gi)) events.push({ at: m.index, kind: 'alter', name: lastPart(m[1]), end: m.index + m[0].length });
  for (const m of text.matchAll(/\bdrop[ \t]+table[ \t]+(?:if[ \t]+exists[ \t]+)?([\w$."`[\]]+)/gi)) events.push({ at: m.index, kind: 'drop', name: lastPart(m[1]) });
  events.sort((a, b) => a.at - b.at);
  for (const [n, e] of events.entries()) {
    const key = nameKey(e.name);
    if (e.kind === 'drop') { tables.delete(key); continue; }
    if (e.kind === 'create') {
      const open = skipSpace(text, e.end); if (text[open] !== '(') continue; const b = block(text, open, '()', budget); if (!b) continue;
      const fields = new Map(); for (const c of topLevel(b.body).map(sqlColumn).filter(Boolean)) if (!fields.has(nameKey(c.name))) fields.set(nameKey(c.name), c);
      tables.set(key, { name: e.name, kind: 'sql', file, line: at(e.at), fields }); continue;
    }
    const t = tables.get(key); if (!t) continue;
    // The statement ends at its semicolon, and never reaches into the next table statement. The next semicolon is looked up
    // once for all the statements before it, so a file without semicolons is still read once.
    if (semi !== -1 && semi < e.end) semi = text.indexOf(';', e.end);
    const stop = Math.min(semi < 0 ? e.end + 20000 : semi, events[n + 1]?.at ?? text.length, text.length); const stmt = text.slice(e.end, Math.max(e.end, stop));
    for (const clause of topLevel(stmt)) {
      const add = /^add[ \t]+(?:column[ \t]+)?(?:if[ \t]+not[ \t]+exists[ \t]+)?(.*)$/is.exec(clause); if (add) { const c = sqlColumn(add[1]); if (c) { t.fields.delete(nameKey(c.name)); t.fields.set(nameKey(c.name), c); } continue; }
      const drop = /^drop[ \t]+(?:column[ \t]+)?(?:if[ \t]+exists[ \t]+)?([`"[]?[\w$]+[`"\]]?)/i.exec(clause); if (drop && !/^drop[ \t]+(?:constraint|index|primary|foreign)\b/i.test(clause)) { t.fields.delete(nameKey(unquote(drop[1]))); continue; }
      const ren = /^rename[ \t]+(?:column[ \t]+)?([`"[]?[\w$]+[`"\]]?)[ \t]+to[ \t]+([`"[]?[\w$]+[`"\]]?)/i.exec(clause); if (ren) { const f = t.fields.get(nameKey(unquote(ren[1]))); if (f) { t.fields.delete(nameKey(f.name)); f.name = unquote(ren[2]); t.fields.set(nameKey(f.name), f); } continue; }
      const type = /^alter[ \t]+(?:column[ \t]+)?([`"[]?[\w$]+[`"\]]?)[ \t]+(?:set[ \t]+data[ \t]+)?type[ \t]+([A-Za-z]\w*)/i.exec(clause); if (type) { const f = t.fields.get(nameKey(unquote(type[1]))); if (f) f.type = type[2]; }
    }
  }
}

const RELATION = /^(?:ManyToOne|OneToOne|OneToMany|ManyToMany)$/;
function typeorm(text, file, budget = budgetFor(text)) {
  const out = []; const at = lineFinder(text);
  for (const m of text.matchAll(/@Entity[ \t]*\(/g)) {
    budget.left -= 2000; if (budget.left < 0) { budget.out = true; break; } // the class is looked for in the next 2,000 characters
    const args = block(text, m.index + m[0].length - 1, '()', budget); const table = args ? /^[ \t]*['"`]([^'"`]+)|name[ \t]*:[ \t]*['"`]([^'"`]+)/.exec(args.body) : null;
    const cls = /\bclass[ \t]+(\w+)[^{]{0,300}\{/.exec(text.slice(args?.end ?? m.index, (args?.end ?? m.index) + 2000)); if (!cls) continue;
    const open = (args?.end ?? m.index) + cls.index + cls[0].length - 1; const b = block(text, open, '{}', budget); if (!b) continue; const fields = [];
    for (const d of b.body.matchAll(/@(\w+)[ \t]*\(/g)) {
      const isCol = /Column$/.test(d[1]); if (!isCol && !RELATION.test(d[1])) continue;
      const call = block(b.body, d.index + d[0].length - 1, '()', budget); if (!call) continue; let i = skipSpace(b.body, call.end + 1);
      while (b.body[i] === '@') { const next = /^@\w+[ \t]*\(/.exec(b.body.slice(i, i + 200)); if (!next) break; const c = block(b.body, i + next[0].length - 1, '()', budget); if (!c) break; i = skipSpace(b.body, c.end + 1); }
      const p = /^(?:(?:public|private|protected|readonly|declare)[ \t]+)*(\w+)([?!])?[ \t]*:[ \t]*([^;=\n]+)/.exec(b.body.slice(i, i + 400)); if (!p) continue;
      const opt = /nullable[ \t]*:[ \t]*true/.test(call.body) || p[2] === '?';
      fields.push({ name: p[1], type: /type[ \t]*:[ \t]*['"]([\w ]+)['"]/.exec(call.body)?.[1] ?? (/^[ \t]*['"]([\w ]+)['"]/.exec(call.body)?.[1]) ?? p[3].trim(), optional: opt, relation: !isCol });
    }
    out.push({ name: cls[1], table: table ? table[1] ?? table[2] : null, kind: 'typeorm', file, line: at(m.index), fields });
  }
  return out;
}

function sequelizeFields(body) {
  const fields = [];
  for (const entry of topLevel(body)) {
    const m = /^['"]?(\w+)['"]?[ \t]*:([\s\S]*)$/.exec(entry); if (!m) continue; const v = m[2];
    const t = /(?:DataTypes|Sequelize)\.(\w+)/.exec(v)?.[1] ?? null; if (!t) continue;
    fields.push({ name: m[1], type: t, optional: !/allowNull[ \t]*:[ \t]*false|primaryKey[ \t]*:[ \t]*true/.test(v) });
  }
  return fields;
}
function sequelize(text, file, budget = budgetFor(text)) {
  if (!/\b(?:DataTypes|Sequelize)\.\w+/.test(text)) return [];
  const out = []; const at = lineFinder(text);
  for (const m of text.matchAll(/\.define[ \t]*\([ \t]*['"`](\w+)['"`][ \t]*,[ \t]*\{/g)) { const b = block(text, m.index + m[0].length - 1, '{}', budget); const fields = b ? sequelizeFields(b.body) : []; if (fields.length) out.push({ name: m[1], kind: 'sequelize', file, line: at(m.index), fields }); }
  for (const m of text.matchAll(/\b(\w+)\.init[ \t]*\([ \t]*\{/g)) { const b = block(text, m.index + m[0].length - 1, '{}', budget); const fields = b ? sequelizeFields(b.body) : []; if (fields.length) out.push({ name: m[1], kind: 'sequelize', file, line: at(m.index), fields }); }
  return out;
}

const indent = (l) => /^[ \t]*/.exec(l)[0].replace(/\t/g, '    ').length;
function python(text, file) {
  const out = []; const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const h = /^([ \t]*)class[ \t]+(\w+)[ \t]*(?:\(([^)\n]*)\)[ \t]*)?:/.exec(lines[i]); if (!h) continue;
    const base = h[3] ?? ''; let dec = false; for (let j = i - 1; j >= 0 && j >= i - 6 && /^[ \t]*@/.test(lines[j]); j--) if (/@(?:dataclasses\.)?dataclass\b|@attr\.s\b|@define\b/.test(lines[j])) dec = true;
    const own = indent(lines[i]); const body = []; let k = i + 1;
    for (; k < lines.length; k++) { const l = lines[k]; if (!l.trim() || /^[ \t]*#/.test(l)) continue; if (indent(l) <= own) break; body.push(l); }
    const first = body.length ? indent(body[0]) : 0; const top = body.filter((l) => indent(l) === first).map((l) => l.trim());
    // SQLModel is a table only with table=True; otherwise it is a Pydantic model.
    const kind = /\bmodels\.Model\b/.test(base) ? 'django' : /\bSQLModel\b/.test(base) ? (/table[ \t]*=[ \t]*True/.test(base) ? 'sqlalchemy' : 'pydantic') : /\b(?:Base|db\.Model|DeclarativeBase|Model)\b/.test(base) || top.some((l) => l.startsWith('__tablename__')) ? 'sqlalchemy' : /\bBaseModel\b/.test(base) ? 'pydantic' : dec ? 'dataclass' : null;
    if (!kind) continue;
    const fields = []; let table = null;
    for (const l of top) {
      const tn = /^__tablename__[ \t]*=[ \t]*['"]([^'"]+)/.exec(l); if (tn) { table = tn[1]; continue; }
      if (kind === 'django') { const f = /^(\w+)[ \t]*=[ \t]*models\.(\w+)\((.*)$/.exec(l); if (f) fields.push({ name: f[1], type: f[2], optional: /null[ \t]*=[ \t]*True/.test(f[3]), relation: /^(?:ForeignKey|OneToOneField|ManyToManyField)$/.test(f[2]) }); continue; }
      if (kind === 'sqlalchemy') {
        const f = /^(\w+)[ \t]*(?::[ \t]*([^=]+))?=[ \t]*(?:db\.|sa\.|sqlalchemy\.|orm\.)?(Column|mapped_column|relationship|Field)\((.*)$/.exec(l);
        if (f) { const ann = f[2]?.trim() ?? ''; const arg = /^[ \t]*(?:['"][^'"]*['"][ \t]*,[ \t]*)?(?:db\.|sa\.|sqlalchemy\.)?([A-Z]\w*)/.exec(f[4])?.[1]; fields.push({ name: f[1], type: arg ?? ann, optional: f[3] === 'Field' ? /Optional\[|\|[ \t]*None/.test(ann) : /nullable[ \t]*=[ \t]*False|primary_key[ \t]*=[ \t]*True/.test(f[4]) ? false : /Optional\[|\|[ \t]*None/.test(ann) || !/Mapped\[/.test(ann), relation: f[3] === 'relationship' }); continue; }
        const a = /^(\w+)[ \t]*:([^=#\n]*)/.exec(l); if (a && !a[1].startsWith('_') && /\bSQLModel\b/.test(base)) fields.push({ name: a[1], type: a[2].trim(), optional: /Optional\[|\|[ \t]*None/.test(a[2]) });
        continue;
      }
      const a = /^(\w+)[ \t]*:([^=#\n]*)(=.*)?$/.exec(l); if (!a || a[1].startsWith('_') || a[1] === 'model_config' || /^ClassVar\b/.test(a[2].trim())) continue;
      fields.push({ name: a[1], type: a[2].trim(), optional: /Optional\[|\|[ \t]*None/.test(a[2]) || /=[ \t]*None\b/.test(a[3] ?? '') });
    }
    // Django adds the primary key "id" itself unless a field is the primary key.
    if (kind === 'django' && !fields.some((f) => f.name === 'id') && !top.some((l) => /primary_key[ \t]*=[ \t]*True/.test(l))) fields.unshift({ name: 'id', type: 'AutoField', optional: false });
    out.push({ name: h[2], table, kind: kind === 'pydantic' || kind === 'dataclass' ? 'python' : kind, file, line: i + 1, fields });
  }
  return out;
}

function typescript(text, file, budget = budgetFor(text)) {
  const out = []; const at = lineFinder(text);
  // Every repetition is bounded, so a head that never reaches its "{" costs at most a few hundred characters.
  const heads = [...[...text.matchAll(/\binterface[ \t]+(?=(\w+))\1([^{\n;]{0,300})\{/g)].filter((m) => /^(?:[ \t]*<[^>]*>)?(?:[ \t]+extends\b.*)?[ \t]*$/.test(m[2])), ...text.matchAll(/\btype[ \t]+(\w+)(?:<[^>=\n]{0,300}>)?[ \t]*=[ \t]*\{/g)].sort((a, b) => a.index - b.index);
  let inside = -1; // the end of the last declaration read: a head inside it is part of its body, not a declaration
  for (const m of heads) {
    if (m.index < inside) continue;
    const b = block(text, m.index + m[0].length - 1, '{}', budget); if (!b) continue; inside = b.end; const fields = [];
    for (const member of topLevel(b.body, ';,\n')) {
      const f = /^(?:readonly[ \t]+)?['"]?([\w$]+)['"]?(\?)?[ \t]*:([\s\S]*)$/.exec(member); if (!f || /^\s*\(/.test(f[3])) continue;
      fields.push({ name: f[1], type: f[3].trim().replace(/[;,]$/, ''), optional: !!f[2] || /\|[ \t]*(?:undefined|null)\b/.test(f[3]) });
    }
    out.push({ name: m[1], kind: 'typescript', file, line: at(m.index), fields });
  }
  return out;
}

/** Declarations in the project: { database, types, unsupported, files }. Each declaration: { name, table, kind, file, line, fields }. */
export function scanModels(dir, files) {
  const list = files.map(toPosix).filter((f) => !SKIP.test(f) && !TEST.test(f)).sort().slice(0, MAX_FILES);
  const database = []; const types = []; const unsupported = new Set(); const tables = new Map(); const used = new Set();
  for (const f of list) {
    const ext = PRISMA.test(f) ? 'prisma' : SQL.test(f) ? 'sql' : JS.test(f) ? 'js' : PY.test(f) ? 'py' : null; if (!ext) continue;
    const raw = read(dir, f); if (!raw) continue; const before = database.length + types.length + tables.size;
    // Comments go first, so that an apostrophe or a bracket in one does not change what is read; positions stay the same.
    const t = ext === 'py' ? raw : stripComments(raw, ext === 'sql' ? 'sql' : 'js'); const budget = budgetFor(t);
    if (ext === 'prisma') database.push(...prisma(t, f, budget));
    else if (ext === 'sql') sql(t, f, tables, budget);
    else if (ext === 'js') {
      if (/@Entity[ \t]*\(/.test(t)) database.push(...typeorm(t, f, budget)); database.push(...sequelize(t, f, budget));
      if (TS.test(f)) for (const x of typescript(t, f, budget)) types.push({ ...x, layer: FRONTEND.test(f) ? 'frontend' : 'backend' });
      if (/\bnew[ \t]+(?:mongoose\.)?Schema[ \t]*\(/.test(t)) unsupported.add('Mongoose schemas');
      if (/\b(?:pgTable|mysqlTable|sqliteTable)[ \t]*\(/.test(t)) unsupported.add('Drizzle tables');
    } else for (const x of python(t, f)) (x.kind === 'python' ? types : database).push(x.kind === 'python' ? { ...x, layer: 'backend' } : x);
    if (budget.out) unsupported.add(`Some declarations in ${f}, which has more unclosed or nested blocks than this scan reads,`);
    if (database.length + types.length + tables.size > before) used.add(f);
  }
  for (const x of tables.values()) { database.push({ ...x, fields: [...x.fields.values()] }); used.add(x.file); }
  return { database, types, unsupported: [...unsupported], files: [...used] };
}

/** The approved models.json, or { reason } when there is none that can be used. */
export function approvedModels(root) {
  const v = approvedVersion(readManifest(root), 'data');
  if (!v?.files.some((f) => f.path === 'models.json')) return { reason: 'There is no approved models.json to compare with' };
  try { return { doc: JSON.parse(fs.readFileSync(artifactFile(root, 'data', v.v, 'models.json'), 'utf8').replace(/^\uFEFF/, '')), source: `models.json of data model version ${v.v}` }; } catch (e) { return { reason: `The approved models.json could not be read: ${clip(e.message, 200)}` }; }
}

// ---- the comparison --------------------------------------------------------------------------------------------------

const where = (x) => `${x.file}:${x.line}`;
const label = (x) => DATABASE_KINDS[x.kind] ?? TYPE_KINDS[x.kind] ?? x.kind;
/** A field of the model is present when a field has its name, or its name with "Id" for a reference. */
const findField = (decl, f) => { const k = nameKey(f.name); return decl.fields.find((x) => nameKey(x.name) === k) ?? (f.references ? decl.fields.find((x) => nameKey(x.name) === `${k}id`) : null) ?? decl.fields.find((x) => x.relation && `${nameKey(x.name)}id` === k) ?? null; };

/**
 * Compare the approved models.json with the declarations found. Returns { applies: false, reason } without an approved
 * models.json; { applies, checked: false, reason } when no database schema could be read; otherwise { checked, source,
 * database, types, problems, info, notChecked }. A problem: { key, code, severity, entity, field, where, text }, code one
 * of missing-entity, missing-field, type-mismatch, optional-mismatch, duplicate, conflicting.
 */
export function modelDrift(root, { dir = root, files = [], models = null, source = null } = {}) {
  const m = models ? { doc: models, source: source ?? 'the given models.json' } : approvedModels(root); if (m.reason) return { applies: false, checked: false, reason: m.reason };
  const doc = m.doc ?? {}; const entities = (Array.isArray(doc.entities) ? doc.entities : []).filter((e) => e?.name && Array.isArray(e.fields)); const dtos = (Array.isArray(doc.dtos) ? doc.dtos : []).filter((x) => x?.name);
  const enums = new Set((Array.isArray(doc.enums) ? doc.enums : []).map((e) => nameKey(e?.name)).filter(Boolean));
  const scan = scanModels(dir, files); const problems = []; const info = []; const notChecked = scan.unsupported.map((u) => `${u} are not read by this scan`);
  const add = (code, severity, entity, field, decl, text) => problems.push({ key: `model-${code}:${entity}${field ? `.${field}` : ''}${decl ? `:${decl.kind}:${decl.file}` : ''}`, code, severity, entity, field: field ?? null, where: decl ? where(decl) : null, text: clip(text, 400) });
  const matches = (decls, x) => decls.filter((d) => sameName(d.name, x.name) || (d.table && sameName(d.table, x.name)));

  const compareFields = (x, decl, all) => {
    for (const f of (Array.isArray(x.fields) ? x.fields : []).filter((y) => y?.name)) {
      const got = findField(decl, f);
      if (!got) { add('missing-field', 'medium', x.name, f.name, decl, `${x.name}.${f.name} of ${m.source} is not in the ${label(decl)} ${decl.name} (${where(decl)})`); continue; }
      if (got.relation || nameKey(got.name) !== nameKey(f.name)) continue;
      const want = typeFamily(f.type, enums); const have = typeFamily(got.type, got.enum ? new Set([nameKey(got.type.replace(/\[\]$/, ''))]) : enums);
      if (want.family && have.family && (!fits(want.family, have.family, !all) || want.array !== have.array)) add('type-mismatch', 'medium', x.name, f.name, decl, `${x.name}.${f.name} is ${f.type} in ${m.source} but ${got.type} in the ${label(decl)} ${decl.name} (${where(decl)})`);
      if (f.required === true && got.optional === true && all) add('optional-mismatch', 'low', x.name, f.name, decl, `${x.name}.${f.name} is required in ${m.source} but optional in the ${label(decl)} ${decl.name} (${where(decl)})`);
    }
  };
  const dupes = (decls, x) => {
    const byKind = new Map(); for (const d of decls.filter((y) => y.kind !== 'sql')) byKind.set(d.kind, [...(byKind.get(d.kind) ?? []), d]);
    for (const [kind, list] of byKind) if (list.length > 1) {
      const shapes = uniq(list.map((d) => d.fields.map((f) => `${nameKey(f.name)}:${typeFamily(f.type).family}`).sort().join(',')));
      add(shapes.length > 1 ? 'conflicting' : 'duplicate', shapes.length > 1 ? 'medium' : 'low', x.name, null, { kind, file: list[0].file, line: list[0].line }, `${x.name} is defined ${list.length} times as a ${label({ kind })}${shapes.length > 1 ? ', with different fields' : ''}: ${list.map(where).join(', ')}. Keep one definition`);
    }
  };

  const dbKinds = uniq(scan.database.map((d) => d.kind));
  for (const e of entities) {
    const found = matches(scan.database, e); dupes(found, e);
    for (const k of dbKinds) if (!found.some((d) => d.kind === k)) add('missing-entity', 'medium', e.name, null, null, `${e.name} of ${m.source} has no ${DATABASE_KINDS[k]} definition`);
    for (const d of found) compareFields(e, d, true);
    const typed = matches(scan.types, e); dupes(typed, e); for (const d of typed) compareFields(e, d, false);
  }
  for (const x of dtos) { const typed = matches(scan.types, x); dupes(typed, x); for (const d of typed) compareFields(x, d, false); if (!typed.length && scan.types.length) info.push(`${x.name} has no TypeScript or Python type of that name`); }
  if (!scan.types.length) info.push('No TypeScript interface or type, Python dataclass or Pydantic model was found, so no type was compared');
  const counts = (list, kinds) => Object.keys(kinds).map((k) => [k, list.filter((d) => d.kind === k).length]).filter(([, n]) => n).map(([k, n]) => `${kinds[k]} ${n}`);
  const base = { applies: true, source: m.source, entities: entities.length, dtos: dtos.length, database: counts(scan.database, DATABASE_KINDS), types: counts(scan.types, TYPE_KINDS), files: scan.files.length };
  if (!scan.database.length) return { ...base, checked: false, reason: `No database schema was found that this scan reads (${Object.values(DATABASE_KINDS).join(', ')})${notChecked.length ? `; ${notChecked.join('; ')}` : ''}. The database was not compared. That is not a pass`, problems, info, notChecked: ['database schema', ...notChecked] };
  return { ...base, checked: true, problems, info, notChecked };
}

/** The result as text. */
export function modelText(r) {
  if (!r.applies) return `Model consistency: not applicable. ${r.reason}`;
  const head = r.checked ? `Model consistency: ${r.entities} entit(ies) and ${r.dtos} DTO(s) of ${r.source}, compared with ${[...r.database, ...r.types].join(', ') || 'nothing'} in ${r.files} file(s)` : `Model consistency not checked: ${r.reason}`;
  return [head, `Problems: ${r.problems.length ? `\n${r.problems.map((p) => `  [${p.severity}] ${p.text}`).join('\n')}` : 'none'}`, ...r.notChecked.filter((x) => x !== 'database schema').map((x) => `Not checked: ${x}`), ...r.info.map((x) => `Note: ${x}`),
    'A static scan reads declarations written in the supported forms only. A model built at run time is not seen.'].join('\n');
}
