# How the figures are calculated

Every figure that `devpilot status`, the dashboard, `devpilot report` and the briefing at a session start show is counted from the saved project state. Nothing is estimated, and the same rules apply on every screen. The code is in `src/lib/report.mjs` (`progress`, `evidenceState`, `releaseReadiness`) and `src/lib/engine.mjs` (`wakeConditions`).

## Which tasks count

- Only tasks that do the work count: a task split into smaller tasks is not counted itself, so nothing is counted twice.
- Tasks of the plugin's own skills and agents are not counted.
- Review cycles, findings and checks are not tasks and never count as tasks.
- **Approved scope** is every counted task that is not deferred. Blocked and failed tasks stay in it, so resolving or removing a blocker never improves a percentage by itself.
- **Deferred** tasks are counted on their own and are in no other figure.

Each task has exactly one state on screen. The groups below divide the approved scope with no overlap.

| Figure | Rule |
|---|---|
| Approved tasks | Tasks in the approved scope |
| Verified | Tasks whose verification is complete: verified and waiting for a commit, committed, queued, in a pull request, or merged |
| Implementation percentage | Verified ÷ approved tasks × 100, rounded down to one decimal, so 100 % means all of them |
| Active | Being built, being reviewed, being fixed or being tested |
| Being fixed | Tasks in bug fixing after a review |
| Being tested | Tasks waiting for or in a test run, including implemented tasks not tested yet |
| Ready | Tasks that can start now, including interrupted ones |
| Waiting | Tasks waiting for an approval or for tasks they depend on |
| Blocked | Tasks on hold, blocked by a blocker or behind an open gate |
| Failed | Tasks whose implementation failed and that have not started again |
| Deferred | Deferred tasks, outside the approved scope |
| Committed | Tasks in the approved scope with a commit |
| Verified commits | Commit records the engine made after verification, or a commit of yours that is exactly the reviewed change. Commits found in the history that belong to no task do not count |
| Delivered | With pull requests on: tasks whose pull request is merged. Their percentage uses the approved scope |
| In an open pull request, queued | Tasks in an open pull request; tasks committed and waiting for one or held back |
| Acceptance criteria | Criteria of approved tasks a reviewer marked as met, of all their criteria |

## Checks and evidence

| Figure | Rule |
|---|---|
| Checks run, reused, not needed | Totals over all test runs of tasks. A reused result is never counted as run |
| Invalidated evidence | Saved results that no longer count because the content they were taken for changed: a newer result for different content replaced them, or project files changed while they ran |
| Pending regression checks | Tasks tested before that wait to be tested again (after a fix, a change after review or a conflict with newer commits), plus checks whose newest result was taken while files changed |
| Failing checks | Checks whose newest result is a failure. An older failure that a newer result replaced does not count |

## Release readiness

Release readiness is reported apart from implementation progress: a task can be verified while something else still stands in the way of a release. It is a list of five conditions, shown as "conditions met of 5". It is not a percentage of work.

| Condition | Met when |
|---|---|
| Tasks verified | Every task in the approved scope is verified, and there is at least one |
| Blockers | No blocker is open |
| Checks | No check's newest result is a failure |
| Findings | No review finding of high or critical severity is open, fixed but not yet checked, or disputed. A risk you accepted does not count |
| Delivery | With pull requests on, every approved task is merged. Without them, every approved task is committed |

Ready means all five are met. Formal QA, user acceptance and approval for production stay separate gates and are not part of this figure.

## Waiting and checkpoints

- **Waiting for** lists the wake-up conditions on record. Each is kept in the state with what is awaited, since when, and what ends it, for example "your answer to A-1, since 10:05. Ends when the user answers". The engine updates them when `devpilot next` finishes, while the background process waits, when a turn ends, when work is paused or resumed, at a checkpoint and at a session start. A condition that holds on keeps the time it began; one that no longer holds is marked as ended. They are saved like everything else, so a new session after a restart reads them.
- **Last checkpoint** is the time and the reason of the last saved checkpoint: before the conversation was shortened, or with `devpilot checkpoint`. Checkpoints saved by an earlier version show "saved".
- **Objective** is the objective of the approved plan, or else the first line of the idea you gave.
