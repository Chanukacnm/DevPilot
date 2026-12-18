// Generates the files in schemas/. Run "node scripts/build-schemas.mjs" after changing a definition here.
// "node scripts/build-schemas.mjs --check" fails when the generated files are out of date.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'schemas');
const note = (description) => (description ? { description } : {});
const str = (value, description, extra = {}) => ({ type: 'string', default: value, ...extra, ...note(description) });
const int = (value, minimum, maximum, description) => ({ type: 'integer', default: value, minimum, maximum, ...note(description) });
const bool = (value, description) => ({ type: 'boolean', default: value, ...note(description) });
const list = (value = [], items = { type: 'string' }, description) => ({ type: 'array', default: value, items, ...note(description) });
const oneOf = (value, options, description) => ({ type: 'string', enum: options, default: value, ...note(description) });
const obj = (properties, extra = {}) => ({ type: 'object', additionalProperties: false, properties, ...extra });
const text = (maxLength = 4000) => ({ type: 'string', minLength: 1, maxLength });
const command = { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } };
const id = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_.-]{0,63}$' };

const unit = obj({
  id: { type: 'string', minLength: 1 },
  command,
  inputs: list(['**'], undefined, 'Files this check depends on'),
  kind: oneOf('test', ['test', 'lint', 'types', 'build', 'e2e', 'performance', 'other']),
  scope: oneOf('affected', ['affected', 'delivery'], 'affected: runs when its inputs change. delivery: runs only before delivery'),
  cwd: str('.'),
  deterministic: bool(true, 'Set to false when results can change without a code change. They are then never reused'),
  timeoutSeconds: int(600, 1, 14400),
  resources: list([], undefined, 'Shared resources this check needs, such as a database'),
}, { required: ['id', 'command'] });

const discover = obj({
  pattern: { type: 'string', minLength: 1 },
  command,
  kind: oneOf('test', ['test', 'e2e']),
  timeoutSeconds: int(600, 1, 14400),
  resources: list(),
  deterministic: bool(true),
}, { required: ['pattern', 'command'] });

const route = obj({
  id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,40}$' },
  source: str('', 'Branch that holds verified commits. Empty means the working branch'),
  target: { type: 'string', minLength: 1 },
  strategy: oneOf('delivery-branch', ['delivery-branch', 'frozen-source'], 'delivery-branch: each pull request gets its own fixed branch. frozen-source: the source branch is pushed only while no pull request is open'),
  waitsFor: list([], undefined, 'Routes whose open pull request must finish first'),
}, { required: ['id', 'target'] });

const procedure = obj({
  name: text(160), steps: { type: 'array', minItems: 1, items: text(500) }, inputs: { type: 'array', items: text(200) }, outputs: { type: 'array', items: text(200) }, preconditions: { type: 'array', items: text(300) }, commands: { type: 'array', items: text(500) },
  technologies: { type: 'array', items: text(60) }, sameAs: text(20), deterministic: { type: 'boolean' },
}, { required: ['name', 'steps'] });
const capabilityRequest = obj({
  kind: { type: 'string', enum: ['skill', 'agent', 'script', 'improvement'] }, name: text(80), purpose: text(1000), reason: text(1500), target: text(80), expectedUses: { type: 'array', items: text(200), description: 'Task IDs or situations where it will be used' }, technologies: { type: 'array', items: text(60) }, steps: { type: 'array', items: text(500) },
}, { required: ['kind', 'name', 'purpose', 'reason'] });

