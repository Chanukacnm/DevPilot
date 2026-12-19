// What kind of project this is, worked out from its files only. Every conclusion carries the evidence it rests on: a file,
// a dependency in a manifest or a folder. Nothing is guessed from names alone where a file could say more, and a kind
// without evidence is not reported.
//
// All functions take the list of project files and a read(file) function that returns the text or null, so the same
// analysis serves project detection at set-up and the knowledge model. Reading is limited to manifests, a few settings
// files and files whose names point at authentication.
import path from 'node:path';
import { clip, uniq } from './util.mjs';

export const PROJECT_KINDS = ['frontend', 'backend', 'full-stack', 'mobile', 'desktop', 'api', 'library', 'cli', 'microservices', 'monorepo'];
export const MANIFEST = /(^|\/)(?:package\.json|pyproject\.toml|requirements[\w-]*\.txt|Pipfile|[^/]+\.csproj|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|Gemfile|pubspec\.yaml)$/;
const CODE = /\.(?:m?[jt]sx?|cjs|py|cs|java|kt|go|rs|rb|php|vue|svelte|swift|dart|scala|ex|exs)$/i;
const SKIP = /(^|\/)(?:node_modules|vendor|dist|build|out|target|coverage|\.venv|venv|__pycache__)\//;
const MAX_MANIFESTS = 60; const MAX_AUTH_FILES = 200; const AUTH_READ_LIMIT = 256 * 1024;
export const manifestsOf = (files) => files.filter((f) => MANIFEST.test(f) && !SKIP.test(f)).slice(0, MAX_MANIFESTS);
export const codeFilesOf = (files) => files.filter((f) => CODE.test(f) && !SKIP.test(f));

// ---- dependencies --------------------------------------------------------------------------------------------------

/** Lines of a TOML or INI text with the section each one is in. Line by line, so it stays linear on any input. */
function* sections(text) { let sec = ''; for (const line of String(text).split(/\r?\n/)) { const h = /^\s*\[\[?([^\]]+)\]\]?\s*$/.exec(line); if (h) { sec = h[1].trim(); yield { sec, line, header: true }; } else yield { sec, line, header: false }; } }

/**
 * The dependencies one manifest declares, as names. Markers that are not packages start with a word and a colon:
 * "sdk:web" for an ASP.NET project, "cargo:lib", "gradle:android-app" and the like.
 */
