import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDockOpenArgs, buildLocalDirectCommand } from "../packages/switch/src/dock-bridge";
import {
  buildLaunchPlan,
  getCodexOfficialDomainDir,
  listRemoteProfileSummaries,
} from "../packages/switch/src/isolation";
import { runCli } from "../packages/switch/src/main";
import { resolveSwitchPaths } from "../packages/switch/src/paths";
import { MemorySecretStore } from "../packages/switch/src/secrets";
import { SwitchStore } from "../packages/switch/src/store";
import {
  buildClaudeSuiteTemplate,
  buildCodexSuiteTemplate,
  convertClaudeTemplateToCodexTemplate,
  listTemplateFiles,
  parseQuickModelList,
  renderClaudeTemplate,
  renderCodexCatalogTemplate,
  sanitizeClaudeTemplateJson,
  saveTemplateFile,
} from "../packages/switch/src/templates";

const tempDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), "agent-switch-suite-"));
  tempDirs.push(d);
  return d;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("Model Suite Templates & Clean Official Switching", () => {
  test("sanitizes Claude template JSON, converts to independent Codex catalog, and never persists raw keys in templates/", () => {
    const root = makeTmp();
    const paths = resolveSwitchPaths({ installRoot: root });
    new SwitchStore(paths);

    const rawClaudeTpl = {
      env: {
        ANTHROPIC_BASE_URL: "https://real-private.example.test",
        ANTHROPIC_AUTH_TOKEN: "sk-must-be-stripped-immediately",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "suite-main",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "suite-pro",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "suite-fast",
        CLAUDE_CODE_SUBAGENT_MODEL: "suite-fast",
        CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: "1",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "480000",
      },
      model: "{{MODEL}}",
      availableModels: ["suite-main", "suite-fast", "suite-pro"],
      modelSettings: {
        "suite-main": { effortLevel: "medium" },
        "suite-fast": { effortLevel: "low" },
        "suite-pro": { effortLevel: "high" },
      },
      modelPicker: {
        options: [
          { model: "suite-main", label: "suite-main", description: "Default", behavesAs: "claude-opus-4-8" },
          { model: "suite-fast", label: "suite-fast", description: "Fast", behavesAs: "claude-opus-4-8" },
          { model: "suite-pro", label: "suite-pro", description: "Pro", behavesAs: "claude-opus-4-8" },
        ],
        replaceBuiltInOptions: true,
      },
      includeCoAuthoredBy: false,
      skipDangerousModePermissionPrompt: true,
    };

    const { sanitized, meta } = sanitizeClaudeTemplateJson(rawClaudeTpl);
    expect(meta.models).toEqual(["suite-main", "suite-fast", "suite-pro"]);
    expect(meta.subModel).toBe("suite-fast");
    expect((sanitized.env as Record<string, string>).ANTHROPIC_AUTH_TOKEN).toBe("{{KEY}}");
    expect((sanitized.env as Record<string, string>).ANTHROPIC_BASE_URL).toBe("{{URL}}");

    const savedClaude = saveTemplateFile(paths, "claude", "my-suite", sanitized);
    expect(readFileSync(savedClaude.absPath, "utf8")).not.toContain("sk-must-be-stripped-immediately");

    const codexObj = convertClaudeTemplateToCodexTemplate(rawClaudeTpl);
    const savedCodex = saveTemplateFile(paths, "codex", "my-suite", codexObj);

    expect(listTemplateFiles(paths)).toEqual(["claude/my-suite.json", "codex/my-suite.catalog.json"]);

    const renderedClaude = renderClaudeTemplate({
      templatePath: savedClaude.absPath,
      baseUrl: "https://relay.example.test",
      apiKey: "sk-dpapi-decrypted-1234",
      clearProxyEnv: true,
    });
    expect(renderedClaude.model).toBe("suite-main");
    expect(renderedClaude.availableModels).toEqual(["suite-main", "suite-fast", "suite-pro"]);
    expect((renderedClaude.env as Record<string, string>).ANTHROPIC_AUTH_TOKEN).toBe("sk-dpapi-decrypted-1234");
    expect((renderedClaude.modelPicker as { replaceBuiltInOptions: boolean }).replaceBuiltInOptions).toBe(true);

    const renderedCodex = renderCodexCatalogTemplate(savedCodex.absPath);
    expect(renderedCodex.defaultModel).toBe("suite-main");
    expect(renderedCodex.subModel).toBe("suite-fast");
    expect(renderedCodex.catalog.models).toHaveLength(3);
    expect(renderedCodex.catalog.models[0]?.slug).toBe("suite-main");
    expect(renderedCodex.catalog.models[0]?.support_verbosity).toBe(false);
    expect(renderedCodex.catalog.models[0]?.visibility).toBe("list");

    const quick = parseQuickModelList("alpha:high, beta:low, gamma");
    expect(quick.map((q) => [q.model, q.effortLevel])).toEqual([
      ["alpha", "high"],
      ["beta", "low"],
      ["gamma", undefined],
    ]);
    expect(buildClaudeSuiteTemplate({ models: quick }).availableModels).toEqual(["alpha", "beta", "gamma"]);
    expect((buildCodexSuiteTemplate({ models: quick }).models as unknown[]).length).toBe(3);
  });

  test("switching cleanly between Template Suite, Single Third-Party Model, and Official Login isolates every launch independently", () => {
    const root = makeTmp();
    const workDir = join(root, "ws");
    mkdirSync(workDir, { recursive: true });
    const paths = resolveSwitchPaths({ installRoot: root });
    const store = new SwitchStore(paths);
    const secrets = new MemorySecretStore();
    const now = new Date().toISOString();

    // 1. 保存两套独立模板（Claude 与 Codex）
    const claudeTpl = saveTemplateFile(
      paths,
      "claude",
      "custom-suite",
      buildClaudeSuiteTemplate({
        models: [
          { model: "suite-main", label: "suite-main", effortLevel: "medium" },
          { model: "suite-pro", label: "suite-pro", effortLevel: "high" },
        ],
        defaultModel: "suite-main",
        subModel: "suite-main",
      }),
    );
    const codexTpl = saveTemplateFile(
      paths,
      "codex",
      "custom-suite",
      buildCodexSuiteTemplate({
        models: [
          { model: "suite-codex-a", label: "Suite Codex A", effortLevel: "high" },
          { model: "suite-codex-b", label: "Suite Codex B", effortLevel: "low" },
        ],
        defaultModel: "suite-codex-a",
        subModel: "suite-codex-b",
      }),
    );

    secrets.setSecret("sec-suite", "sk-mock-suite-secret-7777");
    secrets.setSecret("sec-single", "sk-mock-single-secret-8888");

    // 2. 建立三类 Codex Profile：官方独立账号域 + 整套模板 + 单个第三方模型
    const offDom = getCodexOfficialDomainDir(paths, "main-official");
    mkdirSync(offDom, { recursive: true });
    writeFileSync(
      join(offDom, "auth.json"),
      JSON.stringify({
        tokens: {
          access_token: makeFakeJwt({ email: "owner@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }),
          refresh_token: "rt-official-domain",
          account_id: "acct-official-1",
        },
      }),
    );

    store.upsertProvider({
      id: "prov-codex-off", name: "OpenAI Official", agent: "codex", kind: "official",
      protocol: "native", proxyMode: "inherit", createdAt: now, updatedAt: now,
    });
    store.upsertAccount({
      id: "acc-codex-off", name: "Official Account", agent: "codex", kind: "official_domain",
      domainId: "main-official", email: "owner@example.test", createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-codex-official", rev: 1, label: "Codex 官方登录", agent: "codex", mode: "managed",
      providerId: "prov-codex-off", accountId: "acc-codex-off", remoteEnabled: true, clearProxyEnv: false,
      createdAt: now, updatedAt: now,
    });

    store.upsertProvider({
      id: "prov-codex-suite", name: "Suite Relay", agent: "codex", kind: "custom",
      protocol: "openai_responses", baseUrl: "https://suite.example.test/v1", proxyMode: "direct",
      createdAt: now, updatedAt: now,
    });
    store.upsertAccount({
      id: "acc-codex-suite", name: "Suite Key", agent: "codex", kind: "api_key",
      secretRef: "sec-suite", createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-codex-suite", rev: 1, label: "Custom Suite (Codex)", agent: "codex", mode: "managed",
      providerId: "prov-codex-suite", accountId: "acc-codex-suite", templateFile: codexTpl.relPath,
      remoteEnabled: true, clearProxyEnv: true, createdAt: now, updatedAt: now,
    });

    store.upsertProvider({
      id: "prov-codex-single", name: "Single Relay", agent: "codex", kind: "custom",
      protocol: "openai_responses", baseUrl: "https://single.example.test/v1", proxyMode: "direct",
      createdAt: now, updatedAt: now,
    });
    store.upsertAccount({
      id: "acc-codex-single", name: "Single Key", agent: "codex", kind: "api_key",
      secretRef: "sec-single", createdAt: now, updatedAt: now,
    });
    store.upsertModel({
      id: "mod-codex-single", name: "Single GPT", agent: "codex", modelName: "gpt-single-1",
      createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-codex-single", rev: 1, label: "Single Model (Codex)", agent: "codex", mode: "managed",
      providerId: "prov-codex-single", accountId: "acc-codex-single", modelId: "mod-codex-single",
      remoteEnabled: true, clearProxyEnv: true, createdAt: now, updatedAt: now,
    });

    // Claude 整套模板 Profile
    store.upsertProvider({
      id: "prov-claude-suite", name: "Suite Relay", agent: "claude", kind: "custom",
      protocol: "anthropic", baseUrl: "https://suite.example.test", proxyMode: "direct",
      createdAt: now, updatedAt: now,
    });
    store.upsertAccount({
      id: "acc-claude-suite", name: "Suite Key", agent: "claude", kind: "api_key",
      secretRef: "sec-suite", createdAt: now, updatedAt: now,
    });
    store.upsertProfile({
      id: "prof-claude-suite", rev: 1, label: "Custom Suite (Claude)", agent: "claude", mode: "managed",
      providerId: "prov-claude-suite", accountId: "acc-claude-suite", templateFile: claudeTpl.relPath,
      remoteEnabled: true, clearProxyEnv: true, createdAt: now, updatedAt: now,
    });

    // Step A: 启动 Codex 整套模板 -> 生成会话级覆盖 JSON + model_catalog_json 引用（不隔离 CODEX_HOME）
    const planSuiteCodex = buildLaunchPlan({ store, secrets, profileId: "prof-codex-suite", cwd: workDir });
    const suiteCfg = JSON.parse(readFileSync(planSuiteCodex.overrides.settingsPath!, "utf8")) as Record<string, any>;
    expect(typeof suiteCfg.model_catalog_json).toBe("string");
    expect(existsSync(suiteCfg.model_catalog_json)).toBe(true);
    expect(suiteCfg.model).toBe("suite-codex-a");
    expect(suiteCfg.default_subagent_model).toBe("suite-codex-b");
    expect(planSuiteCodex.directEnv?.CODEX_HOME).toBeUndefined();

    // Step B: 启动单个第三方模型 -> 会话级覆盖 JSON，不含 model_catalog_json
    const planSingleCodex = buildLaunchPlan({ store, secrets, profileId: "prof-codex-single", cwd: workDir });
    const singleCfg = JSON.parse(readFileSync(planSingleCodex.overrides.settingsPath!, "utf8")) as Record<string, any>;
    expect(singleCfg.model_catalog_json).toBeUndefined();
    expect(singleCfg.model).toBe("gpt-single-1");

    // Step C: 切回 Codex 官方登录 -> 标记 accountInjection 注入原生 auth.json，会话级覆盖强制 openai + file
    const planOfficialCodex = buildLaunchPlan({ store, secrets, profileId: "prof-codex-official", cwd: workDir });
    expect(planOfficialCodex.accountInjection?.domainDir).toBe(offDom);
    expect(planOfficialCodex.overrides.clearAuthEnv).toBe(true);
    expect(buildDockOpenArgs(planOfficialCodex)).toContain("--clear-auth");
    const offCfg = JSON.parse(readFileSync(planOfficialCodex.overrides.settingsPath!, "utf8")) as Record<string, any>;
    expect(offCfg.model_provider).toBe("openai");
    expect(offCfg.cli_auth_credentials_store).toBe("file");
    expect(offCfg.model_catalog_json).toBeUndefined();
    expect(planOfficialCodex.directEnv?.OPENAI_API_KEY).toBeUndefined();
    expect(planOfficialCodex.directEnv?.AGENT_SWITCH_CODEX_API_KEY).toBeUndefined();

    // Step D: Claude 整套模板 vs 切回 Claude 官方原生（强制清第三方 env）
    const planSuiteClaude = buildLaunchPlan({ store, secrets, profileId: "prof-claude-suite", cwd: workDir });
    const ccSettings = JSON.parse(readFileSync(planSuiteClaude.overrides.settingsPath!, "utf8")) as {
      availableModels: string[];
      modelPicker: { replaceBuiltInOptions: boolean; options: Array<{ model: string }> };
      env: Record<string, string>;
    };
    expect(ccSettings.availableModels).toEqual(["suite-main", "suite-pro"]);
    expect(ccSettings.modelPicker.replaceBuiltInOptions).toBe(true);
    expect(ccSettings.modelPicker.options[0]?.model).toBe("suite-main");
    expect(ccSettings.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-mock-suite-secret-7777");

    const planOfficialClaude = buildLaunchPlan({ store, secrets, profileId: "native-claude", cwd: workDir });
    expect(planOfficialClaude.overrides.settingsPath).toBeUndefined();
    expect(planOfficialClaude.overrides.clearAuthEnv).toBe(true);
    const directNativeClaude = buildLocalDirectCommand(planOfficialClaude);
    expect(directNativeClaude.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(directNativeClaude.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();

    planSuiteCodex.cleanup();
    planSingleCodex.cleanup();
    planOfficialCodex.cleanup();
    planSuiteClaude.cleanup();
    planOfficialClaude.cleanup();
  });

  test("CLI import-template creates both Claude & Codex templates and Profiles cleanly", async () => {
    const root = makeTmp();
    const srcTpl = join(root, "source-claude.tpl.json");
    writeFileSync(
      srcTpl,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "{{URL}}",
          ANTHROPIC_AUTH_TOKEN: "{{KEY}}",
          CLAUDE_CODE_SUBAGENT_MODEL: "m-fast",
        },
        model: "{{MODEL}}",
        availableModels: ["m-main", "m-fast"],
        modelPicker: {
          options: [
            { model: "m-main", label: "m-main", description: "Main" },
            { model: "m-fast", label: "m-fast", description: "Fast" },
          ],
          replaceBuiltInOptions: true,
        },
      }),
    );

    const prevEnvKey = process.env.TEST_SUITE_KEY;
    process.env.TEST_SUITE_KEY = "sk-cli-suite-key-9999";
    const origLog = console.log;
    const out: string[] = [];
    console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
    try {
      const rc = await runCli([
        "import-template",
        "--file", srcTpl,
        "--name", "demo-suite",
        "--agent", "both",
        "--url", "https://suite-cli.example.test",
        "--key-env", "TEST_SUITE_KEY",
        "--clear-proxy",
        "--json",
        "--root", root,
      ]);
      expect(rc).toBe(0);
      const res = JSON.parse(out.join("\n")) as { ok: boolean; created: Array<{ agent: string; template: string; profileId: string }> };
      expect(res.ok).toBe(true);
      expect(res.created).toHaveLength(2);
      expect(res.created.map((c) => c.agent)).toEqual(["claude", "codex"]);

      // 确认落盘模板不含明文 key
      const paths = resolveSwitchPaths({ installRoot: root });
      expect(readFileSync(join(paths.templatesDir, "claude", "demo-suite.json"), "utf8")).not.toContain("sk-cli-suite-key-9999");
      expect(readFileSync(join(paths.templatesDir, "codex", "demo-suite.catalog.json"), "utf8")).not.toContain("sk-cli-suite-key-9999");
    } finally {
      console.log = origLog;
      if (prevEnvKey === undefined) delete process.env.TEST_SUITE_KEY;
      else process.env.TEST_SUITE_KEY = prevEnvKey;
    }
  });

  test("loads a single 3-line .cfg file across Claude, Codex, and Agy with per-agent isolation and auto-pairs templates/", () => {
    const root = makeTmp();
    const workDir = join(root, "ws");
    mkdirSync(workDir, { recursive: true });
    const paths = resolveSwitchPaths({ installRoot: root });
    const store = new SwitchStore(paths);
    const secrets = new MemorySecretStore();

    // 1. 仅放一个 3 行 .cfg 文件到 data/switch/profiles/（无需写任何 JSON）
    writeFileSync(
      join(paths.cfgProfilesDir, "shared-relay.cfg"),
      [
        "url = https://shared.example.test",
        "key = sk-shared-cfg-5555",
        "model = shared-main",
        "sub_model = shared-fast",
      ].join("\n"),
    );

    // 同一份 .cfg 被 Claude、Codex、Agy 分别用各自隔离引擎加载
    const claudePlan = buildLaunchPlan({ store, secrets, profileId: "cfg-claude-shared-relay", cwd: workDir });
    const ccJson = JSON.parse(readFileSync(claudePlan.overrides.settingsPath!, "utf8")) as { env: Record<string, string> };
    expect(ccJson.env.ANTHROPIC_BASE_URL).toBe("https://shared.example.test");
    expect(ccJson.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-shared-cfg-5555");
    expect(ccJson.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("shared-fast");
    expect(claudePlan.overrides.clearProxyEnv).toBe(true);

    const codexPlan = buildLaunchPlan({ store, secrets, profileId: "cfg-codex-shared-relay", cwd: workDir });
    const codexCfg = JSON.parse(readFileSync(codexPlan.overrides.settingsPath!, "utf8")) as Record<string, any>;
    expect(codexCfg.custom_provider.base_url).toBe("https://shared.example.test/v1");
    expect(codexCfg.model).toBe("shared-main");
    expect(codexCfg.default_subagent_model).toBe("shared-fast");
    expect(codexCfg.custom_provider.request_max_retries).toBe(4);
    expect(JSON.stringify(codexCfg)).not.toContain("sk-shared-cfg-5555");
    expect(readFileSync(codexPlan.overrides.envFile!, "utf8")).toContain("AGENT_SWITCH_CODEX_API_KEY=sk-shared-cfg-5555");

    const agyPlan = buildLaunchPlan({ store, secrets, profileId: "cfg-agy-shared-relay", cwd: workDir });
    const agyEnv = readFileSync(agyPlan.overrides.envFile!, "utf8");
    expect(agyEnv).toContain("GEMINI_API_KEY=sk-shared-cfg-5555");
    expect(agyEnv).toContain("GOOGLE_GEMINI_BASE_URL=https://shared.example.test");
    expect(agyPlan.overrides.model).toBe("shared-main");
    expect(agyPlan.overrides.settingsPath).toBeDefined();

    // 2. 同名模板存在时自动配对为 suite-claude-* 与 suite-codex-*（无需手工绑定 JSON）
    saveTemplateFile(paths, "claude", "shared-relay", buildClaudeSuiteTemplate({
      models: [{ model: "suite-m1", label: "suite-m1" }, { model: "suite-m2", label: "suite-m2" }],
      defaultModel: "suite-m1",
    }));
    saveTemplateFile(paths, "codex", "shared-relay", buildCodexSuiteTemplate({
      models: [{ model: "suite-c1", label: "suite-c1" }, { model: "suite-c2", label: "suite-c2" }],
      defaultModel: "suite-c1",
    }));

    store.setDefaultProfile("claude", "suite-claude-shared-relay");
    expect(store.getDefaultProfile("claude").id).toBe("suite-claude-shared-relay");

    const suiteCodexPlan = buildLaunchPlan({ store, secrets, profileId: "suite-codex-shared-relay", cwd: workDir });
    const suiteCfg = JSON.parse(readFileSync(suiteCodexPlan.overrides.settingsPath!, "utf8")) as Record<string, any>;
    expect(typeof suiteCfg.model_catalog_json).toBe("string");
    expect(suiteCfg.model).toBe("suite-c1");

    // 远端摘要与 Dock CLI 参数均不泄露明文密钥，且已配对整套模板的 .cfg 不再重复出现
    const remoteText = JSON.stringify(listRemoteProfileSummaries(store));
    expect(remoteText).toContain("suite-claude-shared-relay");
    expect(remoteText).toContain("suite-codex-shared-relay");
    expect(remoteText).toContain("cfg-agy-shared-relay");
    expect(remoteText).not.toContain("cfg-codex-shared-relay");
    expect(remoteText).not.toContain("sk-shared-cfg-5555");
    expect(buildDockOpenArgs(claudePlan).join(" ")).not.toContain("sk-shared-cfg-5555");
    expect(buildDockOpenArgs(codexPlan).join(" ")).not.toContain("sk-shared-cfg-5555");

    claudePlan.cleanup();
    codexPlan.cleanup();
    agyPlan.cleanup();
    suiteCodexPlan.cleanup();
  });
});
