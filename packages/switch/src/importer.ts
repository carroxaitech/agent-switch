import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { inspectCodexOfficialDomain } from "./isolation";

function normalizeBaseUrl(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed.toLowerCase();
  }
}
import { maskSecretHint } from "./log";
import { sanitizeSegment } from "./paths";
import type {
  Account,
  AgentKind,
  ModelConfig,
  Profile,
  Provider,
  ProviderProtocol,
  Workspace,
} from "./schema";
import type { SecretStore } from "./secrets";
import type { SwitchStore } from "./store";

export interface LegacyCfgEntry {
  fileName: string;
  filePath: string;
  profileLabel: string;
  agent: AgentKind;
  protocol: ProviderProtocol;
  providerGroup: string;
  baseUrl: string;
  modelName: string;
  subModelName?: string;
  secretHint: string;
  /** 仅内存中用于导入加密，预览输出与 JSON 序列化时绝不外泄 */
  keyFingerprint: string;
  hasKey: boolean;
  conflict?: string;
}

export interface LegacyWorkspaceEntry {
  path: string;
  existsOnDisk: boolean;
  conflict?: string;
}

export interface LegacyCodexAuthCandidate {
  fileName: string;
  email: string;
  conflict?: string;
}

export interface LegacySkippedItem {
  fileName: string;
  reason: string;
}

export interface LegacyImportPreview {
  sourceInput: string;
  resolvedRoot: string;
  iniPath?: string;
  profilesDir?: string;
  codexAuthDir?: string;
  workspaces: LegacyWorkspaceEntry[];
  profiles: LegacyCfgEntry[];
  codexOfficialAccounts: LegacyCodexAuthCandidate[];
  skipped: LegacySkippedItem[];
  conflicts: string[];
  /** 仅保存在进程内存中的 key 查找表（不出现在 toJSON 序列化中） */
  readonly _secretByFile: Map<string, string>;
}

export interface LegacyImportApplyResult {
  providersCreated: number;
  accountsCreated: number;
  modelsCreated: number;
  profilesCreated: number;
  profilesUpdated: number;
  workspacesCreated: number;
  codexDomainsStubbed: number;
  skippedCount: number;
  warnings: string[];
}

function parseSimpleIni(content: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = {};
  let current = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec && sec[1]) {
      current = sec[1].trim().toLowerCase();
      if (!sections[current]) sections[current] = {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && current) {
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      if (k) sections[current]![k] = v;
    }
  }
  return sections;
}

function parseCfgKeyValues(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (k && v) out[k] = v;
  }
  return out;
}

function inferAgentAndProtocol(
  fileName: string,
  kv: Record<string, string>,
): { agent: AgentKind; protocol: ProviderProtocol } | null {
  const explicit = (kv.agent ?? "").toLowerCase();
  if (explicit === "claude" || explicit === "claudecode") return { agent: "claude", protocol: "anthropic" };
  if (explicit === "codex") return { agent: "codex", protocol: "openai_responses" };
  if (explicit === "agy" || explicit === "antigravity") return { agent: "agy", protocol: "gemini" };
  if (explicit === "muse") return { agent: "muse", protocol: "custom" };

  const hay = `${fileName} ${kv.model ?? ""}`.toLowerCase();
  // Grok 等不在四内核范围内的旧配置明确跳过，避免错误归类
  if (hay.includes("grok")) return null;
  if (hay.includes("claude") || hay.includes("sonnet") || hay.includes("opus") || hay.includes("haiku") || hay.includes("cc-") || hay.includes("cc_")) {
    return { agent: "claude", protocol: "anthropic" };
  }
  if (hay.includes("gpt") || hay.includes("codex") || /\bo[134](?:-|\b)/.test(hay)) {
    return { agent: "codex", protocol: "openai_responses" };
  }
  if (hay.includes("gemini") || hay.includes("aistudio") || hay.includes("agy")) {
    return { agent: "agy", protocol: "gemini" };
  }
  if (hay.includes("muse")) {
    return { agent: "muse", protocol: "custom" };
  }
  return null;
}

