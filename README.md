# DevPilot Flow

DevPilot Flow is a Claude Code plugin that takes a project from an idea, requirement documents or existing code to reviewed, tested and delivered changes. You approve the plan once. After that it keeps working: several agents build, review and fix in parallel, every result is tested, and each verified task becomes one local commit.

It runs on your machine, stores its data in your project and has no dependencies besides Node.js and Git.

## What it does

- **Plans.** Turns an idea into requirements, a technology choice, an architecture and a task plan, each checked by a separate agent. Existing projects are studied first and keep their technology.
- **Asks once.** One approval covers the scope and the working rules. Open questions come as one list with a recommendation for each.
- **Works in parallel.** Every task gets its own working copy. Tasks that touch the same files never run at the same time.
- **Reviews five times.** The first review covers the whole task. Later ones look only at what changed and what that affects. The agent that wrote the code never reviews it.
- **Tests what is affected.** It works out which checks a change can influence, runs those, and reuses earlier results only while everything they depend on is unchanged.
- **Commits and delivers.** One commit for each verified task. Pull requests for GitHub or Azure DevOps are optional and off until you turn them on. People approve and merge them.
- **Keeps going.** Finished agents start the next work without you typing "continue". After a restart it picks up where it stopped.
- **Learns.** Work that repeats becomes a reviewed and tested skill, agent or script of this project.

## Requirements

- Claude Code in the terminal or VS Code (tested with 2.1.223 in the terminal and 2.1.351, the version VS Code ships)
- Node.js 20.11 or later
- Git 2.40 or later

## Install

From a folder or unpacked release:

```text
/plugin marketplace add <path to this folder>
/plugin install devpilot@devpilot-local
```

Start a new session, then check the installation with `/devpilot:doctor`.

## Use it

```text
/devpilot:start A small web app where staff request leave and managers approve it
```

Answer the questions it lists, then approve the plan by typing the approval it shows, for example:

```text
approve A-3
```

That is all. Look at progress with `/devpilot:status`, or open the dashboard with `/devpilot:board`. Pause with `/devpilot:pause` and continue with `/devpilot:resume`.

More: [getting started](docs/getting-started.md), [commands](docs/commands.md), [settings](docs/configuration.md), [how it works](docs/architecture.md), [how the figures are calculated](docs/progress.md), [own skills and agents](docs/capabilities.md), [security](docs/security.md), [known limits](docs/limitations.md), [updating](docs/updating.md), [how each capability was verified](docs/verification-status.md).

## Good to know

Five review cycles with separate agents cost time and tokens. For a change of a few lines, plain Claude Code is faster. DevPilot Flow pays off when there are several tasks, when mistakes are expensive, or when work should go on while you do something else.
