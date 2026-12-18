# Installing, updating and going back

## Install from a release file

1. Compare the checksum with the one you were given. PowerShell: `Get-FileHash devpilot-flow-0.1.0.zip`. macOS and Linux: `shasum -a 256 devpilot-flow-0.1.0.zip`.
2. Unpack it into a folder that stays, for example `devpilot-flow`.
3. In Claude Code: `/plugin marketplace add <folder>`, then `/plugin install devpilot@devpilot-local`.
4. Start a new session and run `/devpilot:doctor`.

## Update

Replace the content of that folder with the new release. Then run `claude plugin marketplace update devpilot-local` and `claude plugin update devpilot@devpilot-local`, and start a new session.

Project data is in each project's `.devpilot` folder and is not touched. A newer version reads data of older ones. An older version refuses data of a newer format instead of damaging it.

## Go back

`claude plugin update` does not go to an older version. Put the earlier release into the folder, run `claude plugin marketplace update devpilot-local` and `claude plugin uninstall devpilot@devpilot-local --keep-data`, then `claude plugin install devpilot@devpilot-local` and start a new session.

## Remove

`/devpilot:deactivate` in each project restores settings that were changed for it. `/plugin uninstall devpilot@devpilot-local` removes the plugin. Delete `.devpilot` in a project to remove its data. First check `.devpilot/worktrees`: it may hold unfinished work.
