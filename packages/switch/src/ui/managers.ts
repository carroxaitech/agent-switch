import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatDockRemoteStatus,
  listDockSessions,
  probeDockHealth,
  runDockCapture,
  runDockInteractive,
} from "../dock-bridge";
import { formatDoctorReport, runDoctor } from "../doctor";
import {
  IsolationError,
  listEffectiveProfiles,
  type EffectiveProfileItem,
} from "../isolation";
import { executeLaunch } from "../launcher";
import {
  deleteOfficialDomain,
  isMultiAccountAgent,
  reloginOfficialDomain,
  runNewOfficialLogin,
  type MultiAccountAgent,
} from "../official-domains";
import { sanitizeSegment } from "../paths";
import { AGENT_KINDS, AGENT_LABELS, type AgentKind, type Workspace } from "../schema";
import type { SecretStore } from "../secrets";
import type { SwitchStore } from "../store";
import type { SelectMenuItem, TerminalIO } from "./terminal";

export interface UiContext {
  store: SwitchStore;
  secrets: SecretStore;
  io: TerminalIO;
  activeCwd: string;
  setActiveCwd: (cwd: string) => void;
}

const C = {
  cyan: "\x1b[96m",
  green: "\x1b[92m",
  red: "\x1b[91m",
  yellow: "\x1b[93m",
  gray: "\x1b[90m",
  reset: "\x1b[0m",
};
const paint = (code: string, text: string) => (process.stdout.isTTY ? `${code}${text}${C.reset}` : text);
const tagOk = () => paint(C.green, "[OK]");
const tagWarn = () => paint(C.yellow, "[!]");
const tagErr = () => paint(C.red, "[X]");

function makeId(prefix: string, name: string): string {
  try {
    const slug = sanitizeSegment(name).slice(0, 32);
    return `${prefix}-${slug}-${randomBytes(2).toString("hex")}`;
  } catch {
    return `${prefix}-${randomBytes(4).toString("hex")}`;
  }
}

function formatProfileDisplay(item: EffectiveProfileItem): string {
  return item.summary ? `${item.profile.label}  ${item.summary}` : item.profile.label;
}

/**
 * 发起全新官方登录（登录与启动分离）：
 * - 登录成功后自动保存账号凭据，返回列表即可 ↑/↓ 回车启动
 * - 若该内核当前默认仍是“官方登录”占位项，自动将刚登录的账号设为默认
 */
export async function triggerNewOfficialLoginOnly(
  ctx: UiContext,
  agent: MultiAccountAgent,
): Promise<boolean> {
  const { store, io } = ctx;
  io.clear();
  io.println(`\n正在启动 ${AGENT_LABELS[agent]} 官方登录...`);
  io.suspend();
  const loginRes = runNewOfficialLogin(store.paths, agent, {
    proxyUrl: store.loadSettings().defaultProxyUrl,
  });
  if (!loginRes.ok || !loginRes.profileId) {
    io.println(`\n${tagWarn()} 登录未完成: ${loginRes.reason ?? "已取消"}`);
    await io.pause();
    return false;
  }

  const settings = store.loadSettings();
  let promotedDefault = false;
  if (settings.defaultProfileByAgent[agent] === `native-${agent}`) {
    store.setDefaultProfile(agent, loginRes.profileId);
    promotedDefault = true;
  }

  const actionNote = loginRes.updatedExisting
    ? `已刷新账号: ${loginRes.email}（原有历史会话已保留）`
    : `已保存账号: ${loginRes.email}`;
  const defaultNote = promotedDefault ? "，并已设为默认" : "";
  io.println(`\n${tagOk()} ${actionNote}${defaultNote}。返回列表选中该账号回车即可启动会话。`);
  await io.pause();
  return true;
}

