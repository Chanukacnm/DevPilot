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
const refs = (prefix, description) => ({ type: 'array', items: { type: 'string', pattern: `^${prefix}-\\d{1,5}$` }, ...note(description) });
const strings = (max = 200) => ({ type: 'array', items: text(max) });
const MODEL = '^[A-Za-z0-9._\\[\\]-]{1,80}$';

const unit = obj({
  id: { type: 'string', minLength: 1 },
  command,
  inputs: list(['**'], undefined, 'Files this check depends on'),
  kind: oneOf('test', ['test', 'lint', 'types', 'build', 'e2e', 'performance', 'visual', 'other'], 'visual: the command writes screenshots, which are compared with the approved prototype'),
  scope: oneOf('affected', ['affected', 'delivery'], 'affected: runs when its inputs change. delivery: runs only before delivery'),
  cwd: str('.'),
  deterministic: bool(true, 'Set to false when results can change without a code change. They are then never reused'),
  timeoutSeconds: int(600, 1, 14400),
  resources: list([], undefined, 'Shared resources this check needs, such as a database'),
  // No defaults for these three: a default would be added to every unit and change the approved policy of existing projects.
  threshold: { type: 'number', minimum: 0, maximum: 1, description: 'Visual checks: the share of pixels that may differ (0.02 when not set)' },
  viewports: { type: 'array', items: { type: 'integer', minimum: 120, maximum: 10000 }, uniqueItems: true, maxItems: 12, description: 'Visual checks: screen widths in pixels (1280, 834 and 390 when not set)' },
  screens: { type: 'string', enum: ['auto'], description: 'Visual checks: auto compares the screens the task builds, or every approved screen when a frontend file changed' },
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
  source: str('', 'Branch that holds verified commits. Empty means the checked-out branch; when set, it must be the checked-out branch, or another route\'s target whose merged work is passed on'),
  target: { type: 'string', minLength: 1 },
  strategy: oneOf('delivery-branch', ['delivery-branch', 'frozen-source'], 'Both values deliver from the checked-out branch, pushed only while no pull request of the route is open. DevPilot creates no branch for a pull request'),
  waitsFor: list([], undefined, 'Routes whose open pull request must finish first'),
}, { required: ['id', 'target'] });

const procedure = obj({
  name: text(160), steps: { type: 'array', minItems: 1, items: text(500) }, inputs: { type: 'array', items: text(200) }, outputs: { type: 'array', items: text(200) }, preconditions: { type: 'array', items: text(300) }, commands: { type: 'array', items: text(500) },
  technologies: { type: 'array', items: text(60) }, sameAs: text(20), deterministic: { type: 'boolean' },
}, { required: ['name', 'steps'] });
const capabilityRequest = obj({
  kind: { type: 'string', enum: ['skill', 'agent', 'script', 'improvement'] }, name: text(80), purpose: text(1000), reason: text(1500), target: text(80), expectedUses: { type: 'array', items: text(200), description: 'Task IDs or situations where it will be used' }, technologies: { type: 'array', items: text(60) }, steps: { type: 'array', items: text(500) },
}, { required: ['kind', 'name', 'purpose', 'reason'] });

