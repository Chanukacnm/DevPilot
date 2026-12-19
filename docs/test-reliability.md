# Test reliability, failure classes and measured metrics

> **Experimental.** Failure classes, retries, flaky detection, the measured metrics and the verification levels of the report are covered by unit tests and by tests that run small scripted checks. None of it has been seen working in a real Claude Code session yet. [How each capability was verified](verification-status.md) will list it once there is evidence.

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

Some causes inside those four classes are permanent, and are never retried whatever `retryOn` says: a program that does not exist (`command not found`, exit code 127), a refused permission (`EACCES`, `EPERM`), an unsupported engine, and a host name that does not resolve (`ENOTFOUND`, nearly always a wrong address). The record names the permanent cause. A temporary name lookup failure (`EAI_AGAIN`) and a briefly busy machine (`EAGAIN`) are still retried.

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

Every attempt is kept in the evidence record (`attempts`), and the log shows each one. A check that passes on a retry is recorded with the outcome `passed-on-retry` and a note that names the failed attempts. It is not shown as a plain pass. A check that fails on every attempt is recorded as failed, with the class of its last attempt.

Visual checks are not retried.

## Flaky checks

A check is flaky only on evidence: separate runs on exactly the same content gave different results. "The same content" is the check's fingerprint, which already covers the command, every file the check depends on, the shared configuration files and the environment. Retries inside one run are not separate runs, so **a pass on a retry is never enough to call a check flaky**. A failure that something outside the test explains (configuration, environment, dependency, resource, a service or access) is not counted either.

- `reliability.flakyThreshold` (default 1) is how many changes of result between runs on the same content make a check flaky. With 1, a failure followed by a pass on unchanged content is enough.
- A flaky check never counts as passing. Its result has the status `FLAKY`, so it is never reused, it becomes a finding for the task, it keeps the "checks" release condition open and it does not count for "locally verified".
- The flaky record keeps the runs that show it: each run's evidence ID, result, class and time. Up to 200 records are kept in the state; the oldest go first.
- A change to the check's files gives it a new fingerprint, and it is judged again from new runs.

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
2. **Integration verification**: the combined change before delivery, integration and end-to-end checks.
3. **Remote delivery**: CI results, pull request reviews and merges, from a real provider only.
4. **Human acceptance**: the user acceptance gates of the plan. When no task has one, the level says "not required" rather than "reached".
5. **Production readiness**: release conditions, the deployment authorization you typed, and the configured deployment checks.

A level is never inferred from another: passing local checks say nothing about CI, and a merged pull request says nothing about production.
