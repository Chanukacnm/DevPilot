// CI/CD pipelines for the project DevPilot works on: GitHub Actions and Azure Pipelines.
//
// A pipeline is built from what was detected or configured in the project: its stack, its lock files, its package scripts
// and its configured checks. A stage whose command is not known is listed as skipped, with the reason, never guessed.
// Every pipeline is least privilege: a read-only token, official actions pinned to a major version, no secret referenced
// and no deployment. A release job runs only behind an environment, whose approval the project's owners configure.
//
// An existing pipeline is never overwritten. The proposal is written beside DevPilot's own files, with what it would add.
// A generated pipeline is a proposal until the project's own CI has run it green. CI passing never means a deployment.
import fs from 'node:fs';
import path from 'node:path';
import { detectProject } from './detect.mjs';
import { clip, fail, insideRoot, readJson, sha256, toPosix, uniq } from './util.mjs';

export const PROVIDERS = ['github', 'azure'];
export const STAGES = [
  ['install', 'Install'], ['typecheck', 'Type check'], ['lint', 'Lint'], ['build', 'Build'], ['unit', 'Unit tests'], ['integration', 'Integration tests'],
  ['e2e', 'End-to-end tests'], ['security', 'Security scan'], ['dependencies', 'Dependency scan'], ['package', 'Package'], ['release', 'Release'], ['deploy', 'Deployment'],
];
const TITLE = Object.fromEntries(STAGES);
/** Official actions, pinned to a major version. Update them deliberately, never to a branch. */
export const ACTIONS = { checkout: 'actions/checkout@v5', node: 'actions/setup-node@v5', python: 'actions/setup-python@v5', go: 'actions/setup-go@v5', dotnet: 'actions/setup-dotnet@v4', java: 'actions/setup-java@v4', upload: 'actions/upload-artifact@v4', download: 'actions/download-artifact@v4', review: 'actions/dependency-review-action@v4' };
export const PROPOSALS = '.devpilot/proposals/ci';
const TARGET = { github: '.github/workflows/ci.yml', azure: 'azure-pipelines.yml' };
const PROPOSAL = { github: `${PROPOSALS}/github-actions.yml`, azure: `${PROPOSALS}/azure-pipelines.yml` };
const NO_DEPLOY = 'DevPilot never generates a deployment step. A deployment needs credentials and an approval that only the project\'s owners can set up, and CI passing never means a production deployment';

const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const readText = (root, rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; } };
/** A command list as one shell line. Arguments with anything but plain characters are quoted for a POSIX shell. */
export const shellLine = (cmd) => cmd.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).split("'").join("'\\''")}'`)).join(' ');

/**
 * Text the pipeline service expands before the shell runs a step: ${{ }} in GitHub Actions and Azure Pipelines, and $( )
 * and $[ ] in Azure Pipelines. A command holding one could read the token or secrets, so it is never written into a step.
 */
