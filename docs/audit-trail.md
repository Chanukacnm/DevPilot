# Audit trail: a hash-chained journal, its check and its export

> **In development** (not in release 0.2.3). **Evidence: Tested.** The check and the export are tested with sample journals, including edited, removed and cut-off entries and several processes writing at once; they have not been used on long-running real projects. Not yet seen in a real Claude Code session. See [how each capability was verified](verification-status.md).

DevPilot Flow keeps the state of a project in an append-only journal, `.devpilot/state/journal.jsonl`, and a snapshot that is derived from it. Every change is one or more journal entries. The audit trail makes changes to those entries visible, and turns the journal into a list of what was done, by which session, and when.

## What it can and cannot show

The journal is **tamper-evident, not tamper-proof.**

- It detects an entry that was changed, removed, added or moved, as long as the entries after it were not rewritten too.
- It cannot stop anyone with write access to the files from rewriting the whole chain: changing an entry and computing every later hash again gives a chain that checks out by itself.
- That rewrite is detected only against a hash recorded somewhere else beforehand, an **anchor**. `devpilot audit verify` prints the current head hash so you can keep it outside the project: in a ticket, a release note, a pull request description or an export you hand over.

A break never stops work, and nothing is repaired. Doctor only ever rebuilds derived files such as the snapshot; the journal is evidence and stays as it is.

## How the chain works

Each entry carries `hash`: the SHA-256 of the hash before it, a line break, and the entry's own content as recorded (everything except `hash`). Entries written by this version also carry `prev`, the hash of the entry before them, inside the hashed content. With `prev`, the check can tell an edited entry ("does not match its hash") from a removed, added or moved one ("does not follow the entry before it").

The hash of the last entry is kept in the snapshot, so adding an entry does not read or hash the journal again. Entries are added under the state lock, so several processes writing at once still make one chain.

A journal from a version that recorded no hashes stays valid. Its entries are not covered: the chain starts at the first entry with a hash, and the check says at which entry. After the chain has started, an entry without a hash is a break.

A last line cut off by a crash is what an interrupted write leaves behind. It is not counted, is removed with the next change, and is not a break.

## Commands

```
devpilot audit verify [--anchor <hash>] [--json]
devpilot audit export [--since <ISO time>] [--out <file>] [--json]
```

`audit verify` checks every entry and prints the number of entries, where the chain starts, each break with its line, and the head hash. It ends with exit code 1 when there is a break or the anchor is not confirmed, and 0 otherwise. With `--anchor`, the given hash (at least its first 16 characters) must still be in the journal, and every entry up to it must be intact. A restore from the snapshot (`devpilot doctor --restore-snapshot`) moves the old journal aside and starts a new chain, so older anchors are not found after it; the old journal is kept beside it.

`devpilot doctor` shows the same result in one line, "Audit trail".

`audit export` writes a JSON lines file, by default `.devpilot/audit/audit-<time>.jsonl`. It never overwrites a file. The first line describes the export: when it was made, what it covers, and the state of the chain with its head hash. Each further line is one material action:

| Field | Meaning |
|---|---|
| `id` | `AU-<entry>-<n>`. The same journal always gives the same IDs |
| `seq`, `at`, `entry` | The journal entry, its time and its hash |
| `actor` | What wrote the entry: the engine, a hook or the user |
| `developer` | The developer name from the team settings, when team coordination is on |
| `action`, `subject` | For example `approval.changed` and `A-1`, or `pr.created` and the task |
| `field`, `from`, `to` | For a change of status or another tracked field |
| `summary`, `details` | What was recorded about it |

Material actions are the recorded events about requirements, design stages, plans, tasks, workers, findings, reviews, tests, commits, pull requests, delivery, blockers, decisions, gates, configuration, activation and recovery, and changes to these records: tasks (created, assignment and status), approvals (with the source, session and hash of the answer that closed them), decisions, findings (`details.security` marks one about security), workers (start and end), test evidence, commits, pull requests, design stages and blockers. Bookkeeping such as `state.updated` and checkpoints is left out.

People appear only as they are already recorded: session IDs and developer names chosen in the team settings. Everything is passed through the same secret redaction as the rest of DevPilot Flow, so a secret that reached an older journal is not copied into an export.

## Retention

`audit.retentionDays` in `.devpilot/config.json` limits how far back an export reaches. 0, the default, exports everything. `--since` narrows it further. Neither ever deletes journal entries: removing entries would break the chain and the recovery of the state.
