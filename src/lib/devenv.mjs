// Development environment preparation. Proposes what a developer needs to run the project locally: an env template with
// the names of the variables the code reads (never values), a compose file for a local database of the detected stack, a
// dev container and script entries. A dry run unless asked to write, and then it only creates files that do not exist,
// inside the project. It never reads .env files, installs nothing, starts nothing and changes no global setting.
import fs from 'node:fs';
import path from 'node:path';
import { clip, insideRoot, readJson, toPosix, uniq } from './util.mjs';
import { detectProject } from './detect.mjs';
import { classifyMigration } from './migrations.mjs';

const SKIP = /(?:^|\/)(?:node_modules|vendor|\.devpilot|\.git|dist|build|out|target|bin|obj|\.venv|venv|__pycache__|coverage)\//;
const CODE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|cs|java|kt|php|vue|svelte)$/i;
const MAX_FILES = 5000; const MAX_SIZE = 512 * 1024; const MAX_NAMES = 300;
/** A file that may hold real values: .env, .env.local, .env.production and so on. It is never opened. */
export const isEnvFile = (f) => /^\.env(?:\.|$)/i.test(path.posix.basename(toPosix(f))) && !/\.(?:example|sample|template|dist)$/i.test(f);
const TEMPLATES = ['.env.example', '.env.sample', '.env.template', '.env.dist'];

const NAME = '([A-Z][A-Z0-9_]{1,63})';
// How code reads an environment variable, in the common languages. Each pattern stays on one line.
const READS = [
  new RegExp(`\\bprocess\\.env\\.${NAME}\\b`, 'g'), new RegExp(`\\bprocess\\.env\\[[ \\t]*['"\`]${NAME}['"\`][ \\t]*\\]`, 'g'), new RegExp(`\\bimport\\.meta\\.env\\.${NAME}\\b`, 'g'),
  new RegExp(`\\bos\\.environ\\[[ \\t]*['"]${NAME}['"]`, 'g'), new RegExp(`\\bos\\.(?:environ\\.get|getenv)\\([ \\t]*['"]${NAME}['"]`, 'g'),
  new RegExp(`\\bENV(?:\\.fetch\\([ \\t]*|\\[[ \\t]*)['"]${NAME}['"]`, 'g'), new RegExp(`\\bEnvironment\\.GetEnvironmentVariable\\([ \\t]*"${NAME}"`, 'g'),
  new RegExp(`\\bos\\.(?:Getenv|LookupEnv)\\([ \\t]*"${NAME}"`, 'g'), new RegExp(`\\benv::var(?:_os)?\\([ \\t]*"${NAME}"`, 'g'), new RegExp(`\\bSystem\\.getenv\\([ \\t]*"${NAME}"`, 'g'),
  new RegExp(`(?:^|[^.\\w])(?:getenv|env)\\([ \\t]*['"]${NAME}['"]`, 'g'),
];
// Set by the machine, the shell or a CI service, not by the project.
const IGNORED = new Set(['PATH', 'HOME', 'PWD', 'USER', 'USERNAME', 'USERPROFILE', 'SHELL', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'HOSTNAME', 'TERM', 'LANG', 'CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT']);
const ignored = (n) => IGNORED.has(n) || /^(?:DEVPILOT_|CLAUDE_|RUNNER_|npm_)/.test(n);

function projectFiles(root, git) {
  if (git?.isRepo()) { const f = git.try(['ls-files', '-z', '--cached', '--others', '--exclude-standard']); if (f !== null) return f.split('\0').filter(Boolean).map(toPosix); }
  const out = []; const walk = (dir) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) { if (out.length >= 20_000) return; const p = path.join(dir, e.name); const rel = toPosix(path.relative(root, p)); if (e.isDirectory()) { if (!SKIP.test(`${rel}/`)) walk(p); } else if (e.isFile()) out.push(rel); }
  };
  walk(root); return out;
}
const read = (root, f, max = MAX_SIZE) => { if (isEnvFile(f)) return null; try { const p = path.join(root, f); const st = fs.statSync(p); return st.isFile() && st.size <= max ? fs.readFileSync(p, 'utf8') : null; } catch { return null; } };
const exists = (root, f) => fs.existsSync(path.join(root, f));

/** Names of environment variables the code reads, each with the first files that read it. .env files are never opened. */
export function envNames(root, files) {
  const found = new Map(); let read_ = 0; let skipped = 0;
  for (const f of files.filter((x) => CODE.test(x) && !SKIP.test(x) && !isEnvFile(x)).slice(0, MAX_FILES)) {
    const text = read(root, f); if (text === null) { skipped++; continue; } read_++;
    for (const re of READS) for (const m of text.matchAll(re)) { const n = m[1]; if (ignored(n)) continue; const at = found.get(n) ?? []; if (at.length < 3 && !at.includes(f)) at.push(f); found.set(n, at); }
  }
  return { names: [...found.keys()].sort().slice(0, MAX_NAMES).map((name) => ({ name, files: found.get(name) })), read: read_, skipped };
}

