import { z } from "zod";

export const AGENT_KINDS = ["claude", "codex", "agy", "muse"] as const;
export const AgentKindSchema = z.enum(AGENT_KINDS);
export type AgentKind = z.infer<typeof AgentKindSchema>;

export const AGENT_LABELS: Record<AgentKind, string> = {
  claude: "Claude Code",
  codex: "Codex CLI",
  agy: "Antigravity (agy)",
  muse: "Muse Code",
};

export const ProtocolSchema = z.enum([
  "native",
  "anthropic",
  "openai_responses",
  "gemini",
  "custom",
]);
export type ProviderProtocol = z.infer<typeof ProtocolSchema>;

export const ProxyModeSchema = z.enum(["inherit", "direct", "custom"]);
export type ProxyMode = z.infer<typeof ProxyModeSchema>;

/** 1. Provider：服务商 / 接入来源（绝不含明文密钥） */
export const ProviderSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(120),
  agent: AgentKindSchema,
  kind: z.enum(["official", "custom"]),
  protocol: ProtocolSchema,
  baseUrl: z.string().url().optional(),
  proxyMode: ProxyModeSchema.default("inherit"),
  proxyUrl: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  notes: z.string().max(400).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Provider = z.infer<typeof ProviderSchema>;

/** 2. Account：账号元数据（引用加密凭据 ID 或独立认证域，绝不含明文密钥） */
export const AccountKindSchema = z.enum(["native", "official_domain", "api_key"]);
export type AccountKind = z.infer<typeof AccountKindSchema>;

export const AccountSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(120),
  agent: AgentKindSchema,
  kind: AccountKindSchema,
  providerId: z.string().min(1).optional(),
  /** DPAPI / 凭据库密文 ID（secretStorageMode="dpapi" 时使用） */
  secretRef: z.string().min(1).max(80).optional(),
  /** 可选：本机明文 API Key（保存在本机 data/switch/ 中，方便直接手改；绝不进入日志/远程/公开包） */
  apiKey: z.string().min(1).optional(),
  /** 独立认证域标识（如 Codex 官方多账号的域 ID，对应 environments/codex/<domainId>） */
  domainId: z.string().min(1).max(80).optional(),
  /** 可选账号标识（如官方 JWT 提取出的邮箱，仅展示用） */
  email: z.string().max(160).optional(),
  /** 脱敏摘要（如 sk-****1234） */
  secretHint: z.string().max(40).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Account = z.infer<typeof AccountSchema>;

/** Claude 高级模型选择器与档位配置（对齐真实 Claude Code settings.json 格式） */
export const ClaudePickerOptionSchema = z.object({
  model: z.string().min(1).optional(),
  /** 向下兼容早期写法 */
  value: z.string().min(1).optional(),
  label: z.string().min(1),
  description: z.string().optional(),
  behavesAs: z.string().min(1).optional(),
}).refine((o) => Boolean(o.model || o.value), { message: "model 或 value 至少提供一项" });

export const ClaudeModelPresetSchema = z.object({
  availableModels: z.array(z.string().min(1)).optional(),
  replaceBuiltInOptions: z.boolean().optional(),
  pickerOptions: z.array(ClaudePickerOptionSchema).optional(),
  modelSettings: z.record(z.string(), z.object({
    effortLevel: z.enum(["low", "medium", "high", "max"]).optional(),
  })).optional(),
  defaultSonnetModel: z.string().optional(),
  defaultOpusModel: z.string().optional(),
  defaultHaikuModel: z.string().optional(),
  maxContextTokens: z.number().int().positive().optional(),
  alwaysEnableEffort: z.boolean().optional(),
  includeCoAuthoredBy: z.boolean().optional(),
  skipDangerousModePermissionPrompt: z.boolean().optional(),
});
export type ClaudeModelPreset = z.infer<typeof ClaudeModelPresetSchema>;

/** Codex 整套自定义 /model 目录条目（对应 model_catalog_json） */
export const CodexCatalogEntrySchema = z.object({
  slug: z.string().min(1),
  display_name: z.string().min(1).optional(),
  description: z.string().optional(),
  default_reasoning_level: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  supported_reasoning_levels: z.array(z.object({
    effort: z.string().min(1),
    description: z.string().optional(),
  })).optional(),
  priority: z.number().int().optional(),
  context_limit: z.number().int().positive().optional(),
});
export type CodexCatalogEntry = z.infer<typeof CodexCatalogEntrySchema>;

/** 3. Model：模型与子模型配置 */
export const ModelSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(120),
  agent: AgentKindSchema,
  providerId: z.string().min(1).optional(),
  modelName: z.string().min(1).max(200),
  subModelName: z.string().min(1).max(200).optional(),
  reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  claudePreset: ClaudeModelPresetSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ModelConfig = z.infer<typeof ModelSchema>;

/** 4. Profile：面向用户的组合预设（可绑定本地/远程与代理策略） */
export const ProfileModeSchema = z.enum(["native", "managed"]);
export type ProfileMode = z.infer<typeof ProfileModeSchema>;

