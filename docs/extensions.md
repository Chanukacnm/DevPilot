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
- Commands run from the project folder, and must run a file of the extension, so that the approved hash covers what runs. A command is either a program inside the extension's folder (`.devpilot/extensions/<id>/run.sh`), or a script runner followed by a script file inside that folder: `node`, `python`, `sh`/`bash`, `ruby`, `perl`, `php`, or `pwsh`/`powershell` with `-File`. A runner found on the `PATH` or installed outside the project is the user's own tool. Refused, because the approval would not cover what they run:
  - code on the command line or from elsewhere: `node -e`, `--eval`, `-p`, `--print`, `node --run`, `python -c`, `python -m`, `sh -c`, `bash -c`, `pwsh -Command`, and reading the program from the standard input;
  - a file loaded before the script (`--require`, `-r`, `--import`, `--loader`) that is not inside the folder;
  - a script that is not a file inside the folder, such as `scripts/gen` or `scripts/gen.mjs`;
  - any other program as the first word, such as `npm run`, `npx`, `make`, `cmd /c` or `git`.
  Arguments after the script are the script's own; one that names a code file outside the folder is refused all the same.
- `devpilot`: the oldest DevPilot version it works with. A newer requirement is a problem of the manifest.
- `config`: a JSON Schema of its own settings, for its documentation.

A manifest that does not match is refused with each problem, as is one whose `id` is not its folder's name, whose `write` permission names `.git`, `.devpilot`, `.claude` or `.env` files, whose commands do not run a script file inside its folder (see above), or whose folder holds links or more than 200 files.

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

An extension runs with your user's permissions. DevPilot checks afterwards what it changed and disables it on any change outside its permission, but cannot stop it during the run. The approval request says so too.

DevPilot starts an extension only from `devpilot extension run` and its lifecycle steps. There:

- **Enabled only.** The hash is read again before every start. A changed extension is disabled and does not start.
- **No credentials.** The command gets only what a program needs to start (`PATH`, the home and system folders, language and time zone) and its inputs. Tokens, keys, proxy settings and DevPilot's own settings are not passed on.
- **The state lock.** DevPilot holds its state lock from before the run until it has compared everything after it, for each run and each lifecycle step. No DevPilot process writes the state meanwhile: a DevPilot command or hook that changes the state waits up to 15 seconds and then stops with "State is locked". An extension may read the state (`state: read`), but any change to it in that time is the extension's own.
- **DevPilot's state.** Before the run DevPilot records the size and hash of the state journal, the hash of the snapshot and the records themselves (approvals included). Any change to them, even an entry appended through DevPilot's own code with a valid hash chain, fails the run, disables the extension and withdraws its approval. The journal gets an `extension.violation` entry of kind `protected-state` that names each change, such as `approvals/A-3 from pending to approved` or `approvals/A-999 added (deployment, approved)`. Its records are then put back as they were before the run; the entries the extension wrote stay in the journal, followed by the violation. If the extension left the state unreadable, the run stops with an error that says so, and `devpilot doctor` checks the state.
- **Files.** The project is compared before and after the run: the files Git shows as changed or new, and the places no extension may change, read directly: Git's `HEAD` and every ref (so a commit, a moved branch, a tag or a stash counts), Git's `config`, `hooks`, `info` and `worktrees` records, `.devpilot` (its evidence logs, its extensions and the worker checkouts in `.devpilot/worktrees` included), `.claude`, and the ignored files that exist, such as `.env`, also inside a folder that is ignored as a whole. A change to a project file outside `write`, or to any of those places, fails the run, disables the extension and withdraws its approval: it runs again only after the user types a new approval. An ignored file that `write` names, such as the output in an ignored `dist/`, may change. Except for DevPilot's state, the change itself is not undone; check it.
- **Bounds.** Up to 20,000 protected files are compared; files up to 1 MB are hashed while 100 MB lasts, larger ones are compared by size and times. With more files than that, the extension is not started, and the message says so. The evidence logs in `.devpilot/evidence` (one per check run) do not count: they are compared by name, size and times, without a limit. A folder ignored as a whole is compared file by file while it holds up to 2,000 files, and such folders together up to 20,000 files; a larger one, such as `node_modules`, is compared by its top-level entries only, so a change deeper inside it is not seen. Of the worker checkouts in `.devpilot/worktrees`, the first 20 are compared file by file (the files their Git shows as changed, new or ignored); the `HEAD` and index of every checkout are compared in any case. Not compared: `.devpilot/tmp` and `.devpilot/logs`, which hooks of other sessions write at any time.
- **Time.** A command is stopped after 10 minutes. The whole process tree is stopped (`taskkill /T` on Windows, the process group elsewhere), and the wait ends a few seconds later even if a process still holds the output. The run records that it was stopped at its time limit, and whether a process it started may still run.
- **Inputs.** Unknown inputs are refused, and required ones must be given.
- **Errors.** Exit code 0 is success. Anything else is a failed run, with the output kept as above. A failed install or enable step leaves the extension disabled.

What DevPilot cannot enforce, because the extension runs as a program of your user account:

- **During the run.** DevPilot cannot stop it during the run. It can write anything your account can, DevPilot's state included; DevPilot finds such a change afterwards and disables the extension, as above.
- **Network.** `network: false` is a declaration. DevPilot passes no proxy settings or tokens, but it does not stop a program from opening a connection. Review the code before you approve it.
- **Reading.** `read` and `state` are declarations. A program can read any file your account can.
- **Files outside the project.** Only project files are compared. Outside a Git repository, only `.devpilot`, `.claude` and the `.env` files in the project folder are.
- **After the run.** A process the extension leaves running can change files after the comparison. On Windows, a process whose parent has already ended is not part of the tree that is stopped.
- **Other work at the same time.** DevPilot's own processes do not write the state while an extension runs, because of the state lock. Other changes made while it runs (another session's edit, a worker's change in its checkout, an edit of `.devpilot/config.json`) are not told apart from the extension's own: they fail the run too. A long run also makes other DevPilot work wait for the lock. Run extensions while nothing else changes the project.
- **Skills, agents and templates.** These kinds are validated and listed. A `template` extension's file is offered by `devpilot template list` while the extension is enabled. Skill and agent files are not installed into Claude Code by DevPilot.
- **Git providers and deployment adapters.** Delivery still uses the built-in providers. These kinds can be run with `devpilot extension run`, under the rules above, but DevPilot does not hand them its delivery or deployment.

See also [policies](policies.md) and [security](security.md).
