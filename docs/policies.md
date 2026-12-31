# Policies and the security gate

> **In development** (not in release 0.2.3). **Evidence: Tested.** Tested with sample policies, recorded scan output and a simulated pull request service; not yet checked against real organization policies. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

A policy states rules that the project's settings and its deliveries must follow. There are two:

| Policy | Where | Who changes it |
|---|---|---|
| Organization | A JSON file named by the environment variable `DEVPILOT_ORG_POLICY` | Its owner. DevPilot only reads it |
| Project | The `policy` section of `.devpilot/config.json` | The project, with `devpilot config set policy.<field> <value>` |

Both have the form of [`schemas/policy.schema.json`](../schemas/policy.schema.json), need `"version": 1`, and are validated. The first `devpilot config set policy.<field> <value>` of a project starts the section with `"version": 1`. A field DevPilot does not know is an error, and a value that is not valid changes nothing. `revision` is a free label, shown with every check.

```json
{
  "version": 1,
  "revision": "2026-06",
  "review": { "minCycles": 5, "blocking": ["critical", "high"] },
  "security": { "scans": ["dependencies", "licences", "secrets"], "maxAllowedSeverity": "medium", "maxAcceptanceDays": 30, "licenses": { "deny": ["AGPL-3.0"] } },
  "agents": { "maxWorkers": 6, "modes": ["autonomous", "strict"] },
  "branches": { "noAutoMerge": true }
}
```

## The stricter value applies

For every field the stricter of the two values applies. A project can raise a minimum, lower a maximum or add to a list; it can never weaken an organization value. A weaker project value has no effect and is reported as a violation that names the field and both values. A field that is not set never weakens anything.

The policy does not duplicate the settings. Most fields say what the settings must be, and `devpilot policy check` names the setting to change:

