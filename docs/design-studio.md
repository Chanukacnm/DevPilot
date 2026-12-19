# Design first, then full stack

> **New in the next release; being verified.** This page describes how the design-first workflow is meant to work. None of it has been seen working in a real Claude Code session yet, and parts are still being built. [How each capability was verified](verification-status.md) will list each part once there is evidence for it.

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

## Artifacts

| Artifact | Made by | Files | IDs |
|---|---|---|---|
| Requirements | `analyst` | `PRD.md` | FR-n, NFR-n, SEC-n, AC-n |
| UI design | `ux-designer` | `design/prototype/index.html`, `design/screens.json`, `design/components.json`, `design/tokens.json` | S-n screens, C-n components |
| Architecture | `architect` | `ARCHITECTURE.md`, `diagrams/*.mmd` (and `.svg`), `adr/ADR-n.md` | ADR-n |
| Data | `data-architect` | `DATABASE_DESIGN.md`, `models.json`, `er.mmd` | E-n entities, D-n DTOs |
| API | `architect` | `api/openapi.json` or `API_CONTRACTS.md` | API-n endpoints |

The agents write working copies under `.devpilot/docs/`. When a stage is finished, the engine stores a numbered version under `.devpilot/artifacts/`, with a hash of every file and a `manifest.json` that lists versions and approvals. `.devpilot/` is excluded from Git, so designs are not pushed unless you export them with `/devpilot:design export`.

The prototype is one HTML file with made-up data. It loads nothing over the network and shows "Prototype with made-up data. Nothing here is saved." on every screen. It has desktop, tablet and mobile layouts, light and dark themes, the loading, empty, error, success and permission states, and a switch between roles.

## Viewing the design

The [dashboard](dashboard.md) and the [VS Code extension](vscode-extension.md#design-studio) show the stored versions. Both read them from the project's local status service and show them as untrusted content, because an agent wrote them.

| Where | What |
|---|---|
| Dashboard, **Design Studio** | Each artifact with a version selector, its status and the approval it waits for. The prototype in a frame, with Desktop (1280), Tablet (834) and Mobile (390) widths, Light and Dark, and a screen selector. Screens with their requirements and the tasks that build them, the design system's components and tokens, and coverage: screens, entities and endpoints in total, planned and verified |
| Dashboard, **Architecture Studio** | Architecture, data model and API with their versions. SVG diagrams as pictures; Mermaid diagrams as their source text, because no diagram library is bundled. Decisions, entities and DTOs from `models.json`, and endpoints from `openapi.json` (method, path, operationId, authentication) with their tasks |
| VS Code, **Design Studio** view | Requirements (PRD), UI/UX designs (screens), design system, architecture, data model and API, each with its version and approval status. A screen or file opens a preview panel with the same device, theme, screen and version controls, and per screen "approved vs implemented": the tasks that build it and the latest visual-test screenshot, or "no visual test yet" |

How the files are served:

- Only a file listed in the manifest for that version is served, at `/artifact/<id>/<version>/<path>`, and only while its content still has the recorded SHA-256. Anything else, including `..` in any spelling, answers 404.
- Every artifact answer carries `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; ...`. The sandbox has no `allow-same-origin`, so a prototype's scripts run in an opaque origin: they cannot call the dashboard's API, read its page or reach anything on the network. The frames that show prototypes are sandboxed the same way.
- SVG is shown only through `<img>`, which runs no script. Markdown and Mermaid are served as plain text.
- Approving is never done from these views. They show the text to type, for example `approve A-3`; the extension can copy `approve A-3` or `reject A-3 <your words>` for you to paste into Claude Code.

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

> **New; being verified.** The comparison, selection and findings below are covered by automated tests with generated images. A real browser has not been used with it yet: no Playwright script or other screenshot command has been run against a real project.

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
| Design views in the dashboard (Design Studio, Architecture Studio) and the artifact server | Built, with automated tests of the server's rules; the page was rendered in headless Edge with a project made by the engine |
| Design Studio view and preview panel in VS Code | Built, with automated tests of the tree, the panel's policy and its messages. Not yet run in a real VS Code window |
| Screenshot comparison as a test kind (`visual`), its selection and the contract check helper | Being built, with automated tests on generated images. No real browser run yet |
| Visual findings in the fix cycle, `visual-qa` and `accessibility-reviewer` review cycles | Connected in the engine, with an automated end-to-end test on generated images: a must-fix difference goes to a fixer and closes when the screen matches, an accepted medium difference is not raised again while it does not grow, the final cycle of a screen task goes to `visual-qa` (its packet lists the result and image paths) and the architecture and edge-case cycles of frontend work to `accessibility-reviewer`. No real run with agents yet |
| Visual results in the previews | Built, with automated tests: `/api/design` gives each screen its latest result per width from `.devpilot/artifacts/visual-tests/<task>/<run>/result.json` (share, threshold, verdict, time), and `/visual/` serves only the images such a result names. The dashboard's "approved vs implemented" column and the VS Code screen nodes show it. Not yet seen in a real browser or VS Code window |

See also [agents and skills](agents-and-skills.md) and [security](security.md).
