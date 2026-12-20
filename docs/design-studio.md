# Design first, then full stack

> **In development** (not in release 0.2.3). **Evidence: Tested.** Stages, gates and versions are tested with scripted agents, and the previews at the dashboard server; none of it has run with a real model, and the table at the end says which parts are still being built. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

Before anything is built, DevPilot can design what the user will see, the data behind it and the contracts between the parts, and ask you to approve each of them. Builders then work against the approved versions, and reviewers check the code against them.

## The lifecycle

```mermaid
flowchart TD
    R["requirements<br/>(analyst)"] --> RR["requirements-review"]
    RR --> G1{{"Gate: requirements"}}
    G1 --> I{"Graphical interface?"}
    I -->|yes| UX["ux-design<br/>(ux-designer)"]
    UX --> UR["ux-review<br/>(design-reviewer)"]
    UR --> G2{{"Gate: design"}}
    I -->|no| SK["ux-design and ux-review skipped,<br/>with the reason"]
    G2 --> ST["stack<br/>(stack-advisor)"]
    SK --> ST
    ST --> AR["architecture (architect)<br/>data-model (data-architect)"]
    AR --> AV["architecture-review<br/>(architecture-reviewer)"]
    AV --> G3{{"Gate: architecture"}}
    G3 --> P["plan (planner)"]
    P --> PR["plan-review"]
    PR --> G4{{"Gate: plan"}}
    G4 --> B["build, review, test, deliver"]
    G2 -. "reject A-n with a change" .-> UX
    G3 -. "reject A-n with a change" .-> AR
```

- A stage that fails its review goes back to its agent with the findings, as the other planning stages do today.
- In an existing project, discovery comes first. The design covers only the screens that are new or change, and reuses the existing design system and components. An unrequested redesign is a high finding in the review.
- Projects that were already in progress when you update keep the stages they had.

### Stages by their dependencies

> **In development** (not in release 0.2.3). **Evidence: Tested.** This lifecycle is covered by automated tests with scripted agents only, and it is off unless you turn it on. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

With `design.lifecycle` set to `dependencies` (`devpilot config set design.lifecycle dependencies` before planning starts), the design stages run by what each one builds on instead of one after the other:

```mermaid
flowchart TD
    RR["requirements-review<br/>(gate: requirements)"] --> UX["ux-design"] --> UR["ux-review<br/>(gate: design)"]
    RR --> ST["stack"] --> AR["architecture"]
    AR --> DB["database"] --> DM["domain-model"] --> API["api-design"]
    AR --> DEP["deployment"]
    UR --> AV["architecture-review<br/>(gate: architecture)"]
    API --> AV
    DEP --> AV
    AV --> P["plan"]
```

- The database, the domain and models, the API and integrations and the deployment each get a stage. `database` and `domain-model` are run by `data-architect`; `api-design` and `deployment` by `architect`.
- A stage starts when every stage it depends on is done (or skipped by the skip rules) and that stage's gate is approved. Stages that do not depend on each other start together, as far as `concurrency.maxWorkers` allows. After the requirements are approved, for example, the UI design runs beside the stack and the architecture.
- The architecture review waits for the approved UI design, so the contracts are checked against the screens before the plan.
- No stage is passed over. Only the existing skip rules skip one: the UI stages without a graphical interface, and the database (as the data model) when nothing is stored.
- A rejected design opens again only the stage and what depends on it. Architecture work that does not depend on the UI design stays.
- A stage whose agent was lost starts again: the session's agents are taken back as before, and a stage still marked running without a live agent is put back on the next pass.
- Without the setting, or with `sequential`, nothing changes.

## Artifacts

