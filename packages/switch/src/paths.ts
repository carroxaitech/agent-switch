import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface SwitchPaths {
  /** 安装根目录（含 core/ data/ updates/） */
  installRoot: string;
  /** core/ 目录 */
  coreDir: string;
  /** Agent Remote Dock 核心可执行文件路径 */
  dockBin: string;
  /** data/ 根目录（整体禁止更新写入） */
  dataDir: string;
  /** 显式传递给 Dock 的 CARROXDOCK_HOME */
  dockDataDir: string;
  /** Switch 自身数据目录 */
  switchDataDir: string;
  /** 平台加密凭据目录 */
  credentialsDir: string;
  /** 受管隔离环境域目录 */
  environmentsDir: string;
  /** 极简 3 行单文件配置目录（data/switch/profiles/*.cfg） */
  cfgProfilesDir: string;
  /** 整套自定义 /model 模板根目录（data/switch/templates/） */
  templatesDir: string;
  /** Claude 整套配置模板目录 */
  claudeTemplatesDir: string;
  /** Codex 整套模型目录模板目录 */
  codexTemplatesDir: string;
  /** Claude 受管临时环境目录 */
  claudeEnvDir: string;
  /** Codex 独立 CODEX_HOME 根目录 */
  codexEnvDir: string;
  /** Agy 受管临时环境目录 */
  agyEnvDir: string;
  /** Muse 受管临时环境目录 */
  museEnvDir: string;
  /** 运行状态目录 */
  stateDir: string;
  /** 脱敏日志目录 */
  logsDir: string;
  /** 双轨更新暂存与回滚目录 */
  updatesDir: string;
  /** 各主配置文件路径 */
  files: {
    settings: string;
    providers: string;
    accounts: string;
    models: string;
    profiles: string;
    workspaces: string;
  };
}

export interface ResolvePathsOptions {
  /** 显式指定安装根（测试或 CLI --root） */
  installRoot?: string;
  /** 显式覆盖 cdock 二进制路径（开发联调或测试） */
  dockBin?: string;
  /** 平台覆写（单测使用） */
  platform?: NodeJS.Platform;
}

/**
 * 推断默认安装根目录：
 * 1. 显式参数 opts.installRoot
 * 2. 环境变量 AGENT_SWITCH_HOME
 * 3. 编译单文件二进制运行时，取 process.execPath 所在目录
 * 4. 源码 bun run 开发态，取当前工作目录
 */
export function detectInstallRoot(opts?: { installRoot?: string }): string {
  if (opts?.installRoot && opts.installRoot.trim()) {
    return resolve(opts.installRoot.trim());
  }
  const envHome = process.env.AGENT_SWITCH_HOME?.trim();
  if (envHome) {
    return resolve(envHome);
  }
  const execBase = dirname(process.execPath);
  const execName = process.execPath.toLowerCase();
  const isBunRuntime = execName.endsWith("bun.exe") || execName.endsWith("/bun") || execName.endsWith("\\bun");
  if (!isBunRuntime && execBase) {
    return resolve(execBase);
  }
  return resolve(process.cwd());
}

/** 解析安装根及全部标准目录（严格显式绝对路径，避免依赖全局环境变量） */
export function resolveSwitchPaths(opts: ResolvePathsOptions = {}): SwitchPaths {
  const platform = opts.platform ?? process.platform;
  const installRoot = detectInstallRoot(opts);
  const coreDir = join(installRoot, "core");
  const binName = platform === "win32" ? "cdock.exe" : "cdock";

  const envDockBin = opts.dockBin?.trim() || process.env.AGENT_SWITCH_DOCK_BIN?.trim();
  let dockBin: string;
  if (envDockBin) {
    dockBin = isAbsolute(envDockBin) ? resolve(envDockBin) : resolve(installRoot, envDockBin);
  } else {
    dockBin = join(coreDir, binName);
  }

  const dataDir = join(installRoot, "data");
  const dockDataDir = join(dataDir, "dock");
  const switchDataDir = join(dataDir, "switch");
  const credentialsDir = join(switchDataDir, "credentials");
  const environmentsDir = join(switchDataDir, "environments");
  const cfgProfilesDir = join(switchDataDir, "profiles");
  const templatesDir = join(switchDataDir, "templates");
  const stateDir = join(switchDataDir, "state");
  const logsDir = join(switchDataDir, "logs");
  const updatesDir = join(installRoot, "updates");

  return {
    installRoot,
    coreDir,
    dockBin,
    dataDir,
    dockDataDir,
    switchDataDir,
    credentialsDir,
    environmentsDir,
    cfgProfilesDir,
    templatesDir,
    claudeTemplatesDir: join(templatesDir, "claude"),
    codexTemplatesDir: join(templatesDir, "codex"),
    claudeEnvDir: join(environmentsDir, "claude"),
    codexEnvDir: join(environmentsDir, "codex"),
    agyEnvDir: join(environmentsDir, "agy"),
    museEnvDir: join(environmentsDir, "muse"),
    stateDir,
    logsDir,
    updatesDir,
    files: {
      settings: join(switchDataDir, "settings.json"),
      providers: join(switchDataDir, "providers.json"),
      accounts: join(switchDataDir, "accounts.json"),
      models: join(switchDataDir, "models.json"),
      profiles: join(switchDataDir, "profiles.json"),
      workspaces: join(switchDataDir, "workspaces.json"),
    },
  };
}

/** 确保 Switch 运行所需的全部目录就绪 */
export function ensureSwitchDirs(paths: SwitchPaths): void {
  const dirs = [
    paths.dataDir,
    paths.dockDataDir,
    paths.switchDataDir,
    paths.credentialsDir,
    paths.environmentsDir,
    paths.cfgProfilesDir,
    paths.templatesDir,
    paths.claudeTemplatesDir,
    paths.codexTemplatesDir,
    paths.claudeEnvDir,
    paths.codexEnvDir,
    paths.agyEnvDir,
    paths.museEnvDir,
    paths.stateDir,
    paths.logsDir,
    paths.updatesDir,
  ];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }
}

/** 将任意标识安全映射为单层目录/文件名，防止路径穿越 */
export function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`非法的标识名称: ${JSON.stringify(raw)}`);
  }
  return cleaned.slice(0, 80);
}

/** 判断目标路径是否严格位于父目录内（防路径穿越） */
export function isPathInside(parentDir: string, candidatePath: string): boolean {
  const parent = resolve(parentDir);
  const target = resolve(candidatePath);
  const normParent = process.platform === "win32" ? parent.toLowerCase() : parent;
  const normTarget = process.platform === "win32" ? target.toLowerCase() : target;
  if (normTarget === normParent) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  const prefix = normParent.endsWith(sep) ? normParent : normParent + sep;
  return normTarget.startsWith(prefix);
}