const schemas = {
  config: {
    title: 'DevPilot Flow project configuration',
    ...obj({
      schema: { type: 'integer', const: 1, default: 1 },
      project: obj({ name: str('', undefined, { maxLength: 120 }), type: oneOf('existing', ['new', 'existing', 'hybrid']), description: str('') }),
      mode: oneOf('autonomous', ['advisory', 'autonomous', 'strict'], 'advisory: analysis and planning only. autonomous: implement the approved scope. strict: every task needs its own approval'),
      sources: obj({ requirements: list(), instructions: list() }),
      workspace: obj({
        strategy: oneOf('worktree', ['worktree', 'shared'], 'worktree: each task gets its own working copy. shared: tasks use the project folder and file ownership keeps them apart'),
        link: list(['node_modules'], undefined, 'Ignored folders to link into task worktrees'),
        disposable: list(['dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '.vite', '.parcel-cache', 'target', 'bin', 'obj', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '*.pyc', '*.tsbuildinfo', '*.log', '.eslintcache'], undefined, 'Ignored output that may be deleted together with a finished working copy. Anything else ignored keeps the copy'),
      }),
      concurrency: obj({
        maxWorkers: int(4, 1, 200, 'Builders, reviewers, fixers, testers and nested agents together'),
        reviewers: int(2, 1, 200),
        testRunners: int(1, 1, 64),
        externalWorkers: int(0, 0, 200, 'Workers known to run elsewhere. They reduce local capacity'),
        workstreams: { type: 'object', default: {}, additionalProperties: { type: 'integer', minimum: 1, maximum: 200 } },
        resources: { type: 'object', default: {}, additionalProperties: { type: 'integer', minimum: 1, maximum: 200 }, description: 'How many workers may hold each shared resource. The default is 1' },
        staleMinutes: int(30, 1, 1440, 'After this, a silent worker is shown as stale'),
        timeoutMinutes: int(120, 1, 2880, 'After this, a silent worker is treated as interrupted'),
      }),
      review: obj({
        cycles: int(5, 1, 10),
        earlyExit: bool(false, 'Stop after a clean review. Takes effect only with a recorded user approval'),
        blocking: list(['critical', 'high', 'medium'], { type: 'string', enum: ['critical', 'high', 'medium', 'low'] }),
        extraCycles: int(3, 0, 20, 'Cycles allowed beyond the standard number before the task is escalated'),
        attemptsPerFinding: int(3, 1, 10),
        requireRuntimeEvidence: bool(true, 'Accept a review only when Claude Code itself reported the reviewer finishing'),
        expandOn: list(['**/auth/**', '**/auth{-,_,.}*', '**/*{-,_}auth{-,_,.}*', '**/*auth.*', '**/*{Auth,auth}{Service,Guard,Provider,Middleware,Controller,Handler,Manager,Utils,Helper}*', '**/*authent*', '**/*authori{s,z}*', '**/*authz*', '**/security/**', '**/*permission*', '**/*permission*/**', '**/crypto/**', '**/migrations/**', '**/*.sql', '**/schema.*', '**/schema/**', '**/schemas/**', '**/*{Schema,_schema,-schema,.schema}.*', '**/*.prisma', '**/*.proto', '**/openapi*', '**/openapi/**', '**/shared/**', '**/contracts/**'], undefined, 'Sensitive areas: a change touching these files widens the next review and runs every check. Tests and documents do not count'),
      }),
      tests: obj({
        units: list([], unit, 'Checks with their own command, such as lint, build or a whole suite'),
        discover: list([], discover, 'File-based tests. {file} in the command is replaced by each test file'),
        mappings: list([], obj({ paths: list(), units: list() }, { required: ['paths', 'units'] }), 'Project knowledge: these paths affect these checks'),
        broadTriggers: list(['**/package.json', '**/{package-lock,npm-shrinkwrap}.json', '**/pnpm-{lock,workspace}.yaml', '**/yarn.lock', '**/bun.lock*', '.npmrc', '**/{tsconfig,jsconfig}*.json', '**/{vite,vitest,jest,playwright,cypress,babel,karma}*.config.*', '**/.babelrc*', '**/.mocharc*', '**/__mocks__/**', '**/*.{csproj,fsproj,sln,slnx}', '**/Directory.*.{props,targets}', '**/{global,nuget}.{json,config}', '**/{pyproject.toml,setup.py,setup.cfg,tox.ini,pytest.ini,poetry.lock,uv.lock}', '**/requirements*.txt', '**/Pipfile*', '**/go.{mod,sum,work}', '**/pom.xml', '**/*.gradle*', '**/gradle.properties', '**/Cargo.{toml,lock}', '**/Gemfile*', '**/composer.{json,lock}', '**/Dockerfile*', '**/docker-compose*', '.github/**', 'azure-pipelines*', '**/migrations/**'], undefined, 'A change here runs every check'),
        environment: list([], undefined, 'Names of environment variables that can change test results'),
        deliveryScope: oneOf('all', ['all', 'affected'], 'Checks that must hold for the combined change before delivery'),
      }),
      commits: obj({ auto: bool(true), trailer: str('') }),
      delivery: obj({
        provider: oneOf('none', ['none', 'simulated', 'github', 'azure-devops']),
        remote: str('origin'),
        authorized: bool(false, 'Allow pushing branches and creating pull requests'),
        simulatedStore: str('', 'File used by the simulated provider'),
        github: obj({ repository: str('', 'owner/name') }),
        azure: obj({ organization: str(''), project: str(''), repository: str('') }),
        routes: list([], route),
        maxCommitsPerPr: int(10, 1, 200),
        draft: bool(false),
        autoComplete: bool(false, 'Not supported. People approve and complete pull requests'),
        retries: int(5, 0, 20),
        backoffSeconds: int(30, 1, 3600),
        pollSeconds: int(120, 5, 3600),
      }),
      continuation: obj({ enabled: bool(true), blocksWithoutProgress: int(2, 1, 7), leaseMinutes: int(20, 1, 1440) }),
      blockers: obj({ staleHours: int(24, 1, 8760, 'An open blocker that nobody touched for this long is shown as stale') }),
      models: { type: 'object', default: {}, additionalProperties: { type: 'string', pattern: '^[A-Za-z0-9._\\[\\]-]{1,80}$' }, description: 'Model by role, for example {"code-reviewer": "opus"}' },
      dashboard: obj({ port: int(4680, 0, 65535) }),
      notifications: obj({ enabled: bool(true, 'Say once in the chat what needs an answer, failed or was delivered'), desktop: bool(false, 'Also show it as a desktop notice') }),
      team: obj({
        enabled: bool(false, 'Share task claims and worker counts through a Git branch. Needs explicit authorization'),
        developer: str(''),
        remote: str('origin'),
        branch: str('devpilot/coordination'),
        sharedLimit: int(0, 0, 500, 'Combined worker limit across developers. 0 turns it off'),
        leaseMinutes: int(60, 5, 1440),
        skills: list([], { type: 'string', pattern: '^[A-Za-z0-9][\\w.-]{0,39}$' }, 'Workstreams this developer takes. A task of a workstream that another active developer names, and this one does not, is left to them. Empty takes any'),
      }),
      capabilities: obj({
        enabled: bool(true, 'Create and improve skills, agents and helper scripts for repeated work'),
        threshold: int(2, 2, 20, 'How often a procedure must occur before a skill is considered'),
        maxActive: int(20, 1, 200), maxPerDay: int(6, 1, 100), maxInProgress: int(2, 1, 20), maxImprovements: int(3, 0, 20),
        archiveAfterDays: int(60, 1, 3650, 'Generated capabilities that are not used for this long are archived'),
        publish: bool(true, 'Also place active skills and agents in .claude, kept out of Git, so Claude Code can find them'),
      }),
      compatibility: obj({ file: str('', 'Private file that lists other orchestration plugins and whether they may be turned off for this project') }),
      identity: obj({ termsFile: str('', 'File outside the repository with names that must never appear in commits') }),
      deferred: list([], undefined, 'Scope that is deliberately left for later'),
    }),
  },
  profile: {
    title: 'DevPilot Flow project profile',
    ...obj({
      schema: { type: 'integer', enum: [1] },
      name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$' },
      description: { type: 'string', maxLength: 1000 },
      settings: { type: 'object', description: 'Any settings except project, sources, team, identity and compatibility' },
      stack: { type: 'array', items: obj({ layer: text(80), choice: text(500), reason: { type: 'string', maxLength: 1000 } }, { required: ['layer', 'choice'] }) },
      rules: { type: 'array', items: text(1000), description: 'Standing rules for every agent' },
      deferred: { type: 'array', items: text(300), description: 'Scope that is deliberately left for later' },
    }, { required: ['schema', 'name'] }),
  },
  plan: {
    title: 'DevPilot Flow implementation plan',
    ...obj({
      objective: { type: 'string', maxLength: 2000 },
      items: {
        type: 'array',
        minItems: 1,
        items: obj({
          id,
          kind: { type: 'string', enum: ['epic', 'story', 'task', 'micro'] },
          parent: id,
          title: text(200),
          objective: { type: 'string', maxLength: 2000 },
          description: { type: 'string', maxLength: 8000 },
          requirements: { type: 'array', items: text(500) },
          dependsOn: { type: 'array', items: id },
          priority: { type: 'string', enum: ['urgent', 'high', 'normal', 'low'] },
          workstream: { type: 'string', maxLength: 60 },
          role: { type: 'string', enum: ['builder', 'backend', 'frontend', 'database', 'integration', 'documentation'] },
          files: { type: 'array', items: text(300), description: 'Paths or patterns the task may change. They become its file ownership' },
          resources: { type: 'array', items: text(80) },
          acceptance: { type: 'array', items: text(1000) },
          tests: { type: 'array', items: text(300) },
          risk: { type: 'string', enum: ['low', 'normal', 'high'] },
          gates: { type: 'array', items: obj({ kind: { type: 'string', enum: ['decision', 'security-approval', 'external', 'infrastructure', 'qa', 'live-integration', 'uat', 'release', 'production'] }, title: text(500), decision: id }, { required: ['kind', 'title'] }) },
          deferred: { type: 'boolean' },
          estimateMinutes: { type: 'integer', minimum: 1, maximum: 480 },
        }, { required: ['id', 'kind', 'title'] }),
      },
    }, { required: ['items'] }),
  },
  'review-result': {
    title: 'Result of one review cycle',
    ...obj({
      ticket: text(60),
      verdict: { type: 'string', enum: ['pass', 'changes_requested'] },
      summary: text(4000),
      acceptance: { type: 'array', items: obj({ id: text(60), result: { type: 'string', enum: ['MET', 'PARTIAL', 'MISSED', 'NOT_VERIFIED', 'BLOCKED'] }, evidence: text(1500) }, { required: ['id', 'result', 'evidence'] }) },
      findings: {
        type: 'array',
        items: obj({
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          title: text(300),
          file: { type: 'string', maxLength: 400 },
          line: { type: 'integer', minimum: 0 },
          category: { type: 'string', maxLength: 60 },
          requirement: { type: 'string', maxLength: 300 },
          expected: text(2000),
          actual: text(2000),
          evidence: text(3000),
          correction: { type: 'string', maxLength: 3000 },
          tests: { type: 'array', items: text(300) },
          supersedes: { type: 'array', items: text(60), description: 'Earlier findings of this task that this one replaces' },
        }, { required: ['severity', 'title', 'expected', 'actual', 'evidence'] }),
      },
      verified: { type: 'array', items: obj({ finding: text(60), result: { type: 'string', enum: ['verified', 'reopened', 'withdrawn'] }, evidence: text(2000) }, { required: ['finding', 'result', 'evidence'] }) },
    }, { required: ['ticket', 'verdict', 'summary', 'acceptance', 'findings'] }),
  },
  'work-result': {
    title: 'Result of a builder or fixer',
    ...obj({
      ticket: text(60),
      status: { type: 'string', enum: ['completed', 'partial', 'blocked', 'failed'] },
      summary: text(4000),
      files: { type: 'array', items: text(400) },
      fixes: { type: 'array', items: obj({ finding: text(60), result: { type: 'string', enum: ['fixed', 'not_fixed'] }, files: { type: 'array', items: text(400) }, explanation: text(2000) }, { required: ['finding', 'result', 'explanation'] }) },
      tests: { type: 'array', items: text(400) },
      blockers: { type: 'array', items: text(1500) },
      discovered: { type: 'array', items: text(1500) },
      procedures: { type: 'array', description: 'Reusable procedures that were carried out', items: procedure },
      capabilities: { type: 'array', description: 'Requests for a new or better skill, agent or script', items: capabilityRequest },
      usedCapabilities: { type: 'array', items: obj({ id: text(80), result: { type: 'string', enum: ['worked', 'failed', 'not_needed'] }, note: { type: 'string', maxLength: 1000 } }, { required: ['id', 'result'] }) },
    }, { required: ['ticket', 'status', 'summary'] }),
  },
};

const short = text(1500);
schemas['stage-result'] = {
  title: 'Result of a preparation stage',
  ...obj({
    ticket: text(60),
    status: { type: 'string', enum: ['completed', 'blocked'] },
    summary: text(4000),
    documents: { type: 'array', items: text(300), description: 'Files that were written' },
    assumptions: { type: 'array', items: short },
    decisions: { type: 'array', items: obj({
      question: text(600), context: { type: 'string', maxLength: 2000 }, options: { type: 'array', items: text(400) }, recommended: text(400), reason: { type: 'string', maxLength: 1500 }, items: { type: 'array', items: id }, sensitive: { type: 'boolean' },
      risks: { type: 'array', items: text(500) },
      consequences: { type: 'array', items: obj({ option: text(400), consequence: text(1000) }, { required: ['option', 'consequence'] }), description: 'What each option leads to' },
      authority: { type: 'string', maxLength: 120, description: 'Who may decide: the user, or a role or party whose approval is mandatory' },
    }, { required: ['question', 'recommended'] }) },
    registry: { type: 'array', items: obj({ id: text(60), type: text(30), applies: { type: 'array', items: text(200) }, duplicateOf: text(60), conflictsWith: text(60), note: text(500) }, { required: ['id'] }), description: 'Corrections to imported requirements and rules' },
    notPlanned: { type: 'array', items: obj({ id: text(60), reason: text(600) }, { required: ['id', 'reason'] }) },
    tests: { type: 'object', description: 'Test settings for the project configuration' },
    verdict: { type: 'string', enum: ['pass', 'changes_requested'] },
    findings: { type: 'array', items: obj({ severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] }, title: text(300), expected: short, actual: short, correction: { type: 'string', maxLength: 2000 } }, { required: ['severity', 'title', 'expected', 'actual'] }) },
    blockers: { type: 'array', items: short },
  }, { required: ['ticket', 'status', 'summary'] }),
};

const check = process.argv.includes('--check');
let stale = 0;
for (const [name, schema] of Object.entries(schemas)) {
  const file = path.join(OUT, `${name}.schema.json`);
  const body = `${JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...schema }, null, 2)}\n`;
  if (check) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
    if (current !== body) { stale++; console.error(`${name}.schema.json is out of date`); }
  } else { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(file, body); }
}
if (stale) process.exitCode = 1;
