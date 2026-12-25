# The VS Code extension

DevPilot has two parts that you install separately:

| | Claude Code plugin | VS Code extension |
|---|---|---|
| What it is | DevPilot itself: the skills, agents, hooks, the engine and the `devpilot` command-line tool | A companion that shows the plugin's live state in VS Code and starts the plugin's commands |
| Needed? | Yes | No. The plugin works without it |
| Where it runs | In Claude Code (terminal or the Claude Code panel in VS Code) | In VS Code, in the window of the project |
| Installed with | `claude plugin marketplace add` and `claude plugin install` | `code --install-extension <file>.vsix`, or Extensions: Install from VSIX |
| Its source | The repository root | [`extensions/vscode`](../extensions/vscode) |

The extension keeps no task data of its own. Everything it shows comes from the project's saved state, through the plugin's local, read-only status service, the same one behind `/devpilot:board`. Approvals are never given from VS Code: clicking an approval copies the text, for example `approve A-2`, to type in Claude Code.

## Install

### Both at once, from a clone (simplest)

```bash
git clone https://github.com/Chanukacnm/DevPilot.git
cd DevPilot
node scripts/install.mjs
```

The installer lists every command first and asks `Install? [y/N]`. It then adds the folder as the local marketplace `devpilot-local`, installs `devpilot@devpilot-local` for your user, builds the VSIX from `extensions/vscode` and installs it into VS Code. If the marketplace or the plugin is already installed, it updates them instead.

| Option | |
|---|---|
| `--dry-run` | Show what would run, install nothing. It only asks Claude Code, read-only, what is installed already |
| `--yes` | Agree without being asked |
| `--plugin-only`, `--extension-only` | Only one of the two |
| `--vsix <file>` | Install this VSIX, for example one from a release, instead of building one |
| `--source <folder>` | Install the plugin from another folder |

It needs `claude` and `code` on the `PATH`. If one is missing, it says so and what to do, and `--plugin-only` or `--extension-only` installs the other. It starts every program with an argument list, never through a shell, and edits no settings file: Claude Code and VS Code record the installation themselves. Keep the clone in place, because Claude Code loads the plugin from it.

### Each part by hand

