# Extensions

> **Experimental.** Extensions are covered by unit and command-line tests only. No extension has been used in a real Claude Code session yet. The interface may change. [How each capability was verified](verification-status.md) will list it once there is evidence.

An extension adds a local tool to a project: a generator, a review, test or security tool, a Git provider, a deployment adapter, a skill, an agent or a workflow template. Extensions are justified where a team has its own tool that DevPilot should start under its rules. They are not a way to add another AI provider, and they never get the project's credentials.

## The manifest

Each extension is a folder `.devpilot/extensions/<id>` with a manifest `extension.json` in the form of [`schemas/extension.schema.json`](../schemas/extension.schema.json):

```json
{
  "manifest": 1,
  "id": "api-docs",
  "name": "API documentation generator",
  "version": "1.2.0",
  "kind": "generator",
  "devpilot": ">=0.3",
  "capabilities": ["writes docs/api.md from the routes"],
  "permissions": { "read": ["src/**"], "write": ["docs/api.md"], "network": false, "credentials": false, "state": "none" },
  "inputs": [{ "name": "format", "description": "md or html", "required": false }],
  "outputs": [{ "name": "document", "path": "docs/api.md" }],
  "entry": { "command": ["node", ".devpilot/extensions/api-docs/generate.mjs"] },
  "lifecycle": { "install": ["node", ".devpilot/extensions/api-docs/setup.mjs"] },
  "config": { "type": "object" }
}
```

- `kind`: `generator`, `review-tool`, `test-tool`, `security-tool`, `git-provider` and `deployment-adapter` need `entry.command`, the program DevPilot starts. `skill`, `agent` and `template` need `entry.file`, a file inside the folder.
- `capabilities`: what it does, in plain words. Shown when the user is asked to approve it.
- `permissions`: `write` lists the project files it may change. `network` and `credentials` must be `false`. `state` is `none` or `read`.
- `inputs` and `outputs`: named values. Inputs reach the command as `DEVPILOT_INPUT_<NAME>` environment variables.
- `lifecycle`: commands for `install`, `enable`, `disable` and `remove`, run at those steps with the same rules.
- `devpilot`: the oldest DevPilot version it works with. A newer requirement is a problem of the manifest.
- `config`: a JSON Schema of its own settings, for its documentation.

A manifest that does not match is refused with each problem, as is one whose `id` is not its folder's name, whose `write` permission names `.git`, `.devpilot`, `.claude` or `.env` files, or whose folder holds links or more than 200 files.

## Lifecycle

```
devpilot extension [list]                     each extension, enabled or disabled, and why
devpilot extension enable <id>                asks the user; once approved, runs install (first time) and enable
devpilot extension run <id> [--input name=value]
devpilot extension disable <id>
devpilot extension remove <id>                the record only; delete the folder yourself
```

An extension is **disabled until the user approves it**. `devpilot extension enable` asks, and only the user's own `approve A-n` typed in the chat answers; a choice in a dialog does not count. The approval is bound to the extension's hash, which covers the manifest and every file in its folder. When any of them changes, the extension is disabled again, recorded in the journal, and needs a new approval. A disabled extension never runs.

Every enable, disable, removal, run and violation is a journal entry. The last 20 runs of each extension are kept with their exit code, a hash of the output and the first 2,000 characters of it, redacted.

## What DevPilot enforces, and what it cannot

DevPilot starts an extension only from `devpilot extension run` and its lifecycle steps. There:

- **Enabled only.** The hash is read again before every start. A changed extension is disabled and does not start.
- **No credentials.** The command gets only what a program needs to start (`PATH`, the home and system folders, language and time zone) and its inputs. Tokens, keys, proxy settings and DevPilot's own settings are not passed on.
- **Files.** Changed files are compared before and after the run. A change to a project file outside `write`, or to `.git`, `.devpilot`, `.claude` or `.env` files, fails the run and disables the extension. The change itself is not undone; check it.
- **Inputs.** Unknown inputs are refused, and required ones must be given.
- **Errors.** Exit code 0 is success. Anything else is a failed run, with the output kept as above. A failed install or enable step leaves the extension disabled.

What DevPilot cannot enforce, because the extension runs as a program of your user account:

- **Network.** `network: false` is a declaration. DevPilot gives no network access, but it does not stop a program from opening a connection. Review the code before you approve it.
- **Reading.** `read` and `state` are declarations. A program can read any file your account can.
- **Files outside the project.** Only project files are compared, and only in a Git repository.
- **Skills, agents and templates.** These kinds are validated and listed. A `template` extension's file is offered by `devpilot template list` while the extension is enabled. Skill and agent files are not installed into Claude Code by DevPilot.
- **Git providers and deployment adapters.** Delivery still uses the built-in providers. These kinds can be run with `devpilot extension run`, under the rules above, but DevPilot does not hand them its delivery or deployment.

See also [policies](policies.md) and [security](security.md).