/** [切换配置] 先 ↑/↓ 选内核，再 ↑/↓ 选配置；单键 D 设为默认 / C 继续上次会话 / X 删除账号 */
export async function manageProfilesQuick(ctx: UiContext): Promise<void> {
  const { store, io } = ctx;
  let agentCursor = 0;

  while (true) {
    const agentItems: SelectMenuItem<AgentKind>[] = AGENT_KINDS.map((a) => {
      const def = store.getDefaultProfile(a);
      const item = listEffectiveProfiles(store, a).find((it) => it.profile.id === def.id);
      const defText = item ? formatProfileDisplay(item) : def.label;
      return {
        label: AGENT_LABELS[a].padEnd(18),
        detail: `当前默认: ${defText}`,
        value: a,
      };
    });

    const pickedAgent = await io.selectMenu<AgentKind>({
      headerLines: [
        paint(C.cyan, "=== 切换配置 · 选择内核 ==="),
        "------------------------------------------------------------",
      ],
      items: agentItems,
      initialIndex: agentCursor,
    });
    if (pickedAgent.kind !== "select") return;
    agentCursor = pickedAgent.index;
    const agent = pickedAgent.value;

    let profCursor = 0;
    let statusBanner = "";
    while (true) {
      const items = listEffectiveProfiles(store, agent);
      const defaultIdx = items.findIndex((it) => it.isDefault);
      if (profCursor === 0 && defaultIdx > 0) profCursor = defaultIdx;
      if (profCursor >= items.length) profCursor = Math.max(0, items.length - 1);

      const savedOfficials = items.filter((it) => it.source === "official_domain" && it.officialDomain);
      const menuItems: SelectMenuItem<EffectiveProfileItem>[] = items.map((it) => ({
        label: it.profile.label,
        ...(it.summary ? { detail: it.summary } : {}),
        value: it,
        marked: it.isDefault,
      }));

      const headerLines = [
        paint(C.cyan, `=== ${AGENT_LABELS[agent]} · 配置列表 ===`),
        ...(statusBanner ? [`  ${statusBanner}`] : []),
        "------------------------------------------------------------",
      ];
      statusBanner = "";

      const opsText = savedOfficials.length > 0
        ? "  对当前高亮项: [Enter] 启动  [D] 设为默认  [C] 继续上次会话  [X] 删除账号"
        : "  对当前高亮项: [Enter] 启动  [D] 设为默认  [C] 继续上次会话";

      const res = await io.selectMenu<EffectiveProfileItem>({
        headerLines,
        footerLines: [
          "------------------------------------------------------------",
          paint(C.gray, opsText),
        ],
        items: menuItems,
        initialIndex: profCursor,
        hotkeys: {
          D: "default",
          C: "continue",
          ...(savedOfficials.length > 0 ? { X: "delete" } : {}),
        },
      });

      if (res.kind === "cancel") break;
      profCursor = res.index;
      const chosen = res.value;
      if (!chosen) continue;

      if (res.kind === "select") {
        if (isMultiAccountAgent(agent) && chosen.profile.id === `native-${agent}`) {
          await triggerNewOfficialLoginOnly(ctx, agent);
        } else {
          await runSelectedProfile(ctx, chosen.profile.id, false, ctx.activeCwd, chosen);
        }
        continue;
      }

      // 单键作用于当前高亮项
      if (res.action === "default") {
        if (isMultiAccountAgent(agent) && chosen.profile.id === `native-${agent}`) {
          statusBanner = `${tagWarn()} 请先选择已登录的官方账号或第三方配置再按 D 设为默认`;
          continue;
        }
        store.setDefaultProfile(agent, chosen.profile.id);
        statusBanner = `${tagOk()} 已将「${formatProfileDisplay(chosen)}」设为默认`;
      } else if (res.action === "continue") {
        if (isMultiAccountAgent(agent) && chosen.profile.id === `native-${agent}`) {
          statusBanner = `${tagWarn()} 请先选择已登录的官方账号或第三方配置再按 C 继续会话`;
          continue;
        }
        await runSelectedProfile(ctx, chosen.profile.id, true, ctx.activeCwd, chosen);
      } else if (res.action === "delete") {
        if (!chosen.officialDomain) {
          statusBanner = `${tagWarn()} 仅已保存的官方账号支持按 X 删除`;
          continue;
        }
        io.clear();
        const ok = await io.confirm(
          `确认删除已保存的账号「${chosen.officialDomain.displayAccount}」（不影响原生历史会话）?`,
          false,
        );
        if (ok) {
          deleteOfficialDomain(store.paths, store, agent, chosen.officialDomain.domainId);
          statusBanner = `${tagOk()} 已删除账号: ${chosen.officialDomain.displayAccount}`;
          profCursor = Math.max(0, profCursor - 1);
        }
      }
    }
  }
}

