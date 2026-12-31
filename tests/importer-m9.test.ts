import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncDockProfileResolver } from "../packages/switch/src/dock-bridge";
import {
  applyLegacyImport,
  formatLegacyPreview,
  previewLegacyImport,
  serializeLegacyPreview,
} from "../packages/switch/src/importer";
import { buildLaunchPlan, getCodexOfficialDomainDir } from "../packages/switch/src/isolation";
import { runCli } from "../packages/switch/src/main";
import { resolveSwitchPaths } from "../packages/switch/src/paths";
import { MemorySecretStore } from "../packages/switch/src/secrets";
import { SwitchStore } from "../packages/switch/src/store";

const tempDirs: string[] = [];

function makeTempDir(prefix = "agent-switch-imp-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function snapshotTreeDigests(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        out[full] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(rootDir);
  return out;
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

describe("M9 legacy carrox-switch 1.x read-only importer & Dock resolver sync", () => {
  test("previews and imports legacy .cfg / ini / codex auth metadata without modifying source dir or leaking keys", () => {
    const legacyRoot = makeTempDir("legacy-src-");
    const legacySrc = join(legacyRoot, "src");
    const legacyProfiles = join(legacySrc, "profiles");
    const legacyAuthCodex = join(legacyRoot, "auth", "codex");
    const ws1 = join(legacyRoot, "work-alpha");
    mkdirSync(legacyProfiles, { recursive: true });
    mkdirSync(legacyAuthCodex, { recursive: true });
    mkdirSync(ws1, { recursive: true });

    writeFileSync(join(legacySrc, "launcher.config.ini"), [
      "[general]",
      "profiles_dir = profiles",
      "",
      "[work_dirs]",
      `1 = ${ws1}`,
      "",
      "[codex]",
      "auth_dir = ..\\auth\\codex",
      "",
    ].join("\n"));

    // 两个同源同 key 的 Claude cfg（应自动合并 Provider + Account 去重）
    writeFileSync(join(legacyProfiles, "relay1_claude-sonnet.cfg"), [
      "url = https://relay1.example.test",
      "key = sk-legacy-claude-shared-1111",
      "model = claude-sonnet-4-6",
      "sub_model = claude-haiku-4-5",
    ].join("\n"));
    writeFileSync(join(legacyProfiles, "relay1_claude-opus.cfg"), [
      "url = https://relay1.example.test/",
      "key = sk-legacy-claude-shared-1111",
      "model = claude-opus-4-6",
    ].join("\n"));
    // Codex Responses cfg
    writeFileSync(join(legacyProfiles, "relay2_gpt-5.4.cfg"), [
      "url = https://relay2.example.test/v1",
      "key = sk-legacy-codex-2222",
      "model = gpt-5.4",
    ].join("\n"));
    // 不在四内核范围内的 Grok cfg（应明确跳过）
    writeFileSync(join(legacyProfiles, "relay1_grok-3.cfg"), [
      "url = https://relay1.example.test",
      "key = sk-legacy-grok-3333",
      "model = grok-3",
    ].join("\n"));
    // 旧 Codex 官方账号库文件（仅识别邮箱，严禁复制刷新令牌）
    writeFileSync(
      join(legacyAuthCodex, "auth_tester@example.test.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          id_token: makeFakeJwt({ email: "tester@example.test" }),
          access_token: makeFakeJwt({ email: "tester@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }),
          refresh_token: "rt-never-copy-me",
        },
      }),
    );

    const beforeLegacyDigests = snapshotTreeDigests(legacyRoot);

    const switchRoot = makeTempDir("switch-dst-");
    const store = new SwitchStore(resolveSwitchPaths({ installRoot: switchRoot }));
    const secrets = new MemorySecretStore();

    // 1) 预览阶段：严禁泄露明文 key
    const preview = previewLegacyImport(legacyRoot, store);
    expect(preview.workspaces).toHaveLength(1);
    expect(preview.profiles).toHaveLength(3);
    expect(preview.skipped).toHaveLength(1);
    expect(preview.skipped[0]?.fileName).toBe("relay1_grok-3.cfg");
    expect(preview.codexOfficialAccounts).toHaveLength(1);
    expect(preview.codexOfficialAccounts[0]?.email).toBe("tester@example.test");

    const previewText = JSON.stringify(serializeLegacyPreview(preview)) + "\n" + formatLegacyPreview(preview);
    expect(previewText).not.toContain("sk-legacy-claude-shared-1111");
    expect(previewText).not.toContain("sk-legacy-codex-2222");
    expect(previewText).not.toContain("rt-never-copy-me");

    // 2) 执行导入
    const applied = applyLegacyImport(preview, store, secrets, { onConflict: "skip" });
    // Providers: relay1(claude) + relay2(codex) + official(codex) = 3
    expect(applied.providersCreated).toBe(3);
    // Accounts: claude shared key (去重为1) + codex relay key (1) + codex official domain stub (1) = 3
    expect(applied.accountsCreated).toBe(3);
    expect(applied.modelsCreated).toBe(3);
    expect(applied.profilesCreated).toBe(4); // 3 cfg + 1 codex official
    expect(applied.workspacesCreated).toBe(1);
    expect(applied.codexDomainsStubbed).toBe(1);

    // 验证 JSON 配置文件中不含任何明文密钥
    const allConfigJson = [
      readFileSync(store.paths.files.providers, "utf8"),
      readFileSync(store.paths.files.accounts, "utf8"),
      readFileSync(store.paths.files.models, "utf8"),
      readFileSync(store.paths.files.profiles, "utf8"),
      readFileSync(store.paths.files.settings, "utf8"),
    ].join("\n");
    expect(allConfigJson).not.toContain("sk-legacy-claude-shared-1111");
    expect(allConfigJson).not.toContain("sk-legacy-codex-2222");
    expect(allConfigJson).not.toContain("rt-never-copy-me");

    // 验证导入的 Claude Profile 可以直接生成有效 LaunchPlan
    const claudeProf = store.loadProfiles().find((p) => p.label === "relay1_claude-sonnet")!;
    const plan = buildLaunchPlan({ store, secrets, profileId: claudeProf.id, cwd: ws1 });
    const rendered = JSON.parse(readFileSync(plan.overrides.settingsPath!, "utf8")) as { env: Record<string, string> };
    expect(rendered.env.ANTHROPIC_BASE_URL).toBe("https://relay1.example.test");
    expect(rendered.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-legacy-claude-shared-1111");
    expect(rendered.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("claude-haiku-4-5");
    plan.cleanup();

    // 验证 Codex 官方账号域绝未复制旧 auth.json
    const codexAcc = store.loadAccounts().find((a) => a.kind === "official_domain")!;
    const domDir = getCodexOfficialDomainDir(store.paths, codexAcc.domainId!);
    expect(existsSync(join(domDir, "auth.json"))).toBe(false);

    // 3) 重复预览应报告冲突；skip 模式下不重复创建
    const preview2 = previewLegacyImport(legacyRoot, store);
    expect(preview2.conflicts.length).toBeGreaterThanOrEqual(4);
    const applied2 = applyLegacyImport(preview2, store, secrets, { onConflict: "skip" });
    expect(applied2.profilesCreated).toBe(0);
    expect(applied2.workspacesCreated).toBe(0);

    // 4) 旧源目录所有文件 100% 字节未变（严格只读）
    expect(snapshotTreeDigests(legacyRoot)).toEqual(beforeLegacyDigests);
  });

  test("CLI import preview & syncDockProfileResolver preserve existing Dock config", async () => {
    const legacyRoot = makeTempDir("legacy-cli-");
    mkdirSync(join(legacyRoot, "profiles"), { recursive: true });
    writeFileSync(join(legacyRoot, "profiles", "demo_claude.cfg"), "url=https://demo.example.test\nkey=sk-cli-test-9999\nmodel=claude-sonnet\n");

    const switchRoot = makeTempDir("switch-cli-");
    const paths = resolveSwitchPaths({ installRoot: switchRoot });
    const store = new SwitchStore(paths);

    // 先写入已有 Dock config 字段，确保 syncDockProfileResolver 无损合并
    writeFileSync(join(paths.dockDataDir, "config.json"), JSON.stringify({ deviceName: "MyPC", workDirs: [switchRoot] }));
    syncDockProfileResolver(paths, { command: "C:\\Apps\\AgentSwitch\\agent-switch.exe", timeoutMs: 4000 });
    const mergedDockCfg = JSON.parse(readFileSync(join(paths.dockDataDir, "config.json"), "utf8")) as Record<string, unknown>;
    expect(mergedDockCfg.deviceName).toBe("MyPC");
    expect((mergedDockCfg.profileResolver as { command: string }).command).toBe("C:\\Apps\\AgentSwitch\\agent-switch.exe");

    const origLog = console.log;
    const out: string[] = [];
    console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
    try {
      const code = await runCli(["import", "--from", legacyRoot, "--json", "--root", switchRoot]);
      expect(code).toBe(0);
      const json = JSON.parse(out.join("\n")) as { ok: boolean; mode: string; preview: { profiles: unknown[] } };
      expect(json.ok).toBe(true);
      expect(json.mode).toBe("preview");
      expect(json.preview.profiles).toHaveLength(1);
      expect(out.join("\n")).not.toContain("sk-cli-test-9999");
      // 预览模式不应修改 SwitchStore
      expect(store.loadProfiles().length).toBe(4);
    } finally {
      console.log = origLog;
    }
  });
});
