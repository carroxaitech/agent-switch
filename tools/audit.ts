import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(here, "..");

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "coverage"]);
const TEXT_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".json", ".md", ".yml", ".yaml", ".bat", ".sh", ".txt", ".toml", ""]);

interface Rule {
  name: string;
  regex: RegExp;
}

const FORBIDDEN_RULES: Rule[] = [
  { name: "Windows personal user path", regex: /C:\\Users\\[A-Za-z0-9._-]+/i },
  { name: "Local workspace absolute path", regex: /[A-Za-z]:\\(Project|Apps|Bak|Work|Storage)\\/i },
  { name: "Real-looking Anthropic/OpenAI live key", regex: /\bsk-(?:ant-api|proj-)[A-Za-z0-9_-]{16,}\b/ },
  { name: "Google API key literal", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Private key PEM block", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

/** 可选从本地未追踪文件（.audit-local.json）或环境变量加载私有敏感词，不硬编码进公开源码 */
function loadExtraRules(): Rule[] {
  const out: Rule[] = [];
  const envRaw = process.env.AUDIT_EXTRA_PATTERNS?.trim();
  if (envRaw) {
    for (const pat of envRaw.split(",").map((s) => s.trim()).filter(Boolean)) {
      out.push({ name: "Env extra pattern", regex: new RegExp(pat, "i") });
    }
  }
  const localFile = join(srcRoot, ".audit-local.json");
  if (existsSync(localFile)) {
    try {
      const parsed = JSON.parse(readFileSync(localFile, "utf8")) as { patterns?: Array<{ name: string; regex: string }> };
      for (const p of parsed.patterns ?? []) {
        if (p.name && p.regex) out.push({ name: p.name, regex: new RegExp(p.regex, "i") });
      }
    } catch {
      // ignore invalid local override
    }
  }
  return out;
}

const ALL_RULES = [...FORBIDDEN_RULES, ...loadExtraRules()];
const findings: Array<{ file: string; line: number; rule: string }> = [];

function walk(dir: string): void {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walk(join(dir, ent.name));
    } else if (ent.isFile()) {
      const full = join(dir, ent.name);
      const rel = relative(srcRoot, full).replace(/\\/g, "/");
      if (rel === "bun.lock") continue;
      const ext = extname(ent.name).toLowerCase();
      if (!TEXT_EXTS.has(ext)) continue;
      const text = readFileSync(full, "utf8");
      const lines = text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const rule of ALL_RULES) {
          if (rule.regex.test(line)) {
            findings.push({ file: rel, line: idx + 1, rule: rule.name });
          }
        }
      });
    }
  }
}

walk(srcRoot);

if (findings.length > 0) {
  console.error(`[audit] FAILED: found ${findings.length} sensitive/private leak(s):`);
  for (const f of findings) {
    console.error(`  - ${f.file}:${f.line} [${f.rule}]`);
  }
  process.exit(1);
}

console.log("[audit] PASSED: 0 private paths, personal domains, or live secrets detected in src/.");