export async function runSelectedProfile(
  ctx: UiContext,
  profileId: string,
  continueLast: boolean,
  cwd: string,
  item?: EffectiveProfileItem,
): Promise<void> {
  const { store, secrets, io } = ctx;
  try {
    io.clear();
    io.suspend();
    const res = await executeLaunch({
      store,
      secrets,
      profileId,
      cwd,
      continueLast,
    });
    if (res.launch?.ok) {
      const label = res.plan.summary ? `${res.plan.profileLabel} · ${res.plan.summary}` : res.plan.profileLabel;
      io.println(`\n${tagOk()} 已打开 ${AGENT_LABELS[res.plan.agent]} · ${label}`);
    } else {
      io.println(`\n${tagErr()} 启动失败: ${res.launch?.message ?? res.launch?.code ?? "未知错误"}`);
    }
    await io.pause();
  } catch (err) {
    // 若已保存的官方账号登录失效，提供 ↑/↓ 列表选择重登或删除
    if (
      err instanceof IsolationError &&
      (err.code === "OFFICIAL_AUTH_EXPIRED" || err.code === "OFFICIAL_AUTH_MISSING") &&
      item?.officialDomain
    ) {
      const off = item.officialDomain;
      const pick = await io.selectMenu<"relogin" | "delete" | "back">({
        headerLines: [
          paint(C.cyan, "=== 官方账号登录已失效 ==="),
          `  ${tagWarn()} ${err.message}`,
          "------------------------------------------------------------",
        ],
        items: [
          { label: "重新登录刷新", detail: off.displayAccount, value: "relogin" },
          { label: "删除该账号", detail: "仅移除归档凭据，不影响原生会话", value: "delete" },
          { label: "返回", value: "back" },
        ],
      });
      if (pick.kind === "select" && pick.value === "relogin") {
        io.clear();
        io.suspend();
        const relogin = reloginOfficialDomain(store.paths, off.agent, off.domainId, {
          proxyUrl: store.loadSettings().defaultProxyUrl,
        });
        if (relogin.ok) {
          io.println(`\n${tagOk()} 已刷新登录: ${relogin.status.email ?? off.displayAccount}。返回列表选中即可启动。`);
          await io.pause();
          return;
        }
        io.println(`\n${tagWarn()} 重新登录未完成: ${relogin.reason ?? ""}`);
        await io.pause();
      } else if (pick.kind === "select" && pick.value === "delete") {
        io.clear();
        if (await io.confirm(`确认删除「${off.displayAccount}」?`, false)) {
          deleteOfficialDomain(store.paths, store, off.agent, off.domainId);
          io.println(`${tagOk()} 已删除账号: ${off.displayAccount}`);
          await io.pause();
        }
      }
      return;
    }

    io.println(`\n${tagErr()} 启动失败: ${err instanceof Error ? err.message : String(err)}`);
    await io.pause();
  }
}

