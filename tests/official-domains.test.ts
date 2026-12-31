import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDockRemoteStatus } from "../packages/switch/src/dock-bridge";
import {
  applyLaunchAccountInjection,
  buildLaunchPlan,
  IsolationError,
  listEffectiveProfiles,
  listRemoteProfileSummaries,
} from "../packages/switch/src/isolation";
import {
  deleteOfficialDomain,
  discoverOfficialDomains,
  getAgyOfficialDomainDir,
  getClaudeOfficialDomainDir,
  getCodexOfficialDomainDir,
  getMuseOfficialDomainDir,
  inspectAgyOfficialDomain,
  inspectClaudeOfficialDomain,
  inspectMuseOfficialDomain,
  officialDomainProfileId,
  type AgyCredentialOps,
  type WinGenericCredential,
} from "../packages/switch/src/official-domains";
import { resolveSwitchPaths } from "../packages/switch/src/paths";
import { MemorySecretStore } from "../packages/switch/src/secrets";
import { SwitchStore } from "../packages/switch/src/store";

const tempDirs: string[] = [];
function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-switch-official-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Multi-account official credential injection & native session sharing", () => {
  test("Claude & Codex official accounts inject credentials into native home with auto-sync-back and never isolate sessions", () => {
    const root = makeTempRoot();
    const fakeNativeHome = makeTempRoot();
    const workDir = join(root, "work");
    mkdirSync(workDir, { recursive: true });

    const paths = resolveSwitchPaths({ installRoot: root });
    const store = new SwitchStore(paths);
    const secrets = new MemorySecretStore();

    // 1) 创建两个 Claude 官方账号（一个正常，一个已失效）
    const claudeDir1 = getClaudeOfficialDomainDir(paths, "alice-example.com");
    mkdirSync(claudeDir1, { recursive: true });
    writeFileSync(
      join(claudeDir1, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "fake-access-alice-v1",
          refreshToken: "fake-refresh-alice",
          expiresAt: Date.now() + 3600_000,
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(claudeDir1, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "alice@example.com", accountUuid: "uuid-alice" } }),
      "utf8",
    );
    writeFileSync(
      join(claudeDir1, ".switch-account.json"),
      JSON.stringify({ email: "alice@example.com", loggedInAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
      "utf8",
    );

    const claudeDir2 = getClaudeOfficialDomainDir(paths, "expired-example.com");
    mkdirSync(claudeDir2, { recursive: true });
    writeFileSync(
      join(claudeDir2, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "fake-expired-token",
          expiresAt: Date.now() - 60_000,
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(claudeDir2, ".switch-account.json"),
      JSON.stringify({ email: "expired@example.com", updatedAt: new Date().toISOString() }),
      "utf8",
    );

    // 模拟本机原生 ~/.claude 已有另一个活跃账号 zed（含非账号用户偏好与既有会话目录）
    mkdirSync(join(fakeNativeHome, ".claude", "projects"), { recursive: true });
    writeFileSync(join(fakeNativeHome, ".claude", "projects", "keep-session.jsonl"), "{}\n", "utf8");
    writeFileSync(
      join(fakeNativeHome, ".claude", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "fake-access-zed-refreshed",
          refreshToken: "fake-refresh-zed",
          expiresAt: Date.now() + 3600_000,
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(fakeNativeHome, ".claude.json"),
      JSON.stringify({
        userPreferenceKeep: "yes",
        oauthAccount: { emailAddress: "zed@example.com", accountUuid: "uuid-zed" },
      }),
      "utf8",
    );

    // 2) 创建两个 Codex 官方账号，以及一个未登录空占位目录（应自动忽略）
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const codexDir1 = getCodexOfficialDomainDir(paths, "bob-example.com");
    mkdirSync(codexDir1, { recursive: true });
    writeFileSync(
      join(codexDir1, "auth.json"),
      JSON.stringify({
        tokens: {
          id_token: makeFakeJwt({ email: "bob@example.com", exp: futureExp }),
          access_token: makeFakeJwt({ exp: futureExp }),
          refresh_token: "rt-bob-v1",
          account_id: "acct-bob",
        },
      }),
      "utf8",
    );

    const codexDir2 = getCodexOfficialDomainDir(paths, "carol-example.com");
    mkdirSync(codexDir2, { recursive: true });
    writeFileSync(
      join(codexDir2, "auth.json"),
      JSON.stringify({
        tokens: {
          id_token: makeFakeJwt({ email: "carol@example.com", exp: futureExp }),
          access_token: makeFakeJwt({ exp: futureExp }),
          refresh_token: "rt-carol-v1",
          account_id: "acct-carol",
        },
      }),
      "utf8",
    );

    const emptyPlaceholder = getCodexOfficialDomainDir(paths, "empty-placeholder");
    mkdirSync(emptyPlaceholder, { recursive: true });

    // 校验自动发现列表
    expect(discoverOfficialDomains(paths, "claude").map((b) => b.displayAccount)).toEqual([
      "alice@example.com",
      "expired@example.com",
    ]);
    expect(inspectClaudeOfficialDomain(claudeDir1).authenticated).toBe(true);
    expect(inspectClaudeOfficialDomain(claudeDir2).authenticated).toBe(false);
    expect(inspectClaudeOfficialDomain(claudeDir2).expired).toBe(true);
    expect(discoverOfficialDomains(paths, "codex").map((b) => b.displayAccount)).toEqual([
      "bob@example.com",
      "carol@example.com",
    ]);

    // 校验菜单列表顺序与远程列表
    const claudeList = listEffectiveProfiles(store, "claude");
    expect(claudeList[0]!.profile.id).toBe("native-claude");
    expect(claudeList[1]!.summary).toBe("alice@example.com");
    expect(claudeList[2]!.summary).toBe("expired@example.com (已失效)");
    expect(listRemoteProfileSummaries(store, "claude").map((r) => r.id)).toEqual([
      officialDomainProfileId("claude", "alice-example.com"),
    ]);

    // 校验 Claude 官方启动计划：不设 CLAUDE_CONFIG_DIR，通过 accountInjection 在真实启动时注入原生目录
    const claudePlan = buildLaunchPlan({
      store,
      secrets,
      profileId: officialDomainProfileId("claude", "alice-example.com"),
      cwd: workDir,
    });
    expect(claudePlan.overrides.settingsPath).toBeUndefined();
    expect(claudePlan.overrides.clearAuthEnv).toBe(true);
    expect(claudePlan.directEnv?.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(claudePlan.accountInjection).toEqual({
      agent: "claude",
      domainId: "alice-example.com",
      domainDir: claudeDir1,
    });

    // 执行注入：应先把原生 zed 账号回存归档，再把 alice 注入原生目录，同时保留 userPreferenceKeep 与原有会话
    applyLaunchAccountInjection(paths, claudePlan, { nativeHome: fakeNativeHome });
    const zedArchive = getClaudeOfficialDomainDir(paths, "zed-example.com");
    expect(existsSync(join(zedArchive, ".credentials.json"))).toBe(true);
    expect(readFileSync(join(zedArchive, ".credentials.json"), "utf8")).toContain("fake-access-zed-refreshed");
    expect(readFileSync(join(fakeNativeHome, ".claude", ".credentials.json"), "utf8")).toContain("fake-access-alice-v1");
    const patchedClaudeJson = JSON.parse(readFileSync(join(fakeNativeHome, ".claude.json"), "utf8")) as Record<string, any>;
    expect(patchedClaudeJson.userPreferenceKeep).toBe("yes");
    expect(patchedClaudeJson.oauthAccount.emailAddress).toBe("alice@example.com");
    expect(existsSync(join(fakeNativeHome, ".claude", "projects", "keep-session.jsonl"))).toBe(true);
    claudePlan.cleanup();

    // 校验已失效的 Claude 官方账号拒绝静默降级
    expect(() =>
      buildLaunchPlan({
        store,
        secrets,
        profileId: officialDomainProfileId("claude", "expired-example.com"),
        cwd: workDir,
      }),
    ).toThrow(IsolationError);

    // 校验 Codex 官方启动计划：不设 CODEX_HOME，会话级 -c 强制 openai + file，并在真实启动前注入 auth.json
    const bobPlan = buildLaunchPlan({
      store,
      secrets,
      profileId: officialDomainProfileId("codex", "bob-example.com"),
      cwd: workDir,
    });
    const carolPlan = buildLaunchPlan({
      store,
      secrets,
      profileId: officialDomainProfileId("codex", "carol-example.com"),
      cwd: workDir,
    });
    expect(bobPlan.directEnv?.CODEX_HOME).toBeUndefined();
    expect(bobPlan.overrides.clearAuthEnv).toBe(true);
    const bobOv = JSON.parse(readFileSync(bobPlan.overrides.settingsPath!, "utf8")) as Record<string, unknown>;
    expect(bobOv.model_provider).toBe("openai");
    expect(bobOv.cli_auth_credentials_store).toBe("file");

    // 模拟先注入 Bob，期间 Bob 的 refresh_token 在原生刷新成 rt-bob-v2，再切 Carol -> 自动回存 rt-bob-v2
    applyLaunchAccountInjection(paths, bobPlan, { nativeHome: fakeNativeHome });
    expect(readFileSync(join(fakeNativeHome, ".codex", "auth.json"), "utf8")).toContain("rt-bob-v1");
    writeFileSync(
      join(fakeNativeHome, ".codex", "auth.json"),
      JSON.stringify({
        tokens: {
          id_token: makeFakeJwt({ email: "bob@example.com", exp: futureExp }),
          access_token: makeFakeJwt({ exp: futureExp }),
          refresh_token: "rt-bob-v2-refreshed",
          account_id: "acct-bob",
        },
      }),
      "utf8",
    );
    applyLaunchAccountInjection(paths, carolPlan, { nativeHome: fakeNativeHome });
    expect(readFileSync(join(fakeNativeHome, ".codex", "auth.json"), "utf8")).toContain("rt-carol-v1");
    expect(readFileSync(join(codexDir1, "auth.json"), "utf8")).toContain("rt-bob-v2-refreshed");

    bobPlan.cleanup();
    carolPlan.cleanup();

    // 校验设为默认 + 删除账号后平滑回退（且不删原生目录）
    const bobId = officialDomainProfileId("codex", "bob-example.com");
    const carolId = officialDomainProfileId("codex", "carol-example.com");
    store.setDefaultProfile("codex", bobId);
    const delRes = deleteOfficialDomain(paths, store, "codex", "bob-example.com");
    expect(delRes.deleted).toBe(true);
    expect(existsSync(codexDir1)).toBe(false);
    expect(delRes.nextDefaultId).toBe(carolId);

    const delRes2 = deleteOfficialDomain(paths, store, "codex", "carol-example.com");
    expect(delRes2.deleted).toBe(true);
    expect(delRes2.nextDefaultId).toBe("native-codex");
  });

  test("Agy injects Windows Credential snapshot without overriding HOME, and Muse only isolates XDG_CONFIG_HOME", () => {
    const root = makeTempRoot();
    const fakeNativeHome = makeTempRoot();
    const workDir = join(root, "work");
    mkdirSync(workDir, { recursive: true });

    const paths = resolveSwitchPaths({ installRoot: root });
    const store = new SwitchStore(paths);
    const secrets = new MemorySecretStore();
    const now = new Date().toISOString();

    // 内存模拟 Windows 凭据管理器 + DPAPI（绝不触碰宿主机真实系统凭据）
    let activeWinCred: WinGenericCredential | null = {
      userName: "antigravity-unified",
      blobBase64: Buffer.from("token-agy1-refreshed").toString("base64"),
    };
    let activeEmail: string | undefined = "agy1@example.com";
    const mockOps: AgyCredentialOps = {
      readCredential: () => activeWinCred,
      writeCredential: (cred) => {
        activeWinCred = cred;
        const decoded = Buffer.from(cred.blobBase64, "base64").toString("utf8");
        activeEmail = decoded.includes("agy2") ? "agy2@example.com" : "agy1@example.com";
      },
      probeCurrentEmail: () => activeEmail,
      protect: (plain) => `mock-enc:${Buffer.from(plain, "utf8").toString("base64")}`,
      unprotect: (cipher) => Buffer.from(cipher.trim().slice("mock-enc:".length), "base64").toString("utf8"),
    };

    // 1) 创建两个 Agy 官方账号归档
    const agyDir1 = getAgyOfficialDomainDir(paths, "agy1-example.com");
    mkdirSync(agyDir1, { recursive: true });
    writeFileSync(
      join(agyDir1, "cred.dpapi"),
      mockOps.protect(JSON.stringify({ userName: "antigravity-unified", blobBase64: Buffer.from("token-agy1-old").toString("base64") })),
      "utf8",
    );
    writeFileSync(join(agyDir1, ".switch-account.json"), JSON.stringify({ email: "agy1@example.com", loggedInAt: now, updatedAt: now }), "utf8");

    const agyDir2 = getAgyOfficialDomainDir(paths, "agy2-example.com");
    mkdirSync(agyDir2, { recursive: true });
    writeFileSync(
      join(agyDir2, "cred.dpapi"),
      mockOps.protect(JSON.stringify({ userName: "antigravity-unified", blobBase64: Buffer.from("token-agy2-v1").toString("base64") })),
      "utf8",
    );
    writeFileSync(join(agyDir2, ".switch-account.json"), JSON.stringify({ email: "agy2@example.com", loggedInAt: now, updatedAt: now }), "utf8");

    // 2) 创建两个 Muse 官方账号配置域
    const museDir1 = getMuseOfficialDomainDir(paths, "muse1-example.com");
    mkdirSync(join(museDir1, "config", "muse"), { recursive: true });
    writeFileSync(
      join(museDir1, "config", "muse", "auth.json"),
      JSON.stringify({
        schema_version: 1,
        providers: { meta: { access_token: "fake-muse-token-1", user_email: "muse1@example.com" } },
      }),
      "utf8",
    );

    const museDir2 = getMuseOfficialDomainDir(paths, "muse2-example.com");
    mkdirSync(join(museDir2, "config", "muse"), { recursive: true });
    writeFileSync(
      join(museDir2, "config", "muse", "auth.json"),
      JSON.stringify({
        schema_version: 1,
        providers: { meta: { access_token: "fake-muse-token-2", user_email: "muse2@example.com" } },
      }),
      "utf8",
    );

    expect(inspectAgyOfficialDomain(agyDir1).authenticated).toBe(true);
    expect(inspectMuseOfficialDomain(museDir1).authenticated).toBe(true);

    // Agy 启动计划：绝不覆盖 HOME / USERPROFILE，真实启动时切换系统凭据并保留原生会话
    const agyPlan2 = buildLaunchPlan({
      store,
      secrets,
      profileId: officialDomainProfileId("agy", "agy2-example.com"),
      cwd: workDir,
    });
    expect(agyPlan2.overrides.clearAuthEnv).toBe(true);
    expect(agyPlan2.directEnv?.USERPROFILE).toBeUndefined();
    expect(agyPlan2.directEnv?.HOME).toBeUndefined();
    expect(agyPlan2.overrides.envFile).toBeUndefined();
    expect(agyPlan2.accountInjection?.agent).toBe("agy");

    // 从 agy1 切换到 agy2：自动把 agy1 刷新后的系统凭据回存归档，再把 agy2 写入系统凭据
    applyLaunchAccountInjection(paths, agyPlan2, { nativeHome: fakeNativeHome, agyCredOps: mockOps });
    expect(activeEmail).toBe("agy2@example.com");
    expect(existsSync(join(fakeNativeHome, ".gemini", "antigravity-unified-session"))).toBe(true);
    const syncedAgy1 = JSON.parse(mockOps.unprotect(readFileSync(join(agyDir1, "cred.dpapi"), "utf8"))) as WinGenericCredential;
    expect(Buffer.from(syncedAgy1.blobBase64, "base64").toString("utf8")).toBe("token-agy1-refreshed");

    // Muse 启动计划：仅隔离 XDG_CONFIG_HOME，绝不覆盖 XDG_DATA_HOME / MUSE_SESSIONS_DIR
    const musePlan1 = buildLaunchPlan({
      store,
      secrets,
      profileId: officialDomainProfileId("muse", "muse1-example.com"),
      cwd: workDir,
    });
    expect(musePlan1.overrides.clearAuthEnv).toBe(true);
    expect(musePlan1.directEnv?.XDG_CONFIG_HOME).toBe(join(museDir1, "config"));
    expect(musePlan1.directEnv?.XDG_DATA_HOME).toBeUndefined();
    expect(musePlan1.directEnv?.MUSE_SESSIONS_DIR).toBeUndefined();
    expect(musePlan1.directEnv?.META_API_KEY).toBeUndefined();

    agyPlan2.cleanup();
    musePlan1.cleanup();

    const muse1Id = officialDomainProfileId("muse", "muse1-example.com");
    const muse2Id = officialDomainProfileId("muse", "muse2-example.com");
    store.setDefaultProfile("muse", muse1Id);
    const delMuse = deleteOfficialDomain(paths, store, "muse", "muse1-example.com");
    expect(delMuse.deleted).toBe(true);
    expect(delMuse.nextDefaultId).toBe(muse2Id);

    expect(formatDockRemoteStatus(paths, true, { running: true, sessions: 2 })).toBe("本地运行中 · 2 个活动会话");
    expect(formatDockRemoteStatus(paths, true, { running: true, sessions: 0 })).toBe("本地运行中");
    expect(formatDockRemoteStatus(paths, true, { running: false })).toBe("本地模式（未配置远程，按 R 查看）");
  });
});
