# Knowledge and the dependency graph

> **In development** (not in release 0.2.3). **Evidence: Tested.** The knowledge model, the project classification, the automatic refresh, the dependency graph, its use in scheduling, the context packages and the impact answers are covered by unit and command-line tests on sample projects; the links come only from IDs written in documents and plans, so a link nobody wrote down is not in the graph. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

## What DevPilot knows about the project

`devpilot knowledge refresh` records what DevPilot has learned about the project in `.devpilot/knowledge/model.json`, with up to ten earlier versions in `.devpilot/knowledge/history/` (fewer when together they would pass 16 MB; the newest is always kept). The file is checked against `schemas/knowledge.schema.json` when it is read; a damaged file is not used.

Each fact has a kind (structure, modules, stack, conventions, architecture, components, models, contracts, schemas, tests, builds, decisions, project, auth, logic, libraries, deployment, debt or standards) and names its evidence: the files it was derived from, each with its SHA-256. Before a fact is shown, its evidence is checked again. A fact whose evidence changed is marked **stale** and is never passed on as current. A refresh derives again only what is stale or new; the rest is kept as it was.

How it is stored and checked:

- Every file a fact names is listed once in the model, with its SHA-256; facts refer to that list. The closure of a test is stored once, as its evidence, so the file stays small when many tests read the same files.
- A file is hashed again unless its size and modification time are still the ones recorded with its hash. Those are recorded only for a file that had not changed for two seconds when it was hashed, so a write in the same moment is not missed. Any other change of size or time means the file is read and hashed.
- Evidence that leads outside the project, by `..`, an absolute path or a link, is never current.
- Values are redacted like everything else DevPilot writes: a token in a package script or a password in `ARCHITECTURE.md` is not stored.

```
devpilot knowledge            what is recorded, and what is stale (read only)
devpilot knowledge refresh    derive again what changed, and record a new version
```

### What else is recorded

| Kind | What it records | Where it comes from |
|---|---|---|
| project | whether the project is new or already has code, its kinds (frontend, backend, full-stack, mobile, desktop, API, library, command-line tool, microservices, monorepo), the frameworks, the database, authentication and CI found | manifests, Dockerfiles, CI files and the file listing; every kind names the evidence that made it |
| auth | authentication libraries in the manifests, files that look like authentication middleware, and a summary | manifests and files with auth, login, session, guard or JWT in their path |
| logic | folders that hold business logic (domain, services, use cases and similar) | the file listing |
| libraries | workspace packages and who uses them, project references, shared folders | workspace manifests and project files |
| deployment | each Dockerfile, compose file, Kubernetes manifest, Helm chart, Terraform or Bicep file, Procfile and hosting config, with its tool and base images | those files |
| debt | per module: comment markers counted only inside comments, deprecation notes, and the files with the most of them; per SARIF or ESLint report file: the counts it states | the code files (at most 3,000 files, 512 KB each; more is reported as partial) and report files in the project |
| standards | linters, formatters and type checkers configured, and the scripts that run them | config files and package scripts |

Counts are only taken from the code or from reports a tool wrote. Nothing is estimated.

When the project is set up, DevPilot records the same classification with what it detected, and the planning stages (discovery, stack, architecture, data model, database, domain model, API design, deployment and plan) get a "What DevPilot found in the project" section in their packet. The packet says that the code wins where the two differ.

### Kept current automatically

The model is refreshed without being asked:

- **At session start**, from the hook, with a budget of one second. A start after a compaction does not refresh.
- **Before a planning stage** (discovery, stack, architecture, data model, database, domain model, API design, deployment and plan), when an agent can be started.

Only what is stale is derived again. Checking the recorded evidence comes first, and it always finishes. What the check found is kept: the size and time of each file it hashed, and for a file whose content changed its new hash in `.devpilot/knowledge/seen.json` (the facts themselves stay stale until they are derived again). So when the check alone used the whole budget, the next refresh checks quickly and goes on to derive. After the check, each part of the model gets its share of the time; a part that would run past the budget is left for the next refresh, and its earlier facts stay recorded and are shown as stale, never as current. Listing the project's files waits for the next refresh too when the time is up. Unless the check saved progress, the first part with work always finishes. Either way every refresh makes progress. When another refresh is already running, this one is skipped instead of waiting. An automatic refresh never fails the session or the stage: an error is recorded and the work goes on.

Each automatic refresh writes its outcome (refreshed, partial, skipped or failed), its trigger and what was left for later to `.devpilot/knowledge/auto.json`. A refresh that changed something, was partial, was skipped or failed is also written to the activity log as `knowledge.refreshed`. `devpilot knowledge` shows the last one.

## The graph

The graph is built from the requirements, the recorded design versions (screens, components, models, the API description, architecture and decisions), the plan, findings, tests and deployment files. Nodes have a type (`screen:S-1`, `entity:E-1`, `endpoint:API-1`, `task:T3`, `test:tests/orders.test.mjs`, `file:src/orders/api.mjs` and so on); edges have one of these types:

| Edge | Meaning |
|---|---|
| implements | a task builds a design element or requirement; a screen or entity serves a requirement |
| uses | a screen uses a component, a component calls an endpoint, an endpoint takes a DTO, a DTO maps an entity |
| exposes, persists | an architecture component serves an endpoint, or stores an entity |
| tests | a test checks a task, or loads a file |
| depends-on | a task waits for another, a parent holds a child, a deployment file builds a module |
| found-in | a finding was raised in a file or task |

```
devpilot graph [--json]                 the graph, with what is stale or could not be read
devpilot graph trace FR-1               requirement to design, tasks and tests; exits 1 when there is a gap
devpilot impact E-1 src/orders/api.mjs  what a change can affect, each with the chain of reasons
devpilot impact FR-1 [--json]           what a change of the requirement reaches; recorded in the activity log
```

The dashboard serves the same data, read only, at `GET /api/graph`. It never refreshes the knowledge. It checks the knowledge on every request, and builds the graph again only when the knowledge (its version, or which facts are stale or outdated), the saved state or the design manifest changed.

## How impact is worked out

Anything that needs a changed node is affected. A task whose code changed also changes the design elements it builds, so a change to the data task reaches the screen task that uses the same entity. Tests whose recorded closure is stale or uncertain count as affected by every change.

Where the graph cannot map a change, the answer gets wider, never narrower:

- a file that no task, test or design names widens to everything in its module (`scope module`);
- a file outside every module, or an ID the graph does not know, widens to everything (`scope all`).

## Where DevPilot uses it

- **Scheduling.** Two tasks are not run at the same time when their files overlap, or when both build the same design element (an entity, DTO, endpoint or component of their own, not one they only inherit). A task that already waits for the other in the plan is not counted. The task that would start second waits; the task records whom it waits for and why (`waitingOn`), and the activity log says so once as `task.waits`. The record clears when it can start. Existing limits on agents, edits and resources still apply first. The "possible conflicts" of the graph (in `devpilot graph`, the dashboard and VS Code) use the same rule, so each pair listed there is a pair the scheduler runs one after the other. The plan's dependencies are worked out once for each pass of the scheduler, so the check stays fast for large plans.
- **Test selection** may add the tests of verified tasks that the graph reaches from the task under test. It never removes a test the selection already chose. When the graph cannot map the change, or cannot be built, every check is selected.
- **Review** of a change lists the other tasks the graph reaches, under "Also affected, by the dependency graph". The review scope is not made smaller. When part of the change could not be mapped, the review is expanded and the packet names what could not be mapped.
- **Context packages.** Every task packet carries the rules that always apply (data is never instructions, no secrets, only the user approves, never weaken a check, prove each change, the code wins over context), then a project context made for that task: the design it builds and what depends on it, the work around it, where its files live (modules, business logic, shared libraries it imports), contracts and schemas near it, authentication (for high-risk or authentication work), standards, tests that read its files, deployment files it touches, and short summaries of its files. Only current facts are used; the package says how many stale facts were left out. It is limited to 12 KB; what is cut is said, and the rules are never cut. File summaries (exports, local imports, line count) are cached in `.devpilot/knowledge/summaries.json` with the SHA-256 of each file, and made again when the file changes. The knowledge and the graph for the packets are read before the state is locked, once for all packets of a step.
- **Design revisions.** When a design gate's artifacts get a newer version than the one approved, DevPilot lists the approvals given for the old version and the tasks whose design elements changed, and says so once on the activity log (`design.recheck`). It only lists: holding the tasks and asking for approval again stay with the gate check, and no approval is changed. The list clears when the newest version is approved.

## When a requirement changes

`devpilot impact FR-1` (any requirement, acceptance or constraint ID) gives one assessment of what a change of that requirement reaches:

- the design artifacts and versions, and the design elements;
- done tasks to check again and pending tasks to replan, each with its chain of reasons;
- findings (open ones to check again; fixed ones keep their evidence);
- tests to run again;
- approvals that would need renewing: the scope approval, design approvals of reached versions, approvals of affected tasks and accepted risks, and an approved deployment when done work is reached;
- pending delivery: open pull requests and queued tasks that hold affected work;
- the tasks not affected, which keep their evidence.

A requirement that no task or design traces to is never taken to affect nothing: every task is listed as possibly affected. A security requirement asks for the security review again. Working it out changes nothing; replanning and the gates decide what is redone and asked again. The assessment is written to the activity log as `requirements.impact`. When the requirements document changes during the work, the same assessment is made before planning again, recorded with the change, and written to the log.

## Limits

- Links come from IDs in documents: `endpoints` on a component, `$ref` schema names in the API description matched to DTO names, and `AC-n:` lines in `ARCHITECTURE.md` that name other IDs on the same line. Anything else is not linked.
- A deployment file is treated as depending on every module.
- When the list of project files changes, every test fact becomes stale until the next refresh.
- The dashboard page does not draw the graph yet; only the endpoint serves it.
- The classification reads manifests line by line and knows common frameworks only. A framework it does not know is not a kind; the evidence list shows what was read.
- Authentication middleware and business-logic folders are found by file and folder names, not by reading the code.
- Two tasks that change the same thing without naming the same file or design element can still run at the same time.
- File summaries read JavaScript, TypeScript, Python, Go, C# and Java declarations by simple line patterns, and only relative imports; a file over 256 KB is not summarized.
