# Loom CLI reference

`node src/cli.mjs <command> [arguments]`, run from the repository root. `node src/cli.mjs --help` prints the installed syntax. This page adds behavior checked against `src/cli.mjs`. Flags accept `--name value` or `--name=value`. Put `--` before text that starts with `--`.

## Contents

- [Connection and environment](#connection-and-environment)
- [Commands](#commands)
- [`up` in detail](#up-in-detail)
- [Output formats](#output-formats)
- [Exit codes and common errors](#exit-codes-and-common-errors)

## Connection and environment

| Variable | Effect |
|---|---|
| `LOOM_SESSION_FILE` | Session file with `url` and `agentToken` (default `~/.loom/session.json`). The server writes it on start (mode 0600) and removes it on a clean stop. |
| `LOOM_URL` | Workspace URL. It must be a loopback `http` origin (`127.0.0.1`, `localhost`, `[::1]`), otherwise exit 2. Default: the session file's URL, else `http://127.0.0.1:4317`. |
| `LOOM_AGENT_TOKEN` | Agent token, root or scoped. It overrides the session file's token. A session token is sent only to its own URL. |
| `LOOM_PANE_GROUP` | Default `--group` for `open`. An explicit `--group ""` means no group. |
| `LOOM_APP` | App that `up` starts: a `.app` bundle (macOS, started with `open -a`) or an executable. If it is set but missing, `up` exits 1. |

The server side (`npm start`, which runs `node src/server.mjs`) reads `LOOM_PORT` (default 4317), `LOOM_SESSION_FILE`, `LOOM_AGENT_TOKEN`, `LOOM_CAPTURE_DIR` (ETH recordings, default `~/.loom/captures`), `LOOM_RETAIN`, `LOOM_MAX_PANES` (default 64) and `LOOM_DEFAULT_SHELL=0` (skips the initial pane 1 shell). To test without touching the user's workspace, start a scratch server on another port. Give the server and the CLI the same scratch `LOOM_SESSION_FILE`, and set `LOOM_CAPTURE_DIR`. Stop only the PID you started.

## Commands

| Command | Notes |
|---|---|
| `up [--timeout S]` | Prints `Loom running: URL (pid N)` and starts nothing when the workspace for the session file (or `LOOM_URL`) answers `whoami`. Otherwise it starts the desktop app, waits until it answers (default 30 s), and prints `Loom started: URL (pid N)`. Stderr names what it started: `loom: starting LABEL (pid M)`. Details in [`up` in detail](#up-in-detail). |
| `whoami` | Prints the agent ID the token acts as (`agent` for the legacy root token). |
| `list [--json]` | One tab-separated line per pane: `id kind status[(exit)] input:OWNER by:CREATOR watched:A,B\|- group:G\|- title`. `--json` adds `owner`, `ownerAgent`, `generation`, `dirty`, `inputRevision`, `createdByAgent`, `watchingAgents`, `exitCode`. Capture panes also have `target`, and ETH panes have `filter`, `display`, `decodeAs` and `capture`, the pcapng path. |
| `open shell [--group L]` | Local login shell. Prints the new ID (`--json` prints the pane record). |
| `open ssh HOST [--group L]` | OpenSSH with the user's config and known hosts. HOST is an alias or `[user@]host`. Missing HOST: exit 2. |
| `open uart DEVICE [--baud N] [--group L]` | Serial port. Baud defaults to 115200 and must be 50–4000000. A missing device gives exit 1 (`No serial device at …`). |
| `open can [IFACE\|sim] [--group L]` | Read-only CAN. With no target it opens the simulator. See [terminals.md](terminals.md#can-panes). |
| `open eth [IFACE\|sim\|file:/ABS] [--filter BPF] [--display F] [--decode-as R] [--group L]` | Read-only decoded Ethernet. With no target it opens the simulator. `--filter`, `--display` and `--decode-as` on another kind give exit 2. See [eth.md](eth.md). |
| `read ID [--cursor N\|end] [--wait MS] [--follow] [--raw] [--json]` | Prints retained output from cursor N (default 0, all retained output). `--cursor end` prints only new output. `--wait MS` long-polls once. `--follow` streams until the pane ends. The next cursor goes to stderr as `cursor: N`. A warning appears if output before your cursor was dropped. |
| `read ID --until TEXT [--cursor N\|end] [--timeout S]` | Prints output until TEXT appears (default 30 s). Exit 4 on timeout or if the pane ends first. Can't be combined with `--follow`. |
| `watch [ID ...]` | Replaces *your* observation list and prints it. No IDs clears it. Other agents' lists don't change. |
| `take ID` | Takes the input lease. Refused (exit 3) while the user or another agent holds it, while the user's typing isn't marked ready, or briefly while earlier input is `draining`. On `can` and `eth` panes it gives exit 1 (`… capture is read-only`). |
| `release ID` | Releases the lease you hold now. A lease that changed meanwhile isn't released. |
| `send ID TEXT…` / `send ID -` / `send ID --key K` | Writes literal text with no Enter. Several arguments are joined with spaces. `-` reads stdin, which allows multi-line text. Keys: `enter tab esc backspace up down left right ctrl-c ctrl-d ctrl-z ctrl-u ctrl-l`. Needs your current lease, otherwise exit 3. |
| `run ID COMMAND… [--expect TEXT] [--timeout S] [--raw]` | Submits one line plus Enter, once. Newlines are refused (exit 2); use `send -` instead. With `--expect`, it waits (default 30 s) for TEXT in output *after* the submission, then prints that output. Exit 4 on timeout. |
| `close ID` | Closes a pane you opened, unless the user or another agent holds its input (exit 3). Other panes give exit 1 (`An agent closes only panes it opened`). |
| `eth list\|show\|stats\|export …` | Packet analysis. See [eth.md](eth.md#analyze-a-recording). With a file argument, no server is needed. |

## `up` in detail

| Situation | Result |
|---|---|
| Session file's server answers `whoami` | Reuse it. Exit 0 `Loom running` |
| `LOOM_URL` is set | Only check that URL with `LOOM_AGENT_TOKEN` or the matching session token. Exit 0, or exit 1 (`up starts no app when LOOM_URL is set`) |
| Session file names a live pid that doesn't answer | Exit 1 (`… does not answer …; up does not start a second one`). Check it with the user |
| Session file is stale (pid gone) or missing | Start the app (below) |
| Port held by a program that isn't this Loom | Wait 3 s in case Loom is starting, then exit 1 (`Port N … is in use …`) |
| App exits non-zero | After a 3 s grace period, in case another instance won a start-up race, exit 1 with the exit code. A program that can't be started fails at once |
| No answer by `--timeout` | Exit 4 |

App order: `LOOM_APP`. On macOS, `dist/Loom.app`, then `/Applications/Loom.app`. Otherwise `node desktop/main.mjs`. An app bundle is started with `open -a`, which doesn't pass environment variables. So when any workspace setting is non-default (`LOOM_PORT`, `LOOM_SESSION_FILE`, `LOOM_AGENT_TOKEN`, `LOOM_BROWSER_TOKEN`, `LOOM_CAPTURE_DIR`, `LOOM_RETAIN`, `LOOM_MAX_PANES`, `LOOM_DEFAULT_SHELL`), `up` starts `node desktop/main.mjs` with the current environment instead. Other apps are started detached, with the current environment, so the window outlives the CLI. The desktop app is single-instance per session file and port.

## Output formats

- Output is plain text with terminal control sequences removed. `--raw` keeps them.
- `run --expect` prints the echoed command as well as its output. Choose TEXT that the echo doesn't contain. For example, `run 3 "printf 'DONE_%s\n' 42" --expect DONE_42` matches only `DONE_42` in the output.
- Lifecycle notices inside a pane look like `[loom] …`, for example `[loom] Recording every packet to …` or `[loom] serial port … reopened; take input again`.

## Exit codes and common errors

| Exit | Typical message | Meaning |
|---|---|---|
| 1 | `No agent token: set LOOM_AGENT_TOKEN or start the server to write …` | No session file. Run `up`, or set `LOOM_SESSION_FILE` to the one you were given. |
| 1 | `Cannot reach Loom at http://…: ECONNREFUSED` | The session file is stale or the server is stopped. Run `up`. |
| 2 | `The saved agent token belongs to …, not …` | `LOOM_URL` points to another server. Set its `LOOM_AGENT_TOKEN`. |
| 2 | `LOOM_URL must be a loopback http origin …` | Only loopback URLs are allowed. |
| 3 | `The user owns input on pane N; keep observing` | Don't retry. Report it to the user. |
| 3 | `Take input on pane N first` | `take` first. |
| 3 | `Agent X owns input on pane N; keep observing` | Another agent holds the pane. |
| 3 | `The user typed in this pane and has not marked it ready …` | The user must release it as ready in the UI. |
| 3 | `Input is still draining (…); retry shortly` | Retry `take` after a short pause. |
| 3 | `ETH capture is read-only` (from `send`/`run`) | Capture panes never take input. |
| 4 | `Timed out waiting for "…"` / `Pane N ended before "…" appeared` | No match. Inspect with `read`. |
