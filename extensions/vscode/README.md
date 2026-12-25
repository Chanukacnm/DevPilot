# DevPilot for VS Code

<p align="center">
  <img src="https://raw.githubusercontent.com/Chanukacnm/DevPilot/main/assets/branding/cover.webp" width="100%" alt="DevPilot: AI-Powered Full-Stack Software Engineering Orchestration. Design first. Architect smarter. Build faster. Review deeper. Deliver continuously.">
</p>

**AI-Powered Full-Stack Software Engineering Orchestration**, in VS Code's Activity Bar: the live status and controls of the DevPilot Claude Code plugin.

> **The DevPilot Claude Code plugin is required and is installed separately.** This extension does not run Claude Code agents itself and never approves anything. It shows what the plugin's engine has saved, and starts the plugin's own commands. Use `node scripts/install.mjs` in a clone of the repository to install both, or **DevPilot: Install Claude Code Plugin** from the Command Palette.

The cover shows the whole DevPilot platform as planned. What is available today is listed in the [DevPilot README](https://github.com/Chanukacnm/DevPilot#core-capabilities).

DevPilot is a Claude Code plugin that plans software work, runs agents in parallel, has every task reviewed by other agents, tests what a change affects and commits what is verified. This extension is its companion. It shows the plugin's live state in a sidebar and a status bar item, and starts the plugin's own commands. The plugin works without it.

## What it shows

Click the DevPilot icon in the Activity Bar:

- **Overview**: project, run state, verified tasks of the approved scope, active, ready, waiting and blocked tasks, workers in use, verified commits, release readiness, the coordinating session and what the work waits for. In development: the checked-out **Branch** and the **Pull request target**, shown apart, and **Stage findings** (open review findings of the planning stages, or a review status that is not clean, such as an accepted risk).
- **Needs You**: approvals and decisions waiting for you, and open blockers with their recommendation.
- **Agents, Tasks and Tests**: running agents, every task and micro-task with its state, review cycles with open and fixed findings, and test figures.
- **Approvals**: approvals waiting for your answer, with the ones that count only when you type the answer marked.
- **Implementation Plan**: the planning stages (with their review status when it is not clean), the tasks by workstream, and progress by phase.
- **Testing**: checks run and reused, failing and pending checks, the latest result of each check with its failure class, a flaky mark or a pass on a retry, and CI failures.
- **Dependency Graph and Impact**: the graph in numbers, the tasks to re-check after a design revision, possible conflicts, and **Show the Impact of an ID or File**.
- **Security Findings**: open findings, findings waiting for a re-review and accepted ones, how many hold delivery, and the last run of each scan.
- **Team** (when team coordination is on): who works on what, and when the team branch was last synchronized.
- **Policies**: the policies that apply, the security gate they set, and the violations that hold delivery.
- **Deployment Readiness**: the readiness state reached, from recorded evidence only.
- **Queue and Pull Requests**: pull requests with review and checks, and the tasks queued for the next one.
- **Skills and Agents**: skills, agents and scripts that DevPilot generated for the project.
- **Design Studio** (projects that design first): requirements, screens, design system, architecture, data model, API and deployment design with their versions, change summaries, review findings and approvals, and a stale mark on a version built on an older one. A screen or file opens a sandboxed preview with device widths, light and dark, screen and version selectors, and per screen the tasks that build it and its latest visual test.

The status bar shows, for example, `DevPilot: 3 agents`, `DevPilot: Awaiting approval`, `DevPilot: Paused`, `DevPilot: Completed` or `DevPilot: Disconnected`. Click it to open the sidebar.

Everything comes from the project's own saved state, through the plugin's local, read-only status service (the one behind `/devpilot:board`). The service pushes a new overview whenever the project's journal changes, so the views update by themselves. The extension keeps no task data of its own and writes nothing to the project's state.

## Controls

| Command | What it does |
|---|---|
| DevPilot: Start a Project | Asks what to build, then opens Claude Code in a terminal with `/devpilot:start`, or copies the command for the Claude Code panel |
| DevPilot: Set Up Project Without Starting | The same with `/devpilot:init` |
| DevPilot: Continue Work | `/devpilot:execute` |
| DevPilot: Resume Interrupted Work | `/devpilot:resume` |
| DevPilot: Pause | Runs the plugin's `devpilot pause` after you confirm. Running agents finish their step; nothing new starts |
| DevPilot: Open Full Dashboard | Opens the plugin's dashboard in your browser |
| DevPilot: Refresh, Connect | Reads the status again, or starts the status service |
| DevPilot: Open Project Settings, Show Effective Settings | `.devpilot/config.json`, and every value with its default |
| DevPilot: Check Setup | Finds Claude Code and the plugin, and runs `devpilot doctor` |
| DevPilot: Install Claude Code Plugin | Installs the plugin from a folder you choose, with `claude plugin marketplace add` and `claude plugin install` |
| DevPilot: Open Design Preview | Opens a stored design artifact in a sandboxed preview panel |
| DevPilot: Show the Impact of an ID or File | Asks for an ID or a project file and shows the plugin's `devpilot impact` answer in the output. The plugin may refresh its project knowledge and, for a requirement, record the assessment in the journal |

Clicking a task, blocker or queued item shows its details (`devpilot show`). Clicking a pull request opens it, for https links only. Clicking an approval copies `approve A-2`: **approvals are given only by typing them in Claude Code**, and the extension never sends one.

When a Claude Code session already coordinates the project, Continue and Resume do not open a second one. They tell you to use that session, which avoids taking over and interrupting its agents.

## Install

The extension is not in the Marketplace yet. Install its VSIX file, from a GitHub release or built from the repository with `node extensions/vscode/scripts/package.mjs`:

```bash
code --install-extension devpilot-vscode-0.1.0.vsix
```

or **Extensions: Install from VSIX...** in the Command Palette. In a clone of the repository, `node scripts/install.mjs` installs the Claude Code plugin and this extension together, after showing each command and asking you. The DevPilot icon appears in the Activity Bar right after installing, also in folders that do not use DevPilot yet. Upgrading keeps every project's state, which lives in the project's own `.devpilot` folder.

Full guide: [the VS Code extension](https://github.com/Chanukacnm/DevPilot/blob/main/docs/vscode-extension.md).

## Requirements

- VS Code 1.90 or later
- The DevPilot Claude Code plugin, installed in Claude Code, or its folder in the setting `devpilot.pluginPath`
- Node.js 20.11 or later and Git 2.40 or later
- Claude Code, to start, continue or resume work

## Settings

| Setting | Default | |
|---|---|---|
| `devpilot.pluginPath` | empty | The plugin folder. Empty: the installation that Claude Code recorded |
| `devpilot.nodePath` | `node` | Node.js program |
| `devpilot.claudePath` | `claude` | Claude Code program, for the terminal |
| `devpilot.startStatusService` | on | Start the project's status service when the sidebar connects. One started this way is stopped when VS Code closes |

The program paths can be set only in user settings, not by a workspace.

## Security

- Works only in trusted workspaces. In an untrusted one it shows nothing and starts no program.
- The sidebar uses VS Code's own tree views, and texts are shown as plain text. The one webview, the design preview, frames the stored artifact sandboxed from the local status service; its policy allows nothing else, and it accepts only six fixed messages, none of which approves or starts a program.
- The status service answers only on `127.0.0.1`. The extension checks its identity before it reads from it.
- Programs are started with an argument list, never through a shell.
- The pause, the plugin installation and every Claude Code session ask for confirmation first.
- Nothing is sent anywhere except to the local status service.

## Limits

- Work goes on only while a Claude Code session runs the project. Closing the sidebar does not stop it; closing Claude Code does.
- The extension cannot type into the Claude Code panel. It opens Claude Code in a terminal or copies the command.
- In a multi-root workspace one project folder is shown at a time. Switch with "DevPilot: Select Project Folder".
