# Known limits

- **Cost.** Each task uses a builder, five reviews and fixers as needed. Small goals get a short preparation, but the reviews stay. You can lower `review.cycles` or turn on `review.earlyExit`. Both need your approval.
- **Tokens are not counted.** Claude Code does not tell plugins how many tokens were used. The reports show sizes, counts and times instead.
- **The session must be open.** Work continues between turns, not after you close Claude Code or the computer sleeps. It continues when you open the project again.
- **No hidden sessions.** When the context is full, Claude Code compacts it and work goes on. DevPilot Flow cannot open a new session by itself.
- **Test impact for JavaScript, TypeScript and Python.** Imports are followed for these, and so are file names in their code, in HTML and in shell scripts. For other languages every check counts as affected, unless you add `tests.mappings`. A file name that is put together only from data while the program runs cannot be seen. Before each pull request all checks run on exactly the content that is delivered (`tests.deliveryScope` `all`, the default), so such a test is run there at the latest.
- **Checks that change project files** while they run cannot be tied to content. After a few attempts they are reported as failing. Let them write to a temporary folder.
- **Secrets are found by their form.** Known token formats and assignments such as `password = ...` are found. A secret without a recognizable form is not.
- **Agents work with your rights.** The engine measures their work with Git and runs the tests itself, and an agent cannot approve anything. An agent that sets out to imitate the plugin's own messages to the engine could still cause confusion about which agent did what. This is a check against mistakes, not a wall against a hostile agent. Use the permission settings of Claude Code for that.
- **New agents during a session.** Claude Code may not list a newly generated agent before the next session. DevPilot Flow therefore runs it through its own `specialist` agent, which works at once.
- **Network in generated scripts.** Node.js 22 cannot block the network in its restricted mode. Scripts that use network functions are refused before they are accepted, which is weaker than blocking.
- **Pull request services.** GitHub and Azure DevOps were tested against local copies of their interfaces, not with real accounts. Check yours with `/devpilot:delivery check` first. Merge queues and stacked pull requests are not supported.
- **Azure DevOps policies** can be hidden from your account. They are then shown as unknown.
- **Team coordination** shares claims, not plans. Everybody needs the same plan file.
- **Windows, macOS, Linux.** Developed and tested on Windows 10. The others use the same code but have not been tested yet.
- **Submodules and Git LFS** have not been tested.
