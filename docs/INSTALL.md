# Installation & Deployment / 安装与部署指南

## 1. Windows Portable Bundle (Recommended / 推荐)

1. Download `agent-switch-v*-win-x64.zip` from GitHub Releases and extract it to any folder (spaces and Unicode paths are supported, e.g., `C:\Tools\AgentSwitch\`).
2. Double-click **`start.bat`** to launch the interactive arrow-key menu.
3. *(Optional)* Press **`[R]`** in the menu to configure **Hub**, **Feishu (Lark)**, **Telegram**, Windows autostart, and display the Mobile PWA pairing QR code.
4. Before moving or deleting the installation folder, double-click **`stop.bat`** to gracefully stop the background `core\cdock.exe` daemon (shows status and closes after 3 seconds).

> **简体中文**：解压发布包到任意目录后双击 `start.bat` 即可使用；如需远程控制，在菜单按 `[R]` 配置 Hub / 飞书 / Telegram 并扫码配对；移动或删除目录前请双击 `stop.bat` 停止后台守护进程。

---

## 2. Prerequisites / 运行前置条件

Install whichever underlying AI CLI(s) you plan to use (you do not need all four):

- **Claude Code**: `claude`
- **Codex CLI**: `codex` (`0.180.0+` baseline)
- **Antigravity**: `agy`
- **Muse Code**: `muse`

---

## 3. Environment Variables / 环境变量（可选）

| Variable | Description / 说明 |
|---|---|
| `AGENT_SWITCH_HOME` | Override install root (default: directory containing `agent-switch.exe`) / 覆盖安装根目录 |
| `AGENT_SWITCH_DOCK_BIN` | Override `cdock.exe` path (default: `<root>/core/cdock.exe`) / 覆盖核心可执行文件路径 |

---

## 4. Building from Source / 从源码构建

Requires [Bun](https://bun.sh/) 1.5+.

```bash
bun install
bun run typecheck
bun test
bun run audit

# Build standalone executable -> dist/agent-switch.exe
bun run build

# Build full portable zip (requires core binaries from Agent Remote Dock)
bun run release
```
