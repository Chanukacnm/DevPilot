# Security scanning: dependencies, code, containers, configuration and authentication

> **In development** (not in release 0.2.3). **Evidence: Tested.** The three dependency commands are tested with sample lockfiles and recorded tool output, and have not been checked against many real projects; the code checks further down have a note of their own, and the optional external tools are only simulated. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

These commands look at the dependencies of the project in the current folder: the project DevPilot Flow works on, not DevPilot Flow itself. The folder does not have to be set up for DevPilot Flow. When it is, its settings are used.

To make these results part of review and delivery, with stable finding IDs, a delivery gate and risk acceptance that only the user can give and that expires, use `devpilot security scan`. See [policies and the security gate](policies.md).

The checks of the project's own code, containers, infrastructure, configuration and authentication, and the optional external scanners, are described [further down](#code-container-configuration-and-authentication-checks), together with how findings are owned, fixed and closed.

## What is read

| File | Ecosystem | What DevPilot takes from it |
|---|---|---|
| `package-lock.json`, `npm-shrinkwrap.json` (lockfile version 2 or 3) | npm | Name, version, download address, integrity hash, licence where npm recorded one, whether the package is only needed for development, and which package needs which |
| `requirements*.txt` | Python | Packages pinned with `==` or `===`. Other lines, such as `flask>=2.0`, are counted and left out, because they name no single version. `-r` and `-c` lines are not followed |
| `packages.lock.json` | .NET (NuGet) | Name, resolved version, content hash and which package needs which, for every target framework. Project references are left out |

These files are recognised, named in the output as **detected, not parsed**, and not read: `pnpm-lock.yaml` (DevPilot has no YAML reader and does not guess), `yarn.lock`, `bun.lock`, `poetry.lock`, `Pipfile.lock`, `uv.lock`, `pdm.lock`, npm lockfiles of version 1, and a `.csproj` without `packages.lock.json`. `Cargo.lock`, `go.sum`, `Gemfile.lock` and `composer.lock` are named too; those ecosystems are not covered.

Lockfiles are searched up to five folders deep. `node_modules`, `.git`, `.devpilot`, virtual environments and build output folders are skipped.

## Nothing is made up

- A licence or a version that the lockfile does not record stays empty. Python requirements files and NuGet lockfiles record no licences at all, so every Python and .NET package shows "licence unknown".
- Each command prints what was and was not known, for example: `142 components (npm 142), licence unknown for 9, version unknown for 0, transitive edges: yes (npm)`.
- A scan that did not run is never reported as "no vulnerabilities".

## devpilot sbom

```
devpilot sbom [--format cyclonedx|spdx] [--out <file>]
```

Writes a software bill of materials. The default format is CycloneDX 1.5 JSON; `--format spdx` writes SPDX 2.3 JSON. The default place is `.devpilot/reports/sbom-<commit>.cdx.json` (or `.spdx.json`), where `<commit>` is the first seven characters of the checked-out Git commit. DevPilot Flow keeps `.devpilot` out of commits in projects it set up; in other folders the command says so when Git would see the file.

The document records the Git commit, and notes when the lockfiles have changes that are not committed yet. Development-only npm packages have the scope `optional`; others `required`. Python and .NET packages get no scope, because their files do not say. Apart from the time and the serial number, the same lockfiles always give the same document.

## devpilot licenses

```
devpilot licenses [--deny <SPDX ID>,...]
```

Sorts every package into **denied**, **needs review**, **licence unknown** or allowed.

- Denied: a licence on the deny list. The command exits with 1 only in this case.
- Needs review: by default `AGPL-3.0`, `GPL-3.0` and `SSPL-1.0`. These are listed, not failed.
- Licence unknown: listed so someone can check them by hand. Nothing is guessed.

An ID covers its `-only`, `-or-later` and `+` forms: `GPL-3.0` also matches `GPL-3.0-only`, but not `AGPL-3.0`. When a package offers a choice (`MIT OR GPL-3.0`), it is denied only when every choice is denied; otherwise it needs review, so you can record which licence the project uses. A nested expression with parentheses is read strictly.

