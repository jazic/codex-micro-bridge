# Codex Micro for Orca

Hardware bridge plugin for Orca supporting **Work Louder Codex Micro** and **MelGeek MADE90 (Codex Mode)** (standalone, no dependency on other IDEs or extensions). Originally created by [zhongzhaorui](https://github.com/alexzhong233/codex-micro-bridge) (`alexzhong233/codex-micro-bridge`).

- **Hardware Layer (macOS + Windows)**: macOS uses `native/codex-micro-hid` (IOHID + `CGEvent` + `NSWorkspace`), Windows uses pure-Go cross-compiled `native/codex-micro-hid.exe` (Win32 `hid.dll`/`setupapi.dll` + `SendInput` + foreground window tracking), `src/device-protocol.mjs` (6-slot LED / lightbox / key encoding), and `src/config.mjs` (standalone config stored at `~/.config/codex-micro-orca/config.json` with atomic read-modify-write merges).
- **Status Source**: The worker reads agents across all workspaces via `workspace.list` + `agents.list`, mapping them into 6 slots: `working → thinking`, `blocked/waiting → awaiting`, `done → done (clears unread once focused)`, combined with live `agent.status.changed` events and a 5-second fallback poll.
- **Bot Keys**: In the settings tab, select A1–A6 and use **Key Opens** to pick a project thread, a bot (opens its current Home chat, looked up on each press) or one bot chat. One press opens it. This uses the `orca bot` CLI, since the plugin API cannot open bot chats. Bots on paired servers open through Orca's `orca://bot/<id>` link (Mac only), which reaches the Home chat but not one exact chat.
- **Bot Key Colors**: A bot key shows the bot's open tasks: orange = needs you, blue = in progress, dim white = waiting or planned, off = no open tasks, dim purple = tasks could not be read. A pulse means its Home chat is working. A key for one bot chat shows that chat's status, like a project thread. Tasks are read every 30 seconds, only for bots on a key.
- **Settings Tab** (`panels/index.html` + `panels/app.js`): Click **Codex Micro** in the status bar, or run **Codex Micro: Open Settings**, to open it as a tab in Orca's main area. It displays the MADE90 SuperDock & 2u `+`/`Enter`/`0` keys (or Codex Micro 4×4 layout), pulses live hardware key presses, shows 6-slot LED states, and lets you focus, pin, and remap keys directly. Orca opens a custom editor only for a file, so the plugin keeps a placeholder at `~/.config/codex-micro-orca/Codex Micro/Codex Micro Settings`, and Orca lists that folder as a project named Codex Micro. Settings stay in `config.json`. It needs the Orca desktop app. `src/panel.tsx` is an unregistered native version, kept for its tests.

## Dual-IDE Coexistence (Optional)

- **Zero dependencies in Orca-only mode**: When Antigravity is not installed, the plugin only reads/writes `~/.config/codex-micro-orca/config.json` and `~/.config/codex-micro/owner.json`.
- **When the Antigravity plugin is also installed**: Both plugins maintain separate configs and coordinate Sticky Owner control through `~/.config/codex-micro/owner.json` — switching IDE windows or invoking "Switch Orca ↔ AGY (Hand Over Keyboard)" automatically hands off key events and 6-slot LEDs. Switching to third-party apps (such as a browser) retains the last active IDE owner so hardware wakeups stay intact.

## Action Semantics

- **Agent Slot Key / Settings Tab "Focus"**: Opens the agent's workspace via `workspace.open` and focuses its terminal via `terminal.focus` for terminal agents. Chat agents focus at the workspace level.
- **Approve / Cancel**: Terminal agents use `terminal.sendText` (Enter / Esc); chat agents focus Orca and send Enter/Esc through the native bridge.
- **Slash Commands & Custom Text**: Terminal agents use `terminal.sendText`; chat agents focus Orca and paste text via the native bridge.
- **New Conversation**: Launches a new agent of the same type in the workspace via `agent.launch`, falling back to `Cmd+N` if unavailable.
- **Focus Orca, Switch IDE, Toggle Side Panel, Voice Dictation, Scroll, Custom Shortcuts**: Executed via the native bridge's `CGEvent` and `NSWorkspace` channels.

## Permissions

This plugin uses `trusted-worker` execution (runs a Node worker as your user) and requires approval before loading. Declared capabilities:

- `agent:read`: List agents and subscribe to status events
- `workspace:read` / `workspace:write`: List, open, and focus workspaces
- `terminal:send`: Send text and Enter to terminal agents
- `agent:launch`: Launch a matching agent when starting a new conversation
- `notifications:show`: Say why a bot key could not open its chat
- `storage:own`: Persist focused slot, pinned slots, and acknowledged states

The worker also spawns `native/codex-micro-hid` from the plugin directory (or its local cache) and reads/writes `~/.config/codex-micro-orca/config.json` and `~/.config/codex-micro/owner.json`, and creates the settings tab's placeholder file. On macOS, **Input Monitoring** (and **Accessibility** for synthetic keystrokes) must be granted in System Settings → Privacy & Security.

## Development

```sh
orca plugin validate .
MICRO_ORCA_NO_HARDWARE=1 orca plugin check .
MICRO_ORCA_NO_HARDWARE=1 orca plugin test .
orca plugin dev load .          # Add --approve <fingerprint> if prompted
orca plugin dev watch .
```

Rebuild the Windows native bridge (cross-compiling on macOS/Linux):

```sh
cd ../../native/hid/win && go test -v ./... && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ../../../packages/orca/native/codex-micro-hid.exe .
```

When `MICRO_ORCA_NO_HARDWARE=1` is set, the worker skips spawning the native bridge and skips writing on-disk config/owner files while still reading agent state via the host API.
