# Design stages by their dependencies, content checks, version dependencies and the deployment design

> **Experimental.** Everything recorded here is covered by automated tests only.

## Context

The design-first stages ran strictly one at a time, so independent design work, such as the UI design and the architecture, waited for each other. The data model, the domain model and the API had no stages of their own. The content of a PRD, a design system and a prototype was asked for in prompts but never checked. Artifact versions did not record which version of another artifact they were built on, and there was no deployment design.

## Decision

- **Configuration.** Two optional settings in the `design` section, both without a default so that existing configurations and their approval fingerprints stay as they are:
  - `design.lifecycle`: `sequential` (when not set) or `dependencies`.
  - `design.checks`: `report` (when not set) or `enforce`.
  `devpilot config set design.lifecycle <value>` sets the stages again while no stage has started, as a workflow change does.
- **Stages.** In the `dependencies` lifecycle the stages are `database`, `domain-model`, `api-design` and `deployment` instead of `data-model`, and each stage record carries `needs` (the stages it waits for) and `writes` (the artifacts it records). A stage is ready when every stage in `needs` is done or skipped and that stage's gate is approved. `readyStages(d)` returns every ready stage; `nextStage(d)` returns the first and `dispatchStage` starts the first, for existing callers. `dispatchStages` starts every ready stage within the worker limit. Starting again from a stage (`replan`) resets that stage and what depends on it, not every later stage. Only the existing skip rules skip a stage; `database` follows the rule of `data-model`.
- **Recovery.** `reapWorkers` puts back a stage that is marked running without a live agent, adding an attempt and emitting `stage.recovered`.
- **Checks.** `src/lib/design-checks.mjs` reads the PRD sections (with "Not applicable: <reason>" and an amendment form for existing projects), the design system and the prototype, and the deployment design. The content reports are stored on the stage (`checks`) and on the artifact version, and listed in the packet of the gate's review stage. With `enforce` their problems send the work back. The deployment check always sends the work back.
- **Artifacts.** A new artifact `deployment` (`deployment/deployment.json`, `deployment/DEPLOYMENT.md`, gate `architecture`) and a new schema `deployment.schema.json`. A new version records `dependsOn: [{ id, v }]` for the artifacts it is built on (`UPSTREAM` in `artifacts.mjs`), and may record `checks`. A new version of an artifact adds `stale: { id, v, via?, at }` to the current versions built on an older one, directly or through another artifact.

## Consequences

- Projects that do not set the new settings run exactly as before.
- In the `dependencies` lifecycle several stage agents can run at once. They share the same worker limit as builders and reviewers.
- The architecture review waits for the approved UI design, so contracts are checked against the screens before the plan.
- A stale note changes no status or approval: it informs the review and the views.

## Compatibility

- `manifest.json` keeps `version: 1`. Versions without `dependsOn` are read as having none; `designOverview` gives an empty list and a null `stale` for them.
- The state's stage records gain optional fields (`needs`, `writes`, `checks`). Records without them behave as before.
- `nextStage` and `dispatchStage` keep their signatures and results in the sequential lifecycle.
- New event type: `stage.recovered`.
