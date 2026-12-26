# Commands

## In the chat

| Command | What it does |
|---|---|
| `/devpilot:start [what to build]` | Set up the project and start |
| `/devpilot:init` | Set up without starting |
| `/devpilot:import <file> [--instructions]` | Read requirements or standing rules |
| `/devpilot:plan [change]` | Show or change the plan |
| `/devpilot:execute` | Continue the approved plan |
| `/devpilot:status` | Progress, release readiness, agents, what is waiting and since when, last checkpoint |
| `/devpilot:board` | Open the local dashboard |
| `/devpilot:decisions` | Open questions and approvals |
| `/devpilot:blockers` | What is stuck and how to solve it |
| `/devpilot:delivery` | Pull requests |
| `/devpilot:capabilities` | Skills, agents and scripts made for this project |
| `/devpilot:prototype [idea]` | A clickable prototype with made-up data, to show an idea before it is built |
| `/devpilot:configure [setting] [value]` | Change settings |
| `/devpilot:pause`, `/devpilot:stop`, `/devpilot:resume` | Control the work |
| `/devpilot:activate`, `/devpilot:deactivate` | Turn the plugin on or off for this project |
| `/devpilot:doctor` | Check the installation and project |
| `/devpilot:report` | Final report |
| `/devpilot:help` | Short help |

Approvals are answered by typing `approve A-1`, `approve A-1 A-2` or `reject A-1`. A question gets your own answer with `approve A-3 use PostgreSQL`. An option is chosen with approve: a reject that names an option (`reject A-3 OK`) is not recorded, because it does not say which way it is meant. Only a message you type counts. Claude cannot approve for you.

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

## On the command line

The skills use one program, `devpilot`. Inside a session Claude Code makes it available by itself. Run `devpilot help` for the full list. The most useful for people:

```text
devpilot status                 progress, release readiness, waits and the last checkpoint
devpilot status --wait          only what the work waits for now
devpilot tasks [group]          tasks with their state
devpilot show T7                everything about a task, finding, review or approval
devpilot log                    what happened last
devpilot metrics                times, tests and reviews as data
devpilot doctor --repair        check, and rebuild a damaged snapshot
devpilot doctor --restore-snapshot   continue from the last snapshot when the journal was lost
devpilot delivery amend <PR> T7 ask to add a verified task to an open pull request
devpilot branch                 the checked-out branch, the pull request targets and what needs an approval (docs/branches-and-workers.md)
devpilot branch allow-protected [commit|push]   ask for your typed approval to commit or push on the protected branch that is checked out
devpilot branch allow-worktrees ask for your typed approval of separate working copies for parallel tasks
devpilot hold T7 [reason]       stop a task, --release to continue
devpilot finding accept F-4 --reason "..."   ask to accept the remaining risk of a review finding
devpilot blockers               open blockers with risks, who has to act, and STALE when nothing happened for a while
devpilot blocker analyse B-2 --risk "..." --owner user --recommended "..."   record an analysis; it changes nothing else
devpilot decisions              decisions by their A-n: state (active, pending, rejected, superseded), what each option leads to, risks, who may decide, who decided and how, and the state of each task
devpilot decision add --question "..." --option A --option B --consequence "..." --consequence "..." --recommended A --risk "..." --authority "external:finance team"
devpilot decision add --supersedes A-4 --recommended "SQLite"   ask an answered question again to change its answer
devpilot config set <key> <value>   design.lifecycle after planning began takes effect only for a new plan (devpilot plan again)
devpilot config migrate [--write]   move the settings file to the current format; a dry run without --write
devpilot template [list|check|show <name>|apply <name>]   workflow templates (in development, see policies)
devpilot extension [list|enable|disable|remove|run] <id>  local extensions (in development, see extensions)
devpilot plan apply plan.json   use a plan you wrote yourself
devpilot migrations check       changed migrations, what each needs, and whether delivery is held (in development, see migrations.md)
devpilot env [--write]          propose a local development environment; --write creates only missing files (in development, see dev-environment.md)
devpilot security scan [--only kinds | --all]   dependencies, licences, secrets and the scans the policy requires; --all runs every scan (see security-scanning.md)
devpilot contract [part] [--against file]       the code against the approved contracts; exit 1 drift, 3 not checked (see contracts.md)
devpilot impact FR-1 [FR-2 ...]  what a requirement change reaches; a word that is not a requirement is named, and nothing is assessed
```

A flag that needs a value (`--only`, `--against`, `--base`), given without one, and a word a command does not take (`devpilot env extra`), print the command's syntax and exit 2.

Add `--json` for output that programs can read. How each figure is counted is in [progress](progress.md).

