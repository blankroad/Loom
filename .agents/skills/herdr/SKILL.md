---
name: herdr
description: Orchestrate visible foreground jobs and worker sessions from Loom's Herdr workspace. Use to split or inspect panels, start designated agents, or run visible build, flash, and device tests.
---

# Herdr workspace

Confirm managed context with `HERDR_ENV=1` and `herdr pane current --current`. Read `herdr --skill` and the local command help if the syntax differs. Keep the current workspace and tab unless the user requests another layout.

- Get the intended panel from the API or split a dedicated one with `herdr pane split --current --direction right --cwd "$PWD" --no-focus`. Record the returned `.result.pane.pane_id`.
- Start a team worker with `herdr agent start NAME --kind KIND --pane PANE_ID -- MODEL_ARGS` and send the scoped handoff with `herdr agent prompt NAME "…"`. Use installed model arguments. A team's worker runs in the panel foreground even while another pane has focus.
- Run a direct job in an idle, dedicated Bash, Zsh, or sh pane with `node scripts/herdr-run.mjs PANE_ID -- 'COMMAND'`. It checks foreground ownership and waits for a command-specific exit marker. Pipelines require shell support for `pipefail`. Use compatible `herdr pane read` or `pane wait-output` for observation. Inspect the original pane after a timeout before retrying.
- To hand the completion of a foreground job back to a named agent, use the [Loom job runner and dispatcher](../../../README.md#notify-an-agent-when-a-job-finishes). The dispatcher targets the registered Herdr session and agent. Use `herdr notification show` for a notice to the user.
- Use `herdr agent get` and the assigned handoff record for worker state and verification. Worker role return and terminal close are distinct actions.

When the requested route is unavailable, report which visible route is blocked. An explicitly selected interactive Loom pane can host direct jobs. Follow the [Loom skill](../loom/SKILL.md) for that route.

## Close unused task tabs

When creating a disposable task tab, record its returned tab ID and its purpose in the task index. After handoff and log collection, run `herdr tab list --workspace WORKSPACE_ID`, `herdr pane list --workspace WORKSPACE_ID`, and `herdr agent list` in the same session. Check each candidate pane with `herdr pane process-info --pane PANE_ID`. An idle agent, an unfocused tab, or an unknown pane state alone gives no clearance to close.

If a worker was created as disposable for that tab, confirm its final handoff and return of the assignment before using its normal exit command. Check that it has returned to its shell prompt before closing the tab.

Close with `herdr tab close TAB_ID` only when it is a recorded disposable task tab, every pane belongs to the task, work and handoffs have finished, and each pane is back at its shell prompt. Preserve focused or shared tabs and any active agents, servers, watchers, SSH or UART sessions, and pending approvals. Re-list the tabs after closing and record the result in the task index.