/** [D] 工作目录切换（↑/↓ 切换目录，单键 A 添加 / X 移除当前高亮目录） */
export async function manageWorkspaces(ctx: UiContext): Promise<void> {
  const { store, io } = ctx;
  let cursor = 0;
  let banner = "";

  while (true) {
    const list = store.loadWorkspaces();
    const curIdx = list.findIndex((w) => w.path.toLowerCase() === ctx.activeCwd.toLowerCase());
    if (cursor === 0 && curIdx > 0) cursor = curIdx;
    if (cursor >= list.length) cursor = Math.max(0, list.length - 1);

    const items: SelectMenuItem<Workspace>[] = list.map((w) => ({
      label: w.label ? `${w.label}` : w.path,
      ...(w.label ? { detail: w.path } : {}),
      value: w,
      marked: w.path.toLowerCase() === ctx.activeCwd.toLowerCase(),
    }));

    const headerLines = [
      paint(C.cyan, "=== 工作目录 ==="),
      `  当前目录: ${ctx.activeCwd}`,
      ...(banner ? [`  ${banner}`] : []),
      "------------------------------------------------------------",
    ];
    banner = "";

    const res = await io.selectMenu<Workspace>({
      headerLines,
      footerLines: [
        "------------------------------------------------------------",
        paint(C.gray, "  快捷键: [Enter] 切换选中目录  [A] 添加目录  [X] 移除当前高亮目录"),
      ],
      items,
      initialIndex: cursor,
      emptyMessage: "暂无常用目录（按 A 添加）",
      hotkeys: {
        A: "add",
        ...(list.length > 0 ? { X: "remove" } : {}),
      },
    });

    if (res.kind === "cancel") return;
    cursor = res.index;

    if (res.kind === "select") {
      if (!existsSync(res.value.path)) {
        banner = `${tagWarn()} 目录不存在: ${res.value.path}`;
      } else {
        ctx.setActiveCwd(res.value.path);
        return;
      }
      continue;
    }

    if (res.action === "add") {
      io.clear();
      io.println("=== 添加工作目录 ===");
      const rawPath = await io.ask("输入目录路径", ctx.activeCwd);
      if (!rawPath) continue;
      const abs = resolve(rawPath);
      if (!existsSync(abs)) {
        banner = `${tagWarn()} 目录不存在: ${abs}`;
        continue;
      }
      const label = await io.ask("备注名称（回车跳过）");
      const ws: Workspace = {
        id: makeId("ws", label || abs),
        path: abs,
        ...(label ? { label } : {}),
        pinned: true,
        createdAt: new Date().toISOString(),
      };
      store.upsertWorkspace(ws);
      ctx.setActiveCwd(abs);
      banner = `${tagOk()} 已添加并切换到 ${abs}`;
    } else if (res.action === "remove" && res.value) {
      store.deleteWorkspace(res.value.id);
      banner = `${tagOk()} 已移除目录: ${res.value.path}`;
      cursor = Math.max(0, cursor - 1);
    }
  }
}

/** [W] 活动会话 */
export async function showActiveSessions(ctx: UiContext): Promise<void> {
  ctx.io.clear();
  const sessions = await listDockSessions(ctx.store.paths);
  ctx.io.println(paint(C.cyan, "=== 活动会话 ==="));
  if (sessions.length === 0) {
    ctx.io.println("  当前没有进行中的会话。");
  } else {
    for (const s of sessions) {
      ctx.io.println(`  - ${s.title ?? s.sessionId}  [${s.agent ?? ""}]  ${s.cwd ?? ""}`);
    }
  }
  await ctx.io.pause();
}

