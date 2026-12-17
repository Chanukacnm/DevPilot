# Security and privacy

## What is protected

| Risk | Protection |
|---|---|
| Work without your consent | Approvals count only when typed by you or chosen in a question that Claude did not fill in. They are bound to the exact scope and rules shown. A change needs a new one |
| An agent that claims more than it did | Changes are measured with Git, tests are run by the engine, reviews count only when Claude Code reports that a separate agent finished |
| Damage to your repository | No force push, no history changes, no reset, stash or branch deletion. Git runs from a fixed list of commands. Your uncommitted changes are never included or removed |
| Lost work | A working copy is deleted only when its content is exactly what was committed |
| Secrets in commits, logs or the dashboard | Content is checked before each commit and hidden in output. Credentials are read from the environment or the `gh` and `az` programs when needed, and never stored |
| Instructions hidden in files or web pages | Agents are told to treat content as data. More important: the engine accepts only structured results, and no text can approve, commit or deliver |
| Commands built from names | Programs are started with a list of arguments, not through a shell. Arguments that Windows cannot pass safely are refused |
| Files outside the project | Paths are resolved and must stay inside |
| Other websites reading the dashboard | It listens on this computer only, has no controls, checks host and origin, and shows all data as text |
| Generated skills or scripts | See [own skills and agents](capabilities.md) |
| Tampering with the saved state | Entries are chained by hash. `devpilot doctor` finds a changed journal and does not repair it silently. This shows mistakes and accidents. It does not stop someone who can write to your disk and recalculates everything |

## What leaves your machine

Nothing, unless you turn it on. Pull requests send commits, titles and descriptions to the service you configure. Team coordination pushes one branch with task IDs, chosen names, counts and times. There is no telemetry. Claude Code itself talks to Anthropic as always.

## What it changes outside `.devpilot`

- Your code, through commits of approved tasks
- `.git/info/exclude`, so that working files stay out of commits
- `.claude/settings.local.json`, only to turn another plugin off when you allowed that. `/devpilot:deactivate` restores it
- `.claude/skills/devpilot-*` and `.claude/agents/devpilot-*`, for generated skills and agents

It never changes settings that your organization manages.

## Permissions

The plugin does not change Claude Code's permissions. Agents use the mode of your session. If commands need confirmation there, work waits for you. Allowing `Bash(devpilot:*)` is enough for the engine itself. Agents also need to edit files and run your tests.

Task tests run with your rights, like `npm test` would. Review what you import before you let any tool run it.

## Reporting a problem

Report security problems privately to the person who gave you this plugin, not in a public place.