| Artifact | Made by | Files | IDs |
|---|---|---|---|
| Requirements | `analyst` | `PRD.md` | FR-n, NFR-n, SEC-n, AC-n |
| UI design | `ux-designer` | `design/prototype/index.html`, `design/screens.json`, `design/components.json`, `design/tokens.json` | S-n screens, C-n components |
| Architecture | `architect` | `ARCHITECTURE.md`, `diagrams/*.mmd` (and `.svg`), `adr/ADR-n.md` | ADR-n |
| Data | `data-architect` | `DATABASE_DESIGN.md`, `models.json`, `er.mmd` | E-n entities, D-n DTOs |
| API | `architect` | `api/openapi.json` or `API_CONTRACTS.md` | API-n endpoints |
| Deployment (in development) | `architect` | `deployment/deployment.json`, `deployment/DEPLOYMENT.md` | none |

The agents write working copies under `.devpilot/docs/`. When a stage is finished, the engine stores a numbered version under `.devpilot/artifacts/`, with a hash of every file and a `manifest.json` that lists versions and approvals. `.devpilot/` is excluded from Git, so designs are not pushed unless you export them with `/devpilot:design export`.

The deployment design names the environments, the topology (each part, where it runs and what it connects to), the configuration by name only, and the rollout and rollback steps. Its check refuses a setting with a value, default or example, an assignment such as `NAME=value` in the notes, a part in an unknown environment and a missing rollout or rollback. It is approved with the architecture. Nothing is deployed in design. In the sequential lifecycle the architect may write it; in the dependency lifecycle it has its own stage.

### What each version is built on

> **In development** (not in release 0.2.3). **Evidence: Tested.** Version dependencies and stale notes are covered by automated tests only. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

Each new version in `manifest.json` records in `dependsOn` the current version of each artifact it is built on, for example a UI design version 2 built on requirements version 3. When one of those gets a newer version, the current versions built on the older one, and what is built on them, get a `stale` note naming the newer version. The note changes no status or approval. The review stage of the gate lists stale versions, and the dashboard shows the note beside the status. Versions recorded before this have no `dependsOn` and are read as before.

### Static content checks

> **In development** (not in release 0.2.3). **Evidence: Tested.** The checks are covered by automated tests only; they read files, and do not render the prototype or run anything. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

| Checked | What it looks for |
|---|---|
| PRD | The sections Objectives, Users and roles, Functional and Non-functional requirements, User stories, Business rules, Acceptance criteria, Security and privacy, Data, Integrations, Constraints, Assumptions, Open decisions and Exclusions, recognised by their headings. A section may say "Not applicable: <reason>". An existing project may write an amendment instead (a first heading with "Amendment"; Objective of the change, Changes, Impact on what exists, Acceptance criteria, Security and privacy, Open decisions, Exclusions) |
| Design system | Colour (light and dark), type, spacing, icon, layout and interaction tokens, declared breakpoints, and states for each component |
| Prototype | Each screen after the first is referenced outside its own `data-screen` marker; each declared state has a `data-state` element; `prefers-color-scheme` and the `#theme=`/`#screen=` fragment on `hashchange`; a viewport meta tag and a width media query; `<html lang>`; with forms, the five `data-form-state` values and `aria-invalid`; a label for each field and alt text for each image; the made-up-data banner |

Each report also says what it did not check: click paths in a browser, states inside each screen, contrast, focus order, keyboard use and the layout at each width. By default (`design.checks` not set, or `report`) the problems go to the review stage under "Static checks by DevPilot" and are stored with the version. With `design.checks` set to `enforce`, they send the work back to its agent, as the other design checks do.

The prototype is one HTML file with made-up data. It loads nothing over the network and shows "Prototype with made-up data. Nothing here is saved." on every screen. It has desktop, tablet and mobile layouts, light and dark themes, the loading, empty, error, success and permission states, and a switch between roles.

## Viewing the design

