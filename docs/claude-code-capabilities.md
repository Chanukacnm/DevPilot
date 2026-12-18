# Claude Code capabilities the plugin relies on

Checked on 18 Dec 2026 against the official documentation at [code.claude.com/docs](https://code.claude.com/docs/en/plugins/manifest-reference.md).
What has since been seen in real Claude Code sessions, and what is tested only, is listed in [verification-status.md](verification-status.md).

## Runtimes on the development machine

| Runtime | Version |
|---|---|
| Terminal CLI | 2.1.223 |
| VS Code extension | 2.1.351 |

Some features exist only in the newer build, so the plugin must detect what is available and report it.

## Native features

| Feature | Status | What matters for the design |
|---|---|---|
| Plugin manifest and marketplace | Supported | Only `name` is required in the manifest. `engines` needs 2.1.323 or later |
| Skills | Supported | Preferred over `commands/`. Invoked as `/plugin:skill`; arguments arrive in `$ARGUMENTS` |
| `bin/` on the Bash path | Supported | The plugin's command-line tool can be called by name |
| `${CLAUDE_PLUGIN_ROOT}` | Supported | Changes on every update, so it must never hold state |
| `${CLAUDE_PLUGIN_DATA}` | Supported | Survives updates; deleted on uninstall unless `--keep-data` is used |
| Plugin agents | Supported | `model`, `effort`, `tools`, `background`, `maxTurns` and `isolation: worktree` work |
| `permissionMode`, `hooks`, `mcpServers` in plugin agents | Ignored | Enforcement has to live in the plugin's own hooks and engine |
| Background subagents | Supported | Completion arrives as a notification in a later turn |
| Concurrent subagents | Supported, limit varies | Documented as 20; the 2.1.349 changelog says 64, or 32 on machines with 4 GB of memory or less. Adjustable through an environment variable |
| Nested subagents | Supported | Up to three layers |
| Worktree isolation | Supported | Branches from the default branch unless `worktree.baseRef` is `head` |
| Hooks | Supported | Includes SessionStart, SubagentStart, SubagentStop, PreToolUse, PostToolUse, PreCompact, PostCompact, Stop and SessionEnd |
| Stop hook continuation | Supported, bounded | Ends after 8 consecutive continuations; the count resets when a tool is called |
| Monitors | Supported | A background process whose output reaches the session. They stop with the session and do not run with `-p` |
| Cross-session messaging | Supported on newer builds | Needs 2.1.234 or later on Windows |
| Agent teams | Experimental | Off by default, so the plugin must not depend on it |

## Not available

| Need | Consequence |
|---|---|
| Local AI work while Claude Code is closed | Work stops and resumes from saved state. Cloud scheduled tasks exist, but they use a fresh clone without local files |
| A worker limit across sessions or machines | The plugin can count only workers it can observe, and must report the rest as unknown |
| A documented token-usage format in transcripts | Token figures come from documented sources only, or are reported as unavailable |

## Windows

- Hooks should run `node script.mjs` in exec form. Exec form cannot start `.cmd` or `.bat` shims.
- Shell-form hooks use Git Bash when it is present and PowerShell otherwise.

## Not settled by the documentation

- The order in which hooks from several plugins run.
- The full input of the PreCompact and SessionEnd hooks.
- Whether every line printed by a monitor starts a model turn.

## Sources

[Plugin manifest](https://code.claude.com/docs/en/plugins/manifest-reference.md) ·
[Plugin components](https://code.claude.com/docs/en/plugins/components.md) ·
[Plugin CLI](https://code.claude.com/docs/en/plugins/cli-reference.md) ·
[Skills](https://code.claude.com/docs/en/skills.md) ·
[Subagents](https://code.claude.com/docs/en/sub-agents.md) ·
[Hooks](https://code.claude.com/docs/en/hooks.md) ·
[Worktrees](https://code.claude.com/docs/en/worktrees.md) ·
[Scheduled tasks](https://code.claude.com/docs/en/scheduled-tasks.md) ·
[Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging.md) ·
[Agent teams](https://code.claude.com/docs/en/agent-teams.md) ·
[Changelog](https://code.claude.com/docs/en/changelog.md)