/** 飞书 / Telegram 通道设置与绑定码管理 */
async function manageChannelsQuick(ctx: UiContext): Promise<void> {
  const { store, io } = ctx;
  let cursor = 0;

  while (true) {
    const statusCap = runDockCapture(store.paths, ["channel", "status"]);
    const statusLines = statusCap.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    type ChannelAction = "set-tg" | "set-feishu" | "bind-code" | "unbind" | "disable";
    const items: SelectMenuItem<ChannelAction>[] = [
      { label: "设置 Telegram 机器人", detail: "填入 Bot Token 与可选代理", value: "set-tg" },
      { label: "设置飞书应用", detail: "填入 App ID 与 App Secret", value: "set-feishu" },
      { label: "获取一次性绑定码 (/bind)", detail: "在飞书/TG 发送绑定当前电脑", value: "bind-code" },
      { label: "解除绑定", detail: "解除已绑定的飞书或 TG 用户", value: "unbind" },
      { label: "停用通道", detail: "停用飞书或 Telegram 接入", value: "disable" },
    ];

    const res = await io.selectMenu<ChannelAction>({
      headerLines: [
        paint(C.cyan, "=== 飞书 / Telegram 绑定与通道设置 ==="),
        ...(statusLines.length > 0
          ? statusLines.map((l) => `  ${l}`)
          : ["  暂无通道状态（请确认 core\\cdock.exe 可用）"]),
        "------------------------------------------------------------",
      ],
      items,
      initialIndex: cursor,
    });
    if (res.kind !== "select") return;
    cursor = res.index;

    if (res.value === "set-tg") {
      io.clear();
      io.println("=== 设置 Telegram 机器人 ===");
      io.println("在 Telegram 里找 @BotFather，发送 /newbot 创建机器人，将令牌粘贴到下面：");
      const token = await io.askSecret("机器人令牌 (回车取消)");
      if (!token) continue;
      const proxy = await io.ask("代理地址（国内一般填 http://127.0.0.1:10808，直接回车不用代理）");
      const args = ["channel", "set-telegram", "--token", token];
      if (proxy) args.push("--proxy", proxy);
      io.suspend();
      const rc = runDockInteractive(store.paths, args);
      if (rc === 0) {
        const health = await probeDockHealth(store.paths, 400);
        if (!health.running) {
          io.println("正在启动后台服务以接入 Telegram...");
          runDockInteractive(store.paths, ["daemon", "restart"]);
        }
      }
      await io.pause();
    } else if (res.value === "set-feishu") {
      io.clear();
      io.println("=== 设置飞书应用 ===");
      io.println("在飞书开放平台创建企业自建应用，开启机器人能力，事件与回调均选「使用长连接接收」：");
      const appId = await io.ask("App ID（cli_ 开头，回车取消）");
      if (!appId) continue;
      const appSecret = await io.askSecret("App Secret (回车取消)");
      if (!appSecret) continue;
      io.suspend();
      const rc = runDockInteractive(store.paths, ["channel", "set-feishu", "--app-id", appId, "--app-secret", appSecret]);
      if (rc === 0) {
        const health = await probeDockHealth(store.paths, 400);
        if (!health.running) {
          io.println("正在启动后台服务以接入飞书...");
          runDockInteractive(store.paths, ["daemon", "restart"]);
        }
      }
      await io.pause();
    } else if (res.value === "bind-code") {
      io.clear();
      io.suspend();
      const rc = runDockInteractive(store.paths, ["channel", "bind-code"]);
      if (rc === 0) {
        const health = await probeDockHealth(store.paths, 400);
        if (!health.running) {
          io.println("提示：后台服务当前未运行，正在启动后台服务以接收 /bind 消息...");
          runDockInteractive(store.paths, ["daemon", "restart"]);
        }
      }
      await io.pause();
    } else if (res.value === "unbind" || res.value === "disable") {
      const actionLabel = res.value === "unbind" ? "解除绑定" : "停用通道";
      const subCmd = res.value;
      const pick = await io.selectMenu<"feishu" | "telegram">({
        headerLines: [
          paint(C.cyan, `=== 选择要${actionLabel}的通道 ===`),
          "------------------------------------------------------------",
        ],
        items: [
          { label: "飞书", value: "feishu" },
          { label: "Telegram", value: "telegram" },
        ],
      });
      if (pick.kind === "select") {
        io.clear();
        io.suspend();
        runDockInteractive(store.paths, ["channel", subCmd, pick.value]);
        await io.pause();
      }
    }
  }
}

/** 远程 Hub 与设备配置 */
async function manageHubQuick(ctx: UiContext): Promise<void> {
  const { store, io } = ctx;
  let cursor = 0;

  while (true) {
    const cap = runDockCapture(store.paths, ["hub", "status"]);
    const lines = cap.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    type HubAction = "set-hub" | "set-name" | "rotate";
    const items: SelectMenuItem<HubAction>[] = [
      { label: "设置 Hub 地址与设备令牌", detail: "配置 wss:// 地址与 deviceToken", value: "set-hub" },
      { label: "修改设备名称", detail: "在手机端显示的本机名称", value: "set-name" },
      { label: "更换手机配对链接 (rotate)", detail: "作废旧链接并生成新二维码", value: "rotate" },
    ];

    const res = await io.selectMenu<HubAction>({
      headerLines: [
        paint(C.cyan, "=== 远程 Hub 服务配置 ==="),
        ...(lines.length > 0 ? lines.map((l) => `  ${l}`) : ["  暂无 Hub 配置状态"]),
        "------------------------------------------------------------",
      ],
      items,
      initialIndex: cursor,
    });
    if (res.kind !== "select") return;
    cursor = res.index;

    if (res.value === "set-hub") {
      io.clear();
      io.println("=== 设置 Hub 地址与设备令牌 ===");
      const url = await io.ask("Hub 地址（wss://...，留空跳过）");
      const token = await io.askSecret("设备令牌（留空跳过）");
      const name = await io.ask("设备名称（留空跳过）");
      const args = ["hub", "set"];
      if (url) args.push("--url", url);
      if (token) args.push("--token", token);
      if (name) args.push("--name", name);
      if (args.length === 2) continue;
      io.suspend();
      const rc = runDockInteractive(store.paths, args);
      if (rc === 0) {
        const health = await probeDockHealth(store.paths, 400);
        if (!health.running) {
          runDockInteractive(store.paths, ["daemon", "restart"]);
        }
      }
      await io.pause();
    } else if (res.value === "set-name") {
      io.clear();
      const name = await io.ask("新的设备名称（回车取消）");
      if (!name) continue;
      io.suspend();
      runDockInteractive(store.paths, ["hub", "set", "--name", name]);
      await io.pause();
    } else if (res.value === "rotate") {
      io.clear();
      if (await io.confirm("确认轮换配对链接（旧链接将立即失效）?", false)) {
        io.suspend();
        runDockInteractive(store.paths, ["pair", "--rotate", "--qr"]);
        await io.pause();
      }
    }
  }
}

