import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { discoverDynamicProfiles, findDynamicProfile, type DynamicProfileBundle } from "./cfg-profiles";
import {
  buildAgyCustomSettings,
  buildCodexCustomOverrides,
  buildCodexOfficialOverrides,
  normalizeAgyBaseUrl,
  readJsonObjectSafe,
} from "./config-patch";
import {
  applyLaunchAccountInjection,
  buildOfficialDomainIsolationEnv,
  discoverOfficialDomains,
  findOfficialDomainBundle,
  getAgyOfficialDomainDir,
  getClaudeOfficialDomainDir,
  getCodexOfficialDomainDir,
  getMuseOfficialDomainDir,
  injectAgyOfficialAccount,
  injectClaudeOfficialAccount,
  injectCodexOfficialAccount,
  inspectAgyOfficialDomain,
  inspectClaudeOfficialDomain,
  inspectCodexOfficialDomain,
  inspectMuseOfficialDomain,
  isMultiAccountAgent,
  runCodexOfficialDomainLogin,
  type CodexDomainAuthStatus,
  type OfficialDomainAuthStatus,
  type OfficialDomainBundle,
} from "./official-domains";
import { sanitizeSegment, type SwitchPaths } from "./paths";
import {
  AGENT_KINDS,
  AGENT_LABELS,
  type Account,
  type AccountInjectionSpec,
  type AgentKind,
  type LaunchPlan,
  type ModelConfig,
  type Profile,
  type Provider,
  type RemoteProfileSummary,
} from "./schema";
import type { SecretStore } from "./secrets";
import { atomicWriteFile, type SwitchSnapshot, type SwitchStore } from "./store";
import {
  renderClaudeTemplate,
  renderCodexCatalogTemplate,
  resolveTemplatePath,
} from "./templates";

export {
  applyLaunchAccountInjection,
  buildOfficialDomainIsolationEnv,
  discoverOfficialDomains,
  findOfficialDomainBundle,
  getAgyOfficialDomainDir,
  getClaudeOfficialDomainDir,
  getCodexOfficialDomainDir,
  getMuseOfficialDomainDir,
  injectAgyOfficialAccount,
  injectClaudeOfficialAccount,
  injectCodexOfficialAccount,
  inspectAgyOfficialDomain,
  inspectClaudeOfficialDomain,
  inspectCodexOfficialDomain,
  inspectMuseOfficialDomain,
  isMultiAccountAgent,
  runCodexOfficialDomainLogin,
  type CodexDomainAuthStatus,
  type OfficialDomainAuthStatus,
  type OfficialDomainBundle,
};

export type IsolationErrorCode =
  | "PROFILE_NOT_FOUND"
  | "REMOTE_PROFILE_DENIED"
  | "AGENT_MISMATCH"
  | "PROVIDER_REQUIRED"
  | "PROVIDER_NOT_FOUND"
  | "ACCOUNT_REQUIRED"
  | "ACCOUNT_NOT_FOUND"
  | "SECRET_MISSING"
  | "OFFICIAL_AUTH_MISSING"
  | "OFFICIAL_AUTH_EXPIRED"
  | "INVALID_CONFIG";

export class IsolationError extends Error {
  readonly code: IsolationErrorCode;
  constructor(code: IsolationErrorCode, message: string) {
    super(message);
    this.name = "IsolationError";
    this.code = code;
  }
}

function formatEnvValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new IsolationError("INVALID_CONFIG", "环境变量值不可包含换行符或空字符");
  }
  // Dock 与常见 .env 解析器按字面值读取（仅剥离外层引号而不反转义 \\），
  // 不可用 JSON.stringify 对 Windows 路径反斜杠双重转义
  if (/^\s|\s$|^["']|["']$/.test(value)) {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  return value;
}

function formatDotEnv(entries: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(entries)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new IsolationError("INVALID_CONFIG", `非法的环境变量名: ${k}`);
    }
    lines.push(`${k}=${formatEnvValue(v)}`);
  }
  return lines.join("\n") + (lines.length > 0 ? "\n" : "");
}

/** 清理超过 maxAgeMs 的历史会话临时文件（绝不影响已归档账号凭据） */
export function cleanupStaleEphemeralFiles(rootDir: string, maxAgeMs = 24 * 60 * 60 * 1000): number {
  if (!existsSync(rootDir)) return 0;
  let removed = 0;
  const now = Date.now();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /^session-[a-z0-9-]+\.(settings\.json|env)$/i.test(entry.name)) {
        try {
          const st = statSync(full);
          if (now - st.mtimeMs >= maxAgeMs) {
            unlinkSync(full);
            removed++;
          }
        } catch {
          // ignore
        }
      }
    }
  };
  try { walk(rootDir); } catch { /* ignore */ }
  return removed;
}

