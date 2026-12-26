# Getting started

## A new project

1. Open an empty folder in Claude Code.
2. Type `/devpilot:start` followed by what you want to build. A few sentences are enough. Say who uses it and what matters most.
3. Planning agents write the requirements, technology choice, architecture and plan in `.devpilot/docs`. A separate agent checks each step.
4. You see one list of questions, if there are any, and one approval for the scope and rules. Read it, then type `approve` with its ID. To give your own answer to a question, add it: `approve A-2 use PostgreSQL`.
5. Building starts. You can do something else.

## An existing project

Open the project's top folder and type `/devpilot:start` with the goal. The code must be committed at least once, so that changes can be told apart from what was there. The existing code is studied first. Nothing is rebuilt that already works.

If you have requirement documents or team rules, import them:

```text
/devpilot:import docs/requirements.md
/devpilot:import CONTRIBUTING.md --instructions
```

Every statement gets an ID, and the plan must cover each requirement or say why not. When a document changes later, planning runs again for what is affected.

## While it works

| You want to | Do this |
|---|---|
| See progress | `/devpilot:status` or `/devpilot:board` |
| Know what waits for you | `/devpilot:decisions` and `/devpilot:blockers` |
| Put a task first | Say so, or run `devpilot urgent T7` |
| Give a hint for a task | Say so, or run `devpilot guide T7 "..."` |
| Pause, stop, continue | `/devpilot:pause`, `/devpilot:stop`, `/devpilot:resume` |
| Change the plan | `/devpilot:plan` followed by the change |

A blocker stops only the task it belongs to and tasks that need it. Everything else goes on.

## When it is finished

`/devpilot:report` writes what was built, how it was checked and what is still open. The commits are on your branch. Nothing was pushed unless you turned pull requests on.

## See it work first

From the plugin folder, `node examples/demo/run-demo.mjs` runs six short demonstrations in temporary made-up projects, in a few minutes and without tokens. The engine, Git, tests and saved state are real. The agents are scripted and the pull request service is simulated, so they show how the work is organised, not what a model would write.

- A: a new project from an idea, with one approval, a seeded defect, its fix and the review that checks the fix.
- B: an existing project, two tasks built at the same time, and only the affected checks run.
- C: a skill made from repeated work, reviewed, used and kept for the next session.
- D: pull request 1 stays the same while work goes on, waits for a person's approval and merge, then pull request 2 follows.
- E: a lost session is recovered, a conflict is solved, and the four operating modes next to other plugins.
- F: a real blocker, a recommended decision that releases the task, pause and resume, status, the dashboard and the final report.

Run single ones with their letters, for example `node examples/demo/run-demo.mjs D F`.
