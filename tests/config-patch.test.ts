import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgyCustomSettings,
  buildCodexCustomOverrides,
  buildCodexOfficialOverrides,
  formatCodexCliOverrideArgs,
  normalizeAgyBaseUrl,
} from "../packages/switch/src/config-patch";
import { buildLocalDirectCommand } from "../packages/switch/src/dock-bridge";
import { buildLaunchPlan } from "../packages/switch/src/isolation";
import { resolveSwitchPaths } from "../packages/switch/src/paths";
import { MemorySecretStore } from "../packages/switch/src/secrets";
import { SwitchStore } from "../packages/switch/src/store";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "agent-switch-patch-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Session-only model/provider overrides (no fake home, zero residue)", () => {
  test("Codex session overrides build clean official & custom -c CLI args without touching config.toml", () => {
    const off = buildCodexOfficialOverrides({ modelName: "gpt-5.4", reasoningEffort: "high" });
    expect(off).toEqual({
      model_provider: "openai",
      cli_auth_credentials_store: "file",
      model: "gpt-5.4",
      model_reasoning_effort: "high",
    });
    const offArgs = formatCodexCliOverrideArgs(off);
    expect(offArgs).toContain('model_provider="openai"');
    expect(offArgs).toContain('cli_auth_credentials_store="file"');
    expect(offArgs).toContain('model="gpt-5.4"');

    const cust = buildCodexCustomOverrides({
      name: "New Relay",
      baseUrl: "https://new-relay.example.test/v1/",
      envKeyName: "AGENT_SWITCH_CODEX_API_KEY",
      modelName: "new-custom-model",
      subModelName: "new-fast-model",
      reasoningEffort: "medium",
    });
    expect(cust.model_provider).toBe("custom");
    expect(cust.custom_provider?.base_url).toBe("https://new-relay.example.test/v1");
    expect(cust.custom_provider?.requires_openai_auth).toBe(false);

    const custArgs = formatCodexCliOverrideArgs(cust);
    expect(custArgs).toContain('model_provider="custom"');
    expect(custArgs).toContain('model_providers.custom.base_url="https://new-relay.example.test/v1"');
    expect(custArgs).toContain('agents.default_subagent_model="new-fast-model"');
  });

  test("normalizeAgyBaseUrl and buildAgyCustomSettings produce session-only --settings payload", () => {
    expect(normalizeAgyBaseUrl("https://relay.example.test/v1/")).toBe("https://relay.example.test");
    expect(normalizeAgyBaseUrl("https://relay.example.test/v1beta")).toBe("https://relay.example.test");
    expect(normalizeAgyBaseUrl("https://relay.example.test/api/")).toBe("https://relay.example.test/api");

    const settings = buildAgyCustomSettings("gemini-4-argon");
    expect(settings).toEqual({
      modelProvider: "gemini",
      model: "gemini-4-argon",
      customModelsConfig: {
        customModels: {
          "gemini-4-argon": { modelName: "gemini-4-argon" },
        },
      },
    });
  });

  test("buildLaunchPlan for third-party agy uses native home + session-only --settings (no fake USERPROFILE/HOME)", () => {
    const root = makeTempDir();
    const workDir = join(root, "ws");
    mkdirSync(workDir, { recursive: true });
    const paths = resolveSwitchPaths({ installRoot: root });
    const store = new SwitchStore(paths);
    const secrets = new MemorySecretStore();

    writeFileSync(
      join(paths.cfgProfilesDir, "gemini-relay.cfg"),
      [
        "url = https://gemini-relay.example.test/v1beta/",
        "key = sk-mock-agy-key-9999",
        "model = gemini-4-argon",
      ].join("\n"),
      "utf8",
    );

    const plan = buildLaunchPlan({
      store,
      secrets,
      profileId: "cfg-agy-gemini-relay",
      cwd: workDir,
    });

    expect(plan.overrides.settingsPath).toBeDefined();
    expect(existsSync(plan.overrides.settingsPath!)).toBe(true);
    const settings = JSON.parse(readFileSync(plan.overrides.settingsPath!, "utf8")) as Record<string, unknown>;
    expect(settings.modelProvider).toBe("gemini");
    expect(settings.model).toBe("gemini-4-argon");
    expect(settings.customModelsConfig).toEqual({
      customModels: {
        "gemini-4-argon": { modelName: "gemini-4-argon" },
      },
    });

    expect(plan.overrides.clearAuthEnv).toBe(true);
    expect(plan.overrides.clearProxyEnv).toBe(true);
    expect(plan.overrides.model).toBe("gemini-4-argon");
    const envText = readFileSync(plan.overrides.envFile!, "utf8");
    expect(envText).toContain("GEMINI_API_KEY=sk-mock-agy-key-9999");
    expect(envText).toContain("GOOGLE_GEMINI_BASE_URL=https://gemini-relay.example.test");
    expect(envText).toContain("GOOGLE_GENAI_USE_VERTEXAI=false");
    // 绝不覆写 USERPROFILE / HOME，原生历史会话完全共享
    expect(envText).not.toContain("USERPROFILE=");
    expect(envText).not.toContain("HOME=");

    const direct = buildLocalDirectCommand(plan);
    expect(direct.args).toContain("--no-server");
    expect(direct.args).toContain("--settings");
    expect(direct.args).toContain(plan.overrides.settingsPath!);

    plan.cleanup();
    expect(existsSync(plan.overrides.settingsPath!)).toBe(false);
    expect(existsSync(plan.overrides.envFile!)).toBe(false);
  });
});
