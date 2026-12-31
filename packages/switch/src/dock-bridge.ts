import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatCodexCliOverrideArgs, type CodexSessionOverrides } from "./config-patch";
import { writeSwitchLog } from "./log";
import { resolveAgentCommand } from "./official-domains";
import type { SwitchPaths } from "./paths";
import type { AgentKind, LaunchPlan } from "./schema";
import { atomicWriteFile } from "./store";

export interface DockLocalAuth {
  port: number;
  secret: string;
}

export interface DockHealthStatus {
  running: boolean;
  version?: string;
  pid?: number;
  hub?: string;
  sessions?: number;
  error?: string;
}

export interface DockSessionInfo {
  sessionId: string;
  agent?: string;
  cwd?: string;
  state?: string;
  title?: string;
  startedAt?: string;
}

export interface DockLaunchResult {
  ok: boolean;
  mode: "dock_http" | "dock_cli" | "local_direct";
  sessionId?: string;
  code?: string;
  message?: string;
}

/**
 * 构建调用 core/cdock.exe 的干净环境变量：
 * - 显式注入绝对路径 CARROXDOCK_HOME=<installRoot>\data\dock
 * - 清除可能从旧环境继承的 CLAUDEDOCK_HOME，避免跨实例串目录
 */
export function buildDockEnv(paths: SwitchPaths): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper === "CLAUDEDOCK_HOME" || upper === "CARROXDOCK_HOME") continue;
    env[k] = v;
  }
  env["CARROXDOCK_HOME"] = paths.dockDataDir;
  return env;
}

export function hasDockBinary(paths: SwitchPaths): boolean {
  return existsSync(paths.dockBin);
}

