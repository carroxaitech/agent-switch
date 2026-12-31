import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { z } from "zod";
import { probeDockHealth, readDockVersion, runDockCapture } from "./dock-bridge";
import { isPathInside, type SwitchPaths } from "./paths";
import { CORE_COMPAT_RANGE, DEFAULT_CORE_REPO, DEFAULT_SHELL_REPO, SWITCH_VERSION } from "./version";

export type UpdateTrack = "shell" | "core";

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

export function parseSemver(raw: string): Semver | null {
  const m = raw.trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    ...(m[4] ? { prerelease: m[4] } : {}),
  };
}

export function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease && !b.prerelease) return -1;
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && b.prerelease) return a.prerelease.localeCompare(b.prerelease);
  return 0;
}

/** 真实 semver 兼容范围校验：支持 >=, <=, >, <, =, ^, ~ 及空格分隔的 AND 组合（如 ">=3.1.0 <4.0.0"） */
export function satisfiesSemverRange(versionStr: string, rangeStr: string): boolean {
  const v = parseSemver(versionStr);
  if (!v) return false;
  const tokens = rangeStr.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;

  for (const token of tokens) {
    const m = token.match(/^(>=|<=|>|<|=|\^|~)?(.+)$/);
    if (!m || !m[2]) return false;
    const op = m[1] || "=";
    const target = parseSemver(m[2]);
    if (!target) return false;
    const cmp = compareSemver(v, target);

    if (op === "=" && cmp !== 0) return false;
    if (op === ">=" && cmp < 0) return false;
    if (op === "<=" && cmp > 0) return false;
    if (op === ">" && cmp <= 0) return false;
    if (op === "<" && cmp >= 0) return false;
    if (op === "^") {
      if (cmp < 0) return false;
      const upper: Semver = target.major > 0
        ? { major: target.major + 1, minor: 0, patch: 0 }
        : target.minor > 0
          ? { major: 0, minor: target.minor + 1, patch: 0 }
          : { major: 0, minor: 0, patch: target.patch + 1 };
      if (compareSemver(v, upper) >= 0) return false;
    }
    if (op === "~") {
      if (cmp < 0) return false;
      const upper: Semver = { major: target.major, minor: target.minor + 1, patch: 0 };
      if (compareSemver(v, upper) >= 0) return false;
    }
  }
  return true;
}

export const UpdateAssetSchema = z.object({
  url: z.string().min(1),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
  size: z.number().int().positive().optional(),
});

export const UpdateManifestSchema = z.object({
  version: z.string().min(1),
  coreCompatRange: z.string().optional(),
  required: z.boolean().optional(),
  minVersion: z.string().optional(),
  notes: z.string().optional(),
  publishedAt: z.string().optional(),
  assets: z.record(z.string(), UpdateAssetSchema),
});
export type UpdateManifest = z.infer<typeof UpdateManifestSchema>;

export interface UpdateCheckResult {
  track: UpdateTrack;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  compatible: boolean;
  required?: boolean;
  via?: "hub" | "mirror" | "github" | "custom";
  reason?: string;
  assetKey?: string;
  assetUrl?: string;
  assetSha256?: string;
  assetSize?: number;
  hubToken?: string;
  manifest?: UpdateManifest;
}

export interface ApplyUpdateResult {
  ok: boolean;
  track: UpdateTrack;
  fromVersion: string | null;
  toVersion: string;
  updatedFiles: string[];
  backupDir?: string;
  rolledBack: boolean;
  error?: string;
}

/**
 * 强路径保护规则：
 * - 整体禁止更新写入 data/ 与 updates/（无论大小写、斜杠方向或路径穿越）
 * - core 轨道只允许写入 core/ 下程序文件
 * - shell 轨道只允许写入根目录主程序、批处理入口与 docs/
 */
