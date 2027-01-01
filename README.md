<p align="center">
  <img src="assets/branding/cover.webp" width="100%" alt="DevPilot cover: the DevPilot logo, the line 'AI-Powered Full-Stack Software Engineering Orchestration', the slogan 'Design first. Architect smarter. Build faster. Review deeper. Deliver continuously.', and a cycle of Plan, Design, Build, Review, Test, Deliver and Automate around the DevPilot engine.">
</p>

<h1 align="center">DevPilot</h1>

<p align="center">
  <strong>AI-Powered Full-Stack Software Engineering Orchestration for Claude Code</strong>
</p>

<p align="center">
  <img alt="Version 0.3.0, release candidate 1" src="https://img.shields.io/badge/version-0.3.0%20RC--1-2878FF">
  <a href="https://github.com/Chanukacnm/DevPilot/actions/workflows/test.yml"><img alt="Test workflow on main" src="https://github.com/Chanukacnm/DevPilot/actions/workflows/test.yml/badge.svg?branch=main"></a>
  <img alt="Node.js 20.11 or later" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2020.11-00A8C8">
  <img alt="Git 2.40 or later" src="https://img.shields.io/badge/Git-%E2%89%A5%202.40-00A8C8">
  <img alt="No runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-none-071126">
</p>

<p align="center">
  <a href="#overview">Overview</a> ·
  <a href="#core-capabilities">Capabilities</a> ·
  <a href="#system-architecture">Architecture</a> ·
  <a href="#how-work-flows">Workflow</a> ·
  <a href="#security-and-privacy">Security</a> ·
  <a href="#installation">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#current-limitations">Limits</a> ·
  <a href="#documentation">Docs</a>
</p>

DevPilot (package name `devpilot-flow`) is a Claude Code plugin that takes software work from requirements to reviewed, tested commits and pull requests. It plans the work as dependency-aware tasks, runs builder agents in parallel, has every task reviewed by an agent that did not write it, runs the checks a change can affect, and keeps all progress in the project so that work survives restarts.

> [!IMPORTANT]
> **Release status: 0.3.0, release candidate 1.** This candidate is checked by automated tests and scripted demonstrations only. It has not yet been installed or seen working in a real Claude Code session. Version 0.2.3 is the last version verified that way, on Windows 10, for local and private use. There is no public release, no marketplace listing and no licence yet.

## Overview

A plan that lives only in a conversation is lost with it, and an agent that reports its own success is not evidence. DevPilot puts a deterministic engine underneath Claude Code: **the engine decides and the model thinks.** Ordinary code works out what is ready, what may run at the same time, which checks a change affects, what counts as reviewed and what may be committed. Agents do the work that needs judgment.

Core objectives:

- **Traceable work:** requirements, tasks, reviews, test results and commits are linked by stable IDs.
- **Independent evidence:** Git measures changes, the engine runs the checks, and separate agents review.
- **Safe parallel work:** dependencies and file ownership decide what runs together.
- **Continuity:** a stopped session, a crash or a restart does not lose finished work.
- **Human control:** you approve scope and risk, and people merge.

| You | DevPilot |
|---|---|
| Describe the goal, or point it at documents or existing code | Writes requirements, design and plan, and has each checked independently |
| Answer questions and type the approvals | Builds independent tasks in parallel on the branch you have checked out |
| Decide on blockers and risks | Reviews, fixes, tests and commits each task |
| Review and merge pull requests | Pushes verified commits and maintains the pull request, if you turn that on |

## Core capabilities

| Status | Meaning |
|---|---|
| **Verified** | Seen working in a real Claude Code session with real agents, in 0.2.3 or earlier. In 0.3.0 it is covered by automated tests; the native check has not been repeated |
| **Tested** | Implemented, and covered by automated tests with the real engine, Git and test runners, and scripted agents. Not seen in a real session |
| **Experimental** | Implemented, but checked only against a simulated service or recorded output, or only in part |
| **Planned** | Not started |