// A policy: the organization's file (DEVPILOT_ORG_POLICY) and the project's "policy" section have this form. Nothing has
// a default, because a value that is not set must never weaken anything. The stricter of two values always applies.
const policySet = (values, description) => ({ type: 'array', items: { type: 'string', enum: values }, uniqueItems: true, maxItems: values.length, ...note(description) });
const policyFlag = (description) => ({ type: 'boolean', ...note(description) });
const policyCount = (minimum, maximum, description) => ({ type: 'integer', minimum, maximum, ...note(description) });
const policyIds = (description) => ({ type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9.+-]{0,79}$' }, uniqueItems: true, maxItems: 200, ...note(description) });
// Approval roles, the decisions they approve, worker roles and the tools a policy can allow them.
const ROLES = ['product-owner', 'architecture', 'ui', 'security', 'migration', 'compliance', 'code-review', 'release', 'deployment'];
const DECISIONS = ['scope', 'task', 'requirements', 'ui-design', 'architecture', 'security', 'migration', 'policy-change', 'commit', 'release', 'deployment', 'extension'];
const AGENT_ROLES = ['builder', 'reviewer', 'fixer', 'analyst', 'stage'];
const AGENT_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch'];
const person = { type: 'string', minLength: 1, maxLength: 120 };
const folder = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^:*?"<>|]+$' };
const patterns = (description) => ({ type: 'array', items: { type: 'string', minLength: 1, maxLength: 200 }, uniqueItems: true, maxItems: 20, ...note(description) });
const policyDef = obj({
  version: { type: 'integer', const: 1, description: 'Version of the policy format. Required' },
  revision: { type: 'string', minLength: 1, maxLength: 80, description: 'Your own label for this version of the policy, shown with every check' },
  review: obj({
    minCycles: policyCount(1, 10, 'review.minReviews must be at least this'),
    blocking: policySet(['critical', 'high', 'medium', 'low'], 'Severities that review.blocking must include'),
    requireRuntimeEvidence: policyFlag('true: review.requireRuntimeEvidence must be on'),
    allowEarlyExit: policyFlag('false: review.earlyExit must be off'),
  }),
  tests: obj({
    required: policyFlag('true: at least one check must be configured (tests.units or tests.discover)'),
    deliveryScope: { type: 'string', enum: ['affected', 'all'], description: 'all: tests.deliveryScope must be all' },
    deliveryEvidence: { type: 'string', enum: ['content', 'tree'], description: 'tree: tests.deliveryEvidence must be tree' },
    lint: policyFlag('true: a check of kind lint must be configured'),
    types: policyFlag('true: a check of kind types must be configured'),
  }),
  security: obj({
    scans: policySet(['dependencies', 'licences', 'secrets', 'sast', 'iac', 'config', 'auth', 'tools'], 'Scans that must be recorded, complete and up to date before delivery'),
    maxAllowedSeverity: { type: 'string', enum: ['high', 'medium', 'low', 'none'], description: 'Unresolved findings above this severity block delivery. Critical findings, denied licences and secrets always block. medium when not set' },
    allowRiskAcceptance: policyFlag('false: the user cannot accept the risk of a security finding'),
    maxAcceptanceDays: policyCount(1, 365, 'The longest time an accepted risk counts before it blocks again. 90 when not set'),
    acceptanceDays: obj({ critical: policyCount(1, 365, 'The longest acceptance of a critical finding (or one without a severity), in days'), high: policyCount(1, 365, 'The longest acceptance of a high finding, in days'), medium: policyCount(1, 365, 'The longest acceptance of a medium finding, in days'), low: policyCount(1, 365, 'The longest acceptance of a low finding, in days') }),
    licenses: obj({ deny: policyIds('Licence IDs that are added to security.licenses.deny'), review: policyIds('Licence IDs that are added to security.licenses.review') }),
  }),
  branches: obj({
    noDirectPush: policyFlag('DevPilot never pushes to a target branch. true reinforces it; false is reported'),
    noSelfApproval: policyFlag('DevPilot never approves its own pull requests. true reinforces it; false is reported'),
    noAutoMerge: policyFlag('DevPilot never merges or completes pull requests. true reinforces it; false is reported'),
  }),
  commits: obj({ requireUserApproval: policyFlag('true: commits.auto must be off, so the user approves each commit') }),
  approvals: obj({
    everyTask: policyFlag('true: mode must be strict, so each task needs its own approval'),
    highRiskSecurityApproval: policyFlag('true: the enterprise workflow, which gives each high-risk task a security approval gate'),
    designGates: policySet(['requirements', 'design', 'architecture'], 'Design gates that must be on: design.firstEnabled and design.gates'),
    roles: obj(Object.fromEntries(DECISIONS.map((k) => [k, policySet(ROLES)])), { description: 'Approval roles each kind of decision needs. Without roles a decision needs the user\'s answer alone, as before' }),
    people: obj(Object.fromEntries(ROLES.map((r) => [r, { type: 'array', items: person, uniqueItems: true, maxItems: 50 }])), { description: 'Who holds each role: local Git e-mail addresses or names, or team.developer names. This is not authentication' }),
    separationOfDuties: policyFlag('true: whoever requested a decision, or wrote the change it is about, cannot approve it'),
  }),
  agents: obj({
    maxWorkers: policyCount(1, 200, 'concurrency.maxWorkers must not be higher'),
    maxReviewers: policyCount(1, 200, 'concurrency.reviewers must not be higher'),
    modes: policySet(['advisory', 'autonomous', 'strict'], 'The modes the project may use'),
    generatedCapabilities: policyFlag('false: capabilities.enabled must be off, so no skills, agents or scripts are generated'),
    tools: obj(Object.fromEntries(AGENT_ROLES.map((r) => [r, policySet(AGENT_TOOLS)])), { description: 'The tools each kind of worker may use (stage: the agents of the planning and design stages). Edits, shell commands, WebFetch and WebSearch outside the list are refused before they run; Read, Grep and Glob are named in the packet but not refused. The list is written into each packet' }),
  }),
  delivery: obj({
    allowed: policyFlag('false: delivery.authorized must be off'),
    draft: policyFlag('true: pull requests are created as drafts (delivery.draft)'),
    maxCommitsPerPr: policyCount(1, 200, 'delivery.maxCommitsPerPr must not be higher'),
  }),
  data: obj({
    classification: { type: 'string', enum: ['public', 'internal', 'confidential', 'restricted'], description: 'confidential or restricted also requires the secrets scan' },
    teamSharing: policyFlag('false: team.enabled must be off, so no task data is shared through a Git branch'),
    fixtureNames: { type: 'array', items: { type: 'string', minLength: 2, maxLength: 120 }, uniqueItems: true, maxItems: 500, description: 'Names that must not appear in test fixtures, such as names of real people. Keep them in the organization file, outside the repository' },
    fixturePaths: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 200 }, uniqueItems: true, maxItems: 50, description: 'Where fixtures are, as patterns. Added to the usual places (fixtures, __fixtures__, testdata, seeds)' },
  }),
  standards: obj({ tools: { type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9@][A-Za-z0-9@/._+-]{0,79}$' }, uniqueItems: true, maxItems: 50, description: 'Linters and formatters (such as eslint, prettier, ruff) that a configured check in tests.units must run' } }),
  architecture: obj({ forbiddenImports: { type: 'array', uniqueItems: true, maxItems: 100, items: obj({ from: folder, to: folder, reason: { type: 'string', maxLength: 300 } }, { required: ['from', 'to'] }), description: 'Code in "from" must not import code in "to". Folders relative to the project' } }),
  naming: obj({ branch: patterns('Regular expressions every branch DevPilot delivers from must match'), commit: patterns('Regular expressions the subject of every commit DevPilot delivers must match') }),
  deployment: obj({
    environments: { type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9][\\w.-]{0,39}$' }, uniqueItems: true, maxItems: 20, description: 'The environments a deployment may be authorized for. A deployment must then name one of them' },
    requiredApprovals: policyCount(1, 10, 'Different people who must approve a deployment'),
    roles: policySet(ROLES, 'Roles that must approve a deployment, besides approvals.roles.deployment'),
  }),
}, { required: ['version'] });

const schemas = {
  config: {
    title: 'DevPilot project configuration',
    ...obj({
      schema: { type: 'integer', const: 3, default: 3, description: 'Version of the configuration format. Older versions are migrated when read; "devpilot config migrate --write" saves the result' },
      project: obj({ name: str('', undefined, { maxLength: 120 }), type: oneOf('existing', ['new', 'existing', 'hybrid']), description: str('') }),
      mode: oneOf('autonomous', ['advisory', 'autonomous', 'strict'], 'advisory: analysis and planning only. autonomous: implement the approved scope. strict: every task needs its own approval'),
      workflow: oneOf('auto', ['auto', 'quick-fix', 'feature', 'full', 'enterprise', 'team', 'audit', 'recovery'], 'How the work is run, mapped onto the settings below. auto: as before. Change it with "devpilot mode set <name>"'),
      recoveryFrom: oneOf('auto', ['auto', 'quick-fix', 'feature', 'full', 'enterprise', 'team', 'audit'], 'Set by "devpilot mode set recovery": the workflow that "devpilot resume" returns to'),
      sources: obj({ requirements: list(), instructions: list() }),
      workspace: obj({
        strategy: oneOf('shared', ['worktree', 'shared'], 'shared: tasks use the project folder, and file ownership keeps parallel tasks apart. worktree: each task gets its own working copy, only after the typed approval of task worktrees (devpilot branch allow-worktrees)'),
        link: list(['node_modules'], undefined, 'Ignored folders to link into task worktrees'),
        disposable: list(['dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '.vite', '.parcel-cache', 'target', 'bin', 'obj', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '*.pyc', '*.tsbuildinfo', '*.log', '.eslintcache'], undefined, 'Ignored output that may be deleted together with a finished working copy. Anything else ignored keeps the copy'),
      }),
      branch: obj({
        protected: list([], { type: 'string', minLength: 1, maxLength: 200 }, 'Branches protected besides main, master and develop: names or patterns such as release/*. Committing or pushing on a protected branch needs a typed approval'),
        allowWorktrees: bool(false, 'Set by DevPilot when the typed approval of task worktrees is recorded. false stops new task worktrees'),
      }),
      concurrency: obj({
        maxWorkers: int(4, 1, 200, 'Builders, reviewers, fixers, testers and nested agents together'),
        reviewers: int(2, 1, 200),
        testRunners: { type: ['integer', 'string'], default: 'auto', minimum: 1, maximum: 64, pattern: '^auto$', description: 'Checks run at the same time, in all processes together, and tasks tested at once. auto: half the processors, at most 4, and no more than one for each free gigabyte of memory; builds, end-to-end, performance, visual and other checks and whole suites then run alone, and a check that failed beside another with a conflict between processes, resource exhaustion or a time limit runs again alone. A number: that many, as before' },
        externalWorkers: int(0, 0, 200, 'Workers known to run elsewhere. They reduce local capacity'),
        workstreams: { type: 'object', default: {}, additionalProperties: { type: 'integer', minimum: 1, maximum: 200 } },
        resources: { type: 'object', default: {}, additionalProperties: { type: 'integer', minimum: 1, maximum: 200 }, description: 'How many workers may hold each shared resource. The default is 1' },
        staleMinutes: int(30, 1, 1440, 'After this, a silent worker is shown as stale'),
        timeoutMinutes: int(120, 1, 2880, 'After this, a silent worker is treated as interrupted'),
      }),
      review: obj({
        minReviews: int(1, 1, 10, 'Independent reviews every task needs at least. More happen only for findings, corrections or relevant changes'),
        maxRounds: int(8, 1, 30, 'Review rounds after which a task that still has findings is escalated: a limit, not a target'),
        cycles: int(5, 1, 10, 'Read as minReviews when minReviews is not set (files written before minReviews)'),
        earlyExit: bool(false, 'Stop after a clean review. Takes effect only with a recorded user approval'),
        blocking: list(['critical', 'high', 'medium'], { type: 'string', enum: ['critical', 'high', 'medium', 'low'] }),
        extraCycles: int(3, 0, 20, 'Read as maxRounds minus minReviews when maxRounds is not set (files written before maxRounds)'),
        attemptsPerFinding: int(3, 1, 10),
        // No defaults for these two: a default would change the approved policy of existing projects. The engine uses
        // medium and 3 when they are not set (stage-findings.mjs).
        securityFloor: { type: 'string', enum: ['critical', 'high', 'medium', 'low'], description: 'Planning-stage reviews: a security finding counts as at least this severity, and blocks until it is resolved or you accept it with a typed approval (medium when not set)' },
        maxRoundsPerStage: { type: 'integer', minimum: 1, maximum: 20, description: 'Planning-stage reviews: rounds a review may use since its last round that requested no changes, or your guidance, counted across replans (3 when not set)' },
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
        deliveryEvidence: oneOf('content', ['content', 'tree'], 'Results that count before delivery. content: a result for the same check, the same content of every file it depends on and the same environment. tree: only a result for exactly the delivered content of the whole project'),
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
      models: {
        type: 'object', default: {},
        properties: {
          policy: oneOf('manual', ['manual', 'auto'], 'manual: only a model named here for a role is requested, as before. auto: a tier is chosen from the risk of the work. A model named for a role always wins'),
          light: str('haiku', 'Requested in auto for light work: documentation of normal risk, confirmation reviews with nothing changed. A Claude Code model alias', { pattern: MODEL }),
          standard: str('sonnet', 'Requested in auto for ordinary work. A Claude Code model alias', { pattern: MODEL }),
          strong: str('opus', 'Requested in auto for design stages, security reviews, high-risk and cross-module work and repeated failed fixes. A Claude Code model alias', { pattern: MODEL }),
        },
        additionalProperties: { type: 'string', pattern: MODEL },
        description: 'Model by role, for example {"code-reviewer": "opus"}, and the risk-based policy. The model is a request to Claude Code',
      },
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
        share: list([], { type: 'string', enum: ['blockers', 'approvals', 'delivery'] }, 'Also share open blockers, approvals and pull requests with the team, besides claims. Empty shares claims only'),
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
      design: obj({
        firstEnabled: bool(false, 'Design first: requirements, UI/UX design, architecture and data model are reviewed and approved before the plan. New setups turn it on. Without this setting, projects keep their earlier stages'),
        gates: list(['requirements', 'design', 'architecture'], { type: 'string', enum: ['requirements', 'design', 'architecture'] }, 'Documents the user approves before the next stage starts. The plan is always approved with the scope'),
        interface: oneOf('auto', ['auto', 'ui', 'none'], 'auto: the requirements stage says whether the product has screens. ui or none decides it here'),
        // No defaults for these two: a default would be added to every configuration and change what existing projects show.
        lifecycle: { type: 'string', enum: ['sequential', 'dependencies'], description: 'Experimental. sequential (when not set): one design stage at a time. dependencies: database, domain and models, API and deployment get their own stages, and stages that do not depend on each other run at the same time. Read when the stages are set up' },
        checks: { type: 'string', enum: ['report', 'enforce'], description: 'Experimental. report (when not set): missing PRD sections, design-system and prototype content go to the review stage. enforce: they send the work back to its agent' },
      }),
      security: obj({
        licenses: obj({
          deny: list([], undefined, 'SPDX licence IDs that must not appear among dependencies. "devpilot licenses" fails when one does'),
          review: list(['AGPL-3.0', 'GPL-3.0', 'SSPL-1.0'], undefined, 'SPDX licence IDs that are reported for a person to look at, without failing'),
        }),
      }),
      audit: obj({ retentionDays: int(0, 0, 36500, 'How many days back "devpilot audit export" goes. 0 exports everything. The journal itself is never shortened') }),
      readiness: obj({
        deployedCommand: list([], { type: 'string', minLength: 1 }, 'Command that reports what is deployed. "deployed" is recorded only when it exits 0 and its output names the merged commit (DEVPILOT_EXPECTED_COMMIT). Without it, "deployed" is never recorded'),
        verifyCommand: list([], { type: 'string', minLength: 1 }, 'Command that checks the deployed system, such as smoke tests. "deployment verified" is recorded only when it passes after a recorded deployment of the same commit'),
        timeoutSeconds: int(600, 1, 7200, 'Time limit for each of the two commands'),
      }),
      retention: obj({ visualRuns: int(20, 1, 10000, 'Visual check runs kept for each task in .devpilot/artifacts/visual-tests. Older runs are deleted; expected images, runs that a finding or the latest result names, and artifact files are always kept') }),
      ci: obj({
        infraRechecks: int(3, 0, 20, 'How many times a CI job that failed for an infrastructure reason is read again before it becomes a blocker. A permanent failure, or one that comes back on a later commit, is escalated at once'),
        recheckMinutes: int(10, 1, 1440, 'Minutes between two re-checks of an infrastructure failure'),
      }),
      reliability: obj({
        retries: int(1, 0, 5, 'Extra attempts for a check that failed for a transient reason. 0 turns retries off. A defect is never retried, and every attempt is kept'),
        retryOn: list(['environment', 'resource', 'external-service', 'runtime-limit'], { type: 'string', enum: ['environment', 'resource', 'external-service', 'runtime-limit'] }, 'Failure classes that are retried. Only transient classes are allowed'),
        retryDelaySeconds: int(2, 0, 300, 'Seconds between two attempts'),
        totalTimeoutSeconds: int(0, 0, 86400, 'The budget for everything one check may take: every attempt, the waits between them and stopping a process, measured on the monotonic clock. Attempts are cut to fit. 0: each attempt keeps the check\'s own time limit'),
        flakyThreshold: int(1, 0, 20, 'Changes of result between separate runs on the same content before a check is flaky. A pass on a retry alone never counts. 0 turns flaky detection off'),
        metrics: bool(true, 'Show performance metrics measured from the recorded state. They stay on this computer. Off hides them'),
      }),
      migrations: obj({
        verifyCommand: list([], { type: 'string', minLength: 1 }, 'Command that applies the migrations to a disposable development database and checks the result. DevPilot never connects to a database itself; without this command nothing is verified, and with it delivery waits for a passing run'),
        environment: oneOf('development', ['development', 'test', 'shared', 'staging', 'production'], 'The database verifyCommand runs against. Any other than development or test needs the user\'s typed approval for each run'),
        paths: list([], undefined, 'More files or folders (globs) that hold migrations, besides the places of the supported tools'),
        baseBranch: str('', 'The branch whose migrations count as history. Empty: the first delivery target, then main or master'),
        timeoutSeconds: int(600, 1, 7200, 'Time limit of verifyCommand'),
      }),
      policy: { ...policyDef, description: 'The project policy. It can make the organization policy stricter, never weaker. See docs/policies.md' },
    }),
  },
  profile: {
    title: 'DevPilot project profile',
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
    title: 'DevPilot implementation plan',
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
          screens: refs('S', 'Screens S-n of the approved UI design that this task builds'),
          components: refs('C', 'Components C-n of the approved UI design'),
          entities: refs('E', 'Entities E-n of the approved data model'),
          dtos: refs('D', 'Data transfer objects D-n of the approved data model'),
          endpoints: refs('API', 'Endpoints API-n of the approved API contract'),
          architecture: { type: 'array', items: { type: 'string', pattern: '^(?:AC|ADR)-\\d{1,5}$' }, description: 'Architecture components AC-n or decisions ADR-n' },
          feature: { type: 'boolean', description: 'A story that is one user-visible feature. It is complete only when every layer works' },
          layers: { type: 'array', items: { type: 'string', enum: ['ui', 'api', 'data', 'model', 'integration', 'service'] }, description: 'For a feature: the layers it spans. For a task: the layers it builds' },
          layer: { type: 'string', enum: ['ui', 'api', 'data', 'model', 'integration', 'service'], description: 'The layer a task of a feature builds' },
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
schemas.policy = { title: 'DevPilot policy: the organization policy file, and the "policy" section of the project configuration', ...policyDef };

const short = text(1500);
schemas['stage-result'] = {
  title: 'Result of a preparation stage',
  ...obj({
    ticket: text(60),
    status: { type: 'string', enum: ['completed', 'blocked', 'skipped'], description: 'skipped: only the UI/UX design and data model (database) stages, with the reason in summary' },
    summary: text(4000),
    interface: obj({ kind: { type: 'string', enum: ['ui', 'none'] }, reason: text(600) }, { required: ['kind'], description: 'Requirements stage: does the product have a user interface' }),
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
    findings: { type: 'array', items: obj({ id: { type: 'string', pattern: '^SF-\\d{1,6}$', description: 'Review stages: the ID of an open stage finding this one reports again' }, severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] }, category: { type: 'string', maxLength: 60, description: 'security for security and privacy points: they count as at least review.securityFloor and always block' }, title: text(300), expected: short, actual: short, correction: { type: 'string', maxLength: 2000 }, supersedes: { type: 'array', items: { type: 'string', pattern: '^SF-\\d{1,6}$' }, description: 'Open stage findings this one replaces' } }, { required: ['severity', 'title', 'expected', 'actual'] }) },
    resolved: { type: 'array', items: obj({ id: { type: 'string', pattern: '^SF-\\d{1,6}$' }, evidence: short }, { required: ['id'] }), description: 'Review stages: open stage findings that are corrected now, with the evidence' },
    blockers: { type: 'array', items: short },
  }, { required: ['ticket', 'status', 'summary'] }),
};

// Design files. Extra fields are allowed, so that designers can add notes. IDs and the fields the engine reads are checked.
const loose = (properties, required) => ({ type: 'object', properties, required });
schemas['ui-design'] = {
  title: 'UI/UX design: screens.json, components.json and tokens.json together',
  ...obj({
    screens: { type: 'array', minItems: 1, items: loose({ id: { type: 'string', pattern: '^S-\\d{1,5}$' }, title: text(200), route: { type: 'string', maxLength: 300 }, roles: strings(80), states: { type: 'array', minItems: 1, items: text(60), description: 'loading, empty, error, success and others' }, components: refs('C'), requirements: strings(60) }, ['id', 'title', 'states', 'components', 'requirements']) },
    components: { type: 'array', items: loose({ id: { type: 'string', pattern: '^C-\\d{1,5}$' }, name: text(120), variants: strings(80) }, ['id', 'name']) },
    tokens: { type: 'object' },
  }, { required: ['screens', 'components', 'tokens'] }),
};
// The deployment design: deployment/deployment.json. Configuration is named only: the check refuses values.
const names = { type: 'array', items: text(120) };
schemas.deployment = {
  title: 'Deployment design: deployment/deployment.json',
  ...obj({
    environments: { type: 'array', minItems: 1, maxItems: 40, items: loose({ name: text(120), purpose: text(600) }, ['name']) },
    topology: { type: 'array', minItems: 1, maxItems: 200, items: loose({ name: text(120), kind: text(80), environments: names, connectsTo: names }, ['name', 'kind']), description: 'The parts that run and what each connects to. Outside systems are named "external:<name>"' },
    configuration: { type: 'array', maxItems: 500, items: loose({ name: text(120), secret: { type: 'boolean' }, environments: names, purpose: text(600) }, ['name']), description: 'Settings by name only, never with values' },
    rollout: loose({ strategy: text(300), steps: { type: 'array', minItems: 1, items: text(600) } }, ['steps']),
    rollback: loose({ when: text(600), steps: { type: 'array', minItems: 1, items: text(600) } }, ['steps']),
  }, { required: ['environments', 'topology', 'configuration', 'rollout', 'rollback'] }),
};
const field = loose({ name: text(120), type: text(120), key: { type: 'string', maxLength: 40 }, required: { type: 'boolean' }, references: { type: 'string', pattern: '^E-\\d{1,5}$' } }, ['name', 'type']);
schemas.models = {
  title: 'Data model: models.json',
  ...obj({
    entities: { type: 'array', items: loose({ id: { type: 'string', pattern: '^E-\\d{1,5}$' }, name: text(120), fields: { type: 'array', minItems: 1, items: field }, relations: { type: 'array', items: loose({ to: { type: 'string', pattern: '^E-\\d{1,5}$' }, kind: text(40) }, ['to']) }, indexes: { type: 'array' }, constraints: { type: 'array' }, requirements: strings(60) }, ['id', 'name', 'fields']) },
    dtos: { type: 'array', items: loose({ id: { type: 'string', pattern: '^D-\\d{1,5}$' }, name: text(120), fields: { type: 'array', items: field }, entities: refs('E') }, ['id', 'name']) },
    enums: { type: 'array', items: loose({ name: text(120), values: strings(120) }, ['name', 'values']) },
    stateMachines: { type: 'array', items: loose({ entity: { type: 'string', pattern: '^E-\\d{1,5}$' }, states: strings(80), transitions: { type: 'array' } }, ['states']) },
    valueObjects: { type: 'array' },
    invariants: { type: 'array' },
  }, { required: ['entities', 'dtos'] }),
};

// The knowledge model in .devpilot/knowledge/model.json (src/lib/knowledge.mjs). A model that does not match is not used.
// Each path is listed once, with its hash and (for a file unchanged for a while) its size and time; facts name entries by position.
const evidence = obj({ path: text(700), sha256: { type: 'string', pattern: '^(?:[0-9a-f]{64}|missing|outside)$' }, stamp: { type: 'string', maxLength: 60, description: 'Modification time and size when hashed. A file that still has both is not hashed again' } }, { required: ['path', 'sha256'] });
schemas.knowledge = {
  title: 'DevPilot project knowledge model',
  ...obj({
    schema: { type: 'integer', const: 1 },
    version: { type: 'integer', minimum: 0, description: 'Raised each time a fact is added, removed or changed' },
    builtAt: { type: ['string', 'null'], maxLength: 40 },
    extractors: { type: 'object', additionalProperties: obj({ key: { type: 'string', maxLength: 64 }, ranAt: text(40), facts: { type: 'integer', minimum: 0 }, error: { type: 'string', maxLength: 300 } }, { required: ['key', 'ranAt', 'facts'] }) },
    evidence: { type: 'array', items: evidence, description: 'Every file or state record that a fact names, with its SHA-256 at that time' },
    facts: { type: 'object', additionalProperties: obj({
      id: text(800), kind: { type: 'string', enum: ['structure', 'stack', 'conventions', 'architecture', 'modules', 'components', 'models', 'schemas', 'contracts', 'tests', 'builds', 'decisions', 'project', 'auth', 'logic', 'libraries', 'deployment', 'debt', 'standards'] }, owner: text(40), subject: text(700),
      value: { description: 'What was found. Its form depends on the kind' },
      evidence: { type: 'array', items: { type: 'integer', minimum: 0 }, description: 'What the fact was derived from: positions in the evidence list. A test fact whose closure is "<evidence>" reads the files after its first two entries' },
      since: { type: 'integer', minimum: 1, description: 'The model version in which this value first appeared' }, derivedAt: text(40),
    }, { required: ['id', 'kind', 'owner', 'subject', 'value', 'evidence', 'since', 'derivedAt'] }) },
  }, { required: ['schema', 'version', 'builtAt', 'extractors', 'evidence', 'facts'] }),
};

// Workflow templates (src/lib/templates.mjs). The built-in ones are the fixed workflows; a project's own are in
// .devpilot/templates. A template names settings only through its fields: it cannot turn on delivery, team sharing or
// anything else that needs the user's authorization.
const enumList = (values, extra = {}) => ({ type: 'array', items: { type: 'string', enum: values }, uniqueItems: true, maxItems: values.length, ...extra });
schemas['workflow-template'] = {
  title: 'DevPilot workflow template',
  ...obj({
    version: { type: 'integer', const: 1, description: 'Version of the template format' },
    name: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' },
    revision: { type: 'string', minLength: 1, maxLength: 80, description: 'Your own label for this version of the template' },
    summary: text(500),
    extends: { type: 'string', enum: ['auto', 'quick-fix', 'feature', 'full', 'enterprise', 'team', 'audit'], description: 'The built-in workflow whose settings it starts from' },
    stages: enumList(['requirements', 'design', 'stack', 'architecture', 'data-model', 'plan', 'build', 'review', 'test', 'delivery'], { minItems: 1 }),
    artifacts: enumList(['requirements', 'ui-design', 'architecture', 'data-model', 'api-contract', 'plan', 'tests', 'report']),
    taskTypes: enumList(['builder', 'backend', 'frontend', 'database', 'integration', 'documentation']),
    roles: enumList(ROLES, { description: 'Approval roles this template expects the policy to name people for' }),
    reviews: obj({ cycles: { type: 'integer', minimum: 1, maximum: 10 } }),
    tests: obj({ deliveryScope: { type: 'string', enum: ['affected', 'all'] } }),
    gates: enumList(['requirements', 'design', 'architecture', 'scope', 'task', 'security', 'release', 'deployment'], { minItems: 1, description: 'Approvals the template asks for. scope is always one of them' }),
    delivery: obj({ draft: { type: 'boolean' } }),
    completion: enumList(['implemented', 'verified', 'committed', 'delivered', 'merged', 'deployed'], { minItems: 1, description: 'The states a task must reach to count as complete' }),
  }, { required: ['version', 'name', 'summary', 'extends', 'stages', 'gates', 'completion'] }),
};

// Extension manifests (src/lib/extensions.mjs) in .devpilot/extensions/<id>/extension.json. No network and no credentials.
schemas.extension = {
  title: 'DevPilot extension manifest',
  ...obj({
    manifest: { type: 'integer', const: 1, description: 'Version of the manifest format' },
    id: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,39}$' },
    name: text(120),
    version: { type: 'string', pattern: '^\\d{1,4}\\.\\d{1,4}\\.\\d{1,6}$' },
    description: { type: 'string', maxLength: 1000 },
    kind: { type: 'string', enum: ['generator', 'review-tool', 'test-tool', 'security-tool', 'git-provider', 'deployment-adapter', 'skill', 'agent', 'template'] },
    devpilot: { type: 'string', pattern: '^>=\\d{1,3}\\.\\d{1,3}(?:\\.\\d{1,4})?$', description: 'The oldest DevPilot version it works with, such as ">=0.2"' },
    capabilities: { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true, items: text(120) },
    permissions: obj({
      read: { type: 'array', maxItems: 50, items: text(200), description: 'Patterns of project files it reads' },
      write: { type: 'array', maxItems: 50, items: text(200), description: 'Patterns of project files it may change. A change elsewhere disables it' },
      network: { type: 'boolean', const: false, description: 'Always false: extensions get no network access from DevPilot' },
      credentials: { type: 'boolean', const: false, description: 'Always false: no tokens or secrets are passed to an extension' },
      state: { type: 'string', enum: ['none', 'read'], description: 'read: it may read DevPilot\'s summary from "devpilot status --json". It never writes the state' },
    }, { required: ['write', 'network', 'credentials', 'state'] }),
    inputs: { type: 'array', maxItems: 30, items: obj({ name: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' }, description: { type: 'string', maxLength: 300 }, required: { type: 'boolean' } }, { required: ['name'] }) },
    outputs: { type: 'array', maxItems: 30, items: obj({ name: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' }, description: { type: 'string', maxLength: 300 }, path: text(200) }, { required: ['name'] }) },
    entry: obj({ command, file: text(300) }, { description: 'command: what "devpilot extension run" starts. file: a skill, agent or template file of the extension' }),
    lifecycle: obj({ install: command, enable: command, disable: command, remove: command }, { description: 'Commands run at these steps, only while the manifest is approved, with the same permissions' }),
    config: { type: 'object', description: 'A JSON Schema of its own settings' },
  }, { required: ['manifest', 'id', 'name', 'version', 'kind', 'capabilities', 'permissions', 'inputs', 'outputs'] }),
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
