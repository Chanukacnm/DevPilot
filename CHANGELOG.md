# Changes

## Unreleased

### Added (in development: covered by automated tests, with hosts faked; not yet seen in a real session)

- **Knowledge model** (`devpilot knowledge`, `devpilot knowledge refresh`): facts about the project, each with the files it came from and their SHA-256. A fact whose files changed is shown as stale. See `docs/dependency-graph.md`.
- **Dependency graph and impact:** links between requirements, designs, plan tasks, files and tests, taken from the IDs written in documents and plans; shown in the dashboard.
- **Policies** (`docs/policies.md`): an organization policy file, which DevPilot only reads, and a project policy section. A project setting weaker than the organization policy is refused. Changing the policy and accepting a security risk count only when typed.
- **Security gate:** dependency, licence and secret scans checked against the policy before delivery, also when a delivery is resumed.
- **CI/CD** (`devpilot ci generate`, `docs/ci-cd-and-readiness.md`): GitHub Actions and Azure Pipelines files with read-only permissions and no deployment step. An existing pipeline is never changed. A generated pipeline is a proposal until the project's own CI has run it. CI failures of a delivered pull request become blockers.
- **Design-first workflow and Design Studio** (`docs/design-studio.md`): requirements, an interactive prototype, architecture, data and API designs as versioned artifacts with typed approval gates, read-only previews in the dashboard, and checks of built screens against the approved prototype. New setups design first; `devpilot init --no-design` turns it off.
- **VS Code extension** (`extensions/vscode`, `docs/vscode-extension.md`): the VSIX builds and installs into an isolated profile. The tests that need a VS Code window, and screenshots, have not run yet. Not published.
- **Dependency audits** (`devpilot sbom`, `devpilot licenses`, `devpilot audit-deps`, `docs/security-scanning.md`): a CycloneDX 1.5 or SPDX 2.3 bill of materials, a licence check and a known-vulnerability audit with the project's own tools.
- **Audit trail** (`devpilot audit verify`, `devpilot audit export`, `docs/audit-trail.md`): checks the hash chain of the journal and exports a redacted trail. Tamper-evident, not tamper-proof.
- **Workflows and model choice** (`devpilot mode`, `docs/modes-and-models.md`): named workflows from quick fix to enterprise, and a model chosen by tier when `models.policy` is `auto`.
- **Deployment readiness** (`devpilot readiness`, `devpilot contract`): a report of approvals, tests, CI results and open blockers, and a check of API routes against the approved contract. DevPilot never deploys; a deployment is authorized only by a typed approval.
- **Test reliability** (`docs/test-reliability.md`): every failed check gets a failure class. A check that fails for a transient reason (environment, resource, external service, time limit) is run again, by default once after 2 seconds (`reliability.retries`, `reliability.retryDelaySeconds`), and every attempt is kept. A permanent cause (a missing program, a refused permission, a host name that does not resolve) is never retried, and the evidence says so. An optional budget covers all attempts (`reliability.totalTimeoutSeconds`, off by default). A check is `FLAKY` when separate runs on the same content disagree, and a flaky check never counts as passing; `reliability.flakyThreshold: 0` turns this off. The report shows measured metrics, and the readiness report has five verification levels.
- **Migration governance** (`devpilot migrations`, `docs/migrations.md`): destructive migrations and changes to migration history hold delivery until you type the approval. An optional `migrations.verifyCommand` is required for delivery once it is set. A run outside development or test needs a typed approval for each run.
- **Development environment proposal** (`devpilot env [--write]`, `docs/dev-environment.md`): a dry run by default. `--write` only creates missing files, and nothing is started.
- **Code, container, configuration and authentication scans** (`devpilot security scan --only sast,iac,config,auth,tools` or `--all`, `devpilot security assign`): built-in pattern rules, and optional semgrep, trivy, checkov and gitleaks when they are installed. Those four tools are tested only with hand-written reports; none of them has been run by DevPilot's tests. Every finding has an owner. When the policy requires a scan, its blocking findings get a `SEC-FIX` task, and a finding closes only after an independent re-review by the security reviewer and a regression test. A finding whose line was edited continues under its new ID with its owner and fix task; a risk accepted for the earlier line has to be accepted again. The policy can limit risk acceptance by severity. Review packets list pattern hits in the added lines.
- **Knowledge:** project classification at setup; a refresh at session start (about 1 second, continued at the next one when the project is large; `.devpilot/knowledge/seen.json` keeps what was already checked) and before planning stages; the graph used for scheduling, test selection and review scope; a bounded context package in every task packet; `devpilot impact <requirement>` for an impact assessment.
- **Contracts across layers** (`devpilot contract [routes|calls|models|breaking|features] [--against file] [--ask]`, `docs/contracts.md`): data model drift, the code's API calls, breaking API changes (approved only by a typed approval bound to both versions), and full-stack features with their layers (plan field `layer`, layer `service`).
- **Design by dependencies** (`design.lifecycle: dependencies`, off by default): content checks (`design.checks`), version dependencies with stale notes, and a deployment design artifact.
- **Views:** new dashboard cards and VS Code sections (Approvals, Implementation Plan, Testing, Dependency Graph and Impact, Security Findings, Team, Policies, Deployment Readiness), change summaries for each design version, design review findings, and Mermaid diagrams drawn by a small built-in renderer. None of the VS Code sections has been seen in a real VS Code window yet.
- **Enterprise:** approval roles and separation of duties; policy rules for coding standards, architecture boundaries, branch and commit names, deployment environments and approvers, agent tools and fixture names; workflow templates (`devpilot template`); local extensions (`devpilot extension`), disabled until you type the approval of their hash and disabled again when they change; sharing blockers, approvals and pull requests with the team (`team.share`, off by default); configuration format 2 (`devpilot config migrate [--write]`).