| Capability | Status |
|---|---|
| Requirements, plan, plan review and one scope approval, for new and small existing projects | Verified; the handling of planning-stage review findings was rewritten since and is Tested |
| Specialized agents, change-aware test selection, one local commit per task | Verified |
| Continuing without typing "continue"; recovery after a crash | Verified; continuing after `/clear` or compaction is Tested |
| Parallel agents in one shared working tree, with file ownership (the default) | Tested; separate working copies, now only after a typed approval, were Verified |
| Adaptive review: one clean independent review, more where risk or findings ask for it | Tested; the earlier five-cycle review was Verified |
| Branch adoption and recovery of 0.2.3 projects | Tested |
| Restrictions that only you can release; typed approvals for protected branches | Tested |
| Local dashboard | Tested |
| Design-first workflow: prototype, architecture, data model and API as approved versions | Tested |
| Knowledge model, dependency graph and requirement impact | Tested |
| Policies, approval roles, security gate, audit trail, migration governance | Tested with samples, not on real organization policies or databases |
| Dependency, licence, code, container, configuration and authentication scans | Tested with recorded output and fixtures; semgrep, trivy, checkov and gitleaks are Experimental |
| Pull requests and automatic delivery on GitHub and Azure DevOps | Experimental: simulated services only, never the real ones |
| VS Code companion extension | Experimental: data and packaging are tested; its window tests have not run |
| Generated skills, agents and scripts | Experimental: generation by a real model has not been run |
| CI/CD pipeline generation and deployment readiness | Experimental: no generated pipeline has run on a real CI host. DevPilot never deploys |
| Several developers on one plan (team mode) | Tested with two developers on a test remote |
| A reference full-stack application built end to end in real Claude Code | Planned |

The evidence for most lines, and what it does not show, is in [verification status](docs/verification-status.md). Adaptive review, branch adoption, owner restrictions and the one-time delivery approval are not listed there yet; the [changelog](CHANGELOG.md) describes them. The [roadmap](ROADMAP.md) and several guides mark what is new since 0.2.3 as "in development".

## System architecture

```mermaid
flowchart TB
    U(["You"])

    subgraph IF["Interfaces"]
        CC["Claude Code plugin<br/>skills, agents, hooks"]
        CLI["Command line<br/>devpilot"]
        DB["Web dashboard<br/>and status service"]
        VS["VS Code extension"]
    end

    subgraph EN["DevPilot engine (src/lib)"]
        CO["Coordinator lease<br/>and approvals"]
        SC["Scheduler<br/>dependencies, file ownership"]
        TS["Affected checks<br/>and evidence"]
        RV["Adaptive review<br/>and findings"]
        GT["Commits and<br/>branch policy"]
        DL["Delivery queue"]
    end

    AG["Agents<br/>plan, build, review, fix"]
    ST[("Saved state in .devpilot/state<br/>hash-chained journal, snapshot")]
    WT["Your checked-out branch"]
    PR["GitHub or Azure DevOps"]

    U -->|"goals, typed approvals"| CC
    CC --> CLI
    CLI --> CO
    CO --> SC
    SC -->|"tickets, started by Claude Code"| AG
    AG -->|"edits"| WT
    AG -->|"results, through hooks"| TS
    TS --> RV
    RV --> GT
    GT -->|"one commit per task"| WT
    GT --> DL
    DL -->|"after your approval"| PR
    EN <--> ST
    ST -->|"read-only"| DB
    DB --> VS
```

There is one engine and one saved state. Every interface reads that state, so they show the same facts.

| Interface | Role |
|---|---|
| **Claude Code plugin** | Where work happens. 22 skills are the `/devpilot:` commands, 25 agent definitions are the roles, and hooks on 11 Claude Code events record results, carry typed approvals and refuse unsafe actions |
| **Command line** (`devpilot`) | The program the skills call. It is available inside a Claude Code session, so you can ask Claude to run a `devpilot` command. In your own terminal, use `node <plugin folder>/bin/devpilot.mjs`. `--json` gives output for programs |
| **Web dashboard** (`/devpilot:board`) | A local page that updates itself: tasks, agents, reviews, blockers, decisions, pull requests, designs. It approves nothing |
| **VS Code extension** | A separately installed Activity Bar companion. It reads the dashboard's status service, and copies approvals for you to type in Claude Code. It runs no agents itself |

<details>
<summary><strong>Repository structure</strong></summary>