The deny and review lists come from the settings `security.licenses.deny` and `security.licenses.review`, together with the lists of the [policies](policies.md) and `--deny`.

## devpilot audit-deps

```
devpilot audit-deps [--allow-build-tools]
```

Checks the dependencies against known vulnerabilities with the project's own tools:

| Ecosystem | Tool | Runs when |
|---|---|---|
| npm | `npm audit --json --package-lock-only` | npm is found next to Node.js |
| Python | `pip-audit -f json --no-deps -r <list of the exact pins>` | `pip-audit` is installed |
| .NET | `dotnet list <folder> package --vulnerable --include-transitive --format json` | the .NET SDK is installed **and** `--allow-build-tools` is given |

No scan builds or installs the project by default:

- **Python.** Without `--no-deps`, pip-audit resolves a requirements file by installing it into a temporary virtual environment, which can run a package's `setup.py`, and an `-e .` line builds the project itself. DevPilot therefore never gives pip-audit the project's file: it writes a temporary file with only the exact pins it read (`name==version`) and always passes `--no-deps`. Requirements without an exact pin are reported as **not scanned (unpinned)**, and `-r`, `-c` and `-e` lines are not followed. Pin them with `==` to have them scanned.
- **.NET.** `dotnet list package` evaluates the MSBuild project files (`.csproj`, `Directory.Build.props`, `.targets` and the like). MSBuild evaluation can run code from the project: property functions, imported targets and SDK resolvers. So dotnet runs only when you pass `--allow-build-tools`, for a project whose build files you trust. Without it, .NET is reported as not scanned with that reason.

Programs are started without a shell, with a time limit. Every finding gets an ID made from the ecosystem, the package and the advisory, so the same problem keeps its ID between runs. `pip-audit` gives no severity, so Python findings show `unknown`.

Each ecosystem is reported as `scanned`, or as not scanned with the reason: the tool is not installed, the advisory service could not be reached (for example without a network), the scan took too long, the tool's output could not be read, or DevPilot does not read the lockfile. Anything that looks like a secret in tool output is hidden.

Exit codes: 0 when every detected ecosystem was scanned and nothing was found, 1 when there are findings, 3 when there are no findings but at least one ecosystem was not scanned.

## Limits

- Only the files in the first table are read. pnpm, Yarn, Bun, Poetry, Pipenv and uv projects get no bill of materials yet.
- npm records a licence in the lockfile only for packages installed with npm 7 or later; older entries show "licence unknown".
- Licences that are not in DevPilot's short list of common SPDX IDs are written as a licence name in CycloneDX and as `NOASSERTION` with a comment in SPDX.
- The scans depend on the advisory databases of npm, PyPI and NuGet and on network access to them.
- The findings of these three commands are not part of the review and delivery gates. `devpilot security scan` records dependency and licence findings for the delivery gate; see [policies and the security gate](policies.md).

## Code, container, configuration and authentication checks

> **In development** (not in release 0.2.3). **Evidence: Tested.** These checks and the finding management below are covered by unit tests with fixture files and by tests of the engine with scripted agents; they have not been run against many real projects. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

```
devpilot security scan [--only sast,iac,config,auth,tools | --all]
devpilot security assign <ID> --owner <name>
```

**Which scans run.** A plain `devpilot security scan` runs what it ran before these checks were added (dependencies, licences and secrets), plus every scan the policy requires (`policy.security.scans`). `--all` runs all eight; `--only <kinds>` runs the ones named. The output names the scans that were not run. `--only` without a value prints the syntax and exits 2.

**Which findings hold delivery.** Findings of dependencies, licences and secrets hold delivery as before. Findings of `sast`, `iac`, `config`, `auth` and `tools` hold delivery, and get fix tasks in the plan, only when the policy requires that scan. Without that, a scan you run with `--all` or `--only` reports its findings, and the gate lists them as not gated; they do not hold delivery or change the plan.