/** [R] 远程控制（全列表 ↑/↓ + Enter） */
export async function manageRemoteQuick(ctx: UiContext): Promise<void> {
  const { store, io } = ctx;
  let cursor = 0;

  while (true) {
    const settings = store.loadSettings();
    const health = await probeDockHealth(store.paths, 600);
    const status = formatDockRemoteStatus(store.paths, settings.remoteLaunchEnabled, health);
    const chCap = runDockCapture(store.paths, ["channel", "status"]);
    const chLines = chCap.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    type RemoteAction = "qr" | "channels" | "hub" | "toggle-mode" | "restart" | "stop" | "autostart" | "doctor";
    const items: SelectMenuItem<RemoteAction>[] = [
      { label: "手机配对二维码", detail: "扫码连接 PWA 手机端", value: "qr" },
      { label: "飞书 / Telegram 绑定与通道设置", detail: "配置机器人与一次性绑定码", value: "channels" },
      { label: "远程 Hub 服务配置", detail: "配置 Hub 地址、令牌与设备名", value: "hub" },
      {
        label: "切换远程/本地模式",
        detail: settings.remoteLaunchEnabled ? "当前: 远程模式" : "当前: 纯本地模式",
        value: "toggle-mode",
      },
      { label: "启动或重启后台服务", detail: health.running ? `运行中 (PID ${health.pid ?? "?"})` : "当前未运行", value: "restart" },
      { label: "停止后台服务", value: "stop" },
      { label: "开机自启开关", value: "autostart" },
      { label: "环境诊断", detail: "检测 CLI、凭据与核心状态", value: "doctor" },
    ];

    const res = await io.selectMenu<RemoteAction>({
      headerLines: [
        paint(C.cyan, "=== 远程控制 ==="),
        `  当前状态: ${status}`,
        ...chLines.map((l) => `  ${l}`),
        "------------------------------------------------------------",
      ],
      items,
      initialIndex: cursor,
    });
    if (res.kind !== "select") return;
    cursor = res.index;

    if (res.value === "qr") {
      io.clear();
      io.suspend();
      runDockInteractive(store.paths, ["pair", "--qr"]);
      await io.pause();
    } else if (res.value === "channels") {
      await manageChannelsQuick(ctx);
    } else if (res.value === "hub") {
      await manageHubQuick(ctx);
    } else if (res.value === "toggle-mode") {
      settings.remoteLaunchEnabled = !settings.remoteLaunchEnabled;
      store.saveSettings(settings);
    } else if (res.value === "restart") {
      io.clear();
      io.suspend();
      runDockInteractive(store.paths, ["daemon", "restart"]);
      await io.pause();
    } else if (res.value === "stop") {
      io.clear();
      io.suspend();
      runDockInteractive(store.paths, ["daemon", "stop"]);
      await io.pause();
    } else if (res.value === "autostart") {
      io.clear();
      const cur = runDockCapture(store.paths, ["autostart", "status"]);
      const isOn = /autostart:\s*on/i.test(cur.stdout);
      io.println(`\n当前开机自启: ${cur.stdout.trim() || (isOn ? "已开启" : "已关闭")}`);
      const confirmed = await io.confirm(isOn ? "是否关闭开机自启?" : "是否开启开机自启?", false);
      if (confirmed) {
        io.suspend();
        runDockInteractive(store.paths, ["autostart", isOn ? "off" : "on"]);
        await io.pause();
      }
    } else if (res.value === "doctor") {
      io.clear();
      const report = await runDoctor(ctx.store, ctx.secrets);
      io.println(formatDoctorReport(report));
      await io.pause();
    }
  }
}
