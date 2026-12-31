import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readDockVersion, syncDockProfileResolver } from "./dock-bridge";
import { formatDoctorReport, runDoctor } from "./doctor";
import { applyLegacyImport, formatLegacyPreview, previewLegacyImport, serializeLegacyPreview } from "./importer";
import {
  applyLaunchAccountInjection,
  buildLaunchPlan,
  cleanupStaleEphemeralFiles,
  IsolationError,
  listEffectiveProfiles,
  listRemoteProfileSummaries,
} from "./isolation";
import { executeLaunch } from "./launcher";
import { maskSecretHint } from "./log";
import { resolveSwitchPaths, sanitizeSegment } from "./paths";
import { AgentKindSchema, type AgentKind } from "./schema";
import { PlatformSecretStore } from "./secrets";
import { SwitchStore } from "./store";
import {
  convertClaudeTemplateToCodexTemplate,
  sanitizeClaudeTemplateJson,
  saveTemplateFile,
} from "./templates";
import { runMainMenu } from "./ui/menu";
import { initWindowsConsole } from "./ui/terminal";
import { checkTrackUpdate, downloadAndApplyTrackUpdate, type UpdateTrack } from "./updater";
import { SWITCH_VERSION } from "./version";

const BOOLEAN_FLAGS = new Set([
  "json",
  "continue",
  "local",
  "remote-only",
  "remote",
  "dry-run",
  "apply",
  "overwrite",
  "check",
  "core",
  "shell",
  "clear-proxy",
  "set-default",
]);

const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function parseCliArgs(argv: string[]): {
  command: string;
  args: string[];
  flags: Record<string, string | boolean>;
} {
  const [command = "", ...rest] = argv;
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < rest.length) {
          // 值型选项强制消费下一 token，杜绝将 "--root=..." 伪装为 cwd 值注入新选项
          flags[key] = rest[++i]!;
        } else {
          flags[key] = "";
        }
      }
    } else {
      args.push(token);
    }
  }
  return { command, args, flags };
}

export function helpText(): string {
  return [
    `Agent Switch ${SWITCH_VERSION} — 多 Agent 个人工作台与快速启动壳`,
    "",
    "Usage: agent-switch [command] [options]",
    "",
    "Commands:",
    "  menu            进入交互式快速启动主菜单（交互终端无参默认行为）",
    "  open            按指定 Profile 或 Agent 启动会话",
    "                    --profile <id> | --agent <claude|codex|agy|muse>",
    "                    --cwd <dir> [--continue] [--local] [--dry-run]",
    "  list-profiles   列出 Profile 清单 [--agent <kind>] [--remote-only] [--json]",
    "  resolve         解析单个 Profile 为受控启动参数（供 Dock 远程联调）",
    "                    --profile <id> --cwd <dir> [--continue] [--remote] [--json]",
    "  sync-dock       将本机 Agent Switch 注册为 data/dock/config.json 的 profileResolver",
    "  import-template 导入整套 /model 模板文件到 data/switch/templates/ 并可建 Profile",
    "                    --file <tpl.json> --name <suite> [--agent claude|codex|both]",
    "                    [--url <baseUrl>] [--key-env <ENV_NAME>] [--clear-proxy] [--set-default]",
    "  set-secret      通过环境变量或标准输入安全录入 DPAPI 密文（绝不写明文 JSON）",
    "                    --ref <secretRef> [--key-env <ENV_NAME>] [--account <accountId>]",
    "  import          从旧版 carrox-switch 1.x 目录只读预览或导入配置",
    "                    --from <dir> [--apply] [--overwrite] [--json]",
    "  update          检查或执行核心与壳双轨独立更新",
    "                    [--check] [--shell] [--core] [--mirror <url>] [--json]",
    "  doctor          检查路径、凭据保护、CLI 与 Dock 核心状态 [--json]",
    "  --version       显示版本",
    "",
    "Global Options:",
    "  --root <dir>      显式指定安装根目录（默认自动识别可执行文件目录）",
    "  --dock-bin <path> 显式覆盖 core/cdock.exe 路径",
  ].join("\n");
}