export function readDockVersion(paths: SwitchPaths): string | null {
  if (!hasDockBinary(paths)) return null;
  try {
    const proc = Bun.spawnSync([paths.dockBin, "--version"], {
      env: buildDockEnv(paths),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    if (proc.exitCode !== 0) return null;
    return new TextDecoder().decode(proc.stdout).trim() || null;
  } catch {
    return null;
  }
}

/** 读取 data/dock/config.json 并汇总面向终端用户的远程连接状态文案 */
export function formatDockRemoteStatus(
  paths: SwitchPaths,
  remoteLaunchEnabled: boolean,
  health: DockHealthStatus,
): string {
  if (!remoteLaunchEnabled) return "本地模式（按 R 开启远程）";
  const cfgFile = join(paths.dockDataDir, "config.json");
  let hubConfigured = false;
  let channelConfigured = false;
  if (existsSync(cfgFile)) {
    try {
      const cfg = JSON.parse(readFileSync(cfgFile, "utf8")) as {
        hubUrl?: string;
        deviceToken?: string;
        channels?: {
          telegram?: { enabled?: boolean; botToken?: string };
          feishu?: { enabled?: boolean; appId?: string; appSecret?: string };
        };
      };
      hubConfigured = Boolean(
        cfg.hubUrl &&
          !/CHANGE-ME|example\.com/i.test(cfg.hubUrl) &&
          cfg.deviceToken &&
          cfg.deviceToken.trim(),
      );
      channelConfigured = Boolean(
        (cfg.channels?.telegram?.enabled && cfg.channels.telegram.botToken?.trim()) ||
          (cfg.channels?.feishu?.enabled && cfg.channels.feishu.appId?.trim() && cfg.channels.feishu.appSecret?.trim()),
      );
    } catch {
      // ignore
    }
  }
  const sess =
    health.running && typeof health.sessions === "number" && health.sessions > 0
      ? ` · ${health.sessions} 个活动会话`
      : "";
  if (!hubConfigured && !channelConfigured) {
    return health.running
      ? `本地运行中${sess}`
      : "本地模式（未配置远程，按 R 查看）";
  }
  if (!health.running) {
    return "后台未启动（启动会话时自动连接）";
  }
  if (!hubConfigured) {
    return `消息通道运行中${sess}`;
  }
  if (health.hub === "connected") return `Hub 已连接${sess}`;
  if (health.hub === "error") return `Hub 连接异常${sess}`;
  return `Hub 连接中${sess}`;
}

export function readDockLocalAuth(paths: SwitchPaths): DockLocalAuth | null {
  const candidates = [
    join(paths.dockDataDir, "state", "local.json"),
    join(paths.dockDataDir, "local.json"),
  ];
  for (const localFile of candidates) {
    if (!existsSync(localFile)) continue;
    try {
      const raw = JSON.parse(readFileSync(localFile, "utf8")) as { port?: unknown; secret?: unknown };
      if (typeof raw.port === "number" && raw.port > 0 && typeof raw.secret === "string" && raw.secret) {
        return { port: raw.port, secret: raw.secret };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

/** 快速探测本实例 Dock Daemon 健康状态（纯 loopback，短超时，不阻塞菜单启动） */
export async function probeDockHealth(paths: SwitchPaths, timeoutMs = 800): Promise<DockHealthStatus> {
  const local = readDockLocalAuth(paths);
  if (!local) return { running: false };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const resp = await fetch(`http://127.0.0.1:${local.port}/local/health`, {
      headers: { "x-cd-secret": local.secret },
      signal: ctl.signal,
    });
    if (!resp.ok) return { running: false, error: `HTTP ${resp.status}` };
    const data = (await resp.json()) as {
      ok?: boolean;
      version?: string;
      pid?: number;
      hub?: string;
      sessions?: number;
    };
    if (!data.ok) return { running: false };
    return {
      running: true,
      version: data.version,
      pid: data.pid,
      hub: data.hub,
      sessions: data.sessions,
    };
  } catch (err) {
    return { running: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function listDockSessions(paths: SwitchPaths, timeoutMs = 1500): Promise<DockSessionInfo[]> {
  const local = readDockLocalAuth(paths);
  if (!local) return [];
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const resp = await fetch(`http://127.0.0.1:${local.port}/local/sessions`, {
      headers: { "x-cd-secret": local.secret },
      signal: ctl.signal,
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as { ok?: boolean; sessions?: DockSessionInfo[] };
    return Array.isArray(data.sessions) ? data.sessions : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** 将 LaunchPlan 映射为 cdock open 参数数组（严禁携带任何密钥明文） */
export function buildDockOpenArgs(plan: LaunchPlan): string[] {
  const args: string[] = ["open", "--cwd", plan.cwd, "--agent", plan.agent];
  if (plan.continueLast) args.push("--continue");
  if (plan.overrides.settingsPath) args.push("--settings", plan.overrides.settingsPath);
  if (plan.overrides.model) args.push("--model", plan.overrides.model);
  if (plan.overrides.envFile) args.push("--env-file", plan.overrides.envFile);
  if (plan.overrides.clearProxyEnv) args.push("--clear-proxy");
  if (plan.overrides.clearAuthEnv) args.push("--clear-auth");
  if (plan.windowTitle) args.push("--title", plan.windowTitle);
  return args;
}

/** 通过已运行的 Dock Daemon HTTP /local/open 快速拉起会话 */
async function openViaDockHttp(paths: SwitchPaths, plan: LaunchPlan): Promise<DockLaunchResult | null> {
  const local = readDockLocalAuth(paths);
  if (!local) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  try {
    const resp = await fetch(`http://127.0.0.1:${local.port}/local/open`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cd-secret": local.secret,
      },
      body: JSON.stringify({
        cwd: plan.cwd,
        continueLast: plan.continueLast,
        origin: "pc",
        agent: plan.agent,
        ...(plan.overrides.settingsPath ? { settingsPath: plan.overrides.settingsPath } : {}),
        ...(plan.overrides.model ? { model: plan.overrides.model } : {}),
        ...(plan.overrides.envFile ? { envFile: plan.overrides.envFile } : {}),
        ...(plan.overrides.clearProxyEnv ? { clearProxyEnv: true } : {}),
        ...(plan.overrides.clearAuthEnv ? { clearAuthEnv: true } : {}),
        ...(plan.windowTitle ? { windowTitle: plan.windowTitle } : {}),
      }),
      signal: ctl.signal,
    });
    const body = (await resp.json().catch(() => null)) as {
      ok?: boolean;
      code?: string;
      sessionId?: string;
      message?: string;
    } | null;
    if (!body) return { ok: false, mode: "dock_http", code: "bad_response", message: `HTTP ${resp.status}` };
    return {
      ok: body.ok === true,
      mode: "dock_http",
      sessionId: body.sessionId,
      code: body.code,
      message: body.message,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 经由 Agent Remote Dock 启动受控会话：
 * - 若守护进程已运行，直接走本地 HTTP /local/open（毫秒级，避免二次冷启动）
 * - 否则回落调用 core/cdock.exe open ...（由 cdock 自动确保守护进程启动）
 */
export async function launchPlanViaDock(paths: SwitchPaths, plan: LaunchPlan): Promise<DockLaunchResult> {
  if (!hasDockBinary(paths)) {
    return {
      ok: false,
      mode: "dock_cli",
      code: "dock_missing",
      message: `未找到 Agent Remote Dock 核心程序: ${paths.dockBin}`,
    };
  }

  writeSwitchLog(paths.logsDir, "info", "dock-bridge", "launch via dock", {
    launchId: plan.launchId,
    agent: plan.agent,
    profileId: plan.profileId,
    continueLast: plan.continueLast,
    clearProxyEnv: Boolean(plan.overrides.clearProxyEnv),
  });

  const httpRes = await openViaDockHttp(paths, plan);
  if (httpRes) {
    return httpRes;
  }

  const args = buildDockOpenArgs(plan);
  const proc = Bun.spawnSync([paths.dockBin, ...args], {
    env: buildDockEnv(paths),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const stdout = new TextDecoder().decode(proc.stdout).trim();
  const stderr = new TextDecoder().decode(proc.stderr).trim();
  if (proc.exitCode === 0) {
    const match =
      stdout.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) ??
      stdout.match(/已打开会话\s+([A-Za-z0-9_-]{6,})/);
    return {
      ok: true,
      mode: "dock_cli",
      sessionId: match?.[1] ?? match?.[0],
      message: stdout || "已通过 Dock 打开会话",
    };
  }
  return {
    ok: false,
    mode: "dock_cli",
    code: `exit_${proc.exitCode}`,
    message: stderr || stdout || `cdock open 执行失败 (exit ${proc.exitCode})`,
  };
}

/** 构造纯本地直启命令与受控环境（当用户关闭远程引擎模式时使用，不强制起 Dock Daemon） */
export function buildLocalDirectCommand(plan: LaunchPlan): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  const cmdPrefix = resolveAgentCommand(plan.agent);
  const command = cmdPrefix[0]!;
  const args: string[] = [...cmdPrefix.slice(1)];

  if (plan.agent === "claude") {
    if (plan.overrides.settingsPath) args.push("--settings", plan.overrides.settingsPath);
    if (plan.overrides.model) args.push("--model", plan.overrides.model);
    if (plan.continueLast) args.push("--continue");
  } else if (plan.agent === "codex") {
    if (plan.overrides.settingsPath && existsSync(plan.overrides.settingsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(plan.overrides.settingsPath, "utf8")) as CodexSessionOverrides;
        args.push(...formatCodexCliOverrideArgs(parsed));
      } catch {
        // ignore invalid override json
      }
    }
    if (plan.continueLast) args.push("resume", "--last");
    if (plan.overrides.model) args.push("--model", plan.overrides.model);
  } else if (plan.agent === "agy") {
    if (plan.overrides.settingsPath) {
      args.push("--no-server", "--settings", plan.overrides.settingsPath);
    }
    if (plan.overrides.model) args.push("--model", plan.overrides.model);
    if (plan.continueLast) args.push("--continue");
  } else if (plan.agent === "muse") {
    if (plan.overrides.model) args.push("--model", plan.overrides.model);
    if (plan.continueLast) args.push("--continue");
  }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    env[k] = v;
  }
  if (plan.directEnv) {
    for (const [k, v] of Object.entries(plan.directEnv)) {
      if (v === undefined) {
        delete env[k];
        // Windows 环境变量大小写不敏感，删除所有大小写匹配项
        const upper = k.toUpperCase();
        for (const existing of Object.keys(env)) {
          if (existing.toUpperCase() === upper) delete env[existing];
        }
      } else {
        env[k] = v;
      }
    }
  }
  return { command, args, env };
}

/** 纯本地直启（同步前台运行并在退出时清理会话临时文件） */
export function launchPlanLocalDirect(paths: SwitchPaths, plan: LaunchPlan): DockLaunchResult {
  const spec = buildLocalDirectCommand(plan);
  writeSwitchLog(paths.logsDir, "info", "local-direct", "launch local direct", {
    launchId: plan.launchId,
    agent: plan.agent,
    profileId: plan.profileId,
  });
  try {
    const proc = Bun.spawnSync([spec.command, ...spec.args], {
      cwd: plan.cwd,
      env: spec.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return {
      ok: proc.exitCode === 0,
      mode: "local_direct",
      code: proc.exitCode === 0 ? undefined : `exit_${proc.exitCode}`,
      message: proc.exitCode === 0 ? "本地会话已正常结束" : `本地会话退出码 ${proc.exitCode}`,
    };
  } catch (err) {
    return {
      ok: false,
      mode: "local_direct",
      code: "spawn_error",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    plan.cleanup();
  }
}

/** 交互式转发 Dock 管理子命令（pair / hub / channel / doctor / daemon stop 等） */
export function runDockInteractive(paths: SwitchPaths, args: string[]): number {
  if (!hasDockBinary(paths)) {
    console.error(`未找到 Dock 核心程序: ${paths.dockBin}`);
    return 1;
  }
  const proc = Bun.spawnSync([paths.dockBin, ...args], {
    env: buildDockEnv(paths),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exitCode ?? 1;
}

/** 非交互捕获 Dock 子命令输出（用于 doctor / status 汇总） */
export function runDockCapture(paths: SwitchPaths, args: string[]): { exitCode: number; stdout: string; stderr: string } {
  if (!hasDockBinary(paths)) {
    return { exitCode: 1, stdout: "", stderr: `未找到 Dock 核心程序: ${paths.dockBin}` };
  }
  const proc = Bun.spawnSync([paths.dockBin, ...args], {
    env: buildDockEnv(paths),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

/**
 * 在 data/dock/config.json 中写入或更新本机受信 profileResolver，
 * 使主菜单关闭后 Dock 守护进程仍可独立为 PWA / 飞书 / Telegram 解析远程 Profile。
 */
export function syncDockProfileResolver(
  paths: SwitchPaths,
  resolver: { command: string; args?: string[]; timeoutMs?: number },
): void {
  const cfgFile = join(paths.dockDataDir, "config.json");
  let data: Record<string, unknown> = {};
  if (existsSync(cfgFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error(`无法解析 Dock 配置文件: ${cfgFile}`);
    }
  }
  data["profileResolver"] = {
    command: resolver.command,
    ...(resolver.args && resolver.args.length > 0 ? { args: resolver.args } : {}),
    ...(resolver.timeoutMs ? { timeoutMs: resolver.timeoutMs } : {}),
  };
  atomicWriteFile(cfgFile, JSON.stringify(data, null, 2) + "\n");
}
