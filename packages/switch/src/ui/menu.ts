import { existsSync } from "node:fs";
import { findDynamicProfile } from "../cfg-profiles";
import { formatDockRemoteStatus, probeDockHealth, readDockVersion } from "../dock-bridge";
import { formatProfileSummary } from "../isolation";
import { findOfficialDomainBundle, isMultiAccountAgent } from "../official-domains";
import { AGENT_KINDS, AGENT_LABELS, type AgentKind } from "../schema";
import type { SecretStore } from "../secrets";
import type { SwitchStore } from "../store";
import { checkTrackUpdate, downloadAndApplyTrackUpdate, type UpdateCheckResult } from "../updater";
import { SWITCH_VERSION } from "../version";
import {
  manageProfilesQuick,
  manageRemoteQuick,
  manageWorkspaces,
  runSelectedProfile,
  showActiveSessions,
  triggerNewOfficialLoginOnly,
  type UiContext,
} from "./managers";
import { TerminalIO, type SelectMenuItem } from "./terminal";

export interface MainMenuOptions {
  store: SwitchStore;
  secrets: SecretStore;
  initialCwd?: string;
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

function formatUpdateBanner(results: UpdateCheckResult[]): string {
  const parts: string[] = [];
  for (const r of results) {
    if (r.compatible && r.updateAvailable && r.latestVersion) {
      const label = r.track === "core" ? "核心" : "壳";
      parts.push(`${label} v${r.latestVersion}`);
    }
  }
  return parts.length > 0 ? `发现新版本 ${parts.join(" / ")}（按 U 更新）` : "";
}

type MainEntry =
  | { kind: "agent"; agent: AgentKind; profileId: string }
  | { kind: "profiles" };

/**
 * Agent Switch 主菜单：
 * - 上方 4 个 Agent 默认启动项 + 「切换配置」采用 ↑/↓ + Enter 列表交互（默认高亮上次启动内核）
 * - 低频管理动作通过单键字母直达：[D] 目录 / [W] 会话 / [R] 远程 / [U] 更新 / [Q/Esc] 退出
 * - 冷启零外网阻塞；后台静默检查更新并在发现新版本时提示
 */
export async function runMainMenu(opts: MainMenuOptions): Promise<number> {
  const { store, secrets } = opts;
  const io = new TerminalIO();

  const initialSettings = store.loadSettings();
  let activeCwd =
    opts.initialCwd && existsSync(opts.initialCwd)
      ? opts.initialCwd
      : initialSettings.lastLaunch?.workspacePath && existsSync(initialSettings.lastLaunch.workspacePath)
        ? initialSettings.lastLaunch.workspacePath
        : store.loadWorkspaces()[0]?.path && existsSync(store.loadWorkspaces()[0]!.path)
          ? store.loadWorkspaces()[0]!.path
          : process.cwd();

  const dockVersion = readDockVersion(store.paths);
  let updateBanner = "";
  let cursorIndex = Math.max(
    0,
    AGENT_KINDS.indexOf(initialSettings.lastLaunch?.agent ?? initialSettings.defaultAgent),
  );

  // 非阻塞后台静默检查更新（绝不拖慢冷启动）
  void Promise.all([
    checkTrackUpdate({ paths: store.paths, track: "shell", timeoutMs: 2500 }),
    checkTrackUpdate({ paths: store.paths, track: "core", timeoutMs: 2500 }),
  ])
    .then((res) => {
      updateBanner = formatUpdateBanner(res);
    })
    .catch(() => {
      // 静默忽略后台检测失败
    });

  const ctx: UiContext = {
    store,
    secrets,
    io,
    get activeCwd() {
      return activeCwd;
    },
    setActiveCwd(next: string) {
      activeCwd = next;
    },
  };

  try {
    while (true) {
      const snap = store.snapshot();
      const health = snap.settings.remoteLaunchEnabled
        ? await probeDockHealth(store.paths, 200)
        : { running: false };
      const remoteText = formatDockRemoteStatus(store.paths, snap.settings.remoteLaunchEnabled, health);
      const title = dockVersion
        ? `Agent Switch v${SWITCH_VERSION}   Agent Remote Dock v${dockVersion}`
        : `Agent Switch v${SWITCH_VERSION}`;

      const headerLines: string[] = [
        paint(C.cyan, title),
        `  工作目录: ${activeCwd}`,
        paint(C.gray, `  远程状态: ${remoteText}`),
      ];
      if (updateBanner) {
        headerLines.push(paint(C.yellow, `  更新提示: ${updateBanner}`));
      }
      headerLines.push("------------------------------------------------------------");

      const lastAgent = snap.settings.lastLaunch?.agent;
      const items: SelectMenuItem<MainEntry>[] = AGENT_KINDS.map((agent) => {
        const defProfile = store.getDefaultProfile(agent);
        const off = findOfficialDomainBundle(store.paths, defProfile.id);
        const dyn = off ? undefined : findDynamicProfile(store.paths, defProfile.id);
        const summary = formatProfileSummary(defProfile, snap, dyn, off);
        return {
          label: `${AGENT_LABELS[agent].padEnd(18)} -> ${defProfile.label}`,
          ...(summary ? { detail: summary } : {}),
          value: { kind: "agent", agent, profileId: defProfile.id },
          marked: lastAgent === agent,
        };
      });
      items.push({
        label: "切换配置 / 管理账号与模型",
        detail: "进入各内核配置列表",
        value: { kind: "profiles" },
      });

      const footerLines = [
        "------------------------------------------------------------",
        paint(C.gray, "  快捷键: [D] 切换目录  [W] 活动会话  [R] 远程控制  [U] 检查更新  [Q] 退出"),
      ];

      const res = await io.selectMenu<MainEntry>({
        headerLines,
        footerLines,
        items,
        initialIndex: cursorIndex,
        hotkeys: {
          P: "profiles",
          D: "dir",
          W: "sessions",
          R: "remote",
          U: "update",
          Q: "quit",
        },
        cancelLabel: "Q / Esc 退出",
      });

      if (res.kind === "cancel") {
        return 0;
      }

      cursorIndex = res.index;

      if (res.kind === "select") {
        if (res.value.kind === "profiles") {
          await manageProfilesQuick(ctx);
        } else {
          await triggerLaunch(ctx, {
            agent: res.value.agent,
            profileId: res.value.profileId,
            cwd: activeCwd,
          });
        }
        continue;
      }

      // 单键字母快捷键
      if (res.action === "quit") return 0;
      if (res.action === "profiles") await manageProfilesQuick(ctx);
      else if (res.action === "dir") await manageWorkspaces(ctx);
      else if (res.action === "sessions") await showActiveSessions(ctx);
      else if (res.action === "remote") await manageRemoteQuick(ctx);
      else if (res.action === "update") {
        io.clear();
        io.println("\n正在检查更新...");
        const [shellCheck, coreCheck] = await Promise.all([
          checkTrackUpdate({ paths: store.paths, track: "shell" }),
          checkTrackUpdate({ paths: store.paths, track: "core" }),
        ]);
        updateBanner = formatUpdateBanner([shellCheck, coreCheck]);
        for (const c of [shellCheck, coreCheck]) {
          const name = c.track === "core" ? "核心 (Agent Remote Dock)" : "外壳 (Agent Switch)";
          const viaTag = c.via === "hub" ? " [经 Hub]" : c.via === "mirror" ? " [镜像]" : "";
          const line = !c.compatible
            ? `${paint(C.yellow, "[!]")} ${name}: ${c.reason ?? "暂不可用"}`
            : c.updateAvailable
              ? `${paint(C.yellow, "[UP]")} ${name}: v${c.currentVersion ?? "?"} -> v${c.latestVersion}${viaTag}`
              : `${paint(C.green, "[OK]")} ${name}: 已是最新 (v${c.currentVersion ?? "-"})${viaTag}`;
          io.println(`  ${line}`);
        }
        const upgradable = [shellCheck, coreCheck].filter((c) => c.compatible && c.updateAvailable);
        if (upgradable.length > 0 && await io.confirm("立即下载并更新以上组件?", true)) {
          for (const c of upgradable) {
            const name = c.track === "core" ? "核心" : "外壳";
            io.println(`  正在更新${name}至 v${c.latestVersion}...`);
            const r = await downloadAndApplyTrackUpdate({ paths: store.paths, check: c });
            io.println(r.ok
              ? `  ${paint(C.green, "[OK]")} ${name}已更新至 v${r.toVersion}`
              : `  ${paint(C.red, "[X]")} ${name}更新失败${r.rolledBack ? "（已自动恢复原版本）" : ""}: ${r.error}`);
          }
          updateBanner = "";
        }
        await io.pause();
      }
    }
  } finally {
    io.close();
  }
}

async function triggerLaunch(
  ctx: UiContext,
  target: { agent: AgentKind; profileId: string; cwd: string },
): Promise<void> {
  if (isMultiAccountAgent(target.agent) && target.profileId === `native-${target.agent}`) {
    await triggerNewOfficialLoginOnly(ctx, target.agent);
    return;
  }

  const off = findOfficialDomainBundle(ctx.store.paths, target.profileId);
  const item = off
    ? {
        profile: off.profile,
        source: "official_domain" as const,
        summary: off.displayAccount,
        isDefault: false,
        officialDomain: off,
      }
    : undefined;
  await runSelectedProfile(ctx, target.profileId, false, target.cwd, item);
}
