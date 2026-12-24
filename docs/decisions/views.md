# Decision: more read-only answers of the status service for the sidebar and the dashboard

## Context

The VS Code sidebar and the dashboard showed the overview and the design only. Security findings, team coordination, policies, the audit trail, the dependency graph and the latest test results were available from the command line, but not in either view. Mermaid diagrams were shown as source text, and the version change summaries and design-review findings were not shown at all.

## Decision

- The status service (`src/dashboard/server.mjs`) answers a new read-only `GET /api/views`, built by `src/dashboard/views.mjs`: `typedOnly` (the approval kinds that only a typed answer gives), `security`, `team` (null when team coordination is off), `policies`, `audit`, `graph` (the summary of the cached graph, without its nodes and edges) and `tests` (the latest result of each check). Each part is bounded, clipped and redacted, and a part that fails is `{ error }` without failing the others.
- `GET /artifact/<id>/<version>/<file>.mmd?view=svg` answers the drawing of that hash-checked file by the built-in renderer (`src/lib/diagram.mjs`) as `image/svg+xml`, or `text/plain` with the reason and the source when it cannot be drawn. It carries the same sandbox policy as every artifact. Without the query, and for any other file, nothing changes.
- `/api/design` adds, for each version, `changes` (files and JSON IDs added, removed or changed since the version before; null for the first) and, for each artifact, `review` (the latest round of its gate's design review). Neither holds file contents or hashes.
- The extension reads `/api/views` on each overview and shows eight new views. Its one new command, `devpilot.showImpact`, asks for an ID or path and runs `devpilot impact`. It changes no code or plan; for a requirement ID it records the impact assessment in the journal, and it may refresh the project knowledge first.

## Consequences

- No new store collection, configuration key, approval kind or command-line command. Nothing here writes state: the audit check reads the journal, and is repeated only when the journal changed.
- An older status service without `/api/views` leaves the new views saying they are reading; the other views work as before.
- The renderer draws a subset of Mermaid in a simple layout. Anything outside it is shown as source, with the reason.

## Compatibility

Additive only. Existing answers keep every field; new fields are added beside them.
