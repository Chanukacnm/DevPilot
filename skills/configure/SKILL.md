---
name: configure
description: "Change DevPilot settings: workers, reviews, tests, pull requests, team. Use for /devpilot:configure."
argument-hint: "[setting] [value]"
---

# Configure

Request: $ARGUMENTS

`devpilot config` shows the project's own settings, `devpilot config --effective` all of them, `devpilot config set <name> <value>` changes one. Values can be JSON.

Common ones: `concurrency.maxWorkers`, `concurrency.reviewers`, `review.minReviews` (independent reviews each task needs at least; 1 by default), `review.maxRounds` (rounds before a task with findings is escalated), `tests.units`, `tests.discover`, `delivery.provider` (github, azure-devops, simulated, none), `delivery.routes`, `delivery.authorized`, `workspace.strategy` (shared by default; worktree only after the typed approval asked by `devpilot branch allow-worktrees`), `branch.protected`, `team.enabled`, `capabilities.enabled`.

Changing a policy the user approved makes a new approval necessary. Turn on delivery or team coordination only when the user asked for it.
