# Agents, skills and hooks

DevPilot is built from three kinds of parts that Claude Code loads, and one program that makes the decisions:

- **Skills** are the commands you type, such as `/devpilot:start`. Each one tells the session what to run.
- **Agents** do the work that needs judgment: planning, building, reviewing and fixing. Each runs as a separate Claude Code subagent with a one-time ticket.
- **Hooks** let the plugin see what happens in the session: an agent starting or finishing, a tool being used, a turn ending.
- **The engine** (`devpilot`, in `bin/` and `src/`) is ordinary code. It decides what may start, what counts as reviewed or tested, and when something is committed or delivered.

Claude Code provides the mechanisms: skills, subagents, hooks, background tasks and working copies made with `git worktree`. DevPilot provides the rules: the plan, scheduling, tickets, review cycles, test selection, evidence, commits, delivery and the saved state.

```mermaid
flowchart LR
    U["You"] -->|"/devpilot:start, approve A-1"| S["Claude Code session<br/>(coordinator)"]
    S -->|"devpilot next"| E["Engine"]
    E -->|"agents to start, each with a ticket"| S
    S -->|"starts in the background"| A["Agents"]
    A -->|"structured result"| H["Hooks"]
    H --> E
    E -->|"tests, commits, pull requests"| G["Git and the pull request service"]
    E --> ST[("Saved state<br/>.devpilot/state")]
```

## Agents

All agents are started only by the engine, with a ticket that works once. An agent without a ticket cannot edit files, commit, push or run `devpilot`.

| Agent | Responsibility | When it runs | What it hands back |
|---|---|---|---|
| `analyst` | Writes the requirements (`PRD.md`) from an idea or documents, or describes existing code (`EXISTING.md`) | Requirements and discovery stages | A document and a structured result with assumptions and open questions |
| `requirements-checker` | Checks requirements, architecture or the plan before work is based on them. Cannot change files | After each planning stage | A verdict and findings |
| `stack-advisor` | Chooses the technology stack, keeping what already exists | Stack stage, new and hybrid projects | `TECH_STACK.md` and how tests are run |
| `architect` | Designs components, flows, contracts, data and security | Architecture stage, new and hybrid projects | `ARCHITECTURE.md`, and `DATABASE_DESIGN.md` or `API_CONTRACTS.md` where needed. In the design-first workflow also diagrams, ADRs and `openapi.json` |
| `ux-designer` | User research, UI and UX design, design system and a clickable prototype with made-up data. Returns "skipped" when there is no graphical interface | `ux-design` stage, design-first workflow (in development) | `prototype/index.html`, `screens.json`, `components.json`, `tokens.json` |
| `design-reviewer` | Checks the UI design and its accessibility against the requirements. Cannot change files | `ux-review` stage | A verdict and findings |
| `data-architect` | Designs the domain model, data contracts and database in the project's own database technology | `data-model` stage | `DATABASE_DESIGN.md`, `models.json`, `er.mmd` |
| `architecture-reviewer` | Checks stack, architecture, data model and API contracts against the requirements, the screens and each other. Cannot change files | `architecture-review` stage, design-first workflow | A verdict and findings |
| `planner` | Breaks the work into epics, stories, tasks and micro-tasks with dependencies, files, criteria and tests | Plan stage | `plan.json` |
| `builder` | Builds one task with its tests | A ready task without a special role | Changed files, tests run, procedures it followed |
| `backend-builder`, `frontend-builder`, `database-builder`, `integration-builder`, `documentation-writer` | The same, for a task the plan gives that role | A ready task with that role | As `builder` |
| `specialist` | Builds a task with a specialization that DevPilot generated for this project | A task assigned a generated agent | As `builder` |
| `code-reviewer` | The complete first review of a task. Cannot change files | Review cycle 1 | Verdict, findings, acceptance criteria met or not |
| `focused-reviewer` | Reviews only what changed since the last review, with one focus, or confirms an unchanged task | Review cycles 2 to 5 | As above |
| `security-reviewer` | The security cycle of a high-risk task | Cycle 3 of a task marked high risk | As above |
| `performance-reviewer` | The concurrency and regression cycle of a task about speed, load or resources | Cycle 4 of such a task | As above |
| `visual-qa` | Compares an implemented screen with its approved prototype screen and reports measured differences | Review of a task that builds screens, design-first workflow | As above |
| `accessibility-reviewer` | Checks interface code for semantics, labels, keyboard use, focus, contrast, ARIA and motion | Review of a task that builds an interface, design-first workflow | As above |
| `fixer` | Corrects review findings and failing checks with the smallest change | After a review that asked for changes, or a failed check | One answer for each finding: fixed or not, and why |
| `capability-builder` | Makes or improves a reusable skill, agent or script | When repeated work was seen (see [own skills and agents](capabilities.md)) | The capability's files |
| `blocker-analyst` | Finds the cause of a blocker and recommends one way forward. Changes nothing | When you ask about a blocker with `/devpilot:blockers` | An analysis with risks, owner and recommendation |

There is no testing agent. Checks are run by the engine itself, so a result cannot be claimed without running.

The agent that built a task never reviews it. Review agents have read-only tools.

Guidance for a task (`devpilot guide <ID> <text>`, a resolved blocker, an answered decision) goes into the assignment of its next agent. An agent whose ticket is handed out but not started yet reads it too: its assignment is written again when it starts, under the same ticket. A running agent does not see it; the next reviewer of the task is told which guidance came after the work started. Guidance given while the task is reviewed gets one more review with it before the task is verified. A verified task's agents are done: guidance for it reaches no agent, and `devpilot guide` says so. The ten newest entries go to agents; when an older one is cut, the journal says so, and the assignment says how many were cut. `devpilot guide` says which of these happened.

