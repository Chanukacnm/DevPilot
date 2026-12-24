# Database migrations

> **In development** (not in release 0.2.3). **Evidence: Tested.** Migration governance is covered by unit and command-line tests with migration files written by the tests; it has never run against a real database, and the reading of migrations is a heuristic, described below with what it misses. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

DevPilot reads the migration files of a project and decides what a change needs before it is delivered. It never connects to a database, never reads `.env` files or secret values, never takes a backup and never writes a down migration.

```text
devpilot migrations [show]                    every migration file, its tool, what it does and its way back
devpilot migrations check [--base <ref>]      the migrations changed against the base branch, and what each one needs (exit 1 while delivery is held)
devpilot migrations authorize <file>          ask you to allow a destructive migration or a change to migration history
devpilot migrations authorize --run           ask you to allow one run of the verification command outside development
devpilot migrations verify [--base <ref>]     run migrations.verifyCommand and record it as evidence
```

## Which files are migrations

| Tool | Files |
| --- | --- |
| Prisma | `prisma/migrations/*/migration.sql` |
| Knex, Sequelize, TypeORM | `.js` and `.ts` files in a `migrations` or `migration` folder (named after the library the file uses) |
| Django | `migrations/0001_*.py` |
| Alembic | `alembic/versions/*.py`, `migrations/versions/*.py` |
| Rails | `db/migrate/*.rb` |
| Flyway | `V1__*.sql`, undo files `U1__*.sql`, repeatable `R__*.sql` |
| Liquibase | `changelog*.xml`, `.yaml`, `.json` or `.sql`, and files in `changelog` or `changesets` folders |
| EF Core | `Migrations/*.cs`, without `.Designer.cs` and the model snapshot |
| golang-migrate | `*.up.sql` and `*.down.sql` |
| SQL folders | `.sql` files in `migrations`, `migrate`, `db/migrations`, `schema/migrations` or `sql/migrations` |

Add other places with `migrations.paths`, a list of globs. Files under `node_modules`, `vendor`, `dist`, `build` and `.devpilot` are never read.

## What counts as destructive

Each SQL statement is read on its own, in one pass over the file: comments are left out and the contents of strings are ignored. Code migrations are read for the calls of their libraries, and SQL inside their strings (raw queries, Rails heredocs, Django `RunSQL`) is read statement by statement.

| Operation | Needs your typed approval | Needs a backup |
| --- | --- | --- |
| `DROP TABLE`, dropping a model or collection | yes | yes |
| `DROP SCHEMA`, `DROP DATABASE` | yes | yes |
| Dropping a column | yes | yes |
| `TRUNCATE` | yes | yes |
| `DELETE` or `UPDATE` without `WHERE` | yes | yes |
| A column type change. The current type is not read, so every type change counts as narrowing | yes | yes |
| Renaming a table or column | yes | no |
| A column made `NOT NULL` without a default | yes | no |
| Dropping an index, constraint, view or other object | no, it is reported | no |

The down part of a migration (Knex and Sequelize `down`, Alembic `downgrade`, Rails `down`, EF Core `Down`, Liquibase rollback blocks, `.down.sql` and Flyway undo files) is its way back, not a change, and is not counted.

**Down markers in SQL files.** A comment such as `-- +goose Down`, `-- migrate:down` (dbmate) or `-- +migrate Down` (sql-migrate) separates the way back only for the runner that reads it. DevPilot honours such a marker only in a file of a SQL folder (the generic SQL kind above) whose project really uses that runner. Only this counts as evidence:

| Runner | Evidence |
|---|---|
| goose | `go.mod` requiring `github.com/pressly/goose` (any major version), or a `tool` directive for it; a `Makefile` recipe that runs `goose` |
| dbmate | `go.mod` requiring `github.com/amacneil/dbmate`; `dbmate` in the `dependencies` or `devDependencies` of `package.json`; a compose file (`docker-compose.yml`, `docker-compose.yaml`, `compose.yml`, `compose.yaml`) with an `image:` of `amacneil/dbmate` from any registry, with any tag or digest; a `Makefile` recipe that runs `dbmate` |
| sql-migrate | `go.mod` requiring `github.com/rubenv/sql-migrate`; a `dbconfig.yml` with a top-level environment that sets a sql-migrate `dialect` (sqlite3, postgres, mysql, mssql, oci8, godror or snowflake) and a `datasource`; a `Makefile` recipe that runs `sql-migrate` |

The evidence has to be there before the change: a runner counts only when the base branch (or, at delivery, the commit the change starts from) used it already and the changed project still does. A `go.mod`, `package.json` or other file that names a runner for the first time in the same change does not make that change's down markers count.

