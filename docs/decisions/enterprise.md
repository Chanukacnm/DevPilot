# Decisions: approval roles, policy breadth, configuration versions, templates, extensions and team sharing

Short records of the shared contracts these features change. Each says what was decided, what follows from it and what stays compatible.

## 1. Approval roles and separation of duties in the policy

**Context.** An approval had one approver: whoever typed the answer. Teams need some decisions approved by a role (release, security, architecture…), by different people, and never by the person who asked for them.

**Decision.** The policy gets `approvals.roles` (the roles each kind of decision needs), `approvals.people` (who holds each role, by local Git identity or `team.developer` name) and `approvals.separationOfDuties`. `resolveApproval` records a typed answer as a signature bound to the request's binding, and approves the request once every role (and `deployment.requiredApprovals` different people) has signed. Approval records get the optional fields `signatures`, `requestedBy` and `authors`. `requestApproval` takes an optional `authors`. A new journal event, `approval.signed`, records each signature.

**Consequences.** A request with roles can stay open after a typed answer; the answer then says what it still needs. A role nobody holds is a policy violation. Identity is the local Git identity, which is not authentication; the documents say so.

**Compatibility.** Without roles and without separation of duties nothing changes: no new fields are written, and every existing approval path behaves as before. Typed-only decisions stay typed-only. Merging keeps the rule that a project can only make the organization policy stricter: roles are added up, people are what both policies allow.

## 2. More policy kinds

**Context.** The policy had no rules for coding standards, architecture boundaries, branch and commit names, deployments, test data or agent tools.

**Decision.** New fields in `schemas/policy.schema.json`, all optional and still format version 1: `standards.tools`, `architecture.forbiddenImports`, `naming.branch` and `naming.commit`, `deployment.environments`, `deployment.requiredApprovals` and `deployment.roles`, `data.fixtureNames` and `data.fixturePaths`, `agents.tools.<worker>`. Each has a merge rule that cannot weaken the organization's value. Repository rules (boundaries, fixture names, naming) are checked by `devpilot policy check` and the delivery gate; the environment by `devpilot readiness authorize --environment`; agent tools when a worker is reserved, by the existing tool check of the hooks, and in its packet. The `union` merge rule now compares items by content, so rules written as objects merge correctly.

**Consequences.** Workers get the new optional fields `policyTools`. Deployment approval requests may carry an `environment`, which is part of their binding only when given.

**Compatibility.** A policy without the new fields behaves exactly as before. An older DevPilot refuses a policy file that uses them, as unreadable, which holds delivery rather than ignoring a rule.

## 3. Configuration format version 2 and migration

**Context.** The configuration had `schema: 1` and no way to move between formats.

**Decision.** `schema` is now 2. `src/lib/migrate.mjs` holds one migrator per version step; reading migrates in memory, and `devpilot config migrate [--write]` shows or saves the result, recorded as `config.migrated` in the journal. Version 1 files are valid version 2 files, so the 1 → 2 step changes only the number; the number keeps an older DevPilot from reading settings it does not know. A newer format is refused with a clear message. New projects are written as version 2.

**Consequences.** `team.share` is a new setting. Defaults stay the safe values.

**Compatibility.** Every version 1 file keeps working without being changed. The scope approval fingerprint does not include the format version, so no approval goes out of date.

## 4. Workflow templates

**Context.** Workflows were fixed in code, without a version or a schema.

**Decision.** `schemas/workflow-template.schema.json` (version 1) describes a template. The built-in templates are derived from the fixed workflows and applying one equals `devpilot mode set`. A project's templates in `.devpilot/templates` extend a built-in workflow, are validated against the schema, their own consistency and the policy, and are applied through the ordinary settings (`devpilot template apply`), recorded in `meta.template` and the journal.

**Consequences.** One engine runs every template; a template has no field for anything only the user authorizes.

**Compatibility.** The fixed workflows and `devpilot mode` are unchanged.

## 5. Extension interfaces

**Context.** There was no way to add a local tool under DevPilot's rules.

**Decision.** `schemas/extension.schema.json` (manifest version 1) and `src/lib/extensions.mjs`. Extensions live in `.devpilot/extensions/<id>`. A new approval kind, `extension`, is typed-only and bound to the hash of the manifest and every file of the extension. State is kept in `meta.extensions` (bounded runs). Journal events: `extension.enabled`, `extension.disabled`, `extension.removed`, `extension.ran`, `extension.violation`. Delivery still uses the built-in providers.

**Consequences.** Network access and reading cannot be prevented for a local program; docs/extensions.md says so.

**Compatibility.** Projects without the folder are unaffected.

## 6. Team sharing of blockers, approvals and delivery

**Context.** Team coordination shared only claims, worker counts, workstreams and handoffs.

**Decision.** With `team.share`, a developer's member file on the coordination branch also holds open blockers, approvals (with signatures named by developer name only) and pull requests, written by the same compare-and-swap. Readers keep `meta.team.shared`. A shared signature counts on another machine only for a request of the same kind and binding, after the role and separation of duties are checked there, and never completes a request without an answer typed there.

**Consequences.** Titles are redacted, lists are bounded to 50 entries per kind, and no e-mail address is shared.

**Compatibility.** Without `team.share` the member file is exactly as before. Older DevPilot versions ignore the new fields of member files.
