# Dependency scanning: bill of materials, licences and known vulnerabilities

> **New in the next release; being verified.** The three commands on this page are tested with sample lockfiles and recorded tool output. They have not yet been checked against many real projects. [How each capability was verified](verification-status.md) will list them once there is evidence.

These commands look at the dependencies of the project in the current folder: the project DevPilot Flow works on, not DevPilot Flow itself. The folder does not have to be set up for DevPilot Flow. When it is, its settings are used.

To make these results part of review and delivery, with stable finding IDs, a delivery gate and risk acceptance that only the user can give and that expires, use `devpilot security scan`. See [policies and the security gate](policies.md).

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
- The findings are not yet part of the review and delivery gates.
