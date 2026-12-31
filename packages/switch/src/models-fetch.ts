export interface FetchModelsOptions {
  baseUrl: string;
  apiKey?: string;
  proxyUrl?: string;
  /** 总耗时预算（默认 3000ms，严禁在主菜单冷启动期自动触发） */
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface FetchModelsResult {
  ok: boolean;
  models: string[];
  endpoint?: string;
  viaProxy?: boolean;
  error?: string;
}

function normalizeCandidateEndpoints(baseUrl: string): string[] {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return [];
  if (clean.endsWith("/v1")) {
    return [`${clean}/models`];
  }
  return [`${clean}/v1/models`, `${clean}/models`];
}

function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown; models?: unknown }).data ?? (payload as { models?: unknown }).models;
  if (!Array.isArray(data)) return [];
  const ids = new Set<string>();
  for (const item of data) {
    if (typeof item === "string" && item.trim()) {
      ids.add(item.trim());
    } else if (item && typeof item === "object") {
      const id = (item as { id?: unknown; name?: unknown }).id ?? (item as { name?: unknown }).name;
      if (typeof id === "string" && id.trim()) {
        ids.add(id.trim());
      }
    }
  }
  return Array.from(ids).sort((a, b) => a.localeCompare(b));
}

async function tryFetchEndpoint(
  endpoint: string,
  headers: Record<string, string>,
  timeoutMs: number,
  proxyUrl?: string,
): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(200, timeoutMs));
  try {
    const reqInit: RequestInit & { proxy?: string } = {
      method: "GET",
      headers,
      signal: ctl.signal,
    };
    if (proxyUrl) {
      reqInit.proxy = proxyUrl;
    }
    const resp = await fetch(endpoint, reqInit);
    if (!resp.ok) {
      return { ok: false, models: [], error: `HTTP ${resp.status}` };
    }
    const json = (await resp.json()) as unknown;
    const models = extractModelIds(json);
    if (models.length === 0) {
      return { ok: false, models: [], error: "响应中未包含模型列表" };
    }
    return { ok: true, models };
  } catch (err) {
    return { ok: false, models: [], error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 按需拉取模型列表：
 * - 优先尝试 `{url}/v1/models`，失败回退 `{url}/models`
 * - 直连优先，直连失败且配置了 proxyUrl 时再走代理兜底
 * - 严格遵守总时间预算（默认 3000ms）
 */
export async function fetchProviderModels(opts: FetchModelsOptions): Promise<FetchModelsResult> {
  const endpoints = normalizeCandidateEndpoints(opts.baseUrl);
  if (endpoints.length === 0) {
    return { ok: false, models: [], error: "Provider baseUrl 为空" };
  }
  const budgetMs = opts.timeoutMs ?? 3000;
  const deadline = Date.now() + budgetMs;

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(opts.headers ?? {}),
  };
  if (opts.apiKey) {
    headers["Authorization"] = `Bearer ${opts.apiKey}`;
    headers["x-api-key"] = opts.apiKey;
  }

  let lastError = "无法获取模型列表";

  // 第一轮：直连优先
  for (const endpoint of endpoints) {
    const remain = deadline - Date.now();
    if (remain <= 150) break;
    const perTry = opts.proxyUrl ? Math.min(remain, Math.ceil(budgetMs / 2)) : remain;
    const res = await tryFetchEndpoint(endpoint, headers, perTry);
    if (res.ok) {
      return { ok: true, models: res.models, endpoint, viaProxy: false };
    }
    if (res.error) lastError = `${endpoint}: ${res.error}`;
  }

  // 第二轮：代理兜底
  if (opts.proxyUrl && opts.proxyUrl.trim()) {
    for (const endpoint of endpoints) {
      const remain = deadline - Date.now();
      if (remain <= 150) break;
      const res = await tryFetchEndpoint(endpoint, headers, remain, opts.proxyUrl.trim());
      if (res.ok) {
        return { ok: true, models: res.models, endpoint, viaProxy: true };
      }
      if (res.error) lastError = `${endpoint} (proxy): ${res.error}`;
    }
  }

  return { ok: false, models: [], error: lastError };
}
