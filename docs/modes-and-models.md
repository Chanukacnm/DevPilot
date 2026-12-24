# Workflows and models

> **In development** (not in release 0.2.3). **Evidence: Tested.** Automated tests cover workflows and model choice by tier with scripted agents (`tests/modes.test.mjs`); no real model was used. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

## Workflows

A workflow is a name for a set of existing settings. It runs on the same engine as before: every task still gets its reviews, its tests and the approvals its settings ask for. No workflow turns one of them off.

| Workflow | What it sets | What it means |
|---|---|---|
| `auto` (default) | nothing | The stages follow the project, as before workflows existed |
| `quick-fix` | `design.firstEnabled` off; `mode` not `advisory` | One planning agent writes a one-page PRD and the plan, one agent reviews the plan. Reviews, tests and the scope approval as usual. A new, empty project still gets its requirements and stack stages |
| `feature` | `design.firstEnabled` on, `design.interface` `auto`; `mode` not `advisory` | Existing code: discovery, requirements, UI/UX design, architecture and data model of the change, each reviewed and approved, then the plan |
| `full` | `design.firstEnabled` on; `mode` not `advisory` | The whole lifecycle. An existing project also gets the stack stage |
| `enterprise` | `mode` `strict`, `design.firstEnabled` on, all three design gates | Each task needs its own approval. Every task with risk `high` gets a gate of the existing kind `security-approval`, which only the user clears |
| `team` | needs `team.enabled` on and the Git remote `team.remote` | Shares the plan with other developers. DevPilot never turns team coordination on for you: without it, or without the remote, `devpilot mode set team` refuses and changes nothing |
| `audit` | `mode` `advisory` | Analysis and planning only. No builder starts and no production code changes, even if a scope was approved earlier |
| `recovery` | nothing of its own | Checks the saved state (as `devpilot doctor`), reconciles workers, shows the result and pauses. Nothing new starts until you resume. `devpilot resume` returns to the workflow from before |

Commands:

```
devpilot mode                          # the current workflow and all workflows
devpilot mode recommend --goal "..."   # a suggestion with its reasons
devpilot mode set <workflow>
devpilot init --workflow <workflow>    # with --mode autonomous|strict|advisory as before
```

`devpilot mode set` writes the configuration in the same way as `devpilot config set`. It also sets what the workflow needs and lists each change, for example `mode: "autonomous" → "strict"`. The workflow is part of the approved policy, so a change asks for a new approval of the scope. Two exceptions keep earlier approvals valid: `auto` does not count, and `recovery` counts as the workflow it returns to.

A value you set yourself is kept when it fits the workflow, for example `quick-fix` with `mode` `strict`. A value that contradicts the workflow is an error that names the setting. Choose the workflow again with `devpilot mode set`.

A new workflow changes the planning stages only while planning has not begun. Later the stages stay, and `devpilot plan again` plans with the new workflow.

`devpilot mode recommend` is a heuristic and says so. It looks at whether the folder has code, interrupted tasks or silent workers in the saved state, whether team coordination is on, and words of the goal such as "fix", "typo" or "bug" in a short goal, "new app" or "from scratch", "audit", or compliance terms. It changes nothing.

Enterprise does not run `devpilot licenses` or `devpilot audit-deps` for you. Both read `security.licenses` from the configuration. Run them yourself or in CI before a release.

## Models

`models.policy` decides which model DevPilot asks for when it hands out an agent.

- `manual` (default): only a model named for an agent or role in `models` is asked for, exactly as before. Without one, nothing is asked for, and Claude Code uses the agent's own setting or the session's model.
- `auto`: a tier is chosen from the work, and `models.light`, `models.standard` or `models.strong` names the model. A model named for the agent or role still wins.

Tiers in `auto`:

| Tier | When |
|---|---|
| strong | architecture, data model and architecture review stages; the security reviewer; the security cycle (R3) of a high-risk or security-sensitive task; a fixer after 2 or more failed attempts; a task with risk `high`; database or integration work whose files touch migrations or authentication; a task whose files span 3 or more top-level code folders (test and documentation folders do not count) |
| light | a documentation task that is not high risk; a confirmation review with nothing changed since the last review; a status or report summary (the engine writes status and reports without a model today, so this rule does not apply to any worker yet) |
| standard | everything else |

The defaults `haiku`, `sonnet` and `opus` are Claude Code's model aliases, not dated model IDs. An alias runs on the version it points to in your Claude Code installation.

### What is recorded

Each worker records `model: { requested, tier, reason }`. `devpilot next` shows the model to the coordinator, with the reason on its own line, and the skills tell the coordinator to pass it as the `model` parameter of the Agent tool. `devpilot status` shows the requested model and tier for each running worker, and the overview has `model`, `modelTier`, `modelReason` and `modelReported` for each worker.

Two more fields are added only from what Claude Code reports:

- `passed`: the `model` value in the Agent tool call that started the agent, from Claude Code's PreToolUse event. It shows what the coordinator asked for. It does not show which model ran.
- `reported`: the model of a started agent, only if Claude Code's SubagentStart event names one. Its documented input has no model field, so this stays empty today.

### Limits

**The model is a request.** Claude Code documents a `model` parameter on the Agent tool that takes an alias and wins over an agent's own `model` setting. Two documented exceptions can override it: an installed mod that sets the model when an agent spawns, and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. The coordinator may also leave the parameter out. Claude Code does not report the model a subagent ran on to plugins, so DevPilot cannot confirm it. It never records a model as used unless Claude Code reports it.
