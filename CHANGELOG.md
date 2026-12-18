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

Corrections from the second independent review:

- Tests: commands in strings, folder names kept in constants and runner settings in JSON, YAML and `package.json` count. A Python package of the same name as a project module no longer makes everything uncertain. Without pull requests every check runs once on the committed branch. Runs in the shared folder are not reused for delivery.
- Commits: in the shared folder a file joins a task only when its agent names it. New files the change imports but leaves out become findings. A commit by you counts for a task only when it is exactly the reviewed change.
- Delivery: an extension of a pull request that stopped after its push goes on with the commits already pushed.
- Agents: an agent whose start was not reported is matched at its first step; when the hook fails, an agent of the plugin waits. A cleared conversation in the same process keeps its agents.
- Approvals: the scope is approved by typing only. More spellings of hook calls and state changes are refused, and the documents say what this check cannot stop.
- Secrets: personal access tokens kept under a name with PAT or TOKEN are found.
- State saved by an earlier version is taken over once when Git does not carry it; `doctor` reports state from another copy.
- Generated scripts do not run while the project holds a link that leads outside it.

Requirements completed after the second review:

- Tests: a change in a sensitive area (`review.expandOn`: authentication, permissions, cryptography, schemas, migrations, contracts, shared code) runs every check. Results carry a state: passed, failed, skipped, not run, reused, invalidated or to be run again.
- Instructions: each source has a level of authority. When statements of different levels contradict each other, the higher one applies without a question; between equals you decide.
- Findings: you can accept the remaining risk of a review finding with `devpilot finding accept` and your typed approval. Failing checks and unmet criteria cannot be accepted.
- Activation reports its phase: waiting for a reload, a plugin that could not be turned off, or one your organization keeps on.
- Status marks pull requests of the simulated provider as simulated.

Corrections from the third and fourth independent reviews:

- Shared folder: a file the task's agent edited but did not name becomes a finding; a file it did not edit is left out and you are told; your drafts are copied before any agent is asked to undo a change. Untracked files of yours or of other tasks no longer stop a task.
- Tests: Jest `<rootDir>`, YAML lists, `npm run` scripts and Python command strings count. A new failure in a test file that already failed before the work is reported, not hidden.
- Saved state: shell paths are followed through `..`, `cd` and patterns. A plugin agent whose step cannot be checked changes nothing while DevPilot Flow is on. State without the ID of this copy is never taken over; an earlier pre-release state has to be set up again. An unreadable journal entry names `devpilot doctor --restore-snapshot`.
- Agents: a ticket whose launch failed is not given to another agent, and a shell command that names another working copy does not move an agent.
- Generated scripts: links are checked from the folder the script runs in, working copies included; only the plugin's own links to installed folders may lead out. Comments count, except lines that start with `//`.
- Secrets: real values that begin with words such as "test" are found, and so are `Bearer` headers, values with `-`, `+` or `/`, XML elements and `?=`. Made-up values with plain runs of characters are not.
- Delivery and commits: with Git busy, `next` leaves commits to the background process instead of waiting or reporting a stall. A commit of yours that is exactly a task is delivered and its working copy removed.
- Instructions: only the real managed folder speaks for the organization, and a removed rule no longer overrides anything.
- Accepted risks are named in later reviews and not raised again; an acceptance that could not be applied is reported.
- Files the change needs but its commit lacks: one the agent made is a finding, one of yours is a question (the task goes on once you commit it), and one of another task makes the task wait for that commit.
- Python: the configured `pythonpath` and folders with `manage.py` are followed; a module such as `proj/celery.py` no longer makes `import celery` uncertain.
- Runner settings: `<rootDir>` in `jest.config.js`, YAML comments and lists over several lines count. "npm test" in a comment runs nothing.
- Sensitive areas are narrower by default (`AuthorCard.jsx` is not authentication), and tests and documents do not count.
