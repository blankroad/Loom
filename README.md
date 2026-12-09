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

## Agent skills

| Skill | Use |
| --- | --- |
| [task-team](.agents/skills/task-team/SKILL.md) | Team assignment, foreground workers, review and handoff |
| [herdr](.agents/skills/herdr/SKILL.md) | Herdr pane orchestration and verified foreground command execution |
| [loom](.agents/skills/loom/SKILL.md) | CLI and terminal sharing, observation and input ownership |

Codex reads the project skills under `.agents/skills/`. Claude Code can discover the corresponding entries under `.claude/skills/`. Project hooks route recognized build, flash, and device-test commands to the visible workflow when enabled and trusted in the host. These checks cover recognizable command forms. Follow the skill for scripted or project-specific commands as well.

## Verify

```sh
npm test
node --test test/platform.integration.mjs
docker build -t loom-verification .
docker run --rm loom-verification
```

The Ubuntu image provides disposable OpenSSH and external-PTY UART fixtures. The host test exercises native shell and shared input. On macOS or Linux, set `LOOM_UART_FIXTURE=1` to also run the UART fixture with Python 3. Real serial-adapter or target-hardware behavior needs a hardware run.
