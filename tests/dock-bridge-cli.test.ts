import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDockEnv,
  launchPlanViaDock,
  listDockSessions,
  probeDockHealth,
} from "../packages/switch/src/dock-bridge";
import { buildLaunchPlan } from "../packages/switch/src/isolation";
import { runCli } from "../packages/switch/src/main";
import { resolveSwitchPaths } from "../packages/switch/src/paths";
import { MemorySecretStore } from "../packages/switch/src/secrets";
import { SwitchStore } from "../packages/switch/src/store";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "agent-switch-bridge-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("dock-bridge & CLI", () => {
  test("buildDockEnv sets explicit CARROXDOCK_HOME and strips CLAUDEDOCK_HOME", () => {
    const prevClaudeDock = process.env.CLAUDEDOCK_HOME;
    process.env.CLAUDEDOCK_HOME = "C:\\Legacy\\ShouldBeStripped";
    try {
      const root = makeTempDir();
      const paths = resolveSwitchPaths({ installRoot: root });
      const env = buildDockEnv(paths);
      expect(env.CARROXDOCK_HOME).toBe(paths.dockDataDir);
      expect(env.CLAUDEDOCK_HOME).toBeUndefined();
    } finally {
      if (prevClaudeDock === undefined) delete process.env.CLAUDEDOCK_HOME;
      else process.env.CLAUDEDOCK_HOME = prevClaudeDock;
    }
  });

  test("communicates with Dock local HTTP server for health, sessions, and controlled /local/open overrides", async () => {
    const root = makeTempDir();
    const workDir = join(root, "ws");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(join(root, "core"), { recursive: true });
    const fakeBin = join(root, "core", process.platform === "win32" ? "cdock.exe" : "cdock");
    writeFileSync(fakeBin, "placeholder");

    const paths = resolveSwitchPaths({ installRoot: root });
    const store = new SwitchStore(paths);
    const secrets = new MemorySecretStore();

    const receivedOpens: Array<Record<string, unknown>> = [];
    const secretToken = "local-test-secret-xyz";
    const mockDock = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.headers.get("x-cd-secret") !== secretToken) {
          return new Response("forbidden", { status: 403 });
        }
        const url = new URL(req.url);
        if (url.pathname === "/local/health") {
          return Response.json({ ok: true, version: "3.1.0", pid: 4321, hub: "connected", sessions: 1 });
        }
        if (url.pathname === "/local/sessions") {
          return Response.json({
            ok: true,
            sessions: [{ sessionId: "sess-1", agent: "codex", cwd: workDir, state: "idle" }],
          });
        }
        if (url.pathname === "/local/open") {
          const body = (await req.json()) as Record<string, unknown>;
          receivedOpens.push(body);
          return Response.json({ ok: true, sessionId: "sess-opened-99" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      mkdirSync(join(paths.dockDataDir, "state"), { recursive: true });
      writeFileSync(
        join(paths.dockDataDir, "state", "local.json"),
        JSON.stringify({ port: mockDock.port, secret: secretToken }),
      );

      const health = await probeDockHealth(paths);
      expect(health.running).toBe(true);
      expect(health.version).toBe("3.1.0");
      expect(health.hub).toBe("connected");

      const sessions = await listDockSessions(paths);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.sessionId).toBe("sess-1");

      const now = new Date().toISOString();
      secrets.setSecret("sec-1", "sk-mock-bridge-secret-0001");
      store.upsertProvider({
        id: "prov-1", name: "Mock Codex", agent: "codex", kind: "custom",
        protocol: "openai_responses", baseUrl: "https://mock.example.test/v1",
        proxyMode: "direct", createdAt: now, updatedAt: now,
      });
      store.upsertAccount({
        id: "acc-1", name: "Mock Key", agent: "codex", kind: "api_key",
        secretRef: "sec-1", createdAt: now, updatedAt: now,
      });
      store.upsertModel({
        id: "mod-1", name: "GPT5", agent: "codex", modelName: "gpt-5.4",
        createdAt: now, updatedAt: now,
      });
      store.upsertProfile({
        id: "prof-1", rev: 1, label: "Codex Test", agent: "codex", mode: "managed",
        providerId: "prov-1", accountId: "acc-1", modelId: "mod-1",
        remoteEnabled: true, clearProxyEnv: true,
        createdAt: now, updatedAt: now,
      });

      const plan = buildLaunchPlan({ store, secrets, profileId: "prof-1", cwd: workDir });
      const res = await launchPlanViaDock(paths, plan);

      expect(res.ok).toBe(true);
      expect(res.mode).toBe("dock_http");
      expect(res.sessionId).toBe("sess-opened-99");
      expect(receivedOpens).toHaveLength(1);
      expect(receivedOpens[0]?.agent).toBe("codex");
      expect(receivedOpens[0]?.settingsPath).toBe(plan.overrides.settingsPath);
      expect(receivedOpens[0]?.codexHome).toBeUndefined();
      expect(receivedOpens[0]?.envFile).toBe(plan.overrides.envFile);
      expect(receivedOpens[0]?.clearProxyEnv).toBe(true);
      expect(JSON.stringify(receivedOpens[0])).not.toContain("sk-mock-bridge-secret-0001");

      plan.cleanup();
    } finally {
      mockDock.stop(true);
    }
  });

  test("CLI subcommands (list-profiles, resolve, doctor, open --dry-run) work cleanly", async () => {
    const root = makeTempDir();
    const workDir = join(root, "ws");
    mkdirSync(workDir, { recursive: true });

    const origLog = console.log;
    const lines: string[] = [];
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      expect(await runCli(["--version"])).toBe(0);
      expect(lines.pop()).toBe("2.0.0");

      lines.length = 0;
      expect(await runCli(["list-profiles", "--remote-only", "--json", "--root", root])).toBe(0);
      const listJson = JSON.parse(lines.join("\n")) as { ok: boolean; profiles: Array<{ id: string }> };
      expect(listJson.ok).toBe(true);
      // 四内核首位 native-* 均固定用于本机新登录，未保存具体账号或第三方配置时远程列表为空
      expect(listJson.profiles.map((p) => p.id)).toEqual([]);

      lines.length = 0;
      expect(await runCli(["resolve", "--profile", "native-codex", "--cwd", workDir, "--json", "--root", root])).toBe(0);
      const resolved = JSON.parse(lines.join("\n")) as { ok: boolean; agent: string; profileId: string };
      expect(resolved.ok).toBe(true);
      expect(resolved.agent).toBe("codex");
      expect(resolved.profileId).toBe("native-codex");

      lines.length = 0;
      expect(await runCli(["open", "--agent", "claude", "--cwd", workDir, "--dry-run", "--root", root])).toBe(0);
      const dry = JSON.parse(lines.join("\n")) as { ok: boolean; dryRun: boolean; agent: string };
      expect(dry.ok).toBe(true);
      expect(dry.dryRun).toBe(true);
      expect(dry.agent).toBe("claude");

      lines.length = 0;
      expect(await runCli(["doctor", "--json", "--root", root])).toBe(0);
      const doc = JSON.parse(lines.join("\n")) as { switchVersion: string; counts: { profiles: number } };
      expect(doc.switchVersion).toBe("2.0.0");
      expect(doc.counts.profiles).toBe(4);

      // P0-3: remoteEnabled=false 的仅本机 Profile 在 --remote 解析下必须被拒
      const store = new SwitchStore(resolveSwitchPaths({ installRoot: root }));
      const now = new Date().toISOString();
      store.upsertProfile({
        id: "prof-local-only", rev: 1, label: "Local Only", agent: "claude", mode: "native",
        remoteEnabled: false, clearProxyEnv: false,
        createdAt: now, updatedAt: now,
      });
      lines.length = 0;
      expect(await runCli(["resolve", "--profile=prof-local-only", `--cwd=${workDir}`, "--remote", "--json", `--root=${root}`])).toBe(1);
      const denied = JSON.parse(lines.join("\n")) as { ok: boolean; code: string };
      expect(denied.ok).toBe(false);
      expect(denied.code).toBe("REMOTE_PROFILE_DENIED");

      // P0-4: --cwd 后紧跟 --root=... 绝不可劫持 installRoot
      const hijackTarget = join(root, "hijack-dir");
      lines.length = 0;
      expect(await runCli(["resolve", "--profile", "native-claude", "--cwd", `--root=${hijackTarget}`, "--root", root, "--json"])).toBe(0);
      expect(require("node:fs").existsSync(hijackTarget)).toBe(false);
    } finally {
      console.log = origLog;
    }
  });
});
