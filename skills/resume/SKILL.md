---
name: resume
description: "Continue DevPilot work after a pause, a stop, a restart or in a new session. Use for /devpilot:resume."
argument-hint: "[takeover]"
---

# Resume

1. Run `devpilot resume`. If the user wrote "takeover" (`$ARGUMENTS`), run `devpilot resume --takeover`.
2. If another session still coordinates the project, say so. Take over only if the user asks for it: two sessions must not coordinate at once.
3. Read the state it prints. It is the truth about what is done. Do not repeat finished work.

## Keep the work going

1. Run `devpilot next` with Bash.
2. Start every agent it lists: all in one message, in the background, with exactly the agent type, model and prompt shown. When an agent has a `model:` line, pass that value as the Agent tool's `model` parameter (a "why this model" line only explains it). It is a request to Claude Code, not a record of the model that ran. The prompt contains a ticket that works once.
3. If it says to start the runner, run `devpilot run` with Bash and `run_in_background: true`. Start the agents first.
4. Show the user anything it says they have to answer, with how to answer. Then go on with other work.
5. When an agent or the runner finishes, run `devpilot next` again. Nobody has to say "continue".
6. When it says there is nothing to start, end the turn with one or two sentences about the state. You are woken by the next result.

Rules:

- The engine decides what starts, what counts as reviewed or tested, and when something is committed or delivered. Do not do these by hand.
- Do not write code for planned tasks yourself, and do not review work in this conversation. Agents do both, separately.
- Never answer an approval or a decision for the user. Only their own message counts.
- If a command or an agent is refused, do not try to get around it. Record it: `devpilot blocker add "<what>" --item <task> --evidence "<message>"`. Other tasks go on.
- If another plugin or hook stops one kind of operation, record that: `devpilot restrict <agents|edits|commits|push|pull-requests> --evidence "<message>"`. When it works again: `devpilot restrict clear <R-n> --evidence "<what shows it>"`. A restriction the user set is never cleared by you: only the user releases it, by typing the approval that `devpilot restrict release <R-n> --reason "<why>"` asks for.
