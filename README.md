<p align="center">
  <img src="assets/branding/cover.webp" width="100%" alt="DevPilot cover: the DevPilot logo, the line 'AI-Powered Full-Stack Software Engineering Orchestration', the slogan 'Design first. Architect smarter. Build faster. Review deeper. Deliver continuously.', and a cycle of Plan, Design, Build, Review, Test, Deliver and Automate around the DevPilot engine.">
</p>

<h1 align="center">DevPilot</h1>

<p align="center">
  <strong>AI-Powered Full-Stack Software Engineering Orchestration</strong><br>
  <em>Design first. Architect smarter. Build faster. Review deeper. Deliver continuously.</em>
</p>

<p align="center">
  <img alt="Version 0.3.0, release candidate" src="https://img.shields.io/badge/version-0.3.0%20release%20candidate-2878FF">
  <img alt="Claude Code: tested with 2.1.223 and 2.1.351" src="https://img.shields.io/badge/Claude%20Code-tested%202.1.223%20%7C%202.1.351-8B5CF6">
  <img alt="Node.js 20.11 or later" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2020.11-00A8C8">
  <img alt="Git 2.40 or later" src="https://img.shields.io/badge/Git-%E2%89%A5%202.40-00A8C8">
  <img alt="Tested on Windows 10" src="https://img.shields.io/badge/tested%20on-Windows%2010-071126">
  <img alt="No runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-none-071126">
</p>

<p align="center">
  <a href="#why-devpilot">Why</a> ·
  <a href="#platform-overview">Overview</a> ·
  <a href="#end-to-end-workflow">Workflow</a> ·
  <a href="#core-capabilities">Capabilities</a> ·
  <a href="#installation">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#development-roadmap">Roadmap</a> ·
  <a href="#documentation">Docs</a>
</p>

DevPilot is a Claude Code plugin for multi-agent, full-stack software development. It plans, builds, reviews and tests software from requirements to verified commits; a design-first workflow is in development and pull request delivery is experimental.

It turns requirements into structured, reviewed and tested software. It plans the work as requirements, architecture and dependency-aware tasks. It runs builder agents in parallel, and has every task reviewed by agents that did not write it. It runs only the checks a change can affect, and turns each verified task into its own commit, ready for a pull request. Repetitive engineering work is automated. Product decisions, approvals and what gets delivered stay with you.

