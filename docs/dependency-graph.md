# Knowledge and the dependency graph

> **Experimental.** The knowledge model, the dependency graph and the impact answers are covered by unit and command-line tests only. None of it has been seen working in a real Claude Code session yet. The links between elements come from IDs written in documents and plans, so a link nobody wrote down is not in the graph. [How each capability was verified](verification-status.md) will list it once there is evidence.

## What DevPilot knows about the project

`devpilot knowledge refresh` records what DevPilot has learned about the project in `.devpilot/knowledge/model.json`, with up to ten earlier versions in `.devpilot/knowledge/history/` (fewer when together they would pass 16 MB; the newest is always kept). The file is checked against `schemas/knowledge.schema.json` when it is read; a damaged file is not used.

Each fact has a kind (structure, modules, stack, conventions, architecture, components, models, contracts, schemas, tests, builds or decisions) and names its evidence: the files it was derived from, each with its SHA-256. Before a fact is shown, its evidence is checked again. A fact whose evidence changed is marked **stale** and is never passed on as current. A refresh derives again only what is stale or new; the rest is kept as it was.

How it is stored and checked:

- Every file a fact names is listed once in the model, with its SHA-256; facts refer to that list. The closure of a test is stored once, as its evidence, so the file stays small when many tests read the same files.
- A file is hashed again unless its size and modification time are still the ones recorded with its hash. Those are recorded only for a file that had not changed for two seconds when it was hashed, so a write in the same moment is not missed. Any other change of size or time means the file is read and hashed.
- Evidence that leads outside the project, by `..`, an absolute path or a link, is never current.
- Values are redacted like everything else DevPilot writes: a token in a package script or a password in `ARCHITECTURE.md` is not stored.

```
devpilot knowledge            what is recorded, and what is stale (read only)
devpilot knowledge refresh    derive again what changed, and record a new version
```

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
```

The dashboard serves the same data, read only, at `GET /api/graph`. It never refreshes the knowledge. It checks the knowledge on every request, and builds the graph again only when the knowledge (its version, or which facts are stale or outdated), the saved state or the design manifest changed.

## How impact is worked out

Anything that needs a changed node is affected. A task whose code changed also changes the design elements it builds, so a change to the data task reaches the screen task that uses the same entity. Tests whose recorded closure is stale or uncertain count as affected by every change.

Where the graph cannot map a change, the answer gets wider, never narrower:

- a file that no task, test or design names widens to everything in its module (`scope module`);
- a file outside every module, or an ID the graph does not know, widens to everything (`scope all`).

## Where DevPilot uses it

- **Test selection** may add the tests of verified tasks that the graph reaches from the task under test. It never removes a test the selection already chose.
- **Review** of a change lists the other tasks the graph reaches, under "Also affected, by the dependency graph". The review scope is not made smaller.
- **Design revisions.** When a design gate's artifacts get a newer version than the one approved, DevPilot lists the approvals given for the old version and the tasks whose design elements changed, and says so once on the activity log (`design.recheck`). It only lists: holding the tasks and asking for approval again stay with the gate check, and no approval is changed. The list clears when the newest version is approved.

## Limits

- Links come from IDs in documents: `endpoints` on a component, `$ref` schema names in the API description matched to DTO names, and `AC-n:` lines in `ARCHITECTURE.md` that name other IDs on the same line. Anything else is not linked.
- A deployment file is treated as depending on every module.
- When the list of project files changes, every test fact becomes stale until the next refresh.
- The dashboard page does not draw the graph yet; only the endpoint serves it.
