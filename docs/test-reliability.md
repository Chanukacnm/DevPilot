# Test reliability, failure classes and measured metrics

> **In development** (not in release 0.2.3). **Evidence: Tested.** Failure classes, retries, flaky detection, the measured metrics and the verification levels of the report are covered by unit tests and by tests that run small scripted checks on sample projects, not by real projects. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

## Why a check failed

When a check fails, DevPilot records one failure class with it, next to the command, the exit code, the duration and the log. The class is read only from what was recorded: whether the time limit stopped the check, whether the program could start, the exit code, a signal, and the output. When none of these names a cause, the class is `unknown`. DevPilot does not guess.

| Class | Read from, for example |
|---|---|
| `application-defect` | A failed assertion (`AssertionError`, `expect(received)`, `--- FAIL:`, a panic), or failing tests reported by the runner with no other cause in the output |
| `test-defect` | A failing `before each` or `after all` hook, a missing fixture, `describe is not defined`, an obsolete snapshot, errors while collecting tests |
| `configuration` | An unknown option, an invalid configuration, a required environment variable that is not set |
| `environment` | The program could not start, `command not found`, exit code 127, a permission error |
| `dependency` | A package that cannot be found or resolved (`Cannot find package`, `No module named`, `ERESOLVE`) |
| `resource` | No space left on the disk, out of memory, too many open files |
| `concurrency` | A port already in use, a locked database or file, a deadlock, a data race report |
| `external-service` | A connection that was refused, reset or timed out, a name that did not resolve, a 502, 503, 504 or 429 answer |
| `authentication` | A 401 or 403 answer, an invalid or expired token, bad credentials. A failed assertion that mentions 401 or 403 is an `application-defect`: the code under test gave the wrong answer, nobody refused access |
| `runtime-limit` | The check ran past its time limit (`timeoutSeconds`) and was stopped, exit code 124, or a test-level timeout |
| `flaky` | Set only by flaky detection, below. Never read from one run |
| `unknown` | Nothing above |

The same classes are recorded for failed CI jobs, next to the existing split between code and infrastructure. One CI change comes with them: a job whose log shows that access was refused, and no failed assertion, is a permanent infrastructure failure and is escalated, because a corrective code task cannot fix someone's credentials.

The report shows the class of each failing check, and `devpilot ci failures` shows the class of each CI failure.

## Retries

A check that fails for a **transient** reason is run again, a limited number of times. Transient means `environment`, `resource`, `external-service` or `runtime-limit`. A defect, a configuration or dependency problem, a concurrency conflict, an authentication failure or an unknown failure is never retried: another attempt would only hide it.

One exception comes from DevPilot itself. With `concurrency.testRunners` set to `auto` (the default), checks run beside each other. A check that fails while another check ran beside it, in a way that check can cause, runs once more alone, unless `reliability.retries` is 0: a conflict between processes over a port, a file, a lock or a database (`EADDRINUSE`, `EBUSY`, `database is locked`, `SQLITE_BUSY`, a lock wait timeout), resource exhaustion, or a time limit. That run gets one attempt and decides, and the record keeps both (the first marked as beside others). A pass alone shows as a pass on a retry. An assertion, a race inside the code under test (a data race, a deadlock, a concurrent modification), a permanent cause and any other failure are not run again, and results that change between runs still make a check flaky. File tests that share a port, a file or a database should get a `concurrency.resources` entry, so that they never run together.

Some causes inside those four classes are permanent, and are never retried whatever `retryOn` says: a program that does not exist (`command not found`, exit code 127), a refused permission (`EACCES`, `EPERM`), an unsupported engine, and a host name that does not resolve (`ENOTFOUND`, nearly always a wrong address). The record names the permanent cause, and its note and the report say "Not retried:" with that cause, so it is clear why a check that may retry got one attempt. A temporary name lookup failure (`EAI_AGAIN`) and a briefly busy machine (`EAGAIN`) are still retried.

When the output names more than one cause, every cause is kept in the record (`signals`), each with its reason and whether it counted:
- A failed assertion outranks words about access anywhere in the output.
- A service error or time limit written inside a failed expectation (for example `Received: 503 Service Unavailable`) is the value the code returned, so it does not count as an outage.
- A failure with a refused connection on one line and a failed assertion on another is marked `mixed`.