| Field | Stricter is | Requires |
|---|---|---|
| `review.minCycles` | higher | `review.minReviews` at least this |
| `review.blocking` | more severities | `review.blocking` includes them |
| `review.requireRuntimeEvidence`, `review.allowEarlyExit` | true, false | the setting of the same name |
| `tests.required`, `tests.lint`, `tests.types` | true | a configured check (of kind `lint` or `types`) |
| `tests.deliveryScope` | `all` | `tests.deliveryScope` is `all` |
| `tests.deliveryEvidence` | `tree` | `tests.deliveryEvidence` is `tree` |
| `security.scans` | more scans | the scans recorded, complete and current before delivery: `dependencies`, `licences`, `secrets`, and (in development) `sast`, `iac`, `config`, `auth`, `tools` |
| `security.maxAllowedSeverity` | lower (`high`, `medium`, `low`, `none`) | unresolved findings above it block delivery. `medium` when not set |
| `security.allowRiskAcceptance`, `security.maxAcceptanceDays` | false, fewer days | limits on accepted risks. 90 days when not set |
| `security.acceptanceDays.critical`, `.high`, `.medium`, `.low` | fewer days | the longest acceptance of a finding of that severity, within `maxAcceptanceDays` (in development) |
| `security.licenses.deny`, `.review` | more IDs | added to `security.licenses.deny` and `.review` |
| `branches.noDirectPush`, `noSelfApproval`, `noAutoMerge` | true | DevPilot never does these. The policy can only reinforce it; `false` is reported |
| `commits.requireUserApproval` | true | `commits.auto` off |
| `approvals.everyTask` | true | `mode` strict |
| `approvals.highRiskSecurityApproval` | true | the `enterprise` workflow, which gives high-risk tasks a security approval gate |
| `approvals.designGates` | more gates | design first on, with these gates |
| `agents.maxWorkers`, `agents.maxReviewers` | lower | `concurrency.maxWorkers`, `concurrency.reviewers` |
| `agents.modes` | fewer modes | `mode` is one of them |
| `agents.generatedCapabilities` | false | `capabilities.enabled` off |
| `delivery.allowed`, `delivery.draft`, `delivery.maxCommitsPerPr` | false, true, lower | the delivery settings |
| `data.classification` | higher | `confidential` or `restricted` also requires the secrets scan |
| `data.teamSharing` | false | `team.enabled` off |
| `approvals.roles.<decision>` | more roles | the decision needs an approval by each role (see [approval roles](#approval-roles)) |
| `approvals.people.<role>` | fewer people | who holds the role. Where both policies name people, only those both name |
| `approvals.separationOfDuties` | true | whoever requested a decision or wrote the change cannot approve it |
| `standards.tools` | more tools | a check in `tests.units` runs each named linter or formatter (`eslint`, `prettier`, `ruff`…) |
| `architecture.forbiddenImports` | more rules | code in `from` imports nothing in `to`, checked with the import scanning of the test selection |
| `naming.branch`, `naming.commit` | more patterns | the branches delivery pushes and the subjects of commits waiting for delivery match every pattern. Every pattern runs with a time limit: 100 ms for all the names of one check, a second try from the same name if it was stopped, and 500 ms for all naming patterns together. A pattern stopped twice, or left without time, is reported as `POLICY_PATTERN_TIMEOUT` with the pattern, and the check fails. Before that, a pattern that repeats a group with alternatives, or a group in which every part is optional or repeated, such as `(\w+\s?)+` or `(a+)+`, is refused as `POLICY_PATTERN_INVALID` and never run, because it can take time that doubles with every character of a name. A repeated group with one part that occurs in every repetition, such as `^(?:[a-z]+-)*[a-z]+$`, is accepted. Patterns are limited to 200 characters. A branch name or commit subject longer than 200 characters is not checked and counts as not matching |
| `deployment.environments` | fewer | a deployment is authorized only for one of them, named with `devpilot readiness authorize --environment <name>` |
| `deployment.requiredApprovals`, `deployment.roles` | more | different people, and roles, who must approve a deployment |
| `data.fixtureNames`, `data.fixturePaths` | more | the names do not appear as words in fixtures (`fixtures`, `__fixtures__`, `testdata`, `test-data`, `seeds`, `*.fixture.*` and the paths given). A finding names the file, the line and the entry's position, never the name. Keep such names in the organization file, outside the repository |
| `agents.tools.<worker>` | fewer tools | builders, reviewers, fixers, analysts and stage agents (`stage`: the agents of the planning and design stages) get only these tools. Edits, shell commands, WebFetch and WebSearch outside the list are refused by the hook before they run; Read, Grep and Glob are named in the packet but not refused. The list is written into each packet |

The fields from `approvals.roles` on are in development (not in release 0.2.3): they are covered by unit and command-line tests, not yet by use with a real organization. A policy file that uses them is refused, as unreadable, by an older DevPilot.

## Approval roles

> **In development** (not in release 0.2.3). **Evidence: Tested.** Approval roles and separation of duties are covered by unit and command-line tests with sample policies, not by use with a real organization. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

Without roles, an approval needs the user's typed or chosen answer, as before. A policy can ask more:

```json
{
  "version": 1,
  "approvals": {
    "roles": { "deployment": ["release"], "architecture": ["architecture"], "policy-change": ["compliance"] },
    "people": { "release": ["rel@example.com"], "architecture": ["ana@example.com", "ben"], "compliance": ["cy@example.com"] },
    "separationOfDuties": true
  },
  "deployment": { "environments": ["staging", "production"], "requiredApprovals": 2 }
}
```

The decisions are `scope`, `task`, `requirements`, `ui-design`, `architecture` (the design gates and breaking API changes), `security` (accepted risks and security gates), `migration` (destructive migrations, changes to migration history, migration runs outside development, and commits of tasks that change migrations), `policy-change`, `commit`, `release` (release and UAT gates), `deployment` (deployment authorization and production gates) and `extension`. A task changes migrations when a file it changed or planned is a migration as [migration governance](migrations.md) finds them, including `migrations.paths`. The approvals that R1 added (in development, not in release 0.2.3) map to these decisions too: a push of a protected branch (`protected-branch` for a push) needs the roles of `release`, a commit on a protected branch (`protected-branch` for a commit) the roles of `commit`, task worktrees (`isolation`) the roles of `policy-change`, and accepting the open findings of a planning-stage review (`accept-stage-findings`) the roles of the decision that review checks: `requirements` for the requirements review, `ui-design` for the UX review, `architecture` for the architecture review and `scope` for the plan review, plus `security` when a security finding is among the accepted ones. Questions, plugin changes and additions to an open pull request are not decisions of the policy: they need the user's answer alone. The roles are `product-owner`, `architecture`, `ui`, `security`, `migration`, `compliance`, `code-review`, `release` and `deployment`.

- **Who is who.** A person is known by the local Git identity (`git config user.email` and `user.name`) or their `team.developer` name, and holds a role when `approvals.people` names one of these. Nothing external is asked. This is not authentication: anyone who can change the Git settings of the machine can claim a name. That includes the AI session itself: the main Claude session may edit `.devpilot/config.json` (and so `team.developer`) and run `git config`, so on a machine where Claude runs, a role check shows who the settings say is there, not who typed. Use the provider's branch protection where independent review must be enforced.
- **Signatures.** `approve A-n`, typed by a person who holds a role the request still needs, is recorded as their approval of exactly that version. The request is approved once every role has approved, and with `deployment.requiredApprovals`, that many different people. Until then it stays open and the answer says what it still needs. A role nobody holds is a policy violation, because such a decision could never be approved.
- **Separation of duties.** With `separationOfDuties`, the person who requested a decision (the Git identity of the session that asked) and the authors of the commits it is about cannot approve it; their answer is refused and nothing is recorded.
- **The recorded policy counts too.** Each request needs what the stricter of two policies asks: the policy that applies now and the policy recorded in the project's journal (`devpilot policy check` records it, see [Commands](#commands)). Their roles are added up, a role is held only by the people both name, and the larger number of people and separation of duties from either apply. So a role removed from the configuration for a moment, or an organization policy no longer named, approves nothing until the user has approved that weaker policy.
- **Bound to a version.** Every approval names the version it saw (its binding: the hash of the plan, the design, the commit and the environment). A request for another version starts again without approvals, so an approval of an earlier version never counts for a later one.
- **Typed only stays.** Decisions that count only when typed (the scope, designs, deployments, weaker policies, accepted security risks, destructive migrations, changes to migration history and migration runs outside development, breaking API changes, extensions, acceptances of planning-stage review findings, task worktrees and commits or pushes on a protected branch) still count only when typed, roles or not.
- **Several machines.** With `team.share` including `approvals`, approvals are shared with the developer name of the machine where they were typed. Another machine counts such an approval for its own request of the same decision and version, after checking the role and separation of duties against its own policy, so for shared approvals `approvals.people` must name developer names. A member file on the team branch speaks only for its owner: an approval in it under another developer's name is ignored, and at most one approval per member file counts for a request. A shared approval never approves by itself: the request is completed by an answer typed at that machine.

## Workflow templates

> **In development** (not in release 0.2.3). **Evidence: Tested.** Workflow templates are covered by unit and command-line tests only. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

A template describes how work is run: `stages`, `artifacts`, `taskTypes`, `roles`, `reviews`, `tests`, `gates`, `delivery` and `completion`, in the form of [`schemas/workflow-template.schema.json`](../schemas/workflow-template.schema.json) with `"version": 1`. The built-in templates are the fixed workflows (`auto`, `quick-fix`, `feature`, `full`, `enterprise`, `team`, `audit`); applying one does exactly what `devpilot mode set <name>` does.

A project's own templates are JSON files in `.devpilot/templates`. Each `extends` a built-in workflow and can only add to it: more review cycles, every check before delivery, draft pull requests, the task gate (strict mode) or design gates. A template is refused, with each reason, when it leaves out the scope gate, a design gate its workflow needs, the review or test stage of built work, `verified` from `completion`, or a gate or review the policy requires (`approvals.designGates`, `approvals.everyTask`, `approvals.highRiskSecurityApproval`, `review.minCycles`, `tests.deliveryScope`, `delivery.draft`). A template cannot turn on delivery, team sharing or anything else only the user authorizes: it has no field for them.

```
devpilot template [list]          built-in and project templates, with their problems
devpilot template check           exit 1 when a project template has a problem
devpilot template show <name>     one template as JSON
devpilot template apply <name>    applies it through the ordinary settings and records it in the journal
```

Applying a template changes settings like `devpilot config set`; a setting that is part of an approved policy asks for a new approval. There is one engine: a template is never run by itself.

## Commands

```
devpilot policy [show] [--json]   the files, the merged policy and the gate's limits
devpilot policy check             violations with a remedy each; exit 1 when there is one
devpilot policy accept            asks the user to approve a weaker policy (see below)
```

`devpilot policy check` also records the policy in the project's journal. When the policy later becomes stricter, the change is recorded. When it becomes weaker, or the organization file is no longer named, that is a violation until the user approves exactly that change: `devpilot policy accept` asks, and only the user's own `approve A-n`, typed in the chat, answers. A choice in a dialog does not count, because an agent puts the dialog together. The first policy recorded is compared with DevPilot's built-in limits of the security gate (`maxAllowedSeverity` `medium`, `maxAcceptanceDays` 90) the same way, and so is a later policy where the recorded one left a limit unset: a weaker value is not taken until the user approves it. DevPilot never edits a policy to make a check pass.

## The security gate

Delivery checks the policy before anything is pushed, next to the existing checks. It holds delivery, with one blocker per target branch that lists each reason and its remedy (routes that deliver to the same branch share that blocker), while:

- a policy violation exists;
- a scan the policy requires was never recorded, was incomplete, or the lockfiles (dependency and licence scans) or the checked-out commit (code, configuration, auth and tool scans) changed after it. The required built-in `sast`, `iac`, `config` and `auth` scans are run again by the gate itself when they are out of date;
- a security finding is unresolved and above `maxAllowedSeverity`, including one that a scan no longer reports but whose fix task has not had its independent re-review yet. Critical findings, denied licences and secrets always count as critical, so they always block. A severity the tool does not give (pip-audit gives none) counts as critical too.

```
devpilot security [status]                      findings, scans and the gate; exit 1 while it holds delivery
devpilot security scan [--only dependencies,licences,secrets,sast,iac,config,auth,tools | --all] [--allow-build-tools]
devpilot security accept <ID> --reason "..." [--days n]
devpilot security assign <ID> --owner <name>       who looks after the finding
devpilot show <ID>                              one finding with its history
```

Every finding has a stable ID, a hash of the tool, the package or rule, and the location, so a later scan finds the same record. It carries its severity, evidence and remedy. A secret's value is never recorded, only its kind, file and line. Its ID also covers an HMAC-SHA-256 of the value under a key of the project, kept in `.devpilot/secret-key` and never committed: the same secret on another line keeps its finding, and another value in the same place is a new finding that blocks again, whatever was accepted for the old one. If the key is deleted, or on the first scan after upgrading from a version without it, every secret gets a new ID: earlier secret findings show as fixed, the new ones are open, and earlier acceptances of secrets have to be given again. The key file is made readable by its owner only where the file system supports that (not on Windows, where the folder's permissions apply).

A finding is resolved in two ways only:

- **Fixed:** a later scan that covered it no longer reports it. A scan that could not run, such as an audit without a network, covers nothing and fixes nothing. A finding with a fix task in the plan also needs that task verified with a passing review by the security reviewer, who did not write the fix, and a regression test the task changed (see [owners, fix tasks and closing a finding](security-scanning.md#owners-fix-tasks-and-closing-a-finding)).
- **Accepted:** the user accepted its risk for a number of days, at most `maxAcceptanceDays` and at most the policy's `acceptanceDays` for its severity. `devpilot security accept` only asks; the acceptance counts once the user types `approve A-n` in the chat. A choice in a dialog does not count, and an approval that did not come from the user is refused and recorded. A question that is not answered yet is not a fix.

An acceptance ends at its expiry, when the policy shortens the limit or forbids acceptance, or when the finding's severity rises. The finding then blocks again. Every scan, fix, acceptance, refusal and expiry is a journal entry; nothing is deleted. Pull requests list the accepted risks that still apply, so their reviewers see them.

These acceptances are for findings of scans, shown as `accepted` by `devpilot security`. Findings of reviews are a separate record: a reviewer's finding on a task that the user accepts becomes `ACCEPTED_RISK` in that task's review, has no expiry and does not change the security gate.

## Limits

- The organization file is only as protected as the machine: anyone who can change the environment or the file can change the policy. DevPilot records the policy it saw and reports a weaker one; it cannot prevent the change. The journal is tamper-evident, not tamper-proof (see [the audit trail](audit-trail.md)).
- Scans run when `devpilot security scan` is run, not by themselves, except the required built-in code scans, which the delivery gate runs again when the code changed. The gate checks that required dependency and licence scans match the current lockfiles. The secrets scan reads the files Git tracks in the working folder; separately, every push is still checked for secrets in what it adds.
- Dependency findings are located by ecosystem, not by folder: the same advisory in two folders of one ecosystem is one finding.
- Coding standards are checked by what the configured checks run, not by reading the linter's settings. Architecture boundaries are checked for JavaScript, TypeScript and Python imports that the import scanning can resolve; an import it cannot resolve is not reported, and at most 5,000 files under the `from` folders are read. Both are checked by `devpilot policy check` and before every delivery.
- Branch and commit patterns are regular expressions from the policy (JavaScript syntax, Unicode mode). A check of the pattern cannot find every pattern that is slow on some name, so the time limit is the protection: a slow pattern fails the check, it does not hold DevPilot. On a heavily loaded machine an ordinary pattern can, rarely, be stopped too; running the check again settles it. A commit subject DevPilot writes is `<task ID>: <title>`, so a pattern it cannot match holds delivery until the pattern or the title changes.
- Fixture names are matched as whole words, ignoring case. A name written another way (initials, another spelling) is not found.
- Agent tool limits are enforced for edits, shell commands, WebFetch and WebSearch, which the hook sees before they run. Reading and searching (Read, Grep, Glob) are named in the packet and not enforced.

See also [dependency scanning](security-scanning.md) and [settings](configuration.md).