const EXPANDED = /\$\{\{|\$\(|\$\[/;

/** Existing pipelines of the project, by provider. */
export function existingPipelines(root) {
  const list = (dir, re) => { try { return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter((e) => e.isFile() && re.test(e.name)).map((e) => toPosix(path.join(dir, e.name))); } catch { return []; } };
  return { github: list('.github/workflows', /\.ya?ml$/i), azure: [...list('.', /^azure-pipelines[\w.-]*\.ya?ml$/i), ...list('.azure-pipelines', /\.ya?ml$/i)] };
}

// ---- what the project has ---------------------------------------------------------------------------------------------

function nodeFacts(root) {
  const pkg = readJson(path.join(root, 'package.json'), null); if (!pkg || typeof pkg !== 'object') return null;
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }; const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const manager = exists(root, 'pnpm-lock.yaml') ? 'pnpm' : exists(root, 'yarn.lock') ? 'yarn' : exists(root, 'bun.lockb') || exists(root, 'bun.lock') ? 'bun' : 'npm';
  const locked = manager !== 'npm' || exists(root, 'package-lock.json') || exists(root, 'npm-shrinkwrap.json');
  const file = ['.nvmrc', '.node-version'].find((x) => exists(root, x)) ?? null; const major = /(\d{2})/.exec(file ? readText(root, file) : String(pkg.engines?.node ?? ''))?.[1] ?? null;
  const version = { file, version: major && Number(major) >= 18 ? major : '22' };
  return { pkg, deps, scripts, manager, locked, version, berry: exists(root, '.yarnrc.yml') };
}
const run = (n, name) => (n.manager === 'yarn' ? ['yarn', 'run', name] : n.manager === 'pnpm' ? ['pnpm', 'run', name] : ['npm', 'run', '--silent', name]);

function pythonFacts(root, stack) {
  if (!stack.includes('Python')) return null;
  const req = ['requirements.txt', 'requirements-dev.txt', 'dev-requirements.txt', 'requirements/dev.txt', 'requirements_dev.txt'].filter((f) => exists(root, f));
  const py = readText(root, 'pyproject.toml'); const all = [py, ...req.map((f) => readText(root, f)), readText(root, 'setup.cfg')].join('\n');
  const file = exists(root, '.python-version') ? '.python-version' : null; const version = { file, version: /^\s*(3\.\d{1,2})/.exec(file ? readText(root, file) : '')?.[1] ?? '3.12' };
  const devExtra = /\[project\.optional-dependencies\][^[]*?^[ \t]*dev[ \t]*=/m.test(py);
  return { req, py, version, devExtra, pytest: /\bpytest\b/i.test(all), build: /\[build-system\]/.test(py), ruff: /\[tool\.ruff/.test(py) || exists(root, 'ruff.toml') || exists(root, '.ruff.toml'), mypy: /\[tool\.mypy\]/.test(py) || exists(root, 'mypy.ini'), flake8: exists(root, '.flake8') || /\[flake8\]/.test(readText(root, 'setup.cfg')), bandit: /\[tool\.bandit\]/.test(py) || exists(root, '.bandit') };
}

/** Which stage a configured or detected check belongs to. */
const stageOf = (u) => (u.kind === 'lint' ? 'lint' : u.kind === 'types' ? 'typecheck' : u.kind === 'build' ? 'build' : u.kind === 'e2e' ? 'e2e' : u.kind === 'test' || u.kind === undefined ? (/integration|\bint[-_]?tests?\b/i.test(`${u.id ?? ''} ${u.pattern ?? ''}`) ? 'integration' : 'unit') : null);
/** A file-based test command runs every file when the {file} argument is left out. */
const whole = (cmd) => cmd.filter((a) => !a.includes('{file}') && a !== '--runTestsByPath');

/**
 * The stages of a pipeline for the project at `root`: { stack, toolchains, stages, skipped, notes }. Each stage has the
 * commands to run and where each came from. `config` is the DevPilot configuration when there is one: its checks count.
 */
export function planPipeline(root, { config = null, git = null } = {}) {
  const found = detectProject(root, git); const stack = found.stack; const notes = []; const stages = new Map(); const refused = new Map();
  const add = (id, cmd, source, extra = {}) => {
    const line = shellLine(cmd);
    if (EXPANDED.test(line) || EXPANDED.test(extra.cwd ?? '')) { const why = `the command of ${source} contains "\${{", "$(" or "$[", which GitHub Actions or Azure Pipelines would expand before the shell runs it. Put the command in a script file and run that`; refused.set(id, why); notes.push(`${source} is left out: ${why}`); return; }
    const s = stages.get(id) ?? { id, title: TITLE[id], steps: [] }; if (!s.steps.some((x) => x.run === line && (x.cwd ?? '.') === (extra.cwd ?? '.'))) s.steps.push({ run: line, source, ...extra }); stages.set(id, s); };
  const node = nodeFacts(root); const python = pythonFacts(root, stack); const toolchains = [];

  if (node) {
    toolchains.push({ kind: 'node', ...node.version, cache: node.locked && node.manager !== 'pnpm' && node.manager !== 'bun' ? node.manager : null, corepack: ['pnpm', 'yarn'].includes(node.manager) });
    if (node.manager === 'bun') notes.push('bun is used: install and run steps are not generated for it. Add them yourself');
    else if (node.manager === 'npm') add('install', node.locked ? ['npm', 'ci'] : ['npm', 'install', '--no-audit', '--no-fund'], node.locked ? 'package-lock.json' : 'package.json without a lock file');
    else if (node.manager === 'pnpm') add('install', ['pnpm', 'install', '--frozen-lockfile'], 'pnpm-lock.yaml');
    else add('install', node.berry ? ['yarn', 'install', '--immutable'] : ['yarn', 'install', '--frozen-lockfile'], 'yarn.lock');
    if (!node.locked) notes.push('There is no lock file, so the install is not reproducible. Commit package-lock.json');
    if (node.manager !== 'bun') {
      const s = node.scripts; const named = (re) => Object.keys(s).find((k) => re.test(k));
      for (const [stage, re] of [['typecheck', /^(?:typecheck|type-check|types|check-types|tsc)$/], ['lint', /^lint$/], ['build', /^build$/], ['integration', /^(?:test:integration|integration|test-integration|integration-test)$/], ['e2e', /^(?:test:e2e|e2e|test-e2e)$/], ['security', /^(?:security|test:security|scan:security|sast)$/]]) {
        const k = named(re); if (!k) continue;
        if (stage === 'e2e' && node.deps['@playwright/test']) add('e2e', ['npx', '--no-install', 'playwright', 'install', '--with-deps'], '@playwright/test needs its browsers');
        add(stage, run(node, k), `package.json script "${k}"`);
      }
      if (!stages.has('typecheck') && node.deps.typescript && exists(root, 'tsconfig.json')) add('typecheck', ['npx', '--no-install', 'tsc', '--noEmit'], 'typescript and tsconfig.json');
      if (!stages.has('e2e') && node.deps['@playwright/test']) { add('e2e', ['npx', '--no-install', 'playwright', 'install', '--with-deps'], '@playwright/test needs its browsers'); add('e2e', ['npx', '--no-install', 'playwright', 'test'], '@playwright/test'); }
      if (!stages.has('e2e') && node.deps.cypress) add('e2e', ['npx', '--no-install', 'cypress', 'run'], 'cypress');
      if (node.manager === 'npm' && node.locked) add('dependencies', ['npm', 'audit', '--audit-level=high'], 'package-lock.json');
      else notes.push(`The dependency scan for ${node.manager} without an npm lock file is not generated`);
      if (node.pkg.private !== true && typeof node.pkg.name === 'string' && node.pkg.name) add('package', node.manager === 'npm' ? ['npm', 'pack'] : node.manager === 'pnpm' ? ['pnpm', 'pack'] : ['yarn', 'pack'], 'package.json is publishable', { files: '*.tgz' });
    }
  }
  if (python) {
    toolchains.push({ kind: 'python', ...python.version });
    add('install', ['python', '-m', 'pip', 'install', '--upgrade', 'pip'], 'Python');
    for (const f of python.req) add('install', ['python', '-m', 'pip', 'install', '-r', f], f);
    if (python.build) add('install', ['python', '-m', 'pip', 'install', '-e', python.devExtra ? '.[dev]' : '.'], 'pyproject.toml');
    if (!python.pytest && found.tests.discover.some((d) => d.command.includes('pytest'))) add('install', ['python', '-m', 'pip', 'install', 'pytest'], 'test files for pytest, which no requirement names');
    if (python.mypy) add('typecheck', ['python', '-m', 'mypy', '.'], 'mypy configuration');
    if (python.ruff) add('lint', ['python', '-m', 'ruff', 'check', '.'], 'ruff configuration');
    else if (python.flake8) add('lint', ['python', '-m', 'flake8'], 'flake8 configuration');
    if (python.bandit) add('security', ['python', '-m', 'bandit', '-r', '.', '-q'], 'bandit configuration');
    add('dependencies', ['python', '-m', 'pip', 'install', 'pip-audit'], 'Python');
    if (python.req.includes('requirements.txt')) add('dependencies', ['python', '-m', 'pip_audit', '-r', 'requirements.txt'], 'requirements.txt'); else add('dependencies', ['python', '-m', 'pip_audit'], 'the installed environment');
    if (python.build) { add('package', ['python', '-m', 'pip', 'install', 'build'], 'pyproject.toml [build-system]'); add('package', ['python', '-m', 'build'], 'pyproject.toml [build-system]', { files: 'dist/*' }); }
  }
  if (stack.includes('Go')) {
    const v = /^go[ \t]+(\d+\.\d+)/m.exec(readText(root, 'go.mod'))?.[1] ?? '1.22'; toolchains.push({ kind: 'go', file: exists(root, 'go.mod') ? 'go.mod' : null, version: v });
    add('install', ['go', 'mod', 'download'], 'go.mod'); add('lint', ['go', 'vet', './...'], 'the Go toolchain'); add('build', ['go', 'build', './...'], 'go.mod');
    add('dependencies', ['go', 'run', 'golang.org/x/vuln/cmd/govulncheck@latest', './...'], 'go.mod');
  }
  if (stack.includes('.NET')) {
    toolchains.push({ kind: 'dotnet', file: exists(root, 'global.json') ? 'global.json' : null, version: '8.0.x' });
    add('install', ['dotnet', 'restore'], '.NET project'); add('build', ['dotnet', 'build', '--no-restore', '--configuration', 'Release'], '.NET project');
  }
  if (stack.includes('Java')) toolchains.push({ kind: 'java', version: '21' });
  if (stack.includes('Rust')) add('build', ['cargo', 'build', '--locked'], 'Cargo.toml');
  if (stack.includes('Docker') && exists(root, 'Dockerfile')) add('package', ['docker', 'build', '--pull', '--tag', 'project:ci', '.'], 'Dockerfile (built, never pushed)');

  // Checks: configured ones first, then what detection found. Visual and performance checks need DevPilot or more setup.
  const units = [...(config?.tests?.units ?? []), ...found.tests.units.filter((u) => !(config?.tests?.units ?? []).some((c) => c.id === u.id))];
  const discover = config?.tests?.discover?.length ? config.tests.discover : found.tests.discover;
  for (const u of units) {
    const stage = stageOf(u); const where = config?.tests?.units?.some((c) => c.id === u.id) ? `configured check "${u.id}"` : `detected check "${u.id}"`;
    if (!stage) { notes.push(`${u.id} (${u.kind}) is left out: ${u.kind === 'visual' ? 'visual checks compare with the approved design through DevPilot' : 'add it yourself if CI should run it'}`); continue; }
    if (!Array.isArray(u.command) || !u.command.length) continue;
    add(stage, u.command, where, u.cwd && u.cwd !== '.' ? { cwd: toPosix(u.cwd) } : {});
  }
  for (const d of discover) if (Array.isArray(d.command) && d.command.some((a) => a.includes('{file}'))) add(d.kind === 'e2e' ? 'e2e' : 'unit', whole(d.command), `test files ${d.pattern}`);

  const skipped = [];
  const reason = {
    install: 'no package manager or dependency file was found', typecheck: 'no type checker is configured', lint: 'no lint script or linter configuration was found', build: 'no build script or build file was found',
    unit: 'no test command was detected or configured', integration: 'no integration test command (for example a "test:integration" script) was found', e2e: 'no end-to-end test command was found',
    security: 'no security scan is configured. Code scanning that uploads results needs the security-events: write permission, which this least-privilege proposal does not grant. Add one deliberately',
    dependencies: 'no lock file or dependency list that a scanner can read was found', package: 'nothing publishable was found (a private package.json, no [build-system], no Dockerfile)',
  };
  for (const [id] of STAGES) if (!stages.has(id) && (refused.has(id) || reason[id])) skipped.push({ id, title: TITLE[id], reason: refused.get(id) ?? reason[id] });
  if (stages.has('package')) stages.set('release', { id: 'release', title: TITLE.release, steps: [], note: 'Runs only for a tag v*, behind the "release" environment. It collects the packages and their checksums; publishing needs credentials, which this proposal never adds' });
  else skipped.push({ id: 'release', title: TITLE.release, reason: 'there is no package to release' });
  skipped.push({ id: 'deploy', title: TITLE.deploy, reason: NO_DEPLOY });
  if (!toolchains.length && !stages.size) notes.push('No stack was detected. The pipeline would only check out the code');
  const order = STAGES.map(([id]) => id);
  return { stack, toolchains, stages: [...stages.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)), skipped, notes: uniq(notes), branch: defaultBranch(git) };
}

function defaultBranch(git) {
  const ref = git?.try?.(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
  return ref ? ref.replace(/^origin\//, '') : 'main';
}

// ---- writing YAML -----------------------------------------------------------------------------------------------------

const RESERVED = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n', '~']);
/** A YAML scalar: plain when that is unambiguous, otherwise single-quoted. */
export const yq = (s) => { const t = String(s); return /^[A-Za-z0-9_./=@,+-][A-Za-z0-9_ ./=@,+*-]*$/.test(t) && !/\s$/.test(t) && !RESERVED.has(t.toLowerCase()) && !/^[\d.+-]+$/.test(t) ? t : `'${t.split("'").join("''")}'`; };
const pad = (n) => ' '.repeat(n);
const has = (plan, id) => plan.stages.some((s) => s.id === id);
const stage = (plan, id) => plan.stages.find((s) => s.id === id);
const HEADER = (tool) => [
  `# Proposed by DevPilot ("devpilot ci generate"). It is a proposal until this project's own CI has run it green.`,
  '# Least privilege: a read-only token, official actions pinned to a major version, no secrets and no deployment.',
  '# CI passing never means a production deployment.',
  ...(tool === 'azure' ? ['# In the project settings, limit the job authorization scope to the current project, and protect the "release"', '# environment with approvals before you add anything to its job.'] : ['# Protect the "release" environment with required reviewers before you add anything to its job.']),
];

function githubSetup(plan, i) {
  const out = []; const p = pad(i);
  out.push(`${p}- uses: ${ACTIONS.checkout}`, `${p}  with:`, `${p}    persist-credentials: false`);
  for (const t of plan.toolchains) {
    if (t.kind === 'node') { out.push(`${p}- uses: ${ACTIONS.node}`, `${p}  with:`, t.file ? `${p}    node-version-file: ${yq(t.file)}` : `${p}    node-version: '${t.version}'`); if (t.cache) out.push(`${p}    cache: ${t.cache}`); if (t.corepack) out.push(`${p}- run: corepack enable`); }
    if (t.kind === 'python') out.push(`${p}- uses: ${ACTIONS.python}`, `${p}  with:`, t.file ? `${p}    python-version-file: ${yq(t.file)}` : `${p}    python-version: '${t.version}'`);
    if (t.kind === 'go') out.push(`${p}- uses: ${ACTIONS.go}`, `${p}  with:`, t.file ? `${p}    go-version-file: ${yq(t.file)}` : `${p}    go-version: '${t.version}'`);
    if (t.kind === 'dotnet') out.push(`${p}- uses: ${ACTIONS.dotnet}`, `${p}  with:`, t.file ? `${p}    global-json-file: ${yq(t.file)}` : `${p}    dotnet-version: '${t.version}'`);
    if (t.kind === 'java') out.push(`${p}- uses: ${ACTIONS.java}`, `${p}  with:`, `${p}    distribution: temurin`, `${p}    java-version: '${t.version}'`);
  }
  return out;
}
const githubSteps = (plan, ids, i) => ids.filter((id) => has(plan, id)).flatMap((id) => stage(plan, id).steps.map((s, k) => [`${pad(i)}- name: ${yq(`${TITLE[id]}${stage(plan, id).steps.length > 1 ? ` (${k + 1})` : ''}`)}`, ...(s.cwd ? [`${pad(i)}  working-directory: ${yq(s.cwd)}`] : []), `${pad(i)}  run: ${yq(s.run)}`])).flat();

/** A GitHub Actions workflow for the plan. */
export function githubWorkflow(plan) {
  const L = [...HEADER('github'), 'name: CI', 'on:', '  push:', `    branches: [${yq(plan.branch)}]`, ...(has(plan, 'release') ? ["    tags: ['v*']"] : []), '  pull_request:', '  workflow_dispatch:', 'permissions:', '  contents: read', 'concurrency:', '  group: ci-${{ github.ref }}', '  cancel-in-progress: true', 'jobs:'];
  const verify = ['install', 'typecheck', 'lint', 'build', 'unit', 'integration', 'e2e', 'security'];
  L.push('  verify:', '    runs-on: ubuntu-latest', '    timeout-minutes: 45', '    steps:', ...githubSetup(plan, 6), ...githubSteps(plan, verify, 6));
  const jobs = ['verify'];
  if (has(plan, 'dependencies')) {
    jobs.push('dependencies');
    L.push('  dependencies:', '    runs-on: ubuntu-latest', '    timeout-minutes: 20', '    steps:', ...githubSetup(plan, 6), ...githubSteps(plan, ['install'], 6), ...githubSteps(plan, ['dependencies'], 6),
      '      - name: Dependency review of the pull request', "        if: github.event_name == 'pull_request'", `        uses: ${ACTIONS.review}`, '        with:', '          fail-on-severity: high');
  }
  if (has(plan, 'package')) {
    jobs.push('package'); const files = uniq(stage(plan, 'package').steps.map((s) => s.files).filter(Boolean));
    L.push('  package:', '    needs: verify', '    runs-on: ubuntu-latest', '    timeout-minutes: 30', '    steps:', ...githubSetup(plan, 6), ...githubSteps(plan, ['install', 'build', 'package'], 6));
    if (files.length) L.push(`      - uses: ${ACTIONS.upload}`, '        with:', '          name: packages', '          if-no-files-found: error', '          path: |', ...files.map((f) => `            ${f}`));
  }
  if (has(plan, 'release')) {
    L.push('  release:', "    if: startsWith(github.ref, 'refs/tags/v')", `    needs: [${jobs.join(', ')}]`, '    runs-on: ubuntu-latest', '    timeout-minutes: 15', '    environment: release', '    steps:');
    if (uniq(stage(plan, 'package').steps.map((s) => s.files).filter(Boolean)).length) L.push(`      - uses: ${ACTIONS.download}`, '        with:', '          name: packages', '          path: packages', '      - name: Checksums of the release files', '        run: cd packages && sha256sum * | tee SHA256SUMS.txt');
    else L.push('      - name: Release prepared', "        run: echo 'The checks passed for this tag. Publishing is left to a person.'");
  }
  return `${L.join('\n')}\n`;
}

function azureSetup(plan, i) {
  const out = []; const p = pad(i);
  out.push(`${p}- checkout: self`, `${p}  persistCredentials: false`);
  for (const t of plan.toolchains) {
    if (t.kind === 'node') { out.push(`${p}- task: NodeTool@0`, `${p}  inputs:`, `${p}    versionSpec: '${t.version}.x'`); if (t.corepack) out.push(`${p}- script: corepack enable`); }
    if (t.kind === 'python') out.push(`${p}- task: UsePythonVersion@0`, `${p}  inputs:`, `${p}    versionSpec: '${t.version}'`);
    if (t.kind === 'go') out.push(`${p}- task: GoTool@0`, `${p}  inputs:`, `${p}    version: '${t.version}'`);
    if (t.kind === 'dotnet') out.push(`${p}- task: UseDotNet@2`, `${p}  inputs:`, t.file ? `${p}    useGlobalJson: true` : `${p}    version: '${t.version}'`);
  }
  return out;
}
const azureSteps = (plan, ids, i) => ids.filter((id) => has(plan, id)).flatMap((id) => stage(plan, id).steps.map((s, k) => [`${pad(i)}- script: ${yq(s.run)}`, `${pad(i)}  displayName: ${yq(`${TITLE[id]}${stage(plan, id).steps.length > 1 ? ` (${k + 1})` : ''}`)}`, ...(s.cwd ? [`${pad(i)}  workingDirectory: ${yq(s.cwd)}`] : [])])).flat();

/** An Azure Pipelines YAML for the plan. */
export function azurePipeline(plan) {
  const L = [...HEADER('azure'), 'trigger:', '  branches:', `    include: [${yq(plan.branch)}]`, ...(has(plan, 'release') ? ['  tags:', "    include: ['v*']"] : []), 'pr:', '  branches:', "    include: ['*']", 'pool:', '  vmImage: ubuntu-latest', 'stages:'];
  const verify = ['install', 'typecheck', 'lint', 'build', 'unit', 'integration', 'e2e', 'security'];
  L.push('  - stage: Verify', '    jobs:', '      - job: verify', '        timeoutInMinutes: 45', '        steps:', ...azureSetup(plan, 10), ...azureSteps(plan, verify, 10));
  const deps = ['Verify'];
  if (has(plan, 'dependencies')) { deps.push('Dependencies'); L.push('  - stage: Dependencies', '    dependsOn: []', '    jobs:', '      - job: dependencies', '        timeoutInMinutes: 20', '        steps:', ...azureSetup(plan, 10), ...azureSteps(plan, ['install', 'dependencies'], 10)); }
  const files = has(plan, 'package') ? uniq(stage(plan, 'package').steps.map((s) => s.files).filter(Boolean)) : [];
  if (has(plan, 'package')) {
    deps.push('Package');
    L.push('  - stage: Package', '    dependsOn: Verify', '    jobs:', '      - job: package', '        timeoutInMinutes: 30', '        steps:', ...azureSetup(plan, 10), ...azureSteps(plan, ['install', 'build', 'package'], 10));
    if (files.length) L.push("          - script: mkdir -p '$(Build.ArtifactStagingDirectory)/packages' && cp " + files.join(' ') + " '$(Build.ArtifactStagingDirectory)/packages/'", '            displayName: Collect the packages', '          - publish: $(Build.ArtifactStagingDirectory)/packages', '            artifact: packages');
  }
  if (has(plan, 'release')) {
    L.push('  - stage: Release', `    dependsOn: [${deps.join(', ')}]`, "    condition: and(succeeded(), startsWith(variables['Build.SourceBranch'], 'refs/tags/v'))", '    jobs:', '      - deployment: release', '        environment: release', '        timeoutInMinutes: 15', '        strategy:', '          runOnce:', '            deploy:', '              steps:');
    if (files.length) L.push('                - download: current', '                  artifact: packages', "                - script: cd '$(Pipeline.Workspace)/packages' && sha256sum * | tee SHA256SUMS.txt", '                  displayName: Checksums of the release files');
    else L.push("                - script: echo 'The checks passed for this tag. Publishing is left to a person.'", '                  displayName: Release prepared');
  }
  return `${L.join('\n')}\n`;
}

// ---- checking a pipeline ----------------------------------------------------------------------------------------------

/** Problems of least privilege in a pipeline text. The generated ones must have none; existing ones are reported. */
export function pipelineProblems(text, provider) {
  // Lines are read without their \r, so a file with Windows line ends is checked the same way.
  const t = String(text ?? '').replace(/\r\n?/g, '\n'); const out = [];
  if (/\bsecrets\s*\./i.test(t)) out.push(`references ${(t.match(/\bsecrets\s*\./gi) ?? []).length} secret(s)`);
  if (provider === 'github') {
    if (!/^permissions:[ \t]*(?:\{\s*\}|read-all\b|\n(?:[ \t]+[\w-]+:[^\n]*\n)*?[ \t]+contents:[ \t]*read\b)/m.test(t)) out.push('has no top-level read-only permissions, so the token may get the repository default, which can include write access');
    if (/\bwrite-all\b/.test(t)) out.push('grants write-all');
    if (/\bpull_request_target\b/.test(t)) out.push('runs on pull_request_target, which gives code from forks a privileged token');
    for (const m of t.matchAll(/^[ \t]*-?[ \t]*uses:[ \t]*['"]?([^'"\s#]+)/gm)) { const u = m[1]; if (u.startsWith('./') || u.startsWith('docker://')) continue; if (!/@(?:v\d+(?:\.\d+){0,2}|[0-9a-f]{40})$/.test(u)) out.push(`uses ${u}, which is not pinned to a version`); }
    for (const m of t.matchAll(/^ {2}([\w-]+):\n((?: {4,}.*\n?)*)/gm)) if (/deploy/i.test(m[1]) && !/^ {4}environment:/m.test(m[2])) out.push(`job ${m[1]} deploys without an environment that can require approval`);
  } else {
    if (/System\.AccessToken/.test(t)) out.push('passes the job access token to a step');
    if (/^[ \t]*-?[ \t]*group:/m.test(t)) out.push('uses a variable group, which can hold secrets');
    if (/persistCredentials:\s*true/.test(t)) out.push('keeps the checkout credentials for later steps');
  }
  return out;
}

/** What a proposal adds to the existing pipelines of a provider, by stage, and their least-privilege problems. */
export function compareWithExisting(root, plan, provider, files) {
  const texts = files.map((f) => ({ file: f, text: readText(root, f) })); const all = texts.map((x) => x.text).join('\n').replace(/\s+/g, ' ');
  const covered = []; const missing = [];
  for (const s of plan.stages) {
    if (!s.steps.length) continue;
    (s.steps.every((x) => all.includes(x.run.replace(/\s+/g, ' ')) || all.includes(x.run.replace(/'/g, '').replace(/\s+/g, ' '))) ? covered : missing).push({ id: s.id, title: s.title, commands: s.steps.map((x) => x.run) });
  }
  return { files, covered, missing, problems: texts.flatMap((x) => pipelineProblems(x.text, provider).map((p) => `${x.file} ${p}`)) };
}

// ---- generating -------------------------------------------------------------------------------------------------------

/**
 * Pipelines for the providers asked for. Nothing is written: see writePipelines. For each provider: the text, where it
 * would go, whether that is the pipeline folder or the proposals folder, and what it adds to existing pipelines.
 */
export function generatePipelines(root, { provider = null, config = null, git = null } = {}) {
  if (provider && !PROVIDERS.includes(provider)) fail('USAGE', `--provider is "github" or "azure", not "${provider}".`);
  const plan = planPipeline(root, { config, git }); const existing = existingPipelines(root);
  const fromConfig = config?.delivery?.provider === 'azure-devops' ? 'azure' : config?.delivery?.provider === 'github' ? 'github' : null;
  const chosen = provider ? [provider] : [fromConfig ?? (existing.azure.length && !existing.github.length ? 'azure' : 'github')];
  const outputs = chosen.map((p) => {
    const text = p === 'github' ? githubWorkflow(plan) : azurePipeline(plan); const there = existing[p];
    return { provider: p, text, problems: pipelineProblems(text, p), target: there.length ? PROPOSAL[p] : TARGET[p], proposal: there.length > 0, existing: there.length ? compareWithExisting(root, plan, p, there) : null };
  });
  return { plan, outputs };
}

/**
 * Write the generated files. Only new files are made: an existing file is never overwritten. When the same name holds
 * other content, the proposal gets a name of its own. Returns, for each output, the file written or why not.
 */
export function writePipelines(root, result) {
  return result.outputs.map((o) => {
    if (o.problems.length) return { provider: o.provider, written: null, why: `not written: ${o.problems.join('; ')}` };
    // A pipeline file appears only where none of this provider exists; the proposals folder is DevPilot's own.
    if (!o.proposal && existingPipelines(root)[o.provider].length) return { provider: o.provider, written: null, why: 'a pipeline appeared meanwhile. Run the command again' };
    let rel = o.target;
    for (let n = 0; n < 2; n++) {
      const file = insideRoot(root, rel).abs; fs.mkdirSync(path.dirname(file), { recursive: true });
      try { fs.writeFileSync(file, o.text, { flag: 'wx' }); return { provider: o.provider, written: rel, why: o.proposal ? 'a proposal beside the existing pipeline' : 'a new pipeline file' }; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (fs.readFileSync(file, 'utf8') === o.text) return { provider: o.provider, written: null, why: `${rel} already holds exactly this` };
        if (!o.proposal) return { provider: o.provider, written: null, why: `${rel} exists and is never overwritten` };
        rel = o.target.replace(/\.yml$/, `-${sha256(o.text).slice(0, 8)}.yml`);
      }
    }
    return { provider: o.provider, written: null, why: `${rel} exists and is never overwritten` };
  });
}

/** The result as text for the terminal. */
export function pipelineText(result, written = null) {
  const { plan } = result; const out = [];
  out.push(`Stack: ${plan.stack.join(', ') || 'none detected'}`);
  out.push(`Stages: ${plan.stages.map((s) => s.title).join(', ') || 'none'}`);
  for (const s of plan.stages) for (const x of s.steps) out.push(`  ${s.title}: ${x.run}${x.cwd ? ` (in ${x.cwd})` : ''}  [${x.source}]`);
  out.push(`Skipped:\n${plan.skipped.map((s) => `  ${s.title}: ${s.reason}`).join('\n')}`);
  if (plan.notes.length) out.push(`Notes:\n${plan.notes.map((n) => `  ${n}`).join('\n')}`);
  for (const o of result.outputs) {
    out.push(`\n--- ${o.provider === 'github' ? 'GitHub Actions' : 'Azure Pipelines'}: ${o.target}${o.proposal ? ' (proposal: a pipeline exists and is not changed)' : ''}`);
    if (o.existing) {
      out.push(`Existing: ${o.existing.files.join(', ')}`, `Already covered: ${o.existing.covered.map((s) => s.title).join(', ') || 'nothing that matches'}`, `The proposal adds: ${o.existing.missing.map((s) => `${s.title} (${s.commands.join('; ')})`).join(', ') || 'nothing'}`);
      if (o.existing.problems.length) out.push(`Least-privilege problems in the existing pipelines:\n${o.existing.problems.map((p) => `  ${p}`).join('\n')}`);
    }
    if (o.problems.length) out.push(`Problems: ${o.problems.join('; ')}`);
    out.push(o.text.trimEnd());
  }
  if (written) out.push('', ...written.map((w) => (w.written ? `Written: ${w.written} (${w.why})` : `${w.provider}: ${w.why}`)));
  else out.push('', 'Dry run: nothing was written. Add --write to create the file. Existing files are never overwritten.');
  out.push('A generated pipeline is a proposal until the project\'s own CI runs it green. CI passing never means a production deployment.');
  return clip(out.join('\n'), 200_000);
}
