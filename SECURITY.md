# Security Policy

## Trust Model

Agent Switch follows the **single-owner personal workbench** trust model shared with Agent Remote Dock:

- The local workstation, paired Mobile PWA, and bound Feishu / Telegram account belong to the same owner.
- Account and model injection separates credentials and provider settings across launches; it is **not** an OS-level sandbox against untrusted repositories. Only run Agents inside trusted workspaces.

## Credential Protection

- By default (`secretStorageMode: "dpapi"`), managed API keys and Antigravity official OAuth snapshots on Windows are protected with `System.Security.Cryptography.ProtectedData` (`DataProtectionScope.CurrentUser`) via stdin/stdout pipes and persisted as encrypted `.dpapi` blobs under `data/switch/` (with `0600` files on POSIX). Secrets are never printed to logs.
- Optional 3-line `.cfg` files under `data/switch/profiles/*.cfg` (and explicit `secretStorageMode: "plaintext"` if configured) are local user-owned plaintext files for convenience; keep `data/` private and never commit it to public repositories.
- When configuring Hub, Feishu, or Telegram credentials interactively under `[R]`, Agent Switch forwards the entered secret directly to the local `core/cdock.exe` subcommand without logging it; `cdock` persists channel credentials locally in `data/dock/config.json`.
- Ephemeral runtime files (`session-*.settings.json`, `session-*.env`) are created with restricted permissions (`0600` on POSIX) only at launch time and cleaned up on exit or failure.
- Missing credentials or expired official accounts fail explicitly with zero silent fallback.

## Update Safety

- Updates are verified by SHA-256 and semver compatibility bounds before any live file is touched.
- Any archive path targeting `data/`, `updates/`, absolute paths, or parent traversal (`..`) is rejected outright.
- Prior binaries are backed up to `updates/backup/` and restored automatically if replacement or post-apply verification fails.

## Reporting a Vulnerability

Please open a private security advisory on GitHub rather than posting credentials or exploit details in public issues.
