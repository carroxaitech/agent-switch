import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { sanitizeSegment, type SwitchPaths } from "./paths";
import type { Account, AgentKind, ModelConfig, Profile, Provider, ProxyMode } from "./schema";
import { listTemplateFiles } from "./templates";

export interface ParsedCfgFile {
  /** 文件名（不含 .cfg 后缀） */
  stem: string;
  /** 安全 ID 段 */
  slug: string;
  fileName: string;
  filePath: string;
  url: string;
  key: string;
  model: string;
  subModel?: string;
  reasoningEffort?: "low" | "medium" | "high" | "xhigh";
  proxyMode: ProxyMode;
  proxyUrl?: string;
  mtimeIso: string;
}

export interface DynamicProfileBundle {
  source: "suite_cfg" | "cfg";
  profile: Profile;
  provider: Provider;
  account: Account;
  model?: ModelConfig;
  cfg: ParsedCfgFile;
}

/** 扫描并解析单个 3 行 .cfg 文件（url / key / model，可选 sub_model / effort / proxy） */
export function parseSingleCfgFile(filePath: string): ParsedCfgFile | null {
  if (!existsSync(filePath)) return null;
  const content = readFileSync(filePath, "utf8");
  const kv: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (k && v) kv[k] = v;
  }

  const url = (kv.url ?? "").replace(/\/+$/, "");
  const key = kv.key ?? "";
  const model = kv.model ?? "";
  if (!url || !model) return null;
  try {
    new URL(url);
  } catch {
    return null;
  }

  const fileName = basename(filePath);
  const stem = basename(fileName, extname(fileName));
  let slug: string;
  try {
    slug = sanitizeSegment(stem);
  } catch {
    return null;
  }

  const subModel = (kv.sub_model ?? kv.submodel ?? "").trim() || undefined;
  const rawEff = (kv.effort ?? kv.reasoning_effort ?? "").trim().toLowerCase();
  const reasoningEffort =
    rawEff === "low" || rawEff === "medium" || rawEff === "high" || rawEff === "xhigh"
      ? rawEff
      : undefined;

  const rawProxy = (kv.proxy ?? "").trim();
  let proxyMode: ProxyMode = "direct";
  let proxyUrl: string | undefined;
  if (rawProxy.toLowerCase() === "inherit") {
    proxyMode = "inherit";
  } else if (rawProxy && rawProxy.toLowerCase() !== "direct") {
    proxyMode = "custom";
    proxyUrl = rawProxy;
  }

  let mtimeIso = new Date().toISOString();
  try {
    mtimeIso = statSync(filePath).mtime.toISOString();
  } catch {
    // ignore
  }

  return {
    stem,
    slug,
    fileName,
    filePath,
    url,
    key,
    model,
    ...(subModel ? { subModel } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    proxyMode,
    ...(proxyUrl ? { proxyUrl } : {}),
    mtimeIso,
  };
}

/** 实时扫描 data/switch/profiles/*.cfg（按文件名排序，增删改即刻生效） */
export function scanCfgFiles(paths: SwitchPaths): ParsedCfgFile[] {
  if (!existsSync(paths.cfgProfilesDir)) return [];
  const files = readdirSync(paths.cfgProfilesDir)
    .filter((f) => extname(f).toLowerCase() === ".cfg")
    .sort((a, b) => a.localeCompare(b));
  const out: ParsedCfgFile[] = [];
  for (const f of files) {
    const parsed = parseSingleCfgFile(join(paths.cfgProfilesDir, f));
    if (parsed) out.push(parsed);
  }
  return out;
}

/** 根据目标 Agent 按各自协议适配 .cfg 的 URL（如 Codex Responses 自动补 /v1） */
function effectiveBaseUrlForAgent(agent: AgentKind, rawUrl: string): string {
  const clean = rawUrl.replace(/\/+$/, "");
  if (agent === "codex") {
    return clean.endsWith("/v1") ? clean : `${clean}/v1`;
  }
  return clean;
}

function protocolForAgent(agent: AgentKind) {
  if (agent === "claude") return "anthropic" as const;
  if (agent === "codex") return "openai_responses" as const;
  if (agent === "agy") return "gemini" as const;
  return "custom" as const;
}

