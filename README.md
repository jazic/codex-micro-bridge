# Codex Micro Bridge

> Upstream author: [zhongzhaorui](https://github.com/alexzhong233/codex-micro-bridge) (`alexzhong233/codex-micro-bridge`). This English fork is maintained at `jazic/codex-micro-bridge`.

Unified hardware bridge repository connecting **Work Louder Codex Micro** and **MelGeek MADE90 (Codex Mode)** to **Antigravity** and **Orca**: live 6-slot agent status LEDs, visual keymap configuration, customizable hardware actions, and Sticky Owner coordination across both IDEs.

## Repository Structure

```text
codex-micro-bridge/
├── native/                     # Native bridge & hook sources (shared HID bridge for Antigravity and Orca)
│   ├── hid/macos/              # macOS IOHID + CGEvent + NSWorkspace native bridge (Objective-C)
│   ├── hid/win/                # Windows hid.dll + SendInput native bridge (Go)
│   ├── hook/macos/             # Antigravity hook UNIX socket client (C)
│   └── hook/win/               # Antigravity hook loopback TCP client (Go)
├── packages/
│   ├── shared/                 # Shared core modules (protocol, Sticky Owner, config & action core)
│   ├── agy/                    # Antigravity plugin (codex-micro-agy)
│   └── orca/                   # Orca plugin (codex-micro-orca)
├── scripts/
│   ├── build-native.sh         # Compile native binaries (Go builds use -trimpath -ldflags="-s -w")
│   ├── sync-shared.mjs         # Sync/verify packages/shared into standalone agy and orca packages
│   ├── install-agy.sh          # Sync shared modules, build, and install Antigravity plugin to ~/.gemini/config/plugins/codex-micro-agy
│   └── install-orca.sh         # Sync shared modules, build, and validate Orca plugin at packages/orca
├── tests/
│   └── shared.test.mjs         # Unit tests for shared core modules and hook-bridge
└── .github/workflows/release.yml
```

## Quick Build & Install

> Prebuilt binaries are excluded via `.gitignore`. Windows Go cross-compilation uses `-trimpath -ldflags="-s -w"` so no local host paths are embedded.

### 1. Build All Native Binaries

```sh
sh scripts/build-native.sh
```

Produces:
- `packages/agy/native/`: `codex-micro-hid`, `codex-micro-hid.exe`, `codex-micro-hook`, `codex-micro-hook.exe`
- `packages/orca/native/`: `codex-micro-hid`, `codex-micro-hid.exe`

### 2. Install for Antigravity

```sh
sh scripts/install-agy.sh
```

### 3. Validate / Install the Orca Plugin

```sh
# Option A: Install directly from GitHub (downloads & SHA-256 verifies the native bridge on first run)
orca plugin install jazic/codex-micro-bridge
# Confirm with --approve <fingerprint> as prompted

# Option B: Build from local source and install
sh scripts/install-orca.sh
orca plugin install ./packages/orca
# Or load in dev mode:
orca plugin dev load ./packages/orca --approve
```

## Testing

```sh
# Shared core & hook-bridge unit tests + sync check
node --test tests/shared.test.mjs
node scripts/sync-shared.mjs --check

# Go protocol & Windows hook unit tests
go -C native/hid/win test ./...
go -C native/hook/win test ./...

# Orca plugin unit tests & panel check
MICRO_ORCA_NO_HARDWARE=1 orca plugin test ./packages/orca
```

## Dual-IDE Coexistence

When both the Antigravity and Orca plugins are enabled, they coordinate Sticky Owner control automatically via `~/.config/codex-micro/owner.json`: switching the frontmost IDE window or triggering the host handover action smoothly transfers key events and 6-slot LED control.