| Path | Responsibility |
|---|---|
| `.claude-plugin/` | Plugin manifest and the local marketplace file |
| `skills/`, `agents/`, `hooks/` | What Claude Code loads |
| `bin/` | The `devpilot` command-line tool |
| `src/lib/store.mjs` | Journal, snapshot and locks |
| `src/lib/engine.mjs`, `continuation.mjs` | The main loop, the background run, wake-ups and session briefings |
| `src/lib/bootstrap.mjs`, `plan.mjs`, `lifecycle.mjs` | Planning stages, the task tree and task states |
| `src/lib/workers.mjs`, `packets.mjs`, `graph.mjs` | Scheduling, file ownership, tickets, assignments and the dependency graph |
| `src/lib/review.mjs`, `impact.mjs`, `testing.mjs` | Reviews, affected checks, running checks and evidence |
| `src/lib/approvals.mjs`, `branch-policy.mjs`, `activation.mjs` | Typed approvals, branch rules and adoption, restrictions and other plugins |
| `src/lib/commit.mjs`, `delivery.mjs`, `delivery-config.mjs` | Verified commits, the delivery queue and its one-time approval |
| `src/lib/policy.mjs`, `security.mjs`, `audit.mjs` | Policies, the security gate and the audit trail |
| `src/providers/` | GitHub, Azure DevOps and a simulated service for tests |
| `src/dashboard/` | The status service and the dashboard page |
| `extensions/vscode/` | The VS Code extension |
| `schemas/`, `scripts/`, `tests/`, `examples/` | JSON schemas, build and check scripts, tests, scripted demonstrations |
| `docs/`, `assets/` | Guides, branding and screenshots |

The release package leaves out `extensions/`, `scripts/` and `tests/`.

</details>

<details>
<summary><strong>Platform vision (target, not the current state)</strong></summary>

These images show the platform DevPilot is being built into. Phrases in them such as "Higher Quality & Faster Delivery", "Enterprise-Ready & Secure" and "Token Optimization" are goals, not measured results, and "5 Reviews" is the review design of 0.2.3.

<p align="center">
  <img src="assets/branding/platform-overview.webp" width="100%" alt="DevPilot platform overview: the orchestration engine surrounded by Requirements and PRD, Design Studio, Intelligent Agents, Project Intelligence, Reviews and Quality, Intelligent Automation, Testing and QA, Enterprise and Team, and Continuous Delivery; a twelve-step development workflow from requirements to PR delivery; the four-phase roadmap; the VS Code extension; and key capabilities.">
</p>
<p align="center">
  <img src="assets/branding/architecture.webp" width="100%" alt="DevPilot target architecture: Claude Code plugin, VS Code extension and CLI or dashboard on top of the DevPilot core orchestration engine, which drives agent, Design Studio, review, testing and delivery engines over a persistent project intelligence store, connected to GitHub, Azure DevOps and the local workspace.">
</p>

</details>

## How work flows

```mermaid
flowchart LR
    P["Prepare<br/>requirements, design, plan"] --> A{{"You approve"}}
    A --> S["Schedule<br/>ready tasks"]
    S --> B["Build<br/>agents in parallel"]
    B --> C["Affected checks"]
    C -->|"pass"| R["Independent review"]
    C -->|"fail"| F["Fix"]
    R -->|"findings"| F
    F --> C
    R -->|"clean"| V["Verified commit"]
    V --> S
    V --> Q["Delivery queue"]
    Q --> D["Pull request"]
    D --> M(["People review and merge"])
```

A blocker stops only its own task and the tasks that need it. Details: [how it works](docs/architecture.md).

### Coordination and parallel work

- **One coordinator.** One Claude Code session coordinates and holds a lease. Work from an earlier coordinator is refused, so two sessions cannot both change the state.
- **Scheduling.** Fixes come first, then reviews, then new tasks by priority and the longest dependency chain. Up to `concurrency.maxWorkers` agents run at once: 4 by default, at most 2 of them reviewers.
- **File ownership.** Agents share your working tree. A task holds its files until its commit exists, and tasks with overlapping files run one after the other. A task without a clear file list runs alone.
- **Tickets.** Each agent gets a ticket for one assignment, valid once. A result without a matching ticket does not count.

DevPilot creates and switches no branch. The one exception is the coordination branch on the remote when you turn on team mode. Separate Git working copies are used only after your typed approval. Details: [branches and parallel work](docs/branches-and-workers.md).