The design-first agents (`ux-designer`, `design-reviewer`, `data-architect`, `architecture-reviewer`, `visual-qa`, `accessibility-reviewer`) and the `design` skill are in development (not in release 0.2.3): tested with scripted agents, not yet run with a real model. See [design first, then full stack](design-studio.md).

## Skills

Every skill is started by you, by name. Some can also be chosen by Claude when your words clearly ask for them; those marked "only by you" never are.

| Skill | Purpose | Invocation | Started by |
|---|---|---|---|
| `start` | Set up the project, plan it and carry it through | `/devpilot:start [what to build]` | You, or Claude when you ask to build something with DevPilot |
| `init` | Set up without starting work | `/devpilot:init` | You |
| `import` | Read requirement documents or standing rules | `/devpilot:import <file> [--instructions]` | You |
| `plan` | Show, change or extend the plan | `/devpilot:plan [what to change]` | You |
| `execute` | Continue the approved plan | `/devpilot:execute` | You, or the session when an agent or the background process finishes |
| `status` | Progress, agents, reviews, tests, pull requests and what waits | `/devpilot:status` | You, or Claude when you ask how far the work is |
| `board` | Open the dashboard | `/devpilot:board` | You |
| `decisions` | Open questions and approvals with recommendations | `/devpilot:decisions` | You |
| `blockers` | What is stuck and how to resolve it | `/devpilot:blockers` | You |
| `delivery` | Pull requests and their access check | `/devpilot:delivery [check \| retry \| amend]` | You, or Claude when you ask about pull requests |
| `capabilities` | Skills, agents and scripts made for this project | `/devpilot:capabilities` | You |
| `prototype` | A clickable prototype with made-up data | `/devpilot:prototype [idea]` | You |
| `design` | Design artifacts, their versions and approval; how to approve or ask for changes; export to `docs/design/` on request (see [design first](design-studio.md)) | `/devpilot:design [show \| revise \| export]` | You |
| `configure` | Change settings | `/devpilot:configure [setting] [value]` | You |
| `doctor` | Check the installation and project | `/devpilot:doctor` | You, or Claude when something does not work |
| `report` | The final report | `/devpilot:report` | You, or Claude when all work is finished |
| `help` | Short help | `/devpilot:help` | You |
| `pause` | Running agents finish, nothing new starts | `/devpilot:pause` | Only by you |
| `stop` | Stop and release coordination | `/devpilot:stop` | Only by you |
| `resume` | Continue after a pause, stop, restart or in a new session | `/devpilot:resume [takeover]` | You |
| `activate` | Turn DevPilot on for this project, or check how it runs beside other plugins | `/devpilot:activate [disable <plugin>]` | Only by you |
| `deactivate` | Turn it off for this project and restore changed settings | `/devpilot:deactivate` | Only by you |

## Hooks

All hooks run `node hooks/hook.mjs <event>`. In a project that does not use DevPilot they do nothing.

| Hook | Trigger | Responsibility |
|---|---|---|
| `SessionStart` | A session starts, resumes, is cleared or compacted | Check again how DevPilot runs beside other plugins; after a restart, mark the previous session's agents as interrupted so their work starts again; brief the session on the saved state |
| `UserPromptSubmit` | You send a message | Record approvals you typed, such as `approve A-1`. Only text you typed counts, and only in the coordinating session |
| `PreToolUse` | Before agent starts, file edits, shell commands (Bash, PowerShell and Monitor), EnterWorktree, questions, scheduling and messages | Match agents to tickets; refuse writes to the saved state, commands that would approve for you, starting another Claude Code session, and agents without a ticket editing files; while DevPilot runs, refuse commands that create, switch, rename or delete a branch, make a worktree or push, EnterWorktree and agents started with `isolation: "worktree"`, for the coordinating session and every agent, and as a backstop commands that name such a git or gh command but cannot be read with certainty ([branches and parallel work](branches-and-workers.md)); refuse commits, resets and the like for DevPilot's own agents. This is a best-effort check inside Claude Code's tools: if the hook fails with an error, only DevPilot's own agents are refused; if it is stopped at its time limit, the command goes ahead |
| `PostToolUse` | After any tool | Note agent activity and the files they edit; match an agent to its ticket when it reads its assignment; record an approval you chose in a question dialog that shows it |
| `PostToolUseFailure` | An agent start or shell command failed | Record a failed agent start; measure what a failed command changed |
| `SubagentStart` | An agent starts | Tie the agent to its ticket |
| `SubagentStop` | An agent finishes | Receive its result directly from Claude Code, check it and refuse incomplete ones. The result is kept in `.devpilot/inbox` until it is safely recorded |
| `PreCompact` | Before Claude Code shortens the conversation | Save a checkpoint |
| `Stop` | A turn is about to end | If work is ready, say what to do next. Gives up after two attempts without progress, so it cannot loop. While a background process asked for in the last two minutes may be starting, reminds once not to start a second one. After that reminder, with no agent working, it is asked for again. Also passes on notices, such as a finished pull request |
| `ConfigChange` | Claude Code settings change | Check again how DevPilot runs beside other plugins |
| `SessionEnd` | The session ends (not after `/clear`) | Mark this session's running agents as interrupted and release coordination, so another session can take over |

The checks in the hooks are a safeguard against mistakes and ordinary attempts, not a security boundary. See [security](security.md) and [known limits](limitations.md).
