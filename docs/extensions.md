# Extensions

> **In development** (not in release 0.2.3). **Evidence: Tested.** Extensions are covered by unit and command-line tests only, and the interface may change. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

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
  "devpilot": ">=0.2",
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
- Commands run from the project folder. A script or program a command names (`generate.mjs`, `./tools/setup.sh`, `--require=./hook.cjs`) must lie inside the extension's folder, so that the approved hash covers what runs. A program found on the `PATH`, such as `node`, or installed outside the project, is allowed as the first word.
- `devpilot`: the oldest DevPilot version it works with. A newer requirement is a problem of the manifest.
- `config`: a JSON Schema of its own settings, for its documentation.

A manifest that does not match is refused with each problem, as is one whose `id` is not its folder's name, whose `write` permission names `.git`, `.devpilot`, `.claude` or `.env` files, whose commands run a script or program outside its folder, or whose folder holds links or more than 200 files.

## Lifecycle

```
devpilot extension [list]                     each extension, enabled or disabled, and why
devpilot extension enable <id>                asks the user; run it again after the approval: it runs install (first time) and enable
devpilot extension run <id> [--input name=value]
devpilot extension disable <id>
devpilot extension remove <id>                the record only; delete the folder yourself
```

An extension is **disabled until the user approves it**. `devpilot extension enable <id>` asks, and only the user's own `approve A-n` typed in the chat answers; a choice in a dialog does not count. The approval is bound to the extension's hash, which covers the manifest and every file in its folder. When any of them changes, the extension is disabled again, recorded in the journal, and needs a new approval. A disabled extension never runs.

Enabling takes two steps, on purpose. The typed approval only records the user's decision; nothing of the extension runs while the chat is answered. Then `devpilot extension enable <id>` is run once more: it finds the approval of the current hash, runs the `install` step (the first time) and the `enable` step, and enables the extension. Until then, `devpilot extension list` shows it as "approved by the user in A-n, not enabled yet" with that command, and the approval request says it too.

Every enable, disable, removal, run and violation is a journal entry. The last 20 runs of each extension are kept with their exit code, a hash of the output and the first 2,000 characters of it, redacted.

## What DevPilot enforces, and what it cannot

DevPilot starts an extension only from `devpilot extension run` and its lifecycle steps. There:

- **Enabled only.** The hash is read again before every start. A changed extension is disabled and does not start.
- **No credentials.** The command gets only what a program needs to start (`PATH`, the home and system folders, language and time zone) and its inputs. Tokens, keys, proxy settings and DevPilot's own settings are not passed on.
- **Files.** The project is compared before and after the run: the files Git shows as changed or new, and the places no extension may change, read directly: Git's `HEAD` and every ref (so a commit, a moved branch, a tag or a stash counts), Git's `config`, `hooks` and `info` files, `.devpilot` (its state journal may only grow the way DevPilot writes it, and its snapshot may change only with it), `.claude`, and the ignored files that exist, such as `.env`. A change to a project file outside `write`, or to any of those places, fails the run, disables the extension and withdraws its approval: it runs again only after the user types a new approval. The change itself is not undone; check it.
- **Bounds.** Up to 20,000 protected files are compared; files up to 1 MB are hashed while 100 MB lasts, larger ones are compared by size and modification time. With more files than that, the extension is not started, and the message says so. Not compared: `.devpilot/worktrees`, `.devpilot/tmp` and `.devpilot/logs`, which DevPilot writes while other work runs, and the files inside a folder that is ignored as a whole, such as `node_modules`.
- **Time.** A command is stopped after 10 minutes. The whole process tree is stopped (`taskkill /T` on Windows, the process group elsewhere), and the wait ends a few seconds later even if a process still holds the output. The run records that it was stopped at its time limit, and whether a process it started may still run.
- **Inputs.** Unknown inputs are refused, and required ones must be given.
- **Errors.** Exit code 0 is success. Anything else is a failed run, with the output kept as above. A failed install or enable step leaves the extension disabled.

What DevPilot cannot enforce, because the extension runs as a program of your user account:

- **Network.** `network: false` is a declaration. DevPilot passes no proxy settings or tokens, but it does not stop a program from opening a connection. Review the code before you approve it.
- **Reading.** `read` and `state` are declarations. A program can read any file your account can.
- **Files outside the project.** Only project files are compared. Outside a Git repository, only `.devpilot`, `.claude` and the `.env` files in the project folder are.
- **After the run.** A process the extension leaves running can change files after the comparison. On Windows, a process whose parent has already ended is not part of the tree that is stopped.
- **Other work at the same time.** A change made by somebody else while the extension runs (another session, a worker's commit, an edit of `.devpilot/config.json`) is not told apart from the extension's own: it fails the run too. Entries that a program appends to DevPilot's journal exactly the way DevPilot does are not told apart either. Run extensions while nothing else changes the project.
- **Skills, agents and templates.** These kinds are validated and listed. A `template` extension's file is offered by `devpilot template list` while the extension is enabled. Skill and agent files are not installed into Claude Code by DevPilot.
- **Git providers and deployment adapters.** Delivery still uses the built-in providers. These kinds can be run with `devpilot extension run`, under the rules above, but DevPilot does not hand them its delivery or deployment.

See also [policies](policies.md) and [security](security.md).