- `reliability.retries` (default 1, at most 5) is the number of extra attempts. 0 turns retries off.
- `reliability.retryOn` lists the classes that are retried. Only the four transient classes are accepted, so no configuration can retry a defect.
- `reliability.retryDelaySeconds` (default 2) is the wait between attempts.
- `reliability.totalTimeoutSeconds` (default 0, off) is the budget for everything one check may take: the first attempt, every retry, the waits between them and stopping a process that ran too long. It is measured on the monotonic clock, so a change of the system time does not move it. Each attempt's time limit is cut so that stopping it still fits in what is left. A retry starts only when the time left after its wait is at least what the last attempt took. The record keeps the elapsed time, and its note says when the budget cut an attempt or ended the run. If stopping a process still runs past the budget, the note gives the overrun in milliseconds.
- Before every retry, and during the wait before it, the run checks three things. It stops, and says why, when work was paused, stopped or turned off; when another process took over the check; or when project files changed.
- No retry starts when project files changed during the attempt.
- A process that an attempt left running (a server holding a port, for example) is stopped as soon as the attempt is over, before a retry starts: outside Windows the attempt's whole process group is stopped (tested on Linux). On Windows a process ID can be reused at once by another program, so nothing is stopped by number; the note says that a process was left behind. A check that runs past its time limit is stopped with everything it started on every system.

Every attempt is kept in the evidence record (`attempts`), and the log shows each one. A check that passes on a retry is recorded with the outcome `passed-on-retry` and a note that names the failed attempts. It is not shown as a plain pass. A check that fails on every attempt is recorded as failed, with the class of its last attempt.

Visual checks are not retried.

## Flaky checks

A check is flaky only on evidence: separate runs on exactly the same content gave different results. "The same content" is the check's fingerprint, which already covers the command, every file the check depends on, the shared configuration files and the environment. Retries inside one run are not separate runs, so **a pass on a retry is never enough to call a check flaky**. Not counted either:
- a failure that something outside the test explains (configuration, environment, dependency, resource, a service or access);
- a run that DevPilot's own total time limit (`totalTimeoutSeconds`) cut short. The test did nothing wrong, so the record keeps the result with `budgetStopped`, and the report says that the budget ended it;
- a run recorded by version 0.2.3 or earlier. Those records have no failure class, so a failure caused by a database that was not running looks like any other. After an upgrade the first run on the same content is therefore judged on its own, not against them.

- `reliability.flakyThreshold` (default 1) is how many changes of result between runs on the same content make a check flaky. With 1, a failure followed by a pass on unchanged content is enough. 0 turns flaky detection off: every run then counts with its own result.
- A flaky check never counts as passing. Its result has the status `FLAKY`, so it is never reused, it becomes a finding for the task, it keeps the "checks" release condition open and it does not count for "locally verified".
- The flaky record keeps the runs that show it: each run's evidence ID, result, class and time. Up to 200 records are kept in the state; the oldest go first.
- A change to the check's files gives it a new fingerprint, and it is judged again from new runs.
- **Clearing a flaky mark.** The mark belongs to the content, so running the check again on the same content keeps it. It clears when the check runs on new content: fix the cause (a shared port, a race, an order between tests) in the test or the code, and the next run judges the new content. Three settings also stop it from blocking, each a decision you make in the configuration: mark the check `"deterministic": false` (its results are then never reused or judged as flaky), raise `reliability.flakyThreshold`, or set it to 0. The next run then counts with its own result.

Checks marked `"deterministic": false` and visual checks are left out of flaky detection. Their results are expected to vary, or are compared by pixels.

## Measured metrics

The implementation report has a section of performance figures. Each is worked out from times the state recorded when things happened. A figure without records says "none recorded"; nothing is estimated, and no percentage is shown without the durations behind it.

- **Worker utilization**: the work time of all workers, the time span they cover, how many ran at once on average and at most, and the share of `concurrency.maxWorkers` used on average.
- **Durations**: builders, reviews and fixes (from each worker's start and end), and check runs.
- **Queue wait**: from a worker's reservation to the moment Claude Code reported it started.
- **Delivery wait**: from a verified commit to the pull request that holds it, and from the pull request to its merge.
- **Duplicate work avoided**: results reused, unaffected checks not run, confirmation reviews, and CI corrective tasks shared by more than one failure.
- **Recovery time**: from a blocker to its resolution, from a CI failure to the passing run that resolved it, and from a failed check to its next passing run.
- **Retries**: runs that needed another attempt, and runs that passed on a retry.
- **Models and tokens**: only what Claude Code reported. A model that was only requested is not counted, and tokens are shown only when the runtime reported them.

The figures are counts and durations only, with no file names or content. They are worked out on this computer when the report or the dashboard asks, and never sent anywhere. Set `reliability.metrics` to `false` to turn them off.

## Verification levels in the report

The implementation report and `devpilot readiness show` keep five levels apart, each with its own evidence:

1. **Local verification**: tasks implemented and verified, and the latest result of each check, with its command, exit code, duration, attempts and failure class.
2. **Integration verification**: the combined change before delivery (without pull requests, every check on the committed branch), integration and end-to-end checks.
3. **Remote delivery**: CI results, pull request reviews and merges, from a real provider only.
4. **Human acceptance**: the user acceptance gates of the plan. When no task has one, the level says "not required" rather than "reached".
5. **Production readiness**: release conditions, the deployment authorization you typed, and the configured deployment checks.

A level is never inferred from another: passing local checks say nothing about CI, and a merged pull request says nothing about production.
