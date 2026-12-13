# Loom

Loom is a local terminal workspace for embedded development. Native shells, UART consoles, OpenSSH sessions, read-only CAN captures, and decoded Ethernet captures (DoIP, UDS, SOME/IP) use the same numbered panes. You can watch agent work, arrange terminals yourself, and take over a shared console without closing its connection.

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
node src/cli.mjs search 1 --literal LOOM_DONE --context 1
```

Use the ID printed by `list`; `1` is the first pane in a fresh workspace. The example command uses a POSIX shell. On PowerShell, use `Write-Output ('LOOM_' + 'DONE')`. Run `node src/cli.mjs --help` for available commands.

### Run as a desktop app

The desktop app runs the same server and shows the workspace in a window. It uses the webview that comes with the operating system and does not bundle a browser: WKWebView on macOS, WebView2 on Windows, and WebKitGTK 4.1 with `libxdo` on Linux. The window comes from the optional `@webviewjs/webview` package. Use `npm ci --omit=optional` to install for server-only use.

```sh
npm ci
npm run app
```

The app writes `~/.loom/session.json` like `npm start`, so the CLI and agents can see the panes in the window as they change. Closing the window or quitting the app (Cmd+Q) stops the workspace. This ends its shells, SSH sessions, and UART connections and removes the session file. Cmd+W does not close the window. If you start the app again for the same session file and port, it brings the existing window to the front. If `LOOM_PORT` (default 4317) is already in use, the app shows an error and exits. It does not connect to the existing process or change its session file. Links to other sites open in the default browser.

Agents start with `node src/cli.mjs up`. If the desktop app or `npm start` is already serving the session file, `up` reuses it and prints `Loom running: URL (pid N)`. Otherwise it starts the desktop app, waits until it answers (default 30 s, `--timeout S`), and prints `Loom started: …`. It never starts a second workspace. Set `LOOM_APP` to choose the app. With a non-default `LOOM_PORT` or `LOOM_SESSION_FILE`, `up` starts `node desktop/main.mjs` with that environment, because an app bundle opened by macOS does not receive it.

A Loom started from Finder or a desktop launcher gets a minimal `PATH`. At startup it reads `PATH` from your login shell (`$SHELL -ilc`), so tools from Homebrew or a version manager, such as `ssh`, `tcpdump`, and `dumpcap`, stay available. Set `LOOM_DESKTOP_LOGIN_PATH=0` to skip this. Set `LOOM_DESKTOP_DEVTOOLS=1` to enable the web inspector.

Package the app for the current platform:

```sh
npm run app:pack                      # dist/Loom.app with a Node runtime
npm run app:pack -- --system-node     # no runtime; uses Node 22+ from the login shell
npm run app:pack -- --node /path/to/node
```

The bundle contains the app files and production dependencies for this platform (about 10 MB), plus a Node runtime. The current `node` is copied when it is a standalone build. If it uses shared libraries from Homebrew or a Linux distribution, the packager downloads the official build of the same version from nodejs.org and checks it against `SHASUMS256.txt`. The bundle is not signed or notarized. A locally built copy opens normally. If you copy it to another Mac, Gatekeeper may block it. Open it from the Finder context menu, or build it on that Mac. Linux and Windows packaging creates a `dist/Loom-<platform>-<arch>/` folder with a launcher. That output has not been verified on those systems.

If only the app is installed, run the CLI with its bundled Node:

```sh
/Applications/Loom.app/Contents/MacOS/node /Applications/Loom.app/Contents/Resources/app/src/cli.mjs list
```

The icon source is `desktop/icon/loom.svg`. After you edit it, run `node desktop/icon/build.mjs` on macOS to regenerate the `.icns`, `.ico`, PNG, and favicon files.

### Use the workspace

- Open a shell, SSH alias, or UART port. Connect to SSH through the host OpenSSH config with its usual known-hosts and authentication rules. For UART enter the OS device path or COM port and baud rate.
- Resize by dragging the divider or selecting it and using arrow keys. Drag a pane's title bar to swap or dock it, or use its swap control. Panes retain their numbers when moved. Agent-created panes appear when the view discovers them.
- Use the workspace tabs to switch between terminal groups and leave their shells, SSH sessions and UART connections running. Each agent's observation list and input lease are shown by its name. Terminal groups are optional for standalone use.
- An agent can open a pane, read its output, and observe multiple IDs. Watching and input ownership are separate. Take over the keyboard with the pane's input control. Agent actions cannot displace the user's input ownership. After typing, use the ready handoff once you have checked the prompt or device state.
- A stalled shell or SSH process may still have accepted input waiting to drain. In that case Loom pauses ownership changes until the pending input clears. A serial reconnect clears ownership so someone can take input again on the reopened device.
- Keep the Loom server running to retain local processes and connections across browser reloads and agent turns. A lost SSH transport ends the local session. Reopen through your configured SSH target and use a remote terminal multiplexer if you need to reattach to a surviving remote workload.

Build, flash, and device-test output appears in the same foreground terminal that executes the command.

Terminal panes bundle [JetBrainsMono Nerd Font Mono](https://github.com/ryanoasis/nerd-fonts/releases/tag/v3.5.1) for Powerline separators and Nerd Font icons. The fonts are converted to WOFF2 and distributed with the [SIL Open Font License](web/fonts/OFL.txt).

### Search a pane's output

`search` finds complete lines in one pane's retained output without taking input. It fixes the end of output when it starts, so output that arrives meanwhile is not searched. Matching and output use plain text, with terminal escape sequences and CR removed, like `read`. `--raw` shows the original line. Results give each line's cursor range in the original output, and report what could not be checked: output already trimmed from retention, a partial line at either end, or a line over 65536 characters.

```sh
node src/cli.mjs search 3 --literal "boot complete" --count
node src/cli.mjs search 3 --regex 'panic|timeout' -i --context 2 --limit 20 --json
node src/cli.mjs search 3 --regex 'panic|timeout' -i --context 2 --limit 20 --json --resume TOKEN
```

The default is a case-sensitive fixed string. `--regex` takes Rust `regex` syntax and runs in linear time. `--json` returns the scanned ranges, `gaps`, the `unscanned` rest and a `next` token. A page stops after the match limit, 15 s of scanning, or 4 MiB of output. A `--regex` check that runs over 1 s on one line is stopped, and that line is reported as a `regex_timeout` gap. Repeat the same pattern and options with `--resume TOKEN` to continue up to the same end. A token is valid only for the same pane run. After a server restart, or for a closed pane, it is refused. Exit 0 means the search ran. Check `count` and `complete`.

### Observe CAN traffic

Choose **CAN** in the pane picker and leave the target blank for the simulator, or enter a single SocketCAN interface such as `can0`. The simulator works on all supported hosts and uses the synthetic `0x310` status frame from the earlier Loom CAN fixture. Live capture requires Linux, an already configured SocketCAN interface, and `candump` from `can-utils` on the Loom host.

```sh
node src/cli.mjs open can --group bench
node src/cli.mjs open can can0 --group bench
node src/cli.mjs read 2 --follow
```

Use the pane ID returned by `open`. The existing pane log view can filter and save the retained output. For a longer capture, redirect `read ID --follow` to a file while the reader is running. The CAN pane displays frames and reports capture errors. It does not send CAN frames or change the interface configuration.

### Observe Ethernet traffic

Choose **ETH** in the pane picker. Leave the target blank for the simulator, enter one network interface such as `eth0` or `en5`, or enter `file:/absolute/path.pcapng` to replay a pcap or pcapng file. Loom decodes every packet itself, so the same rows appear on every host: Ethernet, VLAN, ARP, IPv4/IPv6, ICMP, TCP with stream reassembly, UDP, DoIP, UDS inside DoIP diagnostic messages, and SOME/IP with Service Discovery. Each row shows the packet number, relative time, source, destination, protocol, length and a summary, like `tshark`.

- **Display filter** selects the rows using a Wireshark display-filter subset, for example `doip.type == 0x8001`, `uds.sid == 0x22`, `ip.addr == 192.168.0.0/24` or `someipsd`. Recording keeps every packet.
- **Capture filter** applies to a live interface only and uses libpcap syntax, for example `udp port 13400`.
- **Decode As** maps a non-standard port, for example `udp:64681=doip` or `tcp:30501=someip`.

The simulator replays a bench ECU at `192.168.0.10`: DoIP vehicle announcements, a SOME/IP-SD offer, routing activation, a UDS `22 F1 90` VIN read and a negative response. It needs no capture rights.

Live capture reads pcap from `tcpdump` on Linux and macOS, or from Wireshark's `dumpcap` when `tcpdump` is missing and on Windows. On Windows, give the interface number from `dumpcap -D`. The Loom user needs capture rights. On Linux, grant `cap_net_raw,cap_net_admin` to the capture tool. On macOS, give read access to `/dev/bpf*`, for example with Wireshark's ChmodBPF. On Windows, install Npcap. Loom does not run the capture as root, and the pane shows the tool's error and a hint when rights are missing.

Simulated and live panes record every packet to `~/.loom/captures/` as pcapng. Set `LOOM_CAPTURE_DIR` to choose another directory. `list --json` reports the path as `capture`, and the file remains after the pane closes.

```sh
node src/cli.mjs open eth --group bench
node src/cli.mjs open eth en5 --filter "tcp port 13400" --display "doip" --group bench
node src/cli.mjs read 3 --cursor end --until "NRC" --timeout 10
node src/cli.mjs eth list 3 --display "uds.sid == 0x22"
node src/cli.mjs eth show 3 42 --hex
node src/cli.mjs eth stats 3 --by conv
node src/cli.mjs eth export 3 --display "doip" --out diag.pcapng
node src/cli.mjs eth list ./bench.pcapng
```

The `eth` commands decode in the CLI process and accept a pane ID or a pcap or pcapng file. A file needs no running server, so the same analysis works without Wireshark. The ETH pane does not send packets or change the interface. Run send or diagnostic tools in a visible shell pane, and watch the result in the ETH pane.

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

### Allocate work from outside Herdr

Run the Loom server and the allocator under your own login or user service manager. The allocator connects to a named Herdr workspace. Its process has no Herdr pane. Each agent and any build, flash, or device-test command still runs in its own visible foreground terminal.

For example, place `.loom-team.json` at the project root. Substitute the session and workspace returned by `herdr session list --json` and `herdr --session loom workspace list`. Add a `sessionFile` path if Loom was started with a custom `LOOM_SESSION_FILE`.

```json
{
  "session": "loom",
  "workspace": "w1",
  "profiles": {
    "build": { "kind": "claude", "args": ["--model", "opus"] },
    "review": { "kind": "claude", "args": ["--model", "sonnet"] },
    "test": { "kind": "codex" }
  },
  "agentsPerTab": 2
}
```

```sh
node scripts/loom-team.mjs --config .loom-team.json serve
node scripts/loom-team.mjs --config .loom-team.json submit firmware-verify build task.md
node scripts/loom-team.mjs --config .loom-team.json status
```

`serve` assigns queued work and forwards completion events from the same job directory. Use it as the command for a background service, or run it from an external terminal during setup. Run a separate `dispatch --watch` only when you operate without the allocator.

The first assignment for a task and role starts a worker. Follow-ups reuse its original worker when ready. The allocator groups up to two workers from the same task per tab, then opens an additional tab. It uses existing allocator-owned space where possible and preserves the focused tab. `status` reports the returned Herdr locations. A worker reads the task and acknowledges it with the commands in its prompt. An uncertain allocation or delivery stays visible for inspection. After inspecting Herdr, use `cancel ID` to retire an unresolved allocation and free the role for later work.

Each worker receives a scoped Loom session file and task group. Set `LOOM_SESSION_FILE` to that file when operating Loom from the worker's own shell. Scoped credentials distinguish watchers, writers and pane creators, while the legacy token remains available to existing clients. This separation operates at the Loom API; OS accounts still control filesystem access.

After handoff and normal worker exits, `node scripts/loom-team.mjs --config .loom-team.json collect` checks allocator-owned tabs and closes those that contain only their original shell panes. Live agents, focused tabs and mixed tabs remain available. Run collection after handing back those tabs, since Herdr's inspect and close commands are separate operations.

## Agent skills

| Skill | Use |
| --- | --- |
| [task-team](.agents/skills/task-team/SKILL.md) | Team assignment, foreground workers, review and handoff |
| [herdr](.agents/skills/herdr/SKILL.md) | Herdr pane orchestration and verified foreground command execution |
| [loom](.agents/skills/loom/SKILL.md) | CLI and terminal sharing, observation and input ownership |

Codex reads the project skills under `.agents/skills/`. Claude Code can discover the corresponding entries under `.claude/skills/`. Project hooks route recognized build, flash, and device-test commands to the visible workflow when enabled and trusted in the host. These checks cover recognizable command forms. Follow the skill for scripted or project-specific commands as well.

For implementation with independent work areas, `AGENTS.md` carries the task-team workflow and ownership into follow-ups. Run `node scripts/team-preflight.mjs --session NAME` to check the intended Herdr session and existing workers. Record the Herdr pane IDs and verify each worker receives its assignment. The project prompt hook reinforces explicit task-team and Herdr parallel requests. The tool hook blocks supported built-in worker calls and known headless commands such as `codex exec` and `claude --print`. The host must support and trust the project hooks for these checks to run. The preflight and direct Herdr workflow also work without hooks.

At handoff, task-team checks [temporary Herdr tabs](.agents/skills/herdr/SKILL.md#close-unused-task-tabs). It closes finished task tabs whose panes have returned to their shell prompts and preserves shared tabs and live connections.

## Verify

```sh
npm test
node --test test/platform.integration.mjs
docker build -t loom-verification .
docker run --rm loom-verification
```

The Ubuntu image provides disposable OpenSSH and external-PTY UART fixtures. The host test exercises native shell and shared input. On macOS or Linux, set `LOOM_UART_FIXTURE=1` to also run the UART fixture with Python 3. Real serial-adapter or target-hardware behavior needs a hardware run.