### Fixed

- **Coordinator lease:** the dashboard, which runs for a long time, kept a process's start time for as long as it ran. When that process ended and its number went to a new program, the new program could be taken for it. A start time read for another process is now read again after 5 seconds; the process's own start time is kept.
- Reading a JSON settings file with comments took seconds when the file had many blank lines; it now takes time in proportion to the file.
- **Node.js 20:** the tests of every generated skill or agent failed in the sandbox, so no capability could become active. Node replaces `process.chdir` when `node:test` loads, and the sandbox guard had already closed it. The guard now loads that module first; `chdir` stays refused.
- **CI:** the release workflow checks also pass on Windows checkouts with CRLF line ends; text files are checked out with LF on every system (`.gitattributes`).
- **Release workflow:** a release is made only for a commit whose Test workflow passed on main, and the built, tested and tagged commit must be the same. An already published release is never changed; the package contents are checked against the manifests.
- **Coordinator lease:** a session that goes on in a new process with the number of its crashed one keeps the project, and a new session whose process got a crashed coordinator's number no longer continues that session. Background processes renew the lease without writing back the process they were started from. macOS start times are read in every system language. The test that failed on macOS no longer depends on start times finer than whole seconds.
- **Test workflow:** pull requests are tested once (no second run for the push to their branch); runs on main are never cancelled.

### Changed

