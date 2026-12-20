# Contracts across layers

> **Experimental.** The model, call and breaking-change checks and the feature states are covered by unit and command-line tests only, with fixture projects. None of it has been seen working on a real project or in a real Claude Code session yet. The scans read declarations written in the forms listed below; anything else is reported as not checked. [How each capability was verified](verification-status.md) will list it once there is evidence.

The approved design is the contract: `models.json` of the newest approved data model and `api/openapi.json` of the newest approved API contract. `devpilot contract` compares the code with them.

```
devpilot contract                       every part below
devpilot contract routes                the routes the code serves (see CI/CD and readiness)
devpilot contract calls                 the code's own HTTP calls
devpilot contract models                models.json against the database schema and the types
devpilot contract breaking [--against openapi.json] [--ask]
devpilot contract features              the states of each full-stack feature
```

Exit codes: **1** when any part found drift (an undefined call, a model problem, an unapproved breaking change, a feature layer without a task), otherwise **3** when a part that applies was not checked, otherwise **0**. Drift wins over "not checked". `devpilot contract routes` behaves as `devpilot contract` did before. Add `--json` for the full result.

**Without an approved API contract** (`api/openapi.json` of an approved API version), the parts that compare with it are **not checked**, and the command exits **3**, whichever of them was asked for: `devpilot contract`, `contract routes`, `contract calls`, and `contract breaking --against <file>` (the file is then not read). Not checked is never a pass, so a project without an API contract does not get 0 from these. The parts that need something else do not apply when it is missing, and then do not change the exit code: `models` without an approved `models.json`, `calls` when the contract has no operations or no call has a literal path, `breaking` without `--against` when fewer than two versions were approved.

`--against` needs a file that exists; without a value, or with a file that does not exist, the command prints its syntax and exits 2.

## The data model against the schema and the types

Each entity and DTO of `models.json` is looked for by name (`LeaveRequest` matches `leave_requests`, `LeaveRequests` and `leaveRequest`), and each of its fields by name (`startDate` matches `start_date`; a field with `references` also matches `ownerId` or a relation field `owner`).

| Read from | Forms |
|---|---|
| Database | Prisma `model` blocks; `CREATE TABLE`, `ALTER TABLE … ADD / DROP / RENAME / ALTER … TYPE` and `DROP TABLE` in `.sql` files, applied in file-name order so the newest migration wins; TypeORM `@Entity` classes; Sequelize `define(...)` and `Model.init(...)`; SQLAlchemy and SQLModel table classes; Django `models.Model` |
| Types | TypeScript `interface` and object `type`; Python dataclasses and Pydantic models |

Reported:

- **missing entity**: an entity with no definition in a kind of database schema the project has (for example Prisma models but no `User` model);
- **missing field**: a field of `models.json` that a matching declaration does not have;
- **type mismatch**: types of different families (text, UUID, integer, decimal, boolean, date and time, JSON, binary), or a list against a single value. `number` in TypeScript fits integers and decimals; an enum fits text; a date written as a string in a type is not a mismatch, because JSON carries dates as strings. Types it does not know are not compared;
- **optional mismatch** (low): a required field that the database allows to be empty;
- **duplicate** or **conflicting** definitions: one model defined more than once in the same kind of declaration, the same or with different fields. A TypeScript type and a Python model of one DTO are the two sides of the API and are not a duplicate.

Without an approved `models.json` the check does not apply. Without a database schema in a form it reads, the database is **not checked** and the command exits 3 unless another part drifted. Mongoose schemas and Drizzle tables are found and named as not checked. Comments are left out before reading, so an apostrophe or a bracket in a comment changes nothing. The reading of each file is bounded to a few times its length: a file with unclosed or deeply nested blocks beyond that is named as partly not read. Only declarations with the name of an entity or DTO are compared, and a model built at run time is not seen.

## The code's own API calls

`fetch`, `axios` (methods, `axios(url, config)` and `axios({ url, method })`), `ky`, Angular's `HttpClient` and client instances with usual names (`api`, `client`, `http`, `httpClient`, `apiClient`, `instance` and a few more) are read when their path is a literal or a template. `${…}` parts and `'/leave/' + id` become path parameters. A `baseURL` or `prefixUrl` set in the code is put in front of a call or left out of it, and so is a prefix the server mounts (`app.use('/api', router)`).

- A call to a path or method the contract does not have is drift (high).
- An operation no call was found for is listed as information. Another consumer may use it.
- Calls to absolute URLs, and paths built from variables, are counted and not compared. Test files are left out.

## Breaking API changes

A breaking change is one an existing consumer can notice:

- a removed path or operation, or a removed success response;
- a new required query, header or cookie parameter, a parameter that became required, a request body that became required, or a new required request field;
- a removed response field, a response field that is no longer always present, or a field whose type changed (a wider type in a request or a narrower one in a response is allowed);
- a request enum that no longer accepts a value;
- changed authentication: other security requirements for the operation, or a changed security scheme it uses.

New operations, new optional fields and wider response enums are listed as other changes. A renamed path parameter is not a change. `oneOf` and `anyOf` schemas, and references outside the document, are named as not compared.

Two comparisons are made:

- **Approved**: the API contract approved before against the one approved now. While it has a breaking change without an approval, **delivery is held** with one blocker, the approval is asked for, and **Release prepared** is not reached in `devpilot readiness`. A recorded version that was changed afterwards also holds delivery, because breaking changes cannot be ruled out.
- **Proposed**: the newest approved contract against a newer one: `--against <file>`, else a newer recorded version that is not approved yet, else the working copy in `.devpilot/docs/api/openapi.json` when it differs. Useful in CI before a new version is approved.

A breaking change needs an approval the user types: `approve A-n` in the chat. A choice in a dialog is refused. The approval names the SHA-256 of both documents, so it covers exactly those two versions: any other change to either one asks again. `devpilot contract breaking --ask` asks for it; a rejected one is not asked again for the same two versions. Revise the contract instead, so existing consumers keep working.

## Full-stack features

A story with `"feature": true` (or a story or epic with `layers`) is a feature. It names its layers: `ui`, `api`, `service`, `data`, `model`, `integration`. Each task under it builds one or more layers: its own `"layer"` or `"layers"`, or else what its role says (`frontend` is `ui`, `backend` is `api`, `database` is `data`, `integration` is `integration`) and what design IDs it names (screens and components are `ui`, endpoints `api`, entities `data` and `model`, DTOs `model`).

- A plan whose feature names a layer no task builds gets a warning when it is checked: the plan is accepted, but that feature can never count as implemented until a task for the layer is added or the layer is taken out.
- A feature is **implemented** only when every layer it names has a task that is not deferred or cancelled, and every such task is verified. Until then `devpilot readiness` does not reach **Locally implemented** for a feature with a missing layer.
- The other states are kept apart and read from their own records: **acceptance** from the user-acceptance gates, **PR approval** from reviews a real provider reported (unknown otherwise), **merge** from delivery, and **production readiness** from the release and production gates after the merge ("not assessed" when none is planned). One never stands in for another.
