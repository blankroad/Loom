---
name: herdr
description: Orchestrate visible foreground jobs and worker sessions from Loom's Herdr workspace. Use to split or inspect panels, start designated agents, or run visible build, flash, and device tests.
---

# Herdr workspace

Confirm managed context with `HERDR_ENV=1` and `herdr pane current --current`. Read `herdr --skill` and the local command help if the syntax differs. Keep the current workspace and tab unless the user requests another layout.

- Get the intended panel from the API or split a dedicated one with `herdr pane split --current --direction right --cwd "$PWD" --no-focus`. Record the returned `.result.pane.pane_id`.
- Start a team worker with `herdr agent start NAME --kind KIND --pane PANE_ID -- MODEL_ARGS` and send the scoped handoff with `herdr agent prompt NAME "…"`. Use installed model arguments. A team's worker runs in the panel foreground even while another pane has focus.
- Run a direct job in an idle, dedicated Bash, Zsh, or sh pane with `node scripts/herdr-run.mjs PANE_ID -- 'COMMAND'`. It checks foreground ownership and waits for a command-specific exit marker. Pipelines require shell support for `pipefail`. Use compatible `herdr pane read` or `pane wait-output` for observation. Inspect the original pane after a timeout before retrying.
- Use `herdr agent get` and the assigned handoff record for worker state and verification. Worker role return and terminal close are distinct actions.

When the requested route is unavailable, report which visible route is blocked. An explicitly selected interactive Loom pane can host direct jobs. Follow the [Loom skill](../loom/SKILL.md) for that route.
