import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSwitchPaths } from "../packages/switch/src/paths";
import { SwitchStore } from "../packages/switch/src/store";
import {
  applyMirrorUrl,
  applyStagedUpdate,
  checkTrackUpdate,
  downloadAndApplyTrackUpdate,
  extractZipSafely,
  hubAssetUrlFromGitHub,
  isAllowedUpdateRelPath,
  resolveManifestAsset,
  satisfiesSemverRange,
  sha256Buffer,
} from "../packages/switch/src/updater";

const tempDirs: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), "agent-switch-upd-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("M10 dual-track updater: semver, data/ protection, SHA-256 & fault-injection rollback", () => {
  test("satisfiesSemverRange accurately enforces compatibility bounds", () => {
    expect(satisfiesSemverRange("3.1.0", ">=3.1.0 <4.0.0")).toBe(true);
    expect(satisfiesSemverRange("3.9.4", ">=3.1.0 <4.0.0")).toBe(true);
    expect(satisfiesSemverRange("3.0.9", ">=3.1.0 <4.0.0")).toBe(false);
    expect(satisfiesSemverRange("4.0.0", ">=3.1.0 <4.0.0")).toBe(false);
    expect(satisfiesSemverRange("2.1.0", "^2.0.0")).toBe(true);
    expect(satisfiesSemverRange("3.0.0", "^2.0.0")).toBe(false);
    expect(satisfiesSemverRange("2.0.5", "~2.0.0")).toBe(true);
    expect(satisfiesSemverRange("2.1.0", "~2.0.0")).toBe(false);
  });

  test("strictly forbids any update write into data/, updates/, traversal, or cross-track paths", () => {
    expect(isAllowedUpdateRelPath("shell", "agent-switch.exe").allowed).toBe(true);
    expect(isAllowedUpdateRelPath("shell", "start.bat").allowed).toBe(true);
    expect(isAllowedUpdateRelPath("shell", "CHANGELOG.md").allowed).toBe(true);
    expect(isAllowedUpdateRelPath("shell", "SECURITY.md").allowed).toBe(true);
    expect(isAllowedUpdateRelPath("shell", "docs/INSTALL.md").allowed).toBe(true);
    expect(isAllowedUpdateRelPath("shell", "data/switch/settings.json").allowed).toBe(false);
    expect(isAllowedUpdateRelPath("shell", "DATA/dock/config.json").allowed).toBe(false);
    expect(isAllowedUpdateRelPath("shell", "core/cdock.exe").allowed).toBe(false);
    expect(isAllowedUpdateRelPath("shell", "../escape.exe").allowed).toBe(false);
    expect(isAllowedUpdateRelPath("shell", "core\\..\\data\\switch\\settings.json").allowed).toBe(false);
    expect(isAllowedUpdateRelPath("shell", "updates/tmp.bin").allowed).toBe(false);

    expect(isAllowedUpdateRelPath("core", "core/cdock.exe").allowed).toBe(true);
    expect(isAllowedUpdateRelPath("core", "core/conpty.dll").allowed).toBe(true);
    expect(isAllowedUpdateRelPath("core", "agent-switch.exe").allowed).toBe(false);
    expect(isAllowedUpdateRelPath("core", "data/dock/config.json").allowed).toBe(false);

    expect(applyMirrorUrl("https://github.com/carroxaitech/agent-switch/releases/latest/download/latest.json", "https://mirror.example.test"))
      .toBe("https://mirror.example.test/https://github.com/carroxaitech/agent-switch/releases/latest/download/latest.json");
  });

  test("rejects incompatible core versions and SHA-256 mismatches before touching live files", async () => {
    const root = makeTmp();
    const paths = resolveSwitchPaths({ installRoot: root });
    new SwitchStore(paths);

    const payloadBytes = new TextEncoder().encode("corrupted-zip-bytes");
    const realHash = sha256Buffer(payloadBytes);
    const badHash = "0".repeat(64);

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const origin = url.origin;
        if (url.pathname === "/core-incompat.json") {
          return Response.json({
            version: "4.0.0",
            assets: { "core-win-x64": { url: `${origin}/pkg.zip`, sha256: realHash } },
          });
        }
        if (url.pathname === "/shell-bad-hash.json") {
          return Response.json({
            version: "2.1.0",
            coreCompatRange: ">=3.1.0 <4.0.0",
            assets: { "shell-win-x64": { url: `${origin}/pkg.zip`, sha256: badHash } },
          });
        }
        if (url.pathname === "/pkg.zip") {
          return new Response(payloadBytes);
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const incompat = await checkTrackUpdate({
        paths,
        track: "core",
        manifestUrl: `http://127.0.0.1:${srv.port}/core-incompat.json`,
        currentVersionOverride: "3.1.0",
        assetKeyOverride: "core-win-x64",
      });
      expect(incompat.updateAvailable).toBe(true);
      expect(incompat.compatible).toBe(false);
      expect(incompat.reason).toContain("不满足");

      const checkShell = await checkTrackUpdate({
        paths,
        track: "shell",
        manifestUrl: `http://127.0.0.1:${srv.port}/shell-bad-hash.json`,
        currentVersionOverride: "2.0.0",
        coreVersionOverride: "3.1.0",
        assetKeyOverride: "shell-win-x64",
      });
      expect(checkShell.compatible).toBe(true);
      expect(checkShell.updateAvailable).toBe(true);

      const applied = await downloadAndApplyTrackUpdate({ paths, check: checkShell });
      expect(applied.ok).toBe(false);
      expect(applied.error).toContain("SHA-256");
    } finally {
      srv.stop(true);
    }
  });

  test("rejects staged package attempting to write data/ and rolls back cleanly on mid-apply or post-verify failure", async () => {
    const root = makeTmp();
    const paths = resolveSwitchPaths({ installRoot: root });
    new SwitchStore(paths);

    // 现有运行文件与受保护 data/ 文件
    mkdirSync(paths.coreDir, { recursive: true });
    writeFileSync(join(paths.coreDir, "cdock.exe"), "CORE_V310");
    writeFileSync(join(paths.coreDir, "conpty.dll"), "DLL_V310");
    const userSettingsBefore = readFileSync(paths.files.settings, "utf8");

    // 1) 包含 data/ 写入企图的恶意暂存包必须整包拒收
    const maliciousStage = makeTmp();
    mkdirSync(join(maliciousStage, "core"), { recursive: true });
    mkdirSync(join(maliciousStage, "data", "switch"), { recursive: true });
    writeFileSync(join(maliciousStage, "core", "cdock.exe"), "CORE_V320");
    writeFileSync(join(maliciousStage, "data", "switch", "settings.json"), '{"hijacked":true}');

    const malRes = await applyStagedUpdate({
      paths,
      track: "core",
      fromVersion: "3.1.0",
      toVersion: "3.2.0",
      stagedDir: maliciousStage,
    });
    expect(malRes.ok).toBe(false);
    expect(malRes.error).toContain("data");
    expect(readFileSync(join(paths.coreDir, "cdock.exe"), "utf8")).toBe("CORE_V310");
    expect(readFileSync(paths.files.settings, "utf8")).toBe(userSettingsBefore);

    // 2) 中途替换故障注入：替换完第一个文件后抛错，必须自动完整回滚并清理新增文件
    const goodStage = makeTmp();
    mkdirSync(join(goodStage, "core"), { recursive: true });
    writeFileSync(join(goodStage, "core", "cdock.exe"), "CORE_V320");
    writeFileSync(join(goodStage, "core", "conpty.dll"), "DLL_V320");
    writeFileSync(join(goodStage, "core", "new-helper.txt"), "NEW_FILE");

    const failMid = await applyStagedUpdate({
      paths,
      track: "core",
      fromVersion: "3.1.0",
      toVersion: "3.2.0",
      stagedDir: goodStage,
      onBeforeReplace(rel) {
        if (rel === "core/conpty.dll") throw new Error("Simulated disk write fault");
      },
    });
    expect(failMid.ok).toBe(false);
    expect(failMid.rolledBack).toBe(true);
    expect(readFileSync(join(paths.coreDir, "cdock.exe"), "utf8")).toBe("CORE_V310");
    expect(readFileSync(join(paths.coreDir, "conpty.dll"), "utf8")).toBe("DLL_V310");
    expect(existsSync(join(paths.coreDir, "new-helper.txt"))).toBe(false);

    // 3) 替换后自检失败：同样完整回滚
    const failVerify = await applyStagedUpdate({
      paths,
      track: "core",
      fromVersion: "3.1.0",
      toVersion: "3.2.0",
      stagedDir: goodStage,
      verifyAfterApply: () => false,
    });
    expect(failVerify.ok).toBe(false);
    expect(failVerify.rolledBack).toBe(true);
    expect(readFileSync(join(paths.coreDir, "cdock.exe"), "utf8")).toBe("CORE_V310");
    expect(readFileSync(join(paths.coreDir, "conpty.dll"), "utf8")).toBe("DLL_V310");
    expect(existsSync(join(paths.coreDir, "new-helper.txt"))).toBe(false);

    // 4) 正常升级成功且 data/ 丝毫未动
    const okRes = await applyStagedUpdate({
      paths,
      track: "core",
      fromVersion: "3.1.0",
      toVersion: "3.2.0",
      stagedDir: goodStage,
      verifyAfterApply: () => true,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.rolledBack).toBe(false);
    expect(readFileSync(join(paths.coreDir, "cdock.exe"), "utf8")).toBe("CORE_V320");
    expect(readFileSync(join(paths.coreDir, "conpty.dll"), "utf8")).toBe("DLL_V320");
    expect(readFileSync(join(paths.coreDir, "new-helper.txt"), "utf8")).toBe("NEW_FILE");
    expect(readFileSync(paths.files.settings, "utf8")).toBe(userSettingsBefore);
  });

  test("extractZipSafely blocks Zip-Slip traversal and Unix symlinks before writing any byte", () => {
    // 构造一个最小 Store-mode ZIP 工具，用于精确注入恶意条目测试
    function makeStoredZip(entries: Array<{ name: string; content: string; unixSymlink?: boolean }>): Uint8Array {
      const enc = new TextEncoder();
      const localParts: Uint8Array[] = [];
      const cdParts: Uint8Array[] = [];
      let offset = 0;

      for (const e of entries) {
        const nameBytes = enc.encode(e.name);
        const dataBytes = enc.encode(e.content);
        const lh = new Uint8Array(30 + nameBytes.length + dataBytes.length);
        const lv = new DataView(lh.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(8, 0, true); // store
        lv.setUint32(18, dataBytes.length, true);
        lv.setUint32(22, dataBytes.length, true);
        lv.setUint16(26, nameBytes.length, true);
        lh.set(nameBytes, 30);
        lh.set(dataBytes, 30 + nameBytes.length);
        localParts.push(lh);

        const cd = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, e.unixSymlink ? (3 << 8) | 20 : 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(10, 0, true);
        cv.setUint32(20, dataBytes.length, true);
        cv.setUint32(24, dataBytes.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint32(38, e.unixSymlink ? (0o120777 << 16) : 0, true);
        cv.setUint32(42, offset, true);
        cd.set(nameBytes, 46);
        cdParts.push(cd);

        offset += lh.length;
      }

      const cdSize = cdParts.reduce((s, b) => s + b.length, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, entries.length, true);
      ev.setUint16(10, entries.length, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, offset, true);

      const total = offset + cdSize + 22;
      const out = new Uint8Array(total);
      let p = 0;
      for (const b of [...localParts, ...cdParts, eocd]) {
        out.set(b, p);
        p += b.length;
      }
      return out;
    }

    const dst = makeTmp();
    const zipSlip = makeStoredZip([
      { name: "README.md", content: "ok" },
      { name: "../../data/switch/settings.json", content: "pwned" },
    ]);
    expect(() => extractZipSafely(zipSlip, dst, "shell")).toThrow(/穿越|非法/);
    expect(existsSync(join(dst, "README.md"))).toBe(false);

    const zipSymlink = makeStoredZip([
      { name: "docs/link.md", content: "../../data", unixSymlink: true },
    ]);
    expect(() => extractZipSafely(zipSymlink, dst, "shell")).toThrow(/符号链接/);

    const goodZip = makeStoredZip([
      { name: "README.md", content: "hello" },
      { name: "CHANGELOG.md", content: "changes" },
      { name: "SECURITY.md", content: "sec" },
    ]);
    const extracted = extractZipSafely(goodZip, dst, "shell");
    expect(extracted).toEqual(["README.md", "CHANGELOG.md", "SECURITY.md"]);
    expect(readFileSync(join(dst, "CHANGELOG.md"), "utf8")).toBe("changes");

    // 兼容 Agent Remote Dock 原生 latest.json 的 assets.core 与 Hub 中转 URL 映射
    const dockManifest = {
      version: "3.2.0",
      assets: {
        core: {
          url: "https://github.com/carroxaitech/agent-remote-dock/releases/download/v3.2.0/agent-remote-dock-core-v3.2.0-win-x64.zip",
          sha256: "a".repeat(64),
        },
      },
    };
    const resolved = resolveManifestAsset(dockManifest, "core", undefined, "win32", "x64");
    expect(resolved?.key).toBe("core");
    expect(hubAssetUrlFromGitHub("https://hub.example.test", resolved!.asset.url))
      .toBe("https://hub.example.test/updates/carroxaitech/agent-remote-dock/download/v3.2.0/agent-remote-dock-core-v3.2.0-win-x64.zip");
  });
});
