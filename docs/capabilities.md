# Skills and agents it makes for itself

When two tasks needed the same kind of multi-step work, DevPilot Flow makes a skill for it, with a script where no judgment is needed. When an agent finds that expertise is missing for a task that is already planned, it can ask for a specialized agent.

## How one comes into being

1. Agents report the procedures they carried out, as general steps. Different wording for the same work is recognized.
2. At the second occurrence, or with a well-founded request, a capability task is planned. If something suitable exists, that is used instead.
3. An agent builds it. A program checks it for forbidden content before anyone reads it.
4. It goes through the same five reviews and tests as product code, and is committed in its own repository under `.devpilot/capabilities`.
5. Only then is it active. Matching tasks get it in their assignment, in this session and in later ones.

The project never waits for this. If a capability cannot be finished, it is dropped.

## Keeping it good

Each use is recorded as helpful or not. After repeated failure it gets a better version, or goes back to the last version that worked. Unused ones are archived after 60 days. A file that someone changed by hand is no longer used.

```text
devpilot capabilities                    list them and the repeated work seen so far
devpilot capability rollback C-2 1       go back to version 1
devpilot capability off C-2              stop using one
devpilot capability export C-2 <folder>  copy one for other projects
```

Export is refused while the files name this project, its people, addresses or web links.

## Limits

They are checked before they are accepted: text and scripts that change permissions, settings, hooks or rules, skip approvals, reviews or tests, install packages, or create more capabilities are refused. The check finds known patterns and wordings only, also in comments (except lines that start with `//`), so independent reviewers read every capability as well. Scripts run in a restricted Node.js process: they can read the whole project, including `.env` files and the saved state in `.devpilot`, and write in the folders they are given, but cannot start programs or write to `.git`, `.devpilot` or `.claude`. Network functions are refused by the check before a script is accepted. A generated agent runs as the plugin's specialist and is held to the tools its `AGENT.md` names for editing files and running commands; reading is not limited. At most 20 are active and 6 are made in a day. All numbers can be changed, and the whole function can be turned off with `devpilot config set capabilities.enabled false`.
