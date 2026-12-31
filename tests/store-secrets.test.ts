import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactText } from "../packages/switch/src/log";
import { fetchProviderModels } from "../packages/switch/src/models-fetch";
import { isPathInside, resolveSwitchPaths, sanitizeSegment } from "../packages/switch/src/paths";
import { PlatformSecretStore } from "../packages/switch/src/secrets";
import { SwitchStore } from "../packages/switch/src/store";

const tempDirs: string[] = [];

function makeTempRoot(suffix = ""): string {
  const base = mkdtempSync(join(tmpdir(), "agent-switch-test-"));
  tempDirs.push(base);
  return suffix ? join(base, suffix) : base;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("paths & store", () => {
  test("supports spaces and Chinese characters in installRoot and isolates data/dock vs data/switch", () => {
    const root = makeTempRoot("Agent Switch 中文 目录");
    const paths = resolveSwitchPaths({ installRoot: root });
    const store = new SwitchStore(paths);

    expect(paths.dockDataDir).toBe(join(root, "data", "dock"));
    expect(paths.switchDataDir).toBe(join(root, "data", "switch"));
    expect(existsSync(paths.files.settings)).toBe(true);
    expect(existsSync(paths.files.profiles)).toBe(true);

    const profiles = store.loadProfiles();
    expect(profiles.map((p) => p.id).sort()).toEqual([
      "native-agy",
      "native-claude",
      "native-codex",
      "native-muse",
    ]);

    expect(() => store.deleteProfile("native-claude")).toThrow("不可删除");
    expect(sanitizeSegment("My Relay / 01")).toBe("my-relay-01");
    expect(() => sanitizeSegment("..")).toThrow();
    expect(isPathInside(paths.codexEnvDir, join(paths.codexEnvDir, "official-a"))).toBe(true);
    expect(isPathInside(paths.codexEnvDir, join(paths.codexEnvDir, "..", "escape"))).toBe(false);
  });

  test("increments profile rev on update and falls back to native when default custom profile is deleted", () => {
    const root = makeTempRoot();
    const store = new SwitchStore(resolveSwitchPaths({ installRoot: root }));
    const now = new Date().toISOString();

    const created = store.upsertProfile({
      id: "prof-custom-1",
      rev: 1,
      label: "Custom Claude",
      agent: "claude",
      mode: "managed",
      remoteEnabled: true,
      clearProxyEnv: false,
      createdAt: now,
      updatedAt: now,
    });
    expect(created.rev).toBe(1);

    const updated = store.upsertProfile({ ...created, label: "Custom Claude v2" });
    expect(updated.rev).toBe(2);

    store.setDefaultProfile("claude", created.id);
    expect(store.getDefaultProfile("claude").id).toBe(created.id);

    expect(store.deleteProfile(created.id)).toBe(true);
    expect(store.getDefaultProfile("claude").id).toBe("native-claude");
  });
});

describe("platform secret store (real Windows DPAPI round-trip)", () => {
  test("encrypts secret on disk without plaintext and decrypts accurately", () => {
    const root = makeTempRoot();
    const paths = resolveSwitchPaths({ installRoot: root });
    const store = new SwitchStore(paths);
    const secrets = new PlatformSecretStore(store.paths.credentialsDir);

    const sampleKey = "sk-synthetic-dpapi-roundtrip-9876543210";
    secrets.setSecret("sec-demo-01", sampleKey);
    expect(secrets.hasSecret("sec-demo-01")).toBe(true);
    expect(secrets.listRefs()).toContain("sec-demo-01");

    if (process.platform === "win32") {
      expect(secrets.backend).toBe("windows_dpapi");
      const rawFile = readFileSync(join(paths.credentialsDir, "sec-demo-01.dpapi"), "utf8");
      expect(rawFile.startsWith("dpapi-v1:")).toBe(true);
      expect(rawFile).not.toContain(sampleKey);
    }

    expect(secrets.getSecret("sec-demo-01")).toBe(sampleKey);
    expect(secrets.deleteSecret("sec-demo-01")).toBe(true);
    expect(secrets.getSecret("sec-demo-01")).toBeNull();
  });

  test("redacts tokens and API keys in logs", () => {
    const raw = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig api_key=sk-testsecret999999';
    const safe = redactText(raw);
    expect(safe).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(safe).not.toContain("sk-testsecret999999");
    expect(safe).toContain("[REDACTED]");
  });
});

describe("on-demand model fetcher", () => {
  test("fetches /v1/models and falls back to /models", async () => {
    const srvV1 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") {
          return Response.json({
            data: [{ id: "model-b" }, { id: "model-a" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const srvFallback = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/models") {
          return Response.json({
            models: [{ name: "fallback-model-1" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const r1 = await fetchProviderModels({
        baseUrl: `http://127.0.0.1:${srvV1.port}`,
        apiKey: "sk-mock-fetch-1234",
        timeoutMs: 2000,
      });
      expect(r1.ok).toBe(true);
      expect(r1.models).toEqual(["model-a", "model-b"]);
      expect(r1.viaProxy).toBe(false);

      const r2 = await fetchProviderModels({
        baseUrl: `http://127.0.0.1:${srvFallback.port}`,
        timeoutMs: 2000,
      });
      expect(r2.ok).toBe(true);
      expect(r2.models).toEqual(["fallback-model-1"]);
    } finally {
      srvV1.stop(true);
      srvFallback.stop(true);
    }
  });
});