export function dependenciesOf(file, text) {
  if (typeof text !== 'string') return [];
  const base = path.posix.basename(file); const out = [];
  if (base === 'package.json' || base === 'composer.json') {
    let j; try { j = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return []; }
    for (const k of base === 'package.json' ? ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] : ['require', 'require-dev']) out.push(...Object.keys(j?.[k] ?? {}));
    return uniq(out);
  }
  if (/^requirements[\w-]*\.txt$/.test(base)) { for (const l of text.split(/\r?\n/)) { const m = /^\s*([A-Za-z0-9][\w.-]*)/.exec(l); if (m) out.push(m[1].toLowerCase()); } return uniq(out); }
  if (base === 'Pipfile' || base === 'pyproject.toml' || base === 'Cargo.toml') {
    let inList = false;
    for (const { sec, line, header } of sections(text)) {
      if (header) { inList = false; if (base === 'Cargo.toml' && sec === 'lib') out.push('cargo:lib'); if (base === 'Cargo.toml' && sec === 'bin') out.push('cargo:bin'); if (base === 'Cargo.toml' && sec === 'workspace') out.push('cargo:workspace'); if (base === 'pyproject.toml' && /^project\.scripts$|^tool\.poetry\.scripts$/.test(sec)) out.push('python:scripts'); if (base === 'pyproject.toml' && sec === 'build-system') out.push('python:package'); continue; }
      if (/^\s*(?:dependencies|dev-dependencies|optional-dependencies|requires)\s*=\s*\[/.test(line)) inList = !/\]\s*$/.test(line);
      if (inList || /^\s*(?:dependencies|requires)\s*=\s*\[/.test(line)) { for (const m of line.matchAll(/["']([A-Za-z0-9][\w.-]*)/g)) out.push(m[1].toLowerCase()); if (/\]\s*$/.test(line)) inList = false; continue; }
      if (/(?:^|\.)(?:packages|dev-packages|dependencies|dev-dependencies|build-dependencies)$/.test(sec)) { const m = /^\s*([A-Za-z0-9][\w.-]*)\s*=/.exec(line); if (m) out.push(base === 'Cargo.toml' ? m[1] : m[1].toLowerCase()); }
      if (base === 'pyproject.toml' && /^\s*(?:console_scripts|gui_scripts)\s*=/.test(line)) out.push('python:scripts');
    }
    return uniq(out.filter((x) => x !== 'python'));
  }
  if (base.endsWith('.csproj')) {
    for (const m of text.matchAll(/<PackageReference[ \t]+Include[ \t]*=[ \t]*"([^"]+)"/gi)) out.push(m[1]);
    if (/Sdk[ \t]*=[ \t]*"Microsoft\.NET\.Sdk\.(?:Web|BlazorWebAssembly|Razor)"/i.test(text)) out.push('sdk:web');
    if (/<UseWPF>[ \t]*true/i.test(text)) out.push('sdk:wpf'); if (/<UseWindowsForms>[ \t]*true/i.test(text)) out.push('sdk:winforms'); if (/<UseMaui>[ \t]*true/i.test(text)) out.push('sdk:maui');
    if (/<OutputType>[ \t]*(?:Win)?Exe[ \t]*</i.test(text)) out.push('sdk:exe'); if (/<OutputType>[ \t]*Library[ \t]*<|<PackageId>|<IsPackable>[ \t]*true/i.test(text)) out.push('sdk:library');
    for (const m of text.matchAll(/<ProjectReference[ \t]+Include[ \t]*=[ \t]*"([^"]+)"/gi)) out.push(`ref:${m[1].replace(/\\/g, '/')}`);
    return uniq(out);
  }
  // "require example.com/x v1.2.3" or, inside a require block, "example.com/x v1.2.3": a module path has a dot before its first slash.
  if (base === 'go.mod') { for (const l of text.split(/\r?\n/)) { const w = l.trim().split(/[ \t]+/); if (w[0] === 'require') w.shift(); const slash = (w[0] ?? '').indexOf('/'); if (slash > 0 && w[0].slice(0, slash).includes('.') && /^v\d/.test(w[1] ?? '')) out.push(w[0]); } return uniq(out); }
  if (base === 'pom.xml') { for (const m of text.matchAll(/<artifactId>[ \t]*([\w.-]+)[ \t]*<\/artifactId>/g)) out.push(m[1]); return uniq(out); }
  if (/^build\.gradle/.test(base)) { for (const m of text.matchAll(/['"]([\w.-]+):([\w.-]+)(?::[\w.+-]+)?['"]/g)) out.push(m[2]); if (/com\.android\.application/.test(text)) out.push('gradle:android-app'); if (/com\.android\.library/.test(text)) out.push('gradle:android-library'); return uniq(out); }
  if (base === 'Gemfile') { for (const l of text.split(/\r?\n/)) { const m = /^\s*gem\s+['"]([\w.-]+)['"]/.exec(l); if (m) out.push(m[1]); } return uniq(out); }
  if (base === 'pubspec.yaml') { if (/^[ \t]+flutter:[ \t]*$/m.test(text) || /sdk:[ \t]*flutter/.test(text)) out.push('flutter'); for (const l of text.split(/\r?\n/)) { const m = /^ {2}([a-z_][\w]*):/.exec(l); if (m) out.push(m[1]); } return uniq(out); }
  return [];
}

/** Every dependency of the project, with the manifests that declare it. */
export function projectDependencies(files, read) {
  const deps = new Map(); const manifests = manifestsOf(files); const read_ = [];
  for (const f of manifests) { const t = read(f); read_.push(f); for (const n of dependenciesOf(f, t)) { if (!deps.has(n)) deps.set(n, []); deps.get(n).push(f); } }
  return { deps, manifests, read: read_ };
}

// ---- what the dependencies say -------------------------------------------------------------------------------------

// [name or prefix ending in *, label]. A prefix matches every package that starts with it.
const T = (list) => list.map((x) => (Array.isArray(x) ? x : [x, x]));
const FRONTEND = T([['react', 'React'], ['react-dom', 'React'], ['vue', 'Vue'], ['svelte', 'Svelte'], ['@angular/core', 'Angular'], ['solid-js', 'Solid'], ['preact', 'Preact'], ['next', 'Next.js'], ['nuxt', 'Nuxt'], ['@remix-run/react', 'Remix'], ['@sveltejs/kit', 'SvelteKit'], ['astro', 'Astro'], ['lit', 'Lit'], ['Microsoft.AspNetCore.Components.WebAssembly', 'Blazor']]);
const META = new Set(['next', 'nuxt', '@remix-run/react', '@sveltejs/kit', 'astro']);
const BACKEND = T([['express', 'Express'], ['fastify', 'Fastify'], ['koa', 'Koa'], ['@hapi/hapi', 'hapi'], ['@nestjs/core', 'NestJS'], ['hono', 'Hono'], ['restify', 'restify'], ['django', 'Django'], ['flask', 'Flask'], ['fastapi', 'FastAPI'], ['starlette', 'Starlette'], ['tornado', 'Tornado'], ['aiohttp', 'aiohttp'], ['sdk:web', 'ASP.NET Core'], ['spring-boot-starter-web', 'Spring Boot'], ['spring-boot-starter-webflux', 'Spring Boot'], ['github.com/gin-gonic/gin', 'Gin'], ['github.com/labstack/echo*', 'Echo'], ['github.com/gofiber/fiber*', 'Fiber'], ['github.com/go-chi/chi*', 'chi'], ['rails', 'Rails'], ['sinatra', 'Sinatra'], ['laravel/framework', 'Laravel'], ['symfony/framework-bundle', 'Symfony'], ['actix-web', 'Actix Web'], ['axum', 'Axum'], ['rocket', 'Rocket']]);
const MOBILE = T([['react-native', 'React Native'], ['expo', 'Expo'], ['@capacitor/core', 'Capacitor'], ['@ionic/*', 'Ionic'], ['flutter', 'Flutter'], ['nativescript', 'NativeScript'], ['sdk:maui', '.NET MAUI'], ['gradle:android-app', 'Android']]);
const DESKTOP = T([['electron', 'Electron'], ['@tauri-apps/api', 'Tauri'], ['sdk:wpf', 'WPF'], ['sdk:winforms', 'Windows Forms'], ['sdk:maui', '.NET MAUI'], ['pyqt5', 'Qt'], ['pyqt6', 'Qt'], ['pyside6', 'Qt'], ['wxpython', 'wxPython'], ['fyne.io/fyne*', 'Fyne'], ['@neutralinojs/lib', 'Neutralino']]);
const CLI = T([['commander', 'commander'], ['yargs', 'yargs'], ['@oclif/core', 'oclif'], ['cac', 'cac'], ['meow', 'meow'], ['clipanion', 'clipanion'], ['click', 'Click'], ['typer', 'Typer'], ['github.com/spf13/cobra', 'Cobra'], ['github.com/urfave/cli*', 'urfave/cli'], ['clap', 'clap'], ['System.CommandLine', 'System.CommandLine'], ['thor', 'Thor'], ['python:scripts', 'console scripts'], ['cargo:bin', 'a binary target']]);
const DATABASE = T([['pg', 'PostgreSQL'], ['postgres', 'PostgreSQL'], ['pg-promise', 'PostgreSQL'], ['psycopg2', 'PostgreSQL'], ['psycopg2-binary', 'PostgreSQL'], ['psycopg', 'PostgreSQL'], ['asyncpg', 'PostgreSQL'], ['Npgsql*', 'PostgreSQL'], ['postgresql', 'PostgreSQL'], ['github.com/lib/pq', 'PostgreSQL'], ['github.com/jackc/pgx*', 'PostgreSQL'], ['mysql', 'MySQL'], ['mysql2', 'MySQL'], ['pymysql', 'MySQL'], ['mysqlclient', 'MySQL'], ['mysql-connector-j', 'MySQL'], ['github.com/go-sql-driver/mysql', 'MySQL'], ['mssql', 'SQL Server'], ['tedious', 'SQL Server'], ['Microsoft.EntityFrameworkCore.SqlServer', 'SQL Server'], ['Microsoft.Data.SqlClient', 'SQL Server'], ['mongodb', 'MongoDB'], ['mongoose', 'MongoDB'], ['pymongo', 'MongoDB'], ['motor', 'MongoDB'], ['go.mongodb.org/mongo-driver', 'MongoDB'], ['sqlite3', 'SQLite'], ['better-sqlite3', 'SQLite'], ['Microsoft.EntityFrameworkCore.Sqlite', 'SQLite'], ['redis', 'Redis'], ['ioredis', 'Redis'], ['prisma', 'Prisma'], ['@prisma/client', 'Prisma'], ['typeorm', 'TypeORM'], ['sequelize', 'Sequelize'], ['knex', 'Knex'], ['drizzle-orm', 'Drizzle'], ['@mikro-orm/core', 'MikroORM'], ['sqlalchemy', 'SQLAlchemy'], ['Microsoft.EntityFrameworkCore*', 'Entity Framework Core'], ['spring-boot-starter-data-jpa', 'JPA'], ['gorm.io/gorm', 'GORM'], ['diesel', 'Diesel'], ['sqlx', 'SQLx'], ['activerecord', 'Active Record']]);
const AUTH = T([['passport', 'Passport'], ['passport-*', 'Passport'], ['@nestjs/passport', 'Passport'], ['jsonwebtoken', 'JWT'], ['jose', 'JWT'], ['express-jwt', 'JWT'], ['@nestjs/jwt', 'JWT'], ['pyjwt', 'JWT'], ['python-jose', 'JWT'], ['djangorestframework-simplejwt', 'JWT'], ['flask-jwt-extended', 'JWT'], ['github.com/golang-jwt/jwt*', 'JWT'], ['jwt', 'JWT'], ['tymon/jwt-auth', 'JWT'], ['express-session', 'sessions'], ['cookie-session', 'sessions'], ['iron-session', 'sessions'], ['flask-login', 'sessions'], ['next-auth', 'Auth.js'], ['@auth/*', 'Auth.js'], ['lucia', 'Lucia'], ['better-auth', 'Better Auth'], ['@clerk/*', 'Clerk'], ['@okta/*', 'Okta'], ['auth0', 'Auth0'], ['@auth0/*', 'Auth0'], ['@azure/msal-*', 'Microsoft identity (MSAL)'], ['Microsoft.Identity.Web', 'Microsoft identity (MSAL)'], ['keycloak-connect', 'Keycloak'], ['openid-client', 'OpenID Connect'], ['oidc-provider', 'OpenID Connect'], ['github.com/coreos/go-oidc*', 'OpenID Connect'], ['authlib', 'OAuth / OpenID Connect'], ['oauth2', 'OAuth'], ['omniauth*', 'OAuth'], ['spring-boot-starter-oauth2-*', 'OAuth'], ['bcrypt', 'password hashing'], ['bcryptjs', 'password hashing'], ['argon2', 'password hashing'], ['passlib', 'password hashing'], ['django-allauth', 'django-allauth'], ['fastapi-users', 'FastAPI Users'], ['Microsoft.AspNetCore.Authentication*', 'ASP.NET Core authentication'], ['Microsoft.AspNetCore.Identity*', 'ASP.NET Core Identity'], ['spring-boot-starter-security', 'Spring Security'], ['spring-security-*', 'Spring Security'], ['devise', 'Devise'], ['laravel/sanctum', 'Laravel Sanctum'], ['laravel/passport', 'Laravel Passport'], ['@supabase/auth-helpers-*', 'Supabase Auth'], ['firebase-admin', 'Firebase (may include authentication)']]);
const matches = (name, key) => (key.endsWith('*') ? name.startsWith(key.slice(0, -1)) : name === key);
/** Each label the table gives for the project's dependencies, with "<manifest> depends on <name>" as its evidence. */
function lookup(deps, table) {
  const out = new Map();
  for (const [name, files] of deps) for (const [key, label] of table) if (matches(name, key)) { const x = out.get(label) ?? { evidence: [], files: [] }; x.evidence.push(...files.slice(0, 3).map((f) => (name.includes(':') ? `${f} (${name})` : `${f} depends on ${name}`))); x.files.push(...files); out.set(label, x); }
  return [...out].map(([label, x]) => ({ name: label, evidence: uniq(x.evidence).slice(0, 5), files: uniq(x.files) }));
}

// ---- authentication in the code ------------------------------------------------------------------------------------

const AUTH_PATH = /(?:^|[/._-])(?:auth\w*|login|logout|signin|sign-in|session|sessions|passport|guards?|jwt|identity|permissions?|middlewares?|security|policies)(?:[/._-]|$)/i;
// Calls and annotations that show authentication or authorization being enforced. Each alternative is a literal, so the
// expression stays linear.
const AUTH_MARK = /jwt\.verify|jwtVerify|passport\.authenticate|passport\.use|getServerSession|@UseGuards|AuthGuard|\[Authorize|@login_required|login_required|@PreAuthorize|@Secured|requireAuth|isAuthenticated|ensureAuthenticated|verifyToken|authenticate_user|before_action[ \t]*:authenticate|AddAuthentication|UseAuthentication|UseAuthorization|getToken\(|currentUser|withAuth|Depends\(get_current_user/g;
/** Authentication libraries among the dependencies, each with the manifests that declare it. */
export const authLibraries = (deps) => lookup(deps, AUTH);
export const authCandidates = (files) => codeFilesOf(files).filter((f) => AUTH_PATH.test(f)).slice(0, MAX_AUTH_FILES);
/** What one file shows about authentication: the markers found, or null when there are none. */
export function authMarkers(text) {
  if (typeof text !== 'string' || text.length > AUTH_READ_LIMIT) return null;
  const found = uniq([...text.matchAll(AUTH_MARK)].map((m) => m[0].replace(/\($/, '').replace(/\s+/g, ' '))); return found.length ? found.slice(0, 10) : null;
}

// ---- deployment, CI and standards ----------------------------------------------------------------------------------

const DEPLOY = [
  [/(^|\/)Dockerfile[\w.-]*$|\.dockerfile$/i, 'container', 'Docker'], [/(^|\/)(?:docker-)?compose[\w.-]*\.ya?ml$/i, 'compose', 'Docker Compose'],
  [/^\.github\/workflows\/[^/]+\.ya?ml$/i, 'ci', 'GitHub Actions'], [/(^|\/)azure-pipelines[\w.-]*\.ya?ml$/i, 'ci', 'Azure Pipelines'], [/(^|\/)\.gitlab-ci\.yml$/i, 'ci', 'GitLab CI'], [/(^|\/)Jenkinsfile$/, 'ci', 'Jenkins'], [/(^|\/)bitbucket-pipelines\.yml$/i, 'ci', 'Bitbucket Pipelines'], [/^\.circleci\/config\.ya?ml$/i, 'ci', 'CircleCI'], [/^\.travis\.yml$/i, 'ci', 'Travis CI'],
  [/\.tf$/i, 'iac', 'Terraform'], [/\.bicep$/i, 'iac', 'Bicep'], [/(^|\/)Pulumi\.ya?ml$/, 'iac', 'Pulumi'], [/(^|\/)cdk\.json$/, 'iac', 'AWS CDK'], [/(^|\/)serverless\.ya?ml$/i, 'iac', 'Serverless Framework'], [/(^|\/)(?:template|samconfig)\.(?:ya?ml|toml)$/i, 'iac', 'AWS SAM or CloudFormation'],
  [/(^|\/)Chart\.yaml$/, 'kubernetes', 'Helm'], [/(^|\/)kustomization\.ya?ml$/i, 'kubernetes', 'Kustomize'], [/(^|\/)(?:k8s|kubernetes|manifests|deploy|helm|charts)\/.+\.ya?ml$/i, 'kubernetes', 'Kubernetes'],
  [/(^|\/)(?:Procfile|vercel\.json|netlify\.toml|fly\.toml|render\.yaml|app\.yaml|azure\.yaml|staticwebapp\.config\.json)$/i, 'platform', 'hosting platform'],
];
export const deploymentKind = (f) => { const x = DEPLOY.find(([re]) => re.test(f)); return x ? { kind: x[1], tool: x[2] } : null; };
/** Details one deployment file states: base images and ports of a Dockerfile, services and images of a compose file. */
export function deploymentDetails(f, text) {
  if (typeof text !== 'string') return {};
  const k = deploymentKind(f)?.kind; const lines = text.split(/\r?\n/).slice(0, 5000);
  // FROM [--platform=...] image [AS name]: the first word that is not an option.
  if (k === 'container') return { images: uniq(lines.map((l) => (/^[ \t]*FROM[ \t]/i.test(l) ? l.trim().split(/[ \t]+/).slice(1).find((w) => !w.startsWith('--')) : null)).filter(Boolean)).slice(0, 8), ports: uniq(lines.flatMap((l) => (/^\s*EXPOSE\s+(.+)$/i.exec(l)?.[1] ?? '').split(/\s+/)).filter(Boolean)).slice(0, 8) };
  if (k === 'compose') {
    let inServices = false; const services = []; let builds = 0;
    for (const l of lines) { if (/^services:\s*$/.test(l)) { inServices = true; continue; } if (/^\S/.test(l)) inServices = false; const s = inServices && /^ {2}([\w.-]+):\s*$/.exec(l); if (s) services.push(s[1]); if (inServices && /^\s+build:/.test(l)) builds++; }
    return { services: services.slice(0, 30), builds, images: uniq(lines.map((l) => /^\s+image:\s*["']?([^\s"']+)/.exec(l)?.[1]).filter(Boolean)).slice(0, 15) };
  }
  if (k === 'ci') return { jobs: (() => { let on = false; const out = []; for (const l of lines) { if (/^jobs:\s*$|^stages:\s*$/.test(l)) { on = true; continue; } if (/^\S/.test(l)) on = false; const m = on && /^ {2}([\w.-]+):\s*$/.exec(l); if (m) out.push(m[1]); } return out.slice(0, 30); })() };
  return {};
}
const DB_IMAGE = [[/^(?:\S+\/)?postgres(?:ql)?(?::|$)/i, 'PostgreSQL'], [/^(?:\S+\/)?(?:mysql|mariadb)(?::|$)/i, 'MySQL'], [/^(?:\S+\/)?mongo(?::|$)/i, 'MongoDB'], [/^(?:\S+\/)?redis(?::|$)/i, 'Redis'], [/mssql/i, 'SQL Server']];

// Linters, formatters and type checkers: [tool, kinds, config file pattern, dependency names].
const STANDARDS = [
  ['ESLint', ['linter'], /(^|\/)(?:\.eslintrc(?:\.\w+)?|eslint\.config\.[cm]?[jt]s)$/, ['eslint']], ['Prettier', ['formatter'], /(^|\/)(?:\.prettierrc(?:\.\w+)?|prettier\.config\.[cm]?js)$/, ['prettier']],
  ['Biome', ['linter', 'formatter'], /(^|\/)biome\.jsonc?$/, ['@biomejs/biome']], ['Stylelint', ['linter'], /(^|\/)\.stylelintrc(?:\.\w+)?$|(^|\/)stylelint\.config\.[cm]?js$/, ['stylelint']],
  ['TypeScript', ['types'], /(^|\/)tsconfig(?:\.[\w-]+)?\.json$/, ['typescript']], ['Ruff', ['linter', 'formatter'], /(^|\/)\.?ruff\.toml$/, ['ruff']], ['Black', ['formatter'], null, ['black']],
  ['Flake8', ['linter'], /(^|\/)\.flake8$/, ['flake8']], ['Pylint', ['linter'], /(^|\/)\.?pylintrc$/, ['pylint']], ['mypy', ['types'], /(^|\/)mypy\.ini$/, ['mypy']],
  ['RuboCop', ['linter'], /(^|\/)\.rubocop\.yml$/, ['rubocop']], ['golangci-lint', ['linter'], /(^|\/)\.golangci\.ya?ml$/, []], ['rustfmt', ['formatter'], /(^|\/)\.?rustfmt\.toml$/, []], ['Clippy', ['linter'], /(^|\/)\.?clippy\.toml$/, []],
  ['clang-format', ['formatter'], /(^|\/)\.clang-format$/, []], ['SwiftLint', ['linter'], /(^|\/)\.swiftlint\.yml$/, []], ['PHP_CodeSniffer', ['linter'], /(^|\/)phpcs\.xml(?:\.dist)?$/, ['squizlabs/php_codesniffer']],
  ['StyleCop', ['linter'], /(^|\/)stylecop\.json$/, ['StyleCop.Analyzers']], ['.NET analyzers', ['linter'], /(^|\/)\.globalconfig$/, ['Microsoft.CodeAnalysis.NetAnalyzers']], ['Checkstyle', ['linter'], /(^|\/)checkstyle[\w-]*\.xml$/, ['maven-checkstyle-plugin']],
  ['EditorConfig', ['editor'], /(^|\/)\.editorconfig$/, []], ['pre-commit', ['hooks'], /(^|\/)\.pre-commit-config\.ya?ml$/, ['pre-commit']], ['Husky', ['hooks'], /(^|\/)\.husky\//, ['husky']], ['lint-staged', ['hooks'], /(^|\/)\.lintstagedrc(?:\.\w+)?$/, ['lint-staged']],
];
/** Files that configure a linter, formatter, type checker or commit hook. */
export const standardsConfigFiles = (files) => files.filter((f) => !SKIP.test(f) && STANDARDS.some(([, , re]) => re && re.test(f)));
const PY_TOOL = { ruff: 'Ruff', black: 'Black', mypy: 'mypy', pylint: 'Pylint', isort: 'isort' };
const SCRIPT_TOOL = [[/\beslint\b/, 'ESLint'], [/\bprettier\b/, 'Prettier'], [/\bbiome\b/, 'Biome'], [/\bstylelint\b/, 'Stylelint'], [/\b(?:tsc|vue-tsc)\b/, 'TypeScript'], [/\bruff\b/, 'Ruff'], [/\bblack\b/, 'Black'], [/\bflake8\b/, 'Flake8'], [/\bpylint\b/, 'Pylint'], [/\bmypy\b/, 'mypy']];
const kindsOf = (tool) => STANDARDS.find((s) => s[0] === tool)?.[1] ?? (tool === 'isort' ? ['formatter'] : ['linter']);

/** The linters, formatters and type checkers the project configures, each with its configuration and the scripts that run it. */
export function standardsOf(files, read, deps) {
  const out = new Map(); const add = (tool, kinds, ev) => { const x = out.get(tool) ?? { tool, kinds, config: [], dependencies: [], scripts: {} }; Object.assign(x, ev(x)); out.set(tool, x); };
  for (const [tool, kinds, re, names] of STANDARDS) {
    const config = re ? files.filter((f) => re.test(f) && !SKIP.test(f)).slice(0, 10) : []; const via = names.flatMap((n) => (deps.get(n) ?? []).slice(0, 3).map((f) => `${f} depends on ${n}`));
    if (config.length || via.length) add(tool, kinds, (x) => ({ config: uniq([...x.config, ...config]), dependencies: uniq([...x.dependencies, ...via]) }));
  }
  for (const f of manifestsOf(files).filter((x) => x.endsWith('pyproject.toml'))) for (const { sec, header } of sections(read(f) ?? '')) { const t = header && /^tool\.(\w+)/.exec(sec)?.[1]; if (t && PY_TOOL[t]) add(PY_TOOL[t], kindsOf(PY_TOOL[t]), (x) => ({ config: uniq([...x.config, `${f} [${sec}]`]) })); }
  for (const f of manifestsOf(files).filter((x) => x.endsWith('package.json'))) {
    let scripts = {}; try { scripts = JSON.parse((read(f) ?? '').replace(/^\uFEFF/, '')).scripts ?? {}; } catch { /* not readable: no scripts */ }
    for (const [name, cmd] of Object.entries(scripts)) { if (typeof cmd !== 'string' || !/^(?:lint|format|fmt|typecheck|type-check|check|style)(?::|$)/.test(name)) continue; for (const [re, tool] of SCRIPT_TOOL) if (re.test(cmd)) add(tool, kindsOf(tool), (x) => ({ scripts: { ...x.scripts, [`${f}#${name}`]: clip(cmd, 200) } })); }
  }
  return [...out.values()];
}

// ---- the classification --------------------------------------------------------------------------------------------

const has = (files, re) => files.filter((f) => re.test(f) && !SKIP.test(f));
const first = (list, n = 3) => list.slice(0, n);

/**
 * Greenfield or existing, the kinds of project with the evidence for each, and the databases, authentication and CI found.
 * Returns also the files it read, which are the evidence of the conclusions that come from file content.
 */
export function classifyProject(files, read) {
  const { deps, manifests, read: readFiles } = projectDependencies(files, read); const extra = [];
  const code = codeFilesOf(files); const kinds = new Map(); const add = (kind, ...evidence) => { if (!evidence.length) return; kinds.set(kind, uniq([...(kinds.get(kind) ?? []), ...evidence]).slice(0, 6)); };
  const front = lookup(deps, FRONTEND); const back = lookup(deps, BACKEND);
  const views = has(files, /\.(?:jsx|tsx|vue|svelte|html|razor)$/i);
  if (front.length) add('frontend', ...front.flatMap((x) => first(x.evidence, 1)));
  else if (views.length >= 3) add('frontend', `${views.length} view files, for example ${views[0]}`);
  if (back.length) add('backend', ...back.flatMap((x) => first(x.evidence, 1)));
  const serverRoutes = has(files, /(^|\/)(?:pages\/api|app\/api|server\/api|src\/routes\/api)\/|(^|\/)app\/.*\/route\.[jt]sx?$/);
  const meta = [...deps.keys()].filter((n) => META.has(n));
  if (kinds.has('frontend') && kinds.has('backend')) add('full-stack', 'a user interface and a server in the same project');
  else if (meta.length && serverRoutes.length) add('full-stack', `${meta[0]} with server routes, for example ${serverRoutes[0]}`);
  const mobileFiles = has(files, /\.xcodeproj\/|(^|\/)AndroidManifest\.xml$|(^|\/)ios\/Podfile$/);
  add('mobile', ...lookup(deps, MOBILE).flatMap((x) => first(x.evidence, 1)), ...first(mobileFiles, 2).map((f) => `${f} exists`));
  add('desktop', ...lookup(deps, DESKTOP).flatMap((x) => first(x.evidence, 1)), ...first(has(files, /(^|\/)src-tauri\/tauri\.conf\.json$/), 1).map((f) => `${f} exists`));
  const contracts = has(files, /(^|\/)(?:openapi|swagger|asyncapi)[\w.-]*\.(?:json|ya?ml)$|\.proto$|\.graphqls?$/i);
  if (contracts.length) add('api', ...first(contracts, 2).map((f) => `${f} describes an API`));
  if (kinds.has('backend') && !kinds.has('frontend')) { const routes = has(files, /(^|\/)(?:routes|controllers|handlers|endpoints|api)\/[^/]+\.\w+$/); add('api', `a server without a user interface${routes.length ? `, with routes such as ${routes[0]}` : ''}`); }
  // A package that others install, and a program run from the command line.
  for (const f of manifests.filter((x) => x.endsWith('package.json'))) {
    let p = null; try { p = JSON.parse((read(f) ?? '').replace(/^\uFEFF/, '')); } catch { /* unreadable: says nothing */ }
    if (!p) continue;
    if (p.bin) add('cli', `${f} declares "bin"`);
    if (!p.private && (p.main || p.exports || p.module || p.types) && !front.length && !back.length) add('library', `${f} is a public package with ${['exports', 'main', 'module', 'types'].filter((k) => p[k]).join(', ')}`);
    if (p.workspaces) add('monorepo', `${f} declares workspaces`);
  }
  add('cli', ...lookup(deps, CLI).flatMap((x) => first(x.evidence, 1)), ...(has(files, /^cmd\/[^/]+\/main\.go$/).length ? [`${has(files, /^cmd\/[^/]+\/main\.go$/)[0]} is a command`] : []));
  add('library', ...[...deps].filter(([n]) => ['cargo:lib', 'sdk:library', 'python:package', 'gradle:android-library'].includes(n)).flatMap(([n, fs_]) => first(fs_, 1).map((f) => `${f} (${n})`)), ...first(has(files, /(^|\/)src\/lib\.rs$/), 1).map((f) => `${f} exists`));
  if (kinds.has('library') && (kinds.has('frontend') || kinds.has('backend')) && [...kinds.get('library')].every((e) => /python:package/.test(e))) kinds.delete('library'); // a Python build system alone does not make an application a library
  add('monorepo', ...first(has(files, /^(?:pnpm-workspace\.yaml|lerna\.json|nx\.json|turbo\.json|rush\.json|go\.work)$/), 2).map((f) => `${f} exists`), ...[...deps].filter(([n]) => n === 'cargo:workspace').map(([, f]) => `${f[0]} declares a workspace`));
  const nested = uniq(manifests.filter((f) => f.includes('/')).map((f) => path.posix.dirname(f)));
  if (nested.length >= 2 && manifests.some((f) => !f.includes('/'))) add('monorepo', `${nested.length} packages in sub-folders, for example ${nested.slice(0, 2).join(' and ')}`);
  // Services: separately deployable parts, each with a Dockerfile of its own, or several built services in one compose file.
  const dockerDirs = uniq(has(files, /(^|\/)Dockerfile[\w.-]*$/).map((f) => path.posix.dirname(f)).filter((d) => d !== '.'));
  if (dockerDirs.length >= 2) add('microservices', `${dockerDirs.length} folders with their own Dockerfile: ${dockerDirs.slice(0, 3).join(', ')}`);
  const db = lookup(deps, DATABASE); const dbAdd = (name, ev) => { const x = db.find((y) => y.name === name); if (x) x.evidence = uniq([...x.evidence, ev]).slice(0, 5); else db.push({ name, evidence: [ev] }); };
  for (const f of has(files, /(^|\/)(?:docker-)?compose[\w.-]*\.ya?ml$/i).slice(0, 5)) {
    const det = deploymentDetails(f, read(f)); extra.push(f);
    if ((det.builds ?? 0) >= 2) add('microservices', `${f} builds ${det.builds} services`);
    for (const img of det.images ?? []) for (const [re, name] of DB_IMAGE) if (re.test(img)) dbAdd(name, `${f} runs the image ${img}`);
  }
  for (const f of has(files, /(^|\/)schema\.prisma$/).slice(0, 3)) { const p = /provider\s*=\s*"(postgresql|mysql|sqlite|sqlserver|mongodb|cockroachdb)"/.exec(read(f) ?? '')?.[1]; extra.push(f); if (p) dbAdd({ postgresql: 'PostgreSQL', mysql: 'MySQL', sqlite: 'SQLite', sqlserver: 'SQL Server', mongodb: 'MongoDB', cockroachdb: 'CockroachDB' }[p], `${f} uses the ${p} provider`); }
  const migrations = has(files, /(^|\/)(?:migrations?|db\/migrate)\//i); if (migrations.length) dbAdd('database migrations', `${migrations.length} migration files, for example ${migrations[0]}`);
  const sql = has(files, /\.sql$/i); if (sql.length && !db.length) dbAdd('SQL', `${sql.length} SQL files, for example ${sql[0]}`);
  const ci = files.map((f) => ({ f, d: deploymentKind(f) })).filter((x) => x.d?.kind === 'ci').slice(0, 20).map((x) => ({ provider: x.d.tool, file: x.f }));
  const status = code.length ? 'existing' : 'greenfield';
  return {
    status, statusEvidence: code.length ? `${code.length} code files, for example ${code[0]}` : files.length ? 'no code files yet, only documents and settings' : 'the folder is empty',
    kinds: PROJECT_KINDS.filter((k) => kinds.has(k)).map((k) => ({ kind: k, evidence: kinds.get(k) })),
    frameworks: uniq([...front, ...back].map((x) => x.name)), database: db.map(({ name, evidence }) => ({ name, evidence })), auth: lookup(deps, AUTH).map(({ name, evidence }) => ({ name, evidence })), ci, read: uniq([...readFiles, ...extra]),
  };
}

/** A short text of a classification, for packets and the command line. */
export function classificationText(c) {
  if (!c) return 'No project analysis is recorded yet.';
  const list = (xs, f) => (xs?.length ? xs.map(f).join('; ') : 'none found');
  return [`Status: ${c.status} (${c.statusEvidence})`, `Kinds: ${list(c.kinds, (k) => `${k.kind} (${k.evidence.slice(0, 2).join('; ')})`)}`,
    ...(c.frameworks?.length ? [`Frameworks: ${c.frameworks.join(', ')}`] : []), `Database: ${list(c.database, (x) => `${x.name} (${x.evidence[0]})`)}`,
    `Authentication: ${list(c.auth, (x) => `${x.name} (${x.evidence[0]})`)}`, `CI: ${list(c.ci, (x) => `${x.provider} (${x.file})`)}`].join('\n');
}
