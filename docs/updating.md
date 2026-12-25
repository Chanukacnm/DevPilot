# Installing, updating and going back

## Install from a release file

1. Compare the checksum with the one you were given. PowerShell: `Get-FileHash devpilot-flow-0.2.3.zip`. macOS and Linux: `shasum -a 256 devpilot-flow-0.2.3.zip`.
2. Unpack it into a folder that stays, for example `devpilot-flow`.
3. In Claude Code: `/plugin marketplace add <folder>`, then `/plugin install devpilot@devpilot-local`.
4. Start a new session and run `/devpilot:doctor`.

## Update

Replace the content of that folder with the new release. Then run `claude plugin marketplace update devpilot-local` and `claude plugin update devpilot@devpilot-local`, and start a new session.

Project data is in each project's `.devpilot` folder and is not touched. A newer version reads data of older ones, and does not rewrite an older configuration file. An older version refuses data of a newer format instead of damaging it.

## Go back

Put the earlier release into the folder and run `claude plugin marketplace update devpilot-local`. Then either `claude plugin update devpilot@devpilot-local`, which installs whatever version the folder holds, also an older one (seen with Claude Code 2.1.351), or `claude plugin uninstall devpilot@devpilot-local --keep-data` followed by `claude plugin install devpilot@devpilot-local`. Start a new session and run `/devpilot:doctor`.

Release 0.2.3 reads only configuration format 1. Projects set up by the version now in development, or saved with `devpilot config migrate --write`, have configuration format 2, which 0.2.3 refuses ("schema: must be 1"). Format 1 files are not rewritten unless you run `devpilot config migrate --write`, so run it only once you no longer need to go back. A format 1 file that holds a setting 0.2.3 does not know is refused too ("unknown setting"), for example `branch.allowWorktrees`, which is written when you approve task worktrees, or `branch.protected`. See [format version and migration](configuration.md#format-version-and-migration).

## Remove

`/devpilot:deactivate` in each project restores settings that were changed for it. `/plugin uninstall devpilot@devpilot-local` removes the plugin. Delete `.devpilot` in a project to remove its data. First check `.devpilot/worktrees`: it may hold unfinished work.
