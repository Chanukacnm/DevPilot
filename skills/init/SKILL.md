---
name: init
description: "Set up DevPilot Flow in the current project without starting any work. Use for /devpilot:init."
---

# Set up

1. Run `devpilot init` in the repository's top folder, with `--name` and `--requirements <file>` if the user named them: $ARGUMENTS
2. Show what was found: project type, technologies, checks and possible requirement documents.
3. Ask which documents are requirements if that is unclear. Import them with `devpilot import <file>`.
4. Point out settings that matter: pull requests are off until the user turns them on (`devpilot config set delivery.provider ...`, `delivery.routes`, `delivery.authorized`), and checks must exist for a task to be verified.
5. Do not start work. /devpilot:start or /devpilot:execute does that.
