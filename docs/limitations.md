# Known limits

- **Cost.** Each task uses a builder, five reviews and fixers as needed. Small goals get a short preparation, but the reviews stay. You can lower `review.cycles` or turn on `review.earlyExit`. Both need your approval.
- **Tokens are not counted.** Claude Code does not tell plugins how many tokens were used. The reports show sizes, counts and times instead.
- **The session must be open.** Work continues between turns, not after you close Claude Code or the computer sleeps. It continues when you open the project again.
- **No hidden sessions.** When the context is full, Claude Code compacts it and work goes on. DevPilot Flow cannot open a new session by itself.
- **Test impact for JavaScript, TypeScript and Python.** Imports are followed for these. For other languages every check counts as affected, unless you add `tests.mappings`.
- **New agents during a session.** Claude Code may not list a newly generated agent before the next session. DevPilot Flow therefore runs it through its own `specialist` agent, which works at once.
- **Network in generated scripts.** Node.js 22 cannot block the network in its restricted mode. Scripts that use network functions are refused before they are accepted, which is weaker than blocking.
- **Pull request services.** GitHub and Azure DevOps were tested against local copies of their interfaces, not with real accounts. Check yours with `/devpilot:delivery check` first. Merge queues and stacked pull requests are not supported.
- **Azure DevOps policies** can be hidden from your account. They are then shown as unknown.
- **Team coordination** shares claims, not plans. Everybody needs the same plan file.
- **Windows, macOS, Linux.** Developed and tested on Windows 10. The others use the same code but have not been tested yet.
- **Submodules and Git LFS** have not been tested.