export function isAllowedUpdateRelPath(track: UpdateTrack, relPath: string): { allowed: boolean; reason?: string } {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith("\\") || relPath.startsWith("/")) {
    return { allowed: false, reason: `禁止绝对路径、空字符或盘符路径: ${relPath}` };
  }
  const slashed = relPath.replace(/\\/g, "/");
  if (slashed.split("/").some((seg) => seg === "..")) {
    return { allowed: false, reason: `禁止路径穿越: ${relPath}` };
  }
  const normalized = posix.normalize(slashed).replace(/^\.\/+/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    return { allowed: false, reason: `禁止路径穿越: ${relPath}` };
  }
  const lower = normalized.toLowerCase();
  const top = lower.split("/")[0] ?? "";

  if (top === "data" || top === "updates" || top === ".git") {
    return { allowed: false, reason: `受保护用户数据目录严禁更新写入: ${normalized}` };
  }

  if (track === "core") {
    if (top !== "core" || lower === "core") {
      return { allowed: false, reason: `core 更新轨道只允许写入 core/ 子目录: ${normalized}` };
    }
    return { allowed: true };
  }

  // shell 轨道（覆盖官方打包脚本产出的全部合法文件，严格排除 data/ 与 core/）
  const allowedShellRootFiles = new Set([
    "agent-switch.exe",
    "agent-switch",
    "start.bat",
    "stop.bat",
    "license",
    "readme.md",
    "readme.zh-cn.md",
    "security.md",
    "changelog.md",
  ]);
  if (!normalized.includes("/") && allowedShellRootFiles.has(lower)) {
    return { allowed: true };
  }
  if (top === "docs" && normalized.includes("/")) {
    return { allowed: true };
  }
  return { allowed: false, reason: `shell 更新轨道不允许写入该路径: ${normalized}` };
}

export function applyMirrorUrl(rawUrl: string, mirrorPrefix?: string): string {
  const m = mirrorPrefix?.trim();
  if (!m) return rawUrl;
  if (!/^https:\/\/(github\.com|objects\.githubusercontent\.com|raw\.githubusercontent\.com)\//i.test(rawUrl)) {
    return rawUrl;
  }
  const cleanMirror = m.endsWith("/") ? m : `${m}/`;
  return `${cleanMirror}${rawUrl}`;
}

export function defaultManifestUrl(track: UpdateTrack, opts?: { repo?: string; mirrorUrl?: string }): string {
  const repo = opts?.repo ?? (track === "core" ? DEFAULT_CORE_REPO : DEFAULT_SHELL_REPO);
  const raw = `https://github.com/${repo}/releases/latest/download/latest.json`;
  return applyMirrorUrl(raw, opts?.mirrorUrl);
}

export function currentAssetKey(track: UpdateTrack, platform = process.platform, arch = process.arch): string {
  const osPart = platform === "win32" ? "win" : platform === "darwin" ? "darwin" : "linux";
  const archPart = arch === "arm64" ? "arm64" : "x64";
  return track === "core" ? `core-${osPart}-${archPart}` : `shell-${osPart}-${archPart}`;
}

/** 兼容 Agent Remote Dock 原生 latest.json 资产键名（assets.core / assets.agentLinux）与标准平台键名 */
export function resolveManifestAsset(
  manifest: UpdateManifest,
  track: UpdateTrack,
  assetKeyOverride?: string,
  platform = process.platform,
  arch = process.arch,
): { key: string; asset: z.infer<typeof UpdateAssetSchema> } | null {
  const primary = assetKeyOverride ?? currentAssetKey(track, platform, arch);
  if (manifest.assets[primary]) return { key: primary, asset: manifest.assets[primary]! };
  if (track === "core") {
    const fallbacks = platform === "win32" ? ["core", "standard"] : ["agentLinux", "core"];
    for (const fb of fallbacks) {
      if (manifest.assets[fb]) return { key: fb, asset: manifest.assets[fb]! };
    }
  }
  return null;
}

