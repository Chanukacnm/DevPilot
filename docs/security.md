# Security and privacy

## What is protected

| Risk | Protection |
|---|---|
| Work without your consent | Approvals count only when typed by you or chosen in a question that Claude did not fill in. They are bound to the exact scope and rules shown. A change needs a new one. Claude Code also delivers scheduled prompts and messages from other sessions as prompts, so Claude may not schedule or send a text that approves something. In VS Code only the part you typed counts, not the open file or selection that is put in front of it. These rules cover what goes through DevPilot's commands and Claude Code's tools. Saved approvals are trusted as written: a program on your computer that writes `.devpilot/state` directly could record an approval that nobody typed, and DevPilot would not notice while it runs (see the last row and [limits](limitations.md)) |
| An agent that claims more than it did | Changes are measured with Git, tests are run by the engine, reviews count only when Claude Code reports that a separate agent finished |
| Damage to your repository | No force push, no history changes, no reset, stash or branch deletion. Git runs from a fixed list of commands, without the repository's file system monitor. Your uncommitted changes are never included or removed: with `workspace.strategy` `shared`, a task does not start while files it owns have your uncommitted changes. An ignored file of yours is never overwritten |
| Lost work | A working copy is deleted only when its content is exactly what was committed. A file the task needs but Git ignores becomes a finding, so it is not lost with the working copy |
| Work that differs from what was reviewed | A commit contains exactly the reviewed content. When a commit hook changes it, the commit is held and not delivered. Only when the hook changed nothing but the task's own files, in the same way as the working folder, is the task tested and reviewed again, and the commit becomes the task's if it then matches exactly. Commits made inside a working copy are never used |
| Secrets in commits, logs or the dashboard | Every added line is checked before each commit and again before each push, also in files that Git treats as binary, such as UTF-16 text. Secrets are hidden in output, also user names and passwords in addresses. Credentials are read from the environment or the `gh` and `az` programs when needed, and never stored. The check knows common formats only, see [limits](limitations.md) |
| Credentials sent to the wrong server | A GitHub token goes to a GitHub Enterprise server only when `GH_HOST` or `GITHUB_SERVER_URL` names that server |
| Instructions hidden in files or web pages | Agents are told to treat content as data. More important: the engine accepts only structured results, and approvals count only when the user types them or chooses them in a dialog that shows the request; the scope, designs, deployments, weaker policies, accepted security risks, destructive migrations, changes to migration history and migration runs outside development, breaking API changes and extensions count only when typed. Commands that would answer for the user are refused when they are recognized; see [limits](limitations.md) for what a hostile program could still do |
| Commands built from names | Programs are started with a list of arguments, not through a shell. Arguments that Windows cannot pass safely are refused |
| Files outside the project | Paths are resolved and must stay inside |
| Other websites reading the dashboard | It listens on this computer only, has no controls, checks host and origin, and shows all data as text |
| Generated skills or scripts | See [own skills and agents](capabilities.md) |
| Approvals that came with a copied repository | Saved state belongs to the copy of the repository it was made in. Its ID is kept in the Git folder, which is never cloned or committed. State from a clone, an archive or a copy without the Git folder is ignored, with its approvals, and no command takes it over: delete `.devpilot/state` and set the project up again. A copy of the whole folder, Git folder included, counts as the same copy and keeps its approvals; delete `.git/devpilot-id` in such a copy to drop them |
| Tampering with the saved state | Entries are chained by hash. `devpilot doctor` finds a changed journal and does not repair it silently, and `devpilot audit verify --anchor` finds earlier entries that were rewritten after the anchor was taken. This shows mistakes and accidents. The chain is not checked each time the state is read, and an entry added at the end with its hash calculated again is found by neither, so it does not stop a program that can write to your disk |

## What leaves your machine

Nothing, unless you turn it on. Pull requests send commits, titles and descriptions to the service you configure. Tags are never pushed. Commits that DevPilot did not make, including ones from before it started, are sent only after you include them. Team coordination pushes one branch with task IDs, chosen names, counts and times. With `team.share` (off by default, in development) that branch also carries your open blockers and approvals, with redacted and shortened titles and your developer name, and your pull requests; see [several developers](configuration.md#several-developers). There is no telemetry. Claude Code itself talks to Anthropic as always.

## What it changes outside `.devpilot`

- Your code, through commits of approved tasks
- `.git/info/exclude`, so that working files stay out of commits
- `.claude/settings.local.json`, only to turn another plugin off when you allowed that. `/devpilot:deactivate` restores it
- `.claude/skills/devpilot-*` and `.claude/agents/devpilot-*`, for generated skills and agents

It never changes settings that your organization manages.

## The saved state

One process writes at a time. A lock held by a running process is not taken away for 10 minutes. A lock left by a process that ended is taken over by one waiting process at a time, and only after its record is read again, so a lock that a living process has just taken is never removed. After that it is taken, because Windows and other systems reuse process numbers, so a lock can seem to belong to a process that is really another program. A journal that became shorter, or a snapshot that is newer than the journal, stops all changes with a message. `devpilot doctor --restore-snapshot` continues from the last snapshot if you have no backup. It refuses while the journal is whole, because the journal can hold newer entries than the snapshot. State that was copied from another clone of the project is ignored.

## Permissions

The plugin does not change Claude Code's permissions. Agents use the mode of your session. If commands need confirmation there, work waits for you. Allowing `Bash(devpilot:*)` is enough for the engine itself. Agents also need to edit files and run your tests.

Task tests run with your rights, like `npm test` would. Review what you import before you let any tool run it.

## Reporting a problem

Report security problems privately to the person who gave you this plugin, not in a public place.
