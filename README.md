<div align="center">

# Agent Switch

**Unified multi-Agent launcher & account/model switcher** — run **Claude Code**, **Codex CLI**, **Antigravity (`agy`)**, and **Muse Code (`muse`)** from one arrow-key terminal menu, switch official accounts or third-party relays without losing native session history, and launch any profile remotely via [Agent Remote Dock](https://github.com/carroxaitech/agent-remote-dock).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-lightgrey?style=flat-square)](#quick-start)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

## Why Agent Switch?

Working across multiple AI coding CLIs, multiple official accounts, and third-party API relays quickly becomes messy—manual config edits, repeated logins, and fragmented conversation histories.

**Agent Switch solves this with a simple principle: inject only the account or model, keep native sessions shared.**

- Hit a rate limit on Account A? Switch to Account B—or a third-party relay—and `/resume` straight back into the exact same session.
- Want to try a new third-party provider? Drop a **3-line `.cfg` file** once and use it across Claude Code, Codex CLI, and Antigravity.
- Away from your desk? Select any configured profile from **Mobile PWA, Feishu (Lark), or Telegram** via the bundled **Agent Remote Dock** daemon.

## Key Features

- **Account/Model Injection + Shared Native Sessions**:
  - **Claude Code**: Swaps `.credentials.json` + `oauthAccount` for official multi-account (auto-syncs refreshed tokens) or passes ephemeral `--settings` for third-party relays. Native `~/.claude` sessions stay 100% shared.
  - **Codex CLI**: Swaps `~/.codex/auth.json` + session-only `-c model_provider="openai"` for official multi-account, or passes session-only `-c` overrides (`custom` provider + ephemeral env key) for relays. Native `~/.codex` sessions stay shared with no fake `CODEX_HOME`.
  - **Antigravity (`agy`)**: Snapshots/restores the Windows Credential Manager OAuth entry via DPAPI for official multi-account, or passes `--no-server --settings` + `GEMINI_API_KEY` for relays. Native `~/.gemini` sessions stay shared.
  - **Muse Code (`muse`)**: Isolates only `XDG_CONFIG_HOME` (login state) while keeping native `~/.local/share/muse` sessions shared.
- **3-Line `.cfg` & Dual `/model` Suites**: Plain `url` / `key` / `model` files in `data/switch/profiles/*.cfg` take effect immediately. Pair optional `templates/claude/*.json` or `templates/codex/*.catalog.json` for full custom `/model` menus.
- **Arrow-Key Terminal Menu**: Navigate with `↑`/`↓` + `Enter`, or press `1–4` / single-letter hotkeys directly. Automatically sets UTF-8 and applies `Consolas` for the current `cmd.exe` window (restored on exit; zero global registry edits).
- **Built-in Remote Control & Pairing**: Press `[R]` to configure Hub, Feishu, Telegram, Windows autostart, and display the pairing QR code. Even when the menu is closed, Dock calls `agent-switch` on demand via `profileResolver` without exposing secrets.
- **Zero Silent Fallback & Encrypted Secrets**: Missing credentials or expired logins fail explicitly instead of silently billing another account. Secrets are encrypted at rest via Windows DPAPI (`CurrentUser`, `0600` on POSIX).
- **Dual-Track Independent Updates**: Update `Agent Switch` (shell) and `Agent Remote Dock` (core) independently with SHA-256 checks, `data/` write protection, and automatic rollback.

## Quick Start

### 1. Portable Windows Setup

1. Download and extract the release zip to any folder (spaces/Unicode paths supported), or build from source below.
2. Double-click **`start.bat`** to open the interactive menu:
   - **`[1–4]`** (or `↑`/`↓` + `Enter`): Launch Claude Code / Codex CLI / Antigravity / Muse Code with your active profile.
   - **`[5]` Switch Config**: Add/switch official accounts, pick `.cfg` relays, or delete accounts.
   - **`[D]` Directory**: Switch or pin working directories.
   - **`[W]` Sessions**: View active Dock sessions.
   - **`[R]` Remote**: Configure Hub / Feishu / Telegram, manage the Dock daemon, and scan the pairing QR code.
   - **`[U]` Update**: Check and apply Shell/Core updates.
3. Double-click **`stop.bat`** whenever you want to cleanly stop the background Dock daemon (prints status and closes after 3s).

### 2. Add a Third-Party Model (3 Lines)

Create `data/switch/profiles/<name>.cfg`:

```ini
url   = https://api.example.com
key   = sk-your-api-key
model = claude-sonnet-4-6
# Optional: sub_model = ... | effort = high | proxy = direct | inherit | http://127.0.0.1:10808
```

Drop the file and immediately select it under `[5] Switch Config` for Claude Code, Codex CLI, or Antigravity.

### 3. Directory Layout

```text
AgentSwitch/
├── start.bat          # Double-click launcher (Windows)
├── stop.bat           # Gracefully stop local Dock daemon
├── agent-switch.exe   # Standalone Agent Switch binary
├── core/              # Bundled Agent Remote Dock core (cdock.exe, conpty.dll, OpenConsole.exe)
├── data/
│   ├── dock/          # Isolated CARROXDOCK_HOME (Hub / Feishu / Telegram config)
│   └── switch/        # profiles/*.cfg, templates/, accounts, DPAPI credentials/, logs/
└── updates/           # Staging & rollback backups
```

## Build from Source

Requires [Bun](https://bun.sh/) 1.5+.

```bash
bun install
bun run typecheck
bun test
bun run audit

# Compile standalone binary to dist/agent-switch.exe
bun run build

# Package portable Windows bundle (requires core binaries from Agent Remote Dock)
bun run release
```

## Documentation

- [Installation & Deployment](docs/INSTALL.md)
- [Configuration Guide (`.cfg`, Suites, Multi-Account, Remote)](docs/CONFIG.md)
- [Agent Remote Dock Integration](docs/DOCK_INTEGRATION.md)
- [Security Policy](SECURITY.md) | [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
