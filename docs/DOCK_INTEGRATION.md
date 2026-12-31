# Agent Remote Dock Integration / Dock 联调契约

Agent Switch depends unidirectionally on **[Agent Remote Dock](https://github.com/carroxaitech/agent-remote-dock)** (`>=3.1.0 <4.0.0`). Agent Remote Dock remains 100% standalone and usable without Agent Switch.

> **单向依赖**：Agent Switch 依赖 Agent Remote Dock 核心提供远程托管与多端同步；Agent Remote Dock 本身完全独立运行。

---

## 1. Isolated Dock Data Directory / 独立数据目录

Whenever Agent Switch invokes `core/cdock.exe`, it explicitly passes:

- `CARROXDOCK_HOME=<installRoot>/data/dock`
- Strips any inherited `CLAUDEDOCK_HOME` to avoid interfering with other Dock instances on the same host.

---

## 2. On-Demand Remote Profile Resolver / 按需远程预设解析

Even when the Agent Switch interactive menu is closed, Mobile PWA, Feishu, and Telegram can create sessions using your configured profiles. Configure `profileResolver` in `data/dock/config.json` (done automatically by `agent-switch sync-dock` or `[R]` in the menu):

```json
{
  "profileResolver": {
    "command": "C:\\Tools\\AgentSwitch\\agent-switch.exe",
    "timeoutMs": 5000
  }
}
```

Dock Daemon invokes two controlled subcommands:

1. **`agent-switch list-profiles --remote-only --json`**
   Returns `{ ok, profiles: RemoteProfileSummary[] }` (`id`, `rev`, `agent`, `label`, `mode`, `summary`, `isDefault`) — **no secrets and no local file paths**.
2. **`agent-switch resolve --profile=<id> --cwd=<dir> --remote --json [--continue]`**
   Enforces `remoteEnabled === true` via `--remote` and uses `--flag=value` syntax to prevent option injection. Applies official account snapshot injection (if needed) or materializes ephemeral third-party runtime files locally, then returns `{ ok, launchId, agent, profileId, profileRev, profileLabel, summary, windowTitle, overrides }` where `overrides` contains controlled fields (`settingsPath`, `model`, `envFile`, `clearProxyEnv`, `clearAuthEnv`).

If resolution fails (for example, missing API key or unlogged official account), Dock rejects `session.open` explicitly and **never silently falls back** to another account or provider.
