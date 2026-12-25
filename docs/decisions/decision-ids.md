# Decision: one decision model, one decision ID, and a contradiction check before planning

Status: accepted. Covered by automated tests (`tests/r1-decisions.test.mjs`); not yet seen in a real session.

## Context

A question for the user was numbered twice. The decision counter gave it D-n, and the approval request that asks it gave it A-n from a separate counter. Agents saw D-n (stage packets, task guidance, `DECISIONS.md`), people saw and typed A-n (`approve A-n`, the dashboard, VS Code), and the two numbers differ as soon as any other approval exists. D-n is also the ID of DTOs in the data model.

`DECISIONS.md` was a flat table of every decision with no state beyond pending, approved or rejected, no record of who decided, and an assumptions list that only grew: an assumption of an earlier requirements run stayed next to the revised document that contradicts it. Nothing compared the decisions with the requirements they were made about.

## Decision

1. **One shown ID.** A decision is shown and answered by its approval ID, A-n, in every interface: `devpilot decisions` (text and `--json`), `/api/overview` (`decisions[].id`), the dashboard's Decisions card, the VS Code Approvals view, `DECISIONS.md`, stage packets and task guidance. A gate in a plan may name a decision by A-n.
2. **The old ID stays an alias.** The record keeps its key in the state (D-n, or an ID an agent gave). It is shown beside the A-n as the "earlier ID" (`alias` and `aliases` in the API), because versions up to 0.2.3 showed it. An open question asked again in other words gets a new approval; the approvals it had before are aliases too. Every lookup (`findDecision`) accepts any of these IDs.
3. **States.** `pending` (asked), `active` (answered), `rejected` (turned down without an answer) and `superseded`. They are worked out from the records, so no state has to be migrated.
4. **Changing a decision.** `devpilot decision add --supersedes A-n [--recommended ...]` asks the question again (its question, options, consequences and risks are used where none are given). The old answer holds until the new question is answered; then the old decision is superseded, and gates that named it count with the new answer.
5. **Provenance.** Each decision says who decided, when, and how: the approval, whether the answer was typed at the start of a prompt or chosen in a question dialog, the people who signed it where the policy needs approval roles, or, for a record of an earlier version without that evidence, that no typed approval is on record.
6. **`DECISIONS.md`** is written from this model alone, in sections Active, Waiting for an answer, Rejected and Superseded, followed by the assumptions. The same state writes the same file.
7. **Assumptions are replaced.** The assumptions shown are those of the preparation documents that are finished now. A document that is written again has none until it is finished, and then only its new ones. State written before assumptions were kept per stage shows the list it has.
8. **Contradiction check** (`decisionConflicts`, and `checkDecisions`, which turns each conflict into one blocker for the user). It finds:
   - an open or active decision that names a requirement or rule ID which its source no longer contains;
   - one that names an entry whose text changed after it was asked (the text is recorded when the question is asked; for older records, after it was answered);
   - two active decisions that answer the same question differently.

   A conflict is raised once. Only you settle it, with a typed answer: confirm or change the decision with `devpilot decision add --supersedes A-n`, and the conflict closes by itself once it is gone. `devpilot blocker resolve` refuses a decision conflict, so the coordinating session cannot settle it for you; one whose conflict went away is closed. The planner's list of decisions names the conflicts that are not settled; one whose blocker was resolved is left out. The check runs before planning and on every engine pass. It does not stop planning by itself.

## Limits of the check

It reads IDs and wording, not meaning. A decision that never names a requirement ID, a requirement that contradicts an answer in other words, and two differently worded questions about the same thing are not found. "The same question" means the same words, ignoring case, punctuation and spacing.

## Compatibility

- **State.** No schema change. `supersedes` and `basis` are new, optional fields of a decision; records of 0.2.3 and earlier load unchanged, and a decision that was never asked through an approval keeps its own ID as its shown ID.
- **API.** In `/api/overview` and `devpilot decisions --json`, `decisions[].id` is now the A-n. The key is in `alias` (and `key` in the command's output), and `state`, `aliases`, `supersedes`, `supersededBy` and `provenance` are new.
- **Documents.** `DECISIONS.md` is output only and is written again in the new layout. Its old table is not read.