// ---- databases ---------------------------------------------------------------------------------------------------------

const ENGINES = {
  postgres: { npm: ['pg', 'postgres', 'pg-promise', '@vercel/postgres', 'knex-pg'], text: /(?:^|[^\w-])(?:psycopg2(?:-binary)?|psycopg|asyncpg|Npgsql[\w.]*|github\.com\/lib\/pq|github\.com\/jackc\/pgx|tokio-postgres|gem ['"]pg['"])(?:[^\w-]|$)/im, prisma: 'postgresql' },
  mysql: { npm: ['mysql', 'mysql2'], text: /(?:^|[^\w-])(?:mysqlclient|PyMySQL|pymysql|aiomysql|MySql\.Data|MySqlConnector|Pomelo\.EntityFrameworkCore\.MySql|go-sql-driver\/mysql|gem ['"]mysql2['"])(?:[^\w-]|$)/im, prisma: 'mysql' },
  mongodb: { npm: ['mongodb', 'mongoose'], text: /(?:^|[^\w-])(?:pymongo|motor|mongoengine|MongoDB\.Driver|go\.mongodb\.org\/mongo-driver|gem ['"]mongoid['"])(?:[^\w-]|$)/im, prisma: 'mongodb' },
  sqlserver: { npm: ['mssql', 'tedious'], text: /(?:^|[^\w-])(?:Microsoft\.EntityFrameworkCore\.SqlServer|Microsoft\.Data\.SqlClient|System\.Data\.SqlClient|mssql-django)(?:[^\w-]|$)/im, prisma: 'sqlserver' },
  redis: { npm: ['redis', 'ioredis'], text: /(?:^|[^\w-])(?:StackExchange\.Redis|go-redis|gem ['"]redis['"])(?:[^\w-]|$)|^[ \t]*redis(?:[<>=~!; \t]|$)/im, prisma: null },
  sqlite: { npm: ['sqlite3', 'better-sqlite3'], text: /(?:^|[^\w-])(?:aiosqlite|Microsoft\.EntityFrameworkCore\.Sqlite|gem ['"]sqlite3['"])(?:[^\w-]|$)/im, prisma: 'sqlite' },
};
const MANIFEST = /(?:^|\/)(?:requirements[\w-]*\.txt|pyproject\.toml|Pipfile|Gemfile|[^/]+\.csproj|go\.mod|Cargo\.toml|composer\.json)$/;

/** Database engines the project depends on, from its manifests and Prisma schema, each with the file that says so. */
export function databases(root, files) {
  const out = new Map(); const add = (engine, why) => { if (!out.has(engine)) out.set(engine, why); };
  for (const f of files.filter((x) => /(?:^|\/)package\.json$/.test(x) && !SKIP.test(x)).slice(0, 20)) {
    let pkg; try { pkg = readJson(path.join(root, f), {}); } catch { continue; } const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const [engine, e] of Object.entries(ENGINES)) { const hit = e.npm.find((n) => deps[n]); if (hit) add(engine, `${f} depends on ${hit}`); }
  }
  for (const f of files.filter((x) => MANIFEST.test(x) && !SKIP.test(x)).slice(0, 40)) { const t = read(root, f); if (t === null) continue; for (const [engine, e] of Object.entries(ENGINES)) if (e.text.test(t)) add(engine, `${f} names a ${engine} client`); }
  for (const f of files.filter((x) => /(?:^|\/)schema\.prisma$/.test(x) && !SKIP.test(x)).slice(0, 5)) { const t = read(root, f); const p = t && /^[ \t]*provider[ \t]*=[ \t]*"(\w+)"/m.exec(t.slice(t.indexOf('datasource'))); const engine = p && Object.keys(ENGINES).find((k) => ENGINES[k].prisma === p[1]); if (engine) add(engine, `${f} uses the ${p[1]} provider`); }
  return [...out].map(([engine, why]) => ({ engine, why }));
}

// The local service of each engine. Passwords are never written: compose reads them from the developer's own .env. Each
// service gets memory and CPU limits (mem_limit, cpus), so the file passes DevPilot's own container rule (container-no-limits)
// and a local database cannot take the whole computer. SQL Server needs at least 2 GB.
const LIMITS = { postgres: '1g', mysql: '1g', mongodb: '1g', sqlserver: '2g', redis: '256m' };
const SERVICES = {
  postgres: { name: 'db', port: 5432, env: ['POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB'], yaml: ['image: postgres:16-alpine', 'environment:', '  POSTGRES_USER: ${POSTGRES_USER:-app}', '  POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in your .env}', '  POSTGRES_DB: ${POSTGRES_DB:-app_development}', 'ports:', '  - "127.0.0.1:5432:5432"', 'volumes:', '  - db-data:/var/lib/postgresql/data', 'healthcheck:', '  test: ["CMD-SHELL", "pg_isready -U $${POSTGRES_USER:-app}"]', '  interval: 5s', '  retries: 10'] },
  mysql: { name: 'db', port: 3306, env: ['MYSQL_ROOT_PASSWORD', 'MYSQL_DATABASE'], yaml: ['image: mysql:8.4', 'environment:', '  MYSQL_ROOT_PASSWORD: ${MYSQL_ROOT_PASSWORD:?Set MYSQL_ROOT_PASSWORD in your .env}', '  MYSQL_DATABASE: ${MYSQL_DATABASE:-app_development}', 'ports:', '  - "127.0.0.1:3306:3306"', 'volumes:', '  - db-data:/var/lib/mysql'] },
  mongodb: { name: 'mongo', port: 27017, env: ['MONGO_INITDB_ROOT_USERNAME', 'MONGO_INITDB_ROOT_PASSWORD'], yaml: ['image: mongo:7', 'environment:', '  MONGO_INITDB_ROOT_USERNAME: ${MONGO_INITDB_ROOT_USERNAME:-app}', '  MONGO_INITDB_ROOT_PASSWORD: ${MONGO_INITDB_ROOT_PASSWORD:?Set MONGO_INITDB_ROOT_PASSWORD in your .env}', 'ports:', '  - "127.0.0.1:27017:27017"', 'volumes:', '  - mongo-data:/data/db'] },
  sqlserver: { name: 'sqlserver', port: 1433, env: ['MSSQL_SA_PASSWORD', 'MSSQL_ACCEPT_EULA'], yaml: ['image: mcr.microsoft.com/mssql/server:2022-latest', 'environment:', '  ACCEPT_EULA: ${MSSQL_ACCEPT_EULA:?Read the licence of the image, then set MSSQL_ACCEPT_EULA=Y in your .env}', '  MSSQL_SA_PASSWORD: ${MSSQL_SA_PASSWORD:?Set MSSQL_SA_PASSWORD in your .env}', 'ports:', '  - "127.0.0.1:1433:1433"', 'volumes:', '  - sqlserver-data:/var/opt/mssql'] },
  redis: { name: 'redis', port: 6379, env: [], yaml: ['image: redis:7-alpine', 'ports:', '  - "127.0.0.1:6379:6379"'] },
};
const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

function composeText(engines) {
  const list = engines.filter((e) => SERVICES[e]); const names = new Map(); const volumes = [];
  const lines = ['# Local services for development only, proposed by "devpilot env". Ports are bound to this computer.', '# Values come from your own .env file, which is never committed. Start with: docker compose up -d', 'services:'];
  for (const e of list) {
    const s = SERVICES[e]; let name = s.name; if (names.has(name)) name = `${s.name}-${e}`; names.set(name, e);
    lines.push(`  ${name}:`, ...s.yaml.map((l) => `    ${l}`), `    mem_limit: ${LIMITS[e]}`, '    cpus: "1.0"'); for (const l of s.yaml) { const v = /^ {2}- ([\w-]+-data):/.exec(l); if (v) volumes.push(v[1]); }
  }
  if (volumes.length) lines.push('volumes:', ...uniq(volumes).map((v) => `  ${v}:`));
  return `${lines.join('\n')}\n`;
}

// ---- dev container, scripts, instructions ----------------------------------------------------------------------------------

const IMAGES = { 'Node.js': 'javascript-node', Python: 'python:3.12', '.NET': 'dotnet:8.0', Go: 'go:1.22', Rust: 'rust:1', Java: 'java:21', Ruby: 'ruby:3.3', PHP: 'php:8.3' };
function installCommand(root, files) {
  const top = new Set(files.filter((f) => !f.includes('/')));
  if (top.has('package-lock.json')) return 'npm ci'; if (top.has('pnpm-lock.yaml')) return 'corepack enable && pnpm install --frozen-lockfile'; if (top.has('yarn.lock')) return 'corepack enable && yarn install --frozen-lockfile';
  if (top.has('package.json')) return 'npm install'; if (top.has('requirements.txt')) return 'pip install -r requirements.txt'; if (top.has('Gemfile')) return 'bundle install'; if (top.has('go.mod')) return 'go mod download';
  if ([...top].some((f) => /\.(?:sln|slnx|csproj)$/.test(f))) return 'dotnet restore'; return null;
}
function devcontainerText(name, stack, root, files, ports) {
  const lang = Object.keys(IMAGES).find((k) => stack.includes(k));
  let image = lang ? IMAGES[lang] : 'base:ubuntu';
  if (lang === 'Node.js') { let v = 20; try { const want = /(\d+)/.exec(readJson(path.join(root, 'package.json'), {}).engines?.node ?? '')?.[1]; if (want && Number(want) >= 18 && Number(want) <= 24) v = Number(want) % 2 ? Number(want) + 1 : Number(want); } catch { /* default */ } image = `javascript-node:${v}`; }
  const install = installCommand(root, files);
  const dc = { name: `${clip(name, 60)} (development)`, image: `mcr.microsoft.com/devcontainers/${image}`, ...(ports.length ? { forwardPorts: ports, runArgs: ['--add-host=host.docker.internal:host-gateway'] } : {}), ...(install ? { postCreateCommand: install } : {}) };
  return `${JSON.stringify(dc, null, 2)}\n`;
}
const MIGRATE = { prisma: ['db:migrate', 'prisma migrate dev'], knex: ['db:migrate', 'knex migrate:latest'], sequelize: ['db:migrate', 'sequelize-cli db:migrate'], django: [null, 'python manage.py migrate'], alembic: [null, 'alembic upgrade head'], rails: [null, 'bin/rails db:migrate'], 'ef-core': [null, 'dotnet ef database update'] };
function migrationTool(root, files) {
  const tools = uniq(files.map((f) => classifyMigration(f)?.tool).filter(Boolean)); if (tools.includes('js')) { const pkg = (() => { try { return readJson(path.join(root, 'package.json'), {}); } catch { return {}; } })(); const deps = { ...pkg.dependencies, ...pkg.devDependencies }; if (deps.knex) tools.push('knex'); else if (deps.sequelize) tools.push('sequelize'); }
  return tools.find((t) => MIGRATE[t]) ?? null;
}

/**
 * What a local development environment of this project would need, as proposals. Nothing is written here. Every proposal
 * says whether its file exists already: an existing file is never touched, only reported.
 */
export function planDevEnv(root, { git = null, name = null } = {}) {
  const files = projectFiles(root, git).filter((f) => !SKIP.test(f)); const det = detectProject(root, git); const notes = [];
  const env = envNames(root, files); const dbs = databases(root, files); const services = dbs.map((d) => d.engine).filter((e) => SERVICES[e]);
  const composeHave = COMPOSE_FILES.find((f) => exists(root, f)); const tool = migrationTool(root, files);
  const envList = uniq([...env.names.map((n) => n.name), ...(composeHave ? [] : services.flatMap((e) => SERVICES[e].env))]);
  const proposals = [];
  const tmpl = TEMPLATES.find((f) => exists(root, f));
  proposals.push({ file: '.env.example', exists: !!tmpl, why: tmpl ? `${tmpl} exists and is left as it is` : envList.length ? `${envList.length} variable name(s) the code reads${services.length && !composeHave ? ' or the local database needs' : ''}, without values` : 'no environment variable was found in the code', skip: !tmpl && !envList.length,
    text: `# Environment variables of this project, without values. Copy this file to .env and fill it in.\n# .env holds real values: keep it out of Git. Proposed by "devpilot env".\n${envList.map((n) => { const at = env.names.find((x) => x.name === n)?.files; return `${at ? `# read in ${at.join(', ')}\n` : ''}${n}=`; }).join('\n')}\n` });
  proposals.push({ file: 'docker-compose.yml', exists: !!composeHave, why: composeHave ? `${composeHave} exists and is left as it is` : services.length ? `local ${services.join(', ')} for ${dbs.filter((d) => SERVICES[d.engine]).map((d) => d.why).join('; ')}` : dbs.length ? `${dbs.map((d) => d.engine).join(', ')} needs no service` : 'no database client was found', skip: !composeHave && !services.length, text: services.length ? composeText(services) : '' });
  const dcHave = ['.devcontainer/devcontainer.json', '.devcontainer.json'].find((f) => exists(root, f));
  proposals.push({ file: '.devcontainer/devcontainer.json', exists: !!dcHave, why: dcHave ? `${dcHave} exists and is left as it is` : `a container for ${det.stack.filter((s) => IMAGES[s]).join(', ') || 'the project'}`, skip: false, text: devcontainerText(name ?? path.basename(root), det.stack, root, files, services.map((e) => SERVICES[e].port)) });
  const docFile = exists(root, 'docs') ? 'docs/development.md' : 'DEVELOPMENT.md'; const docHave = ['DEVELOPMENT.md', 'docs/development.md', 'docs/DEVELOPMENT.md'].find((f) => exists(root, f));
  const steps = [envList.length ? 'Copy `.env.example` to `.env` and fill in the values. `.env` stays on your computer and is never committed.' : null, services.length ? 'Start the local services: `docker compose up -d`. Stop them with `docker compose down`.' : null, installCommand(root, files) ? `Install the dependencies: \`${installCommand(root, files)}\`.` : null, tool ? `Apply the migrations to your local database: \`${MIGRATE[tool][1]}\`.` : null, 'Or open the folder in the dev container (`.devcontainer/devcontainer.json`), which runs the install step for you.'].filter(Boolean);
  proposals.push({ file: docFile, exists: !!docHave, why: docHave ? `${docHave} exists and is left as it is` : 'how to set up the local environment', skip: false, text: `# Local development\n\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n` });
  const ignore = read(root, '.gitignore');
  if (ignore === null && !exists(root, '.gitignore')) proposals.push({ file: '.gitignore', exists: false, why: 'keeps .env files out of Git', skip: false, text: '.env\n.env.*\n!.env.example\n' });
  else if (ignore !== null && !/^\/?\.env(?:\*|\.\*)?[ \t]*$/m.test(ignore)) notes.push('.gitignore does not exclude .env. Add a line ".env" yourself: DevPilot never edits an existing file');
  // Script entries are proposed only: package.json exists, so it is never changed here.
  const scripts = [];
  if (exists(root, 'package.json')) {
    let have = {}; try { have = readJson(path.join(root, 'package.json'), {}).scripts ?? {}; } catch { notes.push('package.json could not be read'); }
    const want = [...(services.length ? [['db:up', 'docker compose up -d'], ['db:down', 'docker compose down']] : []), ...(tool && MIGRATE[tool][0] ? [[MIGRATE[tool][0], MIGRATE[tool][1]]] : [])];
    for (const [k, v] of want) scripts.push({ name: k, command: v, exists: Object.hasOwn(have, k), why: Object.hasOwn(have, k) ? `package.json already has "${k}": left as it is` : 'add it to "scripts" in package.json yourself' });
  }
  if (env.skipped) notes.push(`${env.skipped} code file(s) larger than 512 KB or unreadable were not searched for variable names`);
  return { stack: det.stack, databases: dbs, env: env.names, filesRead: env.read, migrationTool: tool, proposals: proposals.filter((p) => !p.skip), scripts, notes };
}

/** Creates the proposed files that do not exist, inside the project. A file that exists, or appears meanwhile, is never overwritten. */
export function writeDevEnv(root, plan) {
  return plan.proposals.map((p) => {
    if (p.exists) return { file: p.file, written: false, why: p.why };
    const file = insideRoot(root, p.file).abs; fs.mkdirSync(path.dirname(file), { recursive: true });
    try { fs.writeFileSync(file, p.text, { flag: 'wx' }); return { file: p.file, written: true, why: p.why }; } catch (e) { if (e.code !== 'EEXIST') throw e; return { file: p.file, written: false, why: `${p.file} exists and is never overwritten` }; }
  });
}

export function devEnvText(plan, written = null) {
  const out = [`Stack: ${plan.stack.join(', ') || 'none detected'}`, `Databases: ${plan.databases.map((d) => `${d.engine} (${d.why})`).join('; ') || 'none detected'}`, `Environment variables read by the code: ${plan.env.length ? plan.env.map((e) => e.name).join(', ') : 'none found'} (${plan.filesRead} file(s) searched; .env files are never opened)`];
  out.push(written ? 'Files:' : 'Proposed files (dry run; add --write to create the ones that do not exist):');
  for (const p of plan.proposals) { const w = written?.find((x) => x.file === p.file); out.push(`  ${w ? (w.written ? 'created ' : 'kept    ') : p.exists ? 'exists  ' : 'new     '} ${p.file}: ${w ? w.why : p.why}`); }
  if (plan.scripts.length) out.push('Script entries (never written; package.json is left as it is):', ...plan.scripts.map((s) => `  ${s.exists ? 'exists  ' : 'propose '} "${s.name}": "${s.command}"${s.exists ? '' : `: ${s.why}`}`));
  for (const n of plan.notes) out.push(`Note: ${n}`);
  out.push('Nothing was installed or started, and no global setting was changed.');
  return out.join('\n');
}
