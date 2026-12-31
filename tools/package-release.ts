import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_COMPAT_RANGE, DEFAULT_SHELL_REPO, SWITCH_VERSION } from "../packages/switch/src/version";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(here, "..");
const projectRoot = resolve(srcRoot, "..");

function getFlag(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const outRoot = resolve(getFlag("out") ?? join(projectRoot, "release", `v${SWITCH_VERSION}`));
const coreSourceDir = getFlag("core-dir") ? resolve(getFlag("core-dir")!) : undefined;
const shellExe = resolve(getFlag("exe") ?? join(srcRoot, "dist", "agent-switch.exe"));

// 1. 前置脱敏审计门禁
const auditProc = Bun.spawnSync([process.execPath, "run", join(srcRoot, "tools", "audit.ts")], {
  cwd: srcRoot,
  stdout: "inherit",
  stderr: "inherit",
});
if (auditProc.exitCode !== 0) {
  console.error("[release] Aborted due to audit failure.");
  process.exit(1);
}

// 2. 若未编译则先编译
if (!existsSync(shellExe)) {
  const buildProc = Bun.spawnSync([process.execPath, "run", join(srcRoot, "tools", "build.ts"), "--outfile", shellExe], {
    cwd: srcRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (buildProc.exitCode !== 0) process.exit(buildProc.exitCode || 1);
}

// START_BAT 为纯 ASCII + CRLF；STOP_BAT 为 UTF-8（配合 chcp 65001）+ CRLF
const START_BAT = [
  "@echo off",
  "setlocal",
  "chcp 65001 >nul",
  'set "ROOT=%~dp0"',
  'if "%ROOT:~-1%"=="\\" set "ROOT=%ROOT:~0,-1%"',
  'set "AGENT_SWITCH_HOME=%ROOT%"',
  '"%ROOT%\\agent-switch.exe" %*',
  "endlocal",
  "",
].join("\r\n");

const STOP_BAT = [
  "@echo off",
  "setlocal",
  "chcp 65001 >nul",
  'set "ROOT=%~dp0"',
  'if "%ROOT:~-1%"=="\\" set "ROOT=%ROOT:~0,-1%"',
  'set "CARROXDOCK_HOME=%ROOT%\\data\\dock"',
  'set "CLAUDEDOCK_HOME="',
  'if not exist "%ROOT%\\core\\cdock.exe" (',
  '  powershell -NoLogo -NoProfile -NonInteractive -Command "Write-Host \'[!] 未找到 core\\cdock.exe，无需停止。\' -ForegroundColor Yellow"',
  "  goto :done",
  ")",
  '"%ROOT%\\core\\cdock.exe" daemon stop',
  "if errorlevel 1 (",
  '  powershell -NoLogo -NoProfile -NonInteractive -Command "Write-Host \'[X] 停止守护进程 失败，请检查日志。\' -ForegroundColor Red"',
  ") else (",
  '  powershell -NoLogo -NoProfile -NonInteractive -Command "Write-Host \'[OK] 停止守护进程 成功\' -ForegroundColor Green"',
  ")",
  ":done",
  "echo.",
  "echo 3 秒后自动关闭（按任意键立即关闭）...",
  "timeout /t 3 >nul 2>&1",
  "endlocal",
  "",
].join("\r\n");

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function zipDir(sourceDir: string, zipFile: string): void {
  if (existsSync(zipFile)) rmSync(zipFile, { force: true });
  if (process.platform === "win32") {
    const ps = `$ProgressPreference = 'SilentlyContinue'; Compress-Archive -Path '${sourceDir.replace(/'/g, "''")}\\*' -DestinationPath '${zipFile.replace(/'/g, "''")}' -Force`;
    const p = Bun.spawnSync(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ps], {
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    if (p.exitCode !== 0) {
      const err = new TextDecoder().decode(p.stderr).trim();
      throw new Error(`Compress-Archive failed for ${zipFile}: ${err}`);
    }
  } else {
    const p = Bun.spawnSync(["zip", "-r", zipFile, "."], { cwd: sourceDir, stdout: "inherit", stderr: "inherit" });
    if (p.exitCode !== 0) throw new Error(`zip failed for ${zipFile}`);
  }
}

mkdirSync(outRoot, { recursive: true });

// A) 仅壳更新包（shell-only，用于双轨更新，绝对不包含 data/ 与 core/）
const shellStage = join(outRoot, "_stage_shell");
if (existsSync(shellStage)) rmSync(shellStage, { recursive: true, force: true });
mkdirSync(join(shellStage, "docs"), { recursive: true });
copyFileSync(shellExe, join(shellStage, "agent-switch.exe"));
writeFileSync(join(shellStage, "start.bat"), START_BAT, "ascii");
writeFileSync(join(shellStage, "stop.bat"), STOP_BAT, "utf8");
for (const doc of ["README.md", "README.zh-CN.md", "LICENSE", "SECURITY.md", "CHANGELOG.md"]) {
  copyFileSync(join(srcRoot, doc), join(shellStage, doc));
}
for (const sub of ["INSTALL.md", "CONFIG.md", "DOCK_INTEGRATION.md"]) {
  copyFileSync(join(srcRoot, "docs", sub), join(shellStage, "docs", sub));
}

const shellZipName = `agent-switch-shell-v${SWITCH_VERSION}-win-x64.zip`;
const shellZipPath = join(outRoot, shellZipName);
zipDir(shellStage, shellZipPath);

// B) 若提供 --core-dir，则同步打包开箱即用完整包（含 core/，依然绝不含私有 data/）
let bundleZipName: string | undefined;
let bundleZipPath: string | undefined;
if (coreSourceDir && existsSync(coreSourceDir)) {
  const bundleStage = join(outRoot, "_stage_bundle");
  if (existsSync(bundleStage)) rmSync(bundleStage, { recursive: true, force: true });
  mkdirSync(join(bundleStage, "core"), { recursive: true });
  mkdirSync(join(bundleStage, "docs"), { recursive: true });
  mkdirSync(join(bundleStage, "updates"), { recursive: true });

  copyFileSync(shellExe, join(bundleStage, "agent-switch.exe"));
  writeFileSync(join(bundleStage, "start.bat"), START_BAT, "ascii");
  writeFileSync(join(bundleStage, "stop.bat"), STOP_BAT, "utf8");
  for (const doc of ["README.md", "README.zh-CN.md", "LICENSE", "SECURITY.md", "CHANGELOG.md"]) {
    copyFileSync(join(srcRoot, doc), join(bundleStage, doc));
  }
  for (const sub of ["INSTALL.md", "CONFIG.md", "DOCK_INTEGRATION.md"]) {
    copyFileSync(join(srcRoot, "docs", sub), join(bundleStage, "docs", sub));
  }

  for (const coreFile of ["cdock.exe", "conpty.dll", "OpenConsole.exe", "THIRD_PARTY_NOTICES.txt"]) {
    const src = join(coreSourceDir, coreFile);
    if (existsSync(src)) copyFileSync(src, join(bundleStage, "core", coreFile));
  }

  bundleZipName = `agent-switch-v${SWITCH_VERSION}-win-x64.zip`;
  bundleZipPath = join(outRoot, bundleZipName);
  zipDir(bundleStage, bundleZipPath);
  rmSync(bundleStage, { recursive: true, force: true });
}

rmSync(shellStage, { recursive: true, force: true });

const shellHash = sha256(shellZipPath);
const shellSize = statSync(shellZipPath).size;

const manifest = {
  version: SWITCH_VERSION,
  coreCompatRange: CORE_COMPAT_RANGE,
  publishedAt: new Date().toISOString(),
  assets: {
    "shell-win-x64": {
      url: `https://github.com/${DEFAULT_SHELL_REPO}/releases/download/v${SWITCH_VERSION}/${shellZipName}`,
      sha256: shellHash,
      size: shellSize,
    },
    ...(bundleZipName && bundleZipPath
      ? {
          "bundle-win-x64": {
            url: `https://github.com/${DEFAULT_SHELL_REPO}/releases/download/v${SWITCH_VERSION}/${bundleZipName}`,
            sha256: sha256(bundleZipPath),
            size: statSync(bundleZipPath).size,
          },
        }
      : {}),
  },
};

writeFileSync(join(outRoot, "latest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
const checksumLines = [`${shellHash}  ${shellZipName}`];
if (bundleZipName && bundleZipPath) {
  checksumLines.push(`${sha256(bundleZipPath)}  ${bundleZipName}`);
}
writeFileSync(join(outRoot, "SHA256SUMS.txt"), checksumLines.join("\n") + "\n", "utf8");

console.log(`[release] Artifacts written to ${outRoot}`);
console.log(`  - ${shellZipName} (${(shellSize / 1048576).toFixed(2)} MiB)`);
if (bundleZipName && bundleZipPath) {
  console.log(`  - ${bundleZipName} (${(statSync(bundleZipPath).size / 1048576).toFixed(2)} MiB)`);
}
console.log(`  - latest.json & SHA256SUMS.txt`);
