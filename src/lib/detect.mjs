// Looks at a project to learn what exists: type, technologies, tests, documents and instructions. Only reads files.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, toPosix, uniq } from './util.mjs';
import { classifyProject } from './classify.mjs';

const SKIP = new Set(['node_modules', '.git', '.devpilot', 'dist', 'build', 'out', 'target', 'bin', 'obj', 'vendor', '.venv', 'venv', '__pycache__', '.next', 'coverage']);
const CODE = /\.(m?[jt]sx?|cjs|py|cs|java|kt|go|rs|rb|php|vue|svelte|swift|dart|sql|css|scss|html)$/i;
const LIMIT = 20_000;

function listFiles(git, root) {
  if (git?.isRepo()) { const f = git.try(['ls-files', '-z', '--cached', '--others', '--exclude-standard']); if (f !== null) return f.split('\0').filter((x) => x && !x.startsWith('.devpilot/')).slice(0, LIMIT); }
  const out = []; const walk = (dir) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) { if (out.length >= LIMIT) return; if (SKIP.has(e.name)) continue; const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) out.push(toPosix(path.relative(root, p))); }
  };
  walk(root); return out;
}

/** The folders of the project's own packages that a package needs, also indirectly. */
function localPackages(packages, dir, seen = new Set()) {
  const needs = Object.keys({ ...packages.get(dir)?.dependencies, ...packages.get(dir)?.devDependencies, ...packages.get(dir)?.peerDependencies });
  for (const [d, p] of packages) if (d !== dir && needs.includes(p.name) && !seen.has(d)) { seen.add(d); localPackages(packages, d, seen); }
  return seen;
}

const FRAMEWORKS = { react: 'React', next: 'Next.js', vue: 'Vue', nuxt: 'Nuxt', svelte: 'Svelte', '@angular/core': 'Angular', express: 'Express', fastify: 'Fastify', '@nestjs/core': 'NestJS', typescript: 'TypeScript', vite: 'Vite', tailwindcss: 'Tailwind CSS', prisma: 'Prisma', '@prisma/client': 'Prisma', typeorm: 'TypeORM', sequelize: 'Sequelize', mongoose: 'MongoDB', pg: 'PostgreSQL', mssql: 'SQL Server', mysql2: 'MySQL', electron: 'Electron', vitest: 'Vitest', jest: 'Jest', '@playwright/test': 'Playwright', cypress: 'Cypress' };