> [!NOTE]
> **Release status.** Version 0.3.0 is a release candidate, checked by automated tests and scripted demonstrations only. It reads projects saved by 0.2.3 (see [moving a project from 0.2.3](docs/updating.md#moving-a-project-from-023-to-this-version)), but it has not yet been installed or seen working in a real Claude Code session. Until it has, version 0.2.3 is the release verified for local and private use, on Windows 10, and "Available" below means available in 0.2.3. It is not yet a public release: there is no licence and no listing in a public plugin directory. The automated checks on GitHub now pass on `main` (see [verification and release status](#verification-and-release-status)). The design-first workflow, the VS Code extension and most of Phases 3 and 4 are **in development or planned**. Each capability below carries its status. Release 0.2.3 still uses its earlier name, **DevPilot Flow**, in some of its own messages in Claude Code; `main` says DevPilot throughout.

---

## Why DevPilot?

Asking an AI assistant to "build this feature" works for small changes. For real projects it breaks down: the plan lives only in the conversation, nobody checks the work independently, tests are run either everywhere or not at all, and when the session ends the progress is gone.

DevPilot puts a deterministic engine underneath Claude Code. **The engine decides and the model thinks.** Everything that can be calculated is ordinary code: what is ready, what may run at the same time, which checks a change affects, what counts as reviewed, and when something is committed. Agents do the work that needs judgment: designing, writing code and reviewing it. All of it is saved in the project, so work survives restarts.

| You do | DevPilot does |
|---|---|
| Describe the goal, or point it at requirement documents or existing code | Writes the requirements, chooses or keeps the technology stack, designs the architecture and plans the tasks, with an independent check of each step |
| Answer one list of questions and approve the plan | Builds independent tasks in parallel in your working tree, on the branch you have checked out; tasks whose files overlap run one after the other (in development; release 0.2.3 gives each task its own Git working copy) |
| Answer decisions and blockers when they come up | Reviews each task independently (from 0.3.0 one clean review verifies it; 0.2.3 runs five cycles), fixes findings, runs the affected checks |
| Review and merge pull requests, if you turn them on | Commits each verified task, queues commits for the next pull request, and keeps going between turns |

DevPilot never approves for you, never merges, never force-pushes, and does not change Claude Code's permissions. Approvals count only when you type them.

## Platform overview

<p align="center">
  <img src="assets/branding/platform-overview.webp" width="100%" alt="DevPilot platform overview: the orchestration engine surrounded by Requirements and PRD, Design Studio, Intelligent Agents, Project Intelligence, Reviews and Quality, Intelligent Automation, Testing and QA, Enterprise and Team, and Continuous Delivery; a twelve-step development workflow from requirements to PR delivery; the four-phase roadmap; the VS Code extension; and key capabilities.">
</p>

The image shows the **whole Phase 1–4 platform DevPilot is being built into**, not only what the current release does. How its areas map to the code today:

| Area in the image | Status today |
|---|---|
| Requirements and PRD, planning, parallel agents, independent reviews, testing, recovery | **Available** in 0.2.3 |
| Continuous delivery (pull requests on GitHub and Azure DevOps) | **Experimental**: tested only against a simulated service |
| Design Studio: UI/UX, architecture, database, models and APIs as approved designs | **In development** |
| VS Code extension | **In development**; not in a release yet |
| Intelligent automation, project intelligence | Context packages available; generated skills and agents **experimental**; knowledge model, dependency graph, project classification and requirement impact **in development**; the rest **planned** |
| Enterprise and team | Team coordination, approval gates and secret checks available; dependency, code, container, configuration and authentication scans, policies with approval roles, the security gate, migration governance, workflow templates, extensions, CI/CD generation and deployment readiness **in development** |

Promotional claims in the image, such as "Higher Quality & Faster Delivery", "Enterprise-Ready & Secure" and "Token Optimization", are goals. They have not been measured (see [measured efficiency](#measured-efficiency)). The exact status of every part is in [core capabilities](#core-capabilities) and the [roadmap](ROADMAP.md).

## End-to-end workflow

DevPilot is built to deliver complete software systems, not only user interfaces: it has frontend, backend, database and integration builders, and every task comes with its tests. An end-to-end reference build of a full-stack application in real Claude Code is planned.

```mermaid
flowchart TD
    A["Idea, requirement documents<br/>or an existing project"] --> R["Requirements: PRD.md"]
    R --> G1{{"You approve"}}
    G1 --> UX["Interactive UI/UX design"]
    UX --> G2{{"You approve"}}
    G2 --> ST["Technology stack"]
    ST --> AR["System architecture"]
    AR --> DM["Database design,<br/>domain and data models"]
    DM --> API["API and integration contracts"]
    API --> G3{{"You approve"}}
    G3 --> P["Implementation plan:<br/>epics, stories, tasks, micro-tasks"]
    P --> G4{{"You approve"}}
    G4 --> B["Full-stack implementation:<br/>agents in parallel"]
    B --> RV["Independent reviews"]
    RV --> T["Affected checks and regression tests"]
    T --> C["One verified commit per task"]
    C --> PR["Pull request from the delivery queue"]
    PR --> M(["People review and merge"])
    C -. "meanwhile, next tasks" .-> B

    classDef dev stroke-dasharray: 5 4
    class G1,UX,G2,DM,API,G3 dev
```

Dashed steps are **in development**; in that workflow a UI design stage runs only when the project has a graphical interface. Today (0.2.3) the path is requirements, stack, architecture, plan and one approval of scope, then building, reviews, tests, commits and optional pull requests. In release 0.2.3 each builder works in its own Git working copy and each pull request gets its own `devpilot/<route>/<n>` branch. On `main` (in development; tested, not yet seen in a real Claude Code session) builders share the working tree of the checked-out branch, pull requests come from that branch, and DevPilot creates no branch. Requirements, architecture and plan are each reviewed by a separate checker agent before you see them. In an existing project, a small goal gets a compact preparation: plan and plan review only.

1. **Prepare.** For a new project, an analyst writes the requirements, a stack advisor and an architect design the system, and a planner breaks the work into tasks. For an existing project, the code is studied first, its stack and conventions are kept, and only missing parts are designed.
2. **Approve.** You get one list of questions, each with a recommendation, and approve by typing, for example `approve A-3`.
3. **Build in parallel.** The scheduler starts every task whose dependencies are done, as long as workers are free and no other running task owns the same files. On `main` (in development), builders work in the project folder on the checked-out branch; DevPilot creates no branch, and separate working copies are used only after your typed approval ([branches and parallel work](docs/branches-and-workers.md)). In release 0.2.3, each builder works in its own Git working copy.
4. **Review, fix, test.** Reviewers that did not build the task look at it: from 0.3.0 one clean review verifies it, with more reviews only for findings and changes (0.2.3 runs five cycles). A fixer corrects findings; the next review looks only at the fix and what it affects. The engine runs the affected checks itself.
5. **Commit.** A task is verified when its last review was clean on exactly the current content, its criteria are met, no blocking finding is open, every affected check passed and no secret was added. It then becomes one commit.
6. **Deliver.** With pull requests on, verified commits go to a queue. There is at most one open pull request per route. Development continues meanwhile; the next pull request is created after the open one is merged.

A blocker stops only its own task and the tasks that need it. Everything else goes on.

## Full-Stack Design Studio

> [!IMPORTANT]
> **New, being built and verified** on `main`. Not in release 0.2.3, and not yet seen working in a real Claude Code session. On `main`, new setups use the design-first workflow by default; `devpilot init --no-design` turns it off, and projects already in progress keep their stages.

The Design Studio makes the design of a project a set of versioned artifacts that you approve before anything is built. Builders then work against the approved versions, and reviewers check the code against them.

| Artifact | What it contains | Status |
|---|---|---|
| Requirements | `PRD.md` with stable IDs for requirements and acceptance criteria | Available |
| Clickable prototype | One HTML file with made-up data (`/devpilot:prototype`) | Available, outside the approval flow |
| Technology stack and architecture | Stack choice and `ARCHITECTURE.md` | Available (Markdown) |
| UI/UX design | Interactive prototype, screens, components, design tokens; light and dark, desktop to mobile | In development |
| Architecture diagrams and decisions | Mermaid diagrams, architecture decision records | In development |
| Database and models | Schema design, entity relationship diagram, domain models and DTOs | In development |
| API contracts | OpenAPI or written contracts for endpoints and integrations | In development |
| Approval gates and versions | A typed approval per design, a stored version with hashes, revisions on request | In development |
| Traceability | Requirements to screens, entities, endpoints, tasks and tests | In development |
| Design-to-code checks | Screenshots of the built screens compared with the approved prototype by the project's own screenshot command; differences go to the fix cycle and the `visual-qa` reviewer | In development: tested with generated images, no real browser run yet |
| Design previews in the dashboard and VS Code | Read-only, sandboxed previews with device widths, light and dark, and approved against implemented | In development: built and tested, not yet seen in a real VS Code window |

<details>
<summary>Screenshot: the Design Studio in the dashboard</summary>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dashboard-design-dark.webp">
    <img src="assets/screenshots/dashboard-design-light.webp" width="760" alt="DevPilot dashboard, Design Studio panel for a made-up leave-request app: approved requirements and UI/UX design versions, the prototype shown sandboxed with desktop, tablet, mobile, light and dark controls, screens and design-system components linked to their tasks, then the Architecture Studio with a context diagram, an entity relationship diagram, the data model and the API endpoints.">
  </picture>
</p>

A real render of the dashboard from the engine, with a made-up project and scripted agents. Details: [design first, then full stack](docs/design-studio.md).
</details>

## Intelligent multi-agent development

- **Agents in parallel.** Ready tasks run at the same time, up to `concurrency.maxWorkers` (4 by default). Tasks that touch the same files never run together. Every agent gets a ticket for one task, valid once.
- **Specialized roles.** 19 agents in 0.2.3: analyst, requirements checker, stack advisor, architect and planner for preparation; a general builder and frontend, backend, database, integration and documentation builders; code, focused, security and performance reviewers; fixer; capability builder; specialist; blocker analyst. Design agents (UX designer, data architect, design, architecture and accessibility reviewers, visual QA) are in development; checks of the built system against the design are being built. There is no testing agent: the engine runs checks itself, so a test result cannot be claimed without running.
- **One coordinator.** One Claude Code session coordinates and holds a lease. Work from an earlier coordinator is refused, so two sessions cannot both change the state.
- **Conflicts.** When two tasks changed the same lines, the later one is moved onto the first, corrected, and tested and reviewed again.
- **Generated skills and agents.** When two tasks needed the same multi-step work, DevPilot makes a skill for it, with a script where no judgment is needed. An agent that finds expertise missing can ask for a specialized agent. Each one is checked for forbidden content, goes through the same reviews and tests as product code, and is versioned and rolled back after repeated failure. Generated capabilities cannot change permissions, settings, hooks or rules, skip approvals, reviews or tests, install packages or make more capabilities. Details: [own skills and agents](docs/capabilities.md).

<details>
<summary><strong>How the engine and Claude Code work together</strong></summary>

```mermaid
flowchart TB
    subgraph CC["Claude Code"]
        S["Coordinating session"]
        HK["Hooks"]
        AG["Agents: planners, builders,<br/>reviewers, fixers"]
    end
    subgraph EN["DevPilot engine"]
        SC["Scheduler and tickets"]
        RV["Review cycles and final gate"]
        TI["Test impact and evidence"]
        GM["Working copies and commits"]
        DL["Delivery queue"]
        CP["Generated capabilities"]
        GD["Guards"]
    end
    ST[("Journal and snapshot<br/>.devpilot/state")]
    DB["Dashboard"]
    PR["GitHub or Azure DevOps"]
    S -->|"devpilot next"| SC
    SC -->|"agents to start"| S
    S --> AG
    AG --> HK
    HK --> GD
    HK -->|"results"| RV
    RV --> TI
    TI --> GM
    GM --> DL
    DL --> PR
    SC --- ST
    RV --- ST
    DL --- ST
    CP --- ST
    ST --> DB
```

</details>

Full reference of agents, skills and hooks: [agents, skills and hooks](docs/agents-and-skills.md).

## Core capabilities

Status: **Available** = in release 0.2.3, seen working in a real Claude Code session or covered by automated tests with the real engine, Git and test runners. **Experimental** = in the release, but verified only against a simulated service or only in part. **In development** = on `main`, not in a release yet. **Planned** = on the [roadmap](ROADMAP.md), not started.

<details open>
<summary><strong>Intelligent development</strong></summary>

| Capability | Status |
|---|---|
| Requirements, stack, architecture and plan from an idea, documents or existing code | Available |
| Epics, stories, tasks and micro-tasks with dependency-aware scheduling | Available |
| Concurrent agents in separate Git working copies | Available (release 0.2.3, where it is the default; on `main` only after a typed approval) |
| Concurrent agents in one working tree, with file ownership (the new default) | In development; Tested with scripted agents, not yet seen in a real session. See [branches and parallel work](docs/branches-and-workers.md) |
| Frontend, backend, database and integration builders | Available |
| A compact context package for each agent | Available |
| Planning again only what a changed requirement document affects | Experimental |
| Generated skills, agents and scripts | Experimental: generation by a real model not run yet |
| Model per agent role (`models` setting) | Experimental: implemented, not yet tested. Model choice by tier (`models.policy: auto`) is in development; Tested with scripted agents. See [workflows and models](docs/modes-and-models.md) |
| Project knowledge model, classification, automatic refresh, dependency graph, graph-based scheduling and requirement impact (`devpilot knowledge`, `devpilot graph`, `devpilot impact`) | In development; Tested with the command-line tool, not yet seen in a real session. See [knowledge and the dependency graph](docs/dependency-graph.md) |
| Design stages by their dependencies, design content checks, version dependencies and a deployment design (`design.lifecycle`, `design.checks`) | In development; Tested with scripted agents. See [design first](docs/design-studio.md#stages-by-their-dependencies) |
| Contracts across layers: data model drift, the code's API calls, breaking API changes and full-stack feature layers (`devpilot contract`) | In development; Tested with fixture projects. See [contracts across layers](docs/contracts.md) |

</details>

<details>
<summary><strong>Engineering quality</strong></summary>

| Capability | Status |
|---|---|
| Independent reviews per task: five cycles in 0.2.3; from 0.3.0 one clean review, and more only for findings and changes | Available (five cycles); release candidate 0.3.0 (one clean review) |
| Re-reviews that look only at a fix and what it affects | Available |
| Change-aware test selection and reuse of valid results | Available |
| Regression check of combined tasks; every check before delivery | Available |
| Secret check before each commit and push | Available |
| Wider review and every check for changes in sensitive areas (`review.expandOn`) | Available |
| Security reviewer in cycle 3 of a high-risk task, performance reviewer in cycle 4 of a performance task | In development: tested with scripted agents |
| Evidence ledger of test commands, results and exit codes | Available |
| Fixed responsibilities for each review cycle (R1 to R5) | In development: tested with scripted agents |
| Accessibility review agent, visual QA agent | In development |
| Bill of materials (CycloneDX 1.5 or SPDX 2.3), licence check and known-vulnerability audit of a project's dependencies: `devpilot sbom`, `devpilot licenses`, `devpilot audit-deps`. The audit runs no project code by default: Python packages are checked only where pinned exactly, and .NET only with `--allow-build-tools` | In development; Tested with recorded tool output. See [security scanning](docs/security-scanning.md) |
| Code, container, configuration and authentication scans, with an owner, a fix task and an independent re-review for each blocking finding (`devpilot security scan`, `devpilot security assign`) | In development; Tested with fixture files. The optional semgrep, trivy, checkov and gitleaks runs are simulated only. See [security scanning](docs/security-scanning.md#code-container-configuration-and-authentication-checks) |
| Test failure classes, retries of transient failures, flaky checks, measured metrics and verification levels (`reliability` settings) | In development; Tested. See [test reliability](docs/test-reliability.md) |
| Database migration governance: destructive migrations and changed migration history held for a typed approval, optional verification command (`devpilot migrations`) | In development; Tested with migration files written by the tests, never against a real database. See [database migrations](docs/migrations.md) |
| Development environment proposal (`devpilot env`) | In development; Tested: the proposed files are checked as text, none was started. See [development environment](docs/dev-environment.md) |

</details>

<details>
<summary><strong>Continuous delivery</strong></summary>

| Capability | Status |
|---|---|
| One verified commit per task | Available |
| Persistent delivery queue; work continues while a pull request waits | Experimental |
| Pull requests on GitHub and Azure DevOps | Experimental: tested against a simulated service, never live |
| CI/CD pipeline generation, CI failure tracking, deployment readiness (`devpilot ci generate`, `devpilot ci failures`, `devpilot readiness`, `devpilot contract`) | In development: tested with sample projects and faked hosts; no generated pipeline has run on a real CI host. See [CI/CD and readiness](docs/ci-cd-and-readiness.md) |

</details>

<details>
<summary><strong>Reliability and recovery</strong></summary>

| Capability | Status |
|---|---|
| Persistent project state; continuing after a crash or restart | Available |
| Continuing without typing "continue" | Available |
| Continuing after context compaction or `/clear` | Available |
| Detecting lost agents and starting their task again; no duplicate work | Available |
| Blockers and decisions with options and a recommendation | Available. Finer blocker classes are in development |

</details>

<details>
<summary><strong>Enterprise engineering</strong></summary>

| Capability | Status |
|---|---|
| Several developers on one plan (team mode) | Available, tested with two developers on a test remote |
| Git worktree isolation | Available in release 0.2.3, where every task gets one |
| Git worktree isolation only after a typed approval; commits and pushes on a protected branch only after their own typed approvals; no branch created or switched | In development; Tested, not yet seen in a real session. See [branches and parallel work](docs/branches-and-workers.md) |
| Typed approval gates for scope, acceptance, release and production; evidence gates for QA | Available |
| Settings that are part of the approval; organization-managed settings respected | Available |
| Hash-chained journal that finds edits and gaps | Available |
| `devpilot audit verify [--anchor <hash>]` (checks the chain, prints its head hash) and `devpilot audit export` (a redacted JSONL audit trail). Tamper-evident, not tamper-proof | In development; Tested. See [audit trail](docs/audit-trail.md) |
| Organization and project policies, security gate before delivery | In development; Tested with sample policies and recorded scans. See [policies](docs/policies.md) |
| Approval roles and separation of duties; policy rules for coding standards, architecture boundaries, branch and commit names, deployment environments, agent tools and fixture names | In development; Tested with sample policies. See [approval roles](docs/policies.md#approval-roles) |
| Workflow templates (`devpilot template`) | In development; Tested. See [workflow templates](docs/policies.md#workflow-templates) |
| Local extensions, disabled until you type the approval of their hash (`devpilot extension`) | In development; Tested. See [extensions](docs/extensions.md) |
| Sharing blockers, approvals and pull requests with the team (`team.share`, off by default) | In development; Tested with two developers on a test remote. See [several developers](docs/configuration.md#several-developers) |
| Configuration format 2 (`devpilot config migrate [--write]`); release 0.2.3 refuses a format 2 file | In development; Tested. See [going back](docs/updating.md#go-back) |

</details>

Each line with its evidence: [feature status](#feature-status) and [verification status](docs/verification-status.md).

## System architecture

<p align="center">
  <img src="assets/branding/architecture.webp" width="100%" alt="DevPilot target architecture: Claude Code plugin, VS Code extension and CLI or dashboard on top of the DevPilot core orchestration engine, which drives agent, Design Studio, review, testing and delivery engines over a persistent project intelligence store, connected to GitHub, Azure DevOps and the local workspace.">
</p>

This is the **target architecture** for Phases 1–4. What exists today:

| In the image | In the code (0.2.3 and `main`) |
|---|---|
| Claude Code plugin, CLI and dashboard | Available: skills, agents, hooks, the `devpilot` command-line tool and a local read-only dashboard |
| VS Code extension | In development (`extensions/vscode`): VSIX builds and installs; window tests pending |
| Core orchestration engine: workflow, scheduling, state, approvals, recovery | Available (`src/lib`) |
| Agent, review, testing and delivery engines | Available as modules of the one engine, not as separate services |
| Design Studio | In development |
| Persistent project intelligence | Available as journal, snapshot, evidence and generated capabilities under `.devpilot`. A versioned knowledge model is in development (`devpilot knowledge`) |
| GitHub, Azure DevOps | Experimental: simulated only |

There is one engine. The command-line tool, chat commands, dashboard and VS Code extension all read the same saved state. Details: [how it works](docs/architecture.md).

## VS Code companion extension

> [!NOTE]
> **In development.** The VSIX builds and installs into an isolated VS Code profile. The tests that need a VS Code window, and the screenshots, are still pending. It is not in a release or on the Visual Studio Marketplace yet.

The DevPilot extension for Visual Studio Code adds a DevPilot icon to the Activity Bar. Its sidebar shows the project's status, what needs you, agents, tasks, tests and delivery. It is a companion to the Claude Code plugin: it reads the state the plugin's engine saves and starts its read-only status service. It does not run Claude Code agents itself, and it can never approve anything; approvals are typed in Claude Code.

The Claude Code plugin and the VS Code extension are installed separately. Installing the plugin alone does not add an Activity Bar icon. In a clone of this repository, `node scripts/install.mjs` installs both: it shows each command and asks before running it. Use `--dry-run` to only see the commands, or `--plugin-only` / `--extension-only` for one part. Full guide: [the VS Code extension](docs/vscode-extension.md).

## Installation

### Requirements

| | Version |
|---|---|
| Claude Code | Terminal CLI or the VS Code extension. Tested with 2.1.223 (terminal) and 2.1.351 (VS Code) |
| Node.js | 20.11 or later |
| Git | 2.40 or later |
| Operating system | Native sessions on Windows 10. The test suite also passes in CI on Ubuntu and macOS; no native session ran there |

There is nothing else to install. DevPilot has no runtime dependencies.

### Install from a local folder (verified)

1. Get the plugin into a folder that stays in place: clone this repository, or unpack a release archive.

   ```bash
   git clone https://github.com/Chanukacnm/DevPilot.git
   ```

   For a release archive, compare its checksum with the one you were given first: `Get-FileHash <file>.zip` in PowerShell, `shasum -a 256 <file>.zip` on macOS and Linux.

2. In Claude Code, add the folder as a local marketplace and install the plugin:

   ```text
   /plugin marketplace add <path to the folder>
   /plugin install devpilot@devpilot-local
   ```

   The same from a terminal:

   ```bash
   claude plugin marketplace add <path to the folder>
   claude plugin install devpilot@devpilot-local
   ```

3. Start a new Claude Code session, open a project and run:

   ```text
   /devpilot:doctor
   ```

   It checks Node.js, Git, the session and, once a project is set up, its state and hooks.

The commands are the same on Windows, macOS and Linux.

> [!TIP]
> Claude Code can also add a marketplace directly from a GitHub repository, `/plugin marketplace add Chanukacnm/DevPilot`. This repository contains the marketplace file this needs, but this way of installing has not been tested yet.

### Update, roll back, uninstall

| Task | Commands |
|---|---|
| Update | Replace the folder's content with the new version (`git pull` in a clone), then `claude plugin marketplace update devpilot-local` and `claude plugin update devpilot@devpilot-local`. Start a new session |
| Roll back | Put the earlier version in the folder and run the same two commands. `plugin update` also installs an older version (seen with Claude Code 2.1.351) |
| Uninstall | `/devpilot:deactivate` in each project that used it, then `/plugin uninstall devpilot@devpilot-local` |

Project data in each project's `.devpilot` folder is never touched by updates. A newer version reads older data; an older version refuses newer data instead of damaging it. Details: [installing, updating and going back](docs/updating.md).

## Quick start

### A new project

```text
/devpilot:start A small web app where staff request leave and managers approve it
```

Say who uses it and what matters most. Planning agents write the requirements, technology choice, architecture and plan in `.devpilot/docs`. Then you get one list of questions and one approval. Type it, optionally with your own answer to a question:

```text
approve A-3
approve A-2 use PostgreSQL
```

That is all. Building starts, and you can do something else.

### An existing project

Open the project's top folder (it must have at least one commit) and give the goal:

```text
/devpilot:start Add CSV export to the reports page
```

The existing code is studied first. Its stack and conventions are kept, and nothing that already works is rebuilt. To bring in requirement documents or team rules:

```text
/devpilot:import docs/requirements.md
/devpilot:import CONTRIBUTING.md --instructions
```

Every statement gets an ID, and the plan must cover each requirement or say why not.

### Resuming after an interruption

```text
/devpilot:resume
```

The saved state is the truth about what is done. Finished tasks are not repeated; agents that were cut off start again. If another session still coordinates the project, DevPilot says so; `/devpilot:resume takeover` moves coordination to this session.

<details>
<summary><strong>All commands</strong></summary>

| Command | Purpose | Example |
|---|---|---|
| `/devpilot:start` | Set up the project, plan it and carry it through | `/devpilot:start A booking page for a sports club` |
| `/devpilot:init` | Set up without starting | `/devpilot:init` |
| `/devpilot:import` | Read requirements, or standing rules with `--instructions` | `/devpilot:import specs/prd.md` |
| `/devpilot:plan` | Show or change the plan | `/devpilot:plan add rate limiting to the API` |
| `/devpilot:execute` | Continue the approved plan | `/devpilot:execute` |
| `/devpilot:status` | Progress and what waits | `/devpilot:status` |
| `/devpilot:board` | Open the local dashboard | `/devpilot:board` |
| `/devpilot:decisions` | Open questions and approvals, with recommendations | `/devpilot:decisions` |
| `/devpilot:blockers` | What is stuck, with options and who has to act | `/devpilot:blockers` |
| `/devpilot:delivery` | Pull requests; `check`, `retry`, `amend` | `/devpilot:delivery check` |
| `/devpilot:capabilities` | Generated skills, agents and scripts | `/devpilot:capabilities` |
| `/devpilot:prototype` | Clickable prototype with made-up data | `/devpilot:prototype the approval screen` |
| `/devpilot:configure` | Change settings | `/devpilot:configure concurrency.maxWorkers 2` |
| `/devpilot:pause`, `/devpilot:stop`, `/devpilot:resume` | Pause; stop and release coordination; continue | `/devpilot:resume` |
| `/devpilot:activate`, `/devpilot:deactivate` | Turn on or off for this project | `/devpilot:activate` |
| `/devpilot:doctor` | Check installation and project | `/devpilot:doctor` |
| `/devpilot:report` | Final report: what was built, how it was checked, what is open | `/devpilot:report` |
| `/devpilot:help` | Short help | `/devpilot:help` |

Approvals are typed: `approve A-1`, `approve A-1 A-2`, `reject A-1`.

The skills use one program, `devpilot`, which is also useful directly: `devpilot status`, `devpilot tasks`, `devpilot show T7`, `devpilot log`, `devpilot metrics`, `devpilot urgent T7`, `devpilot hold T7`, `devpilot team`, `devpilot doctor`, `devpilot config`. Add `--json` for machine-readable output. All commands: [commands](docs/commands.md).

</details>

## Workflow modes

| Mode | What it does | Status |
|---|---|---|
| `autonomous` (default) | Plans, asks for one approval, then builds, reviews, tests and commits on its own | Available |
| `strict` | Asks before each task starts | Experimental: implemented, not yet tested |
| `advisory` | Plans only; changes no code | Experimental: implemented, not yet tested |
| Compact preparation | A small goal in an existing project gets a plan and plan review only | Available |
| Workflows `quick-fix`, `feature`, `full`, `enterprise`, `team`, `audit` and `recovery` (`devpilot mode set`, `devpilot mode recommend`) | Named sets of existing settings on the same engine. None turns off reviews, tests or approvals | In development; Tested with scripted agents |
| Model choice by tier (`models.policy: auto`) | A light, standard or strong model chosen from the work; the default `manual` asks only for models you name | In development; Tested with scripted agents |

Set the mode with `/devpilot:configure mode strict`. The mode and the workflow are part of what you approve. Details: [workflows and models](docs/modes-and-models.md).

## Configuration

Settings live in `.devpilot/config.json` in each project. Only differences from the defaults are stored. Change them with `/devpilot:configure` or `devpilot config set <key> <value>`; `devpilot config --effective` shows every value. Settings marked * are part of what you approve, so changing one asks for a new approval.

| Area | Setting | Default |
|---|---|---|
| Autonomy | `mode` * | `autonomous` |
| Concurrency | `concurrency.maxWorkers` * | 4 agents at once (1 to 200) |
| | `concurrency.reviewers`, `concurrency.testRunners` | 2 and 1 |
| Working copies | `workspace.strategy` * | `shared`: the project folder; `worktree` (one Git working copy per task) only after your typed approval. Release 0.2.3: `worktree` |
| Reviews | `review.cycles` * | 5 |
| | `review.earlyExit` * | off |
| | `review.blocking` * | critical, high, medium |
| | `review.attemptsPerFinding` * | 3, then you are asked |
| | `review.expandOn` * | auth, security, permissions, crypto, migrations, schemas, contracts, shared code |
| Tests | `tests.discover`, `tests.units` * | found in the project |
| | `tests.mappings` * | none |
| | `tests.deliveryScope` * | `all`: every check on the delivered content |
| Commits | `commits.auto` * | on |
| Pull requests | `delivery.*` * | off |
| Generated capabilities | `capabilities.enabled`, `capabilities.threshold` * | on, after 2 repetitions |
| Team | `team.enabled`, `team.remote`, `team.branch` * and other `team.*` | off |
| Blockers | `blockers.staleHours` | 24 |
| Dashboard | `dashboard.port` | 4680 |
| Dependency licences (`main`, not in a release yet) | `security.licenses.deny`, `security.licenses.review` | none; a list of licences to look at |
| Audit export (`main`, not in a release yet) | `audit.retentionDays` | 0: the export covers everything. The journal itself is never shortened |

Continuation is on by default; `continuation.enabled` turns it off. Credentials are never stored in settings. The full reference, with pull request routes and team settings: [settings](docs/configuration.md).

<details>
<summary><strong>Review cycles and change-aware testing in detail</strong></summary>

Each task needs at least `review.minReviews` independent reviews, 1 by default from 0.3.0, and is escalated after `review.maxRounds` rounds, 8 by default, while findings remain. Release 0.2.3 and projects set up with it use `review.cycles`, five by default, which later versions read as the older name. Reviews are always by agents that did not build the task and cannot change files. The first is a full review by `code-reviewer`. Later reviews read only what changed; a cycle in which nothing changed is a short confirmation with one focus. A change in a sensitive area is reviewed with its dependent files. Fixed responsibilities for each cycle, as in this table, are in development and tested with scripted agents:

| Cycle | Reviewer | What it looks at |
|---|---|---|
| 1 | `code-reviewer` | The whole task, against its requirements and acceptance criteria |
| 2 | `focused-reviewer` | Requirements, in what changed since cycle 1 |
| 3 | `focused-reviewer`, or `security-reviewer` for a high-risk task | Security |
| 4 | `focused-reviewer`, or `performance-reviewer` for a task about speed or load | Error handling, concurrency and regression risk |
| 5 | `focused-reviewer` | Final acceptance |

From cycle 2 on, a reviewer sees the difference between two snapshots, calculated by Git. If nothing changed, the cycle is a short confirmation. A change in a sensitive area (`review.expandOn`) also brings in the files that depend on it and runs every check. A finding moves from open to fixed to verified, and is reopened when the check fails; after three attempts you decide. You can accept the remaining risk of a review finding by typed approval; failing checks and unmet criteria cannot be accepted.

Testing:

- Builders are instructed to write the test for each acceptance criterion first. The engine requires passing checks for every criterion.
- For each check the engine follows imports, named files and your mappings, so it knows what can influence it. Followed precisely for JavaScript, TypeScript and Python; for other languages every check counts as affected unless you add `tests.mappings`.
- A saved result is reused only for exactly the same content, command, runtime version and named environment variables.
- When tasks were combined with newer commits, the branch is checked once with all of them. Before each pull request every check runs on exactly the delivered content.

Details: [how it works](docs/architecture.md#reviews).

</details>

<details>
<summary><strong>Pull requests and the delivery queue</strong></summary>

Pull requests are off until you turn them on with a provider, a repository and a route:

```json
{ "delivery": { "provider": "github", "authorized": true,
  "github": { "repository": "owner/name" },
  "routes": [{ "id": "main", "target": "main" }] } }
```

- Each verified task is one commit. Commits go to a persistent queue for their route.
- There is at most one open pull request per route, and it does not change while people review it. Development continues meanwhile.
- Approval is not merge. An approved pull request stays open until a person merges it; then the next one is created from the queue.
- Routes can depend on each other, for example `"waitsFor": ["dev"]`.
- DevPilot never approves, merges, force-pushes or edits a pull request, and never pushes tags.

| Provider | Credentials | Verification |
|---|---|---|
| GitHub (and GitHub Enterprise Server) | `GITHUB_TOKEN`, `GH_TOKEN` or the `gh` program | Tested against a local copy of the API, not live |
| Azure DevOps | `AZURE_DEVOPS_EXT_PAT`, `SYSTEM_ACCESSTOKEN` or the `az` program | Tested against a local copy of the API, not live |

Check access with `/devpilot:delivery check` before relying on it. Details: [settings](docs/configuration.md#pull-requests).

</details>

<details>
<summary><strong>Continuation and recovery</strong></summary>

| Situation | What happens |
|---|---|
| An agent or the background process finishes | The session is woken and runs the next step. Nobody has to type "continue" |
| A turn would end while work is ready | The stop hook says what to do next; it gives up after two attempts without progress, so it cannot loop |
| The conversation is compacted | A checkpoint is saved first; the next turn continues from the saved state |
| An agent fails or is cut off | Its task is started again, or becomes a blocker after repeated failure |
| The session crashes or the computer restarts | Run `/devpilot:resume`. Interrupted agents start again; finished work is kept |
| An approval, decision or pull request is pending | Only the tasks that need it wait |

Work continues only while Claude Code is open. DevPilot does not run when Claude Code is closed, the computer sleeps or the usage allowance is used up, and it cannot open hidden sessions.

</details>

### Dashboard

`/devpilot:board` opens a local, read-only dashboard that updates itself. The screenshot is real, from the engine running a made-up project with scripted agents:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dashboard-working-dark.webp">
    <img src="assets/screenshots/dashboard-working-light.webp" width="860" alt="DevPilot dashboard: four builder agents work on four tasks at the same time, one task is verified and in an open pull request, and one waits for a dependency.">
  </picture>
</p>

<details>
<summary>Later in the same project: a blocker, a decision and a queued delivery</summary>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/dashboard-overview-dark.webp">
    <img src="assets/screenshots/dashboard-overview-light.webp" width="860" alt="DevPilot dashboard: five of six tasks verified and committed, one pull request open with four tasks queued behind it, one blocker and a decision waiting for the user.">
  </picture>
</p>
</details>

It listens only on this computer and has no controls. More: [dashboard](docs/dashboard.md).

## Security and privacy

| Area | How it is handled |
|---|---|
| Approvals | Count only when you type them, or choose them in a dialog that shows the request. The scope, designs, deployments, weaker policies, accepted security risks, destructive migrations, changes to migration history and migration runs outside development, breaking API changes and extensions count only when typed. Bound to the exact scope shown. Agents cannot approve |
| Independent evidence | Changes are measured with Git, checks are run by the engine, and a review counts only when Claude Code reports that a separate agent finished |
| Your repository | No force push, history rewrite, reset, stash or branch deletion. Uncommitted changes of yours are never included or removed |
| Secrets | Every added line is checked before each commit and push; secrets are hidden in output and on the dashboard. Credentials come from the environment and are never stored. Detection knows common formats only |
| Saved state | A journal with an integrity check; `devpilot doctor` finds changes. Hooks refuse writes to it from agents and shell commands they recognize |
| Privacy | DevPilot sends nothing anywhere unless you turn on pull requests or team mode, and has no telemetry. Claude Code itself talks to Anthropic as always, and the planning agents (analyst, stack advisor, architect, planner) may search and read the web |
| Other plugins | DevPilot uses only its own state, rules and agents, and works beside other workflow plugins. After your approval it can turn another plugin off for this project in `.claude/settings.local.json`. It never changes settings your organization manages |

> [!WARNING]
> The hooks' checks of shell commands are text checks: a safeguard against mistakes and ordinary attempts, not a security boundary. Agents run with your rights. Use Claude Code's permission settings for real isolation. Known gaps are listed in [known limits](docs/limitations.md).

More: [security and privacy](docs/security.md), [SECURITY.md](SECURITY.md).

## Measured efficiency

All figures come from an internal benchmark whose scripts are not in this repository, with **scripted agents in place of the model**. They include the engine, Git, working copies, test runs and saved state, but **no model time and no tokens**. Medians of 3 runs unless stated; one Windows 10 laptop; small made-up projects.

| Comparison | Baseline | DevPilot | Difference |
|---|---|---|---|
| Every check after every cycle vs. only affected checks | 102 checks, 77.3 s | 22 checks, 44.8 s | 0.58 of the time; the same injected regression was found in every run |
| 1 worker vs. up to 4 | 50.7 s | 38.7 s | 0.76 of the time, with agent time fixed at 400 ms |
| Review assignment: full vs. fix-only vs. confirmation | 8,930 bytes | 3,119 / 2,262 bytes | about a third / a quarter |
| Preparation: full vs. compact | 5 agents, 11,120 bytes | 2 agents, 5,772 bytes | about half |
| Repeated work without vs. with a generated skill | 24 agents, 24.2 s | 30 agents, 30.8 s | **more**: making and reviewing the skill cost more than it saved in this small case |

A run on the 0.2.3 code gave identical counts and sizes; its times were 11 to 15 % longer on a busier machine. With real agents, which take minutes, the shares will differ. No token, cost or productivity figure is claimed: Claude Code does not report token use to plugins.

> [!CAUTION]
> Independent reviews with separate agents cost time and tokens (five cycles in 0.2.3; from 0.3.0 one clean review, more only for findings and changes). For a change of a few lines, plain Claude Code is faster. DevPilot pays off when there are several tasks, when mistakes are expensive, or when work should go on while you do something else.

## Feature status

Labels: **Native** = seen working in a real Claude Code session with real agents and a real model. **Tested** = automated tests with the real engine, Git and test runners, and scripted agents. **Simulated** = against a local copy of an external service. Native runs used Windows 10, Node.js 22, Git 2.40, Claude Code 2.1.223 and 2.1.351.

| Capability | Status |
|---|---|
| Requirements (PRD) from an idea, plan, plan review, one approval | Native |
| Existing-codebase analysis; work on an existing project | Native (small projects); larger code bases tested |
| Technology stack and architecture stages | Tested |
| Epics, stories, tasks, micro-tasks; dependency-aware scheduling | Tested; scheduling seen natively |
| Concurrent agents in separate working copies | Native (two tasks side by side; four at once only in tests). Now used only after a typed approval; the default, one shared working tree, is tested |
| Five independent review cycles per task | Native |
| Change-only reviews of fixes | Tested |
| Change-aware test selection and reuse | Native |
| Regression check of combined tasks; checks before delivery | Tested |
| One verified local commit per task | Native |
| Continuing without typing "continue" | Native |
| Recovery after a crash | Native |
| Continuing after context compaction or `/clear` | Tested |
| Conflicts between tasks | Tested |
| Blockers, decisions, approval gates for QA, acceptance, release, production | Tested |
| Generated skills, agents and scripts | Tested; discovery by a new session seen natively; generation by a real model not run |
| Pull requests: GitHub, Azure DevOps, delivery queue | Simulated. Never run against the real services |
| Local dashboard | Tested; not opened inside VS Code during a native run |
| Design Studio: requirements, prototype, architecture, data and API designs | Tested with scripted agents; not run with a real model |
| Knowledge model, dependency graph and impact | Tested; not seen in a real session |
| Policies and the security gate before delivery | Tested with sample policies and recorded scans |
| CI/CD pipeline generation, deployment readiness | Tested; no generated pipeline has run on a real CI host. CI failure tracking simulated |
| Bill of materials, licence check, dependency audit, audit trail | Tested with recorded tool output and sample journals |
| Code, container, configuration and authentication scans; finding owners, fix tasks and re-review | Tested with fixture files and scripted agents |
| semgrep, trivy, checkov and gitleaks | Simulated: hand-written reports only. No tool was run |
| Test failure classes, retries, flaky checks, measured metrics | Tested |
| Migration governance, development environment proposal | Tested; never run against a real database or started with Docker |
| Contracts across layers; design stages by dependencies, content checks, deployment design | Tested with fixture projects and scripted agents |
| Dashboard cards and VS Code sections for approvals, plan, testing, graph, security, team, policies and readiness; drawn Mermaid diagrams | Tested; not seen in a real VS Code window |
| Approval roles, policy rules, agent tool limits, workflow templates, extensions, configuration format 2, team sharing | Tested |
| Team coordination | Tested with two developers on one test remote |
| Beside another workflow plugin | Native |
| Installation, update, rollback | Native (Claude Code 2.1.351) |
| macOS and Linux | Tested: the full test suite passes in CI; no native session |
| Token counts | Not available: Claude Code does not report them to plugins |
| Automatic merging of pull requests | Left out by design: people merge |

Each line with its evidence: [verification status](docs/verification-status.md).

## Verification and release status

| | |
|---|---|
| Release | 0.2.3 (verified); 0.3.0 release candidate, not yet installed or seen in a real Claude Code session |
| Automated tests | The full suite passed on the release candidate in a local run on Windows 10 with Node.js 22.21.1. GitHub Actions runs it on Windows, Ubuntu and macOS with Node.js 20, 22 and 24 for every pull request and for `main` |
| Demonstrations | Six scripted end-to-end demonstrations passed: `node examples/demo/run-demo.mjs` |
| Independent review | Acceptance audits of security, core engine, Git and delivery, and requirements; seven review rounds of the session guard |
| GitHub Actions | All nine jobs (Windows, Ubuntu and macOS with Node.js 20, 22 and 24) pass on `main`. The earlier runs failed for three reasons, all fixed: the capability sandbox on Node.js 20, line ends on Windows checkouts, and a start-time comparison in one test on macOS and Linux |
| Suitable for | Local and private use |
| Not yet | A public release: a licence, a decision on publication, and live tests with real GitHub and Azure DevOps pull requests need the owner |

Main limits: work stops while Claude Code is closed; tokens are not counted; secrets are found by their form only; test impact is precise for JavaScript, TypeScript and Python only; the shell guards are text checks. All of them: [known limits](docs/limitations.md).

The demonstrations run the real engine, Git, tests and saved state in temporary made-up projects, with scripted agents and a simulated pull request service. They use no tokens: `node examples/demo/run-demo.mjs`.

<details>
<summary><strong>Where things are stored</strong></summary>

| Path in your project | Contents | Committed? |
|---|---|---|
| `.devpilot/config.json` | Your settings | No |
| `.devpilot/docs/` | Requirements, stack, architecture, plan, prototype | No |
| `.devpilot/state/` | The journal and its snapshot: the truth about the work | No. Never edit it by hand |
| `.devpilot/evidence/` | Test commands, results and exit codes | No |
| `.devpilot/worktrees/` | One working copy per running task, only after your approval of task worktrees or from an earlier version | No. Check it before deleting `.devpilot`: it may hold unfinished work |
| `.devpilot/checks/` | Temporary check copies for the checks of the combined result, removed after each run | No |
| `.devpilot/capabilities/` | Generated skills, agents and scripts, in their own repository | No |
| `.claude/skills/devpilot-*`, `.claude/agents/devpilot-*` | Activated generated skills and agents | Your choice |
| Your branch | One commit per verified task | Yes, that is the product |

DevPilot adds `/.devpilot/` and `/.claude/settings.local.json` to `.git/info/exclude`, so they stay out of commits without changing your `.gitignore`.

Repository layout: `.claude-plugin/` manifest and local marketplace, `agents/`, `skills/`, `hooks/`, `bin/` command-line tool, `src/lib/` engine, `src/providers/` GitHub, Azure DevOps and a simulated service, `src/dashboard/`, `schemas/`, `examples/`, `scripts/`, `tests/`, `docs/`, `extensions/vscode/` (in development), `assets/` branding and screenshots.

</details>

## Development roadmap

DevPilot is built in four phases. Status comes from the code and its tests, not from plans. No completion percentages are given.

| Phase | Focus | Status |
|---|---|---|
| **1. Core reliability** | Persistent orchestration, concurrency, recovery, reviews, incremental testing, continuous delivery | Mostly available in 0.2.3. Review-cycle roles, blocker classes, progress states, test failure classes, retries and flaky checks are in development; the GitHub Actions run passes on `main`; pull requests are experimental |
| **2. Full-Stack Design Studio** | Requirements, interactive design, architecture, database design, models, APIs, design-to-code | In development, including design stages by their dependencies, the deployment design and contracts across layers. Requirements and the clickable prototype are available |
| **3. Intelligent automation** | Adaptive skills, specialized agents, project intelligence, dependency analysis, model selection, context optimization | Context packages and test impact available; generated skills and agents experimental; model choice by tier, the knowledge model, the dependency graph, project classification and requirement impact in development; the rest planned |
| **4. Enterprise engineering** | Team collaboration, security, compliance, policies, CI/CD, auditability, extensibility | Team mode, worktrees, approval gates and secret checks available; dependency, code, container, configuration and authentication scans, policies with approval roles, the security gate, the audit trail, migration governance, workflow templates, extensions, team sharing, CI/CD generation and deployment readiness in development; the rest planned |

Details per phase: [ROADMAP.md](ROADMAP.md).

## Documentation

| Guide | |
|---|---|
| [Getting started](docs/getting-started.md) | New and existing projects, what to do while it works |
| [Installing, updating and going back](docs/updating.md) | Release archives, updates, rollback, removal |
| [Commands](docs/commands.md) | Chat commands and the command-line tool |
| [Settings](docs/configuration.md) | Every setting, pull request routes, team mode |
| [How it works](docs/architecture.md) | Engine, task states, reviews, tests, sessions |
| [Agents, skills and hooks](docs/agents-and-skills.md) | Reference of every part Claude Code loads |
| [Dashboard](docs/dashboard.md) | What it shows and how it is protected |
| [Own skills and agents](docs/capabilities.md) | Generated capabilities and their limits |
| [How the figures are calculated](docs/progress.md) | Progress, readiness and evidence figures |
| [Security and privacy](docs/security.md) | Protections and what leaves your machine |
| [Design first, then full stack](docs/design-studio.md) | The Design Studio: design stages, approvals, versions and visual checks (in development) |
| [Workflows and models](docs/modes-and-models.md) | Workflows for each kind of work, and model choice by tier (in development) |
| [Security scanning](docs/security-scanning.md) | Bill of materials, licences, known vulnerabilities, and code, container, configuration and authentication checks (in development) |
| [Policies and the security gate](docs/policies.md) | Organization and project policies, approval roles, workflow templates and the security gate (in development) |
| [Audit trail](docs/audit-trail.md) | Verifying the journal and exporting an audit trail (in development) |
| [Test reliability](docs/test-reliability.md) | Failure classes, retries, flaky checks and measured metrics (in development) |
| [Knowledge and the dependency graph](docs/dependency-graph.md) | Project knowledge, the graph, scheduling, context and impact (in development) |
| [Contracts across layers](docs/contracts.md) | Model drift, API calls, breaking API changes and full-stack features (in development) |
| [CI/CD and readiness](docs/ci-cd-and-readiness.md) | Generated pipelines, CI failures and deployment readiness (in development) |
| [Database migrations](docs/migrations.md) | Destructive migrations, migration history and verification (in development) |
| [Development environment](docs/dev-environment.md) | A proposed local environment (in development) |
| [Extensions](docs/extensions.md) | Local tools added to a project after your approval (in development) |
| [Troubleshooting](docs/troubleshooting.md) | Common problems and their solutions |
| [Known limits](docs/limitations.md) | What it cannot do |
| [Verification status](docs/verification-status.md) | How each capability was verified |
| [Claude Code features used](docs/claude-code-capabilities.md) | Native capabilities the plugin relies on |
| [VS Code extension](docs/vscode-extension.md) | The companion extension: install, views, commands, security (in development) |
| [Roadmap](ROADMAP.md) | The four phases and their status |
| [Brand](assets/branding/BRANDING.md) | Logo, colours and image use |
| [Changelog](CHANGELOG.md) | Changes by release |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). In short: no runtime dependencies, decisions belong in the engine and are proven by a test, and every change comes with a test that fails without it. Questions and bug reports: [GitHub issues](https://github.com/Chanukacnm/DevPilot/issues). Security problems: privately, as described in [SECURITY.md](SECURITY.md).

## Licence

No licence has been chosen for this repository yet.

<p align="center">
  <img src="assets/branding/icon.png" width="56" alt="DevPilot icon">
</p>
