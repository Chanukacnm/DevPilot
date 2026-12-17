---
name: prototype
description: "Make a clickable prototype with made-up data, to show ideas before they are built. Use for /devpilot:prototype."
---

# Prototype

Make a prototype for: $ARGUMENTS

It is for showing and discussing only. It is never part of the product, does not count as progress and does not hold up planning or work.

1. Read `.devpilot/docs/PRD.md` if it exists. Otherwise use what the user describes. If the project already has an interface, follow its look.
2. Write one file, `.devpilot/docs/prototype/index.html`, with all styles and scripts inside it. It must work without a server or network.
3. Show the main screens and let the user click through the main flows. Use made-up names and data only. Connect nothing real and ask for no password.
4. Put a visible line at the top of every screen: "Prototype with made-up data. Nothing here is saved."
5. Click through the flows once in the code: every button leads somewhere or says that it is not part of the prototype.
6. Tell the user where the file is, and which questions about the requirements it raised. If they answer, put the answers into the requirements document, not only into the prototype.
