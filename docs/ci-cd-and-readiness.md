# CI/CD, CI failures and deployment readiness

> **In development** (not in release 0.2.3). **Evidence: Tested.** Everything on this page is covered by unit and command-line tests with sample projects; CI failures of pull requests are only simulated, with GitHub and Azure DevOps answers faked, and no generated pipeline has run on a real CI host. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

## Generated pipelines are proposals

`devpilot ci generate` writes a GitHub Actions workflow or an Azure Pipelines file for the project in the current folder. **A generated pipeline is a proposal until the project's own CI has run it and it passed.** DevPilot cannot run it for you and does not claim it works. Read it, commit it on a branch, and let the host run it.

```
devpilot ci generate [--provider github|azure]           what would be written, and why (a dry run)
devpilot ci generate [--provider github|azure] --write   create the files that do not exist yet
```

- **Stages.** Install, build, type check, lint, unit tests, integration tests, end-to-end tests, security and dependency scans, packaging and release. Each stage comes from what the project already has: its lock file, scripts, configured and discovered checks, and tools such as TypeScript, Playwright, Cypress, ruff, mypy, pip-audit or `go vet`. A stage the project gives no command for is left out, and the output says why. Node, Python, Go, .NET, Rust and Docker projects are recognised. For Rust only `cargo build --locked` is generated; its tests come from the checks DevPilot discovered or that you configured, and no `cargo clippy` stage is added.
- **Never a deployment.** No deployment step is ever generated. The release job builds and keeps a package for a `v*` tag, in an environment called `release` that people protect on the host. A passing pipeline never means anything was deployed.
- **Least privilege.** The workflow reads the repository only (`permissions: contents: read`). The checkout keeps no credentials. No secret, variable group or access token is referenced. Actions are pinned to a major version. A text that breaks one of these rules is not written.
- **Existing pipelines stay.** A pipeline that exists is never changed. The proposal is written to `.devpilot/proposals/ci/` instead, and the output lists how it differs from the existing one. A second proposal with different content gets a name with its hash, and `--write` never overwrites a file.

## API routes against the approved contract

`devpilot contract routes` compares the routes the code serves with the approved API description: `api/openapi.json` of the newest approved `api` artifact. An OpenAPI file elsewhere in the project is not read; without an approved one the check says **not checked**. It exits 1 when a route is served that the contract does not describe, or when a contract endpoint has no route. It reads Express-style routers (Express, Fastify, Koa router, Hono, Restify), NestJS, Flask and FastAPI. For any other framework it says **not checked** and exits 3. That is not a pass.

The same check runs while a task is tested, for the route files that task changed and the endpoints it names. Routes built at run time, from variables or loops, are not seen.

`devpilot contract` with no word runs this check and also compares the code's own API calls, `models.json` with the database schema and the types, breaking changes between API contract versions, and the states of full-stack features. Its exit code covers every part: 1 for any drift, including an API call the contract does not define, a model problem, an unapproved breaking change and a feature layer that no task builds, and 3 when a part that applies was not checked. A script that ran `devpilot contract` for the route check alone should run `devpilot contract routes`, which keeps the exit codes above. Those parts are in development; see [Contracts across layers](contracts.md). An unapproved breaking change to the approved API contract holds delivery and keeps **Release prepared** from being reached, and a feature with a layer no task builds keeps **Locally implemented** from being reached.

## Visual check runs are pruned

Each visual check writes a run folder under `.devpilot/artifacts/visual-tests/<task>/`. The newest `retention.visualRuns` runs (20 by default) of each task are kept. Older run folders are deleted. Expected images, runs that an open finding or the latest result names, files an artifact manifest names, and anything outside that folder are never deleted.

## CI failures of pull requests

While a pull request DevPilot opened is open, delivery reads the provider's check results for its newest commit. It only reads. DevPilot never merges or approves a pull request, re-runs a job with checks skipped, or changes a workflow or its triggers to hide a failure.

Each failed, cancelled or timed-out job becomes a failure record, `CIF-n`, kept in the project state. Within one pull request, the same job with the same failing test is the same record in every later run and on every later commit. It is counted once per run, also after a restart. Another pull request gets records of its own; while a corrective task for the same failing test is not verified yet, the two records share it.