| Scan | What it reads | Tools needed |
|---|---|---|
| `sast` | JavaScript and TypeScript, Python, Go, C# and Java files that Git tracks | none: built in |
| `iac` | Dockerfiles, Compose files, Kubernetes manifests and Terraform files | none: built in |
| `config` | production configuration files (a name or folder with `prod` or `production`, and `web.config`) and cookie settings in code | none: built in |
| `auth` | the approved `api/openapi.json` and the routes of the server code (the same route scan as [contract drift](ci-cd-and-readiness.md)) | none: built in |
| `tools` | whatever semgrep, trivy, checkov and gitleaks report | only those already installed |

### Built-in rules

| Rule | Severity | CWE | What it reports |
|---|---|---|---|
| `code-eval` | high | CWE-95 | `eval`, `new Function` (JavaScript) or `eval`/`exec` (Python) with anything but fixed strings |
| `command-concat` | high | CWE-78 | a shell command joined from text: `exec`/`execSync`, `os.system`, `subprocess` with `shell=True`, `exec.Command("sh", "-c", ...)`, `Process.Start`, `Runtime.exec`, `ProcessBuilder` with `-c` or `/c` |
| `sql-concat` | high | CWE-89 | SQL text (`SELECT ... FROM`, `INSERT INTO`, `UPDATE ... SET`, `DELETE FROM`) joined with `+`, built with `${...}`, f-strings, `$"..."`, `%` or `.format`, or formatted with `Sprintf`/`String.format` |
| `weak-password-hash` | high | CWE-916 | MD5 or SHA-1 within two lines of a word like password |
| `tls-verification-off` | high | CWE-295 | `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED = "0"`, `verify=False`, `CERT_NONE`, `InsecureSkipVerify: true`, a certificate callback that returns `true`, `NoopHostnameVerifier` |
| `cors-any-origin-credentials` | high | CWE-942 | an origin of `*` with credentials allowed within 15 lines |
| `jwt-unverified` | high | CWE-347 | the `none` algorithm, `verify_signature: False`, `ParseUnverified`, `RequireSignedTokens = false`, `parseClaimsJwt` |
| `insecure-random-token` | medium | CWE-338 | `Math.random`, `random.*`, `math/rand`, `new Random()` on a line that names a token, secret, password, nonce, salt or session ID |
| `path-from-request` | high | CWE-22 | a file read, write, delete or send whose path comes from the request on the same line, without `basename` or an equivalent |
| `container-root-user` | medium | CWE-250 | a Dockerfile whose final stage has no `USER`, or `USER root` |
| `container-latest-tag` | medium | | a base image without a tag, or with `latest` (a digest is fine) |
| `container-add-url` | medium | CWE-494 | `ADD` of a URL without `--checksum` |
| `container-secret-variable` | high, or medium for an `ARG` without a value | CWE-798 | `ENV` or `ARG` named like a secret (`*_TOKEN`, `*_PASSWORD`, ...). Names that only point to one, such as `DB_PASSWORD_FILE`, are left out |
| `container-privileged` | high | CWE-250 | `privileged: true` in Compose or Kubernetes |
| `container-host-namespace` | high | CWE-668 | `network_mode: host`, `pid: host`, `hostNetwork`, `hostPID`, `hostIPC` |
| `container-privilege-escalation` | medium | CWE-250 | `allowPrivilegeEscalation: true`, `runAsUser: 0`, `runAsNonRoot: false` |
| `container-no-limits` | medium | CWE-770 | a Compose service, or a Kubernetes document with containers, without memory or CPU limits |
| `public-storage` | high (medium for a public access block turned off) | CWE-732 | Terraform `acl = "public-read"`, `allUsers`, public Azure blobs |
| `open-admin-port` | high | CWE-284 | Terraform ingress from `0.0.0.0/0` or `::/0` that covers SSH, RDP, a database or another administration port |
| `debug-in-production` | medium | CWE-489 | `DEBUG`, `APP_DEBUG` and similar on in a production configuration, `<compilation debug="true">` |
| `cookie-flags-off` | medium | CWE-614 or CWE-1004 | `Secure` or `HttpOnly` turned off explicitly for a cookie or session |
| `auth-missing` | high | CWE-306 | see [authentication](#authentication-of-protected-operations) |

How they read files:

- Each rule looks at one line, or a small window of lines, and decides from what is written there. They do not follow a value from one variable to another, so they miss problems spread over several lines or files. A missing flag is not reported, only one turned off on purpose.
- Every pattern has a bounded length, and a line is read up to 2,000 characters, so the time grows linearly with the size of the files. A file larger than 1 MB is not read, and the scan is then recorded as incomplete.
- Comments, tests, fixtures, mocks, `node_modules`, `vendor`, build output, virtual environments and minified files are not checked.

Each finding has a stable ID made from the rule, the file and a hash of the line with every secret-looking value replaced, so it keeps its ID when lines move. The same line twice in one file is two findings.

**When the flagged line is edited**, its hash changes and the scan reports a new ID. DevPilot does not lose what was recorded for the old one: when the old finding is no longer reported and a new finding of the same rule appears in the same file (the only one of that rule and file on each side, or otherwise the nearest one within 10 lines), the new finding **continues** the old one. It keeps the owner and the fix task. An accepted risk is not carried over: the typed acceptance was for the line the user saw, so the changed line holds delivery again until it is fixed or accepted again. The new finding names the old one (`previous`), the old one names the new one (`movedTo`) and is closed as moved, not as fixed; both histories record it, and the scan summary counts it as "continued under a new ID". An acceptance that was given, or asked for and not answered yet, stays with the old ID (one still waiting is refused when answered); ask again for the new ID. This applies to `sast`, `iac`, `config` and `tools` findings; `auth` findings are named after the operation and keep their ID. Evidence shows the file, the line number and the line, with secret-looking values replaced by `[redacted ...]`; an `ENV` or `ARG` value is never shown.

### Authentication of protected operations

The auth check takes the operations of the approved `api/openapi.json` that have a security requirement (their own non-empty `security`, or the document's when they set none; `security: []` marks a public operation). For each one it looks for the route in the code with the static route scan of Express, Fastify, Koa router, Hono, Restify, NestJS, Flask and FastAPI, and then for authentication in front of the handler:

- JavaScript: a middleware between the path and the handler whose name says so (`auth`, `jwt`, `passport`, `guard`, `protect`, `permission`, `role`, `verify`, `admin`, `login`, `session`, ...), a `.use(...)` with such a name earlier in the same file for that path or for all paths, or one applied to the whole application (`app.use(...)` without a path, `useGlobalGuards`, `APP_GUARD`);
- NestJS: `@UseGuards(...)` on the method or the controller, unless `@Public()` is on the method;
- Python: a decorator such as `@login_required`, `@jwt_required` or `@requires_auth`, a `Depends(...)` or `Security(...)` dependency that names the user or a token, router dependencies, or a `before_request` check.

A protected operation without any of these is an `auth-missing` finding. An operation whose route the static scan does not find is listed as **not checked**, and the scan is then incomplete. Without an approved contract or a supported framework the whole check says "not checked" with the reason; that is never a pass. Names decide here: a middleware called `checkThings` is not recognised, and one called `authLogger` is taken for authentication.

### Optional external tools

> **Evidence: Simulated.** DevPilot's tests use hand-written reports; none of these tools has been run by DevPilot, so the command lines and report formats are not verified against real releases. What each tool does with these options is described below as expected, not as observed.

| Tool | Started as | Local configuration |
|---|---|---|
| semgrep | `semgrep --config <file> --json --metrics=off --disable-version-check --quiet .` | runs only with `.semgrep.yml`, `.semgrep.yaml`, `semgrep.yml`, `semgrep.yaml` or a `.semgrep` folder in the project. Without one it is "not run": DevPilot does not let it fetch rules from its registry |
| trivy | `trivy config --format json --quiet --skip-check-update .` | its built-in checks; `--skip-check-update` is meant to keep it from downloading an update |
| checkov | `checkov -d . -o json --quiet --compact --skip-download` | its built-in checks; `--skip-download` is meant to keep it from downloading anything |
| gitleaks | `gitleaks detect --no-git --source . --report-format json --report-path <temporary file> --redact --no-banner --exit-code 0` | its default rules or the project's `.gitleaks.toml`. `--redact` is meant to keep values out of its report; DevPilot records no value from it and hides secret-looking text in what it keeps |

A tool runs only when it is installed (found on `PATH` as a program, not a script), without a shell, with a time limit of five minutes. Only its JSON report is read. A tool that is not installed, has no local rules, fails or takes too long is named in the result with the reason, never counted as clean. The `tools` scan is complete when at least one tool ran and none failed. A tool's earlier findings count as fixed only after that same tool ran again. Severities are taken from the report where it gives one (`ERROR` is read as high, `WARNING` as medium), and gitleaks findings count as critical. checkov is expected to give no severity without its platform; a finding without a severity shows `unknown`, which counts as critical.

### In review and delivery

- **Review.** The packet of every review with a change lists the `sast` and `config` hits on the lines the change adds, with the instruction to confirm each against the code. The reviewer reports a real one as a finding, which then goes through the usual fix and re-check; a wrong one is explained in the summary. Patterns can be wrong both ways, so they never fail a task by themselves.
- **Delivery.** Only the scans the policy requires hold delivery (see [which findings hold delivery](#code-container-configuration-and-authentication-checks)). When the policy requires `sast`, `iac`, `config` or `auth` (`policy.security.scans`), the delivery gate runs those built-in scans again by itself whenever the checked-out commit (or, for `auth`, the approved contract) changed since the last one, before it decides. The `tools` scan is never started by the gate: once the code changed it is out of date and holds delivery until `devpilot security scan --only tools` runs again. Dependency, licence and secret scans work as before.

### Owners, fix tasks and closing a finding

- **Owner.** Every finding has one: `user` for secrets (only a person can revoke them) and licences, `builder` otherwise. `devpilot security assign <ID> --owner <name>` changes it; the change and the previous owner stay in the finding's history.
- **Fix task.** In a project with a plan, every finding that blocks delivery (of a scan that counts at the gate, and above `maxAllowedSeverity`, critical, or without a severity) and is not validly accepted gets a task `SEC-FIX-n` in the plan, marked high risk, with the evidence and the remedy. Like every new task, it waits for the user's scope approval. Its acceptance criteria are: the scan no longer reports the finding, a regression test is added or changed, and the security reviewer, who did not write the fix, reviews it. In a folder without a plan no task is added; the finding still blocks.
- **Closing.** A finding that has a fix task is not closed by a clean scan alone. The scan moves it to "waiting for the re-review", where it still blocks delivery. It is closed when its fix task is verified **and** a review of that task by the security reviewer passed, came from an agent that did not build or fix the task, had runtime evidence (when the settings require it), and saw the content that was verified, **and** the task changed a test file, recorded as the regression test. The closing record names the task, its commit, the review, the reviewer and the test. If the fix task was verified without such a review (for example with `review.cycles` below 3, which has no security cycle), a new attempt is added, at most three; after that the finding needs a person. If the problem is reported again after the fix was verified and is in the checked-out code, the finding is open again and gets a new task.
- **Accepting a risk.** As before, only the user's typed `approve A-n` counts and a pending acceptance is not a fix. The policy may also shorten acceptances by severity with `policy.security.acceptanceDays` (`critical`, `high`, `medium`, `low`; a finding without a severity uses `critical`), within `maxAcceptanceDays`. Each acceptance is kept in the finding's list of acceptances with its dates and reason. When it expires, the finding is open again (or waiting for its re-review, if the scan had stopped reporting it) and blocks; if it has no fix task yet and the project has a plan, one is added.

### Limits of these checks

- An external scanner that runs past its five-minute limit is stopped together with every process it started, and is then reported as timed out even if one of them still holds its output open.
- The rules are few and literal. A clean result means none of these patterns matched, not that the code is secure. Use the external tools or a review for depth.
- Kubernetes and Compose files are read line by line, not parsed as YAML; anchors, Helm templates and Kustomize overlays are not resolved.
- Terraform modules and variables are not evaluated: a port or a CIDR that comes from a variable is not seen.
- At most 500 findings of one scan are recorded. A scan with more is recorded as incomplete and marks nothing as fixed.
