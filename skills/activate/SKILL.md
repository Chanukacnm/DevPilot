---
name: activate
description: "Activate DevPilot Flow in this project or check how it runs beside other plugins. Use for /devpilot:activate."
argument-hint: "[disable <plugin>]"
disable-model-invocation: true
---

# Activate

Run `devpilot activate $ARGUMENTS` (to turn an optional competing plugin off for this project: `devpilot activate disable <plugin>`, only if the user named it).

Explain the mode:

- standalone: no competing plugin
- exclusive: competing plugins are off
- independent coexistence: another one stays on. DevPilot Flow works with its own process and does not use or change the other
- conflict restricted: one operation is blocked by something else. The rest works

A plugin that the organization turned on stays on. Do not try to change that.
