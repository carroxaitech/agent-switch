import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  launchPlanLocalDirect,
  launchPlanViaDock,
  type DockLaunchResult,
} from "./dock-bridge";
import {
  applyLaunchAccountInjection,
  buildLaunchPlan,
  cleanupStaleEphemeralFiles,
} from "./isolation";
import type { AgentKind, LaunchPlan } from "./schema";
import type { SecretStore } from "./secrets";
import type { SwitchStore } from "./store";

export interface ExecuteLaunchOptions {
  store: SwitchStore;
  secrets: SecretStore;
  profileId?: string;
  agent?: AgentKind;
  cwd: string;
  continueLast?: boolean;
  /** 显式覆盖是否走 Dock 远程引擎（默认遵循 settings.remoteLaunchEnabled） */
  useDock?: boolean;
  /** 仅构造计划不实际启动（用于 dry-run / 校验 / M9 resolver） */
  dryRun?: boolean;
}

export interface ExecuteLaunchResult {
  plan: LaunchPlan;
  launch?: DockLaunchResult;
}

export async function executeLaunch(opts: ExecuteLaunchOptions): Promise<ExecuteLaunchResult> {
  const resolvedCwd = resolve(opts.cwd);
  if (!existsSync(resolvedCwd)) {
    throw new Error(`工作目录不存在: ${resolvedCwd}`);
  }

  let profileId = opts.profileId;
  if (!profileId) {
    const agent = opts.agent ?? opts.store.loadSettings().defaultAgent;
    profileId = opts.store.getDefaultProfile(agent).id;
  }

  // 启动前顺手清理超过 24h 的旧临时文件，避免残留堆积
  cleanupStaleEphemeralFiles(opts.store.paths.environmentsDir);

  const plan = buildLaunchPlan({
    store: opts.store,
    secrets: opts.secrets,
    profileId,
    cwd: resolvedCwd,
    continueLast: opts.continueLast,
  });

  if (opts.dryRun) {
    return { plan };
  }

  // 真实启动前按需将所选官方账号凭据注入原生目录（先自动回存当前原生号防丢刷新 token）
  try {
    applyLaunchAccountInjection(opts.store.paths, plan);
  } catch (err) {
    plan.cleanup();
    throw err;
  }

  const settings = opts.store.loadSettings();
  const useDock = opts.useDock ?? settings.remoteLaunchEnabled;

  let launch: DockLaunchResult;
  if (useDock) {
    launch = await launchPlanViaDock(opts.store.paths, plan);
    // 若 Dock 启动失败，立即清理刚生成的临时文件
    if (!launch.ok) {
      plan.cleanup();
      return { plan, launch };
    }
  } else {
    launch = launchPlanLocalDirect(opts.store.paths, plan);
    if (!launch.ok) {
      return { plan, launch };
    }
  }

  // 启动成功后更新最近启动记忆
  opts.store.recordLastLaunch(plan.agent, plan.profileId, plan.cwd);

  return { plan, launch };
}