- Public name **DevPilot**, described as AI-Powered Full-Stack Software Engineering Orchestration. The plugin listing shows DevPilot; the plugin ID `devpilot`, the marketplace name and all commands are unchanged. Some of the plugin's own messages still say DevPilot Flow.
- New README, `ROADMAP.md` and brand guide, with the status of every capability: available, experimental, in development or planned.
- `docs/configuration.md`: `concurrency.maxWorkers` goes up to 200, as the settings schema says.
- **Retries.** A check that fails for a transient reason is retried once after 2 seconds. A check stopped by its time limit counts as transient, so with `reliability.totalTimeoutSeconds` at its default of 0 a hanging check can now take about twice its `timeoutSeconds` before it fails. `reliability.retries: 0` restores the earlier behaviour, and `reliability.totalTimeoutSeconds` caps all attempts.
- **Flaky checks.** A check that gave different results on unchanged content is `FLAKY` and no longer counts as passing: its task gets a finding, and the "checks" release condition stays open. A change to the check's files clears the mark. Results recorded by earlier versions, and runs cut short by the total time budget, are not counted as evidence.
- **New delivery holds:** a destructive migration or a changed migration history, and an unapproved breaking change to the approved API contract. Both also apply to resumed deliveries and to extended pull requests.
- **New typed-only approvals:** migration, breaking API change and extension. With approval roles, an approval may need several people and stays pending until it is complete.
- **`devpilot security scan`** without `--only` runs the dependency, licence and secret scans as before, plus the scans the policy requires (`policy.security.scans`); `--all` runs all eight. Findings of the new scans hold delivery, and add fix tasks to the plan, only when the policy requires that scan.
- **`devpilot contract`** with no word runs all five checks; `devpilot contract routes` is the earlier check. It exits 1 on any drift, including a feature layer without a task, and 3 when a part that applies was not checked.
- **`devpilot impact <requirement ID>`** records its assessment in the journal. Other IDs and files answer as before; a word that is not a requirement is named, and nothing is assessed.
- **Command line:** a flag that needs a value (`--only`, `--against`, `--base`), given without one, and a word a command does not take (such as `devpilot env extra`), print the command's syntax and exit 2.
- **`devpilot readiness show`** groups the states under five level headings. "Locally implemented" waits for every layer a feature names, and "Release prepared" waits for the approval of a breaking API change.
- **Agent packets.** Task packets gain "Rules that always apply" and "Project context" (up to 12 KB). A review is widened when the graph cannot map the change. Tasks that name the same design element run one after the other.
- **Agent tools.** The PreToolUse hook now also checks WebFetch and WebSearch: an agent of DevPilot whose policy (`agents.tools`) or specialization leaves them out is refused. The planning and design stage agents follow the policy's `stage` list.
- **Session start.** The session-start hook refreshes the knowledge model within about one second.
- **Extensions hold DevPilot's state while they run.** An extension runs with your user's permissions. DevPilot keeps its state locked for the whole run, compares it afterwards, and on any change to it disables the extension, withdraws its approval, records the violation and puts its own records back. DevPilot cannot stop an extension during its run. Other DevPilot work waits until the run ends; an approval typed in that time is held back with a message and has to be typed again. Extension commands must run a file inside the extension's folder: inline code (`node -e`, `sh -c`, `python -m`), package scripts and other programs are refused.
- **Naming patterns of a policy** run with a time limit: a pattern that takes too long is a policy violation that names it, so the check fails closed. Names longer than 200 characters are reported instead of being checked in part.
- **SQL down markers** (goose, dbmate, sql-migrate) separate the way back only when the project already used that runner before the change, shown by a dependency, a compose image, a sql-migrate configuration or a Makefile recipe; a mention in a comment or text does not count.
- **Configuration format 2.** New setups write `"schema": 2`. Format 1 files are read as they are and are rewritten only by `devpilot config migrate --write`. Release 0.2.3 refuses a format 2 file ("schema: must be 1"), so a project set up or migrated by this version cannot go back to 0.2.3 without restoring its earlier settings file (see `docs/updating.md`). Scope approvals given before the update stay valid, and earlier states and evidence load unchanged.

## 0.2.3

From the fourth audit of the requirements and three reviews of its correction:

- Starting another Claude Code session is found by two checks, and either is enough: Claude Code's name with a session flag in the same part of the command (as before, with `--bg` added and flags read more exactly) or text piped into Claude Code (as before), and every run of Claude Code as a program, through paths, runners, prefixes, `Start-Process` with any parameters, `start`, `eval`, `iex`, script blocks, `$( )` and what it prints, `ssh`, `find -exec`, `git rebase -x`, `git bisect run`, shells, and text piped or given into a shell. The text check reads here-documents too, so a here-document that mentions `claude -p` is refused. A run counts unless its first argument is a subcommand that starts no session, such as `--version`, `doctor`, `mcp` or `plugin`. 0.2.2 missed several of these forms, among them `Start-Process claude -WindowStyle Hidden "..."`, `echo x | claude "..."` and `claude < file`.
- Commands that name Claude Code only as an argument are no longer refused: `find . -name claude -print`, `Get-ChildItem claude -Recurse`, `Select-String -Pattern claude -CaseSensitive`, `Start-Process claude -ArgumentList "--version"`, `command -v claude`, and here-document text such as a commit message that names Claude.
- `claude attach`, `respawn`, `stop`, `rm`, `purge`, `agents` and `logs`, `claude plugin eval`, and `claude config`, which is not a subcommand of current Claude Code and so would start a session, are refused while DevPilot Flow runs.
- Backticks and `$( )` count as commands only where a shell runs them: not in single quotes, when escaped, or in here-documents written as `<<'EOF'`. A commit message or pull request text written that way may contain `` `claude` ``.
- The check takes time in proportion to the command, well under a second up to 256 KB. A command that names Claude Code is refused when it is longer than 256 KB or than 1 MB with its variables filled in, or past the check's limits of nesting, work or time. Here-documents start after the line on which their command ends, and a `<<` in arithmetic is not taken for one.

