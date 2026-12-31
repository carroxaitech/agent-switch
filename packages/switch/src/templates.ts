import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { isPathInside, sanitizeSegment, type SwitchPaths } from "./paths";
import type { AgentKind, CodexCatalogEntry } from "./schema";
import { atomicWriteFile } from "./store";

export interface SuiteModelSpec {
  model: string;
  label?: string;
  description?: string;
  effortLevel?: "low" | "medium" | "high" | "xhigh" | "max";
  behavesAs?: string;
}

export interface ClaudeTemplateMeta {
  defaultModel?: string;
  models: string[];
  subModel?: string;
  defaultSonnetModel?: string;
  defaultOpusModel?: string;
  defaultHaikuModel?: string;
  maxContextTokens?: number;
}

/** 将模板相对路径解析为受保护的绝对路径（严格限定在 data/switch/templates/ 内） */
export function resolveTemplatePath(paths: SwitchPaths, relPath: string): string {
  const cleaned = relPath.trim().replace(/\\/g, "/");
  if (!cleaned || isAbsolute(cleaned) || /^[A-Za-z]:/.test(cleaned) || cleaned.split("/").includes("..")) {
    throw new Error(`非法的模板相对路径: ${relPath}`);
  }
  const normalized = posix.normalize(cleaned).replace(/^\.\/+/, "");
  const full = resolve(paths.templatesDir, normalized);
  if (!isPathInside(paths.templatesDir, full)) {
    throw new Error(`模板路径越界（必须位于 data/switch/templates/ 内）: ${relPath}`);
  }
  return full;
}

function replacePlaceholdersDeep(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const [k, v] of Object.entries(vars)) {
      out = out.split(`{{${k}}}`).join(v);
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => replacePlaceholdersDeep(item, vars));
  }
  if (value && typeof value === "object") {
    const res: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      res[k] = replacePlaceholdersDeep(v, vars);
    }
    return res;
  }
  return value;
}

/**
 * 将 Claude 独立模板文件（位于 data/switch/templates/claude/*.json）
 * 结合本次启动的 URL / DPAPI 密钥 / 模型 / 代理策略实时渲染为完整的 Claude settings 对象。
 */
export function renderClaudeTemplate(opts: {
  templatePath: string;
  baseUrl?: string;
  apiKey?: string;
  modelName?: string;
  subModelName?: string;
  proxyUrl?: string;
  clearProxyEnv?: boolean;
  envOverrides?: Record<string, string>;
}): Record<string, unknown> {
  if (!existsSync(opts.templatePath)) {
    throw new Error(`Claude 整套模板文件不存在: ${opts.templatePath}`);
  }
  const rawObj = JSON.parse(readFileSync(opts.templatePath, "utf8")) as Record<string, unknown>;
  const vars: Record<string, string> = {
    URL: (opts.baseUrl ?? "").replace(/\/+$/, ""),
    KEY: opts.apiKey ?? "",
    MODEL: opts.modelName ?? (typeof rawObj.model === "string" && !rawObj.model.includes("{{") ? rawObj.model : ""),
  };
  const rendered = replacePlaceholdersDeep(rawObj, vars) as Record<string, unknown>;
  const env = (rendered.env && typeof rendered.env === "object" && !Array.isArray(rendered.env))
    ? { ...(rendered.env as Record<string, string>) }
    : {};

  if (opts.baseUrl) env["ANTHROPIC_BASE_URL"] = opts.baseUrl.replace(/\/+$/, "");
  if (opts.apiKey) env["ANTHROPIC_AUTH_TOKEN"] = opts.apiKey;
  if (opts.subModelName) env["CLAUDE_CODE_SUBAGENT_MODEL"] = opts.subModelName;
  if (!opts.clearProxyEnv && opts.proxyUrl) {
    env["HTTP_PROXY"] = opts.proxyUrl;
    env["HTTPS_PROXY"] = opts.proxyUrl;
    env["ALL_PROXY"] = opts.proxyUrl;
  }
  if (opts.envOverrides) {
    for (const [k, v] of Object.entries(opts.envOverrides)) env[k] = v;
  }
  rendered.env = env;

  if (opts.modelName) {
    rendered.model = opts.modelName;
  } else if (typeof rendered.model === "string" && (!rendered.model.trim() || rendered.model.includes("{{"))) {
    // 若模板未显式指定默认 model，则取 availableModels[0]
    const avail = Array.isArray(rendered.availableModels) ? rendered.availableModels : [];
    if (typeof avail[0] === "string" && avail[0].trim()) {
      rendered.model = avail[0].trim();
    } else {
      delete rendered.model;
    }
  }
  return rendered;
}

