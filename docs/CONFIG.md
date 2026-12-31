# Configuration Guide / 配置指南

Agent Switch separates **account/model injection** from **session storage**: switching between official accounts or third-party relays never splits your native conversation history.

> **核心原则**：只注入账号与模型参数，保留各 Agent 原生会话目录，切换账号或第三方中转后仍可直接 `/resume` 原有会话。

---

## 1. Data Layout (`data/switch/`) / 数据目录结构

| Path | Purpose / 用途 |
|---|---|
| `profiles/*.cfg` | 3-line third-party API configs (`url` / `key` / `model`), shared across Claude, Codex, and Antigravity |
| `templates/claude/*.json` | Optional Claude Code full `/model` suite templates (auto-paired with `profiles/<name>.cfg`) |
| `templates/codex/*.catalog.json` | Optional Codex CLI `model_catalog_json` suite templates (auto-paired with `profiles/<name>.cfg`) |
| `environments/` | Official account credential snapshots (`claude`, `codex`, `agy` DPAPI, `muse` `XDG_CONFIG_HOME`) and ephemeral per-session runtime files |
| `credentials/` | Windows DPAPI (`CurrentUser`) encrypted secrets (`0600` files on POSIX) |
| `settings.json` | Default Agent, active Profile per Agent, last launch memory, proxy fallback |
| `workspaces.json` | Pinned & recent working directories |

---

## 2. Third-Party Models (3-Line `.cfg`) / 第三方模型配置

Create `data/switch/profiles/<name>.cfg`:

```ini
url   = https://api.example.com
key   = sk-your-api-key
model = claude-sonnet-4-6

# Optional fields / 可选字段:
# sub_model = claude-haiku-4-5
# effort    = high          # low | medium | high | xhigh (Codex / Claude)
# proxy     = direct        # direct (default, clears proxy env) | inherit | http://127.0.0.1:10808
```

How each Agent injects the **same `.cfg`** without polluting global config or fragmenting sessions:

- **Claude Code**: Renders an ephemeral `--settings <session.json>` with `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_SUBAGENT_MODEL`, and `--model`.
- **Codex CLI**: Passes session-only `-c` overrides (`model_provider="custom"`, `model_providers.custom.base_url` with `/v1` auto-appended, `wire_api="responses"`, `env_key="AGENT_SWITCH_CODEX_API_KEY"`) plus an ephemeral `.env` file. Native `~/.codex` sessions remain shared.
- **Antigravity (`agy`)**: Passes `--no-server --settings <merged.json>` and injects `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL` via ephemeral `.env`.

---

## 3. Dual Custom `/model` Suites / 双端自定义 `/model` 套件

Store your relay URL & API key once in `data/switch/profiles/<suite>.cfg`, then place optional templates with the same base name:

- `data/switch/templates/claude/<suite>.json` → appears as `suite-claude-<suite>`
- `data/switch/templates/codex/<suite>.catalog.json` → appears as `suite-codex-<suite>`

Editing the key in `profiles/<suite>.cfg` updates both Agents immediately; editing either template updates that Agent's `/model` list without recompiling.

---

## 4. Multi-Account Official Login / 官方多账号管理

All four Agents support saving and switching multiple official accounts while sharing native sessions:

| Agent | Account Injection Mechanism | Native Sessions |
|---|---|---|
| **Claude Code** | Snapshots & swaps `.credentials.json` + `oauthAccount` in `~/.claude.json` (auto-syncs active refreshed tokens back) | Shared (`~/.claude`) |
| **Codex CLI** | Snapshots & swaps `~/.codex/auth.json` (auto-syncs refreshed tokens) + `-c model_provider="openai"` `-c cli_auth_credentials_store="file"` | Shared (`~/.codex`) |
| **Antigravity (`agy`)** | Snapshots & restores Windows Credential Manager entry (`gemini:antigravity-unified`) via Win32 Cred API + DPAPI | Shared (`~/.gemini`) |
| **Muse Code (`muse`)** | Isolates `XDG_CONFIG_HOME` only | Shared (`~/.local/share/muse`) |

**Workflow / 操作流程**:
1. Open `start.bat` → **`[5]` Switch Config** → pick an Agent.
2. Select **`[1] 官方登录 (新增账号)`** to run native OAuth login and archive the account snapshot.
3. Saved accounts appear directly in the arrow-key list (and in remote PWA / Feishu / Telegram pickers). Select any account to switch and launch.
4. Select **`[X]`** to delete an expired or unused account snapshot.

---

## 5. Remote Control Setup (Hub / Feishu / Telegram) / 远程控制配置

Press **`[R]`** in the main menu to configure everything interactively without editing JSON manually:

- **Hub**: Set `hubUrl` (`wss://<your-hub>/agent`), `deviceToken`, and `deviceName`.
- **Feishu (Lark)**: Enter `App ID` & `App Secret`, then generate a one-time `/bind` code.
- **Telegram**: Enter `Bot Token` & optional proxy, then generate a one-time `/bind` code.
- **Pairing QR**: Display the E2EE pairing QR code for Mobile PWA or rotate keys.
- **Autostart & Daemon**: Start/restart/stop `core\cdock.exe` and toggle Windows startup.

To re-register `profileResolver` in `data/dock/config.json` from CLI:

```powershell
.\agent-switch.exe sync-dock
```

See [DOCK_INTEGRATION.md](DOCK_INTEGRATION.md) for the resolver protocol.
