# Working on DevPilot

Node.js 20.11 or later and Git 2.40 or later are enough. There is nothing to install.

```text
npm test                          all tests, about eight minutes on Windows
npm run test:affected             the tests your changes can affect (what CI runs for a pull request)
node --test tests/engine.test.mjs one area
npm run check                     syntax, references, schemas, secrets
npm run demo                      the whole flow with scripted agents
claude --plugin-dir .             try it in Claude Code
```

- Keep it free of runtime dependencies.
- Decisions belong in the engine, not in prompts. If a rule matters, code checks it and a test proves it.
- Every change comes with a test that fails without it. Never weaken a test to make it pass.
- Messages are for people who do not know the code: say what happened and what to do.
- After changing `scripts/build-schemas.mjs`, run it. After changing a skill or agent, run `claude plugin validate .`.

## Release

1. All tests pass, `npm run check` is clean with `DEVPILOT_IDENTITY_TERMS` set if you use it, and `claude plugin validate .` passes.
2. The version is the same in `package.json` and `.claude-plugin/plugin.json`, and `CHANGELOG.md` describes it.
3. Commit, then run `node scripts/build-package.mjs`. Building twice must give the same checksum.
4. Install the package in a clean configuration, start a project and run `/devpilot:doctor`.
5. Keep the previous release for going back.