## 0.2.2

From the third audit of the requirements:

- A commit made on the branch outside DevPilot Flow, and a branch whose history was changed outside it (delivery is then on hold), are told to you as notices. Before, they were only told when delivery was turned on.
- Starting another Claude Code session is also recognized with combined short flags (`claude -pc`) and with input piped into `claude` without a subcommand. (`Start-Process` was only recognized when its parameters happened to contain the letters of a session flag; corrected in 0.2.3.)

## 0.2.1

Corrections from the second audit of the requirements:

- A high finding of a review about security, or of the security reviewer, is told at once, whatever its title says. Reviewers are asked for a category for each finding.
- Coordinator lease: the start time of the Claude Code process is kept with the lease, also when the session goes on in a new process. When a crashed session's process number goes to another program, the lease is no longer held, and another session can take over without being told to. The background process keeps its start time the same way.
- Starting another Claude Code session is refused wherever it appears in a command: inside `sh -c`, `cmd /c` or PowerShell (also encoded), after `env`, `timeout`, `xargs` or a variable, through `npx`, a path, the Windows launchers `claude.cmd` and `claude.ps1` or its `cli.js`, and with split quotes.
- Tasks that use each other: when one of them is refused at its commit before the others, the others of the group wait for it, also in later passes. They are still committed one right after the other, not as one commit, so a task refused after its partner was committed leaves the partner committed alone until it is corrected (see docs/limitations.md).
- Hybrid projects: the stack and architecture stages keep every layer that exists and design only the missing ones.
- Azure DevOps: the author's own vote on a pull request no longer counts as an approval.
- `docs/updating.md`: going back also works with `claude plugin update`, as seen with Claude Code 2.1.351. `docs/verification-status.md` says which capabilities were seen in a native run, including a generated skill and agent found by a new session.
- `/devpilot:prototype` is listed with the chat commands. The README names the Claude Code versions it was tested with.
- Demo F checks that a status was taken while several agents worked.
- `/devpilot:init` sets a project up without starting it. The session is no longer asked to go on after it (seen in a native run of 0.2.1, where the session was pushed four times and recorded a needless blocker). The first `devpilot next`, which `/devpilot:start` and `/devpilot:execute` run, starts the work.
- Test results: the totals are read from the runner's last summary, so a test that prints a line of the same form earlier no longer changes the counts. Values of environment variables whose names mark them as secrets (whole name parts such as TOKEN, SECRET, PASSWORD, PAT or API_KEY; not PATH or PWD) are taken out of a check's output before it is kept.
- The blocker analyst first asks whether a blocker really stops the building and whether the work waits for a question nobody asked. Neither the analyst nor the blockers skill asks for a password, token or key in the chat.

## 0.2.0

Corrections and additions from the final acceptance audit:

