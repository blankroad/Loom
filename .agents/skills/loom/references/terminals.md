# Terminal panes, input ownership and jobs

This page covers shell, SSH, UART and CAN panes, how the input lease works, what happens on reconnect, and how to get notified when a job exits. For Ethernet panes see [eth.md](eth.md). For flags see [cli.md](cli.md).

## Contents

- [Pane kinds](#pane-kinds)
- [Input lease](#input-lease)
- [Observing](#observing)
- [Reconnects](#reconnects)
- [CAN panes](#can-panes)
- [Groups and tabs](#groups-and-tabs)
- [Job runner](#job-runner)

## Pane kinds

| Kind | Opens | Input | Ends when |
|---|---|---|---|
| `shell` | Linux: the account shell. macOS: the configured login shell. Windows: PowerShell | Lease (`take`) | The shell exits. `list` shows `exited(CODE)` |
| `ssh` | `ssh -- HOST` through the user's OpenSSH config, keys and known hosts | Lease | The SSH transport is lost. The local session then ends |
| `uart` | The serial device on the Loom host at `--baud` (default 115200) | Lease (bounded 64 KiB transmit queue) | It disconnects. See [Reconnects](#reconnects) |
| `can` | `candump` on a Linux SocketCAN interface, or the simulator | Never. Read-only | The capture tool exits |
| `eth` | tcpdump/dumpcap, a pcap file, or the simulator | Never. Read-only | The capture ends, or a file finishes replaying |

Status values: `starting`, `running`, `exited`, `error`. A successful `open` returns a pane ID. Check `list --mine` for its connection status and `read ID` for the diagnostic if it shows `error`: a pane that fails to start has a `[loom] cannot start …` line in its output. It still holds its purpose until `tidy --apply` or `close`.

Pick the pane by the target. Local builds go in `shell`. A remote device's own toolchain or service goes in `ssh`. Bootloader and console work goes in `uart`. Run builds, flashes and device tests in one of these visible panes so the user sees the output in the terminal that runs the command.

## Input lease

The lease belongs to exactly one principal at a time: the user, or one agent by its `LOOM_AGENT` name. Each change bumps a `generation`, and every `send`/`run` is checked against the lease you hold.

- **The user always wins.** A user take preempts an agent. A plain `take` never takes input from the user, and nothing takes it from another agent. `take --force` does take it from the user ([below](#take-input-from-the-user)).
- **Dirty after user typing.** If the user typed in the pane, `dirty` is true and a plain `take` is refused until the user releases it as ready in the UI. That step confirms the prompt or device state. Only the user can mark a pane ready.
- **Draining.** If input accepted earlier is still queued because the program hasn't read it yet, a take, a release and turning sharing on are refused with `draining` (exit 3). Retry after a short pause. Turning sharing off and `take --force` don't wait.
- **Lease changes drop queued input.** On UART, bytes not yet sent are dropped at the next 256-byte chunk once the lease or connection changes. Nothing is retried.
- **Finish cleanly.** `release` right after your input is done. If the program is still running, leave it running. Your lease only controls typing.

If `take` returns exit 3, keep observing with `read`/`watch` and tell the user who holds input. Don't loop on `take`; only `draining` is worth one retry after a pause, and `locked` means stop and ask. `take` on a read-only pane (`can`, `eth`, `doc`) is exit 1, `send` and `run` there exit 3.

### Share a pane

`share ID` turns sharing on. The user and any named agent can do it. Sharing is off on a new pane.

- The user types without taking input. One agent at a time can `take` and type too; a second agent gets exit 3. In a shared pane the user's typing (`dirty`) doesn't refuse your `take`.
- Both type into the same line or full-screen program. Loom doesn't separate the two, so a `run` can join a line the user has half typed. Look at the prompt before you submit.
- Turning it on while the user types loses none of their keys.
- `share ID --off` works for the agent that turned it on; the user can always turn it off. The agent's lease goes on, and the user can no longer type until they take input. An agent may share the pane again later unless the user locked it.
- When the user takes input in a shared pane, sharing ends and the user holds it alone.
- Nobody but the user can close a shared pane, and `tidy` keeps it (`shared`). Turn sharing off first.

### Take input from the user

`take ID --force` takes a pane the user holds, or one the user typed in and released without marking it ready. It works at once, also in the middle of their typing.

1. Input of the old lease that Loom hasn't sent is dropped: the terminal's backlog or the UART queue.
2. If the user had typed (`dirty`), Loom gives the terminal one key meant to clear the line: Ctrl-U in shell, SSH and UART panes, Escape in a local shell on Windows. Then the pane is no longer `dirty`, although Loom can't see whether the line is gone.
3. stderr says who it was taken from, whether that key was passed on and how many bytes were dropped. The pane's `inputEvents` keeps the same record; `cleared: true` there means the key was passed on, not that the line is gone.

Limits: bytes the driver, the kernel, the shell or the remote side already has can't be recalled. Ctrl-U in bash clears only from the cursor to the start of the line, and only the current line of a multi-line command. A full-screen program may read either key as a command. So `read ID` afterwards and don't run anything while the line is unclear.

Refused with `locked` (exit 3) on a pane the user locked, even for the agent that holds its input (that lease goes on, and a plain `take` still succeeds), and while the user holds a pane they took back from an agent or from sharing, until they release or share it. Another agent's lease is `agent_owns` (exit 3). Plain `take` never turns into a forced one.

The user's lock (`guarded` in `list`) refuses `take --force` and turning sharing on. It leaves plain `take`, a running share and your lease alone, and lasts as long as the pane run. Agents can't set or clear it.

## Observing

- `watch ID …` sets the list of panes you observe. The UI shows it next to your name. It is separate from input. Clear it with a bare `watch` when you hand off.
- `read ID` returns retained output and prints the next cursor on stderr. Pass that cursor next time to get only new output. `--cursor end` skips history. Old output beyond the retention limit (`LOOM_RETAIN`) is dropped, and `read` warns if your cursor fell behind.
- `read ID --until TEXT --cursor end` is the way to wait for a prompt, a log line or a frame. Exit 4 means it timed out or the pane ended. Treat that as unconfirmed.

### Raw UART bytes

The text of a pane replaces bytes that are not valid UTF-8, so binary frames (DLT and the like) can't be rebuilt from it. `read ID --bytes` gives the bytes a UART pane received, as base64, without the `[loom] …` notices. No `take` is needed.

- Its cursor counts bytes, the cursor of `read` and `search` counts text. They are **different numbers**: keep them apart.
- `gaps` (a stderr line without `--json`) are the byte positions where the serial port reconnected: bytes from N on came over the new connection, and what the device sent in between is lost. Reading on from the last cursor reports each one once. Drop a partly assembled frame there.
- `reset: true` means older bytes were dropped (`LOOM_RETAIN`, in bytes, default 1 MiB) or the cursor was not valid, and the reply starts at the oldest retained byte. A reconnect alone never sets it.
- To keep reading, start one `read ID --bytes --follow --json` and parse its lines; one with empty `data` (nothing arrived for 25 s) is normal. Don't run the command in a loop.
- Bytes lost in the serial driver or the OS (an overrun) never reach Loom, so nothing reports them.

## Reconnects

| Transport | Behavior | What you do |
|---|---|---|
| SSH | A lost connection ends the pane. Loom doesn't reconnect | Read the ended pane, free its purpose (`tidy --apply` or `close`), then reopen it explicitly with `open ssh ALIAS --name … --group …`. If the device supports a remote multiplexer (tmux/screen), use it to reattach to a surviving workload |
| UART | If the device was opened with a known USB serial number and the same device returns at the same path within 10 s, it reopens silently (`starting` meanwhile; opening the same purpose then returns that pane, even while the device is unplugged). Otherwise the pane goes to `error` and the user reopens it | After `[loom] serial port … reopened; take input again`, `take` again. The lease was invalidated |
| Shell | No reconnect | Open a new shell if needed |

Never replay earlier input automatically after a reconnect. Check the prompt or device state first, then type again if the task still requires it. A UART reconnect also clears ownership, so someone can take input on the reopened device. It turns sharing off too, whoever turned it on (`inputEvents` records `invalidated`); the user's lock stays.

## CAN panes

- `open can sim` (or no target) produces the synthetic periodic frame `sim 310#…` on every host, with no rights needed.
- `open can can0` needs Linux, an already configured SocketCAN interface, and `candump` from can-utils on the Loom host. On other OSes `open` still prints an ID and exits 0, and the pane goes to `error` with `[loom] cannot start can: Live CAN requires a Linux SocketCAN host; use sim here` in its output.
- Lines follow `candump -L` format: `(seconds) IFACE ID#DATA`.
- `watch` and `read` work as on any pane. `take`, `send` and `run` are refused. Loom never sends frames or changes the interface. For a long capture, redirect `read ID --follow` to a file while it runs.

## Groups and tabs

`open … --name PURPOSE --group LABEL` places the pane in that task's tab in the UI. Labels are trimmed, inner whitespace is folded to one space, and they are limited to 64 characters. If you don't pass `--group`, the CLI uses `LOOM_PANE_GROUP`, which an allocator worker receives with its task group.

Every agent open needs a group and a purpose (`--name`, see [Naming](cli.md#naming)). Purpose, reuse, the pane limit and every reason `tidy` keeps a pane are in [Organized panes](cli.md#organized-panes-purpose-reuse-limits-tidy).

A pane stays until it is closed, also after it exits, so its output stays readable. At handoff: `release` input, clear your watch list (`watch`), preview with `tidy --group LABEL`, close the ended panes you no longer need with `tidy --group LABEL --apply ID:RUN …`. Close an owned running shell or document with `close ID` only when nobody needs it. Hand off the ID of a report the user should see. `tidy` does not read `LOOM_PANE_GROUP`; give `--group`. Keep the connections the user was watching and the failures the user should see, and list their IDs in the handoff. Herdr tabs and Loom panes are separate: closing a Herdr task tab does not close Loom panes.

The group decides only where a new pane first appears: in the group's first tab with fewer than five running agent panes, else in a new one, `LABEL · 2`. After that the user or any agent may move it, also to a tab of another name, and its group, purpose, input and watchers stay as they are. An open that reuses a pane returns it where it is now.

Loom keeps the tabs, so every window and `tab list` show the same ones in the same order, also while no window is open. `move ID --tab TAB` or `--new-tab NAME` moves any pane, `tab new NAME` makes an empty tab, and `tab rm TAB` deletes one: its panes keep running and go to the end of the tab on its left. `tab rename TAB NAME` and `tab move TAB --before TAB` (or `--end`) rename and reorder any tab but `main`, which keeps its name and stays first; the user does the same in the window. A renamed group tab keeps its group, so the group's new panes still go there, and a tab that goes with its last pane takes its name along: a new overflow tab is named from the group again (`LABEL · 2`). `TAB` is the ID from `tab list` (`main`, `t3`), never a label, since two tabs can have the same one. A tab goes away with its last pane; one made empty waits until it is used or deleted. Restarting Loom ends its panes and starts again with `main` only, and tab IDs start again too. The user may be typing in the pane you move: their window stays where it is and their next keys go nowhere until they go to the pane, so move panes you did not open only when the task calls for it. How a tab is split is each window's own; `resize ID --width N` (or `--height`, `--even`) asks every window to change its own split, and the latest request counts ([`resize`](cli.md#commands)).

The user finds panes by name, group and creator in the pane list and the pane finder ([README](../../../../README.md)). `show ID` leaves a notice and a tab badge and never switches the user's window ([`show`](cli.md#commands)). A tab's menu has "Close finished agent panes", which closes the exited and failed panes any agent opened in that tab after the user confirms the list.

## Job runner

Use `scripts/loom-job.mjs` in a Loom checkout (the app does not ship it) when a job's exit status should be delivered to a named Herdr agent. Full setup is in the [README](../../../../README.md#notify-an-agent-when-a-job-finishes).

```sh
node scripts/loom-job.mjs dispatch --watch          # one local terminal, foreground, Ctrl+C to stop
node scripts/loom-job.mjs run --session loom --agent reviewer --pane 3 -- node --test test/backend.api.test.mjs
node scripts/loom-job.mjs list
node scripts/loom-job.mjs ack JOB_ID                # the receiving agent acknowledges
```

- Run `run` in a visible local shell pane from the project root. The output stays in that pane. The runner records the real exit status: 127 not found, 126 not executable, 125 couldn't start or bind, 128+N for signal N.
- `run` takes an executable plus its arguments, not a shell line. Pass `bash -c '…'` or `pwsh -Command …` explicitly for pipelines or built-ins.
- For remote or serial work, register a local executable that drives the device and returns a meaningful exit status, such as an `ssh` command or a serial test script. Output from interactive SSH and UART panes is for observation only and produces no job result.
- Use the same `LOOM_JOBS_DIR` (default `.loom/jobs`) for the runner, the dispatcher and the receiver if their working directories differ.