function makeDynamicBundle(
  agent: Extract<AgentKind, "claude" | "codex" | "agy">,
  cfg: ParsedCfgFile,
  opts?: { templateFile?: string },
): DynamicProfileBundle {
  const isSuite = Boolean(opts?.templateFile);
  const id = isSuite ? `suite-${agent}-${cfg.slug}` : `cfg-${agent}-${cfg.slug}`;
  const provider: Provider = {
    id: `dyn-prov-${id}`,
    name: cfg.stem,
    agent,
    kind: "custom",
    protocol: protocolForAgent(agent),
    baseUrl: effectiveBaseUrlForAgent(agent, cfg.url),
    proxyMode: cfg.proxyMode,
    ...(cfg.proxyUrl ? { proxyUrl: cfg.proxyUrl } : {}),
    createdAt: cfg.mtimeIso,
    updatedAt: cfg.mtimeIso,
  };
  const account: Account = {
    id: `dyn-acc-${id}`,
    name: `${cfg.stem}.cfg`,
    agent,
    kind: "api_key",
    providerId: provider.id,
    ...(cfg.key ? { apiKey: cfg.key } : {}),
    createdAt: cfg.mtimeIso,
    updatedAt: cfg.mtimeIso,
  };
  const model: ModelConfig | undefined = isSuite
    ? undefined
    : {
        id: `dyn-mod-${id}`,
        name: cfg.model,
        agent,
        providerId: provider.id,
        modelName: cfg.model,
        ...(cfg.subModel ? { subModelName: cfg.subModel } : {}),
        ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
        createdAt: cfg.mtimeIso,
        updatedAt: cfg.mtimeIso,
      };
  const profile: Profile = {
    id,
    rev: 1,
    label: isSuite ? `${cfg.stem}` : cfg.stem,
    agent,
    mode: "managed",
    providerId: provider.id,
    accountId: account.id,
    ...(model ? { modelId: model.id } : {}),
    ...(opts?.templateFile ? { templateFile: opts.templateFile } : {}),
    remoteEnabled: true,
    clearProxyEnv: cfg.proxyMode === "direct",
    notes: isSuite
      ? `整套 /model 模板 (${opts!.templateFile}) + profiles/${cfg.fileName}`
      : `单文件配置 profiles/${cfg.fileName}`,
    createdAt: cfg.mtimeIso,
    updatedAt: cfg.mtimeIso,
  };
  return {
    source: isSuite ? "suite_cfg" : "cfg",
    profile,
    provider,
    account,
    ...(model ? { model } : {}),
    cfg,
  };
}

/**
 * 动态发现全部基于 data/switch/profiles/*.cfg 与 data/switch/templates/ 的可启动预设：
 * 1. 自动配对整套模板：若 templates/claude/<name>.json（或 templates/codex/<name>.catalog.json）
 *    与 profiles/<name>.cfg 同名存在，自动生成 `suite-claude-<name>` / `suite-codex-<name>`；
 * 2. 通用单文件配置：对每个 profiles/*.cfg，按 claude / codex / agy 分别提供 `cfg-<agent>-<stem>`，
 *    使不同 Agent 用各自独立的隔离解析逻辑加载同一份 .cfg！
 */
export function discoverDynamicProfiles(paths: SwitchPaths, agentFilter?: AgentKind): DynamicProfileBundle[] {
  const cfgs = scanCfgFiles(paths);
  if (cfgs.length === 0) return [];
  const cfgBySlug = new Map(cfgs.map((c) => [c.slug, c]));

  const out: DynamicProfileBundle[] = [];
  const pairedKeys = new Set<string>();

  // 1) 自动配对整套模板（templates/claude/<name>.json 或 templates/codex/<name>.catalog.json + profiles/<name>.cfg）
  const suiteAgents: Array<"claude" | "codex"> =
    agentFilter === "claude" || agentFilter === "codex"
      ? [agentFilter]
      : agentFilter
        ? []
        : ["claude", "codex"];

  for (const ag of suiteAgents) {
    const tplFiles = listTemplateFiles(paths, ag);
    for (const rel of tplFiles) {
      const base = basename(rel);
      const rawStem = ag === "codex" ? base.replace(/\.catalog\.json$/i, "").replace(/\.json$/i, "") : base.replace(/\.json$/i, "");
      let slug: string;
      try { slug = sanitizeSegment(rawStem); } catch { continue; }
      const matchedCfg = cfgBySlug.get(slug);
      if (!matchedCfg) continue;
      pairedKeys.add(`${ag}:${slug}`);
      out.push(makeDynamicBundle(ag, matchedCfg, { templateFile: rel }));
    }
  }

  // 2) 全部 .cfg 文件对支持第三方注入的三内核（claude / codex / agy）按需暴露（已配对整套模板的同内核同名 .cfg 不重复展示）
  const cfgAgents: Array<"claude" | "codex" | "agy"> =
    agentFilter === "claude" || agentFilter === "codex" || agentFilter === "agy"
      ? [agentFilter]
      : agentFilter
        ? []
        : ["claude", "codex", "agy"];

  for (const ag of cfgAgents) {
    for (const cfg of cfgs) {
      if (pairedKeys.has(`${ag}:${cfg.slug}`)) continue;
      out.push(makeDynamicBundle(ag, cfg));
    }
  }

  return out;
}

/** 根据 profileId 精确查找动态 .cfg / 整套模板预设 */
export function findDynamicProfile(paths: SwitchPaths, profileId: string): DynamicProfileBundle | undefined {
  if (!profileId.startsWith("suite-") && !profileId.startsWith("cfg-")) return undefined;
  const parts = profileId.split("-");
  const ag = parts[1];
  if (ag !== "claude" && ag !== "codex" && ag !== "agy") return undefined;
  const hit = discoverDynamicProfiles(paths, ag).find((b) => b.profile.id === profileId);
  if (hit) return hit;
  // 向下兼容：即便已配对为 suite-<ag>-<slug>，显式按 cfg-<ag>-<slug> 调用时仍可解析
  if (profileId.startsWith(`cfg-${ag}-`)) {
    const slug = profileId.slice(`cfg-${ag}-`.length);
    const cfg = scanCfgFiles(paths).find((c) => c.slug === slug);
    if (cfg) return makeDynamicBundle(ag, cfg);
  }
  return undefined;
}
