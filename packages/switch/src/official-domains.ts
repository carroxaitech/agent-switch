import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPathInside, sanitizeSegment, type SwitchPaths } from "./paths";
import { AGENT_KINDS, type Account, type AgentKind, type LaunchPlan, type Profile, type Provider } from "./schema";
import { runWindowsDpapi } from "./secrets";
import { atomicWriteFile, type SwitchStore } from "./store";

export type MultiAccountAgent = AgentKind;

export function isMultiAccountAgent(agent: AgentKind): agent is MultiAccountAgent {
  return AGENT_KINDS.includes(agent);
}

/**
 * 跨平台解析 Agent CLI 可执行命令：
 * - Windows 下 npm 全局安装常为 .cmd 包装脚本（如 codex.cmd / claude.cmd / muse.cmd），
 *   优先定位其内嵌原生 .exe，否则自动经由 cmd.exe /d /c 执行。
 */
export function resolveAgentCommand(agent: AgentKind, explicitBin?: string): string[] {
  const isWin = process.platform === "win32";
  const wrapCmd = (p: string): string[] =>
    isWin && /\.(cmd|bat)$/i.test(p) ? ["cmd.exe", "/d", "/c", p] : [p];

  if (explicitBin && explicitBin.trim()) {
    return wrapCmd(explicitBin.trim());
  }
  if (!isWin) {
    const hit = Bun.which(agent);
    return [hit || agent];
  }

  const exeHit = Bun.which(`${agent}.exe`);
  if (exeHit) return [exeHit];

  const cmdHit = Bun.which(`${agent}.cmd`);
  if (cmdHit) {
    const root = dirname(cmdHit);
    if (agent === "codex") {
      const triplet = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
      const candidates = [
        join(root, "node_modules", "@openai", "codex", "node_modules", "@openai", `codex-win32-${process.arch}`, "vendor", triplet, "bin", "codex.exe"),
        join(root, "node_modules", "@openai", `codex-win32-${process.arch}`, "vendor", triplet, "bin", "codex.exe"),
        join(root, "node_modules", "@openai", "codex", "vendor", triplet, "codex", "codex.exe"),
        join(root, "node_modules", "@openai", `codex-win32-${process.arch}`, "vendor", triplet, "codex", "codex.exe"),
        join(root, "..", "@openai", `codex-win32-${process.arch}`, "vendor", triplet, "codex", "codex.exe"),
      ];
      const native = candidates.find((p) => existsSync(p));
      if (native) return [native];
    } else if (agent === "claude") {
      const native = join(root, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
      if (existsSync(native)) return [native];
    }
    return ["cmd.exe", "/d", "/c", cmdHit];
  }

  const localExe = join(homedir(), ".local", "bin", `${agent}.exe`);
  if (existsSync(localExe)) return [localExe];

  const anyHit = Bun.which(agent);
  if (anyHit) return wrapCmd(anyHit);

  return [`${agent}.exe`];
}

export interface OfficialAccountMeta {
  email?: string;
  accountId?: string;
  displayName?: string;
  orgName?: string;
  authMethod?: string;
  loggedInAt?: string;
  updatedAt: string;
}

export interface OfficialDomainAuthStatus {
  agent: MultiAccountAgent;
  domainDir: string;
  authFile: string;
  exists: boolean;
  authenticated: boolean;
  expired: boolean;
  hasRefreshToken: boolean;
  email?: string;
  accountId?: string;
  expiresAt?: string;
  reason?: string;
}

/** 保持向后兼容的类型别名 */
export type CodexDomainAuthStatus = Omit<OfficialDomainAuthStatus, "agent"> & { agent?: MultiAccountAgent };

export interface OfficialDomainBundle {
  source: "official_domain";
  agent: MultiAccountAgent;
  domainId: string;
  domainDir: string;
  displayAccount: string;
  status: OfficialDomainAuthStatus;
  profile: Profile;
  provider: Provider;
  account: Account;
}

export interface WinGenericCredential {
  userName: string;
  blobBase64: string;
}

export interface AgyCredentialOps {
  readCredential: () => WinGenericCredential | null;
  writeCredential: (cred: WinGenericCredential) => void;
  probeCurrentEmail: () => string | undefined;
  protect: (plain: string) => string;
  unprotect: (cipher: string) => string;
}

const META_FILE = ".switch-account.json";
export const AGY_WIN_CRED_TARGET = "gemini:antigravity-unified";
const AGY_CRED_ARCHIVE_FILE = "cred.dpapi";

const STRIP_ENV_BY_AGENT: Record<MultiAccountAgent, Set<string>> = {
  claude: new Set([
    "CLAUDE_CONFIG_DIR",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_PID",
  ]),
  codex: new Set([
    "CODEX_HOME",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "AGENT_SWITCH_CODEX_API_KEY",
  ]),
  agy: new Set([
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    "GEMINI_API_BASE_URL",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GOOGLE_GENAI_USE_GCA",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_VERTEX_BASE_URL",
    "ANTIGRAVITY_API_KEY",
    "ANTIGRAVITY_CONVERSATION_ID",
    "AGY_SESSION_ID",
  ]),
  muse: new Set([
    "META_API_KEY",
    "MUSE_SESSION_ID",
    "MUSE_THREAD_ID",
    "XDG_CONFIG_HOME",
  ]),
};

function envRootForAgent(paths: SwitchPaths, agent: MultiAccountAgent): string {
  switch (agent) {
    case "claude":
      return paths.claudeEnvDir;
    case "codex":
      return paths.codexEnvDir;
    case "agy":
      return paths.agyEnvDir;
    case "muse":
      return paths.museEnvDir;
  }
}

/** 将邮箱/账号标识归一化为安全且满足 Dock 80 字符限制的 domainId */
export function sanitizeOfficialDomainId(raw: string): string {
  const seg = sanitizeSegment(raw);
  if (seg.length <= 52) return seg;
  const hash = createHash("sha256").update(raw.trim().toLowerCase()).digest("hex").slice(0, 8);
  return `${seg.slice(0, 43)}-${hash}`;
}

export function getOfficialDomainDir(
  paths: SwitchPaths,
  agent: MultiAccountAgent,
  domainId: string,
): string {
  const safe = sanitizeSegment(domainId);
  const root = envRootForAgent(paths, agent);
  const dir = join(root, `official-${safe}`);
  if (!isPathInside(root, dir)) {
    throw new Error(`非法的 ${agent} 官方账号域标识: ${domainId}`);
  }
  return dir;
}

export function getCodexOfficialDomainDir(paths: SwitchPaths, domainId: string): string {
  return getOfficialDomainDir(paths, "codex", domainId);
}

export function getClaudeOfficialDomainDir(paths: SwitchPaths, domainId: string): string {
  return getOfficialDomainDir(paths, "claude", domainId);
}

export function getAgyOfficialDomainDir(paths: SwitchPaths, domainId: string): string {
  return getOfficialDomainDir(paths, "agy", domainId);
}

export function getMuseOfficialDomainDir(paths: SwitchPaths, domainId: string): string {
  return getOfficialDomainDir(paths, "muse", domainId);
}

export function officialDomainProfileId(agent: MultiAccountAgent, domainId: string): string {
  return `official-${agent}-${sanitizeSegment(domainId)}`;
}

export function parseOfficialDomainProfileId(
  profileId: string,
): { agent: MultiAccountAgent; domainId: string } | null {
  for (const agent of AGENT_KINDS) {
    const prefix = `official-${agent}-`;
    if (profileId.startsWith(prefix)) {
      const domainId = profileId.slice(prefix.length);
      if (domainId) return { agent, domainId };
    }
  }
  return null;
}

function readAccountMeta(domainDir: string): OfficialAccountMeta | null {
  const p = join(domainDir, META_FILE);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    return {
      ...(typeof raw.email === "string" && raw.email.trim() ? { email: raw.email.trim() } : {}),
      ...(typeof raw.accountId === "string" && raw.accountId.trim() ? { accountId: raw.accountId.trim() } : {}),
      ...(typeof raw.displayName === "string" && raw.displayName.trim() ? { displayName: raw.displayName.trim() } : {}),
      ...(typeof raw.orgName === "string" && raw.orgName.trim() ? { orgName: raw.orgName.trim() } : {}),
      ...(typeof raw.authMethod === "string" && raw.authMethod.trim() ? { authMethod: raw.authMethod.trim() } : {}),
      ...(typeof raw.loggedInAt === "string" && raw.loggedInAt.trim() ? { loggedInAt: raw.loggedInAt.trim() } : {}),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function writeAccountMeta(domainDir: string, meta: OfficialAccountMeta): void {
  mkdirSync(domainDir, { recursive: true });
  atomicWriteFile(join(domainDir, META_FILE), JSON.stringify(meta, null, 2) + "\n");
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = Buffer.from(padded, "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 仅在需要登录隔离（staging login）或 Muse 原生配置分离时构造环境变量：
 * - Muse：仅隔离 XDG_CONFIG_HOME（存 auth.json / settings.json），绝不覆盖 XDG_DATA_HOME 与 MUSE_SESSIONS_DIR，天然共享原生会话
 * - Claude / Codex：仅用于新登录临时 staging 目录，正常启动时一律在原生目录注入凭据、共享全部历史会话
 * - Agy：绝不覆盖 HOME / USERPROFILE（凭据位于系统凭据管理器，全程使用原生目录共享会话）
 */
export function buildOfficialDomainIsolationEnv(
  agent: MultiAccountAgent,
  domainDir: string,
): Record<string, string> {
  if (agent === "claude") {
    return { CLAUDE_CONFIG_DIR: domainDir };
  }
  if (agent === "codex") {
    return { CODEX_HOME: domainDir };
  }
  if (agent === "muse") {
    const cfgDir = join(domainDir, "config");
    mkdirSync(cfgDir, { recursive: true });
    return { XDG_CONFIG_HOME: cfgDir };
  }
  return {};
}

function buildCleanLoginEnv(
  agent: MultiAccountAgent,
  domainDir?: string,
  proxyUrl?: string,
): Record<string, string> {
  const strip = STRIP_ENV_BY_AGENT[agent];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (strip.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  if (domainDir) {
    const iso = buildOfficialDomainIsolationEnv(agent, domainDir);
    for (const k of Object.keys(iso)) {
      const upper = k.toUpperCase();
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === upper) delete env[existing];
      }
      env[k] = iso[k]!;
    }
  }
  if (proxyUrl && !env["HTTP_PROXY"] && !env["HTTPS_PROXY"] && !env["http_proxy"] && !env["https_proxy"]) {
    env["HTTP_PROXY"] = proxyUrl;
    env["HTTPS_PROXY"] = proxyUrl;
    env["ALL_PROXY"] = proxyUrl;
  }
  return env;
}

// ---------------------------------------------------------------------------
// Windows Generic Credential Manager 读写（专用于 Antigravity `gemini:antigravity-unified`）
// 所有凭据数据均经由 stdin/stdout 传输，绝不出现在命令行参数或日志中
// ---------------------------------------------------------------------------

const WIN_CRED_CS = `
using System;
using System.Runtime.InteropServices;
public static class AgentSwitchWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWrite(ref CREDENTIAL userCredential, uint flags);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern void CredFree(IntPtr cred);

  public static string ReadBase64(string target, out string userName) {
    userName = "";
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) return null;
    try {
      var c = Marshal.PtrToStructure<CREDENTIAL>(ptr);
      userName = c.UserName ?? "";
      byte[] bytes = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero) {
        Marshal.Copy(c.CredentialBlob, bytes, 0, (int)c.CredentialBlobSize);
      }
      return Convert.ToBase64String(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static void WriteBase64(string target, string userName, string b64) {
    byte[] bytes = string.IsNullOrEmpty(b64) ? new byte[0] : Convert.FromBase64String(b64);
    IntPtr blob = bytes.Length > 0 ? Marshal.AllocHGlobal(bytes.Length) : IntPtr.Zero;
    try {
      if (bytes.Length > 0) Marshal.Copy(bytes, 0, blob, bytes.Length);
      var cred = new CREDENTIAL {
        Type = 1,
        TargetName = target,
        UserName = userName ?? "",
        CredentialBlobSize = (uint)bytes.Length,
        CredentialBlob = blob,
        Persist = 2
      };
      if (!CredWrite(ref cred, 0)) {
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      }
    } finally {
      if (blob != IntPtr.Zero) Marshal.FreeHGlobal(blob);
    }
  }
}
`;

export function readWinGenericCredential(target: string): WinGenericCredential | null {
  if (process.platform !== "win32") return null;
  const script = [
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    `Add-Type -TypeDefinition @'\n${WIN_CRED_CS}\n'@`,
    "$target = ([Console]::In.ReadToEnd()).Trim()",
    "$u = ''",
    "$b64 = [AgentSwitchWinCred]::ReadBase64($target, [ref]$u)",
    "if ($null -eq $b64) { exit 0 }",
    "$out = @{ userName = $u; blobBase64 = $b64 } | ConvertTo-Json -Compress",
    "[Console]::Out.Write($out)",
  ].join("\n");
  const proc = Bun.spawnSync(
    ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      stdin: new TextEncoder().encode(target),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  if (proc.exitCode !== 0) {
    const err = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(`读取 Windows 凭据失败: ${err.slice(0, 200)}`);
  }
  const out = new TextDecoder().decode(proc.stdout).trim();
  if (!out) return null;
  const parsed = JSON.parse(out) as { userName?: unknown; blobBase64?: unknown };
  if (typeof parsed.blobBase64 !== "string" || !parsed.blobBase64) return null;
  return {
    userName: typeof parsed.userName === "string" ? parsed.userName : "antigravity-unified",
    blobBase64: parsed.blobBase64,
  };
}

export function writeWinGenericCredential(target: string, cred: WinGenericCredential): void {
  if (process.platform !== "win32") {
    throw new Error("Antigravity 多官方账号系统凭据切换当前仅支持 Windows");
  }
  const script = [
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    `Add-Type -TypeDefinition @'\n${WIN_CRED_CS}\n'@`,
    "$payload = ([Console]::In.ReadToEnd()) | ConvertFrom-Json",
    "[AgentSwitchWinCred]::WriteBase64([string]$payload.target, [string]$payload.userName, [string]$payload.blobBase64)",
  ].join("\n");
  const input = JSON.stringify({
    target,
    userName: cred.userName || "antigravity-unified",
    blobBase64: cred.blobBase64,
  });
  const proc = Bun.spawnSync(
    ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      stdin: new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  if (proc.exitCode !== 0) {
    const err = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(`写入 Windows 凭据失败: ${err.slice(0, 200)}`);
  }
}

function defaultAgyCredOps(opts?: { bin?: string; proxyUrl?: string }): AgyCredentialOps {
  return {
    readCredential: () => readWinGenericCredential(AGY_WIN_CRED_TARGET),
    writeCredential: (cred) => writeWinGenericCredential(AGY_WIN_CRED_TARGET, cred),
    probeCurrentEmail: () => probeAgyLoginStatusLive(opts)?.email,
    protect: (plain) => `dpapi-v1:${runWindowsDpapi("protect", plain)}\n`,
    unprotect: (cipher) => {
      const trimmed = cipher.trim();
      if (!trimmed.startsWith("dpapi-v1:")) throw new Error("Antigravity 凭据归档格式无效");
      return runWindowsDpapi("unprotect", trimmed.slice("dpapi-v1:".length));
    },
  };
}

function saveAgyCredentialArchive(domainDir: string, cred: WinGenericCredential, ops: AgyCredentialOps): void {
  mkdirSync(domainDir, { recursive: true });
  const encoded = ops.protect(JSON.stringify(cred));
  atomicWriteFile(join(domainDir, AGY_CRED_ARCHIVE_FILE), encoded, { mode: 0o600 });
}

function loadAgyCredentialArchive(domainDir: string, ops: AgyCredentialOps): WinGenericCredential | null {
  const file = join(domainDir, AGY_CRED_ARCHIVE_FILE);
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, "utf8");
  const plain = ops.unprotect(raw);
  const parsed = JSON.parse(plain) as { userName?: unknown; blobBase64?: unknown };
  if (typeof parsed.blobBase64 !== "string" || !parsed.blobBase64) return null;
  return {
    userName: typeof parsed.userName === "string" ? parsed.userName : "antigravity-unified",
    blobBase64: parsed.blobBase64,
  };
}

// ---------------------------------------------------------------------------
// 四内核登录态探测（绝不打印或记录 token 原文）
// ---------------------------------------------------------------------------

/** 检查 Codex 官方账号归档（或原生 ~/.codex）的登录态 */
export function inspectCodexOfficialDomain(domainDir: string): OfficialDomainAuthStatus {
  const authFile = join(domainDir, "auth.json");
  const meta = readAccountMeta(domainDir);
  if (!existsSync(authFile)) {
    return {
      agent: "codex",
      domainDir,
      authFile,
      exists: false,
      authenticated: false,
      expired: false,
      hasRefreshToken: false,
      ...(meta?.email ? { email: meta.email } : {}),
      reason: "尚未登录该 Codex 官方账号",
    };
  }
  try {
    const raw = readFileSync(authFile, "utf8");
    const data = JSON.parse(raw) as Record<string, unknown>;
    const tokens =
      data.tokens && typeof data.tokens === "object"
        ? (data.tokens as Record<string, unknown>)
        : null;
    const accessToken = typeof tokens?.access_token === "string" ? tokens.access_token : "";
    const idToken = typeof tokens?.id_token === "string" ? tokens.id_token : "";
    const refreshToken = typeof tokens?.refresh_token === "string" ? tokens.refresh_token : "";
    const accountId = typeof tokens?.account_id === "string" ? tokens.account_id : meta?.accountId;

    if (!accessToken && !idToken) {
      return {
        agent: "codex",
        domainDir,
        authFile,
        exists: true,
        authenticated: false,
        expired: false,
        hasRefreshToken: Boolean(refreshToken),
        ...(meta?.email ? { email: meta.email } : {}),
        ...(accountId ? { accountId } : {}),
        reason: "登录凭据已失效，请重新登录",
      };
    }

    const idPayload = idToken ? decodeJwtPayload(idToken) : null;
    const accessPayload = accessToken ? decodeJwtPayload(accessToken) : null;
    const extractEmail = (p: Record<string, unknown> | null): string | undefined => {
      if (!p) return undefined;
      if (typeof p.email === "string" && p.email.trim()) return p.email.trim();
      const nested = p["https://api.openai.com/profile"];
      if (nested && typeof nested === "object" && typeof (nested as { email?: unknown }).email === "string") {
        const em = (nested as { email: string }).email.trim();
        if (em) return em;
      }
      return undefined;
    };
    const email = extractEmail(idPayload) ?? extractEmail(accessPayload) ?? meta?.email;
    const expSec =
      (typeof accessPayload?.exp === "number" ? accessPayload.exp : undefined) ??
      (typeof idPayload?.exp === "number" ? idPayload.exp : undefined);
    const expiresAt = expSec ? new Date(expSec * 1000).toISOString() : undefined;
    const isExpired = typeof expSec === "number" ? expSec * 1000 <= Date.now() : false;

    if (isExpired && !refreshToken) {
      return {
        agent: "codex",
        domainDir,
        authFile,
        exists: true,
        authenticated: false,
        expired: true,
        hasRefreshToken: false,
        ...(email ? { email } : {}),
        ...(accountId ? { accountId } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        reason: "登录已过期，请重新登录或删除该账号",
      };
    }

    return {
      agent: "codex",
      domainDir,
      authFile,
      exists: true,
      authenticated: true,
      expired: isExpired,
      hasRefreshToken: Boolean(refreshToken),
      ...(email ? { email } : {}),
      ...(accountId ? { accountId } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  } catch (err) {
    return {
      agent: "codex",
      domainDir,
      authFile,
      exists: true,
      authenticated: false,
      expired: false,
      hasRefreshToken: false,
      ...(meta?.email ? { email: meta.email } : {}),
      reason: `登录凭据无法读取: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function probeClaudeAuthStatusLive(
  domainDir: string,
  opts?: { bin?: string; proxyUrl?: string },
): { loggedIn: boolean; email?: string; orgName?: string; authMethod?: string } | null {
  const cmdPrefix = resolveAgentCommand("claude", opts?.bin);
  try {
    const proc = Bun.spawnSync([...cmdPrefix, "auth", "status"], {
      env: buildCleanLoginEnv("claude", domainDir, opts?.proxyUrl),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 8000,
    });
    const out = proc.stdout ? Buffer.from(proc.stdout).toString("utf8").trim() : "";
    if (!out) return null;
    const parsed = JSON.parse(out) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      loggedIn: Boolean(parsed.loggedIn),
      ...(typeof parsed.email === "string" && parsed.email.trim() ? { email: parsed.email.trim() } : {}),
      ...(typeof parsed.orgName === "string" && parsed.orgName.trim() ? { orgName: parsed.orgName.trim() } : {}),
      ...(typeof parsed.authMethod === "string" && parsed.authMethod.trim() ? { authMethod: parsed.authMethod.trim() } : {}),
    };
  } catch {
    return null;
  }
}

function readClaudeOauthAccountFromFile(claudeJsonPath: string): {
  raw?: Record<string, unknown>;
  email?: string;
  accountId?: string;
} {
  if (!existsSync(claudeJsonPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as Record<string, unknown>;
    const oa = parsed?.oauthAccount;
    if (oa && typeof oa === "object" && !Array.isArray(oa)) {
      const rec = oa as Record<string, unknown>;
      return {
        raw: rec,
        ...(typeof rec.emailAddress === "string" && rec.emailAddress.trim() ? { email: rec.emailAddress.trim() } : {}),
        ...(typeof rec.accountUuid === "string" && rec.accountUuid.trim() ? { accountId: rec.accountUuid.trim() } : {}),
      };
    }
  } catch {
    // ignore
  }
  return {};
}

/** 检查 Claude Code 官方账号归档的登录态 */
export function inspectClaudeOfficialDomain(
  domainDir: string,
  opts?: { liveStatus?: boolean; bin?: string; proxyUrl?: string; claudeJsonPath?: string },
): OfficialDomainAuthStatus {
  const authFile = join(domainDir, ".credentials.json");
  const meta = readAccountMeta(domainDir);
  const claudeInfo = readClaudeOauthAccountFromFile(opts?.claudeJsonPath ?? join(domainDir, ".claude.json"));

  let email = meta?.email ?? claudeInfo.email;
  let accountId = meta?.accountId ?? claudeInfo.accountId;

  if (opts?.liveStatus) {
    const live = probeClaudeAuthStatusLive(domainDir, opts);
    if (live) {
      if (live.email) email = live.email;
      if (live.loggedIn) {
        return {
          agent: "claude",
          domainDir,
          authFile,
          exists: true,
          authenticated: true,
          expired: false,
          hasRefreshToken: true,
          ...(email ? { email } : {}),
          ...(accountId ? { accountId } : {}),
        };
      }
    }
  }

  if (existsSync(authFile)) {
    try {
      const raw = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, unknown>;
      const oauth =
        raw.claudeAiOauth && typeof raw.claudeAiOauth === "object"
          ? (raw.claudeAiOauth as Record<string, unknown>)
          : raw;
      const accessToken = typeof oauth.accessToken === "string" ? oauth.accessToken : "";
      const refreshToken = typeof oauth.refreshToken === "string" ? oauth.refreshToken : "";

      let expMs: number | undefined;
      if (typeof oauth.expiresAt === "number" && Number.isFinite(oauth.expiresAt)) {
        expMs = oauth.expiresAt > 1e12 ? oauth.expiresAt : oauth.expiresAt * 1000;
      } else if (typeof oauth.expiresAt === "string") {
        const t = Date.parse(oauth.expiresAt);
        if (Number.isFinite(t)) expMs = t;
      }
      const expiresAt = expMs ? new Date(expMs).toISOString() : undefined;
      const isExpired = typeof expMs === "number" ? expMs <= Date.now() : false;

      if (!accessToken && !refreshToken) {
        return {
          agent: "claude",
          domainDir,
          authFile,
          exists: true,
          authenticated: false,
          expired: false,
          hasRefreshToken: false,
          ...(email ? { email } : {}),
          ...(accountId ? { accountId } : {}),
          reason: "登录凭据已失效，请重新登录",
        };
      }

      if (isExpired && !refreshToken) {
        return {
          agent: "claude",
          domainDir,
          authFile,
          exists: true,
          authenticated: false,
          expired: true,
          hasRefreshToken: false,
          ...(email ? { email } : {}),
          ...(accountId ? { accountId } : {}),
          ...(expiresAt ? { expiresAt } : {}),
          reason: "登录已过期，请重新登录或删除该账号",
        };
      }

      return {
        agent: "claude",
        domainDir,
        authFile,
        exists: true,
        authenticated: true,
        expired: isExpired,
        hasRefreshToken: Boolean(refreshToken),
        ...(email ? { email } : {}),
        ...(accountId ? { accountId } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      };
    } catch (err) {
      return {
        agent: "claude",
        domainDir,
        authFile,
        exists: true,
        authenticated: false,
        expired: false,
        hasRefreshToken: false,
        ...(email ? { email } : {}),
        ...(accountId ? { accountId } : {}),
        reason: `登录凭据无法读取: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    agent: "claude",
    domainDir,
    authFile,
    exists: false,
    authenticated: false,
    expired: false,
    hasRefreshToken: false,
    ...(email ? { email } : {}),
    ...(accountId ? { accountId } : {}),
    reason: "尚未登录该 Claude 官方账号",
  };
}

function probeAgyLoginStatusLive(
  opts?: { bin?: string; proxyUrl?: string },
): { loggedIn: boolean; email?: string; reason?: string } | null {
  const cmdPrefix = resolveAgentCommand("agy", opts?.bin);
  try {
    const proc = Bun.spawnSync([...cmdPrefix, "login", "--status"], {
      env: buildCleanLoginEnv("agy", undefined, opts?.proxyUrl),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 8000,
    });
    const out = proc.stdout ? Buffer.from(proc.stdout).toString("utf8").trim() : "";
    const err = proc.stderr ? Buffer.from(proc.stderr).toString("utf8").trim() : "";
    if (proc.exitCode === 0) {
      const m = out.match(/Signed in as\s+([^\s(]+)/i);
      return { loggedIn: true, ...(m?.[1] ? { email: m[1].trim() } : {}) };
    }
    return { loggedIn: false, reason: err || out || "尚未登录 Antigravity 官方账号" };
  } catch {
    return null;
  }
}

/** 检查 Antigravity (agy) 官方账号归档（DPAPI 系统凭据快照，兼容旧版目录无缝迁移） */
export function inspectAgyOfficialDomain(
  domainDir: string,
  opts?: { liveStatus?: boolean; bin?: string; proxyUrl?: string },
): OfficialDomainAuthStatus {
  const credFile = join(domainDir, AGY_CRED_ARCHIVE_FILE);
  const legacyMarker = join(domainDir, ".gemini", "antigravity-unified-session");
  const meta = readAccountMeta(domainDir);
  let email = meta?.email;

  const hasArchive = existsSync(credFile);
  const hasLegacy = Boolean(meta?.loggedInAt && existsSync(legacyMarker));

  if (opts?.liveStatus) {
    const live = probeAgyLoginStatusLive(opts);
    if (live) {
      if (live.email) email = live.email;
      return {
        agent: "agy",
        domainDir,
        authFile: credFile,
        exists: live.loggedIn || hasArchive || hasLegacy,
        authenticated: live.loggedIn,
        expired: false,
        hasRefreshToken: live.loggedIn,
        ...(email ? { email } : {}),
        ...(live.loggedIn ? {} : { reason: live.reason ?? "尚未登录 Antigravity 官方账号" }),
      };
    }
  }

  if (hasArchive || hasLegacy) {
    return {
      agent: "agy",
      domainDir,
      authFile: credFile,
      exists: true,
      authenticated: true,
      expired: false,
      hasRefreshToken: true,
      ...(email ? { email } : {}),
    };
  }

  return {
    agent: "agy",
    domainDir,
    authFile: credFile,
    exists: Boolean(meta),
    authenticated: false,
    expired: false,
    hasRefreshToken: false,
    ...(email ? { email } : {}),
    reason: "尚未登录该 Antigravity 官方账号",
  };
}

/** 检查 Muse Code 官方账号配置域的登录态（config/muse/auth.json） */
export function inspectMuseOfficialDomain(domainDir: string): OfficialDomainAuthStatus {
  const authFile = join(domainDir, "config", "muse", "auth.json");
  const meta = readAccountMeta(domainDir);

  if (!existsSync(authFile)) {
    return {
      agent: "muse",
      domainDir,
      authFile,
      exists: false,
      authenticated: false,
      expired: false,
      hasRefreshToken: false,
      ...(meta?.email ? { email: meta.email } : {}),
      reason: "尚未登录该 Muse 官方账号",
    };
  }

  try {
    const raw = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, unknown>;
    const providers = raw.providers && typeof raw.providers === "object"
      ? (raw.providers as Record<string, unknown>)
      : null;
    const metaProvider = providers?.meta && typeof providers.meta === "object"
      ? (providers.meta as Record<string, unknown>)
      : null;

    const accessToken = typeof metaProvider?.access_token === "string" ? metaProvider.access_token.trim() : "";
    const apiKey = typeof metaProvider?.api_key === "string" ? metaProvider.api_key.trim() : "";
    const userEmail = typeof metaProvider?.user_email === "string" && metaProvider.user_email.trim()
      ? metaProvider.user_email.trim()
      : undefined;
    const fullName = typeof metaProvider?.user_full_name === "string" && metaProvider.user_full_name.trim()
      ? metaProvider.user_full_name.trim()
      : undefined;
    const email = userEmail ?? fullName ?? meta?.email;

    if (!accessToken && !apiKey) {
      return {
        agent: "muse",
        domainDir,
        authFile,
        exists: true,
        authenticated: false,
        expired: false,
        hasRefreshToken: false,
        ...(email ? { email } : {}),
        reason: "登录凭据已失效，请重新登录",
      };
    }

    return {
      agent: "muse",
      domainDir,
      authFile,
      exists: true,
      authenticated: true,
      expired: false,
      hasRefreshToken: Boolean(accessToken),
      ...(email ? { email } : {}),
    };
  } catch (err) {
    return {
      agent: "muse",
      domainDir,
      authFile,
      exists: true,
      authenticated: false,
      expired: false,
      hasRefreshToken: false,
      ...(meta?.email ? { email: meta.email } : {}),
      reason: `登录凭据无法读取: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function inspectOfficialDomain(
  agent: MultiAccountAgent,
  domainDir: string,
  opts?: { liveStatus?: boolean; bin?: string; proxyUrl?: string },
): OfficialDomainAuthStatus {
  if (agent === "claude") return inspectClaudeOfficialDomain(domainDir, opts);
  if (agent === "codex") return inspectCodexOfficialDomain(domainDir);
  if (agent === "agy") return inspectAgyOfficialDomain(domainDir, opts);
  return inspectMuseOfficialDomain(domainDir);
}

// ---------------------------------------------------------------------------
// 账号凭据原生注入（先回存当前原生号防丢刷新 token，再注入目标号，全程共享原生会话）
// ---------------------------------------------------------------------------

function sameResolvedPath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * 注入 Codex 官方账号到原生 `~/.codex/auth.json`：
 * 1. 先检查当前原生 `~/.codex/auth.json`，若已登录则自动回存至其对应 `official-<email>/auth.json`（保留刷新后的新 token）
 * 2. 若当前原生就是目标账号则无需倒灌旧副本；否则原子覆盖 `~/.codex/auth.json`
 */
export function injectCodexOfficialAccount(
  paths: SwitchPaths,
  domainDir: string,
  opts?: { nativeHome?: string },
): { syncedBackEmail?: string; skippedOverwriteSameAccount?: boolean } {
  const srcAuth = join(domainDir, "auth.json");
  if (!existsSync(srcAuth)) {
    throw new Error("该 Codex 官方账号缺少 auth.json，请重新登录");
  }
  const nativeCodexDir = join(opts?.nativeHome ?? homedir(), ".codex");
  const nativeAuth = join(nativeCodexDir, "auth.json");
  mkdirSync(nativeCodexDir, { recursive: true });

  let syncedBackEmail: string | undefined;
  let isSameAccount = false;

  if (existsSync(nativeAuth)) {
    const cur = inspectCodexOfficialDomain(nativeCodexDir);
    const curIdentity = cur.email || cur.accountId;
    if (cur.authenticated && curIdentity) {
      const curDomainId = sanitizeOfficialDomainId(curIdentity);
      const curArchiveDir = getCodexOfficialDomainDir(paths, curDomainId);
      mkdirSync(curArchiveDir, { recursive: true });
      copyFileSync(nativeAuth, join(curArchiveDir, "auth.json"));
      const now = new Date().toISOString();
      const prevMeta = readAccountMeta(curArchiveDir);
      writeAccountMeta(curArchiveDir, {
        ...prevMeta,
        ...(cur.email ? { email: cur.email } : {}),
        ...(cur.accountId ? { accountId: cur.accountId } : {}),
        loggedInAt: prevMeta?.loggedInAt ?? now,
        updatedAt: now,
      });
      syncedBackEmail = cur.email ?? curIdentity;
      if (sameResolvedPath(curArchiveDir, domainDir)) {
        isSameAccount = true;
      }
    }
  }

  if (isSameAccount) {
    return { syncedBackEmail, skippedOverwriteSameAccount: true };
  }

  atomicWriteFile(nativeAuth, readFileSync(srcAuth, "utf8"), { mode: 0o600 });
  if (process.platform !== "win32") {
    try { chmodSync(nativeAuth, 0o600); } catch { /* ignore */ }
  }
  return { ...(syncedBackEmail ? { syncedBackEmail } : {}) };
}

/**
 * 注入 Claude Code 官方账号到原生 `~/.claude/.credentials.json` 与 `~/.claude.json`（仅局部更新 `oauthAccount`）：
 * 1. 自动将当前原生登录凭据回存到对应邮箱归档（保留自动刷新后的新 token）
 * 2. 若目标账号与当前原生不同，则原子注入 `.credentials.json` 并仅替换 `~/.claude.json` 中的 `oauthAccount`
 */
export function injectClaudeOfficialAccount(
  paths: SwitchPaths,
  domainDir: string,
  opts?: { nativeHome?: string },
): { syncedBackEmail?: string; skippedOverwriteSameAccount?: boolean } {
  const srcCred = join(domainDir, ".credentials.json");
  if (!existsSync(srcCred)) {
    throw new Error("该 Claude 官方账号缺少 .credentials.json，请重新登录");
  }
  const nativeHome = opts?.nativeHome ?? homedir();
  const nativeClaudeDir = join(nativeHome, ".claude");
  const nativeCred = join(nativeClaudeDir, ".credentials.json");
  const nativeClaudeJson = join(nativeHome, ".claude.json");
  mkdirSync(nativeClaudeDir, { recursive: true });

  let syncedBackEmail: string | undefined;
  let isSameAccount = false;

  if (existsSync(nativeCred)) {
    const cur = inspectClaudeOfficialDomain(nativeClaudeDir, { claudeJsonPath: nativeClaudeJson });
    const curOauth = readClaudeOauthAccountFromFile(nativeClaudeJson);
    const curIdentity = cur.email || cur.accountId || curOauth.email || curOauth.accountId;
    if (cur.authenticated && curIdentity) {
      const curDomainId = sanitizeOfficialDomainId(curIdentity);
      const curArchiveDir = getClaudeOfficialDomainDir(paths, curDomainId);
      mkdirSync(curArchiveDir, { recursive: true });
      copyFileSync(nativeCred, join(curArchiveDir, ".credentials.json"));
      if (curOauth.raw) {
        atomicWriteFile(join(curArchiveDir, ".claude.json"), JSON.stringify({ oauthAccount: curOauth.raw }, null, 2) + "\n");
      }
      const now = new Date().toISOString();
      const prevMeta = readAccountMeta(curArchiveDir);
      writeAccountMeta(curArchiveDir, {
        ...prevMeta,
        ...(cur.email || curOauth.email ? { email: cur.email ?? curOauth.email } : {}),
        ...(cur.accountId || curOauth.accountId ? { accountId: cur.accountId ?? curOauth.accountId } : {}),
        loggedInAt: prevMeta?.loggedInAt ?? now,
        updatedAt: now,
      });
      syncedBackEmail = cur.email ?? curOauth.email ?? curIdentity;
      if (sameResolvedPath(curArchiveDir, domainDir)) {
        isSameAccount = true;
      }
    }
  }

  if (isSameAccount) {
    return { syncedBackEmail, skippedOverwriteSameAccount: true };
  }

  atomicWriteFile(nativeCred, readFileSync(srcCred, "utf8"), { mode: 0o600 });
  if (process.platform !== "win32") {
    try { chmodSync(nativeCred, 0o600); } catch { /* ignore */ }
  }

  const targetOauth = readClaudeOauthAccountFromFile(join(domainDir, ".claude.json"));
  if (targetOauth.raw) {
    let baseObj: Record<string, unknown> = {};
    if (existsSync(nativeClaudeJson)) {
      try {
        const parsed = JSON.parse(readFileSync(nativeClaudeJson, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          baseObj = parsed as Record<string, unknown>;
        }
      } catch {
        baseObj = {};
      }
    }
    baseObj.oauthAccount = targetOauth.raw;
    atomicWriteFile(nativeClaudeJson, JSON.stringify(baseObj, null, 2) + "\n");
  }

  return { ...(syncedBackEmail ? { syncedBackEmail } : {}) };
}

/**
 * 将当前 Windows 凭据管理器中活跃的 Antigravity 账号同步回存到对应邮箱归档
 */
export function syncCurrentAgyAccountToArchive(
  paths: SwitchPaths,
  opts?: { credOps?: AgyCredentialOps; bin?: string; proxyUrl?: string },
): { email?: string; archiveDir?: string } {
  const ops = opts?.credOps ?? defaultAgyCredOps(opts);
  const currentCred = ops.readCredential();
  if (!currentCred) return {};
  const currentEmail = ops.probeCurrentEmail();
  if (!currentEmail) return {};
  const curDomainId = sanitizeOfficialDomainId(currentEmail);
  const curArchiveDir = getAgyOfficialDomainDir(paths, curDomainId);
  saveAgyCredentialArchive(curArchiveDir, currentCred, ops);
  const now = new Date().toISOString();
  const prevMeta = readAccountMeta(curArchiveDir);
  writeAccountMeta(curArchiveDir, {
    ...prevMeta,
    email: currentEmail,
    loggedInAt: prevMeta?.loggedInAt ?? now,
    updatedAt: now,
  });
  return { email: currentEmail, archiveDir: curArchiveDir };
}

/**
 * 注入 Antigravity 官方账号到 Windows 凭据管理器（`gemini:antigravity-unified`），全程使用原生 `~/.gemini` 共享会话：
 * 1. 先自动把当前系统凭据同步回存到对应邮箱归档
 * 2. 若目标账号即当前活跃账号则跳过重复写入；否则解密目标 `cred.dpapi` 写回系统凭据，并确保原生 0 字节标记文件存在
 */
export function injectAgyOfficialAccount(
  paths: SwitchPaths,
  domainDir: string,
  opts?: { nativeHome?: string; credOps?: AgyCredentialOps; bin?: string; proxyUrl?: string },
): { syncedBackEmail?: string; skippedOverwriteSameAccount?: boolean } {
  const ops = opts?.credOps ?? defaultAgyCredOps(opts);
  const synced = syncCurrentAgyAccountToArchive(paths, { ...opts, credOps: ops });

  const nativeGeminiDir = join(opts?.nativeHome ?? homedir(), ".gemini");
  const nativeMarker = join(nativeGeminiDir, "antigravity-unified-session");
  mkdirSync(nativeGeminiDir, { recursive: true });
  if (!existsSync(nativeMarker)) {
    atomicWriteFile(nativeMarker, "");
  }

  if (synced.archiveDir && sameResolvedPath(synced.archiveDir, domainDir)) {
    return { syncedBackEmail: synced.email, skippedOverwriteSameAccount: true };
  }

  const targetCred = loadAgyCredentialArchive(domainDir, ops);
  if (!targetCred) {
    throw new Error("该 Antigravity 官方账号尚未保存系统凭据快照，请重新登录一次");
  }
  ops.writeCredential(targetCred);
  return { ...(synced.email ? { syncedBackEmail: synced.email } : {}) };
}

/** 在真实启动前按需执行官方账号原生凭据注入（dryRun 不调用此函数） */
export function applyLaunchAccountInjection(
  paths: SwitchPaths,
  plan: LaunchPlan,
  opts?: { nativeHome?: string; agyCredOps?: AgyCredentialOps },
): void {
  if (!plan.accountInjection) return;
  const { agent, domainDir } = plan.accountInjection;
  if (agent === "claude") {
    injectClaudeOfficialAccount(paths, domainDir, { nativeHome: opts?.nativeHome });
  } else if (agent === "codex") {
    injectCodexOfficialAccount(paths, domainDir, { nativeHome: opts?.nativeHome });
  } else if (agent === "agy") {
    injectAgyOfficialAccount(paths, domainDir, { nativeHome: opts?.nativeHome, credOps: opts?.agyCredOps });
  }
}

// ---------------------------------------------------------------------------
// 自动发现与新官方登录 / 重登 / 删除
// ---------------------------------------------------------------------------

/** 自动扫描 data/switch/environments/<agent>/official-* 下全部已保存的官方账号 */
export function discoverOfficialDomains(
  paths: SwitchPaths,
  agentFilter?: AgentKind,
): OfficialDomainBundle[] {
  const agents: MultiAccountAgent[] = agentFilter ? [agentFilter] : [...AGENT_KINDS];
  const out: OfficialDomainBundle[] = [];

  for (const agent of agents) {
    const root = envRootForAgent(paths, agent);
    if (!existsSync(root)) continue;

    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!entry.name.startsWith("official-")) continue;
      const rawDomainId = entry.name.slice("official-".length);
      if (!rawDomainId) continue;

      let domainId: string;
      try {
        domainId = sanitizeSegment(rawDomainId);
      } catch {
        continue;
      }
      if (domainId !== rawDomainId) continue;

      const domainDir = join(root, entry.name);
      if (!isPathInside(root, domainDir)) continue;

      const meta = readAccountMeta(domainDir);
      const status = inspectOfficialDomain(agent, domainDir);
      if (!status.exists && !meta) continue;

      let mtimeIso = meta?.updatedAt ?? new Date().toISOString();
      try {
        mtimeIso = statSync(domainDir).mtime.toISOString();
      } catch {
        // ignore
      }

      const displayAccount = status.email ?? meta?.email ?? domainId;
      const id = officialDomainProfileId(agent, domainId);
      const provider: Provider = {
        id: `dyn-official-prov-${agent}`,
        name: "官方登录",
        agent,
        kind: "official",
        protocol: "native",
        proxyMode: "inherit",
        createdAt: mtimeIso,
        updatedAt: mtimeIso,
      };
      const account: Account = {
        id: `dyn-official-acc-${agent}-${domainId}`,
        name: displayAccount,
        agent,
        kind: "official_domain",
        providerId: provider.id,
        domainId,
        email: displayAccount,
        createdAt: mtimeIso,
        updatedAt: mtimeIso,
      };
      const profile: Profile = {
        id,
        rev: 1,
        label: "官方登录",
        agent,
        mode: "managed",
        providerId: provider.id,
        accountId: account.id,
        remoteEnabled: status.authenticated,
        clearProxyEnv: false,
        createdAt: mtimeIso,
        updatedAt: mtimeIso,
      };

      out.push({
        source: "official_domain",
        agent,
        domainId,
        domainDir,
        displayAccount,
        status,
        profile,
        provider,
        account,
      });
    }
  }

  out.sort((a, b) => a.displayAccount.localeCompare(b.displayAccount, undefined, { sensitivity: "base" }));
  return out;
}

export function findOfficialDomainBundle(
  paths: SwitchPaths,
  profileId: string,
): OfficialDomainBundle | undefined {
  const parsed = parseOfficialDomainProfileId(profileId);
  if (!parsed) return undefined;
  return discoverOfficialDomains(paths, parsed.agent).find((b) => b.profile.id === profileId);
}

function spawnOfficialLogin(
  agent: MultiAccountAgent,
  domainDir?: string,
  opts?: { bin?: string; proxyUrl?: string },
): number {
  if (domainDir) {
    mkdirSync(domainDir, { recursive: true });
    if (agent === "codex") {
      // 确保 staging 登录将凭据写入 auth.json 文件而非系统钥匙串
      atomicWriteFile(join(domainDir, "config.toml"), 'cli_auth_credentials_store = "file"\n');
    }
  }
  const env = buildCleanLoginEnv(agent, domainDir, opts?.proxyUrl);
  const cmdPrefix = resolveAgentCommand(agent, opts?.bin);
  const args = agent === "claude" ? ["auth", "login"] : ["login"];
  const proc = Bun.spawnSync([...cmdPrefix, ...args], {
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exitCode ?? 1;
}

/** 将 staging 目录中的最小授权文件归档到目标账号目录（绝不拷贝任何临时缓存或会话目录） */
function archiveCredentialsFromStaging(
  agent: Exclude<MultiAccountAgent, "agy">,
  stagingDir: string,
  targetDir: string,
): void {
  mkdirSync(targetDir, { recursive: true });
  if (agent === "codex") {
    const src = join(stagingDir, "auth.json");
    if (existsSync(src)) copyFileSync(src, join(targetDir, "auth.json"));
    return;
  }
  if (agent === "claude") {
    const srcCred = join(stagingDir, ".credentials.json");
    if (existsSync(srcCred)) copyFileSync(srcCred, join(targetDir, ".credentials.json"));
    const oauth = readClaudeOauthAccountFromFile(join(stagingDir, ".claude.json"));
    if (oauth.raw) {
      atomicWriteFile(join(targetDir, ".claude.json"), JSON.stringify({ oauthAccount: oauth.raw }, null, 2) + "\n");
    }
    return;
  }
  // muse
  const srcMuse = join(stagingDir, "config", "muse", "auth.json");
  if (existsSync(srcMuse)) {
    mkdirSync(join(targetDir, "config", "muse"), { recursive: true });
    copyFileSync(srcMuse, join(targetDir, "config", "muse", "auth.json"));
  }
}

/** 在指定 Codex 官方账号归档中执行 `codex login` */
export function runCodexOfficialDomainLogin(
  domainDir: string,
  opts?: { codexBin?: string; proxyUrl?: string },
): { exitCode: number; status: OfficialDomainAuthStatus } {
  const exitCode = spawnOfficialLogin("codex", domainDir, {
    bin: opts?.codexBin,
    proxyUrl: opts?.proxyUrl,
  });
  const status = inspectCodexOfficialDomain(domainDir);
  if (status.authenticated) {
    const now = new Date().toISOString();
    writeAccountMeta(domainDir, {
      ...(status.email ? { email: status.email } : {}),
      ...(status.accountId ? { accountId: status.accountId } : {}),
      loggedInAt: now,
      updatedAt: now,
    });
  }
  return { exitCode, status };
}

/** 原地刷新已有官方账号凭据（不触碰原生会话记录） */
export function reloginOfficialDomain(
  paths: SwitchPaths,
  agent: MultiAccountAgent,
  domainId: string,
  opts?: { bin?: string; proxyUrl?: string },
): { ok: boolean; exitCode: number; status: OfficialDomainAuthStatus; reason?: string } {
  const domainDir = getOfficialDomainDir(paths, agent, domainId);

  if (agent === "agy") {
    const ops = defaultAgyCredOps(opts);
    syncCurrentAgyAccountToArchive(paths, { ...opts, credOps: ops });
    const exitCode = spawnOfficialLogin("agy", undefined, opts);
    const live = probeAgyLoginStatusLive(opts);
    const cred = live?.loggedIn ? ops.readCredential() : null;
    if (live?.loggedIn && cred) {
      saveAgyCredentialArchive(domainDir, cred, ops);
      const now = new Date().toISOString();
      writeAccountMeta(domainDir, {
        ...(live.email ? { email: live.email } : {}),
        loggedInAt: now,
        updatedAt: now,
      });
      return { ok: true, exitCode, status: inspectAgyOfficialDomain(domainDir) };
    }
    return {
      ok: false,
      exitCode,
      status: inspectAgyOfficialDomain(domainDir),
      reason: live?.reason ?? "登录未完成",
    };
  }

  const root = envRootForAgent(paths, agent);
  const stagingDir = join(root, `_relogin-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`);
  mkdirSync(stagingDir, { recursive: true });
  try {
    const exitCode = spawnOfficialLogin(agent, stagingDir, opts);
    const status = inspectOfficialDomain(agent, stagingDir, { liveStatus: true, ...opts });
    if (status.authenticated) {
      archiveCredentialsFromStaging(agent, stagingDir, domainDir);
      const now = new Date().toISOString();
      writeAccountMeta(domainDir, {
        ...(status.email ? { email: status.email } : {}),
        ...(status.accountId ? { accountId: status.accountId } : {}),
        loggedInAt: now,
        updatedAt: now,
      });
      return { ok: true, exitCode, status: inspectOfficialDomain(agent, domainDir) };
    }
    return { ok: false, exitCode, status, reason: status.reason ?? "登录未完成" };
  } finally {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export interface NewOfficialLoginResult {
  ok: boolean;
  agent: MultiAccountAgent;
  exitCode: number;
  domainId?: string;
  profileId?: string;
  email?: string;
  domainDir?: string;
  updatedExisting?: boolean;
  reason?: string;
}

/**
 * 发起全新官方登录（支持全部四内核 claude / codex / agy / muse）：
 * - Claude / Codex / Muse：在临时 staging 目录完成 OAuth 登录，仅归档最小授权文件，不打扰当前原生登录态
 * - Agy：先自动备份当前 Windows 凭据管理器中的账号快照，再原生执行 `agy login` 并加密归档新账号快照
 * - 若邮箱已存在则原地刷新凭据；仅保存账号，绝不自动拉起会话窗口
 */
export function runNewOfficialLogin(
  paths: SwitchPaths,
  agent: MultiAccountAgent,
  opts?: { bin?: string; proxyUrl?: string },
): NewOfficialLoginResult {
  const root = envRootForAgent(paths, agent);
  mkdirSync(root, { recursive: true });

  if (agent === "agy") {
    const ops = defaultAgyCredOps(opts);
    // 先把当前活跃账号回存，避免新登录覆盖系统凭据管理器导致原账号丢失
    try {
      syncCurrentAgyAccountToArchive(paths, { ...opts, credOps: ops });
    } catch {
      // 当前无有效凭据时忽略
    }
    const exitCode = spawnOfficialLogin("agy", undefined, opts);
    const live = probeAgyLoginStatusLive(opts);
    if (!live?.loggedIn) {
      return {
        ok: false,
        agent,
        exitCode,
        reason: live?.reason ?? "登录未完成或已取消",
      };
    }
    const cred = ops.readCredential();
    if (!cred) {
      return {
        ok: false,
        agent,
        exitCode,
        reason: "未在 Windows 凭据管理器中读取到 Antigravity 凭据",
      };
    }
    const identityRaw = live.email || `acct-${Date.now().toString(36)}`;
    const domainId = sanitizeOfficialDomainId(identityRaw);
    const targetDir = getOfficialDomainDir(paths, "agy", domainId);
    const alreadyExists = existsSync(targetDir);
    saveAgyCredentialArchive(targetDir, cred, ops);
    const now = new Date().toISOString();
    writeAccountMeta(targetDir, {
      ...(live.email ? { email: live.email } : {}),
      loggedInAt: now,
      updatedAt: now,
    });
    return {
      ok: true,
      agent,
      exitCode,
      domainId,
      profileId: officialDomainProfileId("agy", domainId),
      email: live.email ?? domainId,
      domainDir: targetDir,
      updatedExisting: alreadyExists,
    };
  }

  const stagingDir = join(root, `_login-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`);
  mkdirSync(stagingDir, { recursive: true });

  const cleanupStaging = () => {
    try {
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  try {
    const exitCode = spawnOfficialLogin(agent, stagingDir, opts);
    const status = inspectOfficialDomain(agent, stagingDir, {
      liveStatus: true,
      bin: opts?.bin,
      proxyUrl: opts?.proxyUrl,
    });

    if (!status.authenticated) {
      cleanupStaging();
      return {
        ok: false,
        agent,
        exitCode,
        reason: status.reason ?? "登录未完成或已取消",
      };
    }

    const identityRaw = status.email || status.accountId || `acct-${Date.now().toString(36)}`;
    const domainId = sanitizeOfficialDomainId(identityRaw);
    const targetDir = getOfficialDomainDir(paths, agent, domainId);
    const alreadyExists = existsSync(targetDir);

    archiveCredentialsFromStaging(agent, stagingDir, targetDir);
    const now = new Date().toISOString();
    writeAccountMeta(targetDir, {
      ...(status.email ? { email: status.email } : {}),
      ...(status.accountId ? { accountId: status.accountId } : {}),
      loggedInAt: now,
      updatedAt: now,
    });
    cleanupStaging();

    return {
      ok: true,
      agent,
      exitCode,
      domainId,
      profileId: officialDomainProfileId(agent, domainId),
      email: status.email ?? domainId,
      domainDir: targetDir,
      updatedExisting: alreadyExists,
    };
  } catch (err) {
    cleanupStaging();
    return {
      ok: false,
      agent,
      exitCode: 1,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 删除已保存的官方账号归档（仅删除归档凭据，绝不影响原生目录中的历史会话），并同步修正默认配置与上次记忆
 */
export function deleteOfficialDomain(
  paths: SwitchPaths,
  store: SwitchStore,
  agent: MultiAccountAgent,
  domainId: string,
): { deleted: boolean; nextDefaultId: string } {
  const root = envRootForAgent(paths, agent);
  const domainDir = getOfficialDomainDir(paths, agent, domainId);
  if (!isPathInside(root, domainDir)) {
    throw new Error(`非法路径，拒绝删除: ${domainDir}`);
  }

  let deleted = false;
  if (existsSync(domainDir)) {
    rmSync(domainDir, { recursive: true, force: true });
    deleted = true;
  }

  const profileId = officialDomainProfileId(agent, domainId);

  const staleAccounts = store
    .loadAccounts()
    .filter((a) => a.agent === agent && a.kind === "official_domain" && a.domainId === domainId);
  const staleAccIds = new Set(staleAccounts.map((a) => a.id));
  for (const a of staleAccounts) {
    store.deleteAccount(a.id);
    deleted = true;
  }
  const staleProfiles = store
    .loadProfiles()
    .filter((p) => p.agent === agent && p.accountId && staleAccIds.has(p.accountId));
  const deletedProfileIds = new Set<string>([profileId, ...staleProfiles.map((p) => p.id)]);
  for (const p of staleProfiles) {
    store.deleteProfile(p.id);
    deleted = true;
  }

  const remaining = discoverOfficialDomains(paths, agent).filter((b) => b.status.authenticated);
  const fallbackDefault = remaining[0]?.profile.id ?? `native-${agent}`;
  const settings = store.loadSettings();
  let settingsChanged = false;
  if (deletedProfileIds.has(settings.defaultProfileByAgent[agent])) {
    settings.defaultProfileByAgent[agent] = fallbackDefault;
    settingsChanged = true;
  }
  if (settings.lastLaunch && deletedProfileIds.has(settings.lastLaunch.profileId)) {
    delete settings.lastLaunch;
    settingsChanged = true;
  }
  if (settingsChanged) {
    store.saveSettings(settings);
  }

  return { deleted, nextDefaultId: settings.defaultProfileByAgent[agent] };
}
