import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._-]{8,}/gi,
  /(api[_-]?key|x-api-key|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*["']?[^\s"',;}{]+/gi,
];

/** 对日志消息与附加字段进行强制脱敏，杜绝密钥与令牌落盘 */
export function redactText(input: string): string {
  let out = input;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m) => {
      if (m.toLowerCase().startsWith("bearer ")) return "Bearer [REDACTED]";
      if (m.includes("=") || m.includes(":")) {
        const idx = Math.min(
          m.includes("=") ? m.indexOf("=") : Number.MAX_SAFE_INTEGER,
          m.includes(":") ? m.indexOf(":") : Number.MAX_SAFE_INTEGER,
        );
        return `${m.slice(0, idx + 1)}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

export function maskSecretHint(secret: string): string {
  const s = secret.trim();
  if (!s) return "";
  if (s.length <= 8) return "****";
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

export function writeSwitchLog(
  logsDir: string,
  level: "info" | "warn" | "error",
  module: string,
  message: string,
  meta?: Record<string, unknown>,
): void {
  try {
    if (!existsSync(logsDir)) mkdirSync(logsDir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const file = join(logsDir, `switch-${day}.log`);
    const safeMsg = redactText(message);
    const safeMeta = meta ? ` ${redactText(JSON.stringify(meta))}` : "";
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] [${module}] ${safeMsg}${safeMeta}\n`;
    appendFileSync(file, line, "utf8");
  } catch {
    // 日志写入失败不应阻断主流程
  }
}
