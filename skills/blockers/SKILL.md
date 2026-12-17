---
name: blockers
description: "Show what blocks work in a DevPilot Flow project and resolve it. Use for /devpilot:blockers."
---

# Blockers

1. Run `devpilot blockers`.
2. For each one, look at its evidence yourself (`devpilot show <task>`, the evidence log, the code). Explain the cause in one or two sentences and recommend one way forward. For a hard technical one, start the agent `devpilot:blocker-analyst` with the blocker's ID.
3. What you can clear within the approved scope, clear: correct it, then `devpilot blocker resolve <ID> "<what was done>" --evidence "<proof>"`. Your text goes to the next agent as guidance.
4. Leave to the user: scope, money, security approvals, access and outside systems. Ask with a recommendation.
5. Run `devpilot next`.
