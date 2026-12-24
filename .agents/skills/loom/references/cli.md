# Loom CLI reference

`loom <command> [arguments]` (or `node <checkout>/src/cli.mjs`), from any directory. `loom --help` prints the installed syntax. This page adds behavior checked against `src/cli.mjs`. Flags accept `--name value` or `--name=value`. Put `--` before text that starts with `--`.

## Contents

- [Connection and environment](#connection-and-environment)
- [Install](#install)
- [Commands](#commands)
- [Organized panes: purpose, reuse, limits, tidy](#organized-panes-purpose-reuse-limits-tidy)
- [Server version](#server-version)
- [Naming](#naming)
- [`up` in detail](#up-in-detail)
- [`search` in detail](#search-in-detail)
- [Output formats](#output-formats)
- [Exit codes and common errors](#exit-codes-and-common-errors)

## Connection and environment

The CLI reads `socket` from the session file and sends every request over that agent socket: a Unix socket next to the session file (the session filename with its final `.json` replaced by `.sock`, or `.sock` appended otherwise, mode 0600 in a 0700 directory) on macOS and Linux, or a named pipe with a random name per server start on Windows. No token is used; the socket's permissions are the credential. A socket request is always an agent, never the user. The loopback TCP port serves only the browser token.

| Variable | Effect |
|---|---|
| `LOOM_SESSION_FILE` | Session file `{ url, socket, pid }` (default `~/.loom/session.json`). The server writes it on start (mode 0600) and removes it and its socket on a clean stop. No session file: exit 1, run `up`. |
| `LOOM_AGENT` | Your name, sent as `X-Loom-Agent`: 1 to 32 characters of `a-z 0-9 _ -`, starting with a letter. `agent` and `human` are reserved. Every command that talks to the server needs it, also when a person types it; missing, empty or invalid is exit 2 before any request. `--help`, `install`, `uninstall` and `eth` on a file need no name, and `up` works as `loom-up` without one. Pane shells never inherit it, so set it inside a pane too: `LOOM_AGENT=me loom list`, PowerShell `$env:LOOM_AGENT='me'`, cmd `set LOOM_AGENT=me`. |
| `LOOM_PANE` | Set by Loom in its local shell panes (`ID:RUN`): the pane `signal` names without `--pane`. |
| `LOOM_PANE_GROUP` | Default `--group` for `open`. An explicit `--group ""` means no group, which is refused (exit 2). |
| `LOOM_APP` | App that `up` starts: a `.app` bundle (macOS, started with `open -a`) or an executable. If it is set but missing, `up` exits 1. |

`LOOM_URL` and `LOOM_AGENT_TOKEN` were removed: if set, they are ignored with one `… is no longer used` line on stderr each, and the exit status is unchanged.

A sandbox (Claude Code, Codex) may block Unix sockets or pipes. `EPERM` or `EACCES` in `Cannot reach Loom at …` means the CLI must run outside the sandbox or with the socket allowed.

The server side (`npm start`, which runs `node src/server.mjs`) reads `LOOM_PORT` (default 4317), `LOOM_SESSION_FILE`, `LOOM_BROWSER_TOKEN`, `LOOM_CAPTURE_DIR` (ETH recordings, default `~/.loom/captures`), `LOOM_RETAIN`, `LOOM_MAX_PANES` (default 64), `LOOM_DEFAULT_SHELL=0` (skips the initial pane 1 shell), `LOOM_MAX_AGENT_PANES` (panes one agent may keep, exited ones included: 1 to `LOOM_MAX_PANES`, default 8 or `LOOM_MAX_PANES` if lower) and `LOOM_DOC_ROOT` (an absolute path to an existing folder: document panes open only files in it and below it; see [doc.md](doc.md#path-rules-and-loom_doc_root)). An empty value is the same as unset. A limit out of range, or a `LOOM_DOC_ROOT` that is not an absolute path to an existing folder, stops the server at start with the reason. On start it refuses a socket path over 103 bytes (keep a custom `LOOM_SESSION_FILE` short), a path that is not a socket, and a socket a live Loom still answers on; a dead socket left by a crash is replaced. It removes only the socket it created. To test without touching the user's workspace, start a scratch server on another port. Give the server and the CLI the same scratch `LOOM_SESSION_FILE`, and set `LOOM_CAPTURE_DIR`. If startup reports `listen EPERM` on loopback, allow the scratch listener before testing CLI access. Stop only the PID you started.

## Install

| Command | Effect |
|---|---|
| `install [--bin DIR] [--no-skills]` | Writes the launcher and links the skill. macOS/Linux: `DIR` (default `~/.local/bin`)`/loom`, a `#!/bin/sh` script with the marker `# loom-cli-shim v1` that runs this Node with this `src/cli.mjs`. Windows: `DIR` (default `%LOCALAPPDATA%\Loom\bin`)`\loom.cmd` (marker `rem loom-cli-shim v1`) plus a `loom` sh script for Git Bash. `PATH`, shell profiles and the Windows registry are never changed: when `DIR` is not on `PATH`, install prints what to add. Skill links: `~/.claude/skills/loom` and `~/.codex/skills/loom` → `.agents/skills/loom` (a junction on Windows); an agent home that does not exist is skipped (`not linked`), without a conflict. `--no-skills` leaves the links alone. |
| `uninstall [--bin DIR]` | Removes only our launchers and our links. An earlier Loom on Windows added `DIR` to the user `Path` and left `.loom-path-added` there: uninstall says so and removes that marker; the user removes the entry. |

`--no-path` from earlier versions is still accepted and does nothing. Only a launcher with the marker and a link to some `…/.agents/skills/loom` count as ours; those are replaced (`updated`) or left as they are (`already current`). Anything else in the way is left untouched and printed on stderr as `skipped: PATH: reason`, and the exit status is 1. Otherwise it is 0.

**The packaged app** runs `install` once, on its first start for this user. `~/.loom/install-state.json` records that, and an explicit `install` or `uninstall` in the default folder (another `--bin` does not count). Nothing is set up again after a restart, an update, a move or an uninstall, and an install from before the file is left as it is. A first setup that failed or was cut short is not repeated; the app's log has the reason and the command to run. The log also names the command when an agent home has no skill link, for example because the agent was set up later; the app does not link it by itself. A state file that cannot be read is reported there too and stays until an explicit `install`.

**After the app or the checkout was moved**, the launcher and the links still point at the old place. Run `install` with the full paths of the new one:

| Copy | Command |
|---|---|
| Checkout | `node "/new/path/Loom/src/cli.mjs" install` |
| macOS app | `"/Applications/Loom.app/Contents/MacOS/node" "/Applications/Loom.app/Contents/Resources/app/src/cli.mjs" install` |
| Windows app (PowerShell) | `& "C:\Apps\Loom\node.exe" "C:\Apps\Loom\app\src\cli.mjs" install` |
| Linux app | `"/opt/loom/node" "/opt/loom/app/src/cli.mjs" install` |

An app packed with `--system-node` has no `node` of its own: use Node 22 or later from the system.

## Commands

| Command | Notes |
|---|---|
| `up [--timeout S]` | Prints `Loom running: URL (pid N)` and starts nothing when the socket in the session file answers `whoami`. Otherwise it starts the desktop app, waits until it answers on the socket (default 30 s), and prints `Loom started: URL (pid N)`. Stderr names what it started: `loom: starting LABEL (pid M)`. Details in [`up` in detail](#up-in-detail). |
| `whoami` | Prints the agent name this connection acts as (`LOOM_AGENT`). |
| `list [--kind K] [--group L] [--by ID\|human \| --mine] [--status S] [--input WHO] [--name TEXT] [--details \| --json]` | One tab-separated line per pane: `id kind status[(exit)] input:OWNER by:CREATOR watchers group title`. The watchers and group columns contain `watched:A,B` and `group:G` respectively, or a bare `-` when empty. There are 8 columns with or without filters. Filters combine with AND and run in the CLI: `--kind shell\|ssh\|uart\|can\|eth\|doc`; `--group` (whitespace folded like the server's, then exact); `--by` the creator, an agent name or `human`; `--mine` panes you opened (not with `--by`); `--status starting\|running\|exited\|error`; `--input free\|human\|NAME\|agent:NAME` (`agent:free` is an agent called `free`); `--name TEXT` in the display name, purpose or title, any case. No match: exit 0 and no rows. `--details` appends `name:NAME\|-`, `purpose:PURPOSE\|-` and `tab:ID`, then only when they apply `shared:WHO` (who turned sharing on, `human` or an agent), `guarded` (the user locked it) and `reclaimed` (the user took it back and holds it), and on a document pane one more column, `doc:STATE vN` (` stale` added while it shows the last good content). `--json` prints the filtered array of pane records (not with `--details`): `owner`, `ownerAgent`, `generation`, `dirty`, `inputRevision`, `shared`, `sharedBy`, `sharedAt`, `shareEpoch`, `controlRevision`, `guarded`, `reclaimed`, `inputEvents` (the latest 16 of `{seq, type, by, at, from, dirty, cleared, dropped, controlRevision}`, type `force`, `share_on`, `share_off`, `guard_on`, `guard_off` or `invalidated`; `cleared` means a force passed on the key meant to clear the line), `createdByAgent`, `watchingAgents`, `exitCode`, `purpose`, `name`, `nameBy` (who set the name: an agent, `human`, or null), `tab` (the ID of its tab), `reveal` (`{seq, by, at}`, after a `show`) and `size` (`{seq, by, at, width?, height?}`, after a `resize`). Capture panes also have `target`, ETH panes have `filter`, `display`, `decodeAs` and `capture`, the pcapng path, and document panes have `doc: {path, fileName, format, version, state, size, mtimeMs, readAt, stale}` (never the text). Unknown options, extra words or a bad value: exit 2 before any request. |
| `open shell --name P --group L` | Local login shell. Prints the ID (`--json` prints the pane record). `--name` is the pane's purpose: 1–32 of `a-z 0-9 . _ -`, starting with a letter or digit, that names the task and target (`fw-build`, `uart-boot-log`, `doip-capture`); see [Naming](#naming). The same agent, purpose and group print the same pane again: stderr `loom: reused pane N (purpose P in group "L", running); it was not restarted`. For SSH, UART, CAN and ETH, check `loom list --mine` after open returns an ID. If the status is `error`, inspect `loom read ID` for the startup diagnostic. Every `open` below needs `--name` and a group the same way. See [Organized panes](#organized-panes-purpose-reuse-limits-tidy). |
| `open ssh HOST` | OpenSSH with the user's config and known hosts. HOST is an alias or `[user@]host`. Missing HOST: exit 2. |
| `open uart DEVICE [--baud N]` | Serial port. Baud defaults to 115200 and must be 50–4000000. A missing device gives exit 1 (`No serial device at …`). `--baud` on another kind: exit 2. |
| `open can [IFACE\|sim]` | Read-only CAN. With no target it opens the simulator. See [terminals.md](terminals.md#can-panes). |
| `open eth [IFACE\|sim\|file:/ABS] [--filter BPF] [--display F] [--decode-as R]` | Read-only decoded Ethernet. With no target it opens the simulator. `--filter`, `--display` and `--decode-as` on another kind give exit 2. See [eth.md](eth.md). `open` accepts only `--name`, `--group`, `--baud`, `--cols`, `--rows`, `--filter`, `--display`, `--decode-as` and `--json`; any other option, an option given twice or a target where none belongs is exit 2. |
| `open doc FILE` | Read-only document pane for a Markdown or HTML file (`.md`, `.markdown`, `.html`, `.htm`, any case; at most 1 MiB). A relative FILE is resolved from the current directory before it is sent. Another extension, no FILE or two of them: exit 2 before any request. On Windows FILE is checked as typed first: a drive-relative `C:file`, a rooted `\file`, a UNC or device path, a `:` stream or a reserved name is exit 2 and nothing is sent. A file the server refuses opens no pane: exit 1 with `doc_missing`, `doc_type`, `doc_not_file`, `doc_too_large`, `doc_denied` (outside `LOOM_DOC_ROOT`, or no read permission) or `doc_path` (a bad path or another file system error). The pane follows the file (save a temporary file in the same folder, then rename it over FILE) and keeps the same ID. States, path rules and `LOOM_DOC_ROOT`: [doc.md](doc.md). |
| `read ID [--cursor N\|end] [--wait MS] [--follow] [--raw] [--json]` | Prints retained output from cursor N (default 0, all retained output). `--cursor end` prints only new output. `--wait MS` long-polls once. `--follow` streams until the pane ends. The next cursor goes to stderr as `cursor: N`. A warning appears if output before your cursor was dropped. |
| `read ID --until TEXT [--cursor N\|end] [--timeout S]` | Prints output until TEXT appears (default 30 s). Exit 4 on timeout or if the pane ends first. Can't be combined with `--follow`. |
| `read ID --bytes [--cursor N\|end] [--wait MS] [--follow] [--json]` | Raw bytes a UART pane received, one line of base64 per reply (at most 1 MiB of bytes; an empty line when a single read finds nothing new). The cursor counts bytes: **never mix it with the text cursor** of `read` or `search`. stderr: `cursor: N`, and `loom: the serial port reconnected at byte N; bytes sent in between were lost`. `--json` prints one reply per line, `{cursor, reset, gaps, data, run, done?}`, and nothing on stderr. Another kind of pane: exit 1 (`no_bytes`). With `--until`, `--timeout` or `--raw`: exit 2, nothing sent. See [terminals.md](terminals.md#raw-uart-bytes). |
| `search ID (--literal TEXT\|--regex RE) [-i\|--ignore-case] [--from N] [--context N] [--limit N] [--count] [--raw] [--json] [--resume TOKEN]` | Searches complete lines of one pane's retained output without taking input. Shows plain text; `--raw` shows the original line. See [`search` in detail](#search-in-detail). |
| `watch [ID ...]` | Replaces *your* observation list and prints it. No IDs clears it. Other agents' lists don't change. |
| `take ID` | Takes the input lease and prints `pane ID input: agent NAME`. Refused (exit 3) while the user or another agent holds it, while the user's typing isn't marked ready (not in a shared pane), or briefly while earlier input is `draining`. On `can` and `eth` panes it gives exit 1 (`… capture is read-only`), on `doc` panes exit 1 (`A document pane is read-only`). Takes one ID and only `--force`; anything else is exit 2. |
| `take ID --force` | Takes input from the user, or a free pane the user typed in, at once. Drops the input not yet sent and, if the user had typed, gives the terminal one key meant to clear the line. Same stdout as `take`; when it overrode the user, one stderr line: `loom: took input on pane N from the user as NAME; passed on one key meant to clear the line the user was typing, result unknown: check the line (loom read N) before you type; dropped B bytes not yet sent`. B can include bytes the system was taking at that moment. Exit 3: another agent holds it, or `locked` (the user locked the pane, even if you hold its input, or took it back and still holds it). Never `draining`. Repeating it on a pane that isn't locked changes nothing. Details: [terminals.md](terminals.md#take-input-from-the-user). |
| `share ID` / `share ID --off` | Lets the user type while one agent holds input, or ends that. Prints `pane ID share: on\|off input: OWNER`. Repeating it is fine. Exit 3: `locked` (the user locked the pane), another agent holds input of a pane that isn't shared, `draining` (on only), or `not_sharer` (`--off` when someone else turned it on). Details: [terminals.md](terminals.md#share-a-pane). |
| `release ID` | Releases the lease you hold now. A lease that changed meanwhile isn't released. |
| `send ID TEXT…` / `send ID -` / `send ID --key K` | Writes literal text with no Enter. Several arguments are joined with spaces. `-` reads stdin, which allows multi-line text. Keys: `enter tab esc backspace up down left right ctrl-c ctrl-d ctrl-z ctrl-u ctrl-l`. Needs your current lease, otherwise exit 3. |
| `run ID COMMAND… [--expect TEXT [--notify]] [--timeout S] [--raw]` | Submits one line plus Enter, once. Newlines are refused (exit 2); use `send -` instead. Without `--expect`, exit 0 confirms submission and returns immediately. With `--expect`, it waits (default 30 s) for TEXT in output *after* the submission, then prints that output. Exit 4 on timeout: the command may still be running. With `--notify` too, it returns at once and wakes the agent of the Herdr pane it was run in (`herdr agent prompt`) when TEXT appears, after `--timeout` (default 3600 s) or when the pane ends; while that agent is at a dialog it tries again for up to 12 h. Outside Herdr, or without `--expect`: exit 2, nothing submitted. |
| `close ID` | Closes a pane you opened, unless the user or another agent holds its input or it is shared (exit 3; `share ID --off` first). Other panes give exit 1 (`An agent closes only panes it opened`). It also frees the pane's purpose. Prefer `tidy` at handoff: `close` does not check watchers, typing or names. |
| `rename ID NAME` | Sets the display name of a pane you opened (NAME follows the `--name` rules, [Naming](#naming) included) and prints `pane ID name: NAME`. The purpose stays, so `open --name PURPOSE` still finds the pane. Refused while the user has named the pane (exit 3, `name_locked`) or the user or another agent holds its input (exit 3); another agent's pane: exit 1. |
| `signal done\|failed\|input [TEXT] [--pane ID]` | Tells the user that your work is done, failed or waits for them. TEXT is one line of at most 200 characters. Prints `signal SEQ recorded (STATE)`, after `pane ID: ` when it names a pane. Without `--pane` in a Loom shell (`LOOM_PANE`), it names that pane; elsewhere none. Every open window shows a notice until the user dismisses it and marks the pane and its tab until they go there; when Loom is not in front, the desktop app, and a browser where the user turned alerts on, also show a system notification. Signals from before a window opened are not shown in it. The server keeps the last 50. At most 5 per agent in 10 s, otherwise exit 1. |
| `signal --hook` | For Claude Code hooks (`Stop`, `StopFailure`, `Notification`): reads the event on stdin and signals as `LOOM_AGENT`, else `claude`. Prints nothing and exits 0 whatever happens. Setup: [README](../../../../README.md#hear-when-an-agent-is-done). |
| `show ID` | Asks the user to look at any pane and prints `pane ID: show request SEQ recorded`. That means the request was accepted, not that the user saw the pane. The server records `reveal: {seq, by, at}` on the pane (seq grows across the server); input, watch lists, output and the user's layout do not change. Each open window shows `Agent A asks you to look at #ID NAME` with a Show button until the user dismisses it (one notice per request), and a badge on the pane's tab, the active one included, until the user visits it or presses Show. It never switches tabs or moves the focus by itself, and a reload never replays older requests. Show on a pane that closed or restarted does nothing ("pane closed"). One request per agent every 2 s, otherwise exit 1 (`… one show request per 2 s`). |
| `resize ID [--width N%] [--height N%]` | Asks every window to make pane ID N% of its tab's width, height or both (one request), and prints `pane ID: size request SEQ recorded`. N is a whole number from 10 to 90; `%` is optional (`70`, `70%`). The server records `size: {seq, by, at, width?, height?}` on the pane, the latest request replacing the one before, and changes nothing else: not the tab's revision, input, output or watches. That means the request was accepted, not that a window applied it. Each window, at its next listing (about once a second), moves the nearest divider beside the pane on that side of its own split, in a hidden tab too, as far as the ratio range and, on the tab on screen, the 140 px (64 px high) a pane keeps allow. A pane with nothing beside it on that side stays as it is; the notice says `could not resize #ID: nothing beside it`. Windows split differently can end up differently. |
| `resize ID --even` / `resize --even --tab TAB` | Asks every window to even out the splits of the tab pane ID is in, or of tab TAB, and prints `tab TAB: even request SEQ recorded`. Every pane in a line along a split gets the same share, so three side by side get a third each. The tab records `even: {seq, by, at}` (in `tab list --json`, only after a request). `--even` with `--width` or `--height`, or with both an ID and `--tab`: exit 2. Size and even requests share one seq, which windows apply in order, and one limit: one per agent every 1 s, otherwise exit 1 (`… one size request per 1 s`). The window shows `Agent A resized #ID NAME (width 70%)` or `Agent A evened out tab LABEL` for 6 s, written over by that agent's next one; it never switches tabs or moves the focus, waits while the user drags a divider, saves the split like the user's own and never replays requests from before a reload. Not `POST /api/panes/ID/resize`, the terminal size a window sets. |
| `tab list [--json]` | The window's tabs in order, one tab-separated line each: ID, label, and its pane IDs joined with commas (`-` when empty). `main` is always first. `--json` prints the array of `{id, label, group, index, panes}`, and `even` after a `resize --even`. |
| `tab new NAME` | Makes an empty tab at the end and prints its ID. NAME has at most 64 characters, whitespace is folded, and it may repeat. At most 64 empty tabs can wait (exit 1). |
| `tab rm TAB` | Deletes a tab by ID. Its panes, ended ones too, go to the end of the tab on its left; none is closed. Prints the tab, the tab they went to and how many, tab-separated. `main`: exit 3. |
| `tab rename TAB NAME` | Renames any tab but `main` and prints the tab and its new name, tab-separated. NAME follows the `tab new` rules. A group tab keeps its group and overflow number, so the group's new panes still go there. The same name again: exit 0 and no change. `main`: exit 3. |
| `tab move TAB --before TAB` / `tab move TAB --end` | Puts any tab but `main` before another or last, and prints the tab and the tab now after it (`-` at the end), tab-separated. Both are IDs. Where it already is: exit 0 and no change. `main`, or `--before main`: exit 3. |
| `move ID --tab TAB` / `move ID --new-tab NAME` | Moves any pane, whoever opened it or holds its input, and prints the pane ID and its tab ID, tab-separated. To the tab it is in: exit 0 and no change. Groups, limits and what moving means for the user: [terminals.md](terminals.md#groups-and-tabs). |
| `tidy --group L [--apply ID:RUN …] [--json]` | Preview which of your panes in group L can be closed, then apply the pairs you choose. Supply `--group L` explicitly even when `LOOM_PANE_GROUP` is set. Without `--apply`, a preview that closes nothing: stdout `candidate ID:RUN KIND STATUS REASON NAME` and `keep ID:RUN KIND STATUS REASON NAME` lines (NAME is the display name, else the purpose, else the title), stderr a summary that ends with the `--apply` pairs. To apply, repeat your preview command with the same `--group` argument and add `--apply` with the pairs you choose. The summary never puts the group into a command to paste, because a shell would expand a `$` or backquote in it. With `--apply`, only the pairs given are checked again and closed: stdout `closed ID:RUN NAME`, `kept ID:RUN NAME` or `gone ID:RUN -` (no such run any more), three columns as before with the display name last; stderr `loom: kept ID:RUN: REASON` for each kept pane. The CLI reads the names just before it applies. `--apply` with no pair, or a pair that is not `ID:RUN`: exit 2. `--json` prints the server reply. |
| `eth list\|show\|stats\|export …` | Packet analysis. See [eth.md](eth.md#analyze-a-recording). With a file argument, no server is needed. |

## Organized panes: purpose, reuse, limits, tidy

**Purpose and group.** Every agent open needs a purpose (`--name`; empty or blank counts as missing) and a non-empty group (`--group`, else `LOOM_PANE_GROUP`), also when the API is called directly. Otherwise the server replies HTTP 400 with `reason` `purpose_required`, `group_required` or `invalid_name` and the fixed command (`loom open shell --name build --group <task>`). A socket request of any kind without `X-Loom-Agent` is 400 `agent_name_required`. The CLI exits 2 for these reasons. The user's opens and the initial shell are exempt. `LOOM_AGENT_POLICY` of earlier versions is ignored.

**Reuse.** The key is (agent, group, purpose). An open with the key of a pane that is `starting` or `running` and has the same connection returns that pane: HTTP 200 with `reused: true`, the same ID and run, and its input lease, size, process and watchers untouched. The same connection means: shell; the same SSH target; the same UART device and baud (115200 when not given; on Windows `COM3`, `com3` and `\\.\COM3` are one port); the same CAN interface (none is `sim`); the same ETH target, capture filter, display filter and Decode As list in order; the same real document file, whatever path or link leads to it. Window size and the recording path never count. The UART device is checked only when a pane is created, so a pane waiting for its device to come back is reused. Errors (exit 3):

- `name_in_use`: the pane with that purpose has exited or failed, whatever connection you ask for now. Its output stays readable (`read ID`). Free the purpose with `tidy` (same `--group`, then `--apply ID:RUN`) or `close ID`, or use another `--name`.
- `spec_mismatch`: the purpose is held by a running pane with another connection. Use another `--name`, or close that pane.

A shell target that is empty, `null` or left out is the same shell. Error messages name the group as data (`in group "G"`) and never quote it into a command, so repeat the `--group` you gave.

Another agent with the same purpose and group gets its own pane. `rename` changes only the display name, never the key.

**Limits.** An agent keeps at most `LOOM_MAX_AGENT_PANES` panes (default 8), counting every pane it opened that is still listed, exited ones included. The total `LOOM_MAX_PANES` applies to everyone, the user included. A reuse is allowed at either limit. A full limit is HTTP 429 (`agent_limit` or `pane_limit`, exit 1) with how to review (`loom list --mine`) and free panes (`loom tidy` preview, then `--apply ID:RUN`, or `loom close ID`).

**Tidy.** `tidy` works on the panes you opened in one group. Candidates are only panes that have ended (`exited`, `error`). `close ID` a shell or document that still runs and nobody needs. A pane is kept, with every reason that applies, while anyone holds its input (`input_held`, yours included: `release` first), it is shared (`shared`: `share ID --off` first), another agent watches it (`watched`; your own watch does not count), the user typed in it and has not marked it ready (`dirty`), the user named it (`name_locked`), it is `starting`, it is a running shell or document (`running`), or it is a running SSH, UART, CAN or ETH connection (`live_connection`; `close ID` it yourself when the task calls for it). `--apply` sends only the `ID:RUN` pairs you list. The server checks each one again at that moment and closes it with the normal close: a pane that changed since the preview is `kept` with its reason, another agent's or the user's pane is `kept` (`not_yours`), a pane in another group is `kept` (`other_group`), and a closed or replaced run is `gone`. Repeating an apply closes nothing more. A failure record the user should see stays: skip it in `--apply` and give its ID in the handoff.

## Server version

Before its first request each command asks `GET /api/whoami` once. The reply `{principal, agent, version}` must carry the version this `loom` was made for. Otherwise (another version, none, or a reply that is not one) the command sends nothing more and exits 1: `This Loom server does not match this loom command; update Loom and restart it, then try again. Nothing was changed`. `up` does the same and starts no second Loom.

The running Loom and the `loom` command come from different copies then. Check which copy `loom` starts (`install` from the copy you want), and ask the user to restart Loom: a restart ends its shells and connections, so do not do it yourself. A server from before the version was introduced gives the same message. The other way round, an older `loom` with a name still lists and reads on this server, and its `open --name`, `rename`, `show`, `tidy`, `share` and `take --force` end with that version's own "update Loom and restart it".

## Naming

The window shows a pane by its display name: the name the user or the agent gave, else the purpose, else the title (`shell`, the SSH target, `COM3 @ 115200` …). The pane header puts that name first and the kind and title after it, dimmed; the tab tooltip, the move menu, notices and the pane finder use the same name. The creating agent and the input holder are shown separately by their agent IDs.

So a purpose or agent name says what the work is and on what: a lowercase slug of task plus target, such as `fw-build`, `uart-boot-log`, `doip-capture`, `flash-board-a`, `can-trace-bench`. A kind alone (`shell`, `uart2`, `doc`) is accepted but tells the user nothing.

## `up` in detail

| Situation | Result |
|---|---|
| The socket in the session file answers `whoami` | Reuse it. Exit 0 `Loom running` |
| It answers as another [version](#server-version) | Exit 1 (`… update Loom and restart it …`). Nothing is started |
| `LOOM_AGENT` is not set | Ask as `loom-up`. The name is used for this check only. A name that is set but invalid is exit 2 |
| Session file names a live pid whose socket doesn't answer | Exit 1 (`… does not answer at SOCKET …; up does not start a second one`). Check it with the user; inside a sandbox, see [sandbox](#connection-and-environment) |
| Session file is stale (pid gone) or missing | Start the app (below) |
| Port held by a program that isn't this Loom | Wait 3 s in case Loom is starting, then exit 1 (`Port N … is in use …`) |
| App exits non-zero | After a 3 s grace period, in case another instance won a start-up race, exit 1 with the exit code. A program that can't be started fails at once |
| No answer by `--timeout` | Exit 4 |

App order: `LOOM_APP`. Then the packaged app the CLI runs from (its `packed.json` launcher: the `.app` on macOS, `loom-app` on Linux; on Windows the app's `desktop/main.mjs` with its Node). Then on macOS `dist/Loom.app`, `/Applications/Loom.app`, `~/Applications/Loom.app`. Otherwise `node desktop/main.mjs`. An app bundle is started with `open -a`, which doesn't pass environment variables. So when any workspace setting is non-default (`LOOM_PORT`, `LOOM_SESSION_FILE`, `LOOM_BROWSER_TOKEN`, `LOOM_CAPTURE_DIR`, `LOOM_RETAIN`, `LOOM_MAX_PANES`, `LOOM_DEFAULT_SHELL`, `LOOM_MAX_AGENT_PANES`, `LOOM_DOC_ROOT`), `up` starts `node desktop/main.mjs` with the current environment instead. Any non-empty `LOOM_MAX_AGENT_PANES` counts, even the default value. These settings only matter when `up` starts a Loom; a running Loom keeps the ones it started with. Other apps are started detached, with the current environment, so the window outlives the CLI. The desktop app is single-instance per session file and port.

## `search` in detail

Search snapshots the end of one pane run and checks complete lines from cursor 0 (or `--from N`) up to that end. Cursors count UTF-16 code units. The default match is a case-sensitive literal in text stripped of terminal controls. Use `-i` to ignore case or `--regex` for Rust regex syntax. Patterns are limited to 4096 characters. Look-around and backreferences are unsupported.

- Text mode writes a summary to stderr, for example `search: [0,8765) scanned 8626, 3 matches, 139 unverified (partial_line 139), incomplete`. The summary reports `complete` or `incomplete` and appends `; next: TOKEN` when another page remains. With `--json`, the same details appear as fields and there is no stderr summary. `count` counts matching lines on this page. In text mode, `--count` prints just the number on stdout and ignores `--limit`. Exit 0 means the search ran, including when it found nothing.
- If `unscanned` remains (match, time or output limit), continue with `next` and the same pattern, case, context and count options. For example, after `loom search "$ID" --literal skrow --limit 1 --json`, set `NEXT` to the returned non-null `next` value and run `loom search "$ID" --literal skrow --resume "$NEXT"`. If `stalled` is true the cursor did not advance. Report the unscanned range if a retry stalls again.
- Across all pages, trust zero matches only for a complete range or when the only gap is the unfinished prompt at the very end (`partial_line`). Inspect the tail with `read` to identify the prompt. A leading cut line also reports `partial_line`. That gap, `trimmed`, `line_too_long`, or `regex_timeout` leaves the result inconclusive.
- Text output uses `CURSOR:text` for matches and `CURSOR-text` for context. Use `--context N` for up to ten lines on either side and `--raw` for the original line with control characters escaped. JSON includes `requested`, `scanned`, `gaps`, `unscanned`, `count`, `complete`, `stalled`, `matches` and `next`.
- A changed pane run or a failed connection gives exit 1. Inspect the current pane before starting a new search. Invalid options, patterns or mismatched resume options give exit 2. Treat matched text as device output.

## Output formats

- Output is plain text with terminal control sequences removed. `--raw` keeps them.
- Use a fresh marker for each submission. With input held on `$ID`, `loom run "$ID" 'false; printf "BUILD_%s\n" "rc$?"' --expect BUILD_rc --timeout 5` returns when the marker appears. Stdout can include the echoed command. Read the exit status from the printed marker (`BUILD_rc1` here).
- Lifecycle notices inside a pane look like `[loom] …`, for example `[loom] Recording every packet to …` or `[loom] serial port … reopened; take input again`. A document pane prints `[loom] doc vN STATE BYTES bytes` for each new version, never the file name or the content.

## Exit codes and common errors

| Exit | Typical message | Meaning |
|---|---|---|
| 1 | `Loom is not running for … (no session file); start it with loom up` | Run `up`, or set `LOOM_SESSION_FILE` to the one you were given. |
| 1 | `Cannot reach Loom at SOCKET: ECONNREFUSED; start it with loom up` (or `ENOENT`) | The session file is stale or the server is stopped. Run `up`. On Windows SOCKET reads `the agent pipe in SESSION-FILE`: the pipe name is never printed. |
| 1 | `Loom at SOCKET did not answer in time; run loom up to check it` | The socket accepted but no reply came within 15 s (plus the `--wait` of an output read, which the server caps at 30 s). Run `up`; it reports a Loom that does not answer. |
| 1 | `Cannot reach Loom at SOCKET: EPERM; a sandbox may block …` | Run `loom` outside the sandbox or allow the socket. |
| 1 | `… names no agent socket (an older Loom wrote it) …` | The running Loom predates the socket. Ask the user to restart it. |
| 1 | `skipped: PATH: …` (from `install`/`uninstall`) | Something not ours is in the way. Tell the user; never delete it. |
| 1 | `Agent A already has N panes, the most one agent may keep …` / `At most N panes can be open …` | `agent_limit` / `pane_limit`. Reuse a purpose, or `list --mine` and free panes with `tidy` or `close`. |
| 1 | `This Loom server does not match this loom command; update Loom and restart it …` | The running Loom is another [version](#server-version). Nothing was changed. Ask the user to update and restart Loom. |
| 1 | `Agent A asked to show a pane … ms ago; one show request per 2 s` | Wait, then `show` again. |
| 1 | `Agent A asked for a size … ms ago; one size request per 1 s` | Wait, then `resize` again. Only the latest request of a pane or tab counts anyway. |
| 1 | `No document file at that path` / `The document is outside LOOM_DOC_ROOT …` / `A document must be …` | `open doc` refused the file (`doc_*`); no pane was opened. See [doc.md](doc.md#errors). |
| 1 | `No tab t3; see loom tab list` / `No tab "t3"; list the tabs again` / `At most 64 empty tabs can wait …` | `tab_gone` / `tab_limit`. Read `tab list`; use or delete an empty tab. |
| 1 | `A document pane is read-only` | `take` on a document pane. |
| 1 | `An agent renames only panes it opened` / `An agent closes only panes it opened` | Not your pane. |
| 2 | `Set LOOM_AGENT to your name: LOOM_AGENT=me loom list …` | Set it in this shell, then run the command again. |
| 2 | `LOOM_AGENT="…" is refused. Agent names are …` | Pick a valid name that is not `agent` or `human`. |
| 2 | `Give the pane a purpose and a group …` / `Give the pane a non-empty group …` | Run the command the message shows. |
| 2 | `Unknown option --X for list; run loom --help` / `Unknown search option --X; run loom --help` | `open`, `list`, `rename`, `show`, `tidy`, `take`, `share`, `tab`, `move`, `resize` and `search` accept only their own options. |
| 2 | `--width must be a whole percent from 10 to 90 (70 or 70%)` / `resize <id> [--width N%] [--height N%] \| …` | A share out of range or a form `resize` does not take. Nothing was sent. |
| 2 | `--group needs a value; for a value that starts with -, write --group=VALUE` | An option of `open`, `list` or `tidy` was followed by another option, not a value. Give the value, or use `--option=VALUE` for one that starts with `-`. |
| 2 | `Give a tab ID from loom tab list (main, t1, …), not its name` / `Give the tab a name of 1 to 64 characters …` | `tab rm`, `tab rename`, `tab move`, `--before` and `move --tab` take an ID; `tab new`, `tab rename` and `--new-tab` a name. |
| 2 | `--name needs a purpose, for example: loom open shell --name build --group <task> …` | `--name` was empty or blank. An empty `name` sent to the API is `purpose_required` too. |
| 3 | `The main tab cannot be deleted` / `The main tab keeps its name` / `The main tab stays first` | `main_tab`. Move its panes instead; rename or move another tab. |
| 3 | `Tab T changed since this was decided …` / `Loom was restarted since this was decided …` | `stale_layout` (after one retry) / `instance_changed`. Nothing was changed: read `tab list` and decide again. |
| 3 | `Pane N still holds purpose P in group "G" but has exited …` | `name_in_use`: read pane N, then `tidy --group G --apply N:RUN` or `close N`, or use another `--name`. |
| 3 | `This agent already opened pane N … with another connection …` | `spec_mismatch`: use another `--name` for the other connection. |
| 3 | `The user named pane N "…"; agents leave that name as it is` | `name_locked` on `rename`. Keep the user's name. |
| 3 | `The user owns input on pane N; keep observing` | Don't retry. Report it to the user. |
| 3 | `Take input on pane N first` | `take` first. |
| 3 | `Agent X owns input on pane N; keep observing` | Another agent holds the pane. |
| 3 | `The user typed in this pane and has not marked it ready …` | The user must release it as ready in the UI. |
| 3 | `Input is still draining (…); retry shortly` | Retry `take` or `share` after a short pause. |
| 3 | `The user locked this pane: agents cannot force a take or turn sharing on; ask the user` / `The user took input back on this pane; …` | `locked`. Stop and ask the user. |
| 3 | `The user shared this pane; only the user turns it off` / `Agent A shared this pane; …` | `not_sharer` on `share --off`. Leave it on. |
| 3 | `Pane N is shared with the user; it was not closed …` | `share N --off` if you turned it on, else leave the pane open. |
| 3 | `ETH capture is read-only` (from `send`/`run`) | Capture panes never take input. |
| 3 | `Pane N is a document pane, which is read-only` (from `send`/`run`) | Document panes never take input. |
| 4 | `Timed out waiting for "…"` / `Pane N ended before "…" appeared` | No match. Inspect with `read`. |