### Adaptive review

- Every task needs at least one independent review (`review.minReviews`) by an agent that did not build it. The first one covers the whole task.
- Risk adds specialists: security for high-risk tasks and sensitive files, performance for tasks about speed or load, and visual review for tasks that build approved screens.
- After a correction, the next review looks at what changed. A specialist returns only when its own finding was corrected or its area changed again.
- A task that still has findings after `review.maxRounds` rounds (8), or a finding that is not fixed in `review.attemptsPerFinding` attempts (3), becomes a blocker for you.

Projects set up with 0.2.3 keep their earlier number of reviews, normally five, until you lower it.

### Affected testing and verification

- For each check, the engine follows imports, named files and your mappings to find what can influence it. This is precise for JavaScript, TypeScript and Python; in other languages every check counts as affected unless you add `tests.mappings`. A module path built while the program runs is followed when it can be worked out, and a file that is only read or mentioned counts by its content, not by what it imports. Where the analysis cannot tell, the check depends on every file.
- A result is reused only for the same content, command, runtime version and named environment variables.
- A task's checks run in a temporary copy that holds exactly the content to be committed. By default every check must hold for the delivered content before a pull request. A passing result from a check copy counts there while the files the analysis found for it are unchanged, so only the affected checks run again (`tests.deliveryEvidence`; `tree` runs every check again for new content). Results of tasks built in separate working copies are not from a check copy, so the first delivery still runs those checks unless it delivers exactly the content they ran on; later deliveries and branch checks reuse its results.
- Checks run beside each other within the processors and the free memory; builds, end-to-end checks and whole suites run alone (`concurrency.testRunners`).
- After a correction, the checks that failed run first, then the other affected checks, and the result says how many of each ran and how many results were reused. A change of documentation only needs no check; it is recorded as such, never as passed. Editing documentation selects no test or type check that runs only known test runners and takes it in only by covering the whole project, as long as no code, settings file or command of the project starts programs, lists folders, reads files by a pattern, mentions a documentation ending, runs doctests, is in a language that is not analysed, or names the document or a folder above it (directly, in Markdown that programs read, or in a document that stays in) ([limitations](docs/limitations.md)). Lint, build and other checks, and a test command that runs anything else, still depend on all documentation.
- A check that fails for a transient reason is retried once by default. A flaky check never counts as passing.

A task is verified when its last review is clean on the current content, its acceptance criteria are met, no blocking finding is open, every affected check has passed and no secret was found. Details: [test reliability](docs/test-reliability.md).

### State, recovery and approvals

- **Journal.** Every change is appended to `.devpilot/state/journal.jsonl`, where each entry holds the hash of the one before. The snapshot beside it can be rebuilt from the journal. This is tamper-evident, not tamper-proof.
- **Recovery.** `/devpilot:resume` continues from the saved state. Finished tasks are not repeated, and interrupted agents start again. `devpilot doctor` checks the state and says how to repair it.
- **Approvals** are bound to exactly what was shown; when that changes, you are asked again. The scope, designs, protected branches, branch adoption, the delivery setup, accepted security risks and other high-impact requests count only when you type `approve A-n` in the chat.

### Branch adoption

If you check out another branch that holds every commit DevPilot saw on the earlier one, work continues there. If it does not, verified work waits, and a blocker says what to do. When the branch holds all commits DevPilot made and has not delivered, `devpilot branch adopt` asks for a typed approval to continue on it. When it lacks some of them, adoption is refused: merge the earlier branch into it yourself, and work continues. A pull request target cannot be adopted.

After an adoption, tasks, approvals, findings and history are kept, and checks run again where the content they cover changed. Commits on that branch that DevPilot did not make stay out of delivery until you decide.