const DEFAULT_CODEX_EFFORTS = [
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balanced speed and reasoning depth" },
  { effort: "high", description: "Greater reasoning depth for complex tasks" },
];

/**
 * 将 Codex 模型目录条目标准化为 Codex CLI 0.180.0 严格认可的 model_catalog_json 条目结构
 */
export function normalizeCodexCatalogModel(entry: CodexCatalogEntry & Record<string, unknown>, index: number): Record<string, unknown> {
  const defaultEff = entry.default_reasoning_level ?? "medium";
  const rawLevels = Array.isArray(entry.supported_reasoning_levels) && entry.supported_reasoning_levels.length > 0
    ? entry.supported_reasoning_levels.map((l) => ({
        effort: l.effort,
        description: l.description ?? l.effort,
      }))
    : DEFAULT_CODEX_EFFORTS;
  const levels = rawLevels.some((l) => l.effort === defaultEff)
    ? rawLevels
    : [...rawLevels, { effort: defaultEff, description: defaultEff }];

  const contextLimit = typeof entry.context_limit === "number" && entry.context_limit > 0
    ? entry.context_limit
    : 200_000;

  return {
    slug: entry.slug,
    display_name: entry.display_name ?? entry.slug,
    description: entry.description ?? `Custom model ${entry.slug}`,
    default_reasoning_level: defaultEff,
    supported_reasoning_levels: levels,
    shell_type: typeof entry.shell_type === "string" ? entry.shell_type : "unified_exec",
    visibility: typeof entry.visibility === "string" ? entry.visibility : "list",
    supported_in_api: entry.supported_in_api !== false,
    priority: typeof entry.priority === "number" ? entry.priority : index + 1,
    base_instructions:
      typeof entry.base_instructions === "string" && entry.base_instructions.trim()
        ? entry.base_instructions
        : "You are a helpful coding assistant.",
    default_reasoning_summary:
      typeof entry.default_reasoning_summary === "string" ? entry.default_reasoning_summary : "none",
    support_verbosity: typeof entry.support_verbosity === "boolean" ? entry.support_verbosity : false,
    truncation_policy:
      entry.truncation_policy && typeof entry.truncation_policy === "object"
        ? entry.truncation_policy
        : { mode: "tokens", limit: contextLimit },
    supports_reasoning_summaries:
      typeof entry.supports_reasoning_summaries === "boolean" ? entry.supports_reasoning_summaries : false,
    experimental_supported_tools: Array.isArray(entry.experimental_supported_tools)
      ? entry.experimental_supported_tools
      : [],
    input_modalities: Array.isArray(entry.input_modalities)
      ? entry.input_modalities
      : ["text", "image"],
  };
}

/**
 * 读取 data/switch/templates/codex/*.catalog.json 并渲染出 Codex 0.180.0 可直接加载的完整 model_catalog_json 对象
 */
export function renderCodexCatalogTemplate(templatePath: string): {
  catalog: { models: Record<string, unknown>[] };
  defaultModel?: string;
  subModel?: string;
} {
  if (!existsSync(templatePath)) {
    throw new Error(`Codex 模型目录模板文件不存在: ${templatePath}`);
  }
  const parsed = JSON.parse(readFileSync(templatePath, "utf8")) as {
    defaultModel?: unknown;
    subModel?: unknown;
    models?: unknown;
  };
  if (!parsed || !Array.isArray(parsed.models) || parsed.models.length === 0) {
    throw new Error(`Codex 模型目录模板缺少非空的 models 数组: ${templatePath}`);
  }
  const normalizedModels = parsed.models.map((item, idx) => {
    if (typeof item === "string") {
      return normalizeCodexCatalogModel({ slug: item }, idx);
    }
    if (!item || typeof item !== "object" || typeof (item as { slug?: unknown }).slug !== "string") {
      throw new Error(`Codex 模板 models[${idx}] 缺少 slug 字段`);
    }
    return normalizeCodexCatalogModel(item as CodexCatalogEntry & Record<string, unknown>, idx);
  });

  const defaultModel =
    typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()
      ? parsed.defaultModel.trim()
      : String(normalizedModels[0]!.slug);
  const subModel =
    typeof parsed.subModel === "string" && parsed.subModel.trim()
      ? parsed.subModel.trim()
      : undefined;

  return {
    catalog: { models: normalizedModels },
    defaultModel,
    ...(subModel ? { subModel } : {}),
  };
}

