---
name: decisions
description: "Show open questions and approvals in a DevPilot Flow project, with recommendations. Use for /devpilot:decisions."
---

# Decisions

1. Run `devpilot approvals` and `devpilot decisions`.
2. Present them together, most important first: the question, your recommendation, what each option leads to, the risks, who may decide and what depends on it. When someone other than the user must decide, say so: the user answers only if they speak for them.
3. The user answers by typing `approve A-1`, `reject A-1`, or `approve A-1 <own answer>`. Several at once: `approve A-1, A-2`. You can also use a question dialog. Put the approval ID in the question text and use "Approve" and "Reject" as options. Never fill in an answer yourself.
4. Then run `devpilot next`.
