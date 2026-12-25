# Changes

## Unreleased

Branch, delivery target and planning-stage reviews, read only (in development; tested with Node tests, not yet seen in a real VS Code window): the Overview shows the checked-out **Branch** and the **Pull request target** as separate items, and **Stage findings** with the open review findings of the planning stages; when none is open but a review is not clean (findings carried forward, accepted risk, blocked), that review status is shown instead. The Implementation Plan shows a stage's review status beside its state when it is not clean. Approvals of the kinds `accept-stage-findings`, `isolation` (task worktrees) and `protected-branch` (a commit or push on a protected branch) are marked typed answer only.

Design Studio: a view of the stored design (requirements, screens, design system, architecture, data model, API) with versions and approvals, shown only in projects that design first, and a sandboxed preview panel per artifact with device widths, light and dark, screen and version selectors, and per screen the tasks that build it and its latest visual test. Approvals are only copied, never sent.

Eight more views, all read only and collapsed at first: Approvals (the typed-only ones marked), Implementation Plan, Testing (the latest result of each check with its failure class, flaky mark, pass on a retry, attempts and time), Dependency Graph and Impact, Security Findings (findings waiting for a re-review count and hold delivery), Team (when team coordination is on), Policies (the violations that hold delivery, as the policy check counts them) and Deployment Readiness, and "Delivery" is now called Queue and Pull Requests (same view ID). The Design Studio also shows the deployment design and marks a version built on an older one as stale. The command Show the Impact of an ID or File runs the plugin's `devpilot impact` and accepts a Windows path such as `src\app.js`.

## 0.1.0

First version: the DevPilot Activity Bar icon and sidebar (overview; needs you; agents, tasks and tests; delivery; skills and agents), the status bar item, live updates from the plugin's status service, and commands to start, set up, continue, resume and pause work, open the dashboard and settings, check the setup and install the Claude Code plugin.

The package names the repository, the issue tracker and its licence status (UNLICENSED until a licence is chosen). Tests that run inside VS Code (`scripts/itest.mjs`), a screenshot script and publishing notes (`PUBLISHING.md`) are kept beside it and are not packed.