- Shell guard: quotes split inside a word, escapes, `$'…'`, variables set in the same command, `cmd /c`, `sh -c`, `powershell -Command` and `-EncodedCommand`, short 8.3 names and trailing dots are followed. `git clean -x` is refused. Starting another Claude Code session with `-p`, `--resume` or `--continue` is refused while the plugin is active. An agent cannot change `.devpilot/config.json`.
- Approvals: only the session that coordinates the project can answer them.
- Generated agents are held to the tools their AGENT.md names. Managed settings folders of the system are read for the activation check.
- Secrets: PGP private keys, Slack webhooks, SAS signatures, passwords in connection strings, `Authorization: Basic` and tokens in YAML blocks are found.
- Tasks that use each other are committed together or not at all: one waits while the other is not verified.
- The branch check also compares the output of checks that name no tests, such as a linter.
- In the shared folder, a commit refused by a hook of the project leaves what you had staged as it was. A shell command of one agent no longer takes files another running agent edited or its task names, an edit's path is the name on disk, and very large files are compared by size and time.
- A fixer that reports that it is blocked raises a blocker with its reason; the finding is not taken as disputed.
- A task about speed or concurrency gets the performance reviewer in its concurrency review.
- Sensitive areas by default also include `authz` and `openapi/` folders. `SECURITY.md` is part of the package.
- Later phases: a plan can give a task `live-integration`, `uat` and `release` gates besides `qa` and `production`. They never hold back the work; `uat` and `release` are cleared only by your approval. `devpilot show` lists every phase of a task in order.
- `docs/commands.md` says where the commands that have no chat command of their own are.
- Teams: `team.skills` names the workstreams a developer takes, and `devpilot team handoff T7 ben` offers a task to one developer.
- Demonstrations: demo D waits for the approval of pull request 1, demo E shows the four operating modes, and the new demo F shows a blocker, a decision, pause and resume, status, the dashboard and the final report.
- Findings: a later review can replace a finding with a new one (`supersedes`). The old one becomes superseded, names its replacement and is no longer counted as open; the metrics and the report count it separately.
- Blockers: each one names its risks and who has to act (user, coordinator, a named agent role or an outside party). One that nobody touched for `blockers.staleHours` is shown as stale in `devpilot blockers`, the status and the report, and you are told. `devpilot blocker analyse` records an analysis and changes nothing else.
- Decisions: each one names its risks, what each option leads to and who may decide, keeps a reference to the typed answer, and shows the state of every task it affects.
- Evidence: each test result names the acceptance criteria and the findings it was for.
- Status and dashboard show the objective, the last checkpoint with its reason, tasks being fixed and being tested, verified commits, invalidated test evidence and pending regression checks.
- Release readiness is reported apart from progress, as five conditions: tasks verified, open blockers, failing checks, open high or critical findings and delivery.
- How every figure is counted is described in [docs/progress.md](docs/progress.md).
- What the work waits for is kept as wake-up records in the state, with what is awaited, since when and what ends it. The engine updates them as it runs, the status and the briefing at a session start show them, and a restart reads them back. State saved by an earlier version loads unchanged.
- The final report names tasks that still wait for a later phase.
- The packed package.json names only the demo script, because tests and repository checks are not in the package.
- State lock: a lock left by a process that ended is taken over by one waiting process at a time, and a lock that a living process holds is never removed, so no change is lost and the journal stays whole.
- `doctor --restore-snapshot` refuses while the journal is whole and says there is nothing to restore.
- Background process: it counts as running while its process exists, even when a long Git call holds up its heartbeat, and one that was replaced ends itself.
- Coordinator lease: a session whose Claude Code process runs, or whose agents are working, keeps the lease; another session takes over only when you choose it.
- Planning stages respect the worker limit, external workers and the team's share included.

## 0.1.0

First version: planning from an idea or existing code, one approval, parallel agents in separate working copies, five-cycle reviews, change-aware tests, verified commits, pull requests for GitHub and Azure DevOps, continuation without prompts, recovery, own skills and agents, team coordination and a local dashboard.

Corrections from the first independent review:

- Tests: file names put together from parts, templates and patterns, runner settings, setup files, nested lock files and the project's own packages now count. Imports in strings do not. A result for content that changed during the run is discarded. Names such as `[id]` run the right file with `node --test`. Checks that ran nothing are not counted as passed. A process left behind no longer holds the run.
- Commits: exactly the reviewed content, also after commit hooks, with many files and when a file becomes a folder. Ignored files the change needs become findings. With the shared strategy, your uncommitted changes are kept out.
- Delivery: returned work holds back what depends on it, commits from before the start are asked about, tags are never pushed, an extended pull request is checked first, and the safety scans see every added line.
- State: a lock held by a running process is never taken away; a shortened journal stops changes; `doctor --restore-snapshot`.
- Approvals: scheduled prompts and messages from other sessions cannot approve; in VS Code only the typed part counts.
- Notices on the desktop and in chat, project profiles, a prototype step, and generated scripts in a restricted process.

Corrections from the second independent review:

- Tests: commands in strings, folder names kept in constants and runner settings in JSON, YAML and `package.json` count. A Python package of the same name as a project module no longer makes everything uncertain. Without pull requests every check runs once on the committed branch. Runs in the shared folder are not reused for delivery.
- Commits: in the shared folder a file joins a task only when its agent names it. New files the change imports but leaves out become findings. A commit by you counts for a task only when it is exactly the reviewed change.
- Delivery: an extension of a pull request that stopped after its push goes on with the commits already pushed.
- Agents: an agent whose start was not reported is matched at its first step; when the hook fails, an agent of the plugin waits. A cleared conversation in the same process keeps its agents.
- Approvals: the scope is approved by typing only. More spellings of hook calls and state changes are refused, and the documents say what this check cannot stop.
- Secrets: personal access tokens kept under a name with PAT or TOKEN are found.
- State saved by an earlier version is taken over once when Git does not carry it; `doctor` reports state from another copy.
- Generated scripts do not run while the project holds a link that leads outside it.

