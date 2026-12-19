# Decision: failure classes, retries, flaky checks and measured metrics

## Context

Failed checks were recorded only as failed, with an exit code and a note. Nothing said whether a failure came from the code, the test, the machine or a service, a check that failed once because a service was down failed the task, and a check whose result changed on unchanged content was not noticed. The report had a few counters but no durations, waits or recovery times, and it listed readiness states as one sequence without separating what people accepted.

## Decision

- A new configuration section `reliability`: `retries` (default 1, 0 to 5), `retryOn` (only `environment`, `resource`, `external-service`, `runtime-limit` are accepted by the schema), `retryDelaySeconds` (default 2), `flakyThreshold` (default 1) and `metrics` (default on). It is not part of the approved policy fingerprint: retries never change what passes, and metrics change nothing.
- Evidence records get new fields: `result` (the raw PASSED or FAILED of the run), `outcome` (`passed`, `failed`, `passed-on-retry`, `failed-after-retry`, ...), `failure` (`{ class, transient, reason }`) and, after a retry, `attempts` (at most six).
- A new evidence status and state `FLAKY`. Every consumer that checks for `PASSED` treats it as not passing. `validEvidence` includes it, so an older pass of the same content is not reused past it.
- `meta.flaky`: the flaky record of each check and fingerprint, at most 200 records, oldest dropped first.
- `execute()` also returns `timedOut`, `signal` and `failure`. `executeWithRetries()` is new.
- CI failure records get `failure` (the same classes). A job whose log shows refused access is now a permanent infrastructure failure, escalated at once, instead of a code failure with a corrective task.
- The readiness record gets `acceptance` (user acceptance gates), and `readinessText` groups the states by level. `READINESS_LEVELS` lists the levels.
- `overview()` gets `performance`. The "checks" release condition is met only without failing and without flaky checks.
- A new journal event type `test.flaky`.

## Consequences

- A check that fails because a service or the machine had a problem gets one more attempt by default. A defect never does. Every attempt is kept, and a pass on a retry is shown as such.
- A check that failed and then passed on unchanged content is flaky, does not count as passing and becomes a finding for its task until its content changes and it is judged again.
- The report shows measured durations and waits, and "none recorded" where the state has no times.

## Compatibility

- Configurations without the section get its defaults. Existing approvals stay valid.
- Evidence records of earlier versions have no `result`, `outcome` or `failure`. Flaky detection reads their result from their status; reports show them as before.
- The readiness text now has level headings and indented state lines. The state lines themselves are unchanged.
