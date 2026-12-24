# Decision: a wider knowledge model, kept current, and used by the engine

Status: accepted. The features it describes are experimental (see [Knowledge and the dependency graph](../dependency-graph.md)).

## Context

The knowledge model recorded the structure, stack, design and tests of a project, but only when `devpilot knowledge refresh` was run, and only test selection and review read the dependency graph. Planning did not know what kind of project it worked on, two tasks that build the same entity could run at the same time, task packets carried no project context, and a changed requirement was only noted, not assessed.

## Decision

1. **New fact kinds.** The knowledge schema accepts seven more kinds: `project`, `auth`, `logic`, `libraries`, `deployment`, `debt` and `standards`. Each fact keeps its evidence files and their SHA-256 like the others, so it goes stale the same way. Counts of debt come only from comments in the code or from report files a tool wrote.
2. **Project classification.** Set-up records a classification in the detected project data (`meta.detected.classification`): new or existing, the kinds with their evidence, frameworks, database, authentication and CI. The knowledge model keeps it current as the `project:classification` fact.
3. **Automatic refresh.** The session-start hook refreshes the model with a one-second budget (not after a compaction), and the engine refreshes before the discovery, stack, architecture, data-model and plan stages. A refresh that would pass its budget leaves the rest for later and keeps the earlier facts as stale. A refresh already running is not waited for. It never throws. The outcome is written to `.devpilot/knowledge/auto.json` and, unless it was a refresh that changed nothing, to the state (`meta.knowledge`) and the journal as `knowledge.refreshed`.
4. **Scheduling.** Tasks whose files overlap, or that build the same design element, do not run at the same time. A waiting task carries `waitingOn` (`with`, `why`, optional `element`, `since`), and the journal gets `task.waits` when the reason changes.
5. **Wider when unsure.** When the graph cannot map a change or cannot be built, review is expanded and every check is selected for testing.
6. **Context packages.** Every task packet carries six mandatory rules and a project context of at most 12 KB. The worker record gets a `context` summary (bytes, whether it was cut, its sections, the knowledge version and the summaries reused, made and invalidated). File summaries are cached in `.devpilot/knowledge/summaries.json`, at most 1,000 entries, keyed by file with the SHA-256 they were made from.
7. **Requirement changes.** `devpilot impact` keeps its arguments. When every argument is a requirement (a graph requirement node, or a registry entry of type requirement, acceptance or constraint), it shows the requirement-change assessment instead of the graph impact, and records it in the journal as `requirements.impact`. `--json` prints the assessment with `recorded`. A requirement change found during the work stores the same assessment, shortened, at `meta.requirementChanges.assessment` and journals it.

## Consequences

- Session start does up to a second more work when the model is stale; it does not wait for another refresh.
- Some tasks that ran together before now run one after the other. The reason is visible on the task and in the journal.
- Task packets are longer, within a fixed limit.
- Every list stored by these features is capped (200 entries in an assessment, 1,000 cached summaries, 10 top files per module for debt) and passes through redaction.

## Compatibility

- **Schema.** A model written with a new kind fails the schema check of an older DevPilot, which treats it as damaged and builds it again. An older model is read as it is; the new kinds appear at its next refresh.
- **State.** `meta.knowledge`, `meta.detected.classification`, `meta.requirementChanges.assessment`, `items.<id>.waitingOn` and the worker `context` are new, optional fields. Older state without them works unchanged; an older DevPilot ignores them.
- **Journal.** `knowledge.refreshed`, `task.waits` and `requirements.impact` are new event types. Readers that do not know them show them as plain events.
- **Command line.** `devpilot impact` with design IDs or file paths answers as before, including `--json`. Only requirement IDs get the new answer.
- **Hook.** The session-start hook adds the refresh after the briefing; the briefing and its output are unchanged.
- **Files.** `.devpilot/knowledge/auto.json` and `.devpilot/knowledge/summaries.json` are new, small and rebuilt if missing or damaged.
