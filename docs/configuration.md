# Settings

Settings are in `.devpilot/config.json`. Change them with `/devpilot:configure`, or with `devpilot config set <key> <value>`. Only differences from the defaults are stored. `devpilot config --effective` shows all values.

Settings marked * are part of what you approve. Changing one asks for a new approval.

| Setting | Default | Meaning |
|---|---|---|
| `mode` * | `autonomous` | `advisory` plans only. `autonomous` carries out the approved scope. `strict` asks before each task |
| `workflow` * | `auto` | `quick-fix`, `feature`, `full`, `enterprise`, `team`, `audit` or `recovery`. Each is a name for settings in this table, never a way around reviews, tests or approvals. Set it with `devpilot mode set <name>`. See [Workflows and models](modes-and-models.md). In development |
| `concurrency.maxWorkers` * | 4 | Agents at the same time, all kinds together (1 to 200) |
| `concurrency.reviewers` | 2 | Reviewers at the same time |
| `concurrency.testRunners` | `auto` | Checks run at the same time, in all processes of the project together, and tasks tested at once. `auto`: half the processors, at most 4, and no more than one for each free gigabyte of memory when a check starts; builds, end-to-end, performance, visual and other checks, and tests that are not a single file, then run alone, and a check waiting to run alone is not passed over. With `auto`, a check that fails while another check ran beside it, with a conflict between processes over a port, a file or a database, resource exhaustion or a time limit, runs once more alone, unless `reliability.retries` is 0, and that run decides. A number: that many, every check beside others, as before (`concurrency.resources` keeps checks that share a resource apart in both cases) |
| `concurrency.externalWorkers` | 0 | Agents you run elsewhere. They reduce the number here |
| `concurrency.resources` | | How many tasks may use a shared resource, for example `{"database": 1}` |
| `workspace.strategy` | `shared` | `shared`: tasks use the project folder, and file ownership keeps parallel tasks apart. `worktree`: each task gets its own working copy, only after your typed approval of task worktrees. See [branches and parallel work](branches-and-workers.md) |
| `branch.protected` * | | Branches protected besides `main`, `master` and `develop`: names or patterns such as `release/*`. Committing or pushing on a protected branch needs your typed approval. Adding or removing an entry asks for the scope again |
| `branch.allowWorktrees` | `false` | Set by DevPilot when your typed approval of task worktrees is recorded. `false` stops new task worktrees |
| `workspace.link` | `node_modules` | Ignored folders that working copies share. The project's own packages inside them lead to the working copy, so tests use the task's code |
| `review.minReviews` * | 1 | Independent reviews every task needs at least. A clean review on the current content, with no blocking finding open, the acceptance criteria met and the checks passed, verifies the task; more reviews happen only for findings, corrections or relevant changes. With 1 or 2, each specialist a task needs adds a review: the security reviewer for a high-risk task or a change to a sensitive area (`review.expandOn`), the performance reviewer for a task about speed, the visual reviewer for a task that builds approved screens. A specialist reviews again when a finding it reported was corrected, or when a later change touches its area (sensitive files for security, interface files for the visual reviewer); a correction elsewhere does not call it again. Accessibility reviews come only with 3 or more |
| `review.maxRounds` * | 8 | Review rounds after which a task that still has findings, or still needs another review, is escalated with a blocker. A limit, not a target |
| `review.cycles`, `review.extraCycles` | | Older names: read as `minReviews` and as `maxRounds` minus `minReviews` when the newer ones are not set |
| `review.earlyExit` * | off | Stop after the first clean review |
| `review.blocking` * | critical, high, medium | Findings that must be fixed |
| `review.attemptsPerFinding` * | 3 | After that you are asked |
| `review.securityFloor` * | medium (when not set) | Planning-stage reviews: a security finding counts as at least this severity and blocks until it is resolved or you accept it with a typed approval. See [review findings of the planning stages](commands.md#review-findings-of-the-planning-stages) |
| `review.maxRoundsPerStage` * | 3 (when not set) | Planning-stage reviews: rounds a review may use since its last round that requested no changes, or your guidance, counted across replans. Then a person decides |
| `review.expandOn` * | auth, security, permissions, crypto, migrations, schemas, contracts and shared code | A change in these files widens the next review and runs every check. Tests and documents do not count |
| `tests.discover` * | found in the project | File-based tests: a pattern and a command with `{file}` |
| `tests.units` * | found in the project | Other checks, such as lint and build |
| `tests.mappings` * | | Extra knowledge: these paths affect these checks. A test or type check that runs only known test runners and covers the whole project does not depend on documentation that nothing in the project mentions (see limitations); map it here (or, for a check in `tests.units`, add `docs/**` to its `inputs` next to `**`; inputs replace the default `**`, so never give `docs/**` alone) when the check reads it by a name that is built only while it runs |
| `tests.deliveryScope` * | `all` | Checks before a pull request: with `all` every check must hold for exactly the delivered content, with `affected` only what the change touches. Without pull requests, with `all` every check must hold once on the committed branch when the work is quiet |
| `tests.deliveryEvidence` * | `content` | Results that count for `tests.deliveryScope` `all`. `content`: a passing result of the same check, for the same content of every file the analysis found for it and the same environment, made in a check copy, at the first attempt, by a check with no flaky record, or a passing result for exactly the delivered content. So only checks whose dependencies changed run again. A check whose dependencies are uncertain depends on every file. A file the analysis cannot see is not part of this (see limitations). `tree`: only results for exactly the delivered content of the whole project, so every check runs again for each new delivered content |
| `commits.auto` * | on | Commit verified tasks. Off: each verified task asks first |
| `commits.trailer` * | | A line to add to every commit message. Lines of the form `Name: value` join the trailers, other text goes above them |
| `delivery.*` * | off | See below |
| `models` | | Model by agent, for example `{"code-reviewer": "opus"}`. A model named for an agent or role always wins |
| `models.policy` | `manual` | `manual` requests only the models named for a role, as before. `auto` requests a tier from the risk of the work. In development |
| `models.light`, `models.standard`, `models.strong` | `haiku`, `sonnet`, `opus` | The Claude Code model alias requested for each tier in `auto`. The model is a request to Claude Code, see [Workflows and models](modes-and-models.md) |
| `capabilities.enabled` * | on | Make skills, agents and scripts for repeated work |
| `capabilities.threshold` * | 2 | Repetitions before that happens |
| `design.lifecycle` | `sequential` | `sequential`: one design stage at a time. `dependencies`: the database, the domain and models, the API and the deployment get their own stages, and stages that do not depend on each other run at the same time. Read when the stages are set up; a change after planning began takes effect only for a new plan. See [stages by their dependencies](design-studio.md#stages-by-their-dependencies). In development |
| `design.checks` | `report` | `report`: missing PRD sections and missing design-system and prototype content go to the review stage. `enforce`: they send the work back to its agent. See [static content checks](design-studio.md#static-content-checks). In development |
| `team.*` | off | See below |
| `blockers.staleHours` | 24 | An open blocker nobody touched for this long is shown as stale |
| `dashboard.port` | 4680 | Another free port is used when it is taken |
| `identity.termsFile` | | A file outside the repository with names that must never be committed |
| `policy` | | The project policy, with `"version": 1`. It can make the organization policy (`DEVPILOT_ORG_POLICY`) stricter, never weaker. See [Policies and the security gate](policies.md). In development |
| `readiness.deployedCommand`, `readiness.verifyCommand` | | Commands, as lists of words, that show which commit is deployed and whether the deployment works. Without them, "deployed" and "deployment verified" are never reached. See [CI/CD and deployment readiness](ci-cd-and-readiness.md) |
| `readiness.timeoutSeconds` | 600 | Time limit of those two commands |
| `retention.visualRuns` | 20 | Visual check runs kept for each task. Expected images, runs a finding or the latest result names, and artifact files are never deleted |
| `ci.infraRechecks` | 3 | How often a CI job that failed for an infrastructure reason is read again before it becomes a blocker |
| `ci.recheckMinutes` | 10 | Minutes between two such re-checks |
| `reliability.retries` | 1 | Extra attempts for a check that failed for a transient reason (0 to 5). A defect is never retried. See [Test reliability](test-reliability.md). In development |
| `reliability.retryOn` | environment, resource, external-service, runtime-limit | The failure classes that are retried. Only these four are accepted |
| `reliability.retryDelaySeconds` | 2 | Seconds between two attempts |
| `reliability.totalTimeoutSeconds` | 0 | The budget for everything one check may take: every attempt, the waits and stopping a process, on the monotonic clock. Attempts are cut to fit and the record says when the budget ended the run. 0: each attempt has the check's own time limit |
| `reliability.flakyThreshold` | 1 | Changes of result between separate runs on the same content before a check is flaky (0 to 20). A pass on a retry alone never counts. 0 turns flaky detection off |
| `reliability.metrics` | on | Performance figures measured from the recorded state, shown in the report. They stay on this computer |
| `migrations.verifyCommand` | | Command, as a list of words, that applies the migrations to a disposable development database and checks them. Once set, delivery needs a passing run for every changed migration. See [database migrations](migrations.md) |
| `migrations.environment` | development | The database that command runs against. Any but development or test needs your typed approval of each run |
| `migrations.paths` | | More places with migration files (globs) |
| `migrations.baseBranch` | | The branch whose migrations count as history. Empty: the first delivery target, then main or master |
| `migrations.timeoutSeconds` | 600 | Time limit of the verification command |

## Pull requests

```json
{
  "delivery": {
    "provider": "github",
    "authorized": true,
    "github": { "repository": "owner/name" },
    "routes": [{ "id": "main", "target": "main" }],
    "maxCommitsPerPr": 10
  }
}
```

For Azure DevOps use `"provider": "azure-devops"` and `"azure": { "organization": "...", "project": "...", "repository": "..." }`.

Credentials are never stored. GitHub uses `GITHUB_TOKEN`, `GH_TOKEN` or the `gh` program. For GitHub Enterprise Server, set `GH_HOST` to the server's name, then `GH_ENTERPRISE_TOKEN` or one of the others is used. Azure DevOps uses `AZURE_DEVOPS_EXT_PAT`, `SYSTEM_ACCESSTOKEN` or the `az` program. Test the access with `/devpilot:delivery check`.

Pull requests come from the checked-out branch. DevPilot creates no branch for them, never pushes to a route's target and pushes a protected branch only after your typed approval; when the checked-out branch is the target, delivery waits for you to check out a branch of your own. See [branches and parallel work](branches-and-workers.md).

There is at most one open pull request for each route, and it does not change while people review it. Later commits wait for the next one, which is created when the first is merged. With several routes, `"waitsFor": ["dev"]` makes one wait for another, for example development before test.

## Several developers

```json
{ "team": { "enabled": true, "developer": "ann", "sharedLimit": 12, "skills": ["web"] } }
```

Each developer needs the same plan and a different name. Task claims and worker counts are shared through the branch `devpilot/coordination`. It contains task IDs, the chosen names, workstream names, counts and times, nothing else.

`skills` lists the workstreams of the plan that a developer takes. A task of a workstream that another active developer names, and you do not, is left to them; your own workstreams come first. An empty list takes any task. `sharedLimit` caps the workers of everybody together.

`devpilot team handoff T7 ben` offers a task that has not started here to ben. Only ben takes it, before his other work, and the offer ends once he holds it. A task that needs another developer's finished task waits until that commit is part of your branch.

`"share": ["blockers", "approvals", "delivery"]` (in development) also shares your open blockers, your approvals and your pull requests in the same file, with the same atomic update. Blocker and approval titles are redacted and shortened, at most 50 of each are shared, and an approval is shared with your developer name, never an e-mail address. Without `share`, only claims are shared, as before. `devpilot team` shows what the others share. How a shared approval counts is described in [policies](policies.md#approval-roles).

## Format version and migration

`schema` is the version of the file's format, now 3. A file of an older format is read as the current one, step by step, without changing it. `devpilot config migrate` shows what would change; `devpilot config migrate --write` saves it and records the migration in the journal. A file of a newer format is refused with a message to update DevPilot. Every change is validated before it is used or saved: a configuration with a problem is refused and names the setting. A setting that is not in the file gets its default, and the defaults are the safe values (delivery, team sharing and early exit off, one independent review). Version 1 files are valid version 2 files; the new number only keeps an older DevPilot from reading a file with settings it does not know. Version 3 adds `review.minReviews` and `review.maxRounds`: a file of an older format keeps the reviews its project had, because its review cycles (five when not set) become its minimum and its rounds before an escalation stay. Lowering the minimum changes the policy, so the scope is asked again and needs your typed approval. Release 0.2.3 reads only format 1, so it refuses a file that `devpilot init` of this version wrote or that `config migrate --write` saved; see [going back](updating.md#go-back).
