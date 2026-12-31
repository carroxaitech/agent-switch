# Security Policy

## Trust Model

Agent Switch follows the **single-owner personal workbench** trust model shared with Agent Remote Dock:

- The local workstation, paired Mobile PWA, and bound Feishu / Telegram account belong to the same owner.
- Account and model injection separates credentials and provider settings across launches; it is **not** an OS-level sandbox against untrusted repositories. Only run Agents inside trusted workspaces.

## Credential Protection

- API keys and tokens are **never** written in plaintext to `settings.json`, logs, or command-line arguments.
- On Windows, stored secrets and Antigravity official OAuth snapshots are protected with `System.Security.Cryptography.ProtectedData` (`DataProtectionScope.CurrentUser`) and persisted as encrypted `.dpapi` blobs under `data/switch/`.
- Ephemeral runtime files (`session-*.settings.json`, `session-*.env`) are created with restricted permissions (`0600` on POSIX) only at launch time and cleaned up on exit or failure.
- Missing credentials or expired official accounts fail explicitly with zero silent fallback.

## Update Safety

- Updates are verified by SHA-256 and semver compatibility bounds before any live file is touched.
- Any archive path targeting `data/`, `updates/`, absolute paths, or parent traversal (`..`) is rejected outright.
- Prior binaries are backed up to `updates/backup/` and restored automatically if replacement or post-apply verification fails.

## Reporting a Vulnerability

Please open a private security advisory on GitHub rather than posting credentials or exploit details in public issues.
