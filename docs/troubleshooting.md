# Troubleshooting

Start with the check. It looks at Node.js, Git, the session, the project's configuration and saved state, the branch, how DevPilot runs beside other plugins, hook results, configured checks, the background process, open blockers and pull request access, and it says what to do for each problem:

```text
/devpilot:doctor          in Claude Code
devpilot doctor           in a terminal in the project
```

## The plugin or its commands do not appear

| Check | Do this |
|---|---|
| Is it installed and enabled? | `claude plugin list` lists `devpilot@devpilot-local`. In a session, `/plugin` shows it too |
| Was a new session started? | Plugins, skills, agents and hooks are loaded when a session starts. Start a new one after installing or updating |
| Is the plugin folder still there? | A local marketplace points to its folder. Keep that folder in place; if it moved, add the marketplace again from the new place |
| Is the manifest valid? | `claude plugin validate <plugin folder>` |
| Are the commands named right? | They are `/devpilot:<name>`, for example `/devpilot:start`. `/devpilot:help` lists them |

## Node.js or Git is missing or too old

DevPilot needs Node.js 20.11 or later and Git 2.40 or later, on the `PATH` of the Claude Code session. It has no other dependencies and installs nothing. `devpilot doctor` shows the versions it found.

## The project is "not set up"

`devpilot doctor` says "This folder is not set up". Open the project's top folder and run `/devpilot:start` with your goal, or `/devpilot:init` to set it up without starting. An existing project needs at least one commit.

## Work stopped or does not continue

| Symptom | Do this |
|---|---|
| Nothing happens after you approved | Check that you typed the approval in the coordinating session, exactly as shown, for example `approve A-3`. `/devpilot:decisions` lists what is still open |
| Work waits | `/devpilot:status` shows what it waits for and since when: an approval, a blocker, a dependency or a pull request |
| A task is blocked | `/devpilot:blockers` shows the cause, the options and who has to act. Other tasks go on |
| The session was closed or the computer restarted | Open the project and run `/devpilot:resume`. Finished work is not repeated; interrupted agents start again |
| `devpilot next` refuses because another session coordinates | Only one session coordinates at a time. Use that session, or take over with `/devpilot:resume takeover`. Taking over interrupts the agents of the other session |
| After `/clear`, the session counts as a different one | This happens when Claude Code does not give its process number to commands (`CLAUDE_PID`). Take over with `/devpilot:resume takeover` |
| You paused it | `/devpilot:resume` |

A stale agent, one whose session is gone, is found and its work started again when the next session starts or takes over. A lease whose process cannot be seen ends 20 minutes after the last activity.

## The saved state is damaged

`devpilot doctor` checks the journal and its snapshot.

- If it says the snapshot can be repaired: `devpilot doctor --repair` rebuilds it from the journal. Recorded work is not changed.
- If the journal was lost: `devpilot doctor --restore-snapshot` continues from the last snapshot. It refuses while the journal is whole.
- If it says the state came from another copy of the project: state that was cloned or copied is ignored on purpose, with its approvals. Delete `.devpilot/state` and set the project up again.

## Git

| Symptom | Do this |
|---|---|
| "Work belongs to branch X" | To continue on the branch that is checked out, run `devpilot branch adopt` and approve it by typing. DevPilot checks the branch again, then commits verified work there after checking it again. Commits wait until then. On a pull request target, check out your own branch instead; on a branch without the commits DevPilot made, merge the branch work belongs to into it. The blocker and `devpilot doctor` say which applies |
| Two tasks changed the same lines | The later task is moved onto the first and corrected, then tested and reviewed again. You do not need to do anything |
| A commit hook of the project refuses a commit | The task gets a blocker with the hook's message. Correct the cause; related tasks wait for it |
| A push is refused by branch rules | Automatic pushes do not read the branch rules of the hosting service. After a few attempts it becomes a blocker. Use pull requests for protected branches, or set `commits.auto` to `false` |

DevPilot never force-pushes, rewrites history, resets, stashes or deletes branches.

## Pull requests

