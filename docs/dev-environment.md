# Development environment

> **In development** (not in release 0.2.3). **Evidence: Tested.** `devpilot env` is covered by unit and command-line tests that check the proposed files as text; none of them has been started with Docker or opened in a dev container, so read them before you use them. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

`devpilot env` proposes what a developer needs to run the project on their own computer. It works in any folder, set up for DevPilot or not.

```text
devpilot env            what would be created, and why (a dry run)
devpilot env --write    create the proposed files that do not exist yet
```

## What it proposes

- **`.env.example`**: the names of the environment variables the code reads, each with the files that read it, and no values. Copy it to `.env` and fill it in. Names are found in JavaScript, TypeScript, Python, Ruby, C#, Go, Rust, Java and PHP code. Variables set by the machine or a CI service, such as `PATH` or `HOME`, are left out.
- **`docker-compose.yml`**: a local database for the clients the project depends on: PostgreSQL, MySQL, MongoDB, SQL Server or Redis. Ports are bound to this computer only. Each service has memory and CPU limits (`mem_limit`, `cpus`; 2 GB for SQL Server, which needs it), so the file passes DevPilot's own `container-no-limits` rule; raise them in the file if your data needs more. Passwords are never written: the file requires them from your `.env`. The SQL Server image needs you to accept its licence yourself.
- **`.devcontainer/devcontainer.json`**: a dev container for the detected language, which runs the install command of the project's lock file when it is created.
- **`DEVELOPMENT.md`** (or `docs/development.md` when there is a `docs` folder): the steps, including the migration command of the detected tool.
- **`.gitignore`**, only when there is none, with `.env` in it. An existing `.gitignore` that does not exclude `.env` is reported, not changed.
- **Script entries** such as `db:up`, `db:down` and `db:migrate`, for `package.json`. These are only shown: `package.json` is never changed.

## What it never does

- It never opens `.env` files or any other file with real values, and never writes a value.
- It never overwrites a file. A file that exists is reported and left as it is, also when it appears between the dry run and `--write`.
- It writes only inside the project. It installs nothing, starts nothing (no Docker, no database, no container) and changes no global setting.

To verify migrations against the local database, set `migrations.verifyCommand`; see [database migrations](migrations.md).
