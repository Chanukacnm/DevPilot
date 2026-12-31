# Installing, updating and going back

## Install from a release file

1. Compare the checksum with the one you were given. PowerShell: `Get-FileHash devpilot-flow-0.3.0.zip`. macOS and Linux: `shasum -a 256 devpilot-flow-0.3.0.zip`.
2. Unpack it into a folder that stays, for example `devpilot-flow`.
3. In Claude Code: `/plugin marketplace add <folder>`, then `/plugin install devpilot@devpilot-local`.
4. Start a new session and run `/devpilot:doctor`.

## Update

Replace the content of that folder with the new release. Then run `claude plugin marketplace update devpilot-local` and `claude plugin update devpilot@devpilot-local`, and start a new session.

Project data is in each project's `.devpilot` folder and is not touched. A newer version reads data of older ones, and does not rewrite an older configuration file. An older version refuses data of a newer format instead of damaging it.

## Moving a project from 0.2.3 to this version

1. Let the work come to rest: `/devpilot:pause`, then wait until `devpilot status` shows no agent working and no background process. Where that is possible, let tasks in separate working copies (`.devpilot/worktrees`) be committed or finished first; see step 6. A project whose verified work waits because another branch is checked out cannot commit it now; it is recovered after the update, in step 4.
2. Make a backup of the project's `.devpilot` folder: copy it to a folder outside the project while nothing of DevPilot runs. Note the commit the branch is at (`git rev-parse HEAD`).
3. Update the plugin as above and start a new session. Run `/devpilot:doctor`, then `devpilot status`.
4. The saved state is migrated once, when this version first reads it. Nothing in Git is changed by the migration. A commit that the earlier version would have delivered on your approval alone is checked again: one with DevPilot lines (`DevPilot-Task:` and the like) whose content was not reviewed is held, and one you approved is tested and reviewed before it is delivered (a task `IN-n`). An open pull request that holds such a commit gets a notice. The project keeps the number of reviews it had: a project set up by 0.2.3 with its defaults goes on with five independent reviews of each task, where a new project needs one. To lower it, set `review.minReviews` with `/devpilot:configure`. It is part of what you approved, so the change asks for your typed approval.
   If the project's work started on another branch than the one now checked out, for example because the branch was switched after the project was set up, work simply continues there when that branch holds every commit DevPilot saw, and `devpilot status` says so. On a pull request target it advises your own branch instead, because commits there need your typed approval. Otherwise verified work is not committed, and `devpilot status`, `/devpilot:doctor` and a blocker say so. A blocker that 0.2.3 saved, which says to switch back, is shown with what works on the checked-out branch, usually `devpilot branch adopt`, and is replaced by such a blocker on the next pass. To continue on the checked-out branch:
   1. Run `devpilot branch adopt`. It shows where the two branches meet, the commits on the checked-out branch that DevPilot did not make, and the pull requests that are open, and asks for your approval.
   2. Type `approve A-n` in the chat, with the number it gave. Only a typed answer counts.
   
   DevPilot creates and switches no branch. Tasks, approvals, findings, restrictions and the saved history are kept. Verified work is checked again before it is committed on the adopted branch, with its checks run again where the content they cover changed, and each commit holds exactly the reviewed content. Commits on that branch that DevPilot did not make are kept out of delivery until you decide about them. The adoption is refused for a branch that is a pull request target, a detached HEAD, a merge, rebase, cherry-pick or revert in progress, a pull request that is being created, or a branch that does not hold DevPilot's unmerged commits.
5. Resume with `/devpilot:resume`. If it says that another session is coordinating the project and that session has ended, use `/devpilot:resume takeover`. `devpilot blockers` and `devpilot delivery` show what waits and why.
6. To go back to 0.2.3, pause again and choose one way:
   - **Restore the backup** of step 2: replace `.devpilot` with it, then install 0.2.3 as described below. Commits this version made since the update stay in your branch; 0.2.3 reports them as commits it did not make and may hold its own delivery behind them. A task that 0.2.3 had in a separate working copy and that this version has since committed has lost that copy: 0.2.3 reports "not a git repository" for it in a blocker.
   - **Keep the state of this version.** 0.2.3 reads it, because the format number is unchanged. Its `devpilot doctor` reports that the snapshot does not match the journal, because it does not know the records this version added, such as commit attempts. Do not run its `devpilot doctor --repair`: it would rebuild the snapshot without them, and this version would miss them after a later update. It delivers only commits of its own verified tasks and does not deliver a commit that this version holds or is still checking. A task `IN-n` is an ordinary task to 0.2.3, so it asks you to approve the changed plan.

## Go back

Put the earlier release into the folder and run `claude plugin marketplace update devpilot-local`. Then either `claude plugin update devpilot@devpilot-local`, which installs whatever version the folder holds, also an older one (seen with Claude Code 2.1.351), or `claude plugin uninstall devpilot@devpilot-local --keep-data` followed by `claude plugin install devpilot@devpilot-local`. Start a new session and run `/devpilot:doctor`.

Release 0.2.3 reads only configuration format 1. Projects set up by a later version, or saved with `devpilot config migrate --write`, have a later configuration format (3 in 0.3.0), which 0.2.3 refuses ("schema: must be 1"). Format 1 files are not rewritten unless you run `devpilot config migrate --write`, so run it only once you no longer need to go back. A format 1 file that holds a setting 0.2.3 does not know is refused too ("unknown setting"), for example `branch.allowWorktrees`, which is written when you approve task worktrees, or `branch.protected`. See [format version and migration](configuration.md#format-version-and-migration).

## Remove

`/devpilot:deactivate` in each project restores settings that were changed for it. `/plugin uninstall devpilot@devpilot-local` removes the plugin. Delete `.devpilot` in a project to remove its data. First check `.devpilot/worktrees`: it may hold unfinished work.
