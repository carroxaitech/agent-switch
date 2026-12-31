# Changelog

All notable changes to **Agent Switch** will be documented in this file.

## [2.0.0] - 2026-12-31

### Added
- **Account/Model Injection + Shared Native Sessions** across **Claude Code**, **Codex CLI**, **Antigravity (`agy`)**, and **Muse Code (`muse`)**: switch official accounts or third-party relays while keeping native conversation histories resumable.
- **Multi-account official login** with automatic token sync-back:
  - Claude Code: `.credentials.json` + `~/.claude.json` `oauthAccount` snapshots.
  - Codex CLI: `~/.codex/auth.json` snapshots + session-only `-c model_provider="openai"`.
  - Antigravity (`agy`): Windows Credential Manager (`gemini:antigravity-unified`) snapshots via Win32 Cred API + DPAPI.
  - Muse Code (`muse`): `XDG_CONFIG_HOME`-only isolation with shared native sessions.
- **3-line `.cfg` third-party configs** (`data/switch/profiles/*.cfg`) and auto-paired dual `/model` suite templates (`templates/claude/*.json`, `templates/codex/*.catalog.json`).
- **Arrow-key terminal UI** (`↑`/`↓` + `Enter`, direct `1–4` / letter hotkeys) with window-scoped Windows console UTF-8 + `Consolas` font injection (restored on exit, zero registry writes).
- **Built-in remote management menu (`[R]`)** for Agent Remote Dock Hub, Feishu (Lark), Telegram, Windows autostart, and E2EE pairing QR code, plus on-demand `list-profiles` / `resolve` CLI for remote profile selection.
- **Platform credential protection** via Windows DPAPI (`CurrentUser`, stdin/stdout pipes; `0600` on POSIX) and zero-silent-fallback enforcement.
- **Dual-track independent updater** (`shell` and `core`) with semver compatibility checks, SHA-256 verification, `data/` protection, and automatic rollback.
- **Graceful `stop.bat`** with clear status output and 3-second auto-close.
