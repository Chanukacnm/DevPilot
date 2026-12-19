# Decision: cross-layer contract checks

## Context

`devpilot contract` compared only the routes the code serves with the approved OpenAPI document. Nothing compared the approved `models.json` with the database schema or the types in the code, nothing compared the code's own API calls with the contract, a breaking change between two approved API versions needed no approval of its own, and a full-stack feature only had to name its layers.

## Decision

- **New approval type `breaking-api-change`.** It is added to `TYPED_ONLY` in `src/lib/approvals.mjs`, so only a typed `approve A-n` answers it. Its binding is the SHA-256 of both OpenAPI documents (`breakingBinding(from, to)` in `src/lib/api-changes.mjs`), and `items.from` and `items.to` carry the hashes, sources and version numbers. An approval counts only when its evidence source is a typed message and both hashes match.
- **Delivery gate.** `contractGate()` runs after the security gate in `src/lib/delivery.mjs` (opening a pull request, resuming one, and extending one). While the previous and the current approved API contract differ by an unapproved breaking change, or a recorded version can no longer be read, delivery is held with one blocker (marked `contractGate: true`) and the approval is asked for. The blocker is resolved when the gate passes.
- **Readiness.** `release-prepared` is not reached while that gate would hold. `locally-implemented` is not reached while a feature names a layer no task builds.
- **CLI.** `devpilot contract [routes|calls|models|breaking|features] [--against file] [--ask]`. No word runs every part. Exit codes stay: 1 for drift, 3 for not checked, with drift winning. `devpilot contract routes` is the earlier behaviour. `--json` without a word keeps the route fields at the top level and adds `calls`, `models`, `breaking` and `features`.
- **Plan schema.** `layers` accepts `service` as well, and a task may name the layer it builds in `layer`. `checkPlan` warns about a feature that names a layer no task builds; such a feature is never implemented. It is a warning rather than an error so that plans accepted before keep loading and a missing layer stays visible instead of blocking the whole plan.
- **No new store collection.** Approvals and blockers use the existing collections. Comparison results are not stored; a small in-memory cache keeps at most 20 comparisons.

## Consequences

- A project with two approved API versions that differ by a breaking change has its delivery held until the user types the approval. Projects with one approved version, or none, are not affected.
- A plan with a feature whose layers are not all covered by tasks is accepted with a warning, and the feature stays incomplete. Tasks are mapped to layers from their own `layer`, else from their role and the design IDs they name, so plans that name design IDs usually need no change.
- `devpilot contract` with no word can now exit 1 or 3 for reasons other than routes. CI jobs that want the earlier check only should call `devpilot contract routes`.

## Compatibility

Existing approvals, plans and states load unchanged. Older versions of DevPilot do not know the new approval type and do not hold delivery for it. The plan schema change is additive.