export function detectProject(root, git = null) {
  const files = listFiles(git, root); const has = (re) => files.filter((f) => re.test(f));
  const code = files.filter((f) => CODE.test(f)); const stack = []; const tests = { discover: [], units: [] }; const notes = [];
  const JS_TESTS = '**/*.{test,spec}.{js,mjs,cjs,jsx,ts,mts,tsx}';
  const packages = new Map(); const inputsOf = (cwd) => [cwd, ...localPackages(packages, cwd)].map((d) => (d === '.' ? '**' : `${d}/**`));
  const runner = (cwd, pkg) => {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }; const at = cwd === '.' ? '' : `${cwd}/`; const scripts = pkg.scripts ?? {};
    stack.push('Node.js', ...Object.keys(FRAMEWORKS).filter((k) => deps[k]).map((k) => FRAMEWORKS[k]));
    if (cwd === '.') {
      const pattern = JS_TESTS;
      if (deps.vitest) tests.discover.push({ pattern, command: ['npx', '--no-install', 'vitest', 'run', '{file}'] });
      else if (deps.jest) tests.discover.push({ pattern, command: ['npx', '--no-install', 'jest', '--runTestsByPath', '{file}'] });
      else if (/node (?:.* )?--test/.test(scripts.test ?? '') || !scripts.test || /no test specified/.test(scripts.test)) tests.discover.push({ pattern: '**/*.{test,spec}.{js,mjs,cjs}', command: ['node', '--test', '{file}'] });
    } else if (scripts.test && !/no test specified/.test(scripts.test)) tests.units.push({ id: `${at}test`, command: ['npm', 'test', '--silent'], cwd, inputs: inputsOf(cwd) });
    for (const [name, kind] of [['lint', 'lint'], ['typecheck', 'types'], ['type-check', 'types'], ['build', 'build']]) {
      if (scripts[name]) tests.units.push({ id: `${at}${name}`, command: ['npm', 'run', '--silent', name], kind, ...(cwd === '.' ? {} : { cwd, inputs: inputsOf(cwd) }), ...(kind === 'build' ? { scope: 'delivery' } : {}) });
    }
    if (cwd === '.' && scripts.test && !tests.discover.length && !/no test specified/.test(scripts.test)) tests.units.push({ id: 'test', command: ['npm', 'test', '--silent'] });
  };
  for (const f of has(/(^|\/)package\.json$/)) { try { packages.set(path.posix.dirname(f), readJson(path.join(root, f), {})); } catch { notes.push(`${f} could not be read`); } }
  for (const [cwd, pkg] of [...packages].slice(0, 12)) runner(cwd, pkg);
  if (has(/(^|\/)(pyproject\.toml|requirements[\w-]*\.txt|setup\.py|Pipfile)$/).length || has(/\.py$/).length > 2) { stack.push('Python'); if (has(/(^|\/)(test_[^/]+|[^/]+_test)\.py$/).length) tests.discover.push({ pattern: '**/{test_*,*_test}.py', command: ['python', '-m', 'pytest', '-q', '{file}'] }); }
  if (has(/\.(sln|slnx|csproj)$/).length) { stack.push('.NET'); if (has(/tests?[^/]*\.csproj$/i).length) tests.units.push({ id: 'dotnet-test', command: ['dotnet', 'test', '--nologo'], timeoutSeconds: 1800 }); }
  if (has(/(^|\/)go\.mod$/).length) { stack.push('Go'); tests.units.push({ id: 'go-test', command: ['go', 'test', './...'] }); }
  if (has(/(^|\/)Cargo\.toml$/).length) { stack.push('Rust'); tests.units.push({ id: 'cargo-test', command: ['cargo', 'test'] }); }
  if (has(/(^|\/)pom\.xml$/).length) { stack.push('Java'); tests.units.push({ id: 'maven-test', command: ['mvn', '-q', 'test'], timeoutSeconds: 1800 }); }
  if (has(/(^|\/)build\.gradle(\.kts)?$/).length) stack.push('Gradle');
  if (has(/(^|\/)composer\.json$/).length) stack.push('PHP');
  if (has(/(^|\/)Gemfile$/).length) stack.push('Ruby');
  if (has(/(^|\/)Dockerfile$/).length) stack.push('Docker');
  if (has(/(^|\/)(migrations?|db\/migrate)\//i).length) stack.push('Database migrations');
  // Greenfield or existing, the kinds of project, data, sign-in and CI, each with its evidence. Reads manifests only.
  const readSmall = (f) => { try { const p = path.join(root, f); return fs.statSync(p).size <= 1024 * 1024 ? fs.readFileSync(p, 'utf8') : null; } catch { return null; } };
  const { read: _read, ...classification } = classifyProject(files, readSmall);
  const docs = has(/\.(md|markdown|txt)$/i).filter((f) => !/(^|\/)(node_modules|license|changelog)/i.test(f));
  return {
    type: code.length === 0 ? 'new' : 'existing', files: files.length, codeFiles: code.length, stack: uniq(stack), tests, notes,
    // Suggestions only: the user chooses which documents are requirements.
    requirements: docs.filter((f) => /(^|[\/_-])(prd|requirements?|specs?|specification|user-?stor|backlog|features?|scope)([._-]|\/|$)/i.test(f)).slice(0, 30),
    instructions: docs.filter((f) => /(^|\/)(claude(\.local)?|agents|contributing|coding[-_ ]?(standards?|guidelines?)|conventions?|security|architecture)\.md$/i.test(f)).slice(0, 30),
    ci: has(/^(\.github\/workflows\/.+|azure-pipelines.*\.ya?ml|\.gitlab-ci\.yml|Jenkinsfile)$/), hasHistory: !!git?.head(), classification,
  };
}