| Kind | What it looks like | What DevPilot does |
|---|---|---|
| Code defect | the project's own commands failed; a test failed; a job ran past its time limit without a runner problem | adds a corrective task, `CI-n`. It is new scope, so you are asked to approve the changed scope, and then it goes through the same reviews and tests as any task. If the same failure comes back on a later commit, a blocker is opened at once |
| Infrastructure | "The job was not acquired by Runner…", a runner that was cancelled, shut down or lost, network and service errors, rate limits | reads the result again, at most `ci.infraRechecks` times, `ci.recheckMinutes` apart. If it still fails, or if it comes back on a later commit, a blocker is opened. DevPilot does not re-run the job; a person does that on the host |
| Permanent | the job could not start, the workflow is not valid, "Resource not accessible by integration", billing or a locked account, a run waiting for someone to allow it | opens a blocker at once |

A failure record ends in exactly one of two ways, and its hold and its blocker end with it:

- **Resolved** (fixed): a run of the same job passes for the **same pull request**, on the failing commit or on a commit DevPilot first read after it. A job of the same name passing on another pull request or route, or on an older commit, resolves nothing.
- **Closed** (not fixed): the pull request is merged or closed before such a run. The record keeps the reason, for example "the pull request was closed without a merge". It is never counted as fixed, and a corrective task already added stays in the plan for you to keep or cancel.

Only the newest 200 records are kept; records that are still open are never removed. A poll that brings no new run writes nothing to the project state, and the provider does not download the details of a run that is already recorded again. The branch's required checks are read again once the last answer is an hour old.

**Required checks block only what they cover.** The branch's required checks are read from the provider. When they cannot be read, every check counts as required. While a required check fails, the changes in that pull request are held back from delivery. Their "CI verified" state does not advance, whatever the summary of the pull request says. Other changes go on. A failing check that is not required is recorded and shown but holds nothing.

```
devpilot ci failures      the failures recorded, open ones first (read only)
```

The dashboard shows them beside the progress by phase. The editor extension shows a line when a job fails.

Limits: only GitHub and the simulated provider report check results. Azure DevOps builds are not read yet, so there the older single "checks failed" blocker is all you get. Checks that run after a merge on the target branch are not followed. The classification reads the text the host shows for a job: its summary and up to 20 annotations, not the full log. A failure it cannot place counts as a code defect.

## Deployment readiness

`devpilot readiness` shows how far the approved work has got, as a chain of states. Each state advances only on recorded evidence:

| State | Reached when |
|---|---|
| Locally implemented | every approved task has a recorded worker result |
| Locally verified | every approved task is verified and the latest run of each check passed |
| Integration verified | the latest combined, integration and end-to-end runs passed. Without pull requests, the run of every check on the committed branch counts, when it covers every approved task and the branch has not moved since |
| CI verified | the provider reports the pull request checks as passed, and no required check of these changes is failing |
| PR approved | the provider reports the pull request as approved |
| Merged | the provider reports the merge and the target branch contains the reviewed content |
| Release prepared | the release conditions are met and the merge is confirmed |
| Deployment ready | everything above is reached, for a known commit |
| Deployment authorized | you typed `approve A-n` for a deployment of exactly that commit |
| Deployed | `readiness.deployedCommand` exited 0 and named that commit |
| Deployment verified | `readiness.verifyCommand` passed after a confirmed deployment |

- "CI verified", "PR approved" and "Merged" come only from a real provider (GitHub or Azure DevOps). With the simulated provider or none, they stay **unknown**.
- They are read from the newest open or merged pull request of each task. A pull request closed without a merge never counts, whatever its checks and reviews said; a task that was only in one is not in a pull request.
- A deployment is authorized only by typing the answer in the chat. A dialog answer, a hook or an agent cannot authorize it. A new merge commit needs a new authorization.
- `devpilot readiness check deployed` and `devpilot readiness check verified` run the configured commands with `DEVPILOT_EXPECTED_COMMIT` and `DEVPILOT_EXPECTED_BRANCH` set, and record what they showed. DevPilot never deploys. Without these commands, the last two states are never reached.

```
devpilot readiness                         the states and the progress by phase
devpilot readiness authorize               ask you to authorize a deployment of the ready commit
devpilot readiness check deployed|verified run the configured command and record the result
```

The record is in `devpilot report`, at `/api/readiness` of the dashboard, and in its "Deployment readiness" panel. Progress by phase counts each task once. Deferred and cancelled tasks are left out, and a task on hold is never counted as done.

None of these states, alone or together, says the work is ready for production. That is for the people who own the release to decide.
