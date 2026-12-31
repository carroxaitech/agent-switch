import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { findDynamicProfile } from "./cfg-profiles";
import { findOfficialDomainBundle } from "./official-domains";
import { ensureSwitchDirs, type SwitchPaths } from "./paths";
import {
  AGENT_KINDS,
  AGENT_LABELS,
  AccountsFileSchema,
  ModelsFileSchema,
  ProfilesFileSchema,
  ProvidersFileSchema,
  SwitchSettingsSchema,
  WorkspacesFileSchema,
  type Account,
  type AgentKind,
  type ModelConfig,
  type Profile,
  type Provider,
  type SwitchSettings,
  type Workspace,
} from "./schema";

const RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 原子写入文件（Windows 下带 EBUSY/EPERM 短重试，防止杀软或并发读取打断） */
export function atomicWriteFile(filePath: string, content: string, opts?: { mode?: number }): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: opts?.mode });
  if (opts?.mode && process.platform !== "win32") {
    try { chmodSync(tmpPath, opts.mode); } catch { /* ignore */ }
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code ?? "";
      if (!RETRY_CODES.has(code) || attempt === 5) break;
      sleepSync(20 * (attempt + 1));
    }
  }
  try { unlinkSync(tmpPath); } catch { /* ignore */ }
  throw lastErr;
}