export const ProfileSchema = z.object({
  id: z.string().min(1).max(80),
  rev: z.number().int().positive().default(1),
  label: z.string().min(1).max(120),
  agent: AgentKindSchema,
  mode: ProfileModeSchema,
  providerId: z.string().min(1).optional(),
  accountId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  /** 可选：指向 data/switch/templates/ 下的独立整套模板文件（支持会话内 /model 切换整套自定义模型） */
  templateFile: z.string().min(1).max(200).optional(),
  /** 是否允许远程（PWA / 飞书 / Telegram）选择该 Profile */
  remoteEnabled: z.boolean().default(true),
  /** 是否在启动前清理代理环境变量（常见于直连国内中转） */
  clearProxyEnv: z.boolean().default(false),
  /** 附加环境变量（仅限非敏感项） */
  envOverrides: z.record(z.string(), z.string()).optional(),
  /** 窗口标题前缀 */
  titlePrefix: z.string().max(60).optional(),
  notes: z.string().max(300).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Profile = z.infer<typeof ProfileSchema>;

/** 5. Workspace：常用与最近工作目录 */
export const WorkspaceSchema = z.object({
  id: z.string().min(1).max(80),
  path: z.string().min(1),
  label: z.string().max(120).optional(),
  defaultAgent: AgentKindSchema.optional(),
  defaultProfileId: z.string().min(1).optional(),
  pinned: z.boolean().default(false),
  lastUsedAt: z.string().optional(),
  createdAt: z.string(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

/** 6. SwitchSettings：全局偏好与上次记忆 */
export const SwitchSettingsSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  defaultAgent: AgentKindSchema.default("claude"),
  defaultProfileByAgent: z.object({
    claude: z.string().min(1).default("native-claude"),
    codex: z.string().min(1).default("native-codex"),
    agy: z.string().min(1).default("native-agy"),
    muse: z.string().min(1).default("native-muse"),
  }).default({
    claude: "native-claude",
    codex: "native-codex",
    agy: "native-agy",
    muse: "native-muse",
  }),
  lastLaunch: z.object({
    agent: AgentKindSchema,
    profileId: z.string().min(1),
    workspacePath: z.string().min(1),
    usedAt: z.string(),
  }).optional(),
  /** 是否默认经由 Dock 远程引擎启动；关闭时可纯本地直启 */
  remoteLaunchEnabled: z.boolean().default(true),
  /** 全局默认代理 URL（仅按需在探测或自定义代理模式下兜底使用） */
  defaultProxyUrl: z.string().optional(),
  /** 启动前是否自动拉起 Dock 守护进程（remoteLaunchEnabled=true 时生效） */
  autoStartDockDaemon: z.boolean().default(true),
  /** 本机 data/switch/ 密钥保存方式："plaintext" 直接明文写入配置 JSON 方便手改；"dpapi" 走加密密文库 */
  secretStorageMode: z.enum(["plaintext", "dpapi"]).default("dpapi"),
  /** 旧版导入来源记忆 */
  lastImportSource: z.string().optional(),
});
export type SwitchSettings = z.infer<typeof SwitchSettingsSchema>;

/** 列表容器 Schema */
export const ProvidersFileSchema = z.object({ schemaVersion: z.literal(1).default(1), items: z.array(ProviderSchema).default([]) });
export const AccountsFileSchema = z.object({ schemaVersion: z.literal(1).default(1), items: z.array(AccountSchema).default([]) });
export const ModelsFileSchema = z.object({ schemaVersion: z.literal(1).default(1), items: z.array(ModelSchema).default([]) });
export const ProfilesFileSchema = z.object({ schemaVersion: z.literal(1).default(1), items: z.array(ProfileSchema).default([]) });
export const WorkspacesFileSchema = z.object({ schemaVersion: z.literal(1).default(1), items: z.array(WorkspaceSchema).default([]) });

/** 官方账号原生注入指令（仅在实际启动时执行，dryRun 与测试不触碰宿主机原生凭据） */
export interface AccountInjectionSpec {
  agent: "claude" | "codex" | "agy";
  domainId: string;
  domainDir: string;
}

/** 不可变启动计划（LaunchPlan）：一次启动的完整解析快照 */
export interface LaunchPlan {
  launchId: string;
  createdAt: string;
  agent: AgentKind;
  profileId: string;
  profileRev: number;
  profileLabel: string;
  mode: ProfileMode;
  cwd: string;
  continueLast: boolean;
  /** 仅用于展示的非敏感摘要 */
  summary: string;
  /** 窗口标题 */
  windowTitle: string;
  /** 传给 Dock 或本地直启的受控参数 */
  overrides: {
    settingsPath?: string;
    model?: string;
    envFile?: string;
    clearProxyEnv?: boolean;
    clearAuthEnv?: boolean;
  };
  /** 若需切换官方账号，记录待注入的账号归档信息（真实启动前执行回存+注入） */
  accountInjection?: AccountInjectionSpec;
  /** 仅用于本地直启时的受控进程环境增量（绝不写入日志） */
  directEnv?: Record<string, string | undefined>;
  /** 本次启动生成的会话级临时文件路径（用于清理或跟踪） */
  ephemeralFiles: string[];
  /** 释放本次启动生成的会话级临时文件 */
  cleanup: () => void;
}

/** 面向远程端（PWA / 飞书 / TG）的脱敏 Profile 摘要（不含密钥与本机路径） */
export interface RemoteProfileSummary {
  id: string;
  rev: number;
  agent: AgentKind;
  label: string;
  mode: ProfileMode;
  summary: string;
  isDefault: boolean;
}