function parseOptionalAgent(raw: unknown): AgentKind | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = AgentKindSchema.safeParse(raw.trim().toLowerCase());
  if (!parsed.success) {
    throw new Error(`不支持的 --agent 值: ${raw}（仅支持 claude / codex / agy / muse）`);
  }
  return parsed.data;
}

export async function runCli(argv: string[]): Promise<number> {
  const { command, flags } = parseCliArgs(argv);
  const isInteractiveMenu =
    (command === "" || command === "menu") &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const winConsole = initWindowsConsole({ preferConsolas: isInteractiveMenu });
  try {
    return await runCliInner(argv, command, flags);
  } finally {
    winConsole.restore();
  }
}

async function runCliInner(
  _argv: string[],
  command: string,
  flags: Record<string, string | boolean>,
): Promise<number> {

  if (command === "--version" || command === "-v" || command === "version") {
    console.log(SWITCH_VERSION);
    return 0;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(helpText());
    return 0;
  }

  const paths = resolveSwitchPaths({
    installRoot: typeof flags.root === "string" ? flags.root : undefined,
    dockBin: typeof flags["dock-bin"] === "string" ? flags["dock-bin"] : undefined,
  });
  const store = new SwitchStore(paths);
  const secrets = new PlatformSecretStore(paths.credentialsDir);

  if (command === "" || command === "menu") {
    if (command === "" && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      console.log(helpText());
      return 0;
    }
    return runMainMenu({
      store,
      secrets,
      initialCwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
    });
  }

  if (command === "update") {
    const tracks: UpdateTrack[] =
      flags.core && !flags.shell
        ? ["core"]
        : flags.shell && !flags.core
          ? ["shell"]
          : ["shell", "core"];
    const mirrorUrl = typeof flags.mirror === "string" ? flags.mirror : undefined;
    const checks = await Promise.all(
      tracks.map((track) => checkTrackUpdate({ paths, track, mirrorUrl })),
    );
    const failedChecks = checks.filter((c) => !c.compatible);
    if (flags.check || !flags.apply) {
      if (flags.json) {
        console.log(JSON.stringify({ ok: failedChecks.length === 0, mode: "check", results: checks }, null, 2));
      } else {
        for (const c of checks) {
          const state = !c.compatible
            ? `不兼容/不可用 (${c.reason ?? "unknown"})`
            : c.updateAvailable
              ? `可更新 ${c.currentVersion ?? "未安装"} -> ${c.latestVersion}`
              : `已是最新 (${c.currentVersion ?? "-"})`;
          console.log(`[${c.track}] ${state}`);
        }
        console.log("提示：加上 --apply 参数即可执行下载与安全替换（自动备份并在失败时回滚，绝不写入 data/）。");
      }
      return failedChecks.length === 0 ? 0 : 1;
    }
    if (failedChecks.length > 0) {
      const msg = failedChecks.map((c) => `[${c.track}] ${c.reason ?? "检查失败或不兼容"}`).join("; ");
      if (flags.json) {
        console.log(JSON.stringify({ ok: false, mode: "apply", error: msg, checks }, null, 2));
      } else {
        console.error(`[X] 更新检查未通过，已中止：${msg}`);
      }
      return 1;
    }
    const applied = [];
    for (const c of checks) {
      if (!c.updateAvailable) continue;
      applied.push(
        await downloadAndApplyTrackUpdate({
          paths,
          check: c,
          verifyAfterApply: c.track === "core"
            ? () => readDockVersion(paths) !== null
            : () => existsSync(join(paths.installRoot, process.platform === "win32" ? "agent-switch.exe" : "agent-switch")),
        }),
      );
    }
    if (flags.json) {
      console.log(JSON.stringify({ ok: applied.every((a) => a.ok), results: applied }, null, 2));
    } else if (applied.length === 0) {
      console.log("当前轨道均已是最新版本，无需更新。");
    } else {
      for (const a of applied) {
        console.log(a.ok
          ? `[OK] [${a.track}] 已更新至 ${a.toVersion}（替换 ${a.updatedFiles.length} 个文件）`
          : `[X] [${a.track}] 更新失败${a.rolledBack ? "（已自动回滚）" : ""}: ${a.error}`);
      }
    }
    return applied.every((a) => a.ok) ? 0 : 1;
  }

  if (command === "doctor") {
    const report = await runDoctor(store, secrets);
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    return 0;
  }

  if (command === "import") {
    const fromDir = typeof flags.from === "string" ? flags.from.trim() : "";
    if (!fromDir) {
      console.error("Usage: agent-switch import --from <legacyDir> [--apply] [--overwrite] [--json]");
      return 2;
    }
    try {
      const preview = previewLegacyImport(fromDir, store);
      if (!flags.apply) {
        if (flags.json) {
          console.log(JSON.stringify({ ok: true, mode: "preview", preview: serializeLegacyPreview(preview) }, null, 2));
        } else {
          console.log(formatLegacyPreview(preview));
          console.log("\n提示：以上为只读预览；加上 --apply 参数即可执行导入。");
        }
        return 0;
      }
      const applied = applyLegacyImport(preview, store, secrets, {
        onConflict: flags.overwrite ? "overwrite" : "skip",
      });
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, mode: "applied", result: applied }, null, 2));
      } else {
        console.log(
          `[OK] 导入完成：Providers +${applied.providersCreated}，Accounts +${applied.accountsCreated}（DPAPI 加密），Models +${applied.modelsCreated}，Profiles +${applied.profilesCreated}（更新 ${applied.profilesUpdated}），Workspaces +${applied.workspacesCreated}，跳过 ${applied.skippedCount}。`,
        );
        for (const w of applied.warnings) console.log(`  [!] ${w}`);
      }
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (flags.json) console.log(JSON.stringify({ ok: false, message }));
      else console.error(`导入失败: ${message}`);
      return 1;
    }
  }

  if (command === "list-profiles") {
    const agent = parseOptionalAgent(flags.agent);
    if (flags["remote-only"]) {
      const summaries = listRemoteProfileSummaries(store, agent);
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, profiles: summaries }, null, 2));
      } else {
        for (const p of summaries) {
          console.log(`${p.id}\t[${p.agent}]\t${p.label}${p.isDefault ? " (default)" : ""}\t${p.summary}`);
        }
      }
      return 0;
    }
    const items = listEffectiveProfiles(store, agent);
    const profiles = items.map((i) => i.profile);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, profiles }, null, 2));
    } else {
      for (const item of items) {
        console.log(`${item.profile.id}\t[${item.profile.agent}]\t${item.source}\t${item.profile.label}`);
      }
    }
    return 0;
  }

  if (command === "set-secret") {
    const ref = typeof flags.ref === "string" ? flags.ref.trim() : "";
    const accountId = typeof flags.account === "string" ? flags.account.trim() : "";
    if (!ref) {
      console.error("Usage: agent-switch set-secret --ref <secretRef> [--key-env <ENV_NAME>] [--account <accountId>]");
      return 2;
    }
    const keyEnvName = typeof flags["key-env"] === "string" ? flags["key-env"].trim() : "";
    let plaintext = keyEnvName ? (process.env[keyEnvName]?.trim() ?? "") : "";
    if (!plaintext && !process.stdin.isTTY) {
      plaintext = (await new Response(Bun.stdin.stream()).text()).trim();
    }
    if (!plaintext) {
      console.error("请通过 --key-env <环境变量名> 或管道 stdin 提供密钥（禁止通过命令行明文参数传递密钥）");
      return 2;
    }
    secrets.setSecret(ref, plaintext);
    const hint = maskSecretHint(plaintext);
    if (accountId) {
      const acc = store.loadAccounts().find((a) => a.id === accountId);
      if (acc) {
        store.upsertAccount({ ...acc, secretRef: ref, secretHint: hint, updatedAt: new Date().toISOString() });
      }
    }
    console.log(`[OK] 已通过 ${secrets.backend} 加密保存凭据 ${ref} (${hint})`);
    return 0;
  }

  if (command === "sync-dock") {
    const exeName = process.platform === "win32" ? "agent-switch.exe" : "agent-switch";
    const candidate = join(paths.installRoot, exeName);
    const cmdPath = existsSync(candidate) ? candidate : process.execPath;
    syncDockProfileResolver(paths, { command: cmdPath, timeoutMs: 5000 });
    console.log(`[OK] 已写入 data/dock/config.json profileResolver -> ${cmdPath}`);
    return 0;
  }

  if (command === "import-template") {
    const filePath = typeof flags.file === "string" ? flags.file.trim() : "";
    const suiteName = typeof flags.name === "string" ? flags.name.trim() : "";
    const targetMode = typeof flags.agent === "string" ? flags.agent.trim().toLowerCase() : "both";
    if (!filePath || !suiteName || !existsSync(filePath)) {
      console.error("Usage: agent-switch import-template --file <tpl.json> --name <suite> [--agent claude|codex|both] [--url <url>] [--key-env <ENV>] [--clear-proxy] [--set-default]");
      return 2;
    }
    if (targetMode !== "claude" && targetMode !== "codex" && targetMode !== "both") {
      console.error("--agent 仅支持 claude / codex / both");
      return 2;
    }
    const rawJson = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const baseUrl = typeof flags.url === "string" ? flags.url.trim().replace(/\/+$/, "") : "";
    const keyEnvName = typeof flags["key-env"] === "string" ? flags["key-env"].trim() : "";
    const apiKey = keyEnvName ? (process.env[keyEnvName]?.trim() ?? "") : "";
    const clearProxy = Boolean(flags["clear-proxy"]);
    const setDefault = Boolean(flags["set-default"]);
    const now = new Date().toISOString();
    const slug = sanitizeSegment(suiteName);

    const targets: Array<"claude" | "codex"> = targetMode === "both" ? ["claude", "codex"] : [targetMode];
    const created: Array<{ agent: string; template: string; profileId?: string }> = [];

    for (const ag of targets) {
      const tplObj = ag === "claude"
        ? sanitizeClaudeTemplateJson(rawJson).sanitized
        : (Array.isArray(rawJson.models) ? rawJson : convertClaudeTemplateToCodexTemplate(rawJson));
      const saved = saveTemplateFile(paths, ag, suiteName, tplObj);
      let profileId: string | undefined;
      if (baseUrl && apiKey) {
        const provId = `prov-${ag}-${slug}`;
        const accId = `acc-${ag}-${slug}`;
        const secRef = `sec-${ag}-${slug}`;
        const profId = `prof-${ag}-${slug}`;
        const effUrl = ag === "codex" && !baseUrl.endsWith("/v1") ? `${baseUrl}/v1` : baseUrl;
        store.upsertProvider({
          id: provId,
          name: suiteName,
          agent: ag,
          kind: "custom",
          protocol: ag === "claude" ? "anthropic" : "openai_responses",
          baseUrl: effUrl,
          proxyMode: clearProxy ? "direct" : "inherit",
          createdAt: now,
          updatedAt: now,
        });
        const secretMode = store.loadSettings().secretStorageMode;
        if (secretMode === "plaintext") {
          store.upsertAccount({
            id: accId,
            name: `${suiteName} Key`,
            agent: ag,
            kind: "api_key",
            providerId: provId,
            apiKey,
            secretHint: maskSecretHint(apiKey),
            createdAt: now,
            updatedAt: now,
          });
        } else {
          secrets.setSecret(secRef, apiKey);
          store.upsertAccount({
            id: accId,
            name: `${suiteName} Key`,
            agent: ag,
            kind: "api_key",
            providerId: provId,
            secretRef: secRef,
            secretHint: maskSecretHint(apiKey),
            createdAt: now,
            updatedAt: now,
          });
        }
        store.upsertProfile({
          id: profId,
          rev: 1,
          label: suiteName,
          agent: ag,
          mode: "managed",
          providerId: provId,
          accountId: accId,
          templateFile: saved.relPath,
          remoteEnabled: true,
          clearProxyEnv: clearProxy,
          createdAt: now,
          updatedAt: now,
        });
        if (setDefault) store.setDefaultProfile(ag, profId);
        profileId = profId;
      }
      created.push({ agent: ag, template: saved.relPath, ...(profileId ? { profileId } : {}) });
    }
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, created }, null, 2));
    } else {
      for (const item of created) {
        console.log(`[OK] [${item.agent}] 模板=${item.template}${item.profileId ? ` Profile=${item.profileId}` : ""}`);
      }
    }
    return 0;
  }

  if (command === "resolve") {
    const profileId = typeof flags.profile === "string" ? flags.profile.trim() : "";
    const cwd = typeof flags.cwd === "string" ? flags.cwd.trim() : process.cwd();
    if (!profileId || !PROFILE_ID_RE.test(profileId)) {
      const message = "无效的 --profile 标识（仅允许字母/数字/._-）";
      if (flags.json) console.log(JSON.stringify({ ok: false, code: "INVALID_PROFILE_ID", message }));
      else console.error(message);
      return 2;
    }
    try {
      cleanupStaleEphemeralFiles(paths.environmentsDir);
      const plan = buildLaunchPlan({
        store,
        secrets,
        profileId,
        cwd,
        continueLast: Boolean(flags.continue),
        requireRemoteEnabled: Boolean(flags.remote),
      });
      if (!flags["dry-run"]) {
        applyLaunchAccountInjection(paths, plan);
      }
      const payload = {
        ok: true,
        launchId: plan.launchId,
        agent: plan.agent,
        profileId: plan.profileId,
        profileRev: plan.profileRev,
        profileLabel: plan.profileLabel,
        summary: plan.summary,
        windowTitle: plan.windowTitle,
        overrides: plan.overrides,
      };
      console.log(JSON.stringify(payload, null, 2));
      return 0;
    } catch (err) {
      const code = err instanceof IsolationError ? err.code : "RESOLVE_FAILED";
      const message = err instanceof Error ? err.message : String(err);
      if (flags.json) {
        console.log(JSON.stringify({ ok: false, code, message }));
      } else {
        console.error(`[${code}] ${message}`);
      }
      return 1;
    }
  }

  if (command === "open") {
    const agent = parseOptionalAgent(flags.agent);
    const profileId = typeof flags.profile === "string" ? flags.profile : undefined;
    const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
    try {
      const res = await executeLaunch({
        store,
        secrets,
        agent,
        profileId,
        cwd,
        continueLast: Boolean(flags.continue),
        useDock: flags.local ? false : undefined,
        dryRun: Boolean(flags["dry-run"]),
      });
      if (flags["dry-run"]) {
        console.log(JSON.stringify({
          ok: true,
          dryRun: true,
          agent: res.plan.agent,
          profileId: res.plan.profileId,
          overrides: res.plan.overrides,
        }, null, 2));
        res.plan.cleanup();
        return 0;
      }
      if (!res.launch?.ok) {
        console.error(`启动失败: ${res.launch?.message ?? res.launch?.code ?? "unknown"}`);
        return 1;
      }
      console.log(`已启动 [${res.plan.agent}] ${res.plan.profileLabel}${res.launch.sessionId ? ` (${res.launch.sessionId})` : ""}`);
      return 0;
    } catch (err) {
      console.error(`启动失败: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  console.error(`未知命令: ${command}\n\n${helpText()}`);
  return 2;
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