1. The plugin, as in the [README](../README.md#install-from-a-local-folder-verified):

   ```bash
   claude plugin marketplace add <plugin folder>
   claude plugin install devpilot@devpilot-local
   ```

2. The extension, from the `devpilot-vscode-<version>.vsix` of a GitHub release (compare its checksum with the `.sha256` file first) or built from a clone with `node extensions/vscode/scripts/package.mjs`, which writes `extensions/vscode/dist/devpilot-vscode-<version>.vsix`:

   ```bash
   code --install-extension devpilot-vscode-0.1.0.vsix
   ```

   In VS Code the same is **Extensions: Install from VSIX...** in the Command Palette.

The extension is not in the VS Code Marketplace or Open VSX. What publishing needs is in [extensions/vscode/PUBLISHING.md](../extensions/vscode/PUBLISHING.md).

### Upgrade and remove

Run the installer again, or install the newer VSIX the same way: it replaces the earlier version. **Project state is kept.** Each project keeps its plans, tasks, approvals and history in its own `.devpilot` folder. Installing, upgrading or removing the plugin or the extension never reads, moves or deletes it; both installations live in Claude Code's and VS Code's own folders.

Remove the extension with `code --uninstall-extension devpilot.devpilot-vscode` or in the Extensions view. Removing the plugin is described in [installing, updating and going back](updating.md).

## Where it appears

The DevPilot icon is in the Activity Bar as soon as the extension is installed and VS Code is reloaded, also in a folder that does not use DevPilot. The view container is declared in the extension's `package.json`, so VS Code shows it without running any of the extension's code. The extension itself starts when the folder contains `.devpilot/config.json`, or when you open the DevPilot sidebar.

The status bar item on the left shows the state of the project, for example `DevPilot: 3 agents`, `DevPilot: Awaiting approval`, `DevPilot: Paused`, `DevPilot: Completed`, `DevPilot: Disconnected`, `DevPilot: Not set up` or `DevPilot: Restricted`. Click it to open the sidebar.

## Views

| View | Shows |
|---|---|
| Overview | Project and run state, verified tasks of the approved scope, active, ready, waiting and blocked tasks, workers in use, verified commits, release readiness, the coordinating session and what the work waits for. In development: **Branch** (the checked-out branch, marked when it is protected or a pull request target, with whether commits on it are allowed), **Pull request target** (the targets of the delivery routes, shown apart from the branch), and **Stage findings** (open review findings of the planning stages, SF-n, with how many block; when none is open but a review is not clean, for example an accepted risk, it shows that review status instead) |
| Needs You | Approvals and decisions waiting for you, and open blockers with the recommended way out |
| Agents, Tasks and Tests | Running agents, every task with its state, review cycles with open and fixed findings, and test figures |
| Approvals (collapsed) | Approvals waiting for your answer, each with its kind. The scope, designs, deployments, weaker policies, accepted security risks, destructive migrations, changes to migration history and migration runs outside development, breaking API changes, extensions, acceptances of planning-stage review findings (`accept-stage-findings`), task worktrees (`isolation`) and commits or pushes on a protected branch (`protected-branch`) are marked **typed answer only**: only an answer you type in Claude Code counts for them. The list comes from the status service; its help text names the kinds it gives. Clicking copies the text. Below it, when there are any, the decisions by the ID they are answered with (A-n), with state and answer; the tooltip has the earlier ID (D-n) and who decided, and superseded ones are folded into one node |
| Implementation Plan (collapsed) | The planning stages with their state (and the review status beside it when a review is not clean, for example `done · review: accepted risk`), the tasks grouped by workstream, and progress by phase |
| Testing (collapsed) | Checks run, reused and not needed, failing checks, regression checks still pending, the latest result of each check as the engine recorded it (its failure class, a flaky mark, "passed on a retry" instead of a plain pass, the number of attempts when it was retried, and the time all attempts took), and CI failures with their class |
| Dependency Graph and Impact (collapsed) | The graph's elements and links in numbers, whether it is incomplete, the knowledge version, the tasks to re-check after a design revision, and unfinished tasks that build the same element. **Show the impact of an ID or file…** asks for one and runs `devpilot impact` into the DevPilot output |
| Security Findings (collapsed) | Open findings, findings waiting for a re-review, accepted and fixed ones, and how many hold delivery: a finding the scan no longer reports still holds delivery until its fix has been re-reviewed. Each finding that is not fixed with its severity and remedy, the required scans that are missing or incomplete, and the last run of each scan. The pass icon only shows when no finding holds delivery |
| Team (collapsed; only when team coordination is on) | Who is on the team branch, their workers and tasks, and when it was last synchronized |
| Policies (collapsed) | The organization and project policy files, the security gate they set, the violations that hold delivery as `devpilot policy check` counts them (including architecture boundaries, fixture names, branch and commit names, and a policy weaker than the recorded one), and whether the journal recorded the policy that applies now. The project files are checked again when they change; a check that takes long runs at most every 30 seconds |
| Deployment Readiness (collapsed) | The readiness state reached and each state's recorded evidence. Nothing here deploys |
| Queue and Pull Requests (collapsed) | Pull requests with review and checks, and the tasks queued for the next one |
| Skills and Agents (collapsed) | Skills, agents and scripts that DevPilot generated for the project |
| Design Studio (collapsed; only in projects that design first) | Requirements, screens, design system, architecture, data model, API and deployment design with versions, change summaries, review findings and approvals. See [Design Studio](#design-studio) |

> **In development** (not in release 0.2.3). **Evidence: Tested.** The views from Approvals to Deployment Readiness, the change summaries and the drawn diagrams are covered by Node tests of their data and their safety only; they have not been seen in a real VS Code window, and the window tests in `extensions/vscode/itest`, which include a first check of the Approvals and Security Findings views, have not been run. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

Every view is read only. They show the engine's own answers: the overview, `/api/design` and `/api/views` of the project's status service (security findings, team, policies, audit trail, the graph's summary and the latest test results). A view whose data is missing says so, for example `Reading the security findings…` or `Team coordination is off`, instead of showing anything made up. No item approves anything: an approval is copied for you to send, and the other items only show details, open a preview or a pull request, or ask for an impact.

When the folder has no DevPilot project, the Overview offers **Start a Project** and **Check Setup** instead. When the plugin is not found, it offers **Install Claude Code Plugin**.

The views update by themselves: the status service pushes a new overview whenever the project's journal changes. When the service stops, the views empty and the status bar shows `Disconnected`, so nothing old is shown as current.

## Commands

All are in the Command Palette under **DevPilot:**. The ones that start work open Claude Code in a terminal, or copy the command to paste into the Claude Code panel.

| Command | What it does |
|---|---|
| Start a Project | Asks what to build, then `/devpilot:start <your idea>` in Claude Code |
| Set Up Project Without Starting | `/devpilot:init` |
| Continue Work | `/devpilot:execute`. If a Claude Code session already coordinates the project, it tells you to use that session instead of opening a second one |
| Resume Interrupted Work | `/devpilot:resume` |
| Pause | Runs the plugin's `devpilot pause` after you confirm. Running agents finish their step; nothing new starts |
| Open Full Dashboard | The plugin's dashboard in your browser |
| Refresh, Connect | Read the status again, or start the status service |
| Stop the Status Service | Ends the project's status service |
| Select Project Folder | In a multi-root workspace: which folder's project is shown |
| Open Project Settings, Show Effective Settings | `.devpilot/config.json`, and every value with its default |
| Check Setup | Finds Claude Code and the plugin and runs `devpilot doctor`. The result is in the **DevPilot** output |
| Install Claude Code Plugin | Installs the plugin from a folder you choose, in a terminal, after you confirm |
| Open Design Preview | Opens a stored design artifact in a preview panel. Without arguments it asks which one |
| Show the Impact of an ID or File | Asks for one ID (such as `FR-1`, `S-2` or `T3`) or a project path, then runs the plugin's `devpilot impact` and shows the answer in the DevPilot output. A Windows path such as `src\app.js` is read as `src/app.js`. The command may refresh the project knowledge, and for a requirement ID it records the assessment in the journal; it changes no plan, task or approval. Input that could be read as an option, an absolute path and `..` are refused |

Clicking a task, blocker or queued item shows its details. Clicking a pull request opens it, for https links only. Clicking an approval copies its text.

## Design Studio

In a project that designs first ([design first](design-studio.md)), the **Design Studio** view lists what the design stages stored, each group with its current version and approval status, for example `v2 · awaiting approval (A-5)`:

| Group | Items |
|---|---|
| Requirements (PRD) | `PRD.md` and its requirement IDs, with the screens that name each |
| UI/UX Designs | The prototype, and each screen S-n with its requirements and the tasks that build it |
| Design System | `tokens.json`, `components.json` and each component C-n |
| Architecture | `ARCHITECTURE.md`, `TECH_STACK.md`, the diagrams and each ADR. A Mermaid diagram (`.mmd`) opens drawn; see below |
| Data Model | Entities E-n and DTOs D-n with their tasks, the ER diagram and `DATABASE_DESIGN.md` |
| API | Endpoints API-n with method and path, `openapi.json` and `API_CONTRACTS.md` |
| Deployment | `deployment/DEPLOYMENT.md` and `deployment/deployment.json` |

A version built on an older version of an artifact it depends on is marked **stale**, for example `v1 · approved · stale`, and its tooltip says which, for example `Built on an older requirements: v2 is newer`.

Each of Requirements, UI/UX Designs, Architecture, Data Model, API and Deployment also has:

- **Versions**: every stored version, newest first, with its status. Its tooltip is the change summary since the version before, for example `Since v1: files added screens.json; changed prototype/index.html. IDs added S-3; removed S-2.`, and the summary the engine stored with it. The IDs are those defined in the version's JSON files (screens, components, entities, DTOs and OpenAPI operations); an ID whose definition changed counts as changed. A version whose files are no longer as recorded is not compared, and says so.
- **The design review**: the review stage of its gate (requirements, UI/UX design or architecture review), how many rounds it took, and the findings of its latest round with what was expected, what was found and the correction. Remarks the review let pass for the next stage are in its tooltip.

The view is hidden in projects that do not design first. Its data comes from the same status service as the other views (`/api/design`, read on each update while the project designs first) and a few design files of the current versions, for the names of screens, components, entities and endpoints.

Clicking a screen or file opens a **preview panel**, one per artifact, reused. It has device widths (Desktop 1280, Tablet 834, Mobile 390), Light and Dark, a screen selector, a version selector and a file selector, the version's approval status, and per screen "approved vs implemented": the tasks that build the screen and the latest visual-test screenshot, or "no visual test yet".

The panel never approves. When the version waits for an approval, **Copy approval command** copies `approve A-n`, and **Request changes…** asks what should change, shows the command and copies `reject A-n <your words>`. Paste it into Claude Code and send it yourself.

The panel also shows the version's change summary and the findings of the artifact's design review, as text.

**Diagrams.** A Mermaid file opens drawn as SVG by DevPilot's own small renderer (`src/lib/diagram.mjs`, no dependency), which the status service runs on the stored, hash-checked file when it is asked for `?view=svg`. It draws flowcharts (`flowchart` and `graph`, with nodes, links and link labels), sequence diagrams (participants, messages, notes and blocks such as `loop` and `alt`) and ER diagrams (entities, attributes and relationships with their cardinality), in a simple layout of its own. Groups (`subgraph`) are named in a note rather than drawn, and colours, classes and click actions are never applied. Anything else, or a diagram larger than 64 KB, is shown as its Mermaid source with the reason. Every label is escaped text; the drawing has no script, no link and no external reference, and it is framed with the same sandbox and policy as any artifact.

How the panel is kept safe:

- The artifact is shown in a frame with `sandbox="allow-scripts"` and no same-origin access, served by the status service with its own sandbox policy, so a prototype's scripts run in an opaque origin.
- The panel's policy is `default-src 'none'`; frames and pictures only from `http://127.0.0.1:<port>/artifact/` of the connected service, whose port was checked with its key; style and script only with a fresh nonce. It loads no local files (`localResourceRoots` is empty).
- The panel's own script sends only `setDevice`, `setTheme`, `setScreen`, `setVersion`, `copyApprove` and `copyReject`, each with fixed, typed fields. Every other message is dropped. The approval ID always comes from the extension's own state, never from the panel.

## Settings

| Setting | Default | |
|---|---|---|
| `devpilot.pluginPath` | empty | The plugin folder. Empty: the installation that Claude Code recorded |
| `devpilot.nodePath` | `node` | Node.js 20.11 or later |
| `devpilot.claudePath` | `claude` | The Claude Code program, for the terminal |
| `devpilot.startStatusService` | on | Start the project's status service when the sidebar connects. One started this way is stopped when VS Code closes; one started by someone else is left running |

The first three can be set only in user settings, not by a workspace, so a project you open cannot choose which programs VS Code starts.

## Workspace trust and multi-root workspaces

- **Untrusted workspace.** DevPilot shows `DevPilot: Restricted` and a button to manage workspace trust. It starts no program, starts no status service and reads nothing of the project. Trust the workspace to see the project; the sidebar connects at once.
- **Multi-root workspace.** One project folder is shown at a time: the one chosen with **Select Project Folder**, otherwise the first folder that uses DevPilot. Each folder has its own connection and state, so switching shows the other folder's current state at once and changes nothing in either project. The status bar tooltip names the folder.
- **Remote and virtual workspaces.** The extension runs where the files are (`extensionKind: workspace`). Virtual workspaces are not supported, because DevPilot needs the files and Git.

## Troubleshooting

See [the VS Code extension in troubleshooting](troubleshooting.md#the-vs-code-extension). The **DevPilot** output (View > Output, then DevPilot) logs every connection, every command the extension ran and its result.

## Tests and screenshots

- `node --test tests/vscode-sections.test.mjs` tests the newer views without VS Code: each one with and without data, that no item carries a command other than the safe ones, the typed-only marks, the change summaries and review findings, and the connection reading `/api/views` from a real status service. `tests/diagram.test.mjs` tests the diagram renderer, including labels that try to inject markup, and its size limits.
- `node --test tests/vscode-extension.test.mjs` tests what can be tested without VS Code: what the views and the status bar show for real engine states, the live connection to the status service, the Design Studio tree from a real design, the preview panel's policy and message check, finding the plugin, and the VSIX.
- `node extensions/vscode/scripts/itest.mjs` runs the tests inside VS Code ([`extensions/vscode/itest/index.js`](../extensions/vscode/itest/index.js)) with the VS Code installed on the computer. It starts a separate VS Code for each scenario, with its own empty user data and extensions folders, so the VS Code you work in is not touched: a DevPilot project, a folder without DevPilot, a multi-root workspace with both, the project in an untrusted workspace, a project that designs first (`design`: the Design Studio view and the preview panel), and a project in the middle of its work (`work`: a running agent, tasks, check results, an open decision and a blocker, an open finding of the planning stages, the branch and an open pull request, each compared with what `devpilot status --json` reports). Restrictions on operations (`devpilot restrict`) are not shown in VS Code yet. VS Code cannot start a second instance while it installs an update of itself; restart the VS Code you work in first.
- `node extensions/vscode/scripts/screenshots.mjs` takes the sidebar screenshots of a made-up project, on Windows, in the Dark Modern, Light Modern and High Contrast themes, into `assets/screenshots/vscode-sidebar-{dark,light,hc}.webp`. `--dry-run` drives the project without VS Code.
