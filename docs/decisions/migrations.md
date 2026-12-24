# Decision: migration governance and development environment preparation

## Context

Rules against destructive or production database changes lived only in agent prompts. The engine did not find migration files, did not recognise destructive operations, and did not hold delivery for them. There was also no help to set up a local development environment.

## Decision

- A new module, `src/lib/migrations.mjs`, finds migration files of common tools, reads each statement for destructive operations, reports the way back that exists, and records checks.
- A new approval kind, `migration`, is answered only by the user's typed `approve A-n` (it is in `TYPED_ONLY`). A request is bound to the content hash of one file, or, for a run outside development, to the command, environment and file hashes; that run approval is used once.
- A new store collection, `migrations`, holds one record per changed migration file (bounded to 500 records, 40 operations and 20 history entries each). Verification runs are kept in `meta.migrationRuns` (the last 20).
- A new configuration section, `migrations` (`verifyCommand`, `environment`, `paths`, `baseBranch`, `timeoutSeconds`). It is not part of the policy fingerprint.
- Delivery calls a migration gate right after the security gate, at the same three places: a resumed pull request, a new one, and an extended one. It reads the delivered commits from Git and holds delivery with one blocker (`migrationGate: true`) while an approval is missing or, when `verifyCommand` is set, a passing run with the current content is missing.
- New commands: `devpilot migrations [show|check|authorize|verify]` and `devpilot env [--write]` (`src/lib/devenv.mjs`).

## Consequences

- A project whose branch adds a destructive migration, or edits one that exists on the base branch, cannot deliver until the user types the approval. This is stricter than before; no existing gate changed.
- Setting `verifyCommand` makes a passing run a delivery requirement for changed migrations.
- The reading is heuristic. It errs towards counting an operation as destructive, so a false alarm costs an approval, not data.

## Compatibility

- States from earlier versions get the empty `migrations` collection when loaded, as for any new collection.
- Configurations without a `migrations` section get its defaults, which change nothing for projects without migration files.
- Scope approvals stay valid: the new settings are not in the policy fingerprint.
