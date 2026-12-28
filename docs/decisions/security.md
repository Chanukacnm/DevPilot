# Decision: code, container, configuration and authentication scans, and how security findings close

## Context

The security gate knew three scans: dependencies, licences and secrets. A finding was closed as soon as a later scan no longer reported it, had no owner, and created no work in the plan. Insecure code, container and infrastructure settings, insecure application configuration and unprotected API operations were not looked at, and external scanners could not contribute.

## Decision

- Five scan kinds are added to `SCAN_KINDS` and to the `policy.security.scans` enum: `sast`, `iac`, `config` and `auth` (built in, in `src/lib/codescan.mjs`) and `tools` (semgrep, trivy, checkov and gitleaks, only when installed and only with local configuration, in `src/lib/scantools.mjs`).
- The policy gets `security.acceptanceDays.critical|high|medium|low`, merged with the `atMost` rule like `maxAcceptanceDays`.
- Security findings (the `security` collection) get new fields: `owner`, `ownerSource`, `component`, `rule`, `file`, `line`, `cwe`, `task`, `tasks`, `closure`, `acceptances`, `tasksExhausted`, `previous`, `movedTo`, and a new status `fix-review` between `open` and `fixed`. Plan items get a `security` field naming the finding a fix task belongs to. `meta.securityTasks.seq` numbers the `SEC-FIX-n` tasks.
- A blocking finding in a project with a plan gets a fix task through `applyPlan`, which needs the user's scope approval like every new task. A finding with a fix task closes only when its task is verified with a passing, independent, current review by the `security-reviewer` agent and a changed test file.
- The delivery gate runs the required built-in scans again when the checked-out commit changed. Code scans are out of date when the commit's tree differs from the one scanned.
- New command: `devpilot security assign <ID> --owner <name>`.
- Review packets list the pattern hits on added lines as information for the reviewer; they never fail a task by themselves.

## Consequences

- Stricter, never weaker: `fix-review` still blocks delivery, and a required code scan that is out of date holds delivery until it runs again. A finding without a fix task (no plan) closes on scan evidence as before.
- A fix task is high risk, so it gets a review by the security reviewer: with one or two reviews (`review.minReviews`, 1 by default) after the first review, and again after a correction of a finding it reported or a change to a sensitive area; with three or more in its security cycle. Without that review its finding is not closed; DevPilot adds up to three attempts and then leaves the finding to a person.
- At most 500 findings of one scan are stored; a scan with more is incomplete and fixes nothing.
- The built-in rules are line-based. They miss problems spread over several lines and can report false positives; both are documented in docs/security-scanning.md, which marks all of this as experimental.

## Compatibility

- Existing findings without the new fields keep working: the owner is derived from the kind, and a finding without a task closes as before.
- Existing policies stay valid. The new enum values and `acceptanceDays` are optional; a policy that sets none of them behaves as before: a plain `devpilot security scan` runs dependencies, licences and secrets, and only findings of those scans hold delivery. The new scans run with `--all` or `--only`, and their findings hold delivery and get fix tasks only when the policy names the scan in `security.scans`; otherwise they are reported as not gated. (The first build of this batch ran all eight scans by default and gated every finding; that was corrected before release.)
- A code finding whose line is edited gets a new ID. It continues the earlier finding of the same rule and file when that one is no longer reported: the owner and the fix task carry over, and both records link to each other (`previous`, `movedTo`). The earlier one is closed as moved. An accepted risk does not carry over: a typed acceptance is bound to the line the user saw, so the changed line needs a new acceptance or a fix.
- `recordScan`, `runScans`, `securityGate`, `deliveryGate`, `askToAcceptSecurityRisk` and `applyAcceptances` keep their signatures. `runScans` takes an extra `tools` option.
- The `security.scans` schema allows eight values instead of three; an older DevPilot reading a policy that names a new kind reports it as invalid rather than ignoring it.