Requirements completed after the second review:

- Tests: a change in a sensitive area (`review.expandOn`: authentication, permissions, cryptography, schemas, migrations, contracts, shared code) runs every check. Results carry a state: passed, failed, skipped, not run, reused, invalidated or to be run again.
- Instructions: each source has a level of authority. When statements of different levels contradict each other, the higher one applies without a question; between equals you decide.
- Findings: you can accept the remaining risk of a review finding with `devpilot finding accept` and your typed approval. Failing checks and unmet criteria cannot be accepted.
- Activation reports its phase: waiting for a reload, a plugin that could not be turned off, or one your organization keeps on.
- Status marks pull requests of the simulated provider as simulated.

Corrections from the third and fourth independent reviews:

- Shared folder: a file the task's agent edited but did not name becomes a finding; a file it did not edit is left out and you are told; your drafts are copied before any agent is asked to undo a change. Untracked files of yours or of other tasks no longer stop a task.
- Tests: Jest `<rootDir>`, YAML lists, `npm run` scripts and Python command strings count. A new failure in a test file that already failed before the work is reported, not hidden.
- Saved state: shell paths are followed through `..`, `cd` and patterns. A plugin agent whose step cannot be checked changes nothing while DevPilot Flow is on. State without the ID of this copy is never taken over; an earlier pre-release state has to be set up again. An unreadable journal entry names `devpilot doctor --restore-snapshot`.
- Agents: a ticket whose launch failed is not given to another agent, and a shell command that names another working copy does not move an agent.
- Generated scripts: links are checked from the folder the script runs in, working copies included; only the plugin's own links to installed folders may lead out. Comments count, except lines that start with `//`.
- Secrets: real values that begin with words such as "test" are found, and so are `Bearer` headers, values with `-`, `+` or `/`, XML elements and `?=`. Made-up values with plain runs of characters are not.
- Delivery and commits: with Git busy, `next` leaves commits to the background process instead of waiting or reporting a stall. A commit of yours that is exactly a task is delivered and its working copy removed.
- Instructions: only the real managed folder speaks for the organization, and a removed rule no longer overrides anything.
- Accepted risks are named in later reviews and not raised again; an acceptance that could not be applied is reported.
- Files the change needs but its commit lacks: one the agent made is a finding, one of yours is a question (the task goes on once you commit it), and one of another task makes the task wait for that commit.
- Python: the configured `pythonpath` and folders with `manage.py` are followed; a module such as `proj/celery.py` no longer makes `import celery` uncertain.
- Runner settings: `<rootDir>` in `jest.config.js`, YAML comments and lists over several lines count. "npm test" in a comment runs nothing.
- Sensitive areas are narrower by default (`AuthorCard.jsx` is not authentication), and tests and documents do not count.

Corrections from the fifth independent review:

- Shell guard: Git Bash paths, quoted folders and `-C` are followed; moving, copying into or deleting `.devpilot` and the copy ID are refused; commands that only look around are not.
- Secrets: tokens under a name that says so are found whatever their first characters.
- Shared folder: an edit counts as the agent's only after it succeeded. Drafts are kept only for text files without secrets and removed when the task is committed.
- Generated scripts in a working copy cannot write through the plugin's links to installed folders, and those links count only when they lead into the project.
- `devpilot doctor --repair` rebuilds the snapshot only from a journal that is whole and keeps the old one; for a damaged journal it points to `--restore-snapshot`.
- A file you only staged is not taken as committed. Tasks that need each other's new files are committed one right after the other, and a waiting task is not reported as stalled.
- The branch check compares the names of failing tests, not their messages, and reads mocha output too. A risk you accepted that a reviewer reports again is not reopened. A changed rule no longer overrides anything until it is classified again.
- Shared folder: files a shell command of the agent changed count as its edits, also when the command failed. Drafts skip files another program holds open.
- A task waits for another one only until the files it uses are committed, and only for tasks that do the work, not for a task that was split up. Commit work held by a restriction no longer keeps the next step waiting.
- Python: a module of the project anywhere is a reason for doubt unless the name is a declared package or part of the standard library; `pythonpath` over several lines in an ini file is followed. `npm run` in a template string over several lines and YAML comments at the start of a line are read correctly.
- Sensitive areas by default also include names such as `auth-utils`, `user_auth`, `AuthService`, `authorisation`, `schemas/` and `user.schema.ts`, and a `spec` folder is no longer taken for tests.