| Symptom | Do this |
|---|---|
| Pull requests are not created | They are off until turned on: `delivery.provider` and `delivery.authorized`, see [settings](configuration.md#pull-requests). The first pull request waits until a task is verified and committed |
| Authentication fails | Credentials come from the environment, never from the chat or a file. GitHub: `GITHUB_TOKEN`, `GH_TOKEN` or a signed-in `gh` program (`GH_HOST` and `GH_ENTERPRISE_TOKEN` for GitHub Enterprise Server). Azure DevOps: `AZURE_DEVOPS_EXT_PAT`, `SYSTEM_ACCESSTOKEN` or a signed-in `az` program |
| You are not sure the access works | `/devpilot:delivery check` tests access and reads the branch rules where the service shows them |
| A request failed or was closed | Correct the cause, then `devpilot delivery retry [route]` |
| The next pull request does not appear | There is at most one open pull request for each route. The next one is created after the open one is merged. Approval alone is not enough |
| Azure DevOps policies show as unknown | Some policies are hidden from your account. Ask an administrator, or check them in Azure DevOps |

The GitHub and Azure DevOps connections were tested against local copies of their interfaces, not live services. Check yours with `/devpilot:delivery check` before relying on them.

### Require passing checks before merge

DevPilot never approves or merges pull requests, so it cannot stop a person from merging one whose checks failed. The hosting service can. We recommend that the repository owner turn this on for the default branch of the project:

- **GitHub:** in the repository settings, add a branch protection rule or a ruleset for the default branch that requires a pull request and requires status checks to pass before merging. Select every job of the project's test workflow by its name (a matrix gives one check per combination, such as `test (ubuntu-latest, 22)`) and require branches to be up to date.
- **Azure DevOps:** add a build validation policy to the default branch, with the pipeline set to required.
- **Workflow changes:** a pull request runs the workflow as it is in that pull request, and a job skipped by its `if:` condition counts as passed. Require a review from code owners for `.github/` (GitHub) or for the pipeline files (Azure DevOps), so a change to the checks themselves is seen by a person.

DevPilot does not change these settings itself: they belong to the repository owner.

## The dashboard does not open

- Run `/devpilot:board` again and use the address it gives you. If port 4680 is taken, another port is chosen.
- It answers only on this computer, at `127.0.0.1` or `localhost`. Another computer, or a name that points to this one, is refused on purpose.
- At most 20 pages can watch it at once.
- `devpilot dashboard stop` ends it.

## After the conversation was compacted

Before Claude Code shortens the conversation, DevPilot saves a checkpoint, and the next turn reads the saved state. Run `/devpilot:status` to see the last checkpoint, then `/devpilot:execute` if nothing is running. Continuing after compaction is covered by tests, not yet by a native run.

## Another development workflow plugin is installed

`/devpilot:activate` shows the mode:

| Mode | Meaning |
|---|---|
| Standalone | No other workflow plugin was found |
| Exclusive | The others are off for this project, because you asked for that |
| Independent coexistence | Another one is on, for example because your organization turned it on. Both work, separately |
| Conflict restricted | Something else refuses one kind of operation. Only that operation waits |

To turn an optional plugin off for this project only: `/devpilot:activate disable <plugin>`. `/devpilot:deactivate` restores the settings. A plugin or rule that your organization manages stays as it is; DevPilot does not change managed settings.

## Hook errors

`devpilot doctor` reports hook errors of the last day. The full list is in `.devpilot/logs/hooks.log`.

## The VS Code extension

The **DevPilot** output (View > Output, then DevPilot) shows what the extension did. **DevPilot: Check Setup** lists the Claude Code program and the plugin it found and runs `devpilot doctor`. More about the extension: [the VS Code extension](vscode-extension.md).

| Symptom | Do this |
|---|---|
| No DevPilot icon in the Activity Bar | `code --list-extensions --show-versions` lists `devpilot.devpilot-vscode`? If not, install the VSIX again. If it does, reload the window (**Developer: Reload Window**), and check that the icon is not hidden: right-click the Activity Bar and tick DevPilot. The icon needs no DevPilot project |
| `DevPilot: Restricted` | The workspace is not trusted. Use **Manage Workspace Trust** in the sidebar, or **Workspaces: Manage Workspace Trust**. Until then DevPilot starts nothing and reads nothing |
| `DevPilot: Not set up` | This folder has no `.devpilot` folder. Run `/devpilot:start` in Claude Code, or **DevPilot: Start a Project**. In a multi-root workspace, **DevPilot: Select Project Folder** chooses the folder that uses DevPilot |
| `DevPilot: Plugin not found` | The extension looks where Claude Code recorded the plugin installation, in `plugins/installed_plugins.json` of the Claude Code configuration folder (`CLAUDE_CONFIG_DIR` or `~/.claude`). Install the plugin, or set `devpilot.pluginPath` in your user settings to the plugin folder |
| `DevPilot: Disconnected` | The project's status service is not running. Click **Connect**. With `devpilot.startStatusService` off, start it yourself with `devpilot dashboard` in the project. It answers only on `127.0.0.1`; a firewall rule that blocks this computer's own connections stops it |
| Connect does nothing, and the output says Node.js was not found | Install Node.js 20.11 or later, or set `devpilot.nodePath` in your user settings to the `node` program |
| The figures do not change | They change when the project's journal changes. **DevPilot: Refresh** reads them again. If the status bar shows `Disconnected`, nothing shown is current |
| Start, Continue or Resume only offer to copy the command | The Claude Code program was not found on the `PATH`. Paste the command into the Claude Code panel, or set `devpilot.claudePath` |
| Clicking an approval did not approve it | That is on purpose. The extension only copies `approve <ID>`; type or paste it in the Claude Code session that coordinates the project |
| `code --install-extension` refuses the file | Check the file against its `.sha256`. VS Code 1.90 or later is needed |
| The extension tests or the screenshot script say that VS Code is being updated | VS Code cannot start a second instance while it installs an update of itself. Restart the VS Code you work in so that the update finishes, then run them again |

## Still stuck

`devpilot log` shows what happened last, and `devpilot show <ID>` shows everything about a task, finding, review or approval. See also [known limits](limitations.md).
