# Loom

Loom is a local terminal workspace for embedded development. Native shells, UART consoles, OpenSSH sessions, read-only CAN captures, and decoded Ethernet captures (DoIP, UDS, SOME/IP) use the same numbered panes. You can watch agent work, arrange terminals yourself, and take over a shared console without closing its connection.

## Run locally

Install Node.js 24 and OpenSSH for SSH profiles. Native dependencies may require C/C++ build tools if a prebuilt binary is unavailable. Linux uses the account's shell, macOS uses the configured login shell, and Windows uses PowerShell. A UART profile opens the selected device from the host where Loom runs.

```sh
npm ci
npm start
```

Open the loopback URL printed by the server. Its fragment authorizes the browser and should stay local. Agents use the `loom` CLI, which connects through a local socket instead (see [Connect agents](#connect-agents)).

Install the `loom` command once from the checkout (the packaged app does this on its first start). It prints what to add if its folder is not on your `PATH`:

```sh
node src/cli.mjs install
```

Every command that talks to Loom needs a name, yours too. Set `LOOM_AGENT` once per shell, also in a Loom pane, which does not pass a name on:

```sh
export LOOM_AGENT=me          # one command only: LOOM_AGENT=me loom list
loom list
loom watch 1
loom read 1
loom take 1
loom run 1 "printf 'LOOM_%s\\n' DONE" --expect LOOM_DONE
loom release 1
loom search 1 --literal LOOM_DONE --context 1
```

Use the ID printed by `list`; `1` is the first pane in a fresh workspace. The example uses a POSIX shell. In PowerShell set the name with `$env:LOOM_AGENT='me'` and print with `Write-Output ('LOOM_' + 'DONE')`; in cmd use `set LOOM_AGENT=me`. Run `loom --help` for available commands. Without the install, `node src/cli.mjs` from the checkout works the same way.

### Connect agents

The server listens on two endpoints with separate users:

- **The loopback port** (`127.0.0.1:LOOM_PORT`, default 4317) serves the browser and desktop window. Every API call needs the browser token from the URL fragment. That token is the user, the only principal with the user's rights, such as resizing panes and taking input ahead of agents. Agent tokens no longer exist.
- **The agent socket** serves agents. On macOS and Linux it is a Unix socket next to the session file (`~/.loom/session.sock`), mode 0600 in a 0700 directory, so only your account can connect. On Windows it is a named pipe with a random name chosen at each start (`\\.\pipe\loom-<user>-<random>`), which only the session file records. A connection to the socket is an agent, never the user, even if it sends the browser token.

The server writes the session file `~/.loom/session.json` (mode 0600) with `{ url, socket, pid }` and removes it, and its socket, when it stops. The CLI reads the socket from the session file, so it needs no token. Set `LOOM_SESSION_FILE` on both sides to isolate a workspace; on macOS and Linux keep its path short, since a socket path is limited to 103 bytes. A server whose socket path is already in use by a live Loom refuses to start; a socket left by a crash is replaced.

Whoever uses the CLI, an agent or you, gives a name with `LOOM_AGENT=<name>` (1 to 32 characters of `a-z`, `0-9`, `_`, `-`, starting with a letter; `agent` and `human` are reserved). Input leases, observation lists and close rights belong to that name. Without one a command stops with exit 2 and shows how to set it. `loom --help`, `install`, `uninstall`, `eth` on a file and `up` (which then asks as `loom-up`) work without a name. The name is a label for cooperating agents of the same account, not a security boundary: the socket's file permissions are. Pane shells do not inherit `LOOM_AGENT`, any `LOOM_*TOKEN*` variable, or the server's `LOOM_MAX_AGENT_PANES`.

The `loom` command and the running Loom must be the same version. Otherwise every command, `up` included, changes nothing and exits 1 with "update Loom and restart it". Restart Loom after an update, which ends its shells and connections, and run `install` again if `loom` still starts another copy.

| Variable | Side | Meaning |
| --- | --- | --- |
| `LOOM_SESSION_FILE` | server, CLI | Session file (default `~/.loom/session.json`); the agent socket sits next to it |
| `LOOM_AGENT` | CLI | The caller's name, required, sent as the `X-Loom-Agent` header |
| `LOOM_PORT` | server, `up` | Loopback port for the browser (default 4317) |
| `LOOM_BROWSER_TOKEN` | server | Browser token to use instead of a random one |
| `LOOM_PANE` | set by Loom | In a local shell pane, `ID:RUN` of that pane; `loom signal` names it by default |
| `LOOM_PANE_GROUP` | CLI | Default `--group` for `open` |
| `LOOM_APP` | `up` | App to start |
| `LOOM_CAPTURE_DIR` | server | ETH recordings (default `~/.loom/captures`) |
| `LOOM_MAX_PANES` | server | Panes open at once, for everyone (1–1024, default 64) |
| `LOOM_MAX_AGENT_PANES` | server | Panes one agent may keep, exited ones included (1 to `LOOM_MAX_PANES`, default 8 or `LOOM_MAX_PANES` if lower) |
| `LOOM_DOC_ROOT` | server | Document panes open only files in this folder and its subfolders (an absolute path to an existing folder; anything else stops the server at start). Unset: any folder |

An empty value is the same as unset. `up` passes the server settings to a Loom it starts. With any of them set, on macOS it starts `node desktop/main.mjs` instead of the app bundle.

#### Organized agent panes

Agents open panes by purpose: `loom open shell --name fw-build --group fw`. The same agent, purpose and group return the same pane (`reused pane N` on stderr) while it runs with the same connection. So an agent reopens by purpose instead of piling up shells. An open without a purpose or a group is refused (exit 2, with the fixed command). A purpose names the task and its target, such as `fw-build`, `uart-boot-log` or `doip-capture`.

```sh
export LOOM_AGENT=builder
ID=$(loom open shell --name fw-build --group fw)
loom list --mine --details               # 8 columns plus name:, purpose: and tab:
loom list --kind uart --input free        # filters combine: --kind --group --by/--mine --status --input --name
loom rename $ID flash-log                 # display name; the purpose stays fw-build
loom show $ID                             # ask the user to look at it
loom resize $ID --width 70                # 70% of its tab's width in every window; --height, or both
loom resize $ID --even                    # even out the splits of its tab; --even --tab t2 for a tab
loom tab list                             # the window's tabs: ID, label, pane IDs
loom move $ID --new-tab "Flash station"   # any pane, to a new tab; --tab t2 for one that is there
loom tab rm t2                            # its panes go to the tab on its left; nothing is closed
loom tab rename t3 "Power bench"          # any tab but main; a group tab keeps its group
loom tab move t3 --before t1              # or --end; main stays first
loom tidy --group fw                      # preview: candidates and kept panes with reasons
loom tidy --group fw --apply 4:RUN-OF-4   # close only the ID:RUN pairs given, after checking each again
```

`tidy` closes only your own ended panes (exited or failed) that nobody else holds or watches, that are not shared, that the user didn't type in or name, and only the `ID:RUN` pairs passed to `--apply`. A pane that still runs is kept, a shell or document too; close one with `loom close ID`. A shared pane is kept (reason `shared`), whoever turned sharing on. An exited pane keeps its purpose until it is tidied or closed, so its output stays readable. Each agent keeps at most 8 panes, exited ones included. `show` records a request on the pane (`reveal` in `list --json`), prints `pane N: show request SEQ recorded` and changes nothing else on the server. It doesn't mean the user saw the pane. The window reacts as described in [Use the workspace](#use-the-workspace). `resize` records the latest size request on the pane (`size` in `list --json`) or the tab (`even` in `tab list --json`) and prints `pane N: size request SEQ recorded` or `tab TAB: even request SEQ recorded`; each window then changes its own split, so it doesn't mean a window has done so yet. `tidy` lines end with the pane's display name. The [CLI reference](.agents/skills/loom/references/cli.md#organized-panes-purpose-reuse-limits-tidy) has the full rules.

`LOOM_URL` and `LOOM_AGENT_TOKEN` were removed; the CLI and server ignore them with a warning. `LOOM_AGENT_POLICY` was removed too and is ignored.

Claude Code and Codex sandboxes can block Unix sockets and named pipes. If `loom` reports `EPERM` or cannot reach the socket from inside a sandbox, run it outside the sandbox or allow the socket.

#### Install the command and the skill

`loom install [--bin DIR] [--no-skills]` writes a small `loom` launcher and links the loom skill into the agents' global skill folders, so an agent in any repository can run `loom up`:

- **macOS and Linux.** `~/.local/bin/loom`, a shell script that runs this Node with this `src/cli.mjs`.
- **Windows.** `%LOCALAPPDATA%\Loom\bin\loom.cmd`, plus an extensionless `loom` script for Git Bash.
- **PATH.** Install never changes `PATH`, a shell profile or the registry. When the folder is not on `PATH`, it prints what to add. On Windows add it to your user `Path` in the system's environment variable settings and open a new terminal, or run the command in full in PowerShell: `& "$env:LOCALAPPDATA\Loom\bin\loom.cmd" --help`.
- **Skill links.** `~/.claude/skills/loom` and `~/.codex/skills/loom` point to `.agents/skills/loom` (a directory junction on Windows, which needs no administrator rights). An agent home folder that does not exist is skipped. If you set up that agent later, run install again; the packaged app's log shows the command, and the app adds no link by itself.

Install replaces only its own launchers (marked `loom-cli-shim v1`) and its own links to `.agents/skills/loom`. Any other file, link or directory in the way is left alone and reported as skipped, and the exit status is 1. Running install again reports `already current`. `loom uninstall [--bin DIR]` removes only what install created. An earlier version added its folder to the user `Path` on Windows; uninstall tells you so, and you remove that entry yourself.

**After you move the app or the checkout**, `loom` and the skill links still point at the old place, and Loom does not repair them by itself. Run `install` from the new place with full paths, in quotes if they contain spaces:

```sh
node "/new/path/Loom/src/cli.mjs" install            # a checkout
"/Applications/Loom.app/Contents/MacOS/node" "/Applications/Loom.app/Contents/Resources/app/src/cli.mjs" install    # macOS app
"/opt/loom/node" "/opt/loom/app/src/cli.mjs" install # Linux app
```

```powershell
& "C:\Apps\Loom\node.exe" "C:\Apps\Loom\app\src\cli.mjs" install   # Windows app
```

An app packed with `--system-node` has no `node` of its own; use Node 22 or later from the system. The same command repairs an install that is incomplete or points at another copy.

### Run as a desktop app

The desktop app runs the same server and shows the workspace in a window. It uses the webview that comes with the operating system and does not bundle a browser: WKWebView on macOS, WebView2 on Windows, and WebKitGTK 4.1 with `libxdo` on Linux. The window comes from the optional `@webviewjs/webview` package. Use `npm ci --omit=optional` to install for server-only use.

```sh
npm ci
npm run app
```

The app writes `~/.loom/session.json` and opens the agent socket like `npm start`, so the CLI and agents can see the panes in the window as they change. Closing the window or quitting the app (Cmd+Q) stops the workspace. This ends its shells, SSH sessions, and UART connections and removes the session file and the socket. Cmd+W does not close the window. If you start the app again for the same session file and port, it brings the existing window to the front. If `LOOM_PORT` (default 4317) is already in use, the app shows an error and exits. It does not connect to the existing process or change its session file. Links to other sites open in the default browser.

Agents start with `loom up`. If the desktop app or `npm start` answers on the socket named in the session file, `up` reuses it and prints `Loom running: URL (pid N)`. Otherwise it starts the desktop app, waits until it answers on the socket (default 30 s, `--timeout S`), and prints `Loom started: …`. It never starts a second workspace. Set `LOOM_APP` to choose the app. Otherwise `up` starts the packaged app it runs from, then on macOS `dist/Loom.app`, `/Applications/Loom.app` or `~/Applications/Loom.app`, else `node desktop/main.mjs`. With a non-default `LOOM_PORT` or `LOOM_SESSION_FILE`, `up` starts `node desktop/main.mjs` with that environment, because an app bundle opened by macOS does not receive it.

A Loom started from Finder or a desktop launcher gets a minimal `PATH`. At startup it reads `PATH` from your login shell (`$SHELL -ilc`), so tools from Homebrew or a version manager, such as `ssh`, `tcpdump`, and `dumpcap`, stay available. Set `LOOM_DESKTOP_LOGIN_PATH=0` to skip this. Set `LOOM_DESKTOP_DEVTOOLS=1` to enable the web inspector. On Windows the window keeps its WebView2 data in `%LOCALAPPDATA%\Loom\WebView2` (change it with `LOOM_DESKTOP_DATA`). A failed WebView2 start is retried a few times, and the last try uses a temporary folder.

Package the app for the current platform:

```sh
npm run app:pack                      # dist/Loom.app with a Node runtime
npm run app:pack -- --system-node     # no runtime; uses Node 22+ from the login shell
npm run app:pack -- --node /path/to/node
```

The bundle contains the app files, the loom skill (`.agents/skills/loom`) and production dependencies for this platform (about 10 MB), plus a Node runtime. A `packed.json` at the app root marks it as packaged: on its first start for you the app runs `loom install` with its own Node and files, and records that in `~/.loom/install-state.json`. It does so once. A restart, an update, a move or an uninstall never sets it up again, and an install from an earlier version is left as it is. If nothing of an earlier install is left, for example because you removed it with an older version, the first start counts as new and installs once. Install problems are only logged, with the command to run, and never stop the app. `npm run app` from a checkout never installs anything. The current `node` is copied when it is a standalone build. If it uses shared libraries from Homebrew or a Linux distribution, the packager downloads the official build of the same version from nodejs.org and checks it against `SHASUMS256.txt`. The bundle is not signed or notarized. A locally built copy opens normally. If you copy it to another Mac, Gatekeeper may block it. Open it from the Finder context menu, or build it on that Mac. Linux and Windows packaging creates a `dist/Loom-<platform>-<arch>/` folder with a launcher. That output has not been verified on those systems.

After that, `loom` runs the CLI with the app's bundled Node. To install by hand, or after you moved the app, see [Install the command and the skill](#install-the-command-and-the-skill).

The icon source is `desktop/icon/loom.svg`. After you edit it, run `node desktop/icon/build.mjs` on macOS to regenerate the `.icns`, `.ico`, PNG, and favicon files.

### Use the workspace

- Open a shell, SSH alias, or UART port. Connect to SSH through the host OpenSSH config with its usual known-hosts and authentication rules. For UART enter the OS device path or COM port and baud rate.
- Resize by dragging the divider or selecting it and using arrow keys. Drag a pane by its header (the number, the name or an empty part, not a button) onto another pane: the middle swaps the two, an edge docks it there. Or right-click anywhere in the pane and choose **Swap or move**, or use the ⇄ control in its header. Panes retain their numbers when moved. Agent-created panes appear when the view discovers them.
- Use the workspace tabs to switch between terminal groups and leave their shells, SSH sessions and UART connections running. Each agent's observation list and input lease are shown by its name. Terminal groups are optional for standalone use. A tab's tooltip lists the names of its panes.
- Every window and every agent sees the same tabs with the same panes; how a tab is split, which tab you are on and the pane you are in are each window's own. A pane opened with a group label goes to that group's tab, which takes up to five running agent panes before `LABEL · 2` opens. To move a pane to another tab, drag its header onto that tab, or onto **+** or the empty space beside it for a new tab; or use **Swap or move** in its menu or the ⇄ control in its header. A new tab is called `Tab N`, and a tab goes away with its last pane, its name too. To rename a tab, double-click it, press F2 on it, or use **Rename tab** in its menu; type, then Enter or click elsewhere to keep the name, Escape to cancel. A group tab keeps its group under another name, so that group's new panes still go there. To reorder tabs, drag one onto the left or right half of another, or onto **+** or the space beside it for the end, or use **Move tab left** and **Move tab right** in its menu. The main tab keeps its name and stays first. When the tabs do not fit, only the tab strip scrolls sideways (the mouse wheel scrolls it, and so does dragging near either end) and the tab you are on stays in view; the toolbar stays on one row. Agents can move any pane, rename and reorder any tab, and delete any tab but the main one. If one moves the pane you are typing in, your window stays on its tab, what you type next goes to no pane, and the notice's **Show** takes you to the pane. Restarting Loom starts over with the main tab.
- Each pane header shows the pane's name first, then its kind and target dimmed. The name is the one you gave, else the agent's name or purpose (`fw-build`, `uart-boot-log`), else the target as before. A pane an agent opened always carries an **A NAME** tag with that agent's full ID, whatever the pane is named; when room runs out the start of a long ID shrinks and its last part stays, so two workers of one role stay apart (hover for the whole ID). A narrow pane puts its header on two rows: number, name, ✎, move and close first, then status, the agent tag, input, Share, Lock and log; the input button separately shows who holds input. To name a pane, press the ✎ button in its header (keyboard: Tab to it, Enter), type, and press Enter. Enter saves what is in the field, so keeping the agent's name and pressing Enter makes it yours. Escape cancels. Saving an empty name clears your name, and the agent's purpose shows again. Your name locks the pane against agent renames and shows in every window after its next refresh. To name a pane as you open it, fill in **name (optional)** in the toolbar.
- The pane list on the left shows every pane in every tab, grouped by kind (Shell, SSH, UART, CAN, ETH, DOC, with a count each). To look by group label or by who opened a pane, use the finder below. Each row reads `#ID name`, then its status, who holds input, `read only` or `RX only` for documents and captures, and the tab it is in now. Click a row, or press Enter on it, to go to that tab and pane; the row of the pane you are in is marked, and a **Show** mark means an agent asked you to look (going there answers it; the notice stays until you dismiss it). Click a group to fold it, until the page reloads. The **«** button at the top of the list hides it, and the **Panes** button at the far left of the toolbar hides or shows it, and the window remembers that. Below 900 px wide the list starts hidden and **Panes** opens it over the panes instead; choosing a row, Escape or a click elsewhere closes it. Ctrl+Shift+B goes to the list from anywhere, a terminal included, at the current pane's row (pressed again, back to the pane); Up and Down move, Right and Left open and fold groups, Tab leaves. Opening or hiding the docked list resizes the visible terminals once, like resizing the window.
- **Find** in the toolbar, **Find panes** at the top of the pane list, or Ctrl+Shift+F, opens the pane finder. Type any part of a pane's `#ID`, name, purpose, target, group or tab, and narrow it by kind, group, creator, status and input holder. Each result shows the tab the pane is in now, overflow tabs such as `fw · 2` and panes you moved included, and its place in that tab. Up and Down choose, Enter or a click goes there and highlights the pane, and Escape closes the finder and returns to where you were. A pane closed in the meantime is not jumped to.
- When an agent runs `loom show ID`, you get a notice, *Agent NAME asks you to look at #ID …*, with a **Show** button that goes to the pane. The window never switches tabs by itself. The notice stays until you dismiss it. The pane's tab, the active one included, has a badge until you visit the pane or press Show. Each request keeps its own notice, a later one on the same pane too; past four the oldest fold, and their tab badge stays. A reload never replays earlier requests. A notice whose pane has since closed shows "pane closed" and goes nowhere.
- When an agent runs `loom signal done|failed|input`, you get a notice, *Agent NAME is done: BUILD OK (#3 fw-build)*, *… failed …* or *… needs you …*, that stays until you dismiss it; the same agent's next signal about the same pane takes its place. Past four notices the oldest fold; one that failed or needs you and names no pane has no mark elsewhere, so it folds last. The pane's row in the list says **Done**, **Failed** or **Needs you** and its tab has ✓, ✕ or !, until you go to the pane or its tab. For the pane you are in, with Loom in front, nothing new appears and what its agent said before goes. While Loom is *not* in front you also get a system notification: in the desktop app from the start, in a browser once you press the 🔕 button in the toolbar and allow notifications. The same button turns them off, in every window of that browser (it is hidden in a window under 560 px). A browser may check a tab in the background only once a minute, so its notification can come that late. Signals sent while no window was open are not shown later. See [Hear when an agent is done](#hear-when-an-agent-is-done).
- When an agent runs `loom resize`, every window that has the pane or tab changes its own split at once, in a hidden tab too, and shows a short notice, *Agent NAME resized #ID … (width 70%)* or *Agent NAME evened out tab LABEL*, that goes after 6 s; the same agent's next one writes over it. `--width 70` makes the pane 70% of its tab's width by moving the nearest divider beside it on that side, as far as the 140 px a pane keeps allows; a pane with no divider on that side stays as it is and the notice says *nothing beside it*. Even gives every pane in a line the same share, so three side by side get a third each. The window never switches tabs or moves the focus for it, and a request that comes while you drag a divider waits until you let go. Your window saves the new split like one you made. A reload never replays earlier requests. Windows apply a request each to their own split, so two windows split differently can end up differently.
- Right-click for the actions of what is under the pointer. An item that cannot run now is dimmed and says why.
  - **A shell, SSH or UART terminal:** Copy selection, Paste, Select all, Scroll to latest, the input command that applies now (Take input, Release input, Take input alone or Take over from NAME), Swap or move, Full log and Clear screen.
  - **A pane's header:** Rename, Swap or move (the panes of this tab, then the other tabs and a new one), Full log, Save log, the input command, Share, Lock and Close. The strip of an ended pane has Save log, Reopen, Swap or move and Close.
  - **A CAN or Ethernet capture:** Copy selection, Select all, Scroll to latest, **Filter log by selection**, Swap or move, Full log and Clear screen. The filter opens the full log with the selected text, from one line, as its search. It searches the lines already kept and leaves the capture itself and its filters as they are.
  - **A pane's full log:** on a line, Copy line and Copy line with time. Then Copy selection, Filter by selection (one line, without its time), and Swap or move. A selection that goes on into another pane can be neither copied nor filtered by. The filter, times, ↓ Latest and the two saves are in the bar above the log.
  - **A document:** on a Markdown page, Copy selection, Select all, Swap or move and Full log, with Open link and Copy link address on a link and Copy code block on a code block. The strip above a document, and a document that is empty or could not be read, have Copy path and Copy file name, as they are shown, and Swap or move. Inside an HTML document the browser's own menu stays.
  - **The pane list and the finder's results:** a pane's row has Go to pane, Rename, Swap or move, the input command, Share, Lock and Close. Closing a document from here asks first. A group's row in the list opens or folds the group.
  - **A tab:** **Rename tab**, **Move tab left** and **Move tab right** (off for the main tab and where a tab can go no further), then **Close finished agent panes (N)**. After you confirm the listed panes, it closes the exited and failed panes that agents opened in that tab. Running panes and your own panes stay, and an emptied group tab goes away as usual. **Delete tab** moves its panes, ended ones too, to the tab on its left and closes none of them. The menu names that tab and the number of panes. The main tab stays.
- The context-menu key opens the same menu for what has the focus, and so does Shift+F10 outside a terminal or capture. On a pane's name in its header (Tab to it) Enter opens the header's menu too. In a terminal Shift+F10 goes to the shell. In the full log the key acts on the line where the selection starts, in a document on the focused link or the selected code block, and there its menu has the path and file name too. In the finder it acts on the selected result when the results have the focus. Up and Down choose, Right and Left open and leave a submenu, Enter runs, Escape closes. Shift+right-click opens the browser's own menu instead, as does a right-click inside an HTML document, on text fields, and on the toolbar, notices and dividers.
- **Clear screen** empties the screen and scrollback of that terminal or capture in this window only and keeps the line with the cursor. It sends nothing to the program and needs no input. A capture goes on, and its capture file keeps everything. Other windows, what agents read and **Full log** keep the output, up to their usual limits. After a page reload the terminal shows the output the server still has, so cleared text can come back. It is unavailable while a full-screen program such as an editor is on.
- If the browser refuses **Paste** access to the clipboard, nothing is typed and a notice says so. Paste with the keyboard instead: Cmd+V on macOS, Shift+Insert on Windows and Linux.
- An agent can open a pane, read its output, and observe multiple IDs. Watching and input ownership are separate. Take over the keyboard with the pane's **⌨** button or Ctrl+Shift+X. An agent's ordinary take never displaces you. After typing, use the ready handoff once you have checked the prompt or device state.
- **Share** in the header of a shell, SSH or UART pane lets you and one agent type in it together: you type without taking input, and the agent still takes its turn. The header then reads `⌨ you · shared`, or `⌨ you + NAME` while an agent holds its turn. Both of you type on the same line, so input may mix. Press Share again to turn it off, or press ⌨ or Ctrl+Shift+X to take input alone, which ends sharing. A reconnect ends sharing too, with a notice. Named agents can turn sharing on as well, also after you turned it off.
- A named agent can also take input from you at once with `loom take ID --force`, even in the middle of a line. Loom drops what you typed that has not been sent yet and sends one key meant to clear your unfinished line: Ctrl-U, or Escape in a local PowerShell pane. It cannot tell whether the program cleared the line, so check the line before you go on. The Escape key and dropping waiting input on Windows have not been verified there. When an agent turns sharing on or forces a take, a notice stays until you dismiss it, whichever tab the pane is in. Its **Turn off** or **Take back** button works until input on that pane changes again; after that the notice says how the pane stands, and **Show** goes to the pane, whose header has the current controls. Once you have taken input back, agents cannot force another take until you release or share the pane. The ⌨ and Share tooltips name the last two changes and when they happened. Reloading the page does not repeat earlier notices.
- **Lock** in the header stops agents from forcing a take and from turning sharing on (off by default; `🔒 Locked` while on). It does not end sharing or an agent's turn that is already running, and an agent can still take a free pane you have not typed in. A restarted pane starts unlocked. The pane list, the finder and the tab tooltip show `shared`, `shared: NAME` and `locked`.
- A stalled shell or SSH process may still have accepted input waiting to drain. In that case Loom pauses ownership changes until the pending input clears. A serial reconnect clears ownership so someone can take input again on the reopened device.
- Keep the Loom server running to retain local processes and connections across browser reloads and agent turns. A lost SSH transport ends the local session. Reopen through your configured SSH target and use a remote terminal multiplexer if you need to reattach to a surviving remote workload.

Build, flash, and device-test output appears in the same foreground terminal that executes the command.

Terminal panes bundle [JetBrainsMono Nerd Font Mono](https://github.com/ryanoasis/nerd-fonts/releases/tag/v3.5.1) for Powerline separators and Nerd Font icons. The fonts are converted to WOFF2 and distributed with the [SIL Open Font License](web/fonts/OFL.txt).

### Search a pane's output

`search` finds complete lines in one pane's retained output without taking input. It fixes the end of output when it starts, so output that arrives meanwhile is not searched. Matching and output use plain text, with terminal escape sequences and CR removed, like `read`. `--raw` shows the original line. Results give each line's cursor range in the original output, and report what could not be checked: output already trimmed from retention, a partial line at either end, or a line over 65536 characters.

```sh
export LOOM_AGENT=me
loom search 3 --literal "boot complete" --count
loom search 3 --regex 'panic|timeout' -i --context 2 --limit 20 --json
loom search 3 --regex 'panic|timeout' -i --context 2 --limit 20 --json --resume TOKEN
```

The default is a case-sensitive fixed string. `--regex` takes Rust `regex` syntax and runs in linear time. `--json` returns the scanned ranges, `gaps`, the `unscanned` rest and a `next` token. A page stops after the match limit, 15 s of scanning, or 4 MiB of output. A `--regex` check that runs over 1 s on one line is stopped, and that line is reported as a `regex_timeout` gap. Repeat the same pattern and options with `--resume TOKEN` to continue up to the same end. A token is valid only for the same pane run. After a server restart, or for a closed pane, it is refused. Exit 0 means the search ran. Check `count` and `complete`.

### Read the raw bytes of a UART pane

The text of a pane is decoded as UTF-8, so a byte that is not valid UTF-8 becomes `U+FFFD` and cannot be recovered from it. For binary protocols such as DLT, a UART pane also keeps the bytes as they arrived, up to `LOOM_RETAIN` bytes (default 1 MiB). Reading them needs no input and changes nothing on the pane. Loom's own `[loom] …` notices are not among them.

```sh
export LOOM_AGENT=me
loom read 2 --bytes | base64 -d > dump.bin    # what is retained, up to 1 MiB per call
loom read 2 --bytes --cursor end --follow --json
```

Without `--json`, each reply is one line of standard base64 that decodes by itself (an empty line when a single read finds nothing new), and stderr gets `cursor: N` and any reconnects. With `--json`, each line is one reply:

- `data`: the bytes in base64. With `--follow` it is empty when nothing arrived for 25 s; skip that line.
- `cursor`: where the next read starts, counted in bytes since the pane started. It is **not** the cursor of `read` or `search`, which counts text; never use one in place of the other.
- `gaps`: byte positions in this reply where the serial port reconnected. The bytes before N came from the old connection and those from N on from the new one; what the device sent in between is lost. If you follow the cursor, each reconnect is reported once, with the first byte after it. Drop a partly assembled frame there.
- `reset`: `true` when your cursor is no longer retained (or was never valid) and the reply starts at the oldest retained byte instead. A reconnect alone never sets it.
- `run`: which pane run the cursor belongs to. `done`: the pane has ended and everything was read.

A program that keeps reading should start one `loom read ID --bytes --follow --json` and read its lines, rather than run the command again and again. Loom reports only what the serial driver delivered: bytes lost in the driver or the operating system before that, for example in an overrun, leave no trace here. Other kinds of panes keep no raw bytes (exit 1).

### Observe CAN traffic

Choose **CAN** in the pane picker and leave the target blank for the simulator, or enter a single SocketCAN interface such as `can0`. The simulator works on all supported hosts and uses the synthetic `0x310` status frame from the earlier Loom CAN fixture. Live capture requires Linux, an already configured SocketCAN interface, and `candump` from `can-utils` on the Loom host.

```sh
export LOOM_AGENT=me
loom open can --name can-sim --group bench
loom open can can0 --name can0-trace --group bench
loom read 2 --follow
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
export LOOM_AGENT=me
loom open eth --name eth-sim --group bench
loom open eth en5 --filter "tcp port 13400" --display "doip" --name doip --group bench
loom read 3 --cursor end --until "NRC" --timeout 10
loom eth list 3 --display "uds.sid == 0x22"
loom eth show 3 42 --hex
loom eth stats 3 --by conv
loom eth export 3 --display "doip" --out diag.pcapng
loom eth list ./bench.pcapng
```

The `eth` commands decode in the CLI process and accept a pane ID or a pcap or pcapng file. A file needs no running server, so the same analysis works without Wireshark. The ETH pane does not send packets or change the interface. Run send or diagnostic tools in a visible shell pane, and watch the result in the ETH pane.

### Show an agent's report

An agent that writes a Markdown or HTML report (a build summary, a test result table, a log analysis) opens it as a read-only document pane, and the pane follows the file:

```sh
export LOOM_AGENT=builder
mkdir -p reports
printf '# fw build\n\n| step | result |\n|---|---|\n| unit test | FAIL (2) |\n' > reports/.fw-report.md.tmp
mv reports/.fw-report.md.tmp reports/fw-report.md     # write a temporary file, then rename it
ID=$(loom open doc reports/fw-report.md --name test-report --group fw)
loom show $ID
loom list --kind doc --details                        # … doc:ok v1
```

The file must be `.md`, `.markdown`, `.html` or `.htm` (checked on the real file after links), a regular file and at most 1 MiB. A relative path is resolved from the CLI's directory. Saving the file again, best as a temporary file in the same folder renamed over it, updates the same pane within about a second. A deleted, unreadable or oversized file keeps the last good content, marked stale; a folder or another kind of file in its place clears it. Set `LOOM_DOC_ROOT` on the server to allow documents only from one folder and its subfolders. The pane takes no input. Its output carries one `[loom] doc vN STATE BYTES bytes` line per version, and `GET /api/panes/ID/doc?run=RUN` returns the text. The server never runs or parses the document. Details: [doc.md](.agents/skills/loom/references/doc.md).

In the window a document pane has a `DOC` header marked *read only* (no terminal, no input button, no Reopen) and a strip above the text that scrolling never hides: *Document*, who opened it (*Agent NAME*, or *Opened by you*), the whole path (a narrow pane drops its start and keeps the file name; hover for all of it) and the state with the local time of the shown content, such as *Updated 14:03:22*. A deleted, unreadable or oversized file turns the state into a highlighted warning, for example *File missing — showing content read at 14:03:22*, above the last content; a cleared document says why in the strip and the body. Markdown is drawn by Loom itself (headings, lists, task boxes, quotes, tables with alignment, code blocks, emphasis); raw HTML in it shows as text, code blocks in the usual firmware and scripting languages have colours, PNG, JPEG, GIF, WebP and SVG files in the document's folder show as pictures (a place without one says why, such as *[image not found: alt]*), Mermaid code blocks show as diagrams drawn offline in a separate sandboxed frame (one that cannot be drawn stays code with the reason above it), a *Contents* button lists the headings, and an `http(s)` link to another host opens in a new tab or, in the desktop app, the default browser, with its address shown beside it (a link to a heading moves there; relative, loopback and other links stay text). An HTML report keeps its own CSS and `data:` images in a sandboxed frame that runs no script, loads nothing from the network, submits no form and follows no link. A pane only fetches its document while it is visible: a document in a hidden tab or window catches up when you come back. Closing a document pane asks nothing; the file stays.

### Hear when an agent is done

An agent tells you with one line, from any shell:

```sh
loom signal done "BUILD OK" --pane 3       # or: failed "TEST rc1", input "power the board on"
```

`--pane` names where to look and may be left out; in a shell pane of Loom it is that pane. The loom skill tells agents to do this when their work ends or waits for you, but an agent can forget. Claude Code can also do it by itself at the end of every turn. Add this to `~/.claude/settings.json` (all projects) or a project's `.claude/settings.json`, beside the hooks already there:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "loom signal --hook", "async": true }] }],
    "StopFailure": [{ "hooks": [{ "type": "command", "command": "loom signal --hook", "async": true }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "loom signal --hook", "async": true }] }]
  }
}
```

It signals *done* when a turn ends, *failed* when an API error ended it and *input* when Claude Code waits for a permission or an answer. With `async` Claude Code does not wait for it, and it gives up by itself after 2 s without an answer from Loom. Each session signals under its own name, such as *claude-3f2a*, unless `LOOM_AGENT` is set. It names the folder and quotes nothing from the conversation. It says nothing for subagents, for `claude -p`, and while the turn only waits for a subagent, a workflow or a one-time wake-up; a background shell is mentioned instead, since it may be a server that never ends. A turn's end is not proof that the work succeeded. Without a running Loom it does nothing. If `loom` is not on the PATH of the hook, use its full path.

### Wake the agent that started a command

An agent in a Herdr pane can submit a command and end its turn. `--notify` sends one line to that Herdr pane when the marker appears, when the time is up or when the pane ends.

```sh
loom run 3 'make -j8; printf "BUILD_%s\n" "rc$?"' --expect BUILD_rc --notify --timeout 1800
```

It needs `herdr` on the agent's PATH and nothing else. A small watcher process waits in the background; it ends with the notice, or with the agent's terminal. Shells in Loom panes do not inherit the Herdr pane that Loom was started from, so `--notify` works from the agent's own shell, not from inside a Loom pane.

### Notify an agent when a job finishes

For a recorded job with its real exit status and an acknowledgement, use the job runner. Use Herdr to name the agent that should receive the result. In one local terminal, run the dispatcher from the project root. It stays in the foreground until you stop it with Ctrl+C. Omit `--watch` to check the queue once.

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

Each worker starts with the workspace's own `LOOM_SESSION_FILE`, its name as `LOOM_AGENT` (the Herdr worker name) and its task group as `LOOM_PANE_GROUP`. Nothing is issued per worker. The names distinguish watchers, writers and pane creators. This separation operates at the Loom API between cooperating agents of one account; the socket's file permissions and OS accounts control access. The allocator keeps work queued while the session file names no existing socket.

After handoff and normal worker exits, `node scripts/loom-team.mjs --config .loom-team.json collect` checks allocator-owned tabs and closes those that contain only their original shell panes. Live agents, focused tabs and mixed tabs remain available. Run collection after handing back those tabs, since Herdr's inspect and close commands are separate operations.

## Agent skills

| Skill | Use |
| --- | --- |
| `.agents/skills/task-team/SKILL.md` (in a Loom checkout) | Team assignment, foreground workers, review and handoff |
| `.agents/skills/herdr/SKILL.md` (in a Loom checkout) | Herdr pane orchestration and verified foreground command execution |
| [loom](.agents/skills/loom/SKILL.md) (also in the app) | CLI and terminal sharing, observation and input ownership |

Codex reads the project skills under `.agents/skills/`. Claude Code can discover the corresponding entries under `.claude/skills/`. Project hooks route recognized build, flash, and device-test commands to the visible workflow when enabled and trusted in the host. These checks cover recognizable command forms. Follow the skill for scripted or project-specific commands as well.

For implementation with independent work areas, `AGENTS.md` carries the task-team workflow and ownership into follow-ups. Run `node scripts/team-preflight.mjs --session NAME` to check the intended Herdr session and existing workers. Record the Herdr pane IDs and verify each worker receives its assignment. The project prompt hook reinforces explicit task-team and Herdr parallel requests. The tool hook blocks supported built-in worker calls and known headless commands such as `codex exec` and `claude --print`. The host must support and trust the project hooks for these checks to run. The preflight and direct Herdr workflow also work without hooks.

At handoff, task-team checks temporary Herdr tabs ("Close unused task tabs" in `.agents/skills/herdr/SKILL.md` in a Loom checkout). It closes finished task tabs whose panes have returned to their shell prompts and preserves shared tabs and live connections.

## Verify

```sh
npm test
node --test test/platform.integration.mjs
docker build -t loom-verification .
docker run --rm loom-verification
```

The Ubuntu image provides disposable OpenSSH and external-PTY UART fixtures. The host test exercises native shell and shared input. On macOS or Linux, set `LOOM_UART_FIXTURE=1` to also run the UART fixture with Python 3. Real serial-adapter or target-hardware behavior needs a hardware run.
