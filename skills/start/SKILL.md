---
name: start
description: "Start a project from an idea, requirements or existing code, and carry it through to verified and delivered changes. Use when the user wants to build something with DevPilot or types /devpilot:start."
argument-hint: "[what to build]"
---

# Start

The user's goal: $ARGUMENTS

1. If the project is not set up (`devpilot status` says so), set it up:
   - Write the goal in the user's own words to a temporary file outside the project and run `devpilot init --idea-file <file> --name "<short name>"`. If the goal names requirement documents, add `--requirements <file>` for each.
   - If the project has code and the goal is small (about three tasks or fewer), add `--compact`. One agent then plans, instead of five.
   - For an existing project, look at what `init` found. If it lists requirement documents that clearly belong to the goal, import them with `devpilot import <file>`.
   - If there is no goal and nothing to import, ask the user once what they want to build.
2. If the project is already set up and the user gives a new goal, run `devpilot plan again --idea "<goal>"`, with `--compact` when it is small.
3. Tell the user in two or three sentences what happens now: requirements, design and plan are prepared, then one approval is needed.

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