This also recovers projects that 0.2.3 left waiting on another branch: see [moving a project from 0.2.3](docs/updating.md#moving-a-project-from-023-to-this-version).

### Commits, pushes and pull requests

Each verified task becomes one local commit. Pushing and pull requests are **off by default** and **experimental**. To turn them on, check out your own branch, choose the service, and approve the setup once:

```text
devpilot config set delivery.provider github
devpilot config set delivery.github.repository owner/name
devpilot delivery setup --target main
```

Then type the `approve A-n` it asks for. If this is the first route, or pull requests were off, the scope approval is asked again too. While the repository, remote, source branch and target stay as approved:

- verified commits are pushed to the source branch and added to its open pull request, or a new one is created;
- the description is kept up to date, and failing CI jobs get corrective tasks;
- you are told when the pull request is ready for a person to review.

Without that setup, an open pull request stays as it is and later commits wait. DevPilot never approves or merges a pull request, never force-pushes, and never pushes to the target branch. Credentials come from the environment or the `gh` and `az` programs. Details: [pull request settings](docs/configuration.md#pull-requests).

## Dashboard

A real screenshot of the engine running a made-up project with scripted agents:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dashboard-working-dark.webp">
    <img src="assets/screenshots/dashboard-working-light.webp" width="860" alt="DevPilot dashboard: four builder agents work on four tasks at the same time, one task is verified and in an open pull request, and one waits for a dependency.">
  </picture>
</p>

<details>
<summary>More screenshots: a blocker and a queued delivery, and the Design Studio</summary>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dashboard-overview-dark.webp">
    <img src="assets/screenshots/dashboard-overview-light.webp" width="860" alt="DevPilot dashboard: five of six tasks verified and committed, one pull request open with four tasks queued behind it, one blocker and a decision waiting for the user.">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dashboard-design-dark.webp">
    <img src="assets/screenshots/dashboard-design-light.webp" width="760" alt="DevPilot dashboard, Design Studio panel for a made-up leave-request app: approved requirements and UI/UX design versions, the prototype shown sandboxed with desktop, tablet, mobile, light and dark controls, screens and design-system components linked to their tasks, then the Architecture Studio with a context diagram, an entity relationship diagram, the data model and the API endpoints.">
  </picture>
</p>
</details>

More: [dashboard](docs/dashboard.md).

## Security and privacy

| Area | How it is handled |
|---|---|
| **Owner approvals** | Agents cannot approve. High-impact requests count only when typed |
| **Owner restrictions** | `devpilot restrict push --by-user --reason "..."` stops an operation: `agents`, `edits`, `commits`, `push` or `pull-requests`. Only your typed approval releases it. A push or pull request restriction also holds while DevPilot is off |
| **Repository** | No force push, history rewrite, reset, stash or branch deletion. Your uncommitted changes are not removed, and a task does not start on files that have them |
| **Protected branches** | `main`, `master`, `develop`, the ones you add and pull request targets need their own typed approval for commits. Pushing a protected branch needs another, and a pull request target is never pushed |
| **Secrets** | Every added line is checked before each commit and push, and secrets are hidden in output. Only known formats are found. Credentials are never stored |
| **Data** | No telemetry. DevPilot itself sends nothing unless you turn on pull requests or team mode, or run a dependency scan, which asks the package registries' advisory services about your packages. Claude Code talks to Anthropic as always, and planning agents may search the web |
| **Dashboard** | Listens on `127.0.0.1` only, checks host and origin, and shows prototypes in a sandbox |

> [!WARNING]
> The hooks' checks of shell commands are text checks: a safeguard against mistakes, not a security boundary. Agents and your project's tests run with your rights. Use Claude Code's permission settings for isolation.

More: [security and privacy](docs/security.md). Report problems as described in [SECURITY.md](SECURITY.md).

## Installation

| Requirement | Version |
|---|---|
| Claude Code | Native runs of 0.2.3 and earlier used 2.1.223 (terminal) and 2.1.351 (VS Code) |
| Node.js | 20.11 or later |
| Git | 2.40 or later |
| Operating system | Native sessions ran on Windows 10 only. CI runs the tests on Windows, Ubuntu and macOS |

### Install from a local folder (verified)

This way of installing was verified with earlier versions. The 0.3.0 candidate itself has not been installed yet.

1. Put the plugin in a folder that stays in place: clone this repository, or unpack a package after comparing its SHA-256 checksum.

   ```bash
   git clone https://github.com/Chanukacnm/DevPilot.git
   ```

2. Add the folder as a local marketplace and install the plugin:

   ```bash
   claude plugin marketplace add <path to the folder>
   claude plugin install devpilot@devpilot-local
   ```

   In a Claude Code session, `/plugin marketplace add` and `/plugin install` do the same. Adding the marketplace directly from GitHub (`Chanukacnm/DevPilot`) has not been tested.

3. Start a new session, open a project and run `/devpilot:doctor`.

**With the VS Code extension:** in a clone, `node scripts/install.mjs` installs both parts. It lists its commands and asks first; `--dry-run` only shows them. The extension is not in any marketplace. See [the VS Code extension](docs/vscode-extension.md).

### Upgrade

1. In each project, run `/devpilot:pause` and wait until `devpilot status` shows no agent and no background process.
2. Copy the project's `.devpilot` folder to a place outside the project, and keep a copy of the current plugin folder. There are no tagged releases to download yet.
3. Replace the plugin folder's content (`git pull` in a clone), then run:

   ```bash
   claude plugin marketplace update devpilot-local
   claude plugin update devpilot@devpilot-local
   ```

4. Start a new session and run `/devpilot:doctor`, then `/devpilot:resume`.

0.3.0 reads projects and settings of 0.2.3, and does not rewrite an older settings file by itself. Read [moving a project from 0.2.3](docs/updating.md#moving-a-project-from-023-to-this-version) first.

### Roll back

Pause the work, put the earlier version back into the folder, run the same two commands and start a new session. For a project that 0.3.0 has changed, restore the `.devpilot` backup before you resume. 0.2.3 refuses settings files that 0.3.0 set up or migrated, or that hold settings it does not know. Its `devpilot doctor --repair` would drop records 0.3.0 added, so do not run it on such a project. See [going back](docs/updating.md#go-back).

To remove DevPilot, run `/devpilot:deactivate` in each project, then `/plugin uninstall devpilot@devpilot-local`.

## Quick start

**A new project.** Say who uses it and what matters most:

```text
/devpilot:start A small web app where staff request leave and managers approve it
```

Planning agents write their documents to `.devpilot/docs`. You then get questions and approvals, which you answer by typing:

```text
approve A-3
approve A-2 use PostgreSQL
```

New setups design first, with an approval for each design; `devpilot init --no-design` turns that off.

**An existing project** needs at least one commit. Its stack and conventions are kept:

```text
/devpilot:import docs/requirements.md
/devpilot:start Add CSV export to the reports page
```

**After an interruption:** `/devpilot:resume`.

<details>
<summary><strong>All chat commands</strong></summary>

| Command | Purpose |
|---|---|
| `/devpilot:start`, `/devpilot:init` | Set up and carry a project through; set up only |
| `/devpilot:import` | Read requirements, or standing rules with `--instructions` |
| `/devpilot:plan`, `/devpilot:execute` | Show or change the plan; continue it |
| `/devpilot:design`, `/devpilot:prototype` | The design stages; a clickable prototype with made-up data |
| `/devpilot:status`, `/devpilot:board`, `/devpilot:report` | Progress; the dashboard; the final report |
| `/devpilot:decisions`, `/devpilot:blockers` | What waits for you, with recommendations |
| `/devpilot:delivery` | Pull requests |
| `/devpilot:capabilities` | Generated skills, agents and scripts |
| `/devpilot:configure` | Change settings |
| `/devpilot:pause`, `/devpilot:stop`, `/devpilot:resume` | Control the work |
| `/devpilot:activate`, `/devpilot:deactivate` | Turn DevPilot on or off for this project |
| `/devpilot:doctor`, `/devpilot:help` | Check the installation; short help |

With the command-line tool: [commands](docs/commands.md).

</details>

**See it work first:** `node examples/demo/run-demo.mjs` runs six demonstrations in temporary projects, with the real engine and Git, scripted agents and a simulated pull request service. It uses no tokens.

## Configuration

Settings are in each project's `.devpilot/config.json`; only differences from the defaults are stored. Change them with `/devpilot:configure` or `devpilot config set <key> <value>`. Settings marked * are part of the scope you approve, so changing one asks again.

| Setting | Default | Meaning |
|---|---|---|
| `mode` * | `autonomous` | `strict` asks before each task and `advisory` only plans; both are experimental |
| `concurrency.maxWorkers` * | 4 | Agents at the same time |
| `workspace.strategy` | `shared` | `worktree` takes effect only after a typed approval |
| `branch.protected` * | none | Protected branches besides `main`, `master` and `develop` |
| `review.minReviews` *, `review.maxRounds` * | 1, 8 | Fewest reviews; rounds before a blocker |
| `review.blocking` * | critical, high, medium | Findings that must be fixed |
| `tests.deliveryScope` * | `all` | Checks before a pull request |
| `tests.deliveryEvidence` * | `content` | Before a pull request, reuse results whose dependencies are unchanged (`content`), or only results for exactly the delivered content (`tree`) |
| `commits.auto` * | on | Commit verified tasks without asking each time |
| `delivery.*` * | off | Pull requests |
| `team.enabled` * | off | Several developers on one plan |
| `dashboard.port` | 4680 | Another free port is used when it is taken |

All settings: [settings](docs/configuration.md). Named workflows and model choice: [workflows and models](docs/modes-and-models.md).

<details>
<summary><strong>Where things are stored</strong></summary>

| Path in your project | Contents |
|---|---|
| `.devpilot/config.json` | Your settings |
| `.devpilot/docs/` | Requirements, design, architecture and plan |
| `.devpilot/state/` | The journal and its snapshot. Never edit them by hand |
| `.devpilot/evidence/` | Test commands, results and exit codes |
| `.devpilot/worktrees/` | Separate working copies, if approved or left by an earlier version. Check them before deleting `.devpilot`: they may hold unfinished work |
| `.claude/skills/devpilot-*`, `.claude/agents/devpilot-*` | Activated generated skills and agents |

DevPilot adds `/.devpilot/` and `/.claude/settings.local.json` to `.git/info/exclude`, so they stay out of commits without changing your `.gitignore`.

</details>

## Current limitations

- **0.3.0 has no native run yet.** It has not been installed or used in a real Claude Code session.
- **Pull requests are unproven on real services.** GitHub and Azure DevOps were only simulated. Run `/devpilot:delivery check` first.
- **The session must stay open.** Work continues between turns, not while Claude Code is closed or the computer sleeps.
- **No performance claims.** No gain in speed, tokens, cost or productivity is claimed, also not from running agents in parallel. Claude Code does not report token use to plugins.
- **Independent review costs time and tokens.** For a change of a few lines, plain Claude Code is the simpler choice.
- **Detection has limits.** Secrets are found by their form, scan rules are literal, and shell guards are text checks.
- **Not tested:** Git submodules, Git LFS, and native sessions on macOS or Linux.

All of them: [known limits](docs/limitations.md). What comes next: [roadmap](ROADMAP.md).

## Documentation

| Topic | Guides |
|---|---|
| Start | [Getting started](docs/getting-started.md) · [Installing, updating and going back](docs/updating.md) · [Commands](docs/commands.md) · [Settings](docs/configuration.md) · [Troubleshooting](docs/troubleshooting.md) |
| Concepts | [How it works](docs/architecture.md) · [Agents, skills and hooks](docs/agents-and-skills.md) · [Branches and parallel work](docs/branches-and-workers.md) · [Workflows and models](docs/modes-and-models.md) · [Progress figures](docs/progress.md) |
| Design and knowledge | [Design first](docs/design-studio.md) · [Dependency graph](docs/dependency-graph.md) · [Contracts across layers](docs/contracts.md) · [Generated capabilities](docs/capabilities.md) |
| Interfaces | [Dashboard](docs/dashboard.md) · [VS Code extension](docs/vscode-extension.md) · [Extensions](docs/extensions.md) · [Claude Code features used](docs/claude-code-capabilities.md) |
| Quality and delivery | [Test reliability](docs/test-reliability.md) · [CI/CD and readiness](docs/ci-cd-and-readiness.md) · [Database migrations](docs/migrations.md) · [Development environment](docs/dev-environment.md) |
| Security and governance | [Security and privacy](docs/security.md) · [Security scanning](docs/security-scanning.md) · [Policies](docs/policies.md) · [Audit trail](docs/audit-trail.md) |
| Status | [Verification status](docs/verification-status.md) · [Known limits](docs/limitations.md) · [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md) · [Brand](assets/branding/BRANDING.md) |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). In short: no runtime dependencies, rules belong in the engine and are proven by a test, and every change comes with a test that fails without it. Questions and bug reports: [GitHub issues](https://github.com/Chanukacnm/DevPilot/issues).

## Licence

No licence has been chosen for this repository yet.
