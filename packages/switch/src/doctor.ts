import { existsSync } from "node:fs";
import { scanCfgFiles } from "./cfg-profiles";
import { hasDockBinary, probeDockHealth, readDockVersion } from "./dock-bridge";
import { getCodexOfficialDomainDir, inspectCodexOfficialDomain } from "./isolation";
import { AGENT_KINDS, type AgentKind } from "./schema";
import type { SecretStore } from "./secrets";
import type { SwitchStore } from "./store";
import { listTemplateFiles } from "./templates";
import { CORE_COMPAT_RANGE, SWITCH_VERSION } from "./version";

export interface CliCheckItem {
  agent: AgentKind;
  command: string;
  available: boolean;
  resolvedPath?: string;
}

export interface DoctorReport {
  switchVersion: string;
  coreCompatRange: string;
  installRoot: string;
  dockDataDir: string;
  switchDataDir: string;
  secretBackend: string;
  dock: {
    binPath: string;
    exists: boolean;
    version: string | null;
    running: boolean;
    hub?: string;
    sessions?: number;
  };
  clis: CliCheckItem[];
  counts: {
    providers: number;
    accounts: number;
    models: number;
    profiles: number;
    cfgFiles: number;
    templates: number;
    workspaces: number;
    secrets: number;
  };
  codexDomains: Array<{
    accountId: string;
    name: string;
    domainId: string;
    authenticated: boolean;
    email?: string;
    reason?: string;
  }>;
}

function findExecutable(name: string): string | undefined {
  try {
    const found = Bun.which(name);
    return found ?? undefined;
  } catch {
    return undefined;
  }
}

export async function runDoctor(store: SwitchStore, secrets: SecretStore): Promise<DoctorReport> {
  const paths = store.paths;
  const snap = store.snapshot();
  const dockExists = hasDockBinary(paths);
  const dockVersion = dockExists ? readDockVersion(paths) : null;
  const health = await probeDockHealth(paths, 500);

  const isWin = process.platform === "win32";
  const cliNames: Record<AgentKind, string> = {
    claude: isWin ? "claude.exe" : "claude",
    codex: isWin ? "codex.exe" : "codex",
    agy: isWin ? "agy.exe" : "agy",
    muse: isWin ? "muse.cmd" : "muse",
  };
  const clis: CliCheckItem[] = AGENT_KINDS.map((agent) => {
    const cmd = cliNames[agent];
    const resolved = findExecutable(cmd) ?? findExecutable(agent);
    return {
      agent,
      command: cmd,
      available: Boolean(resolved && existsSync(resolved)),
      resolvedPath: resolved,
    };
  });

  const codexDomains = snap.accounts
    .filter((a) => a.agent === "codex" && a.kind === "official_domain" && a.domainId)
    .map((a) => {
      const dir = getCodexOfficialDomainDir(paths, a.domainId!);
      const status = inspectCodexOfficialDomain(dir);
      return {
        accountId: a.id,
        name: a.name,
        domainId: a.domainId!,
        authenticated: status.authenticated,
        email: status.email,
        reason: status.reason,
      };
    });

  return {
    switchVersion: SWITCH_VERSION,
    coreCompatRange: CORE_COMPAT_RANGE,
    installRoot: paths.installRoot,
    dockDataDir: paths.dockDataDir,
    switchDataDir: paths.switchDataDir,
    secretBackend: secrets.backend,
    dock: {
      binPath: paths.dockBin,
      exists: dockExists,
      version: dockVersion,
      running: health.running,
      hub: health.hub,
      sessions: health.sessions,
    },
    clis,
    counts: {
      providers: snap.providers.length,
      accounts: snap.accounts.length,
      models: snap.models.length,
      profiles: snap.profiles.length,
      cfgFiles: scanCfgFiles(paths).length,
      templates: listTemplateFiles(paths).length,
      workspaces: snap.workspaces.length,
      secrets: secrets.listRefs().length,
    },
    codexDomains,
  };
}

export function formatDoctorReport(r: DoctorReport): string {
  const lines: string[] = [
    `=== Agent Switch ${r.switchVersion} 诊断报告 ===`,
    `安装目录: ${r.installRoot}`,
    `Dock 数据: ${r.dockDataDir}`,
    `Switch 数据: ${r.switchDataDir}`,
    `凭据保护: ${r.secretBackend} (已存凭据 ${r.counts.secrets} 个)`,
    "",
    "[Agent Remote Dock 核心]",
    `  路径: ${r.dock.binPath} (${r.dock.exists ? "存在" : "缺失"})`,
    `  版本: ${r.dock.version ?? "未知"} (兼容范围 ${r.coreCompatRange})`,
    `  守护进程: ${r.dock.running ? `运行中 (hub=${r.dock.hub ?? "-"}, sessions=${r.dock.sessions ?? 0})` : "未运行"}`,
    "",
    "[本机 Agent CLI 检测]",
    ...r.clis.map((c) => `  ${c.agent.padEnd(6)} : ${c.available ? `可用 (${c.resolvedPath})` : "未在 PATH 中找到"}`),
    "",
    `[配置对象统计] 单文件 .cfg=${r.counts.cfgFiles} | 整套模板=${r.counts.templates} | JSON预设=${r.counts.profiles} | 工作目录=${r.counts.workspaces}`,
  ];
  if (r.codexDomains.length > 0) {
    lines.push("", "[Codex 官方独立账号域]");
    for (const d of r.codexDomains) {
      const state = d.authenticated ? `已登录${d.email ? ` (${d.email})` : ""}` : `未就绪 (${d.reason ?? "未登录"})`;
      lines.push(`  ${d.name} [${d.domainId}]: ${state}`);
    }
  }
  return lines.join("\n");
}
