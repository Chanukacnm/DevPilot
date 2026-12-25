---
name: decisions
description: "Show open questions and approvals in a DevPilot project, with recommendations. Use for /devpilot:decisions."
---

# Decisions

1. Run `devpilot approvals` and `devpilot decisions`.
2. Present them together, most important first: the question, your recommendation, what each option leads to, the risks, who may decide and what depends on it. When someone other than the user must decide, say so: the user answers only if they speak for them. Name each decision by its A-n, the ID it is answered with; an earlier D-n is only an alias. Leave superseded decisions out unless asked.
3. The user answers by typing `approve A-1`, `reject A-1`, or `approve A-1 <own answer>`. Several at once: `approve A-1, A-2`. You can also use a question dialog. Put the approval ID in the question text and use "Approve" and "Reject" as options. Never fill in an answer yourself.
4. To change an answer that was given, run `devpilot decision add --supersedes A-n --recommended "<new answer>"`. The user answers the new question the same way; the old answer holds until then.
5. Then run `devpilot next`.
