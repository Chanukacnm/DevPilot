---
name: capabilities
description: "Show and manage the skills, agents and scripts that DevPilot Flow has made for this project. Use for /devpilot:capabilities."
---

# Own skills and agents

Request: $ARGUMENTS

- List with use and success: `devpilot capabilities`. Details: `devpilot show <C-ID>`.
- Go back to an earlier version: `devpilot capability rollback <C-ID> <version>`. Stop using one: `devpilot capability off <C-ID>`.
- Copy one for other projects: `devpilot capability export <C-ID> <folder>`. It is refused while the content names this project or its people.

They are made when the same procedure occurs twice or an agent shows that open tasks need one. Each passes the same reviews and tests as product code before it is used.
