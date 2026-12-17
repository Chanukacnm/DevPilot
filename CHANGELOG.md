# Changes

## 0.1.0

First version: planning from an idea or existing code, one approval, parallel agents in separate working copies, five-cycle reviews, change-aware tests, verified commits, pull requests for GitHub and Azure DevOps, continuation without prompts, recovery, own skills and agents, team coordination and a local dashboard.

## Unreleased

Corrections from the first independent review:

- Tests: file names put together from parts, templates and patterns, runner settings, setup files, nested lock files and the project's own packages now count. Imports in strings do not. A result for content that changed during the run is discarded. Names such as `[id]` run the right file with `node --test`. Checks that ran nothing are not counted as passed. A process left behind no longer holds the run.
- Commits: exactly the reviewed content, also after commit hooks, with many files and when a file becomes a folder. Ignored files the change needs become findings. With the shared strategy, your uncommitted changes are kept out.
- Delivery: returned work holds back what depends on it, commits from before the start are asked about, tags are never pushed, an extended pull request is checked first, and the safety scans see every added line.
- State: a lock held by a running process is never taken away; a shortened journal stops changes; `doctor --restore-snapshot`.
- Approvals: scheduled prompts and messages from other sessions cannot approve; in VS Code only the typed part counts.
- Notices on the desktop and in chat, project profiles, a prototype step, and generated scripts in a restricted process.