function deriveProviderGroup(stem: string, baseUrl: string): string {
  const idx = stem.indexOf("_");
  if (idx > 0) return stem.slice(0, idx);
  try {
    return new URL(baseUrl).host;
  } catch {
    return "legacy";
  }
}

function shortId(prefix: string, seed: string): string {
  try {
    const slug = sanitizeSegment(seed).slice(0, 32);
    return `${prefix}-${slug}-${randomBytes(2).toString("hex")}`;
  } catch {
    return `${prefix}-${randomBytes(4).toString("hex")}`;
  }
}

/**
 * 严格只读扫描旧版 `carrox-switch 1.x` 配置目录，生成预览与冲突报告。
 * 绝不修改、创建或删除源目录中的任何文件。
 */
export function previewLegacyImport(sourceDir: string, store: SwitchStore): LegacyImportPreview {
  const inputAbs = resolve(sourceDir);
  if (!existsSync(inputAbs)) {
    throw new Error(`旧版配置目录不存在: ${inputAbs}`);
  }

  // 自动兼容传入项目根目录（含 src/launcher.config.ini）或直接传入 src/
  let resolvedRoot = inputAbs;
  let iniPath: string | undefined;
  if (existsSync(join(inputAbs, "launcher.config.ini"))) {
    iniPath = join(inputAbs, "launcher.config.ini");
  } else if (existsSync(join(inputAbs, "src", "launcher.config.ini"))) {
    resolvedRoot = join(inputAbs, "src");
    iniPath = join(resolvedRoot, "launcher.config.ini");
  }

  const snap = store.snapshot();
  const existingWorkspaces = new Set(
    snap.workspaces.map((w) => (process.platform === "win32" ? resolve(w.path).toLowerCase() : resolve(w.path))),
  );
  const existingProfileLabels = new Set(snap.profiles.map((p) => `${p.agent}:${p.label.toLowerCase()}`));
  const existingCodexEmails = new Set(
    snap.accounts.filter((a) => a.agent === "codex" && a.email).map((a) => a.email!.toLowerCase()),
  );

  let profilesDir = join(resolvedRoot, "profiles");
  let codexAuthDir: string | undefined;
  const workspaces: LegacyWorkspaceEntry[] = [];
  const conflicts: string[] = [];

  if (iniPath) {
    const ini = parseSimpleIni(readFileSync(iniPath, "utf8"));
    const genProfiles = ini.general?.profiles_dir;
    if (genProfiles) {
      profilesDir = isAbsolute(genProfiles) ? genProfiles : resolve(resolvedRoot, genProfiles);
    }
    const rawAuthDir = ini.codex?.auth_dir;
    if (rawAuthDir) {
      codexAuthDir = isAbsolute(rawAuthDir) ? rawAuthDir : resolve(resolvedRoot, rawAuthDir);
    }
    const workDirsSec = ini.work_dirs ?? {};
    for (const val of Object.values(workDirsSec)) {
      const cleaned = val.trim();
      if (!cleaned) continue;
      const absWs = resolve(cleaned);
      const normKey = process.platform === "win32" ? absWs.toLowerCase() : absWs;
      const isDup = existingWorkspaces.has(normKey);
      if (isDup) conflicts.push(`工作目录已存在: ${absWs}`);
      workspaces.push({
        path: absWs,
        existsOnDisk: existsSync(absWs),
        ...(isDup ? { conflict: "已存在于当前 Workspaces" } : {}),
      });
    }
  }

  const profiles: LegacyCfgEntry[] = [];
  const skipped: LegacySkippedItem[] = [];
  const secretByFile = new Map<string, string>();

  if (existsSync(profilesDir)) {
    const files = readdirSync(profilesDir)
      .filter((f) => extname(f).toLowerCase() === ".cfg")
      .sort((a, b) => a.localeCompare(b));
    for (const fileName of files) {
      const filePath = join(profilesDir, fileName);
      const kv = parseCfgKeyValues(readFileSync(filePath, "utf8"));
      const url = kv.url?.trim() ?? "";
      const key = kv.key?.trim() ?? "";
      const model = kv.model?.trim() ?? "";
      const subModel = (kv.sub_model ?? kv.submodel ?? "").trim() || undefined;

      if (!url || !model) {
        skipped.push({ fileName, reason: "缺少 url 或 model 字段" });
        continue;
      }
      try {
        new URL(url);
      } catch {
        skipped.push({ fileName, reason: `url 格式无效: ${url}` });
        continue;
      }

      const inferred = inferAgentAndProtocol(fileName, kv);
      if (!inferred) {
        skipped.push({ fileName, reason: "不属于四内核（claude/codex/agy/muse），已跳过" });
        continue;
      }

      const stem = basename(fileName, extname(fileName));
      const profileLabel = stem;
      const conflictKey = `${inferred.agent}:${profileLabel.toLowerCase()}`;
      const conflict = existingProfileLabels.has(conflictKey) ? "同名 Profile 已存在" : undefined;
      if (conflict) conflicts.push(`Profile 冲突: [${inferred.agent}] ${profileLabel}`);

      if (key) secretByFile.set(filePath, key);
      const keyFingerprint = key
        ? createHash("sha256").update(key).digest("hex").slice(0, 16)
        : "no-key";

      profiles.push({
        fileName,
        filePath,
        profileLabel,
        agent: inferred.agent,
        protocol: inferred.protocol,
        providerGroup: deriveProviderGroup(stem, url),
        baseUrl: url.replace(/\/+$/, ""),
        modelName: model,
        ...(subModel ? { subModelName: subModel } : {}),
        secretHint: key ? maskSecretHint(key) : "(无密钥)",
        keyFingerprint,
        hasKey: Boolean(key),
        ...(conflict ? { conflict } : {}),
      });
    }
  }

  // 检查旧版 Codex 官方账号库（仅识别邮箱元数据，严禁跨工具复制仍在刷新的 OAuth auth.json）
  const codexOfficialAccounts: LegacyCodexAuthCandidate[] = [];
  if (codexAuthDir && existsSync(codexAuthDir)) {
    const authFiles = readdirSync(codexAuthDir)
      .filter((f) => /^auth_.*\.json$/i.test(f))
      .sort((a, b) => a.localeCompare(b));
    for (const fileName of authFiles) {
      const m = fileName.match(/^auth_(.+)\.json$/i);
      let decodedFromName = "";
      if (m?.[1]) {
        try { decodedFromName = decodeURIComponent(m[1]); }
        catch { decodedFromName = m[1]; }
      }
      let email = decodedFromName;
      // 顺便尝试只读解析 JWT 中的 email（不输出任何令牌）
      try {
        const raw = JSON.parse(readFileSync(join(codexAuthDir, fileName), "utf8")) as {
          tokens?: { id_token?: string; access_token?: string };
        };
        const tok = raw.tokens?.id_token || raw.tokens?.access_token;
        if (tok && tok.split(".").length >= 2) {
          const b64 = tok.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
          const payload = JSON.parse(Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64").toString("utf8")) as {
            email?: string;
            ["https://api.openai.com/profile"]?: { email?: string };
          };
          const jwtEmail = payload.email || payload["https://api.openai.com/profile"]?.email;
          if (typeof jwtEmail === "string" && jwtEmail.includes("@")) email = jwtEmail.trim();
        }
      } catch {
        // 保留从文件名提取的邮箱
      }
      if (!email) continue;
      const isDup = existingCodexEmails.has(email.toLowerCase());
      if (isDup) conflicts.push(`Codex 官方账号域已存在: ${email}`);
      codexOfficialAccounts.push({
        fileName,
        email,
        ...(isDup ? { conflict: "同邮箱官方账号域已存在" } : {}),
      });
    }
  }

  return {
    sourceInput: sourceDir,
    resolvedRoot,
    ...(iniPath ? { iniPath } : {}),
    ...(existsSync(profilesDir) ? { profilesDir } : {}),
    ...(codexAuthDir && existsSync(codexAuthDir) ? { codexAuthDir } : {}),
    workspaces,
    profiles,
    codexOfficialAccounts,
    skipped,
    conflicts,
    _secretByFile: secretByFile,
  };
}