The [dashboard](dashboard.md) and the [VS Code extension](vscode-extension.md#design-studio) show the stored versions. Both read them from the project's local status service and show them as untrusted content, because an agent wrote them.

| Where | What |
|---|---|
| Dashboard, **Design Studio** | Each artifact with a version selector, its status and the approval it waits for. The prototype in a frame, with Desktop (1280), Tablet (834) and Mobile (390) widths, Light and Dark, and a screen selector. Screens with their requirements and the tasks that build them, the design system's components and tokens, and coverage: screens, entities and endpoints in total, planned and verified |
| Dashboard, **Architecture Studio** | Architecture, data model and API with their versions. SVG diagrams as pictures; Mermaid diagrams drawn by the built-in renderer (see [Diagrams](#diagrams)), with their source text beside them. Decisions, entities and DTOs from `models.json`, and endpoints from `openapi.json` (method, path, operationId, authentication) with their tasks |
| Dashboard, both studios | For each artifact: its versions, the change summary of the version shown, the summary the engine stored with it, and the findings of its design review next to it (see [Versions and change summaries](#versions-and-change-summaries)) |
| VS Code, **Design Studio** view | Requirements (PRD), UI/UX designs (screens), design system, architecture, data model and API, each with its version and approval status, its versions with their change summaries, and its design review with the findings of the latest round. A screen or file opens a preview panel with the same device, theme, screen and version controls, the change summary and review findings, and per screen "approved vs implemented": the tasks that build it and the latest visual-test screenshot, or "no visual test yet" |

How the files are served:

- Only a file listed in the manifest for that version is served, at `/artifact/<id>/<version>/<path>`, and only while its content still has the recorded SHA-256. Anything else, including `..` in any spelling, answers 404.
- Every artifact answer carries `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; ...`. The sandbox has no `allow-same-origin`, so a prototype's scripts run in an opaque origin: they cannot call the dashboard's API, read its page or reach anything on the network. The frames that show prototypes are sandboxed the same way.
- SVG is shown only through `<img>`, which runs no script. Markdown and Mermaid are served as plain text; a Mermaid file asked for with `?view=svg` comes drawn (below).
- Approving is never done from these views. They show the text to type, for example `approve A-3`; the extension can copy `approve A-3` or `reject A-3 <your words>` for you to paste into Claude Code.

### Diagrams

> **In development** (not in release 0.2.3). **Evidence: Tested.** The renderer and the change summaries are covered by unit and server tests only, and have not been seen in a real browser or VS Code window. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

DevPilot draws Mermaid diagrams with a small renderer of its own (`src/lib/diagram.mjs`, no dependency and nothing fetched). The status service runs it on the stored file after checking its hash, when the file is asked for as `/artifact/<id>/<version>/<file>.mmd?view=svg`. The dashboard shows the drawing through `<img>`, and the VS Code preview frames it like any artifact, under the same sandbox policy.

| Diagram | Drawn |
|---|---|
| `flowchart` or `graph` (architecture, data flow) | Nodes with their label and shape, links (`-->`, `---`, `-.->`, `==>`, longer forms) with their labels, `&` groups and several statements on a line, in the direction given. Groups (`subgraph`) are named in a note under the drawing, not drawn as boxes |
| `sequenceDiagram` | Participants and actors, messages with their arrow kind, `autonumber`, notes, and `loop`, `alt`, `opt`, `par`, `critical` and `break` blocks with their `else` parts |
| `erDiagram` | Entities with their attributes and keys, and relationships with their cardinality and label |

Every label is escaped and clipped, so text such as `<script>`, `javascript:` or `onload=` stays text. The drawing has no script, no link, no style sheet and no external reference; colours, classes and click actions in the source are never applied, and a note says so. A diagram larger than 64 KB, with a line longer than 1,000 characters or more than 150 nodes, 300 links, 30 participants, 300 messages or 60 entities, or of any other kind (for example `pie` or `classDiagram`), is not drawn: it is shown as its Mermaid source with the reason. The layout is simple and does not try to match Mermaid's own; an `.svg` the agent stored beside the `.mmd` is shown instead when there is one.

### Versions and change summaries

`/api/design` gives each version what changed since the version before it, from the manifest and never from file contents in the answer:

- **Files** added, removed or changed, by their recorded hash.
- **IDs** added, removed or changed in the version's JSON files: screens, components, entities, DTOs and other objects with an ID such as `S-1`, and OpenAPI operations by their `operationId` or `x-id`. An ID counts as changed when its definition differs. When a file is no longer as it was recorded, the IDs are not compared and the summary says so.

Only the ten newest versions of an artifact are compared, and each list is cut at 200 entries with the count of the rest. Each artifact also carries its **design review**: the review stage of its gate, the number of rounds, the verdict and the findings of the latest round (severity, title, what was expected, what was found, the correction), and the remarks the review passed on to the next stage.

### What a prototype can rely on

The previews tell the prototype what to show through the fragment of its address, so changing it does not reload the page. Both values are optional; a prototype should listen for `hashchange`.

| Fragment | Meaning |
|---|---|
| `#theme=light` or `#theme=dark` | Show the light or the dark theme. Without it, follow `prefers-color-scheme` |
| `#screen=S-2` | Show screen S-2, the element with `data-screen="S-2"` |
| `#theme=dark&screen=S-2` | Both, written as URL search parameters |

The device widths are the frame's width (1280, 834 and 390 pixels), so the prototype's own media queries decide the layout. A prototype that needs anything from outside its one file will not show it: the policy allows only inline styles and scripts and `data:` images and fonts.

## Gates

After a review passes, DevPilot asks for approval of the reviewed version, with an ID such as `A-3`. Nothing after the gate starts until you answer.

- Approve: type `approve A-3` in the chat.
- Ask for changes: type `reject A-3` and what should change, for example `reject A-3 S-4 needs a filter by status`. The stage runs again with your words as guidance, is reviewed again and asks for approval again.

Only text you type counts, as with every approval in DevPilot. Agents, skills, the dashboard and the editor cannot approve. An approved version that changes later, by hand or by a revision, needs a new approval before the work that depends on it goes on.

`/devpilot:design` shows the artifacts, their versions and which approval each is waiting for.

## Projects without a graphical interface

The requirements stage says whether the product has a graphical user interface. A backend service, library, command line tool or infrastructure has none: `ux-design` and `ux-review` are then skipped and the reason is recorded. The `ux-designer` can also return "skipped" itself when it finds no interface to design.

## Traceability

The plan's tasks name the IDs they build: screens, components, entities, DTOs, endpoints and ADRs. A builder's assignment includes the approved version of each, and the reviewers check the code against it. A screen, entity or endpoint that no task covers needs a reason in the plan, as an uncovered requirement does today.

Two reviewer focuses join the review cycles of tasks with screens:

- `visual-qa` compares the screen with the approved prototype screen. It uses screenshots when the project has its own way to render, for example a Playwright script, and otherwise reads the code. It reports measured differences only, and never claims a pixel-perfect match.
- `accessibility-reviewer` checks semantics, labels, keyboard use, focus, contrast, ARIA and motion.

## Checking the built UI against the design

> **In development** (not in release 0.2.3). **Evidence: Tested.** The comparison, selection and findings below are covered by automated tests with generated images; no real browser, Playwright script or other screenshot command has been run against a real project. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

DevPilot does not bundle a browser. A check of kind `visual` runs the project's own screenshot command, for example a Playwright script that the stack stage set up:

```json
{ "id": "screens", "kind": "visual", "command": ["node", "scripts/screenshots.mjs"], "screens": "auto", "threshold": 0.02, "viewports": [1280, 834, 390] }
```

`threshold` (0 to 1, default 0.02) is the share of pixels that may differ. `viewports` (default 1280, 834 and 390) are the widths. With `inputs`, the check names the project's frontend files; without them, common frontend files (components, pages, styles, HTML, CSS, JSX, TSX, Vue, Svelte) count.

The command gets these environment variables and must write one `<S-n>-<width>.png` per screen and width into `DEVPILOT_VISUAL_OUT`:

| Variable | Value |
|---|---|
| `DEVPILOT_VISUAL_OUT` | An empty folder under `.devpilot/artifacts/visual-tests/<task>/<run>/` |
| `DEVPILOT_VISUAL_SCREENS` | The screen IDs to take, such as `S-1,S-3` |
| `DEVPILOT_VISUAL_VIEWPORTS` | The widths, such as `1280,834,390` |
| `DEVPILOT_VISUAL_SCREENS_FILE` | The approved `screens.json`, with the route of each screen |
| `DEVPILOT_VISUAL_PROTOTYPE` | Set only when the expected images are made: the approved prototype file to render instead of the product |

- **Expected images.** The same command renders the approved prototype once per approved version, into `.devpilot/artifacts/visual-tests/expected/`. They are made again for a new approved version or a changed screenshot script. A render that fails is not kept.
- **When it runs.** For a task that names screens, with those screens, and for a change to a frontend file, with every approved screen. Otherwise it is skipped and the reason is recorded. Without an approved UI design it is skipped too. A result is reused while the files, the approved design version, the screens, the widths and the threshold stay the same.
- **Comparison.** Images must be 8-bit RGB or RGBA PNG files without interlacing. Other files are refused as "unsupported PNG"; they are not guessed at. A pixel differs when a channel differs by more than 16. Images of different sizes are a layout difference, with both sizes. Each comparison is written to `result.json` (screen, width, measured share, threshold, pass, expected and actual files), and pixels that differ are marked red in a `.diff.png`.
- **Findings (being connected to the test step).** A share above the threshold is a medium "visual difference" finding with the files as evidence, so the fix cycle corrects it. Above three times the threshold, or with a different size, it is high and must be fixed. You can accept the risk of a medium one; it is raised again only if it grows. A screenshot command that fails, or a missing or unsupported image, fails the check.

Results are measured shares of pixels. DevPilot never reports a screen as pixel-perfect.

## Full-stack completion

A feature is finished only when every layer it needs is finished and verified: interface, API, data, model and integration. A screen that still shows made-up data, a button that does nothing, a placeholder endpoint or a fake success response is a high finding in review. Reports keep built, accepted, pull request approved, merged and in production apart.

## What is verified and what is planned

| Part | State |
|---|---|
| Agent definitions (`ux-designer`, `design-reviewer`, `data-architect`, `architecture-reviewer`, `visual-qa`, `accessibility-reviewer`) and the extended builder and reviewer rules | Written. Checked only for structure by the repository check. No real run yet |
| `/devpilot:design` skill | Written. No real run yet |
| Stages, gates, interface detection, artifact versions and plan traceability in the engine | Being built, with automated tests |
| Stages by their dependencies (`design.lifecycle`), version dependencies and stale notes, static content checks (`design.checks`) and the deployment design | In development; Tested. No real run with agents yet |
| Design views in the dashboard (Design Studio, Architecture Studio) and the artifact server | Built, with automated tests of the server's rules; the page was rendered in headless Edge with a project made by the engine |
| Design Studio view and preview panel in VS Code | Built, with automated tests of the tree, the panel's policy and its messages. Not yet run in a real VS Code window |
| Mermaid drawn by the built-in renderer, version change summaries and review findings in both views | In development; Tested: unit and server tests only, including labels that try to inject markup. Not yet seen in a real browser or VS Code window |
| Screenshot comparison as a test kind (`visual`), its selection and the contract check helper | Being built, with automated tests on generated images. No real browser run yet |
| Visual findings in the fix cycle, `visual-qa` and `accessibility-reviewer` review cycles | Connected in the engine, with an automated end-to-end test on generated images: a must-fix difference goes to a fixer and closes when the screen matches, an accepted medium difference is not raised again while it does not grow, the final cycle of a screen task goes to `visual-qa` (its packet lists the result and image paths) and the architecture and edge-case cycles of frontend work to `accessibility-reviewer`. No real run with agents yet |
| Visual results in the previews | Built, with automated tests: `/api/design` gives each screen its latest result per width from `.devpilot/artifacts/visual-tests/<task>/<run>/result.json` (share, threshold, verdict, time), and `/visual/` serves only the images such a result names. The dashboard's "approved vs implemented" column and the VS Code screen nodes show it. Not yet seen in a real browser or VS Code window |

See also [agents and skills](agents-and-skills.md) and [security](security.md).