A review finding can be left open only with your typed approval of `devpilot finding accept`. It stays on record as accepted risk. Failing checks, unmet acceptance criteria and problems the engine found cannot be accepted; they are corrected.

### Review findings of the planning stages

The requirements, design, architecture and plan reviews keep every finding they report, of every severity, with an ID of the form `SF-n` (stage finding). These IDs are separate from the `F-n` findings of task reviews. A finding keeps its ID when a later round reports it again, also in other words when the reviewer gives the ID, and every round's verdict and findings stay in the stage's results.

| State | Meaning |
|---|---|
| open | Reported and not settled |
| reassess | A requirement it names, or the requirements it was raised on, changed. The next round of its review reports it again or settles it. It is never deleted |
| resolved | A later round did not report it again, or the reviewer named it as corrected, or (only for a finding that does not block) it was closed with evidence through `devpilot findings resolve` (recorded as `by: cli`) |
| superseded | A later finding replaces it and names it in `supersedes`. Both stay on record |
| accepted | You accepted it with a typed approval |

What blocks follows `review.blocking`. A security finding (category `security` or `privacy`, or strong security terms such as injection, XSS, CSRF, passwords, credentials, secrets, token leaks, encryption, vulnerabilities, privilege escalation, authentication bypass, missing authorization, authentication or access control checks, unauthenticated endpoints, IDOR, GDPR, plain-text HTTP or data in plain text, or an attacker; ordinary words such as "authorise", "permissions" or "no authorisation step" for a business approval do not) counts as at least `review.securityFloor` (medium when not set) and blocks whatever its severity, so a low security point never stays open without your typed acceptance. Blocking findings send the reviewed document back while the review has rounds left (`review.maxRoundsPerStage`, 3 when not set, counted since its last round that requested no changes, or your guidance, and across replans). After that the stage is blocked: give guidance with `devpilot stage retry <guidance>`, or type the approval that `devpilot stage accept` asks for. Planning again or importing requirements never starts another round by itself once the rounds are used up. An accepted finding that a later round reports with a higher severity, as a security finding, or with other expected or actual text is open again and needs a new typed acceptance. A round cannot report a finding again and supersede it at the same time.

Each review stage shows one status: `clean`, `changes requested`, `findings carried forward`, `accepted risk` or `blocked`. It is never `clean` while one of its findings is unresolved. `devpilot status`, the journal, `/api/overview` (`stages[].review` and `stageFindings`), the dashboard and the VS Code overview show the same status and the same open findings. A review that is not clean (findings carried forward, accepted risk, blocked) is shown there also when none of its findings is open; the VS Code Implementation Plan shows it beside the stage, for example `done · review: accepted risk`. Delivery is held while a blocking stage finding is open.

```text
devpilot findings                         open stage findings and the status of each review (--all: every record, --json)
devpilot findings carry [SF-n ...] [--to <stage>]   carry open findings to a later stage, or to implementation, without planning again
devpilot findings resolve SF-3 --evidence "..."     close a finding that does not block, with what shows it is resolved
devpilot findings accept SF-3 [SF-4] --reason "..." ask for your typed approval to accept them (devpilot finding accept SF-3 does the same)
devpilot show SF-3                        one stage finding with its rounds and history
```

`devpilot import <file> --no-replan` reads a changed requirements file without planning again. Without it, an import that changes requirements after a plan exists plans again from the requirements; open stage findings stay with their IDs, and the ones the change reaches are marked `reassess`. To have open findings handled without restarting the requirements, use `devpilot findings carry` instead of importing them as a requirements file.

A blocker names who has to act: `user`, `coordinator`, `agent:<role>` for a named agent role, or `external:<who>` for an outside party. Without an analysis it is worked out from the kind of blocker. An open blocker that nobody touched for `blockers.staleHours` (24 by default) is shown as stale, in `devpilot blockers`, the status and the report, and you are told once. Recording an analysis counts as touching it.

A decision has one ID: the approval ID you answer it with (A-n). The command line, the dashboard, the VS Code sidebar, `DECISIONS.md` and the agents all use it. The D-n that versions up to 0.2.3 showed is kept as its earlier ID and is shown beside it. To change an answer, ask again with `--supersedes`: the old answer holds until you answer the new question, and then it is listed as superseded. Before planning, decisions that name a requirement which was removed or changed since, and two answers in force for the same question, each become one blocker for you (see [the decision record](decisions/decision-ids.md)).

A decision lists what each option leads to. `--consequence` is given once for each `--option`, in the same order. `--authority` says who may decide when it is not you; the question then says so, and you answer only if you speak for them.
