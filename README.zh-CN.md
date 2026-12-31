<div align="center">

# Agent Switch

**多 Agent 统一启动器与账号/模型切换壳** — 在一个方向键终端菜单里管理 **Claude Code**、**Codex CLI**、**Antigravity (`agy`)** 与 **Muse Code (`muse`)**，切换官方多账号或第三方中转模型时**共享原生会话历史不断档**，并可配合 [Agent Remote Dock](https://github.com/carroxaitech/agent-remote-dock) 在手机 PWA / 飞书 / Telegram 远程按预设建会话。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-lightgrey?style=flat-square)](#快速上手)

[English](./README.md) | **简体中文**

</div>

---

## 为什么做 Agent Switch？

同时使用多个 AI 编程 CLI、多个官方账号和第三方中转站时，最痛的点不是配置麻烦，而是**每次切号或切模型都要改全局配置、重登录，甚至把原本的对话历史切散**。

**Agent Switch 采用极简而自然的设计：只注入账号或模型，原生会话完全共享。**

- 账号 A 额度用完？直接切到账号 B 或第三方中转，`/resume` 原地接着刚才的任务干。
- 接入第三方 API？丢一个 **3 行 `.cfg` 文件**，Claude Code、Codex CLI、Antigravity 共用，无需重复折腾。
- 人不在电脑前？通过内置的 **Agent Remote Dock**，在手机 PWA、飞书或 Telegram 里直接按已配置好的账号/模型新建或续接会话。

## 核心特性

- **账号/模型注入 + 原生会话共享**：
  - **Claude Code**：官方多账号切换 `.credentials.json` 与 `~/.claude.json` 中的 `oauthAccount`（自动回写刷新后的令牌）；第三方通过临时 `--settings` 注入。原生 `~/.claude` 会话 100% 共享。
  - **Codex CLI**：官方多账号切换 `~/.codex/auth.json` + 会话级 `-c model_provider="openai"`；第三方通过会话级 `-c` 参数（`custom` provider + 临时环境变量密钥）注入。原生 `~/.codex` 会话共享，不再制造割裂的假 `CODEX_HOME`。
  - **Antigravity (`agy`)**：官方多账号通过 Windows 凭据管理器 + DPAPI 快照切换 OAuth 凭据；第三方通过 `--no-server --settings` + `GEMINI_API_KEY` 注入。原生 `~/.gemini` 会话共享。
  - **Muse Code (`muse`)**：仅隔离 `XDG_CONFIG_HOME` 登录态，原生 `~/.local/share/muse` 会话共享。
- **3 行 `.cfg` 与双端 `/model` 套件**：在 `data/switch/profiles/*.cfg` 写入 `url` / `key` / `model` 即刻生效；可选搭配 `templates/claude/*.json` 与 `templates/codex/*.catalog.json` 提供完整自定义 `/model` 列表。
- **方向键菜单与干净显示**：支持 `↑`/`↓` + `Enter` 直接选择，也保留 `1–4` 和字母快捷键；在 Windows `cmd.exe` 下启动时自动切换 UTF-8 并仅对当前窗口临时应用 `Consolas` 字体（退出还原，不改动全局注册表）。
- **内置远程控制与通道配置**：按 `[R]` 一站式配置 Hub、飞书、Telegram、开机自启与手机配对二维码；主菜单关闭后，Dock 仍通过 `profileResolver` 按需解析预设，全程不暴露密钥。
- **零静默降级与本地加密**：凭据缺失或官方账号未登录时直接明确报错，绝不偷偷走错号计费；本地密钥使用 Windows DPAPI（`CurrentUser`，POSIX 下为 `0600` 文件）加密存储。
- **双轨独立自更新**：`Agent Switch`（壳）与 `Agent Remote Dock`（核心）分轨更新，校验 SHA-256、保护 `data/` 目录并支持失败回滚。

## 快速上手

### 1. Windows 便携部署

1. 下载并解压发布包到任意目录（支持中文和空格路径），或按下方步骤从源码构建。
2. 双击 **`start.bat`** 打开主菜单：
   - **`[1–4]`**（或 `↑`/`↓` + `Enter`）：按当前激活配置直接启动 Claude Code / Codex CLI / Antigravity / Muse Code。
   - **`[5]` 切换配置**：新增/切换官方账号、选择 `.cfg` 第三方模型或删除账号。
   - **`[D]` 切换目录**：切换或收藏常用工作目录。
   - **`[W]` 活动会话**：查看当前活跃的 Dock 会话。
   - **`[R]` 远程管理**：配置 Hub / 飞书 / Telegram、启停 Dock 守护进程、展示手机配对二维码。
   - **`[U]` 检查更新**：独立检查并更新壳程序或 Dock 核心。
3. 需要移动目录或退出后台时，双击 **`stop.bat`** 优雅停止守护进程（显示结果后 3 秒自动关闭）。

### 2. 添加第三方模型（只需 3 行）

在 `data/switch/profiles/<名称>.cfg` 新建文件：

```ini
url   = https://api.example.com
key   = sk-your-api-key
model = claude-sonnet-4-6
# 可选字段：sub_model = ... | effort = high | proxy = direct | inherit | http://127.0.0.1:10808
```

保存后无需重启，在主菜单 `[5] 切换配置` 中即可供 Claude Code、Codex CLI、Antigravity 选用。

### 3. 目录结构

```text
AgentSwitch/
├── start.bat          # Windows 双击启动入口
├── stop.bat           # 优雅停止本实例 Dock 守护进程
├── agent-switch.exe   # Agent Switch 独立单文件主程序
├── core/              # 内置 Agent Remote Dock 核心（cdock.exe / conpty.dll / OpenConsole.exe）
├── data/
│   ├── dock/          # 独立 CARROXDOCK_HOME（Hub / 飞书 / Telegram 配置）
│   └── switch/        # profiles/*.cfg、templates/、账号快照、DPAPI credentials/、日志
└── updates/           # 更新暂存与回滚备份
```

## 从源码构建

需要 [Bun](https://bun.sh/) 1.5+。

```bash
bun install
bun run typecheck
bun test
bun run audit

# 编译独立可执行文件到 dist/agent-switch.exe
bun run build

# 打包 Windows 便携发布包（需准备 Agent Remote Dock 核心二进制）
bun run release
```

## 文档索引

- [安装与部署指南](docs/INSTALL.md)
- [配置参考（`.cfg`、模板套件、官方多账号、远程配置）](docs/CONFIG.md)
- [Agent Remote Dock 集成契约](docs/DOCK_INTEGRATION.md)
- [安全说明](SECURITY.md) | [更新日志](CHANGELOG.md)

## 开源许可

[MIT](LICENSE)
