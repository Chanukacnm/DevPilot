---
name: blockers
description: "Show what blocks work in a DevPilot project and resolve it. Use for /devpilot:blockers."
---

# Blockers

1. Run `devpilot blockers`. A blocker marked STALE has not moved for a while. Look at it first.
2. For each one, look at its evidence yourself (`devpilot show <task>`, the evidence log, the code). Explain the cause in one or two sentences and recommend one way forward. For a hard technical one, start the agent `devpilot:blocker-analyst` with the blocker's ID.
   Record what you found with `devpilot blocker analyse <ID> --risk "<risk>" --owner <user|coordinator|agent:role|external:who> --recommended "<way forward>"`. This records the analysis only and changes nothing else.
3. What you can clear within the approved scope, clear: correct it, then `devpilot blocker resolve <ID> "<what was done>" --evidence "<proof>"`. Your text goes to the next agent as guidance.
   A task that waits for files another task holds (the holder is on hold, blocked or the two wait for each other) can get them with `devpilot files reassign <file>... --from <holder> --to <task> --reason "<why>"`, only while the holder has no running agent. The moved changes are then reviewed and tested as part of the receiving task. Recommend it; do it only when the user agrees or the plan clearly gives the files to that task.
   A blocker that says the checked-out branch does not hold the work's commits names what works there. When it recommends `devpilot branch adopt`, run it: it only asks, and the work continues on that branch only after the user types the approval. Never switch branches yourself.
4. Leave to the user: scope, money, security approvals, access and outside systems. Ask with a recommendation. Never ask for a password, token or key in the chat: say which setting or secret store needs it, and who can provide it.
5. Run `devpilot next`.