/** 从现有 Claude 模板 JSON 提取元数据并脱敏（把真实 URL/KEY 替换为占位符，绝不把明文 Key 落盘到 templates/） */
export function sanitizeClaudeTemplateJson(rawJson: Record<string, unknown>): {
  sanitized: Record<string, unknown>;
  meta: ClaudeTemplateMeta;
} {
  const copy = structuredClone(rawJson);
  const env = (copy.env && typeof copy.env === "object" && !Array.isArray(copy.env))
    ? (copy.env as Record<string, unknown>)
    : {};

  // 强制把鉴权与接口地址替换为占位符，确保模板文件绝不含明文密钥
  env["ANTHROPIC_BASE_URL"] = "{{URL}}";
  env["ANTHROPIC_AUTH_TOKEN"] = "{{KEY}}";
  if ("ANTHROPIC_API_KEY" in env) delete env["ANTHROPIC_API_KEY"];
  copy.env = env;

  const models: string[] = [];
  if (Array.isArray(copy.availableModels)) {
    for (const m of copy.availableModels) {
      if (typeof m === "string" && m.trim() && !models.includes(m.trim())) models.push(m.trim());
    }
  }
  const picker = copy.modelPicker as { options?: Array<{ model?: string; value?: string }> } | undefined;
  if (Array.isArray(picker?.options)) {
    for (const o of picker.options) {
      const m = (o.model ?? o.value ?? "").trim();
      if (m && !models.includes(m)) models.push(m);
    }
  }
  const rawModel = typeof copy.model === "string" && !copy.model.includes("{{") ? copy.model.trim() : undefined;
  const defaultModel = rawModel || models[0];
  if (typeof copy.model !== "string" || !copy.model.trim()) {
    copy.model = "{{MODEL}}";
  }

  const subModel = typeof env["CLAUDE_CODE_SUBAGENT_MODEL"] === "string" ? env["CLAUDE_CODE_SUBAGENT_MODEL"].trim() : undefined;
  const defaultSonnetModel = typeof env["ANTHROPIC_DEFAULT_SONNET_MODEL"] === "string" ? env["ANTHROPIC_DEFAULT_SONNET_MODEL"].trim() : undefined;
  const defaultOpusModel = typeof env["ANTHROPIC_DEFAULT_OPUS_MODEL"] === "string" ? env["ANTHROPIC_DEFAULT_OPUS_MODEL"].trim() : undefined;
  const defaultHaikuModel = typeof env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] === "string" ? env["ANTHROPIC_DEFAULT_HAIKU_MODEL"].trim() : undefined;
  const maxCtxRaw = env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"];
  const maxContextTokens = maxCtxRaw ? Number.parseInt(String(maxCtxRaw), 10) || undefined : undefined;

  return {
    sanitized: copy,
    meta: {
      defaultModel,
      models,
      subModel,
      defaultSonnetModel,
      defaultOpusModel,
      defaultHaikuModel,
      maxContextTokens,
    },
  };
}

/** 根据一组自定义模型列表生成标准 Claude 整套模板 JSON（无密钥占位符格式） */
export function buildClaudeSuiteTemplate(opts: {
  models: SuiteModelSpec[];
  defaultModel?: string;
  subModel?: string;
  maxContextTokens?: number;
}): Record<string, unknown> {
  const names = opts.models.map((m) => m.model);
  const first = opts.defaultModel || names[0] || "";
  const sub = opts.subModel || names[1] || first;
  const modelSettings: Record<string, { effortLevel: string }> = {};
  const pickerOptions = opts.models.map((m) => {
    if (m.effortLevel && m.effortLevel !== "xhigh") {
      modelSettings[m.model] = { effortLevel: m.effortLevel };
    }
    return {
      model: m.model,
      label: m.label ?? m.model,
      ...(m.description ? { description: m.description } : {}),
      ...(m.behavesAs ? { behavesAs: m.behavesAs } : {}),
    };
  });
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: "{{URL}}",
    ANTHROPIC_AUTH_TOKEN: "{{KEY}}",
    ...(first ? { ANTHROPIC_DEFAULT_SONNET_MODEL: first } : {}),
    ...(sub ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: sub, CLAUDE_CODE_SUBAGENT_MODEL: sub } : {}),
    CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: "1",
    ...(opts.maxContextTokens ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(opts.maxContextTokens) } : {}),
  };
  return {
    env,
    model: "{{MODEL}}",
    availableModels: names,
    ...(Object.keys(modelSettings).length > 0 ? { modelSettings } : {}),
    modelPicker: {
      options: pickerOptions,
      replaceBuiltInOptions: true,
    },
    includeCoAuthoredBy: false,
    skipDangerousModePermissionPrompt: true,
  };
}