/** 将预览对象转为安全可序列化视图（不含任何内存密钥 Map） */
export function serializeLegacyPreview(preview: LegacyImportPreview): Omit<LegacyImportPreview, "_secretByFile"> {
  const { _secretByFile: _omit, ...safe } = preview;
  return safe;
}

export function formatLegacyPreview(preview: LegacyImportPreview): string {
  const lines: string[] = [
    `=== 旧版 carrox-switch 1.x 导入预览（只读扫描，未改动源目录）===`,
    `源目录: ${preview.resolvedRoot}`,
    `发现工作目录: ${preview.workspaces.length} 个`,
    `可导入 Profile (.cfg): ${preview.profiles.length} 个`,
    `发现 Codex 官方账号记录: ${preview.codexOfficialAccounts.length} 个`,
    `跳过条目: ${preview.skipped.length} 个`,
    `冲突提示: ${preview.conflicts.length} 个`,
  ];

  if (preview.workspaces.length > 0) {
    lines.push("", "[工作目录]");
    for (const w of preview.workspaces) {
      lines.push(`  - ${w.path}${w.existsOnDisk ? "" : " (磁盘不存在)"}${w.conflict ? ` [冲突: ${w.conflict}]` : ""}`);
    }
  }

  if (preview.profiles.length > 0) {
    lines.push("", "[可导入预设（密钥将转入 DPAPI 加密库）]");
    for (const p of preview.profiles) {
      lines.push(`  - [${p.agent}] ${p.profileLabel} -> ${p.modelName} @ ${p.baseUrl} (${p.secretHint})${p.conflict ? ` [冲突: ${p.conflict}]` : ""}`);
    }
  }

  if (preview.codexOfficialAccounts.length > 0) {
    lines.push("", "[Codex 官方账号域（安全策略：仅建独立域占位，不复制刷新令牌，需首次在独立域运行 codex login）]");
    for (const a of preview.codexOfficialAccounts) {
      lines.push(`  - ${a.email} (来自 ${a.fileName})${a.conflict ? ` [冲突: ${a.conflict}]` : ""}`);
    }
  }

  if (preview.skipped.length > 0) {
    lines.push("", "[跳过项]");
    for (const s of preview.skipped) {
      lines.push(`  - ${s.fileName}: ${s.reason}`);
    }
  }
  return lines.join("\n");
}