function buildClaudeSettingsObject(opts: {
  profile: Profile;
  provider?: Provider;
  model?: ModelConfig;
  apiKey?: string;
}): Record<string, unknown> {
  const env: Record<string, string> = {};
  if (opts.provider?.kind === "custom" && opts.provider.baseUrl) {
    env["ANTHROPIC_BASE_URL"] = opts.provider.baseUrl.replace(/\/+$/, "");
  }
  if (opts.apiKey) {
    env["ANTHROPIC_AUTH_TOKEN"] = opts.apiKey;
  }
  if (opts.model?.subModelName) {
    env["CLAUDE_CODE_SUBAGENT_MODEL"] = opts.model.subModelName;
  }

  const preset = opts.model?.claudePreset;
  if (preset?.defaultSonnetModel) env["ANTHROPIC_DEFAULT_SONNET_MODEL"] = preset.defaultSonnetModel;
  if (preset?.defaultOpusModel) env["ANTHROPIC_DEFAULT_OPUS_MODEL"] = preset.defaultOpusModel;
  if (preset?.defaultHaikuModel) env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = preset.defaultHaikuModel;
  if (preset?.maxContextTokens) env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = String(preset.maxContextTokens);
  if (preset?.alwaysEnableEffort) env["CLAUDE_CODE_ALWAYS_ENABLE_EFFORT"] = "1";

  if (!opts.profile.clearProxyEnv && opts.provider?.proxyMode === "custom" && opts.provider.proxyUrl) {
    env["HTTP_PROXY"] = opts.provider.proxyUrl;
    env["HTTPS_PROXY"] = opts.provider.proxyUrl;
    env["ALL_PROXY"] = opts.provider.proxyUrl;
  }

  if (opts.profile.envOverrides) {
    for (const [k, v] of Object.entries(opts.profile.envOverrides)) {
      env[k] = v;
    }
  }

  const settings: Record<string, unknown> = { env };
  if (opts.model?.modelName) {
    settings["model"] = opts.model.modelName;
  }
  if (preset?.availableModels && preset.availableModels.length > 0) {
    settings["availableModels"] = preset.availableModels;
  }
  if (preset?.pickerOptions && preset.pickerOptions.length > 0) {
    settings["modelPicker"] = {
      replaceBuiltInOptions: preset.replaceBuiltInOptions ?? false,
      options: preset.pickerOptions.map((o) => ({
        model: o.model ?? o.value,
        label: o.label,
        ...(o.description ? { description: o.description } : {}),
        ...(o.behavesAs ? { behavesAs: o.behavesAs } : {}),
      })),
    };
  }
  if (preset?.modelSettings && Object.keys(preset.modelSettings).length > 0) {
    settings["modelSettings"] = preset.modelSettings;
  }
  if (preset?.includeCoAuthoredBy !== undefined) {
    settings["includeCoAuthoredBy"] = preset.includeCoAuthoredBy;
  }
  if (preset?.skipDangerousModePermissionPrompt !== undefined) {
    settings["skipDangerousModePermissionPrompt"] = preset.skipDangerousModePermissionPrompt;
  }
  return settings;
}

