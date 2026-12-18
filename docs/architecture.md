# How it works

The engine decides and the model thinks. Everything that can be calculated is ordinary code: what is ready, what may run at the same time, which checks a change affects, what counts as reviewed, when something is committed. Agents do what needs judgment: planning, writing and reviewing.

```text
 you ──► Claude Code session (coordinator) ──► agents
                │        ▲                        │
        devpilot next    └── hooks: agent finished, session started, turn ending
                ▼                                 ▼
             engine ◄──────────────── results with a ticket
                │
   state · plan · reviews · tests · commits · pull requests · capabilities
```

## One round

1. The coordinator runs `devpilot next`. The engine brings its state in line with reality and returns the agents to start, each with a ticket.
2. Each agent reads an assignment file with only what it needs. It ends with a small structured result.
3. A hook receives the result directly from Claude Code. The engine checks it and refuses incomplete ones, so the agent can correct them.
4. `devpilot run` works in the background: it tests, verifies, commits and delivers. It ends when there is something to start.
5. When a turn would end although work is ready, the stop hook says what to do next. It gives up after two attempts without progress, so it cannot loop.

## Parts

| Folder | Contents |
|---|---|
| `src/lib/store.mjs` | State: a journal in which each entry contains the hash of the one before, and a snapshot built from it |
| `src/lib/plan.mjs`, `lifecycle.mjs` | Task tree, dependencies, states and allowed changes |
| `src/lib/bootstrap.mjs`, `registry.mjs` | Planning stages, requirements and rules with IDs |
| `src/lib/workers.mjs`, `packets.mjs` | Scheduling, ownership, tickets and assignments |
| `src/lib/review.mjs` | Review cycles and the final gate |
| `src/lib/impact.mjs`, `testing.mjs` | Which checks are affected, running them, evidence |
| `src/lib/workspace.mjs`, `commit.mjs` | Working copies, snapshots and commits |
| `src/lib/delivery.mjs`, `src/providers/` | Pull requests |
| `src/lib/capabilities.mjs` | Own skills, agents and scripts |
| `src/lib/activation.mjs`, `continuation.mjs` | Other plugins, stop hook, session start |
| `src/dashboard/` | Local read-only dashboard |
| `hooks/`, `skills/`, `agents/`, `bin/` | What Claude Code loads |

## A task

Each task has four separate states, because "done" means something different in each:

- implementation: proposed, assigned, in progress, implemented
- verification: testing, review, fixing, verified
- delivery: none, committed, queued, pull request open, merged
- activation: only for tasks that need approval before production

A task is verified when its last review was clean and covered exactly the current content, all criteria are met, no blocking finding is open, every affected check has a valid passing result and no secret was added. The commit contains exactly that content.

## Reviews

The first cycle sees the whole task. Each later cycle sees the difference between two snapshots, calculated by Git. A fix in a sensitive area, such as authentication or a database schema, also brings in the files that depend on it. When nothing changed, a cycle is a short confirmation with one focus.

## Tests

For each check the engine follows imports, named files and your mappings to find everything that can influence it. A result is valid for exactly that content, the command, the runtime version and the named environment variables. This includes the settings of the test runner, setup files named in the command and the project's own packages that a check needs. When something cannot be worked out, such as a module loaded by a calculated name, the check counts as affected by everything. A result for content that changed while the check ran is not kept. A file that Git ignores but the change imports becomes a finding.

When tasks were combined with newer commits, the branch is checked once with all of them, so tasks that work alone but not together are found also without pull requests.

## More than one session

One session coordinates. It holds a lease with a number that grows with each change of coordinator. Work from an earlier coordinator is refused, so two sessions cannot both change the state. After `/clear`, the same Claude Code process goes on coordinating with its new conversation. While its Claude Code process runs, a session keeps the lease, also while only its agents are working: another session takes over only when you choose `/devpilot:resume takeover`, which interrupts those agents. A session that crashes loses its lease as soon as its process is gone. If the process cannot be seen, for example on another computer or without `CLAUDE_PID`, the lease ends 20 minutes after the session, its agents or its background process were last active, or at once with `/devpilot:resume takeover`.

The background process counts as running while its process exists on this computer, even when a long Git call holds up its heartbeat, so a second one is not started. One that finds another background process recorded in its place ends itself.

## Beside other plugins

DevPilot Flow uses only its own state, rules and agents. It looks for other plugins that also run a development workflow and works in one of four ways:

| Mode | Meaning |
|---|---|
| Standalone | No other such plugin was found |
| Exclusive | Others are turned off for this project. This happens only when you asked for it or allowed it in advance |
| Independent coexistence | Another one is on, for example by your organization. Both work, separately |
| Conflict restricted | Another plugin or rule stops one kind of operation. Only that operation waits |
