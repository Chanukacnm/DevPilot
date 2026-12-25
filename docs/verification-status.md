# How each capability was verified

Each capability has one of these labels. A label names the strongest evidence there is, and the ones below it hold too unless the line says otherwise.

| Label | Meaning |
|---|---|
| **Native runtime verified** | Seen working in a real Claude Code session with the plugin loaded, with real agents and a real model. |
| **Tested** | Automated tests run the real engine, Git, files and test runners. Scripted functions stand in for the agents, so the model's own behaviour is not part of the test. |
| **Simulated** | Works against a simulated service or a local copy of its interface. Nothing was sent to the real service. |
| **Implemented** | The code is there, but no test or run covers it. |
| **Not verified** | Not tested in any way listed here. |

Environment of the native runs: Windows 10, Node.js 22.21.1, Git 2.40, Claude Code 2.1.223 (terminal) and 2.1.351 (the one VS Code ships), model Sonnet. The plugin was loaded with `--plugin-dir` and, after installation, from its installed release.

## Capabilities

| Capability | Label | What the evidence shows, and what it does not |
|---|---|---|
| Start from an idea: requirements, plan, plan review, one approval | Native runtime verified | A short idea became a plan, an independent plan review and a single approval request. That native run covered the review logic of the planning stages as it was before R1. R1 rewrote how a planning-stage review result is applied (`applyReview`: stored verdicts, review findings SF-n, carried-forward findings), and that new logic has not been seen running natively since; it is tested only (see the stage findings line below). |
| Work on an existing project | Native runtime verified | The native runs added to an existing repository and left its code unchanged. Larger code bases are tested only. |
| Agents by role (planner, reviewers, builders) | Native runtime verified | The plugin's own agent types ran and returned results that the engine accepted. |
| Several agents at once in separate working copies | Native runtime verified | Builders and reviewers of two tasks ran side by side. Tasks that change the same file ran one after the other, as they should. Four at once was not reached natively. Separate working copies now need a typed approval. |
| Several agents at once in one working tree (the default now) | Tested | Builders on separate files at once, tasks with overlapping or unknown files one after the other, commits limited to each task's files, delivery from the checked-out branch. Not yet seen in a real session. |
| Review findings of planning stages (SF-n): stored verdicts, carried-forward findings, review status, accepting the remaining ones with a typed approval (`devpilot findings`, `devpilot stage accept`) | Tested | Scripted planning agents (`tests/r1-stage-findings.test.mjs`), the status service, the dashboard card and the VS Code overview drawn from a real overview (`tests/r1-interfaces.test.mjs`). Not yet seen natively. |
| Decision model: one ID (A-n) in every interface with the earlier D-n kept as an alias, superseded decisions, provenance, `DECISIONS.md` | Tested | Unit, command-line and dashboard tests (`tests/r1-decisions.test.mjs`). Not yet seen natively. |
| Typed approvals for a commit and for a push on a protected branch, asked as their own requests; a scope approval never allows them | Tested | Engine and command-line tests, including `devpilot branch allow-protected` (`tests/r1-branch-policy.test.mjs`, `tests/r1-interfaces.test.mjs`). Not yet seen natively. |
| Branch continuity: work goes on on the checked-out branch, pull requests come from it and never from a branch to itself, no branch is created or switched, task worktrees only after a typed approval | Tested | Engine, delivery and command-line tests with the simulated pull request service, and demonstration D from the developer's own branch. Not yet seen natively. |
| The hook's refusal of commands that create, switch, rename or delete a branch, or make a worktree | Tested | Hook tests run the real hook on about three hundred spellings, including shell and PowerShell quoting, here-documents, substitutions, variables and the forge commands, for the coordinating session, an untracked agent and a DevPilot agent, with harmless counterparts and time limits on long inputs (`tests/r1-safety.test.mjs`). Reviewed independently several times. It is a best-effort check of the command text inside Claude Code's tools, not operating-system enforcement; what it does not see is listed in `docs/limitations.md`. Not yet seen natively. |
| Five independent reviews for each task | Native runtime verified | Each task had five recorded reviews before its commit. |
| Reviews that look only at what changed | Tested | Shorter review packets are measured in the benchmarks. |
| Change-aware test selection and reuse of results | Native runtime verified | Checks ran, and those the change could not affect were skipped. Precision on large projects is measured, not proven. |
| Verified local commits, one for each task | Native runtime verified | Each task became one commit after its checks and reviews passed. |
| Work goes on without typing "continue" | Native runtime verified | The native runs needed no manual "continue". Continuing after `/clear` or compaction is tested only. |
| Recovery after a crash | Native runtime verified | A session was killed while two reviewers ran. The next session found them lost, started their reviews again and finished both tasks with the saved state intact. |
| Conflicts between tasks | Tested | Demonstration E and the tests cover them. Not run natively. |
| Blockers with risks and owner, decisions with consequences, superseded findings | Tested | Demonstration F raises a blocker and releases it with a decision. Not run natively. |
| Later phases: live integration, user acceptance, release readiness, production | Tested | Gates of these kinds are tested; they never hold back implementation. No real acceptance or release was run. |
| Operating modes beside other plugins (standalone, exclusive, coexistence, restricted) | Tested | Demonstration E and the activation tests use made-up plugin configurations. Coexistence was also seen natively (see below). |
| Approvals typed by the user, refused when they come from an agent | Tested | The native runs used typed approvals. Approval dialogs were not run natively. |
| Protection of saved state and hooks (file tools and shell commands) | Tested | The hooks ran in the native sessions. Attempts to bypass them were tested only. |
| Generated skills, agents and scripts (capabilities) | Tested | Demonstration C and the tests make, review, test, activate and reuse one, with scripted agents. |
| Claude Code finds an activated generated skill or agent | Native runtime verified | A skill and an agent that the engine had generated and activated were listed by a new Claude Code session in that project (2.1.351). Making them with a real model was not run natively. |
| Pull requests on GitHub and Azure DevOps | Simulated | Tested against local copies of their interfaces. Never run against the real services. |
| Continuous delivery: a stable first pull request, the second made without asking | Simulated | Demonstration D, with the simulated service. |
| Status figures: objective, fixes, re-tests, invalidated evidence, verified commits, release readiness, last checkpoint | Tested | Counted from a prepared state and from a driven project. Not yet seen in a native run. |
| Wake-up conditions kept as records and read after a restart | Tested | The records are written by the engine and the stop decision and read by a new session. Not yet seen in a native run. |
| Dashboard | Tested | Its server and pages are tested. Not opened inside VS Code during a native run. |
| Working beside another orchestration plugin | Native runtime verified | In a native run the plugin found another orchestration plugin that the organization keeps on, said so, and worked beside it. That the other plugin's own work is unaffected was not checked in the same run. |
| Organization-managed settings and instruction precedence | Tested | Managed folders are simulated by a test folder. |
| Installation, update and rollback | Native runtime verified | In the real user configuration with Claude Code 2.1.351: installed 0.1.0 from a local folder, updated to 0.2.0, went back to 0.1.0 (with `plugin update`, then with `uninstall --keep-data` and `install`) and forward to 0.2.0 again. After each step a new session loaded the expected version and `devpilot doctor` found no problems. The other plugins were unchanged. |
| Desktop and chat notices | Tested | |
| Team coordination through shared claims, workstream skills and handoffs | Tested | Two developers on one test remote. Not run with two real people or two real machines. |
| Token counts | Not verified | Claude Code does not report token use to plugins. Sizes and counts are reported instead. |
| macOS and Linux | Tested | The full test suite passes in CI on Ubuntu and macOS with Node.js 20, 22 and 24, and locally in a Linux container with Node.js 20. No native Claude Code session was run on them. |
| The CI baseline of `main` before R1 | Tested | Commit `542a7d1` (pull request 7) passed all nine jobs: Windows, Ubuntu and macOS, each with Node.js 20, 22 and 24 ([run 18](https://github.com/Chanukacnm/DevPilot/actions/runs/51657872490), attempt 4). Earlier attempts failed only because GitHub had no macOS runner for a job; those jobs ran no step, and nothing in the code was changed for them. This run says nothing about R1, whose changes came later and are checked by the run of their own pull request. |
| Git submodules and Git LFS | Not verified | |
| Knowledge model, dependency graph and impact | Tested | Command-line and unit tests on sample projects. Not yet seen in a real session; links come only from IDs written in documents and plans. |
| Organization and project policies, security gate before delivery | Tested | Sample policies, recorded scan output and a simulated pull request service. Not checked against real organization policies. |
| CI/CD pipeline generation | Tested | The generated files are checked for stages, permissions and the absence of deployment steps. No generated pipeline has run on a real CI host. |
| CI failures of a delivered pull request | Simulated | Check results come from the simulated pull request service and a local copy of the GitHub interface. Azure DevOps builds are not read yet. Never run against a real host. |
| Deployment readiness and API contract check | Tested | Readiness states and the route check are tested on sample projects. DevPilot never deploys; no real deployment was checked. |
| Design Studio (requirements, prototype, architecture, data and API designs) | Tested | Stages, gates and versions are tested with scripted agents, and the previews at the dashboard server. Not yet run with a real model; the VS Code previews were not opened in a real window. |
| Bill of materials, licence check, dependency audit | Tested | npm audit, pip-audit and dotnet reports are tested with recorded output; other lockfiles are listed as not parsed. Not yet run against many real projects. |
| Audit trail verification and export | Tested | Hash chain checks and redacted export are tested. Tamper-evident, not tamper-proof. |
| Workflows and model choice by tier | Tested | Scripted agents (`tests/modes.test.mjs`). Not yet run with a real model. |
| Test failure classes, retries, time budget, flaky checks, measured metrics, verification levels | Tested | Unit tests and small scripted checks on sample projects. Not yet seen in a real session. |
| Migration governance | Tested | Migration files written by the tests; the verification command is a test script. Never run against a real database. |
| Development environment proposal | Tested | The proposed files are checked as text; none was started with Docker or opened in a dev container. |
| Code, container, configuration and authentication scans; finding owners, fix tasks and re-review | Tested | Fixture files and the engine with scripted agents. Not yet run against many real projects. |
| semgrep, trivy, checkov and gitleaks | Simulated | Hand-written reports through an injected runner. No tool was run; command lines and report formats are unverified. |
| Project classification, automatic knowledge refresh, graph-based scheduling, context packages, requirement impact | Tested | Command-line and unit tests on sample projects. Not yet seen in a real session. |
| Model drift, API calls, breaking API changes, feature layers | Tested | Fixture projects. Not yet run on a real project. |
| Design stages by dependencies, content checks, version dependencies, deployment design | Tested | Scripted agents. Not yet run with a real model. |
| Dashboard cards, VS Code sections, Mermaid drawing, version summaries | Tested | Dashboard server and Node tests of data and safety. The dashboard was also loaded in a real browser (headless Microsoft Edge, 1280 and 420 pixels, light and dark) for a sample project with real engine data: every card was drawn, with no script errors. For R1 it was loaded again the same way for three throwaway projects run by the engine: branch and target, the shared working tree, the source and target of each pull request, a route waiting for another route's pull request, review findings of planning stages with an accepted risk, decisions by A-n, workers, blockers, evidence and readiness were shown, and so were the states while connecting, after the dashboard stopped, and with an unreadable state journal. Restrictions show only as a status word and an activity line. The VS Code window tests have not run. |
| Approval roles, separation of duties, policy rules, agent tool limits | Tested | Sample policies; the tool limits through the hook in tests. Not seen with real agents. |
| Configuration format 2 and migration; workflow templates; extensions | Tested | Unit and command-line tests. No extension was used in a real session. Release 0.2.3 refuses a format 2 file: its schema allows only format 1. |
| Sharing blockers, approvals and pull requests with the team | Tested | Two developers on a test remote; not two real machines. |

See [limitations.md](limitations.md) for what each capability cannot do.