function hostFromUrl(raw?: string): string {
  if (!raw) return "";
  try { return new URL(raw).host; } catch { return raw.replace(/^https?:\/\//i, "").split("/")[0] ?? ""; }
}

/** 简洁摘要（只保留 站点 + 模型名，或官方账号邮箱，无开发者术语） */
export function formatProfileSummary(
  profile: Profile,
  snap: SwitchSnapshot,
  dyn?: DynamicProfileBundle,
  official?: OfficialDomainBundle,
): string {
  if (official) {
    return official.status.authenticated
      ? official.displayAccount
      : `${official.displayAccount} (已失效)`;
  }
  if (profile.mode === "native") {
    return "";
  }
  const provider = dyn?.provider ?? (profile.providerId ? snap.providers.find((p) => p.id === profile.providerId) : undefined);
  const account = dyn?.account ?? (profile.accountId ? snap.accounts.find((a) => a.id === profile.accountId) : undefined);
  const model = dyn?.model ?? (profile.modelId ? snap.models.find((m) => m.id === profile.modelId) : undefined);

  if (provider?.kind === "official") {
    return account?.email ?? account?.domainId ?? "";
  }

  const host = hostFromUrl(dyn?.cfg.url ?? provider?.baseUrl);
  const modelText = model
    ? (model.subModelName ? `${model.modelName} / ${model.subModelName}` : model.modelName)
    : dyn?.cfg.model ?? "";

  const parts: string[] = [];
  if (host) parts.push(host);
  if (modelText) parts.push(modelText);
  return parts.join("  ");
}

export interface EffectiveProfileItem {
  profile: Profile;
  source: "json" | "official_domain" | "suite_cfg" | "cfg";
  summary: string;
  isDefault: boolean;
  dynamic?: DynamicProfileBundle;
  officialDomain?: OfficialDomainBundle;
}

/**
 * 汇总某 Agent（或全部）的可用配置：
 * 1. 首项固定为「官方登录」（发起新官方账号登录）
 * 2. 紧跟自动发现的已保存官方账号（data/switch/environments/<agent>/official-*）
 * 3. 其他静态 JSON 配置（自动去重已发现的官方账号）
 * 4. 自动配对的整套模板与 data/switch/profiles/*.cfg
 */
export function listEffectiveProfiles(store: SwitchStore, agentFilter?: AgentKind): EffectiveProfileItem[] {
  const snap = store.snapshot();
  const agents = agentFilter ? [agentFilter] : [...AGENT_KINDS];
  const seen = new Set<string>();
  const out: EffectiveProfileItem[] = [];

  for (const agent of agents) {
    const nativeId = `native-${agent}`;
    const nativeProfile = snap.profiles.find((p) => p.id === nativeId && p.agent === agent);
    if (nativeProfile && !seen.has(nativeProfile.id)) {
      seen.add(nativeProfile.id);
      out.push({
        profile: nativeProfile,
        source: "json",
        summary: "",
        isDefault: snap.settings.defaultProfileByAgent[agent] === nativeProfile.id,
      });
    }

    const officialBundles = discoverOfficialDomains(store.paths, agent);
    const discoveredDomainIds = new Set(officialBundles.map((b) => b.domainId));
    for (const off of officialBundles) {
      if (seen.has(off.profile.id)) continue;
      seen.add(off.profile.id);
      out.push({
        profile: off.profile,
        source: "official_domain",
        summary: formatProfileSummary(off.profile, snap, undefined, off),
        isDefault: snap.settings.defaultProfileByAgent[agent] === off.profile.id,
        officialDomain: off,
      });
    }

    for (const p of snap.profiles) {
      if (p.agent !== agent || seen.has(p.id)) continue;
      if (p.accountId) {
        const acc = snap.accounts.find((a) => a.id === p.accountId);
        if (acc?.kind === "official_domain" && acc.domainId && discoveredDomainIds.has(acc.domainId)) {
          continue;
        }
      }
      seen.add(p.id);
      out.push({
        profile: p,
        source: "json",
        summary: formatProfileSummary(p, snap),
        isDefault: snap.settings.defaultProfileByAgent[agent] === p.id,
      });
    }

    for (const dyn of discoverDynamicProfiles(store.paths, agent)) {
      if (seen.has(dyn.profile.id)) continue;
      seen.add(dyn.profile.id);
      out.push({
        profile: dyn.profile,
        source: dyn.source,
        summary: formatProfileSummary(dyn.profile, snap, dyn),
        isDefault: snap.settings.defaultProfileByAgent[agent] === dyn.profile.id,
        dynamic: dyn,
      });
    }
  }

  return out;
}

export function listRemoteProfileSummaries(store: SwitchStore, agentFilter?: AgentKind): RemoteProfileSummary[] {
  return listEffectiveProfiles(store, agentFilter)
    .filter((item) => {
      if (!item.profile.remoteEnabled) return false;
      if (item.profile.mode === "native" && isMultiAccountAgent(item.profile.agent)) {
        return false;
      }
      return true;
    })
    .map((item) => ({
      id: item.profile.id,
      rev: item.profile.rev,
      agent: item.profile.agent,
      label: item.profile.label,
      mode: item.profile.mode,
      summary: item.summary,
      isDefault: item.isDefault,
    }));
}

export interface BuildLaunchPlanOptions {
  store: SwitchStore;
  secrets: SecretStore;
  profileId: string;
  cwd: string;
  continueLast?: boolean;
  /** 若为 true，强制要求 profile.remoteEnabled === true，否则抛出 REMOTE_PROFILE_DENIED */
  requireRemoteEnabled?: boolean;
}

/**
 * 将 Profile + Provider + Account + Model 展平为一次不可变的 LaunchPlan：
 * - 四内核全程共享原生目录的历史会话 / MCP / Skills / Plugins（不再隔离会话目录）
 * - 仅注入本次所需的账号凭据（真实启动前执行）与会话级模型/服务商覆盖（不污染全局配置）
 * - 任一所需凭据缺失或失效时立即抛出 IsolationError，绝不静默降级
 */
export function buildLaunchPlan(opts: BuildLaunchPlanOptions): LaunchPlan {
  const snap = opts.store.snapshot();
  const paths = opts.store.paths;
  const staticProfile = snap.profiles.find((p) => p.id === opts.profileId);
  const officialBundle = staticProfile ? undefined : findOfficialDomainBundle(paths, opts.profileId);
  const dynamicBundle = staticProfile || officialBundle ? undefined : findDynamicProfile(paths, opts.profileId);
  const profile = staticProfile ?? officialBundle?.profile ?? dynamicBundle?.profile;
  if (!profile) {
    throw new IsolationError("PROFILE_NOT_FOUND", `未找到指定的 Profile: ${opts.profileId}`);
  }
  if (opts.requireRemoteEnabled && !profile.remoteEnabled) {
    throw new IsolationError("REMOTE_PROFILE_DENIED", `Profile "${profile.label}" 未授权远程使用 (remoteEnabled=false)`);
  }

  const provider =
    officialBundle?.provider ??
    dynamicBundle?.provider ??
    (profile.providerId ? snap.providers.find((p) => p.id === profile.providerId) : undefined);
  if (!officialBundle && !dynamicBundle && profile.providerId && !provider) {
    throw new IsolationError("PROVIDER_NOT_FOUND", `Profile "${profile.label}" 引用的 Provider 不存在: ${profile.providerId}`);
  }
  if (provider && provider.agent !== profile.agent) {
    throw new IsolationError("AGENT_MISMATCH", `Provider "${provider.name}" 属于 ${provider.agent}，与 Profile 的 ${profile.agent} 不匹配`);
  }

  const account =
    officialBundle?.account ??
    dynamicBundle?.account ??
    (profile.accountId ? snap.accounts.find((a) => a.id === profile.accountId) : undefined);
  if (!officialBundle && !dynamicBundle && profile.accountId && !account) {
    throw new IsolationError("ACCOUNT_NOT_FOUND", `Profile "${profile.label}" 引用的 Account 不存在: ${profile.accountId}`);
  }
  if (account && account.agent !== profile.agent) {
    throw new IsolationError("AGENT_MISMATCH", `Account "${account.name}" 属于 ${account.agent}，与 Profile 的 ${profile.agent} 不匹配`);
  }

  const model =
    dynamicBundle?.model ??
    (profile.modelId ? snap.models.find((m) => m.id === profile.modelId) : undefined);
  if (!officialBundle && !dynamicBundle && profile.modelId && !model) {
    throw new IsolationError("INVALID_CONFIG", `Profile "${profile.label}" 引用的 Model 不存在: ${profile.modelId}`);
  }
  if (model && model.agent !== profile.agent) {
    throw new IsolationError("AGENT_MISMATCH", `Model "${model.name}" 属于 ${model.agent}，与 Profile 的 ${profile.agent} 不匹配`);
  }

  const resolvedCwd = resolve(opts.cwd);
  const launchId = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const continueLast = Boolean(opts.continueLast);

  const ephemeralFiles: string[] = [];
  const cleanup = () => {
    for (const f of ephemeralFiles) {
      try {
        if (existsSync(f)) unlinkSync(f);
      } catch {
        // ignore
      }
    }
  };

  const summary = formatProfileSummary(profile, snap, dynamicBundle, officialBundle);
  const dirLabel = basename(resolvedCwd) || resolvedCwd;
  const titlePrefix = profile.titlePrefix?.trim() || (officialBundle ? `${profile.label} · ${officialBundle.displayAccount}` : profile.label);
  const windowTitle = `${titlePrefix} · ${dirLabel}`;

  const clearProxyEnv = Boolean(profile.clearProxyEnv || provider?.proxyMode === "direct");
  const overrides: LaunchPlan["overrides"] = {};
  const directEnv: Record<string, string | undefined> = {};
  let accountInjection: AccountInjectionSpec | undefined;

  if (clearProxyEnv) {
    overrides.clearProxyEnv = true;
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
      directEnv[k] = undefined;
    }
  }

  const requireApiKey = (acc: Account): string => {
    if (acc.apiKey && acc.apiKey.trim()) {
      return acc.apiKey.trim();
    }
    if (!acc.secretRef) {
      throw new IsolationError("SECRET_MISSING", `账号 "${acc.name}" 缺少 apiKey 或凭据引用（secretRef），严禁静默降级`);
    }
    const secret = opts.secrets.getSecret(acc.secretRef);
    if (!secret) {
      throw new IsolationError("SECRET_MISSING", `凭据库中未找到账号 "${acc.name}" 的密钥（${acc.secretRef}），请重新录入密钥`);
    }
    return secret;
  };

  const writeSessionJson = (dir: string, obj: unknown): string => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `session-${launchId}.settings.json`);
    atomicWriteFile(file, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    if (process.platform !== "win32") {
      try { chmodSync(file, 0o600); } catch { /* ignore */ }
    }
    ephemeralFiles.push(file);
    return file;
  };

  const writeSessionEnv = (dir: string, entries: Record<string, string>): string => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `session-${launchId}.env`);
    atomicWriteFile(file, formatDotEnv(entries), { mode: 0o600 });
    ephemeralFiles.push(file);
    return file;
  };

  // Native 模式：清理宿主机/父进程可能残留的第三方覆盖环境变量，原生启动
  if (profile.mode === "native") {
    overrides.clearAuthEnv = true;
    if (profile.agent === "claude") {
      directEnv["CLAUDE_CONFIG_DIR"] = undefined;
      directEnv["ANTHROPIC_BASE_URL"] = undefined;
      directEnv["ANTHROPIC_AUTH_TOKEN"] = undefined;
      directEnv["ANTHROPIC_API_KEY"] = undefined;
      directEnv["CLAUDE_CODE_SUBAGENT_MODEL"] = undefined;
    } else if (profile.agent === "codex") {
      directEnv["CODEX_HOME"] = undefined;
      directEnv["OPENAI_API_KEY"] = undefined;
      directEnv["OPENAI_BASE_URL"] = undefined;
      directEnv["AGENT_SWITCH_CODEX_API_KEY"] = undefined;
    } else if (profile.agent === "agy") {
      for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "GEMINI_API_BASE_URL", "GOOGLE_GENAI_USE_VERTEXAI", "ANTIGRAVITY_API_KEY"]) {
        directEnv[k] = undefined;
      }
    } else if (profile.agent === "muse") {
      directEnv["META_API_KEY"] = undefined;
    }
    if (model?.modelName) overrides.model = model.modelName;
    if (profile.envOverrides && Object.keys(profile.envOverrides).length > 0) {
      overrides.envFile = writeSessionEnv(join(paths.environmentsDir, profile.agent, "native"), profile.envOverrides);
      Object.assign(directEnv, profile.envOverrides);
    }
    return {
      launchId,
      createdAt: new Date().toISOString(),
      agent: profile.agent,
      profileId: profile.id,
      profileRev: profile.rev,
      profileLabel: profile.label,
      mode: profile.mode,
      cwd: resolvedCwd,
      continueLast,
      summary,
      windowTitle,
      overrides,
      directEnv,
      ephemeralFiles,
      cleanup,
    };
  }

  // Managed 模式：按四内核分别注入账号与会话级模型/服务商覆盖（全程共享原生会话目录）
  if (profile.agent === "claude") {
    if (!provider) {
      throw new IsolationError("PROVIDER_REQUIRED", `受管 Claude Profile "${profile.label}" 必须绑定 Provider`);
    }
    if (provider.kind === "official" && account?.kind === "official_domain") {
      if (!account.domainId) {
        throw new IsolationError("ACCOUNT_REQUIRED", `Claude 官方多账号 Profile "${profile.label}" 缺少 domainId`);
      }
      const domainDir = getClaudeOfficialDomainDir(paths, account.domainId);
      const status = inspectClaudeOfficialDomain(domainDir);
      if (!status.exists) {
        throw new IsolationError("OFFICIAL_AUTH_MISSING", status.reason ?? "该 Claude 官方账号尚未登录");
      }
      if (!status.authenticated) {
        throw new IsolationError(
          status.expired ? "OFFICIAL_AUTH_EXPIRED" : "OFFICIAL_AUTH_MISSING",
          status.reason ?? "该 Claude 官方账号登录已失效",
        );
      }

      // 原生 ~/.claude 共享全部会话，仅在真实启动前注入 .credentials.json + oauthAccount
      accountInjection = { agent: "claude", domainId: account.domainId, domainDir };
      overrides.clearAuthEnv = true;
      if (model?.modelName) overrides.model = model.modelName;

      directEnv["CLAUDE_CONFIG_DIR"] = undefined;
      directEnv["ANTHROPIC_BASE_URL"] = undefined;
      directEnv["ANTHROPIC_AUTH_TOKEN"] = undefined;
      directEnv["ANTHROPIC_API_KEY"] = undefined;
      directEnv["CLAUDE_CODE_SUBAGENT_MODEL"] = undefined;

      const extraEnv: Record<string, string> = {};
      if (!clearProxyEnv && provider.proxyMode === "custom" && provider.proxyUrl) {
        extraEnv["HTTP_PROXY"] = provider.proxyUrl;
        extraEnv["HTTPS_PROXY"] = provider.proxyUrl;
        extraEnv["ALL_PROXY"] = provider.proxyUrl;
      }
      if (profile.envOverrides) Object.assign(extraEnv, profile.envOverrides);
      if (Object.keys(extraEnv).length > 0) {
        overrides.envFile = writeSessionEnv(domainDir, extraEnv);
        Object.assign(directEnv, extraEnv);
      }
    } else {
      let apiKey: string | undefined;
      if (provider.kind === "custom") {
        if (!provider.baseUrl) {
          throw new IsolationError("INVALID_CONFIG", `第三方 Claude Provider "${provider.name}" 缺少 baseUrl`);
        }
        if (!account) {
          throw new IsolationError("ACCOUNT_REQUIRED", `第三方 Claude Profile "${profile.label}" 必须绑定 API Key 账号`);
        }
        apiKey = requireApiKey(account);
      } else if (account?.kind === "api_key") {
        apiKey = requireApiKey(account);
      }

      let settingsObj: Record<string, unknown>;
      if (profile.templateFile) {
        let tplAbs: string;
        try {
          tplAbs = resolveTemplatePath(paths, profile.templateFile);
        } catch (err) {
          throw new IsolationError("INVALID_CONFIG", err instanceof Error ? err.message : String(err));
        }
        try {
          settingsObj = renderClaudeTemplate({
            templatePath: tplAbs,
            baseUrl: provider.kind === "custom" ? provider.baseUrl : undefined,
            apiKey,
            modelName: model?.modelName,
            subModelName: model?.subModelName,
            proxyUrl: provider.proxyMode === "custom" ? provider.proxyUrl : undefined,
            clearProxyEnv,
            envOverrides: profile.envOverrides,
          });
        } catch (err) {
          throw new IsolationError("INVALID_CONFIG", err instanceof Error ? err.message : String(err));
        }
      } else {
        settingsObj = buildClaudeSettingsObject({ profile, provider, model, apiKey });
      }

      const profileDir = join(paths.claudeEnvDir, sanitizeSegment(profile.id));
      overrides.settingsPath = writeSessionJson(profileDir, settingsObj);
      const effectiveClaudeModel =
        model?.modelName ??
        (typeof settingsObj.model === "string" && settingsObj.model.trim() ? settingsObj.model.trim() : undefined);
      if (effectiveClaudeModel) overrides.model = effectiveClaudeModel;

      const envBlock = (settingsObj.env as Record<string, string>) ?? {};
      directEnv["CLAUDE_CONFIG_DIR"] = undefined;
      if (provider.kind === "custom") {
        directEnv["ANTHROPIC_API_KEY"] = undefined;
      }
      Object.assign(directEnv, envBlock);
    }
  } else if (profile.agent === "codex") {
    if (!provider) {
      throw new IsolationError("PROVIDER_REQUIRED", `受管 Codex Profile "${profile.label}" 必须绑定 Provider`);
    }
    if (provider.kind === "official") {
      if (!account || account.kind !== "official_domain" || !account.domainId) {
        throw new IsolationError(
          "ACCOUNT_REQUIRED",
          `受管 Codex 官方 Profile "${profile.label}" 必须绑定官方账号归档（official_domain）`,
        );
      }
      const domainDir = getCodexOfficialDomainDir(paths, account.domainId);
      const status = inspectCodexOfficialDomain(domainDir);
      if (!status.exists) {
        throw new IsolationError("OFFICIAL_AUTH_MISSING", status.reason ?? "该 Codex 官方账号尚未登录");
      }
      if (!status.authenticated) {
        throw new IsolationError(
          status.expired ? "OFFICIAL_AUTH_EXPIRED" : "OFFICIAL_AUTH_MISSING",
          status.reason ?? "该 Codex 官方账号登录态不可用",
        );
      }

      // 原生 ~/.codex 共享全部会话，真实启动前注入 auth.json，并用会话级 -c 保证官方 provider + file 凭据库
      accountInjection = { agent: "codex", domainId: account.domainId, domainDir };
      const codexOverrides = buildCodexOfficialOverrides({
        modelName: model?.modelName,
        subModelName: model?.subModelName,
        reasoningEffort: model?.reasoningEffort,
      });
      overrides.settingsPath = writeSessionJson(domainDir, codexOverrides);
      overrides.clearAuthEnv = true;
      if (model?.modelName) overrides.model = model.modelName;

      directEnv["CODEX_HOME"] = undefined;
      directEnv["OPENAI_API_KEY"] = undefined;
      directEnv["OPENAI_BASE_URL"] = undefined;
      directEnv["AGENT_SWITCH_CODEX_API_KEY"] = undefined;

      const extraEnv: Record<string, string> = {};
      if (!clearProxyEnv && provider.proxyMode === "custom" && provider.proxyUrl) {
        extraEnv["HTTP_PROXY"] = provider.proxyUrl;
        extraEnv["HTTPS_PROXY"] = provider.proxyUrl;
        extraEnv["ALL_PROXY"] = provider.proxyUrl;
      }
      if (profile.envOverrides) Object.assign(extraEnv, profile.envOverrides);
      if (Object.keys(extraEnv).length > 0) {
        overrides.envFile = writeSessionEnv(domainDir, extraEnv);
        Object.assign(directEnv, extraEnv);
      }
    } else {
      // 第三方 Responses：原生 ~/.codex 共享全部会话，仅通过会话级覆盖 JSON (-c) + 环境变量注入
      if (!provider.baseUrl) {
        throw new IsolationError("INVALID_CONFIG", `第三方 Codex Provider "${provider.name}" 缺少 baseUrl`);
      }
      if (!account || account.kind !== "api_key") {
        throw new IsolationError("ACCOUNT_REQUIRED", `第三方 Codex Profile "${profile.label}" 必须绑定 API Key 账号`);
      }
      const apiKey = requireApiKey(account);
      const envKeyName = "AGENT_SWITCH_CODEX_API_KEY";
      const runDir = join(paths.codexEnvDir, "sessions");
      mkdirSync(runDir, { recursive: true });

      let renderedCatalogPath: string | undefined;
      let templateDefaultModel: string | undefined;
      let templateSubModel: string | undefined;
      if (profile.templateFile) {
        let tplAbs: string;
        try {
          tplAbs = resolveTemplatePath(paths, profile.templateFile);
        } catch (err) {
          throw new IsolationError("INVALID_CONFIG", err instanceof Error ? err.message : String(err));
        }
        try {
          const cat = renderCodexCatalogTemplate(tplAbs);
          const catalogDir = join(paths.codexEnvDir, "catalogs");
          mkdirSync(catalogDir, { recursive: true });
          const catalogFile = join(catalogDir, `${sanitizeSegment(profile.id)}.catalog.json`);
          atomicWriteFile(catalogFile, JSON.stringify(cat.catalog, null, 2) + "\n");
          renderedCatalogPath = catalogFile;
          templateDefaultModel = cat.defaultModel;
          templateSubModel = cat.subModel;
        } catch (err) {
          throw new IsolationError("INVALID_CONFIG", err instanceof Error ? err.message : String(err));
        }
      }

      const effectiveCodexModel = model?.modelName ?? templateDefaultModel;
      const codexOverrides = buildCodexCustomOverrides({
        providerKey: "custom",
        name: provider.name,
        baseUrl: provider.baseUrl,
        envKeyName,
        modelName: effectiveCodexModel,
        subModelName: model?.subModelName ?? templateSubModel,
        reasoningEffort: model?.reasoningEffort,
        catalogPath: renderedCatalogPath,
      });
      overrides.settingsPath = writeSessionJson(runDir, codexOverrides);

      const envEntries: Record<string, string> = {
        [envKeyName]: apiKey,
      };
      if (!clearProxyEnv && provider.proxyMode === "custom" && provider.proxyUrl) {
        envEntries["HTTP_PROXY"] = provider.proxyUrl;
        envEntries["HTTPS_PROXY"] = provider.proxyUrl;
        envEntries["ALL_PROXY"] = provider.proxyUrl;
      }
      if (profile.envOverrides) Object.assign(envEntries, profile.envOverrides);
      overrides.envFile = writeSessionEnv(runDir, envEntries);
      overrides.clearAuthEnv = true;
      if (effectiveCodexModel) overrides.model = effectiveCodexModel;

      directEnv["CODEX_HOME"] = undefined;
      directEnv["OPENAI_API_KEY"] = undefined;
      directEnv["OPENAI_BASE_URL"] = undefined;
      Object.assign(directEnv, envEntries);
    }
  } else if (profile.agent === "agy") {
    const envEntries: Record<string, string> = {};
    let sessionDir = join(paths.agyEnvDir, "sessions");

    if (provider?.kind === "official" && account?.kind === "official_domain") {
      if (!account.domainId) {
        throw new IsolationError("ACCOUNT_REQUIRED", `Antigravity 官方多账号 Profile "${profile.label}" 缺少 domainId`);
      }
      const domainDir = getAgyOfficialDomainDir(paths, account.domainId);
      const status = inspectAgyOfficialDomain(domainDir);
      if (!status.exists) {
        throw new IsolationError("OFFICIAL_AUTH_MISSING", status.reason ?? "该 Antigravity 官方账号尚未登录");
      }
      if (!status.authenticated) {
        throw new IsolationError(
          status.expired ? "OFFICIAL_AUTH_EXPIRED" : "OFFICIAL_AUTH_MISSING",
          status.reason ?? "该 Antigravity 官方账号登录已失效",
        );
      }

      // 全程使用原生 ~/.gemini/antigravity-cli（共享全部历史会话），真实启动前注入系统凭据快照
      accountInjection = { agent: "agy", domainId: account.domainId, domainDir };
      overrides.clearAuthEnv = true;
      for (const k of [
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
      ]) {
        directEnv[k] = undefined;
      }
      sessionDir = domainDir;
    } else if (provider?.kind === "custom") {
      if (!provider.baseUrl) {
        throw new IsolationError("INVALID_CONFIG", `第三方 Antigravity Provider "${provider.name}" 缺少 baseUrl`);
      }
      if (!account || account.kind !== "api_key") {
        throw new IsolationError("ACCOUNT_REQUIRED", `第三方 Antigravity Profile "${profile.label}" 必须绑定 API Key 账号`);
      }
      const effectiveModel = model?.modelName?.trim();
      if (!effectiveModel) {
        throw new IsolationError("INVALID_CONFIG", `第三方 Antigravity Profile "${profile.label}" 必须指定模型名称`);
      }
      const apiKey = requireApiKey(account);

      // 全程使用原生目录共享会话，仅通过 --settings 临时 JSON + 环境变量注入第三方模型与中转地址
      overrides.settingsPath = writeSessionJson(sessionDir, buildAgyCustomSettings(effectiveModel));
      envEntries["GEMINI_API_KEY"] = apiKey;
      envEntries["GOOGLE_GEMINI_BASE_URL"] = normalizeAgyBaseUrl(provider.baseUrl);
      envEntries["GOOGLE_GENAI_USE_VERTEXAI"] = "false";

      overrides.clearAuthEnv = true;
      for (const k of [
        "GOOGLE_API_KEY",
        "GEMINI_API_BASE_URL",
        "GOOGLE_GENAI_USE_GCA",
        "GOOGLE_CLOUD_PROJECT",
        "GOOGLE_CLOUD_LOCATION",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_VERTEX_BASE_URL",
        "ANTIGRAVITY_API_KEY",
      ]) {
        directEnv[k] = undefined;
      }
    } else if (account?.kind === "api_key") {
      throw new IsolationError("INVALID_CONFIG", `Antigravity 官方模式不可绑定第三方 api_key 账号 "${account.name}"`);
    }

    if (!clearProxyEnv && provider?.proxyMode === "custom" && provider.proxyUrl) {
      envEntries["HTTP_PROXY"] = provider.proxyUrl;
      envEntries["HTTPS_PROXY"] = provider.proxyUrl;
      envEntries["ALL_PROXY"] = provider.proxyUrl;
    }
    if (profile.envOverrides) Object.assign(envEntries, profile.envOverrides);

    if (Object.keys(envEntries).length > 0) {
      overrides.envFile = writeSessionEnv(sessionDir, envEntries);
      Object.assign(directEnv, envEntries);
    }
    if (model?.modelName) overrides.model = model.modelName;
  } else if (profile.agent === "muse") {
    if (provider?.kind === "custom" || account?.kind === "api_key") {
      throw new IsolationError(
        "INVALID_CONFIG",
        `Muse 内核当前仅支持官方登录与模型/代理覆盖，不支持第三方自定义 Provider/API Key（拒绝静默降级）`,
      );
    }
    const envEntries: Record<string, string> = {};
    let targetDir = join(paths.museEnvDir, sanitizeSegment(profile.id));

    if (provider?.kind === "official" && account?.kind === "official_domain") {
      if (!account.domainId) {
        throw new IsolationError("ACCOUNT_REQUIRED", `Muse 官方多账号 Profile "${profile.label}" 缺少 domainId`);
      }
      const domainDir = getMuseOfficialDomainDir(paths, account.domainId);
      mkdirSync(domainDir, { recursive: true });
      const status = inspectMuseOfficialDomain(domainDir);
      if (!status.exists) {
        throw new IsolationError("OFFICIAL_AUTH_MISSING", status.reason ?? "该 Muse 官方账号尚未登录");
      }
      if (!status.authenticated) {
        throw new IsolationError(
          status.expired ? "OFFICIAL_AUTH_EXPIRED" : "OFFICIAL_AUTH_MISSING",
          status.reason ?? "该 Muse 官方账号登录已失效",
        );
      }
      // 保留用户原生非传输偏好，同时剥离可能残留的 endpoint_transport
      const nativeMuseSettings = readJsonObjectSafe(join(homedir(), ".config", "muse", "settings.json"));
      const domainMuseSettingsPath = join(domainDir, "config", "muse", "settings.json");
      const domainMuseExisting = readJsonObjectSafe(domainMuseSettingsPath);
      const mergedMuse: Record<string, unknown> = { ...nativeMuseSettings, ...domainMuseExisting };
      delete mergedMuse["endpoint_transport"];
      if (Object.keys(mergedMuse).length > 0) {
        atomicWriteFile(domainMuseSettingsPath, JSON.stringify(mergedMuse, null, 2) + "\n");
      }

      // 仅隔离 XDG_CONFIG_HOME，不覆盖 XDG_DATA_HOME / MUSE_SESSIONS_DIR，天然共享全部原生会话
      Object.assign(envEntries, buildOfficialDomainIsolationEnv("muse", domainDir));
      overrides.clearAuthEnv = true;
      directEnv["META_API_KEY"] = undefined;
      targetDir = domainDir;
    }

    if (!clearProxyEnv && provider?.proxyMode === "custom" && provider.proxyUrl) {
      envEntries["HTTP_PROXY"] = provider.proxyUrl;
      envEntries["HTTPS_PROXY"] = provider.proxyUrl;
      envEntries["ALL_PROXY"] = provider.proxyUrl;
    }
    if (profile.envOverrides) Object.assign(envEntries, profile.envOverrides);
    if (Object.keys(envEntries).length > 0) {
      overrides.envFile = writeSessionEnv(targetDir, envEntries);
      Object.assign(directEnv, envEntries);
    }
    if (model?.modelName) overrides.model = model.modelName;
  } else {
    throw new IsolationError("INVALID_CONFIG", `不支持的 Agent 类型: ${String(profile.agent)}`);
  }

  return {
    launchId,
    createdAt: new Date().toISOString(),
    agent: profile.agent,
    profileId: profile.id,
    profileRev: profile.rev,
    profileLabel: profile.label,
    mode: profile.mode,
    cwd: resolvedCwd,
    continueLast,
    summary,
    windowTitle,
    overrides,
    ...(accountInjection ? { accountInjection } : {}),
    directEnv,
    ephemeralFiles,
    cleanup,
  };
}

export function describeAgentName(agent: AgentKind): string {
  return AGENT_LABELS[agent];
}
