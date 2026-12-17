---
name: delivery
description: "Show or manage the pull requests of a DevPilot Flow project. Use for /devpilot:delivery or questions about its pull requests."
---

# Delivery

Request: $ARGUMENTS

- State: `devpilot delivery`. Access and branch rules: `devpilot delivery check`.
- After a corrected problem or to send a closed request again: `devpilot delivery retry [route]`.
- Reviewers asked for changes: add a task for them (`devpilot plan apply`). When it is verified: `devpilot delivery amend <PR key> <task IDs>`. The user approves that the open request is extended.

People approve and merge. Never approve, merge, force-push or edit a pull request yourself. Tokens come from environment variables. Never ask the user to paste one into the chat.