/**
 * 执行导入：按 (agent, baseUrl) 自动合并 Provider，按 (agent, keyFingerprint) 自动去重加密凭据，
 * 严禁把任何明文密钥写入 JSON 文件，也绝不修改旧目录。
 */
export function applyLegacyImport(
  preview: LegacyImportPreview,
  store: SwitchStore,
  secrets: SecretStore,
  opts?: { onConflict?: "skip" | "overwrite" },
): LegacyImportApplyResult {
  const onConflict = opts?.onConflict ?? "skip";
  const now = new Date().toISOString();
  const result: LegacyImportApplyResult = {
    providersCreated: 0,
    accountsCreated: 0,
    modelsCreated: 0,
    profilesCreated: 0,
    profilesUpdated: 0,
    workspacesCreated: 0,
    codexDomainsStubbed: 0,
    skippedCount: preview.skipped.length,
    warnings: [],
  };

  // 1) 导入工作目录
  const existingWs = store.loadWorkspaces();
  const existingWsSet = new Set(
    existingWs.map((w) => (process.platform === "win32" ? resolve(w.path).toLowerCase() : resolve(w.path))),
  );
  for (const ws of preview.workspaces) {
    const norm = process.platform === "win32" ? resolve(ws.path).toLowerCase() : resolve(ws.path);
    if (existingWsSet.has(norm)) continue;
    const item: Workspace = {
      id: shortId("ws", basename(ws.path) || "dir"),
      path: ws.path,
      pinned: true,
      createdAt: now,
    };
    store.upsertWorkspace(item);
    existingWsSet.add(norm);
    result.workspacesCreated++;
  }

  // 2) 导入 .cfg（Provider / Account 去重）
  const providersByKey = new Map<string, Provider>();
  for (const p of store.loadProviders()) {
    if (p.baseUrl) providersByKey.set(`${p.agent}|${normalizeBaseUrl(p.baseUrl)}`, p);
  }
  const secretMode = store.loadSettings().secretStorageMode;
  const accountsByFingerprint = new Map<string, Account>();
  const existingAccountsAll = store.loadAccounts();
  const existingModelsAll = store.loadModels();
  const existingProfiles = store.loadProfiles();

  for (const entry of preview.profiles) {
    const existingProf = existingProfiles.find(
      (p) => p.agent === entry.agent && p.label.toLowerCase() === entry.profileLabel.toLowerCase(),
    );
    if (existingProf && onConflict === "skip") {
      result.skippedCount++;
      continue;
    }

    // Provider 去重
    const provKey = `${entry.agent}|${normalizeBaseUrl(entry.baseUrl)}`;
    let provider = providersByKey.get(provKey);
    if (!provider) {
      provider = {
        id: shortId("prov", `${entry.agent}-${entry.providerGroup}`),
        name: `${entry.providerGroup} (${entry.agent})`,
        agent: entry.agent,
        kind: "custom",
        protocol: entry.protocol,
        baseUrl: entry.baseUrl,
        proxyMode: "direct",
        notes: "Imported from carrox-switch 1.x",
        createdAt: now,
        updatedAt: now,
      };
      store.upsertProvider(provider);
      providersByKey.set(provKey, provider);
      result.providersCreated++;
    }

    // Account 凭据去重（支持明文模式或 DPAPI 模式）
    let account: Account | undefined;
    const rawSecret = preview._secretByFile.get(entry.filePath);
    if (rawSecret) {
      const accKey = `${entry.agent}|${entry.keyFingerprint}`;
      account = accountsByFingerprint.get(accKey);
      if (!account && existingProf?.accountId && onConflict === "overwrite") {
        const prevAcc = existingAccountsAll.find((a) => a.id === existingProf.accountId && a.kind === "api_key");
        if (prevAcc) {
          if (secretMode === "plaintext") {
            account = { ...prevAcc, apiKey: rawSecret, secretHint: entry.secretHint, updatedAt: now };
            store.upsertAccount(account);
            accountsByFingerprint.set(accKey, account);
          } else if (prevAcc.secretRef) {
            secrets.setSecret(prevAcc.secretRef, rawSecret);
            account = { ...prevAcc, secretHint: entry.secretHint, updatedAt: now };
            store.upsertAccount(account);
            accountsByFingerprint.set(accKey, account);
          }
        }
      }
      if (!account) {
        if (secretMode === "plaintext") {
          account = {
            id: shortId("acc", `${entry.agent}-${entry.providerGroup}`),
            name: `${entry.providerGroup} Key`,
            agent: entry.agent,
            kind: "api_key",
            providerId: provider.id,
            apiKey: rawSecret,
            secretHint: entry.secretHint,
            createdAt: now,
            updatedAt: now,
          };
        } else {
          const secretRef = shortId("sec", `${entry.agent}-${entry.providerGroup}`);
          secrets.setSecret(secretRef, rawSecret);
          account = {
            id: shortId("acc", `${entry.agent}-${entry.providerGroup}`),
            name: `${entry.providerGroup} Key`,
            agent: entry.agent,
            kind: "api_key",
            providerId: provider.id,
            secretRef,
            secretHint: entry.secretHint,
            createdAt: now,
            updatedAt: now,
          };
        }
        store.upsertAccount(account);
        existingAccountsAll.push(account);
        accountsByFingerprint.set(accKey, account);
        result.accountsCreated++;
      }
    } else {
      result.warnings.push(`${entry.fileName} 缺少 key 字段，导入的 Profile 需后续补录凭据`);
    }

    // Model 去重（同 agent + providerId + modelName + subModelName 直接复用）
    let model = existingModelsAll.find(
      (m) =>
        m.agent === entry.agent &&
        m.providerId === provider!.id &&
        m.modelName === entry.modelName &&
        (m.subModelName ?? "") === (entry.subModelName ?? ""),
    );
    if (!model) {
      model = {
        id: shortId("mod", `${entry.agent}-${entry.modelName}`),
        name: entry.modelName,
        agent: entry.agent,
        providerId: provider.id,
        modelName: entry.modelName,
        ...(entry.subModelName ? { subModelName: entry.subModelName } : {}),
        createdAt: now,
        updatedAt: now,
      };
      store.upsertModel(model);
      existingModelsAll.push(model);
      result.modelsCreated++;
    }

    // Profile
    if (existingProf && onConflict === "overwrite") {
      store.upsertProfile({
        ...existingProf,
        mode: "managed",
        providerId: provider.id,
        ...(account ? { accountId: account.id } : {}),
        modelId: model.id,
        clearProxyEnv: true,
        updatedAt: now,
      });
      result.profilesUpdated++;
    } else {
      const prof: Profile = {
        id: shortId("prof", `${entry.agent}-${entry.profileLabel}`),
        rev: 1,
        label: entry.profileLabel,
        agent: entry.agent,
        mode: "managed",
        providerId: provider.id,
        ...(account ? { accountId: account.id } : {}),
        modelId: model.id,
        remoteEnabled: true,
        clearProxyEnv: true,
        notes: `Imported from ${entry.fileName}`,
        createdAt: now,
        updatedAt: now,
      };
      store.upsertProfile(prof);
      existingProfiles.push(prof);
      result.profilesCreated++;
    }
  }

  // 3) Codex 官方账号域占位（不复制 auth.json，防止同一刷新令牌双写冲突）
  if (preview.codexOfficialAccounts.length > 0) {
    let officialProv = store.loadProviders().find((p) => p.agent === "codex" && p.kind === "official");
    if (!officialProv) {
      officialProv = {
        id: shortId("prov", "codex-official"),
        name: "OpenAI Official (Codex)",
        agent: "codex",
        kind: "official",
        protocol: "native",
        proxyMode: "inherit",
        createdAt: now,
        updatedAt: now,
      };
      store.upsertProvider(officialProv);
      result.providersCreated++;
    }

    const existingAccounts = store.loadAccounts();
    for (const cand of preview.codexOfficialAccounts) {
      if (existingAccounts.some((a) => a.agent === "codex" && a.email?.toLowerCase() === cand.email.toLowerCase())) {
        continue;
      }
      const domainId = sanitizeSegment(`legacy-${cand.email}`);
      const acc: Account = {
        id: shortId("acc", `codex-${cand.email}`),
        name: `Codex 官方 (${cand.email})`,
        agent: "codex",
        kind: "official_domain",
        providerId: officialProv.id,
        domainId,
        email: cand.email,
        createdAt: now,
        updatedAt: now,
      };
      store.upsertAccount(acc);
      result.accountsCreated++;
      result.codexDomainsStubbed++;

      const prof: Profile = {
        id: shortId("prof", `codex-official-${cand.email}`),
        rev: 1,
        label: `Codex Official (${cand.email})`,
        agent: "codex",
        mode: "managed",
        providerId: officialProv.id,
        accountId: acc.id,
        remoteEnabled: true,
        clearProxyEnv: false,
        notes: "请进入 [P] 选择官方登录为此账号执行一次原生 codex login",
        createdAt: now,
        updatedAt: now,
      };
      store.upsertProfile(prof);
      result.profilesCreated++;

      // 确认该域未误复制任何令牌
      const domDir = join(store.paths.codexEnvDir, `official-${domainId}`);
      if (!inspectCodexOfficialDomain(domDir).authenticated) {
        result.warnings.push(`Codex 官方账号域 "${cand.email}" 已建占位，请首次进入 [A] 账号管理执行原生 codex login（遵循不跨工具复制刷新令牌原则）`);
      }
    }
  }

  const settings = store.loadSettings();
  settings.lastImportSource = preview.resolvedRoot;
  store.saveSettings(settings);

  return result;
}
