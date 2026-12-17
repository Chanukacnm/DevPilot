---
name: plan
description: "Show, change or extend the implementation plan of a DevPilot Flow project. Use for /devpilot:plan."
argument-hint: "[what to change]"
---

# Plan

Request: $ARGUMENTS

- Show it: `devpilot plan`. One item with its history: `devpilot show <ID>`.
- New goal or larger change: `devpilot plan again --idea "<goal>"`, then `devpilot next`. Add `--compact` when about three tasks or fewer are enough.
- Small additions: write a JSON file with only the new or changed items (`{"items": [...]}`, same shape as `.devpilot/docs/plan.json`) to a temporary folder and run `devpilot plan apply <file>`.
- Start something first: `devpilot urgent <ID>`. Hold it: `devpilot hold <ID> <reason>`, release with `--release`. Give advice to the next agent: `devpilot guide <ID> <text>`.

A change in scope needs a new approval from the user. Say what changed and why.
