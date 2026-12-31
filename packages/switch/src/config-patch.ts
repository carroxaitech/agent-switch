import { existsSync, readFileSync } from "node:fs";

/**
 * 会话级受控覆盖构造器（零污染原生全局配置、零会话目录隔离）：
 * - Agy 第三方：生成仅本次会话生效的 `--settings` JSON（绝不写入 ~/.gemini/antigravity-cli/settings.json）
 * - Codex 官方/第三方：生成受控白名单覆盖 JSON（由 Dock / 直启转为 `-c key=value`，绝不覆写 ~/.codex/config.toml 或切换 CODEX_HOME）
 */

export interface CodexCustomProviderOverride {
  key: string;
  name: string;
  base_url: string;
  wire_api: "responses";
  env_key: string;
  requires_openai_auth: boolean;
  request_max_retries: number;
  stream_max_retries: number;
  stream_idle_timeout_ms: number;
}

export interface CodexSessionOverrides {
  model_provider: string;
  cli_auth_credentials_store: "file" | "keyring" | "auto";
  model?: string;
  model_reasoning_effort?: string;
  model_catalog_json?: string;
  default_subagent_model?: string;
  custom_provider?: CodexCustomProviderOverride;
}

export function buildCodexOfficialOverrides(opts: {
  modelName?: string;
  subModelName?: string;
  reasoningEffort?: string;
}): CodexSessionOverrides {
  return {
    model_provider: "openai",
    cli_auth_credentials_store: "file",
    ...(opts.modelName?.trim() ? { model: opts.modelName.trim() } : {}),
    ...(opts.reasoningEffort?.trim() ? { model_reasoning_effort: opts.reasoningEffort.trim() } : {}),
    ...(opts.subModelName?.trim() ? { default_subagent_model: opts.subModelName.trim() } : {}),
  };
}

export function buildCodexCustomOverrides(opts: {
  providerKey?: string;
  name: string;
  baseUrl: string;
  envKeyName: string;
  modelName?: string;
  subModelName?: string;
  reasoningEffort?: string;
  catalogPath?: string;
}): CodexSessionOverrides {
  const key = opts.providerKey?.trim() || "custom";
  return {
    model_provider: key,
    cli_auth_credentials_store: "file",
    ...(opts.modelName?.trim() ? { model: opts.modelName.trim() } : {}),
    ...(opts.reasoningEffort?.trim() ? { model_reasoning_effort: opts.reasoningEffort.trim() } : {}),
    ...(opts.catalogPath?.trim() ? { model_catalog_json: opts.catalogPath.trim() } : {}),
    ...(opts.subModelName?.trim() ? { default_subagent_model: opts.subModelName.trim() } : {}),
    custom_provider: {
      key,
      name: opts.name,
      base_url: opts.baseUrl.trim().replace(/\/+$/, ""),
      wire_api: "responses",
      env_key: opts.envKeyName,
      requires_openai_auth: false,
      request_max_retries: 4,
      stream_max_retries: 10,
      stream_idle_timeout_ms: 300000,
    },
  };
}

/** 将 Codex 会话覆盖对象转为原生 `codex -c key=value` 参数数组（供纯本地直启复用） */
export function formatCodexCliOverrideArgs(obj: CodexSessionOverrides): string[] {
  const args: string[] = [];
  args.push("-c", `model_provider=${JSON.stringify(obj.model_provider)}`);
  args.push("-c", `cli_auth_credentials_store=${JSON.stringify(obj.cli_auth_credentials_store)}`);
  if (obj.model) args.push("-c", `model=${JSON.stringify(obj.model)}`);
  if (obj.model_reasoning_effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(obj.model_reasoning_effort)}`);
  if (obj.model_catalog_json) args.push("-c", `model_catalog_json=${JSON.stringify(obj.model_catalog_json)}`);
  if (obj.default_subagent_model) args.push("-c", `agents.default_subagent_model=${JSON.stringify(obj.default_subagent_model)}`);
  if (obj.custom_provider) {
    const cp = obj.custom_provider;
    const prefix = `model_providers.${cp.key}`;
    args.push("-c", `${prefix}.name=${JSON.stringify(cp.name)}`);
    args.push("-c", `${prefix}.base_url=${JSON.stringify(cp.base_url)}`);
    args.push("-c", `${prefix}.wire_api=${JSON.stringify(cp.wire_api)}`);
    args.push("-c", `${prefix}.env_key=${JSON.stringify(cp.env_key)}`);
    args.push("-c", `${prefix}.requires_openai_auth=${cp.requires_openai_auth ? "true" : "false"}`);
    args.push("-c", `${prefix}.request_max_retries=${cp.request_max_retries}`);
    args.push("-c", `${prefix}.stream_max_retries=${cp.stream_max_retries}`);
    args.push("-c", `${prefix}.stream_idle_timeout_ms=${cp.stream_idle_timeout_ms}`);
  }
  return args;
}

/**
 * 规范化 Antigravity (agy) 中转 Base URL：
 * agy SDK 会自行拼接 `/v1beta`，若 .cfg 末尾误带 `/v1` 或 `/v1beta` 则剥离。
 */
export function normalizeAgyBaseUrl(rawUrl: string): string {
  let u = rawUrl.trim().replace(/\/+$/, "");
  if (/\/v1beta$/i.test(u)) {
    u = u.slice(0, -"/v1beta".length).replace(/\/+$/, "");
  } else if (/\/v1$/i.test(u)) {
    u = u.slice(0, -"/v1".length).replace(/\/+$/, "");
  }
  return u;
}

/** 构造仅本次会话生效的 Antigravity 第三方 `--settings` JSON 对象 */
export function buildAgyCustomSettings(modelName: string): Record<string, unknown> {
  const m = modelName.trim();
  if (!m) {
    throw new Error("Antigravity 第三方模式必须指定 modelName");
  }
  return {
    modelProvider: "gemini",
    model: m,
    customModelsConfig: {
      customModels: {
        [m]: {
          modelName: m,
        },
      },
    },
  };
}

/** 安全只读读取 JSON 对象文件（不存在或损坏时返回空对象，绝不抛错阻断启动） */
export function readJsonObjectSafe(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
