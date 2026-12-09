# Loom

Loom is a local terminal workspace for embedded development. Native shells, UART consoles, and OpenSSH sessions use the same numbered panes. You can watch agent work, arrange terminals yourself, and take over a shared console without closing its connection.

## Run locally

Install Node.js 24 and OpenSSH for SSH profiles. Native dependencies may require C/C++ build tools if a prebuilt binary is unavailable. Linux uses the account's shell, macOS uses the configured login shell, and Windows uses PowerShell. A UART profile opens the selected device from the host where Loom runs.

```sh
npm ci
npm start
```

Open the loopback URL printed by the server. Its fragment authorizes the browser and should stay local. The browser and agent have separate capabilities. By default, the server saves the local agent capability in `~/.loom/session.json` and the CLI reads it automatically. Set `LOOM_SESSION_FILE` on both sides to isolate a workspace. The server can also use a caller-provided `LOOM_AGENT_TOKEN`.

```sh
node src/cli.mjs list
node src/cli.mjs watch 1
node src/cli.mjs read 1
node src/cli.mjs take 1
node src/cli.mjs run 1 "printf 'LOOM_%s\\n' DONE" --expect LOOM_DONE
node src/cli.mjs release 1
```

Use the ID printed by `list`; `1` is the first pane in a fresh workspace. The example command uses a POSIX shell. On PowerShell, use `Write-Output ('LOOM_' + 'DONE')`. Run `node src/cli.mjs --help` for available commands.

### Use the workspace

- Open a shell, SSH alias, or UART port. Connect to SSH through the host OpenSSH config with its usual known-hosts and authentication rules. For UART enter the OS device path or COM port and baud rate.
- Resize by dragging the divider or selecting it and using arrow keys. Drag a pane's title bar to swap or dock it, or use its swap control. Panes retain their numbers when moved. Agent-created panes appear when the view discovers them.
- An agent can open a pane, read its output, and observe multiple IDs. Watching and input ownership are separate. Take over the keyboard with the pane's input control. Agent actions cannot displace the user's input ownership. After typing, use the ready handoff once you have checked the prompt or device state.
- A stalled shell or SSH process may still have accepted input waiting to drain. In that case Loom pauses ownership changes until the pending input clears. A serial reconnect clears ownership so someone can take input again on the reopened device.
- Keep the Loom server running to retain local processes and connections across browser reloads and agent turns. A lost SSH transport ends the local session. Reopen through your configured SSH target and use a remote terminal multiplexer if you need to reattach to a surviving remote workload.

Build, flash, and device-test output appears in the same foreground terminal that executes the command.

Terminal panes bundle [JetBrainsMono Nerd Font Mono](https://github.com/ryanoasis/nerd-fonts/releases/tag/v3.5.1) for Powerline separators and Nerd Font icons. The fonts are converted to WOFF2 and distributed with the [SIL Open Font License](web/fonts/OFL.txt).

### Notify an agent when a job finishes

Use Herdr to name the agent that should receive the result. In one local terminal, run the dispatcher from the project root. It stays in the foreground until you stop it with Ctrl+C. Omit `--watch` to check the queue once.

```sh
node scripts/loom-job.mjs dispatch --watch
```

In a visible Loom shell or Herdr shell, run your build, flash, or device test from the same project root. Replace `loom`, `reviewer`, and `3` with the Herdr session, agent name, and job pane ID. The pane can be a Loom number or a Herdr pane ID.

```sh
node scripts/loom-job.mjs run --session loom --agent reviewer --pane 3 -- node --test test/backend.api.test.mjs
node scripts/loom-job.mjs list
```

The command's output stays in the job pane. The dispatcher reads the recorded exit result and sends the job ID, pane, and outcome to the assigned agent when it is ready. The agent records receipt with `node scripts/loom-job.mjs ack JOB_ID`. The queue waits for that acknowledgement before delivering the next result to the same agent. If delivery is uncertain, inspect the named agent and the job record before acknowledging it. If the agent needs user input, answer it in its Herdr pane so it can become ready again.

The runner and dispatcher share `.loom/jobs` by default. Set `LOOM_JOBS_DIR` to the same absolute path for the runner, dispatcher, and receiving agent if their working directories differ. Use the executable name followed by its arguments. For pipelines, shell built-ins, or Windows `.cmd` files, pass the appropriate shell explicitly. Use a local SSH command or serial test runner that returns an exit status to track remote or hardware work. Existing interactive SSH and UART panes stay open for logs and manual input.

Keep the assigned agent name and pane reserved while it has outstanding jobs. Herdr exposes a session ID for some agent kinds. When the ID is unavailable, the dispatcher identifies the recipient through its named terminal.

## Agent skills

| Skill | Use |
| --- | --- |
| [task-team](.agents/skills/task-team/SKILL.md) | Team assignment, foreground workers, review and handoff |
| [herdr](.agents/skills/herdr/SKILL.md) | Herdr pane orchestration and verified foreground command execution |
| [loom](.agents/skills/loom/SKILL.md) | CLI and terminal sharing, observation and input ownership |

Codex reads the project skills under `.agents/skills/`. Claude Code can discover the corresponding entries under `.claude/skills/`. Project hooks route recognized build, flash, and device-test commands to the visible workflow when enabled and trusted in the host. These checks cover recognizable command forms. Follow the skill for scripted or project-specific commands as well.

At handoff, task-team checks [temporary Herdr tabs](.agents/skills/herdr/SKILL.md#close-unused-task-tabs). It closes finished task tabs whose panes have returned to their shell prompts and preserves shared tabs and live connections.

## Verify

```sh
npm test
node --test test/platform.integration.mjs
docker build -t loom-verification .
docker run --rm loom-verification
```

The Ubuntu image provides disposable OpenSSH and external-PTY UART fixtures. The host test exercises native shell and shared input. On macOS or Linux, set `LOOM_UART_FIXTURE=1` to also run the UART fixture with Python 3. Real serial-adapter or target-hardware behavior needs a hardware run.
