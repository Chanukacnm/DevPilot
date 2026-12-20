# DevPilot roadmap

<p align="center">
  <img src="assets/branding/roadmap.webp" width="100%" alt="DevPilot Phases 1 to 4: the workflow Requirements and PRD, Design, Plan, Approve, Build, 5 Reviews, Test, PR and Deliver around the orchestration engine, and the phases Core Reliability, Full-Stack Design Studio, Intelligent Automation and Enterprise Engineering.">
</p>

DevPilot is built in four phases on one engine. The image shows where the product is going. The tables below show where it is: each status comes from the code and its tests, not from plans. No completion percentages are given, because tasks differ too much in size for a percentage to mean anything.

| Status | Meaning |
|---|---|
| **Available** | In release 0.2.3. Seen working in a real Claude Code session, or covered by automated tests with the real engine, Git and test runners |
| **Experimental** | In the release, but verified only against a simulated service or only in part |
| **In development** | On `main`, not in a release yet. The evidence for each is in [verification status](docs/verification-status.md) |
| **Planned** | Agreed, not started |

How each available capability was verified: [verification status](docs/verification-status.md).

## Phase 1: Core reliability

Persistent orchestration, concurrency, recovery, reviews, incremental testing and continuous delivery.

| Capability | Status |
|---|---|
| One engine and one saved state for the command-line tool, chat commands, hooks and dashboard | Available |
| Atomic task claims, heartbeats, detection of lost agents, coordinator lease | Available |
| Continuing without typing "continue"; recovery after a crash, restart or compaction | Available |
| Five independent review cycles; re-reviews of only what changed | Available |
| Change-aware testing with reuse of valid results; checks before delivery | Available |
| One verified commit per task | Available |
| Delivery queue and pull requests on GitHub and Azure DevOps | Experimental: simulated service only, never live |
| Fixed responsibilities for each review cycle (R1 to R5), with risk-based security and performance reviewers | In development: tested with scripted agents |
| Blocker classes and failure classification | In development |
| Test failure classes, retries of transient failures with a time budget, flaky checks, measured metrics and verification levels | In development; Tested. See [test reliability](docs/test-reliability.md) |
| Progress states through merge | In development |
| Passing GitHub Actions run on Windows, Ubuntu and macOS | Done on `main`: all nine jobs pass |

## Phase 2: Full-Stack Design Studio

Requirements, interactive design, architecture, database design, models, APIs and full-stack implementation against approved designs.

| Capability | Status |
|---|---|
| Requirements (`PRD.md`) with stable IDs | Available |
| Clickable prototype with made-up data | Available, outside the approval flow |
| Technology stack and architecture documents | Available (Markdown) |
| Frontend, backend, database and integration builders | Available |
| UI/UX design stage: prototype, screens, components, design tokens | In development |
| Architecture diagrams, decision records, data model, API contracts | In development |
| A typed approval gate per design, stored versions, revisions | In development |
| Design-first as the default for new setups (`devpilot init --no-design` to turn it off) | In development |
| Traceability from requirements to screens, entities, endpoints, tasks and tests | In development |
| VS Code companion extension with an Activity Bar view | In development |
| Design and architecture previews in the dashboard and VS Code | In development: built and tested, not yet seen in a real VS Code window |
| Visual QA agent and accessibility review agent | In development |
| Visual QA and contract checks of the built system against the design | In development: screenshot comparison tested with generated images, no real browser run yet |
| Design stages by their dependencies, design content checks, version dependencies with stale notes, and a deployment design | In development; Tested with scripted agents. See [design first](docs/design-studio.md#stages-by-their-dependencies) |
| Contracts across layers: data model drift, the code's API calls, breaking API changes approved by a typed approval, full-stack feature layers | In development; Tested with fixture projects. See [contracts across layers](docs/contracts.md) |
| Mermaid diagrams drawn by a built-in renderer, change summaries for each design version, design review findings in both views | In development; Tested. Not yet seen in a real VS Code window |
| A reference full-stack application built end to end in real Claude Code | Planned |

## Phase 3: Intelligent automation

Adaptive skills, specialized agents, project intelligence, dependency analysis, model selection and context optimization.

| Capability | Status |
|---|---|
| Generated skills, agents and scripts from repeated work, reviewed, versioned and rolled back | Experimental: generation by a real model not run yet |
| A compact context package for each agent | Available |
| Change-aware test impact from imports and mappings | Available |
| Planning again only what a changed requirement document affects | Experimental |
| Model per agent role | Experimental: implemented, not yet tested |
| Model choice by tier from the work and its risk (`models.policy: auto`) | In development; Tested with scripted agents |
| Dependency graph across requirements, designs, contracts, tasks and tests, with impact on approvals | In development; Tested. See [knowledge and the dependency graph](docs/dependency-graph.md) |
| Versioned project knowledge model | In development; Tested |
| Project classification at setup, automatic knowledge refresh, graph-based scheduling, test selection and review scope, context packages from the graph, requirement impact (`devpilot impact`) | In development; Tested with the command-line tool, not yet seen in a real session |

## Phase 4: Enterprise engineering

Team collaboration, security, compliance, policies, CI/CD, auditability and extensibility.

| Capability | Status |
|---|---|
| Several developers on one plan, with a shared worker limit and handoffs | Available, tested with two developers on a test remote |
| Git worktree isolation | Available |
| Typed approval gates for scope, acceptance, release and production; evidence gates for QA | Available |
| Secret check before each commit and push | Available |
| Hash-chained journal that finds edits and gaps | Available |
| Journal verification against a recorded head hash, and a redacted audit export | In development; Tested. Tamper-evident, not tamper-proof |
| Bill of materials (CycloneDX 1.5, SPDX 2.3), licence check and dependency vulnerability audit | In development; Tested with recorded tool output |
| Code, container, configuration and authentication scans, with finding owners, fix tasks and independent re-review | In development; Tested. The optional semgrep, trivy, checkov and gitleaks runs are simulated only. See [security scanning](docs/security-scanning.md#code-container-configuration-and-authentication-checks) |
| Versioned policy files that a project cannot weaken | In development; Tested. See [policies](docs/policies.md) |
| Approval roles, separation of duties, and policy rules for coding standards, architecture boundaries, branch and commit names, deployment environments, agent tools and fixture names | In development; Tested with sample policies |
| Database migration governance | In development; Tested, never against a real database. See [database migrations](docs/migrations.md) |
| Development environment proposal (`devpilot env`) | In development; Tested. See [development environment](docs/dev-environment.md) |
| Sharing blockers, approvals and pull requests with the team (`team.share`) | In development; Tested with two developers on a test remote |
| Configuration format 2 and `devpilot config migrate` | In development; Tested |
| Workflows: quick fix, feature, full project, enterprise, team, audit, recovery | In development; Tested with scripted agents |
| CI/CD pipeline generation for GitHub Actions and Azure Pipelines | In development; Tested. See [CI/CD and readiness](docs/ci-cd-and-readiness.md) |
| Deployment readiness states and deployment artifacts | In development: readiness states, and a deployment design artifact in the design stages. DevPilot never deploys |
| Workflow templates (`devpilot template`) | In development; Tested. See [workflow templates](docs/policies.md#workflow-templates) |
| Local extensions, disabled until you type the approval of their hash (`devpilot extension`) | In development; Tested. See [extensions](docs/extensions.md) |

## Not planned

- Merging pull requests automatically. People merge.
- Running while Claude Code is closed, or opening hidden sessions.
- Counting tokens: Claude Code does not report them to plugins.

Suggestions and questions: [GitHub issues](https://github.com/Chanukacnm/DevPilot/issues).