function readJsonFile<T>(filePath: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, fallback: () => T): T {
  if (!existsSync(filePath)) return fallback();
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`配置文件校验失败 (${filePath}): ${result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return result.data;
}

export function buildDefaultNativeProfiles(now = new Date().toISOString()): Profile[] {
  return AGENT_KINDS.map((agent) => ({
    id: `native-${agent}`,
    rev: 1,
    label: "官方登录",
    agent,
    mode: "native",
    remoteEnabled: true,
    clearProxyEnv: false,
    notes: "使用本机官方登录",
    createdAt: now,
    updatedAt: now,
  }));
}

export interface SwitchSnapshot {
  settings: SwitchSettings;
  providers: Provider[];
  accounts: Account[];
  models: ModelConfig[];
  profiles: Profile[];
  workspaces: Workspace[];
}

export class SwitchStore {
  readonly paths: SwitchPaths;

  constructor(paths: SwitchPaths) {
    this.paths = paths;
    ensureSwitchDirs(paths);
    this.ensureSeeded();
  }

  /** 确保首次启动自动落盘基础配置与四内核 Native 兜底 Profile */
  ensureSeeded(): void {
    const now = new Date().toISOString();
    if (!existsSync(this.paths.files.settings)) {
      const defaults = SwitchSettingsSchema.parse({});
      this.saveSettings(defaults);
    }
    if (!existsSync(this.paths.files.providers)) {
      this.saveProviders([]);
    }
    if (!existsSync(this.paths.files.accounts)) {
      this.saveAccounts([]);
    }
    if (!existsSync(this.paths.files.models)) {
      this.saveModels([]);
    }
    if (!existsSync(this.paths.files.profiles)) {
      this.saveProfiles(buildDefaultNativeProfiles(now));
    } else {
      // 确保四内核 Native Profile 始终存在
      const current = this.loadProfiles();
      const ids = new Set(current.map((p) => p.id));
      const missing = buildDefaultNativeProfiles(now).filter((p) => !ids.has(p.id));
      if (missing.length > 0) {
        this.saveProfiles([...current, ...missing]);
      }
    }
    if (!existsSync(this.paths.files.workspaces)) {
      this.saveWorkspaces([]);
    }
  }

  loadSettings(): SwitchSettings {
    return readJsonFile(this.paths.files.settings, SwitchSettingsSchema, () => SwitchSettingsSchema.parse({}));
  }

  saveSettings(settings: SwitchSettings): void {
    const valid = SwitchSettingsSchema.parse(settings);
    atomicWriteFile(this.paths.files.settings, JSON.stringify(valid, null, 2) + "\n");
  }

  loadProviders(): Provider[] {
    return readJsonFile(this.paths.files.providers, ProvidersFileSchema, () => ({ schemaVersion: 1 as const, items: [] })).items;
  }

  saveProviders(items: Provider[]): void {
    const valid = ProvidersFileSchema.parse({ schemaVersion: 1, items });
    atomicWriteFile(this.paths.files.providers, JSON.stringify(valid, null, 2) + "\n");
  }

  upsertProvider(provider: Provider): Provider {
    const items = this.loadProviders();
    const idx = items.findIndex((p) => p.id === provider.id);
    if (idx >= 0) items[idx] = provider;
    else items.push(provider);
    this.saveProviders(items);
    return provider;
  }

  deleteProvider(id: string): boolean {
    const items = this.loadProviders();
    const next = items.filter((p) => p.id !== id);
    if (next.length === items.length) return false;
    this.saveProviders(next);
    return true;
  }

  loadAccounts(): Account[] {
    return readJsonFile(this.paths.files.accounts, AccountsFileSchema, () => ({ schemaVersion: 1 as const, items: [] })).items;
  }

  saveAccounts(items: Account[]): void {
    const valid = AccountsFileSchema.parse({ schemaVersion: 1, items });
    atomicWriteFile(this.paths.files.accounts, JSON.stringify(valid, null, 2) + "\n");
  }

  upsertAccount(account: Account): Account {
    const items = this.loadAccounts();
    const idx = items.findIndex((a) => a.id === account.id);
    if (idx >= 0) items[idx] = account;
    else items.push(account);
    this.saveAccounts(items);
    return account;
  }

  deleteAccount(id: string): boolean {
    const items = this.loadAccounts();
    const next = items.filter((a) => a.id !== id);
    if (next.length === items.length) return false;
    this.saveAccounts(next);
    return true;
  }

  loadModels(): ModelConfig[] {
    return readJsonFile(this.paths.files.models, ModelsFileSchema, () => ({ schemaVersion: 1 as const, items: [] })).items;
  }

  saveModels(items: ModelConfig[]): void {
    const valid = ModelsFileSchema.parse({ schemaVersion: 1, items });
    atomicWriteFile(this.paths.files.models, JSON.stringify(valid, null, 2) + "\n");
  }

  upsertModel(model: ModelConfig): ModelConfig {
    const items = this.loadModels();
    const idx = items.findIndex((m) => m.id === model.id);
    if (idx >= 0) items[idx] = model;
    else items.push(model);
    this.saveModels(items);
    return model;
  }

  deleteModel(id: string): boolean {
    const items = this.loadModels();
    const next = items.filter((m) => m.id !== id);
    if (next.length === items.length) return false;
    this.saveModels(next);
    return true;
  }

  loadProfiles(): Profile[] {
    return readJsonFile(this.paths.files.profiles, ProfilesFileSchema, () => ({
      schemaVersion: 1 as const,
      items: buildDefaultNativeProfiles(),
    })).items;
  }

  saveProfiles(items: Profile[]): void {
    const valid = ProfilesFileSchema.parse({ schemaVersion: 1, items });
    atomicWriteFile(this.paths.files.profiles, JSON.stringify(valid, null, 2) + "\n");
  }

  upsertProfile(profile: Profile): Profile {
    const items = this.loadProfiles();
    const idx = items.findIndex((p) => p.id === profile.id);
    if (idx >= 0) {
      const prev = items[idx]!;
      items[idx] = { ...profile, rev: Math.max(prev.rev + 1, profile.rev), updatedAt: new Date().toISOString() };
      this.saveProfiles(items);
      return items[idx]!;
    }
    items.push(profile);
    this.saveProfiles(items);
    return profile;
  }

  deleteProfile(id: string): boolean {
    if (id.startsWith("native-")) {
      throw new Error("内置 Native Profile 不可删除");
    }
    const items = this.loadProfiles();
    const next = items.filter((p) => p.id !== id);
    if (next.length === items.length) return false;
    this.saveProfiles(next);

    // 若被删 Profile 正好是某 Agent 的默认项，自动回退到该 Agent 的 Native Profile
    const settings = this.loadSettings();
    let changed = false;
    for (const agent of AGENT_KINDS) {
      if (settings.defaultProfileByAgent[agent] === id) {
        settings.defaultProfileByAgent[agent] = `native-${agent}`;
        changed = true;
      }
    }
    if (changed) this.saveSettings(settings);
    return true;
  }

  setDefaultProfile(agent: AgentKind, profileId: string): void {
    const profile =
      this.loadProfiles().find((p) => p.id === profileId) ??
      findOfficialDomainBundle(this.paths, profileId)?.profile ??
      findDynamicProfile(this.paths, profileId)?.profile;
    if (!profile) throw new Error(`未找到 Profile: ${profileId}`);
    if (profile.agent !== agent) throw new Error(`Profile ${profileId} 属于 ${profile.agent}，不能设为 ${agent} 默认项`);
    const settings = this.loadSettings();
    settings.defaultProfileByAgent[agent] = profileId;
    this.saveSettings(settings);
  }

  getDefaultProfile(agent: AgentKind): Profile {
    const settings = this.loadSettings();
    const profiles = this.loadProfiles();
    const wanted = settings.defaultProfileByAgent[agent];
    const found =
      profiles.find((p) => p.id === wanted && p.agent === agent) ??
      findOfficialDomainBundle(this.paths, wanted)?.profile ??
      findDynamicProfile(this.paths, wanted)?.profile;
    if (found && found.agent === agent) return found;
    const native = profiles.find((p) => p.id === `native-${agent}`);
    if (native) return native;
    throw new Error(`未找到 ${agent} 的默认 Profile`);
  }

  loadWorkspaces(): Workspace[] {
    return readJsonFile(this.paths.files.workspaces, WorkspacesFileSchema, () => ({ schemaVersion: 1 as const, items: [] })).items;
  }

  saveWorkspaces(items: Workspace[]): void {
    const valid = WorkspacesFileSchema.parse({ schemaVersion: 1, items });
    atomicWriteFile(this.paths.files.workspaces, JSON.stringify(valid, null, 2) + "\n");
  }

  upsertWorkspace(ws: Workspace): Workspace {
    const items = this.loadWorkspaces();
    const norm = process.platform === "win32" ? ws.path.toLowerCase() : ws.path;
    const idx = items.findIndex((item) => item.id === ws.id || (process.platform === "win32" ? item.path.toLowerCase() : item.path) === norm);
    if (idx >= 0) items[idx] = { ...items[idx]!, ...ws };
    else items.push(ws);
    this.saveWorkspaces(items);
    return ws;
  }

  deleteWorkspace(id: string): boolean {
    const items = this.loadWorkspaces();
    const next = items.filter((w) => w.id !== id);
    if (next.length === items.length) return false;
    this.saveWorkspaces(next);
    return true;
  }

  recordLastLaunch(agent: AgentKind, profileId: string, workspacePath: string): void {
    const now = new Date().toISOString();
    const settings = this.loadSettings();
    settings.lastLaunch = { agent, profileId, workspacePath, usedAt: now };
    this.saveSettings(settings);

    const workspaces = this.loadWorkspaces();
    const norm = process.platform === "win32" ? workspacePath.toLowerCase() : workspacePath;
    const existing = workspaces.find((w) => (process.platform === "win32" ? w.path.toLowerCase() : w.path) === norm);
    if (existing) {
      existing.lastUsedAt = now;
      this.saveWorkspaces(workspaces);
    }
  }

  snapshot(): SwitchSnapshot {
    return {
      settings: this.loadSettings(),
      providers: this.loadProviders(),
      accounts: this.loadAccounts(),
      models: this.loadModels(),
      profiles: this.loadProfiles(),
      workspaces: this.loadWorkspaces(),
    };
  }
}
