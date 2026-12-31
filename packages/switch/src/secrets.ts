import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { sanitizeSegment } from "./paths";
import { atomicWriteFile } from "./store";

export type SecretBackendKind = "windows_dpapi" | "file_0600" | "memory";

export interface SecretStore {
  readonly backend: SecretBackendKind;
  setSecret(secretRef: string, plaintext: string): void;
  getSecret(secretRef: string): string | null;
  hasSecret(secretRef: string): boolean;
  deleteSecret(secretRef: string): boolean;
  listRefs(): string[];
}

const DPAPI_ENTROPY = "agent-switch-2.0-dpapi-v1";

/**
 * 通过 PowerShell 调用 Windows DPAPI（CurrentUser）：
 * - 明文与密文均通过 stdin / stdout 管道传输，绝不出现在命令行参数或环境变量中
 * - 落盘文件为 Base64 封装的 DPAPI 密文，仅当前 Windows 用户可解密
 */
export function runWindowsDpapi(mode: "protect" | "unprotect", inputText: string): string {
  const script = mode === "protect"
    ? [
        "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "Add-Type -AssemblyName System.Security",
        "$raw = [Console]::In.ReadToEnd()",
        "$bytes = [System.Text.Encoding]::UTF8.GetBytes($raw)",
        `$entropy = [System.Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
        "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Out.Write([Convert]::ToBase64String($enc))",
      ].join("; ")
    : [
        "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "Add-Type -AssemblyName System.Security",
        "$b64 = ([Console]::In.ReadToEnd()).Trim()",
        "$enc = [Convert]::FromBase64String($b64)",
        `$entropy = [System.Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
        "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain))",
      ].join("; ");

  const proc = Bun.spawnSync(
    ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      stdin: new TextEncoder().encode(inputText),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  if (proc.exitCode !== 0) {
    const err = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(`Windows DPAPI ${mode} 失败 (exit ${proc.exitCode}): ${err.slice(0, 240)}`);
  }
  return new TextDecoder().decode(proc.stdout);
}

/** 平台凭据存储：Windows 使用 DPAPI CurrentUser 密文落盘；POSIX 回退 0600 权限文件 */
export class PlatformSecretStore implements SecretStore {
  readonly backend: SecretBackendKind;
  private readonly dir: string;
  private readonly ext: string;

  constructor(credentialsDir: string, platform: NodeJS.Platform = process.platform) {
    this.dir = credentialsDir;
    this.backend = platform === "win32" ? "windows_dpapi" : "file_0600";
    this.ext = this.backend === "windows_dpapi" ? ".dpapi" : ".secret";
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    }
  }

  private filePath(secretRef: string): string {
    const safe = sanitizeSegment(secretRef);
    return join(this.dir, `${safe}${this.ext}`);
  }

  setSecret(secretRef: string, plaintext: string): void {
    const trimmed = plaintext.trim();
    if (!trimmed) {
      throw new Error("凭据明文不能为空");
    }
    const target = this.filePath(secretRef);
    if (this.backend === "windows_dpapi") {
      const cipherBase64 = runWindowsDpapi("protect", trimmed);
      atomicWriteFile(target, `dpapi-v1:${cipherBase64}\n`);
    } else {
      atomicWriteFile(target, trimmed, { mode: 0o600 });
      try { chmodSync(target, 0o600); } catch { /* ignore */ }
    }
  }

  getSecret(secretRef: string): string | null {
    const target = this.filePath(secretRef);
    if (!existsSync(target)) return null;
    const raw = readFileSync(target, "utf8").trim();
    if (!raw) return null;
    if (this.backend === "windows_dpapi") {
      if (!raw.startsWith("dpapi-v1:")) {
        throw new Error(`凭据文件格式无效: ${secretRef}`);
      }
      return runWindowsDpapi("unprotect", raw.slice("dpapi-v1:".length));
    }
    return raw;
  }

  hasSecret(secretRef: string): boolean {
    return existsSync(this.filePath(secretRef));
  }

  deleteSecret(secretRef: string): boolean {
    const target = this.filePath(secretRef);
    if (!existsSync(target)) return false;
    unlinkSync(target);
    return true;
  }

  listRefs(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(this.ext))
      .map((name) => name.slice(0, -this.ext.length));
  }
}

/** 供快速单测使用的内存凭据实现 */
export class MemorySecretStore implements SecretStore {
  readonly backend: SecretBackendKind = "memory";
  private readonly map = new Map<string, string>();

  setSecret(secretRef: string, plaintext: string): void {
    const trimmed = plaintext.trim();
    if (!trimmed) throw new Error("凭据明文不能为空");
    this.map.set(sanitizeSegment(secretRef), trimmed);
  }

  getSecret(secretRef: string): string | null {
    return this.map.get(sanitizeSegment(secretRef)) ?? null;
  }

  hasSecret(secretRef: string): boolean {
    return this.map.has(sanitizeSegment(secretRef));
  }

  deleteSecret(secretRef: string): boolean {
    return this.map.delete(sanitizeSegment(secretRef));
  }

  listRefs(): string[] {
    return Array.from(this.map.keys());
  }
}
