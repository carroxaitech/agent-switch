import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildDockOpenArgs, buildLocalDirectCommand } from "../packages/switch/src/dock-bridge";
import {
  buildLaunchPlan,
  getCodexOfficialDomainDir,
  inspectCodexOfficialDomain,
  IsolationError,
  listRemoteProfileSummaries,
} from "../packages/switch/src/isolation";
import { resolveSwitchPaths } from "../packages/switch/src/paths";
import { MemorySecretStore } from "../packages/switch/src/secrets";
import { SwitchStore } from "../packages/switch/src/store";

const tempDirs: string[] = [];

function makeTempDir(prefix = "agent-switch-g3-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

function fileDigest(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("G3 Gate: Source & Concurrency Isolation", () => {
  test("Claude third-party A vs B concurrent sessions isolate URL, API key, proxy, model and submodel in same workspace", async () => {
    const root = makeTempDir();
    const workDir = join(root, "workspace");
    mkdirSync(workDir, { recursive: true });

    const hitsA: Array<{ auth: string | null; model: string }> = [];
    const hitsB: Array<{ auth: string | null; model: string }> = [];

    const serverA = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json().catch(() => ({}))) as { model?: string };
        hitsA.push({ auth: req.headers.get("authorization"), model: body.model ?? "" });
        return Response.json({ ok: true, server: "A" });
      },
    });
    const serverB = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json().catch(() => ({}))) as { model?: string };
        hitsB.push({ auth: req.headers.get("authorization"), model: body.model ?? "" });
        return Response.json({ ok: true, server: "B" });
      },
    });

    try {
      const store = new SwitchStore(resolveSwitchPaths({ installRoot: root }));
      const secrets = new MemorySecretStore();
      const now = new Date().toISOString();

      secrets.setSecret("sec-claude-a", "sk-mock-claude-alpha-1111");
      secrets.setSecret("sec-claude-b", "sk-mock-claude-beta-2222");

      store.upsertProvider({
        id: "prov-claude-a",
        name: "Relay A",
        agent: "claude",
        kind: "custom",
        protocol: "anthropic",
        baseUrl: `http://127.0.0.1:${serverA.port}`,
        proxyMode: "direct",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertProvider({
        id: "prov-claude-b",
        name: "Relay B",
        agent: "claude",
        kind: "custom",
        protocol: "anthropic",
        baseUrl: `http://127.0.0.1:${serverB.port}`,
        proxyMode: "custom",
        proxyUrl: "http://127.0.0.1:19999",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertAccount({
        id: "acc-claude-a",
        name: "Key A",
        agent: "claude",
        kind: "api_key",
        secretRef: "sec-claude-a",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertAccount({
        id: "acc-claude-b",
        name: "Key B",
        agent: "claude",
        kind: "api_key",
        secretRef: "sec-claude-b",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertModel({
        id: "mod-claude-a",
        name: "Claude A",
        agent: "claude",
        modelName: "claude-sonnet-a",
        subModelName: "claude-haiku-a",
        claudePreset: {
          availableModels: ["claude-sonnet-a", "claude-haiku-a"],
          replaceBuiltInOptions: true,
          pickerOptions: [{ value: "claude-sonnet-a", label: "Sonnet A", behavesAs: "sonnet" }],
          modelSettings: { "claude-sonnet-a": { effortLevel: "high" } },
          defaultHaikuModel: "claude-haiku-a",
        },
        createdAt: now,
        updatedAt: now,
      });
      store.upsertModel({
        id: "mod-claude-b",
        name: "Claude B",
        agent: "claude",
        modelName: "claude-opus-b",
        subModelName: "claude-haiku-b",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertProfile({
        id: "prof-claude-a",
        rev: 1,
        label: "Claude Relay A",
        agent: "claude",
        mode: "managed",
        providerId: "prov-claude-a",
        accountId: "acc-claude-a",
        modelId: "mod-claude-a",
        remoteEnabled: true,
        clearProxyEnv: true,
        createdAt: now,
        updatedAt: now,
      });
      store.upsertProfile({
        id: "prof-claude-b",
        rev: 1,
        label: "Claude Relay B",
        agent: "claude",
        mode: "managed",
        providerId: "prov-claude-b",
        accountId: "acc-claude-b",
        modelId: "mod-claude-b",
        remoteEnabled: true,
        clearProxyEnv: false,
        createdAt: now,
        updatedAt: now,
      });

      // 并发构建同一工作目录的 A / B 两份启动计划
      const planA = buildLaunchPlan({ store, secrets, profileId: "prof-claude-a", cwd: workDir });
      const planB = buildLaunchPlan({ store, secrets, profileId: "prof-claude-b", cwd: workDir });

      expect(planA.overrides.settingsPath).toBeDefined();
      expect(planB.overrides.settingsPath).toBeDefined();
      expect(planA.overrides.settingsPath).not.toBe(planB.overrides.settingsPath);
      expect(planA.overrides.clearProxyEnv).toBe(true);
      expect(planB.overrides.clearProxyEnv).toBeUndefined();

      const settingsA = JSON.parse(readFileSync(planA.overrides.settingsPath!, "utf8")) as {
        env: Record<string, string>;
        availableModels?: string[];
        modelPicker?: { replaceBuiltInOptions: boolean };
      };
      const settingsB = JSON.parse(readFileSync(planB.overrides.settingsPath!, "utf8")) as {
        env: Record<string, string>;
      };

      expect(settingsA.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${serverA.port}`);
      expect(settingsA.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-mock-claude-alpha-1111");
      expect(settingsA.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("claude-haiku-a");
      expect(settingsA.availableModels).toEqual(["claude-sonnet-a", "claude-haiku-a"]);
      expect(settingsA.modelPicker?.replaceBuiltInOptions).toBe(true);

      expect(settingsB.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${serverB.port}`);
      expect(settingsB.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-mock-claude-beta-2222");
      expect(settingsB.env.HTTPS_PROXY).toBe("http://127.0.0.1:19999");

      // 模拟两个并行会话各自读取独立 settings.json 向对应模拟接收端发请求
      await Promise.all([
        fetch(`${settingsA.env.ANTHROPIC_BASE_URL}/v1/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${settingsA.env.ANTHROPIC_AUTH_TOKEN}` },
          body: JSON.stringify({ model: planA.overrides.model }),
        }),
        fetch(`${settingsB.env.ANTHROPIC_BASE_URL}/v1/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${settingsB.env.ANTHROPIC_AUTH_TOKEN}` },
          body: JSON.stringify({ model: planB.overrides.model }),
        }),
      ]);

      expect(hitsA).toEqual([{ auth: "Bearer sk-mock-claude-alpha-1111", model: "claude-sonnet-a" }]);
      expect(hitsB).toEqual([{ auth: "Bearer sk-mock-claude-beta-2222", model: "claude-opus-b" }]);

      // 验证 Dock CLI 参数、配置文件 JSON、远程摘要均不泄露明文密钥
      const allSafeText = [
        buildDockOpenArgs(planA).join(" "),
        buildDockOpenArgs(planB).join(" "),
        readFileSync(store.paths.files.providers, "utf8"),
        readFileSync(store.paths.files.accounts, "utf8"),
        readFileSync(store.paths.files.profiles, "utf8"),
        JSON.stringify(listRemoteProfileSummaries(store)),
      ].join("\n");
      expect(allSafeText).not.toContain("sk-mock-claude-alpha-1111");
      expect(allSafeText).not.toContain("sk-mock-claude-beta-2222");

      // 退出清理临时 settings.json
      planA.cleanup();
      planB.cleanup();
      expect(existsSync(planA.overrides.settingsPath!)).toBe(false);
      expect(existsSync(planB.overrides.settingsPath!)).toBe(false);
    } finally {
      serverA.stop(true);
      serverB.stop(true);
    }
  });

  test("Codex official multi-account domains and third-party Responses A vs B are strictly isolated without touching ~/.codex", async () => {
    const nativeCodexConfig = join(homedir(), ".codex", "config.toml");
    const nativeCodexAuth = join(homedir(), ".codex", "auth.json");
    const beforeConfigDigest = fileDigest(nativeCodexConfig);
    const beforeAuthDigest = fileDigest(nativeCodexAuth);

    const root = makeTempDir();
    const workDir = join(root, "ws");
    mkdirSync(workDir, { recursive: true });

    const hitsA: Array<{ auth: string | null; model: string }> = [];
    const hitsB: Array<{ auth: string | null; model: string }> = [];
    const srvA = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json().catch(() => ({}))) as { model?: string };
        hitsA.push({ auth: req.headers.get("authorization"), model: body.model ?? "" });
        return Response.json({ id: "resp_a" });
      },
    });
    const srvB = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json().catch(() => ({}))) as { model?: string };
        hitsB.push({ auth: req.headers.get("authorization"), model: body.model ?? "" });
        return Response.json({ id: "resp_b" });
      },
    });

    try {
      const store = new SwitchStore(resolveSwitchPaths({ installRoot: root }));
      const secrets = new MemorySecretStore();
      const now = new Date().toISOString();
      const futureExp = Math.floor(Date.now() / 1000) + 3600;

      // 1) 两个独立官方账号域
      const domA = getCodexOfficialDomainDir(store.paths, "work-a");
      const domB = getCodexOfficialDomainDir(store.paths, "personal-b");
      mkdirSync(domA, { recursive: true });
      mkdirSync(domB, { recursive: true });
      writeFileSync(join(domA, "auth.json"), JSON.stringify({
        tokens: {
          access_token: makeFakeJwt({ email: "work@example.test", exp: futureExp }),
          refresh_token: "rt-work",
          account_id: "acct-work-1",
        },
      }));
      writeFileSync(join(domB, "auth.json"), JSON.stringify({
        tokens: {
          access_token: makeFakeJwt({ email: "personal@example.test", exp: futureExp }),
          refresh_token: "rt-personal",
          account_id: "acct-personal-2",
        },
      }));

      expect(inspectCodexOfficialDomain(domA).email).toBe("work@example.test");
      expect(inspectCodexOfficialDomain(domB).email).toBe("personal@example.test");

      store.upsertProvider({
        id: "prov-codex-official",
        name: "OpenAI Official",
        agent: "codex",
        kind: "official",
        protocol: "native",
        proxyMode: "inherit",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertAccount({
        id: "acc-codex-off-a",
        name: "Official A",
        agent: "codex",
        kind: "official_domain",
        domainId: "work-a",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertAccount({
        id: "acc-codex-off-b",
        name: "Official B",
        agent: "codex",
        kind: "official_domain",
        domainId: "personal-b",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertProfile({
        id: "prof-codex-off-a",
        rev: 1,
        label: "Codex Official A",
        agent: "codex",
        mode: "managed",
        providerId: "prov-codex-official",
        accountId: "acc-codex-off-a",
        remoteEnabled: true,
        clearProxyEnv: false,
        createdAt: now,
        updatedAt: now,
      });
      store.upsertProfile({
        id: "prof-codex-off-b",
        rev: 1,
        label: "Codex Official B",
        agent: "codex",
        mode: "managed",
        providerId: "prov-codex-official",
        accountId: "acc-codex-off-b",
        remoteEnabled: true,
        clearProxyEnv: false,
        createdAt: now,
        updatedAt: now,
      });

      const offPlanA = buildLaunchPlan({ store, secrets, profileId: "prof-codex-off-a", cwd: workDir });
      const offPlanB = buildLaunchPlan({ store, secrets, profileId: "prof-codex-off-b", cwd: workDir });

      expect(offPlanA.accountInjection?.domainDir).toBe(domA);
      expect(offPlanB.accountInjection?.domainDir).toBe(domB);
      expect(offPlanA.directEnv?.CODEX_HOME).toBeUndefined();
      expect(offPlanA.directEnv?.OPENAI_API_KEY).toBeUndefined();
      expect(JSON.parse(readFileSync(offPlanA.overrides.settingsPath!, "utf8")).model_provider).toBe("openai");
      expect(JSON.parse(readFileSync(offPlanB.overrides.settingsPath!, "utf8")).model_provider).toBe("openai");
      offPlanA.cleanup();
      offPlanB.cleanup();

      // 2) 两个独立第三方 Responses 域（并发启动互不覆盖）
      secrets.setSecret("sec-codex-a", "sk-mock-codex-relay-aaa");
      secrets.setSecret("sec-codex-b", "sk-mock-codex-relay-bbb");

      store.upsertProvider({
        id: "prov-codex-a",
        name: "Responses A",
        agent: "codex",
        kind: "custom",
        protocol: "openai_responses",
        baseUrl: `http://127.0.0.1:${srvA.port}/v1`,
        proxyMode: "direct",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertProvider({
        id: "prov-codex-b",
        name: "Responses B",
        agent: "codex",
        kind: "custom",
        protocol: "openai_responses",
        baseUrl: `http://127.0.0.1:${srvB.port}/v1`,
        proxyMode: "direct",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertAccount({
        id: "acc-codex-a",
        name: "Relay A Key",
        agent: "codex",
        kind: "api_key",
        secretRef: "sec-codex-a",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertAccount({
        id: "acc-codex-b",
        name: "Relay B Key",
        agent: "codex",
        kind: "api_key",
        secretRef: "sec-codex-b",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertModel({
        id: "mod-codex-a",
        name: "Codex A",
        agent: "codex",
        modelName: "gpt-5.4-a",
        subModelName: "gpt-5.4-mini-a",
        reasoningEffort: "high",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertModel({
        id: "mod-codex-b",
        name: "Codex B",
        agent: "codex",
        modelName: "gpt-5.4-b",
        subModelName: "gpt-5.4-mini-b",
        reasoningEffort: "medium",
        createdAt: now,
        updatedAt: now,
      });
      store.upsertProfile({
        id: "prof-codex-a",
        rev: 1,
        label: "Codex Relay A",
        agent: "codex",
        mode: "managed",
        providerId: "prov-codex-a",
        accountId: "acc-codex-a",
        modelId: "mod-codex-a",
        remoteEnabled: true,
        clearProxyEnv: true,
        createdAt: now,
        updatedAt: now,
      });
      store.upsertProfile({
        id: "prof-codex-b",
        rev: 1,
        label: "Codex Relay B",
        agent: "codex",
        mode: "managed",
        providerId: "prov-codex-b",
        accountId: "acc-codex-b",
        modelId: "mod-codex-b",
        remoteEnabled: true,
        clearProxyEnv: true,
        createdAt: now,
        updatedAt: now,
      });

      const relPlanA = buildLaunchPlan({ store, secrets, profileId: "prof-codex-a", cwd: workDir });
      const relPlanB = buildLaunchPlan({ store, secrets, profileId: "prof-codex-b", cwd: workDir });

      expect(relPlanA.overrides.settingsPath).not.toBe(relPlanB.overrides.settingsPath);
      expect(relPlanA.directEnv?.CODEX_HOME).toBeUndefined();
      const cfgA = JSON.parse(readFileSync(relPlanA.overrides.settingsPath!, "utf8")) as Record<string, any>;
      const cfgB = JSON.parse(readFileSync(relPlanB.overrides.settingsPath!, "utf8")) as Record<string, any>;
      expect(cfgA.custom_provider.wire_api).toBe("responses");
      expect(cfgA.default_subagent_model).toBe("gpt-5.4-mini-a");
      expect(JSON.stringify(cfgA)).not.toContain("sk-mock-codex-relay-aaa");
      expect(cfgB.default_subagent_model).toBe("gpt-5.4-mini-b");
      expect(JSON.stringify(cfgB)).not.toContain("sk-mock-codex-relay-bbb");

      // 模拟并发进程读取各自独立 CODEX_HOME + .env 向 A/B 接收端发请求
      const parseEnv = (p: string) => Object.fromEntries(
        readFileSync(p, "utf8").trim().split(/\r?\n/).map((line) => {
          const i = line.indexOf("=");
          return [line.slice(0, i), line.slice(i + 1)];
        }),
      );
      const envA = parseEnv(relPlanA.overrides.envFile!);
      const envB = parseEnv(relPlanB.overrides.envFile!);

      await Promise.all([
        fetch(`http://127.0.0.1:${srvA.port}/v1/responses`, {
          method: "POST",
          headers: { Authorization: `Bearer ${envA.AGENT_SWITCH_CODEX_API_KEY}` },
          body: JSON.stringify({ model: relPlanA.overrides.model }),
        }),
        fetch(`http://127.0.0.1:${srvB.port}/v1/responses`, {
          method: "POST",
          headers: { Authorization: `Bearer ${envB.AGENT_SWITCH_CODEX_API_KEY}` },
          body: JSON.stringify({ model: relPlanB.overrides.model }),
        }),
      ]);

      expect(hitsA).toEqual([{ auth: "Bearer sk-mock-codex-relay-aaa", model: "gpt-5.4-a" }]);
      expect(hitsB).toEqual([{ auth: "Bearer sk-mock-codex-relay-bbb", model: "gpt-5.4-b" }]);

      relPlanA.cleanup();
      relPlanB.cleanup();
      expect(existsSync(relPlanA.overrides.envFile!)).toBe(false);
      expect(existsSync(relPlanB.overrides.envFile!)).toBe(false);

      // 严格校验用户本机原生 ~/.codex 零污染
      expect(fileDigest(nativeCodexConfig)).toBe(beforeConfigDigest);
      expect(fileDigest(nativeCodexAuth)).toBe(beforeAuthDigest);
    } finally {
      srvA.stop(true);
      srvB.stop(true);
    }
  });

  test("enforces zero silent fallback on missing secret, unlogged/expired official domain, and cross-origin continue", () => {
    const root = makeTempDir();
    const workDir = join(root, "ws");
    mkdirSync(workDir, { recursive: true });
    const store = new SwitchStore(resolveSwitchPaths({ installRoot: root }));
    const secrets = new MemorySecretStore();
    const now = new Date().toISOString();

    // 1) 缺少密文：立即报错 SECRET_MISSING
    store.upsertProvider({
      id: "p1", name: "Relay", agent: "claude", kind: "custom", protocol: "anthropic",
      baseUrl: "https://relay.example.test", proxyMode: "direct", createdAt: now, updatedAt: now,
    });
    store.upsertAccount({
      id: "a1", name: "Missing Secret", agent: "claude", kind: "api_key",
      secretRef: "sec-does-not-exist", createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-missing-sec", rev: 1, label: "Broken Claude", agent: "claude", mode: "managed",
      providerId: "p1", accountId: "a1", remoteEnabled: true, clearProxyEnv: true,
      createdAt: now, updatedAt: now,
    });
    expect(() => buildLaunchPlan({ store, secrets, profileId: "prof-missing-sec", cwd: workDir }))
      .toThrow(IsolationError);
    try {
      buildLaunchPlan({ store, secrets, profileId: "prof-missing-sec", cwd: workDir });
    } catch (e) {
      expect((e as IsolationError).code).toBe("SECRET_MISSING");
    }

    // 2) 未登录官方 Codex 域：立即报错 OFFICIAL_AUTH_MISSING
    store.upsertProvider({
      id: "p-off", name: "Official", agent: "codex", kind: "official", protocol: "native",
      proxyMode: "inherit", createdAt: now, updatedAt: now,
    });
    store.upsertAccount({
      id: "a-unlogged", name: "Unlogged", agent: "codex", kind: "official_domain",
      domainId: "unlogged-dom", createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-unlogged", rev: 1, label: "Unlogged Codex", agent: "codex", mode: "managed",
      providerId: "p-off", accountId: "a-unlogged", remoteEnabled: true, clearProxyEnv: false,
      createdAt: now, updatedAt: now,
    });
    try {
      buildLaunchPlan({ store, secrets, profileId: "prof-unlogged", cwd: workDir });
      expect.unreachable("should throw");
    } catch (e) {
      expect((e as IsolationError).code).toBe("OFFICIAL_AUTH_MISSING");
    }

    // 3) 过期且无 refresh_token 的官方 Codex 域：立即报错 OFFICIAL_AUTH_EXPIRED
    const expiredDir = getCodexOfficialDomainDir(store.paths, "expired-dom");
    mkdirSync(expiredDir, { recursive: true });
    writeFileSync(join(expiredDir, "auth.json"), JSON.stringify({
      tokens: {
        access_token: makeFakeJwt({ email: "old@example.test", exp: Math.floor(Date.now() / 1000) - 600 }),
      },
    }));
    store.upsertAccount({
      id: "a-expired", name: "Expired", agent: "codex", kind: "official_domain",
      domainId: "expired-dom", createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-expired", rev: 1, label: "Expired Codex", agent: "codex", mode: "managed",
      providerId: "p-off", accountId: "a-expired", remoteEnabled: true, clearProxyEnv: false,
      createdAt: now, updatedAt: now,
    });
    try {
      buildLaunchPlan({ store, secrets, profileId: "prof-expired", cwd: workDir });
      expect.unreachable("should throw");
    } catch (e) {
      expect((e as IsolationError).code).toBe("OFFICIAL_AUTH_EXPIRED");
    }

    // 4) 允许跨账号/跨第三方模型续接上次会话（不再有 CROSS_ORIGIN_RESUME_DENIED 硬拦截）
    secrets.setSecret("sec-does-not-exist", "sk-mock-valid-key-9999");
    const planManaged = buildLaunchPlan({ store, secrets, profileId: "prof-missing-sec", cwd: workDir, continueLast: true });
    const planNativeContinue = buildLaunchPlan({ store, secrets, profileId: "native-claude", cwd: workDir, continueLast: true });
    expect(planManaged.continueLast).toBe(true);
    expect(planNativeContinue.continueLast).toBe(true);

    planManaged.cleanup();
    planNativeContinue.cleanup();
  });

  test("Agy and Muse managed profiles preserve native auth isolation and build clean local-direct commands", () => {
    const root = makeTempDir();
    const workDir = join(root, "ws");
    mkdirSync(workDir, { recursive: true });
    const store = new SwitchStore(resolveSwitchPaths({ installRoot: root }));
    const secrets = new MemorySecretStore();
    const now = new Date().toISOString();

    secrets.setSecret("sec-agy-1", "sk-mock-gemini-key-7777");
    store.upsertProvider({
      id: "prov-agy-custom", name: "Gemini Relay", agent: "agy", kind: "custom",
      protocol: "gemini", baseUrl: "https://gemini-relay.example.test", proxyMode: "direct",
      createdAt: now, updatedAt: now,
    });
    store.upsertAccount({
      id: "acc-agy-1", name: "Gemini Key", agent: "agy", kind: "api_key",
      secretRef: "sec-agy-1", createdAt: now, updatedAt: now,
    });
    store.upsertModel({
      id: "mod-agy-1", name: "Gemini Pro", agent: "agy", modelName: "gemini-2.5-pro",
      createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-agy-1", rev: 1, label: "Agy Relay", agent: "agy", mode: "managed",
      providerId: "prov-agy-custom", accountId: "acc-agy-1", modelId: "mod-agy-1",
      remoteEnabled: true, clearProxyEnv: true,
      createdAt: now, updatedAt: now,
    });

    store.upsertProvider({
      id: "prov-muse-off", name: "Muse Native", agent: "muse", kind: "official",
      protocol: "native", proxyMode: "custom", proxyUrl: "http://127.0.0.1:18888",
      createdAt: now, updatedAt: now,
    });
    store.upsertModel({
      id: "mod-muse-1", name: "Muse Default", agent: "muse", modelName: "muse-pro",
      createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-muse-1", rev: 1, label: "Muse Proxy", agent: "muse", mode: "managed",
      providerId: "prov-muse-off", modelId: "mod-muse-1",
      remoteEnabled: true, clearProxyEnv: false,
      createdAt: now, updatedAt: now,
    });

    const agyPlan = buildLaunchPlan({ store, secrets, profileId: "prof-agy-1", cwd: workDir });
    const musePlan = buildLaunchPlan({ store, secrets, profileId: "prof-muse-1", cwd: workDir });

    expect(agyPlan.overrides.envFile).toBeDefined();
    expect(agyPlan.overrides.model).toBe("gemini-2.5-pro");
    expect(agyPlan.overrides.clearProxyEnv).toBe(true);
    const agyEnvText = readFileSync(agyPlan.overrides.envFile!, "utf8");
    expect(agyEnvText).toContain("GEMINI_API_KEY=sk-mock-gemini-key-7777");
    expect(agyEnvText).toContain("GOOGLE_GEMINI_BASE_URL=https://gemini-relay.example.test");
    expect(buildDockOpenArgs(agyPlan).join(" ")).not.toContain("sk-mock-gemini-key-7777");

    const agyDirect = buildLocalDirectCommand(agyPlan);
    expect(agyDirect.args).toContain("--model");
    expect(agyDirect.env.GEMINI_API_KEY).toBe("sk-mock-gemini-key-7777");
    expect(agyDirect.env.HTTPS_PROXY).toBeUndefined();

    expect(musePlan.overrides.model).toBe("muse-pro");
    expect(musePlan.overrides.envFile).toBeDefined();
    const museEnvText = readFileSync(musePlan.overrides.envFile!, "utf8");
    expect(museEnvText).toContain("HTTPS_PROXY=http://127.0.0.1:18888");
    const museDirect = buildLocalDirectCommand(musePlan);
    expect(museDirect.args.slice(-2)).toEqual(["--model", "muse-pro"]);
    expect(museDirect.env.HTTPS_PROXY).toBe("http://127.0.0.1:18888");

    agyPlan.cleanup();
    musePlan.cleanup();
    expect(existsSync(agyPlan.overrides.envFile!)).toBe(false);
    expect(existsSync(musePlan.overrides.envFile!)).toBe(false);
  });
});