/** 根据一组自定义模型列表生成标准 Codex 整套 model_catalog_json 模板 */
export function buildCodexSuiteTemplate(opts: {
  models: SuiteModelSpec[];
  defaultModel?: string;
  subModel?: string;
  contextLimit?: number;
}): Record<string, unknown> {
  const defaultModel = opts.defaultModel || opts.models[0]?.model || "";
  const normalized = opts.models.map((m, idx) =>
    normalizeCodexCatalogModel(
      {
        slug: m.model,
        display_name: m.label ?? m.model,
        description: m.description ?? `Custom model ${m.model}`,
        default_reasoning_level: m.effortLevel ?? "medium",
        priority: idx + 1,
        context_limit: opts.contextLimit ?? 200_000,
      },
      idx,
    ),
  );
  return {
    defaultModel,
    ...(opts.subModel ? { subModel: opts.subModel } : {}),
    models: normalized,
  };
}

/** 将现有 Claude 模板（如 claudecode.tpl.json）快速转换为 Codex 独立模型目录模板 */
export function convertClaudeTemplateToCodexTemplate(claudeRaw: Record<string, unknown>): Record<string, unknown> {
  const { meta } = sanitizeClaudeTemplateJson(claudeRaw);
  const picker = claudeRaw.modelPicker as { options?: Array<{ model?: string; value?: string; label?: string; description?: string }> } | undefined;
  const settings = claudeRaw.modelSettings as Record<string, { effortLevel?: string }> | undefined;
  const byModel = new Map<string, { label?: string; description?: string }>();
  for (const opt of picker?.options ?? []) {
    const id = (opt.model ?? opt.value ?? "").trim();
    if (id) byModel.set(id, { label: opt.label, description: opt.description });
  }
  const specs: SuiteModelSpec[] = meta.models.map((m) => {
    const info = byModel.get(m);
    const eff = settings?.[m]?.effortLevel;
    const validEff =
      eff === "low" || eff === "medium" || eff === "high" || eff === "xhigh" || eff === "max"
        ? eff
        : "medium";
    return {
      model: m,
      label: info?.label ?? m,
      description: info?.description,
      effortLevel: validEff,
    };
  });
  return buildCodexSuiteTemplate({
    models: specs,
    defaultModel: meta.defaultModel,
    subModel: meta.subModel,
    contextLimit: meta.maxContextTokens ?? 200_000,
  });
}

/** 将模板安全写入 data/switch/templates/<agent>/ 并返回相对路径（用于绑定到 Profile.templateFile） */
export function saveTemplateFile(
  paths: SwitchPaths,
  agent: Extract<AgentKind, "claude" | "codex">,
  suiteName: string,
  content: Record<string, unknown>,
): { relPath: string; absPath: string } {
  const slug = sanitizeSegment(suiteName);
  const fileName = agent === "claude" ? `${slug}.json` : `${slug}.catalog.json`;
  const relPath = `${agent}/${fileName}`;
  const absPath = resolveTemplatePath(paths, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  atomicWriteFile(absPath, JSON.stringify(content, null, 2) + "\n");
  return { relPath, absPath };
}

/** 列出 data/switch/templates/ 中所有已有模板文件（相对路径） */
export function listTemplateFiles(paths: SwitchPaths, agent?: "claude" | "codex"): string[] {
  const out: string[] = [];
  const subdirs: Array<"claude" | "codex"> = agent ? [agent] : ["claude", "codex"];
  for (const sub of subdirs) {
    const dir = join(paths.templatesDir, sub);
    if (!existsSync(dir)) continue;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.toLowerCase().endsWith(".json")) {
        out.push(relative(paths.templatesDir, join(dir, ent.name)).replace(/\\/g, "/"));
      }
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/** 解析用户粘贴的逗号分隔模型清单（支持 "model-a:high, model-b:low" 简写） */
export function parseQuickModelList(input: string): SuiteModelSpec[] {
  const specs: SuiteModelSpec[] = [];
  const seen = new Set<string>();
  for (const raw of input.split(/[,;\n]+/)) {
    const part = raw.trim();
    if (!part) continue;
    const colon = part.lastIndexOf(":");
    let model = part;
    let effortLevel: SuiteModelSpec["effortLevel"];
    if (colon > 0) {
      const suffix = part.slice(colon + 1).trim().toLowerCase();
      if (suffix === "low" || suffix === "medium" || suffix === "high" || suffix === "xhigh" || suffix === "max") {
        model = part.slice(0, colon).trim();
        effortLevel = suffix;
      }
    }
    if (!model || seen.has(model)) continue;
    seen.add(model);
    specs.push({ model, label: model, ...(effortLevel ? { effortLevel } : {}) });
  }
  return specs;
}