/** 从 data/dock/config.json 读取可选的 Hub 中转地址、设备令牌与更新镜像配置 */
export function readDockUpdateRelay(paths: SwitchPaths): {
  hubBaseUrl?: string;
  hubToken?: string;
  mirrorUrl?: string;
} {
  const cfgFile = join(paths.dockDataDir, "config.json");
  if (!existsSync(cfgFile)) return {};
  try {
    const cfg = JSON.parse(readFileSync(cfgFile, "utf8")) as {
      hubUrl?: unknown;
      deviceToken?: unknown;
      updateMirror?: unknown;
    };
    const out: { hubBaseUrl?: string; hubToken?: string; mirrorUrl?: string } = {};
    if (typeof cfg.updateMirror === "string" && cfg.updateMirror.trim()) {
      out.mirrorUrl = cfg.updateMirror.trim();
    }
    if (
      typeof cfg.hubUrl === "string" &&
      cfg.hubUrl.trim() &&
      !/CHANGE-ME|example\.com/i.test(cfg.hubUrl) &&
      typeof cfg.deviceToken === "string" &&
      cfg.deviceToken.trim()
    ) {
      const u = new URL(cfg.hubUrl.trim());
      const proto = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
      if (proto === "https:" || proto === "http:") {
        out.hubBaseUrl = `${proto}//${u.host}`;
        out.hubToken = cfg.deviceToken.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function hubAssetUrlFromGitHub(hubBaseUrl: string, assetUrl: string): string | null {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/?#]+)$/i.exec(assetUrl.trim());
  if (!m) return null;
  return `${hubBaseUrl.replace(/\/+$/, "")}/updates/${m[1]}/download/${m[2]}/${m[3]}`;
}

/** 自动读取环境变量或 Windows WinINET 系统代理（与 Dock updater 对齐） */
function detectSystemProxyUrl(): string | undefined {
  const envProxy = (
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy || ""
  ).trim();
  if (envProxy) return envProxy;
  if (process.platform !== "win32") return undefined;
  try {
    const r = Bun.spawnSync(
      ["reg", "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { stdout: "pipe", stderr: "ignore", windowsHide: true },
    );
    if (r.exitCode !== 0) return undefined;
    const text = new TextDecoder().decode(r.stdout);
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(text)) return undefined;
    const m = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(text);
    const raw = m?.[1]?.trim();
    if (!raw) return undefined;
    let picked = raw;
    if (raw.includes("=")) {
      const pairs = Object.fromEntries(
        raw.split(";").map((s) => {
          const idx = s.indexOf("=");
          return idx > 0 ? [s.slice(0, idx).trim().toLowerCase(), s.slice(idx + 1).trim()] : ["", ""];
        }),
      );
      picked = pairs.https || pairs.http || pairs.socks || "";
    }
    if (!picked) return undefined;
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(picked) ? picked : `http://${picked}`;
  } catch {
    return undefined;
  }
}

export function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function sha256Buffer(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export interface CheckTrackOptions {
  paths: SwitchPaths;
  track: UpdateTrack;
  manifestUrl?: string;
  mirrorUrl?: string;
  timeoutMs?: number;
  currentVersionOverride?: string | null;
  coreVersionOverride?: string | null;
  assetKeyOverride?: string;
}

/**
 * 独立检查单轨道更新并执行真实 semver 兼容性校验
 */
export async function checkTrackUpdate(opts: CheckTrackOptions): Promise<UpdateCheckResult> {
  const currentVersion =
    opts.currentVersionOverride !== undefined
      ? opts.currentVersionOverride
      : opts.track === "shell"
        ? SWITCH_VERSION
        : readDockVersion(opts.paths);

  const relay = opts.manifestUrl ? {} : readDockUpdateRelay(opts.paths);
  const effectiveMirror = opts.mirrorUrl ?? relay.mirrorUrl;
  const repo = opts.track === "core" ? DEFAULT_CORE_REPO : DEFAULT_SHELL_REPO;

  interface CandidateRoute {
    via: "hub" | "mirror" | "github" | "custom";
    url: string;
    headers: Record<string, string>;
    proxy?: string;
  }
  const routes: CandidateRoute[] = [];
  if (opts.manifestUrl) {
    routes.push({ via: "custom", url: opts.manifestUrl, headers: { Accept: "application/json" } });
  } else {
    if (relay.hubBaseUrl && relay.hubToken) {
      routes.push({
        via: "hub",
        url: `${relay.hubBaseUrl}/updates/${repo}/latest.json`,
        headers: { Accept: "application/json", Authorization: `Bearer ${relay.hubToken}` },
      });
    }
    if (effectiveMirror) {
      routes.push({
        via: "mirror",
        url: defaultManifestUrl(opts.track, { repo, mirrorUrl: effectiveMirror }),
        headers: { Accept: "application/json" },
      });
    }
    const sysProxy = detectSystemProxyUrl();
    const ghUrl = defaultManifestUrl(opts.track, { repo });
    routes.push({ via: "github", url: ghUrl, headers: { Accept: "application/json" } });
    if (sysProxy) {
      routes.push({ via: "github", url: ghUrl, headers: { Accept: "application/json" }, proxy: sysProxy });
    }
  }

  let manifest: UpdateManifest | null = null;
  let usedVia: CandidateRoute["via"] = "github";
  let lastError = "获取更新清单失败";

  for (const route of routes) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 6000);
    try {
      const init: RequestInit & { proxy?: string } = { signal: ctl.signal, headers: route.headers };
      if (route.proxy) init.proxy = route.proxy;
      const resp = await fetch(route.url, init);
      if (!resp.ok) {
        lastError = `获取更新清单失败 (HTTP ${resp.status})`;
        continue;
      }
      const raw = (await resp.json()) as unknown;
      const parsed = UpdateManifestSchema.safeParse(raw);
      if (!parsed.success) {
        lastError = `更新清单格式非法: ${parsed.error.issues[0]?.message ?? "invalid"}`;
        continue;
      }
      manifest = parsed.data;
      usedVia = route.via;
      break;
    } catch (err) {
      lastError = `网络请求失败: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      clearTimeout(timer);
    }
  }

  if (!manifest) {
    return {
      track: opts.track,
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      compatible: false,
      reason: lastError,
    };
  }

  const latestSem = parseSemver(manifest.version);
  if (!latestSem) {
    return {
      track: opts.track,
      currentVersion,
      latestVersion: manifest.version,
      updateAvailable: false,
      compatible: false,
      reason: `清单版本号非法: ${manifest.version}`,
      manifest,
    };
  }

  // 真实 semver 兼容范围校验
  let compatible = true;
  let compatReason: string | undefined;
  if (opts.track === "core") {
    if (!satisfiesSemverRange(manifest.version, CORE_COMPAT_RANGE)) {
      compatible = false;
      compatReason = `Dock 核心版本 ${manifest.version} 不满足当前 Agent Switch 的兼容范围 (${CORE_COMPAT_RANGE})，已拒绝升级`;
    }
  } else if (manifest.coreCompatRange) {
    const installedCore = opts.coreVersionOverride !== undefined ? opts.coreVersionOverride : readDockVersion(opts.paths);
    if (installedCore && !satisfiesSemverRange(installedCore, manifest.coreCompatRange)) {
      compatible = false;
      compatReason = `新版本要求核心 ${manifest.coreCompatRange}，当前核心为 ${installedCore}，请先升级核心`;
    }
  }

  const curSem = currentVersion ? parseSemver(currentVersion) : null;
  const updateAvailable = curSem ? compareSemver(latestSem, curSem) > 0 : true;
  const minSem = manifest.minVersion ? parseSemver(manifest.minVersion) : null;
  const required = Boolean(
    updateAvailable && (manifest.required === true || (curSem && minSem && compareSemver(curSem, minSem) < 0)),
  );

  const resolvedAsset = resolveManifestAsset(manifest, opts.track, opts.assetKeyOverride);
  if (!resolvedAsset) {
    return {
      track: opts.track,
      currentVersion,
      latestVersion: manifest.version,
      updateAvailable,
      compatible: false,
      reason: `清单中缺少当前平台资产 (${opts.assetKeyOverride ?? currentAssetKey(opts.track)})`,
      assetKey: opts.assetKeyOverride ?? currentAssetKey(opts.track),
      manifest,
    };
  }

  let assetUrl = resolvedAsset.asset.url;
  let hubToken: string | undefined;
  if (usedVia === "hub" && relay.hubBaseUrl && relay.hubToken) {
    const relayed = hubAssetUrlFromGitHub(relay.hubBaseUrl, assetUrl);
    if (relayed) {
      assetUrl = relayed;
      hubToken = relay.hubToken;
    }
  } else if (effectiveMirror) {
    assetUrl = applyMirrorUrl(assetUrl, effectiveMirror);
  }

  return {
    track: opts.track,
    currentVersion,
    latestVersion: manifest.version,
    updateAvailable,
    compatible,
    required,
    via: usedVia,
    ...(compatReason ? { reason: compatReason } : {}),
    assetKey: resolvedAsset.key,
    assetUrl,
    assetSha256: resolvedAsset.asset.sha256.toLowerCase(),
    ...(resolvedAsset.asset.size !== undefined ? { assetSize: resolvedAsset.asset.size } : {}),
    ...(hubToken ? { hubToken } : {}),
    manifest,
  };
}

function collectFilesRecursively(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        throw new Error(`拒绝包含符号链接的更新条目: ${relative(rootDir, full)}`);
      }
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(full);
    }
  };
  if (existsSync(rootDir)) walk(rootDir);
  return out;
}

/**
 * 零外部命令、抗 Zip-Slip 与抗符号链接的安全 ZIP 解析解压器：
 * 先扫描整个 Central Directory 并逐条做 isAllowedUpdateRelPath 审计，
 * 全部合法后才按单文件解压，彻底杜绝解压瞬间穿透覆写 data/。
 */
export function extractZipSafely(
  zipBytes: Uint8Array,
  extractDir: string,
  track: UpdateTrack,
): string[] {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  // 从末尾向前查找 End of Central Directory (0x06054b50)
  const minEocd = Math.max(0, zipBytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("无效的 ZIP 归档：未找到 Central Directory 尾标记");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder("utf-8");

  interface ZipEntryMeta {
    name: string;
    method: number;
    compressedSize: number;
    localHeaderOffset: number;
  }
  const entries: ZipEntryMeta[] = [];
  let cursor = cdOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > zipBytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("无效的 ZIP 归档：Central Directory 条目损坏");
    }
    const versionMadeBy = view.getUint16(cursor + 4, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttr = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameBytes = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen);
    const rawName = decoder.decode(nameBytes);
    cursor += 46 + nameLen + extraLen + commentLen;

    // 检查 Unix 符号链接位（S_IFLNK = 0o120000）
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if ((versionMadeBy >> 8) === 3 && unixMode === 0o120000) {
      throw new Error(`拒绝包含符号链接的更新包条目: ${rawName}`);
    }

    // 跳过目录条目
    if (rawName.endsWith("/") || rawName.endsWith("\\")) continue;

    // 在写出任何字节之前，严格审计路径白名单与防穿越
    const verdict = isAllowedUpdateRelPath(track, rawName);
    if (!verdict.allowed) {
      throw new Error(verdict.reason ?? `更新包包含非法路径条目: ${rawName}`);
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`不支持的 ZIP 压缩算法 (${method}): ${rawName}`);
    }
    entries.push({
      name: rawName.replace(/\\/g, "/"),
      method,
      compressedSize,
      localHeaderOffset,
    });
  }

  if (entries.length === 0) {
    throw new Error("更新包未包含任何有效文件条目");
  }

  mkdirSync(extractDir, { recursive: true });
  const extracted: string[] = [];

  for (const ent of entries) {
    const lh = ent.localHeaderOffset;
    if (lh + 30 > zipBytes.byteLength || view.getUint32(lh, true) !== 0x04034b50) {
      throw new Error(`ZIP 局部文件头损坏: ${ent.name}`);
    }
    const lhNameLen = view.getUint16(lh + 26, true);
    const lhExtraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + ent.compressedSize;
    if (dataEnd > zipBytes.byteLength) {
      throw new Error(`ZIP 数据段越界: ${ent.name}`);
    }
    const rawSlice = zipBytes.subarray(dataStart, dataEnd);
    const plainBytes = ent.method === 0 ? rawSlice : inflateRawSync(rawSlice);

    const targetPath = resolve(extractDir, ent.name);
    if (!isPathInside(extractDir, targetPath)) {
      throw new Error(`ZIP 解压目标路径越界: ${ent.name}`);
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, plainBytes);
    extracted.push(ent.name);
  }
  return extracted;
}

export interface ApplyStagedUpdateOptions {
  paths: SwitchPaths;
  track: UpdateTrack;
  fromVersion: string | null;
  toVersion: string;
  /** 已解压并待校验/替换的暂存目录（其内部相对路径对应安装根） */
  stagedDir: string;
  /** 可选：替换完成后执行的健康校验钩子（抛错或返回 false 时立即回滚） */
  verifyAfterApply?: () => Promise<boolean> | boolean;
  /** 可选：单测故障注入钩子（在写入某个相对路径时触发错误以验证完整回滚） */
  onBeforeReplace?: (relPath: string) => void;
}

/**
 * 将已校验暂存目录中的更新文件安全替换到安装根目录：
 * 1. 先全量审计所有相对路径：拒绝任何指向 data/、updates/、路径穿越或越权轨道的文件；
 * 2. 将所有待覆盖的现有文件完整备份到 updates/backup/<track>-<ts>/；
 * 3. 逐文件替换（支持 Windows 运行中 .exe 先重命名 .old 再写入）；
 * 4. 若替换过程或 verifyAfterApply 失败，立即按备份全量回滚并清理新写入文件。
 */
export async function applyStagedUpdate(opts: ApplyStagedUpdateOptions): Promise<ApplyUpdateResult> {
  const { paths, track, stagedDir } = opts;
  if (!existsSync(stagedDir) || !statSync(stagedDir).isDirectory()) {
    return {
      ok: false,
      track,
      fromVersion: opts.fromVersion,
      toVersion: opts.toVersion,
      updatedFiles: [],
      rolledBack: false,
      error: `暂存目录不存在: ${stagedDir}`,
    };
  }

  let stagedFiles: string[];
  try {
    stagedFiles = collectFilesRecursively(stagedDir);
  } catch (err) {
    return {
      ok: false,
      track,
      fromVersion: opts.fromVersion,
      toVersion: opts.toVersion,
      updatedFiles: [],
      rolledBack: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (stagedFiles.length === 0) {
    return {
      ok: false,
      track,
      fromVersion: opts.fromVersion,
      toVersion: opts.toVersion,
      updatedFiles: [],
      rolledBack: false,
      error: "更新包为空，未包含任何可安装文件",
    };
  }

  // 第一步：全量前置路径安全检查（含符号链接真实父目录解析，动任何真实文件之前）
  const realInstallRoot = existsSync(paths.installRoot) ? realpathSync(paths.installRoot) : resolve(paths.installRoot);
  const realDataDir = existsSync(paths.dataDir) ? realpathSync(paths.dataDir) : resolve(paths.dataDir);
  const planItems: Array<{ rel: string; src: string; dst: string }> = [];
  for (const src of stagedFiles) {
    const rel = relative(stagedDir, src).replace(/\\/g, "/");
    const verdict = isAllowedUpdateRelPath(track, rel);
    if (!verdict.allowed) {
      return {
        ok: false,
        track,
        fromVersion: opts.fromVersion,
        toVersion: opts.toVersion,
        updatedFiles: [],
        rolledBack: false,
        error: verdict.reason ?? `拒绝写入非法路径: ${rel}`,
      };
    }
    const dst = resolve(paths.installRoot, rel);
    if (!isPathInside(paths.installRoot, dst) || isPathInside(paths.dataDir, dst)) {
      return {
        ok: false,
        track,
        fromVersion: opts.fromVersion,
        toVersion: opts.toVersion,
        updatedFiles: [],
        rolledBack: false,
        error: `目标路径越界或落入受保护 data/ 目录: ${rel}`,
      };
    }
    // 校验已存在的最近祖先目录 realpath 仍在 installRoot 内且不在 dataDir 内（防联接点绕过）
    let probe = dirname(dst);
    while (!existsSync(probe) && probe !== dirname(probe)) {
      probe = dirname(probe);
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      if (!isPathInside(realInstallRoot, realProbe) || isPathInside(realDataDir, realProbe)) {
        return {
          ok: false,
          track,
          fromVersion: opts.fromVersion,
          toVersion: opts.toVersion,
          updatedFiles: [],
          rolledBack: false,
          error: `目标父目录经符号链接/联接点指向受保护区域: ${rel}`,
        };
      }
    }
    planItems.push({ rel, src, dst });
  }

  // 第二步：建立回滚备份
  const stamp = `${track}-${Date.now()}`;
  const backupDir = join(paths.updatesDir, "backup", stamp);
  mkdirSync(backupDir, { recursive: true });

  const backedUp: Array<{ rel: string; dst: string; bak: string }> = [];
  const newlyCreated: string[] = [];
  const movedOld: Array<{ dst: string; oldPath: string }> = [];

  for (const item of planItems) {
    if (existsSync(item.dst)) {
      const bak = join(backupDir, item.rel);
      mkdirSync(dirname(bak), { recursive: true });
      copyFileSync(item.dst, bak);
      backedUp.push({ rel: item.rel, dst: item.dst, bak });
    }
  }

  const rollback = () => {
    // 先清理新创建但原本不存在的文件
    for (const f of newlyCreated) {
      try { if (existsSync(f)) unlinkSync(f); } catch { /* ignore */ }
    }
    // 清理可能改名留下的 .old
    for (const m of movedOld) {
      try { if (existsSync(m.dst)) unlinkSync(m.dst); } catch { /* ignore */ }
      try {
        if (existsSync(m.oldPath) && !existsSync(m.dst)) renameSync(m.oldPath, m.dst);
      } catch { /* ignore */ }
    }
    // 用备份覆盖还原所有原有文件
    for (const b of backedUp) {
      try {
        mkdirSync(dirname(b.dst), { recursive: true });
        copyFileSync(b.bak, b.dst);
      } catch { /* ignore */ }
    }
  };

  // 第三步：逐文件替换 + 校验
  const updatedFiles: string[] = [];
  try {
    for (const item of planItems) {
      opts.onBeforeReplace?.(item.rel);
      mkdirSync(dirname(item.dst), { recursive: true });
      const existed = existsSync(item.dst);
      if (!existed) {
        copyFileSync(item.src, item.dst);
        newlyCreated.push(item.dst);
      } else {
        try {
          copyFileSync(item.src, item.dst);
        } catch {
          // Windows 运行中二进制不可直接覆盖时，先移为 .old 再放入新文件
          const oldPath = `${item.dst}.old.${Date.now()}`;
          renameSync(item.dst, oldPath);
          movedOld.push({ dst: item.dst, oldPath });
          copyFileSync(item.src, item.dst);
        }
      }
      updatedFiles.push(item.rel);
    }

    if (opts.verifyAfterApply) {
      const ok = await opts.verifyAfterApply();
      if (!ok) {
        throw new Error("更新后自检未通过，触发自动回滚");
      }
    }

    // 尝试清理已替换的 .old 残留
    for (const m of movedOld) {
      try { if (existsSync(m.oldPath)) unlinkSync(m.oldPath); } catch { /* ignore */ }
    }

    return {
      ok: true,
      track,
      fromVersion: opts.fromVersion,
      toVersion: opts.toVersion,
      updatedFiles,
      backupDir,
      rolledBack: false,
    };
  } catch (err) {
    rollback();
    return {
      ok: false,
      track,
      fromVersion: opts.fromVersion,
      toVersion: opts.toVersion,
      updatedFiles: [],
      backupDir,
      rolledBack: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 下载并校验单轨道 ZIP 资产、解压到暂存区并调用 applyStagedUpdate 执行原子替换/回滚
 */
export async function downloadAndApplyTrackUpdate(opts: {
  paths: SwitchPaths;
  check: UpdateCheckResult;
  verifyAfterApply?: () => Promise<boolean> | boolean;
}): Promise<ApplyUpdateResult> {
  const { paths, check } = opts;
  if (!check.compatible || !check.latestVersion || !check.assetUrl || !check.assetSha256) {
    return {
      ok: false,
      track: check.track,
      fromVersion: check.currentVersion,
      toVersion: check.latestVersion ?? "unknown",
      updatedFiles: [],
      rolledBack: false,
      error: check.reason ?? "更新不满足兼容性或缺少资产信息",
    };
  }

  const stageRoot = join(paths.updatesDir, "staging", `${check.track}-${Date.now()}`);
  const extractDir = join(stageRoot, "extracted");
  mkdirSync(extractDir, { recursive: true });

  const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60_000);
  let wasDaemonRunning = false;
  try {
    const dlHeaders: Record<string, string> = {};
    if (check.hubToken) dlHeaders["Authorization"] = `Bearer ${check.hubToken}`;
    const dlInit: RequestInit & { proxy?: string } = { signal: ctl.signal, headers: dlHeaders };
    if (check.via === "github") {
      const sysProxy = detectSystemProxyUrl();
      if (sysProxy) dlInit.proxy = sysProxy;
    }
    const resp = await fetch(check.assetUrl, dlInit);
    if (!resp.ok) {
      throw new Error(`下载更新包失败 (HTTP ${resp.status})`);
    }
    const contentLength = Number(resp.headers.get("content-length") ?? "0");
    if (contentLength > MAX_DOWNLOAD_BYTES) {
      throw new Error(`更新包体积超出安全上限 (${contentLength} bytes)`);
    }
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
      throw new Error(`更新包体积超出安全上限 (${buf.byteLength} bytes)`);
    }
    if (check.assetSize !== undefined && buf.byteLength !== check.assetSize) {
      throw new Error(`更新包体积校验失败: 期望 ${check.assetSize} bytes，实际 ${buf.byteLength} bytes`);
    }
    const actualHash = sha256Buffer(buf).toLowerCase();
    if (actualHash !== check.assetSha256.toLowerCase()) {
      throw new Error(`更新包 SHA-256 校验失败: 期望 ${check.assetSha256}，实际 ${actualHash}`);
    }

    // 内存级前置条目审计 + 安全解压（彻底防 Zip-Slip 与符号链接）
    extractZipSafely(buf, extractDir, check.track);

    // 若更新核心且守护进程正在运行，先优雅停服避免热替换冲突，完成后自动恢复
    if (check.track === "core") {
      const h = await probeDockHealth(paths, 500);
      if (h.running) {
        wasDaemonRunning = true;
        runDockCapture(paths, ["daemon", "stop"]);
      }
    }

    const applied = await applyStagedUpdate({
      paths,
      track: check.track,
      fromVersion: check.currentVersion,
      toVersion: check.latestVersion,
      stagedDir: extractDir,
      verifyAfterApply: opts.verifyAfterApply,
    });
    if (wasDaemonRunning) {
      runDockCapture(paths, ["daemon", "restart"]);
    }
    return applied;
  } catch (err) {
    if (wasDaemonRunning) {
      try { runDockCapture(paths, ["daemon", "restart"]); } catch { /* ignore */ }
    }
    return {
      ok: false,
      track: check.track,
      fromVersion: check.currentVersion,
      toVersion: check.latestVersion,
      updatedFiles: [],
      rolledBack: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    try { rmSync(stageRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
