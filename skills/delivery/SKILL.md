---
name: delivery
description: "Show or manage the pull requests of a DevPilot project. Use for /devpilot:delivery or questions about its pull requests."
---

# Delivery

Request: $ARGUMENTS

- State: `devpilot delivery`. Access and branch rules: `devpilot delivery check`.
- After a corrected problem or to send a closed request again: `devpilot delivery retry [route]`.
- Automatic delivery: `devpilot delivery setup [--target <branch>] [--remote <name>]`. The user types the approval once, for the repository, remote, checked-out branch and target. After it, verified work is added to the open request by itself and the user is told when it is ready to review and merge.
- Reviewers asked for changes: add a task for them (`devpilot plan apply`). When it is verified: `devpilot delivery amend <PR key> <task IDs>`. The user approves that the open request is extended. After the setup this happens by itself.

People approve and merge. Never approve, merge, force-push or edit a pull request yourself. Tokens come from environment variables. Never ask the user to paste one into the chat.