A `go.mod` requirement marked `// indirect` does not count: a dependency uses the runner, not the project. A `Makefile` recipe runs the runner when a tab-led line inside a rule starts with the runner's name or a path ending in it, after make's `@`, `-` and `+`, variable assignments such as `GOOSE_DRIVER=postgres` and one `cd <folder> &&`. A runner run through a make variable (`$(GOOSE) up`), `go run`, a later command of the line or a continuation line is not recognised. A word in a comment, a description, an echo, a variable, a compose `command:` or any other text is no evidence, and neither is a `Gemfile` or a `.dbmate` file. These files are looked for in the migration's folder and every folder above it, and for delivery, as they are in the delivered commit.

The marker must be written as the runner reads it: a whole line that starts with `-- +goose ` or `-- +migrate ` (one space after the dashes), or with `--` and `migrate:down` for dbmate, in the case the runner documents, with nothing after a goose marker, and a down marker only after an up marker. A marker line inside a string, quoted name, block comment or dollar-quoted body is not honoured. When DevPilot is not sure, the marker is not honoured and the statements after it count, so a destructive one needs your typed approval.

Every other down marker hides nothing. Flyway, Prisma, Liquibase, golang-migrate (whose way back is a separate `.down.sql` file) and plain SQL runners execute the whole file, so the statements after the marker are counted as part of the migration. Such a file also needs your typed approval, and the finding says which marker was not honoured and why.

**An edit to migration history is a finding of its own.** A migration that exists on the base branch and is changed or removed needs your typed approval too, even when nothing in it is destructive: a database that ran the old version will not run it again. Only a change of content counts; line endings do not.

What the reading misses: down markers of runners not listed above (for example MyBatis `-- //@UNDO`, whose statements are therefore counted), SQL built at run time, statements in stored procedures that are only defined, multi-line calls in some libraries, and the previous type of a column. When it is unsure it counts an operation as destructive rather than safe.

## Approval

A destructive migration or a change to migration history is held until you approve it by typing `approve A-n` in the chat. A choice in a dialog, an answer from an agent or the dashboard never counts. The approval is bound to the content hash of that file: any later edit needs a new approval, and `devpilot migrations check` says that the earlier approval was for an older version.

When a backup is needed, the request says so, and approving it also records your confirmation that a current backup exists, or that losing the data is acceptable. DevPilot takes no backup itself.

## Delivery

Before a pull request is created or extended, DevPilot reads the migrations that the delivered commits change, from Git, and holds delivery with one blocker while any of them needs an approval that is missing, or, when `migrations.verifyCommand` is set, has no passing run with its current content. The blocker names each file and its remedy, and is resolved once the gate passes. This gate is in addition to the security gate; neither weakens the other.

## Verification against a development database

DevPilot verifies migrations only by running the command you configure:

```json
{ "migrations": { "verifyCommand": ["npm", "run", "migrate:test"], "environment": "development" } }
```

The command should apply the migrations to a disposable development database, check the result and exit 0. `devpilot migrations verify` runs it in the project folder with `DEVPILOT_MIGRATIONS_ENVIRONMENT` set, and records the command, the exit code, the duration and the output with secrets removed, together with the content hash of each changed migration. Delivery then needs a passing run of the command and environment configured now, for the current content of every changed migration: a run of another command, such as one that does nothing, does not count once the setting is put back, and neither do runs recorded by an earlier version of DevPilot, which did not keep the command with the run. `devpilot migrations check` says which run covers the changed migrations, or how many are not yet verified. Without a command, nothing is verified and DevPilot says so.

A run against anything but a `development` or `test` database needs your typed approval of that exact run (`devpilot migrations authorize --run`), and the approval counts for one run. A command whose words name production, staging, live, UAT or a shared database counts as such a run even when `environment` says `development`. The request, the run record and `check` then name both: the configured environment and the target the command names, for example: the development database as configured, though the command names "production".

## Way back

`show` and `check` report for each migration whether a way back exists, and where: a down part in the file, a separate down or undo file, a framework that reverses the operations by itself (Django, Rails `change`, some Liquibase changes), or none. A down part that only raises an error is reported as irreversible, and an empty one as none. Prisma Migrate writes no down migrations. DevPilot never writes one for you.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `migrations.verifyCommand` | none | The verification command, as a list of words |
| `migrations.environment` | `development` | The database that command runs against: `development`, `test`, `shared`, `staging` or `production` |
| `migrations.paths` | none | More places with migrations (globs) |
| `migrations.baseBranch` | first delivery target, then `main` or `master` | The branch whose migrations count as history |
| `migrations.timeoutSeconds` | 600 | Time limit of the command |

The local development environment, with a local database for this command, is described in [development environment](dev-environment.md).
