# Dashboard

The dashboard is a local, read-only web page that shows the same figures as `/devpilot:status`, and updates itself while work goes on.

## Open and close it

```text
/devpilot:board              in Claude Code: starts it and gives you the address
devpilot dashboard           the same from a terminal in the project
devpilot dashboard stop      ends it
```

It listens on `127.0.0.1`, port 4680 by default (`dashboard.port`; another free port is used when that one is taken). Open the address it gives you in any browser on the same computer.

## What it shows

The screenshots below are real. They were taken from the DevPilot engine running a made-up project ("Leave desk") with scripted agents in place of the language model and a simulated pull request service.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/dashboard-working-dark.webp">
    <img src="../assets/screenshots/dashboard-working-light.webp" width="900" alt="DevPilot dashboard while four builder agents work on four tasks at the same time. One task is verified and in an open pull request, one waits for a dependency.">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/dashboard-overview-dark.webp">
    <img src="../assets/screenshots/dashboard-overview-light.webp" width="900" alt="DevPilot dashboard later in the same project: five of six tasks verified and committed, one pull request open with four tasks queued behind it, one blocker and a decision waiting for the user.">
  </picture>
</p>

| Section | Contents |
|---|---|
| Header | Run state, objective, a line with the checked-out branch and the pull request target, shown apart (`Branch: feature · Pull request target: main · Tasks: one shared working tree…`; a protected branch or a pull request target is marked, with whether commits on it are allowed, and the line says whether tasks share the working tree or have separate working copies), a progress bar of verified tasks, counts of active, ready, waiting, blocked, being fixed and being tested tasks, workers in use, verified commits and delivered tasks, release readiness (conditions met of 5), coordinator, last progress, last checkpoint and how DevPilot runs beside other plugins |
| Waiting for | Each wake-up condition: what the work waits for, since when, and what ends it |
| Waiting for you | Approvals and decisions, with options, the recommendation and the exact text to type in Claude Code |
| Decisions | Every decision by the ID it is answered with (A-n), with its earlier ID (D-n), state, answer and who decided and how; superseded decisions folded away. Changing an answer is a command to type: `devpilot decision add --supersedes A-n` |
| Blockers | Open blockers with their task and recommendation |
| Open review findings of planning stages | In development; Tested. Only while a review finding of a planning stage (SF-n) is open: how many are open and blocking, the review status of each planning-stage review (findings carried forward, changes requested, accepted risk, blocked), and each open finding with its severity, a security mark and its stage. Accepting one is a command to type: `devpilot findings accept <ID> --reason "..."`. When no finding is open but a review is not clean (an accepted risk, for example), the card is called **Review status of planning stages** and lists those reviews |
| Working now | Each running agent, its task, its status, its review cycle and how long it has run |
| Reviews and fixes | Tasks in review: cycle, open, fixed and checked findings |
| Tasks | Every task with its state, test runs and reused results, and its commit |
| Pull requests | Each request with its source branch and target (`feature → main`), state, review and checks, and the tasks queued for the next one |
| Own skills and agents | Generated capabilities with version, status and how often they helped |
| Design Studio | Only in projects that design first. Requirements and UI/UX design with version selector, status and approval; the prototype in a sandboxed frame with Desktop, Tablet and Mobile widths, Light and Dark, and a screen selector; screens with requirements, tasks and visual tests; components and tokens; coverage of screens, entities and endpoints |
| Architecture Studio | Only in projects that design first. Architecture, data model and API with their versions; SVG diagrams as pictures and Mermaid drawn by the built-in renderer, with its source as text; decisions; entities and DTOs; endpoints with method, path, operationId, authentication and tasks |
| Dependency graph, Knowledge | In development; Tested. The graph in numbers (elements and links by type), whether it is incomplete, unfinished tasks that build the same element, the tasks to re-check after a design revision, and the knowledge version with its stale facts. The commands for one ID (`devpilot impact`, `devpilot graph trace`) are named, not run |
| Security findings | In development; Tested. Open, accepted and fixed findings with severity, remedy and acceptance end, and the last run of each scan |
| Policies | In development; Tested. Only when a policy applies or was recorded: the organization and project policy, the security gate they set, their violations, and what the journal recorded |
| Team | In development; Tested. Only when team coordination is on: the developers on the team branch, their workers and tasks, and the last synchronization |
| Audit trail | In development; Tested. Whether the hash chain of the journal is intact, its entries and head hash |
| Recent activity | The latest events from the journal |
| Effort | Checks run, reused and not needed; invalidated results; pending regression checks; full, change-only and confirmation reviews; automatic continuations; times you had to ask to continue; time lost while work was ready |

How each figure is counted is in [how the figures are calculated](progress.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/dashboard-design-dark.webp">
    <img src="../assets/screenshots/dashboard-design-light.webp" width="900" alt="DevPilot dashboard of a project that designed first: the Design Studio with the approved requirements and UI/UX design, the prototype in a sandboxed frame with device and theme controls, the screens with their tasks, and the Architecture Studio with diagrams, data model and API.">
  </picture>
</p>

The design sections are described in [design first](design-studio.md#viewing-the-design). Stored design files are served at `/artifact/<id>/<version>/<path>`: only files listed in the manifest, only while unchanged, and always with a sandbox policy that gives them no access to the dashboard. `/api/design` lists the artifacts, versions, files, IDs and tasks, without file contents.

## Read-only by design

The page has no buttons that change anything; the design sections' controls only change what is shown. The cards from Dependency graph to Audit trail come from `/api/views`, a read-only answer of the same server, and hold no control at all; where something can be done, they name the command to type. Approvals and decisions are answered only by typing in Claude Code, for example `approve A-2`. The server answers only requests addressed to `127.0.0.1` or `localhost` from the same page (one exception: a stored design file may be shown in a frame of the VS Code preview; it is served sandboxed and cannot be read back), sends strict security headers, hides secrets in what it shows and allows at most 20 viewers at once.

## What has been verified

The server and page are covered by automated tests, and demonstration F starts and queries the dashboard. It has not yet been opened inside VS Code during a native Claude Code run. See [verification status](verification-status.md).
