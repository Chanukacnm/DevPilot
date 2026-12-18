# Commands

## In the chat

| Command | What it does |
|---|---|
| `/devpilot:start [what to build]` | Set up the project and start |
| `/devpilot:init` | Set up without starting |
| `/devpilot:import <file> [--instructions]` | Read requirements or standing rules |
| `/devpilot:plan [change]` | Show or change the plan |
| `/devpilot:execute` | Continue the approved plan |
| `/devpilot:status` | Progress, agents, what is waiting |
| `/devpilot:board` | Open the local dashboard |
| `/devpilot:decisions` | Open questions and approvals |
| `/devpilot:blockers` | What is stuck and how to solve it |
| `/devpilot:delivery` | Pull requests |
| `/devpilot:capabilities` | Skills, agents and scripts made for this project |
| `/devpilot:configure [setting] [value]` | Change settings |
| `/devpilot:pause`, `/devpilot:stop`, `/devpilot:resume` | Control the work |
| `/devpilot:activate`, `/devpilot:deactivate` | Turn the plugin on or off for this project |
| `/devpilot:doctor` | Check the installation and project |
| `/devpilot:report` | Final report |
| `/devpilot:help` | Short help |

Approvals are answered by typing `approve A-1`, `approve A-1 A-2` or `reject A-1`. A question gets your own answer with `approve A-3 use PostgreSQL`. Only a message you type counts. Claude cannot approve for you.

With `commits.auto` off, each verified task asks before it is committed. A commit you make yourself is used when it contains exactly the reviewed change.

### Why some commands are not separate

A few commands are kept out of the chat list so that it stays short. What they would do is here:

| You might look for | Where it is |
|---|---|
| tasks | `devpilot tasks [group]`; the dashboard shows the same |
| agents | `/devpilot:status` lists the running agents and their tasks |
| reviews | `devpilot show T7` shows a task's reviews and findings; `/devpilot:report` sums them up |
| team, sync | `devpilot team` shows who works on what; `devpilot team sync` reads which tasks the others hold and publishes this session's claims. Both need `team.enabled` |
| urgent | `devpilot urgent T7` moves a task and what it needs to the front |
| checkpoint | `devpilot checkpoint` checks the saved state and records a safe point |
| architect | The architecture is planned and reviewed as part of `/devpilot:start` for a new project, and changed with `/devpilot:plan` |
| prototype | `/devpilot:prototype` |

## On the command line

The skills use one program, `devpilot`. Inside a session Claude Code makes it available by itself. Run `devpilot help` for the full list. The most useful for people:

```text
devpilot status                 progress
devpilot tasks [group]          tasks with their state
devpilot show T7                everything about a task, finding, review or approval
devpilot log                    what happened last
devpilot metrics                times, tests and reviews as data
devpilot doctor --repair        check, and rebuild a damaged snapshot
devpilot doctor --restore-snapshot   continue from the last snapshot when the journal was lost
devpilot delivery amend <PR> T7 ask to add a verified task to an open pull request
devpilot hold T7 [reason]       stop a task, --release to continue
devpilot finding accept F-4 --reason "..."   ask to accept the remaining risk of a review finding
devpilot config set <key> <value>
devpilot plan apply plan.json   use a plan you wrote yourself
```

Add `--json` for output that programs can read.

A review finding can be left open only with your typed approval of `devpilot finding accept`. It stays on record as accepted risk. Failing checks, unmet acceptance criteria and problems the engine found cannot be accepted; they are corrected.
