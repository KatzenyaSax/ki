/**
 * 模型目录 (Model Catalog) — 参照 pi 的做法 (pi 从 pi.dev 网络拉取, 缓存在 models-store.json):
 * 按模型 ID 前缀匹配上下文窗口等能力; 网络目录 (KI_MODEL_CATALOG_URL) 可覆盖内置表。
 * 注意: LLM API 的 /models 端点不返回上下文窗口, 目录是业界标准做法 (pi/claude code 均如此)。
 */

export interface CatalogEntry {
  /** 模型 ID 前缀 (支持 * 通配后缀) */
  pattern: string;
  contextWindow: number;
}

export interface RemoteCatalog {
  models: { id: string; contextWindow: number }[];
}

/** 内置目录 (依据 pi models-store.json 的实际数据) */
export const BUILTIN_CATALOG: CatalogEntry[] = [
  // Anthropic (pi: claude-* 200k; claude-fable-5 1M)
  { pattern: "claude-fable*", contextWindow: 1_000_000 },
  { pattern: "claude-*", contextWindow: 200_000 },
  // DeepSeek (pi: v4-flash/v4-pro 均为 1M; 旧版 deepseek-chat 等 128k)
  { pattern: "deepseek-v4*", contextWindow: 1_000_000 },
  { pattern: "deepseek-*", contextWindow: 128_000 },
  // Google
  { pattern: "gemini*", contextWindow: 1_000_000 },
  // OpenAI
  { pattern: "gpt-5*", contextWindow: 400_000 },
  { pattern: "gpt-4*", contextWindow: 128_000 },
];

/** 前缀匹配 (支持尾部 *): deepseek-v4-flash 匹配 deepseek-v4* */
export function matchCatalog(modelId: string, catalog: CatalogEntry[] = BUILTIN_CATALOG): number | null {
  const id = modelId.toLowerCase();
  for (const entry of catalog) {
    const pattern = entry.pattern.toLowerCase();
    if (pattern.endsWith("*")) {
      if (id.startsWith(pattern.slice(0, -1))) return entry.contextWindow;
    } else if (id === pattern) {
      return entry.contextWindow;
    }
  }
  return null;
}

let remoteEntries: CatalogEntry[] | null = null;
let remoteLoading: Promise<void> | null = null;

/** 异步拉取远程目录 (失败静默回退内置表; 非阻塞, 拉取成功后由内核更新 contextWindow) */
export function refreshCatalog(url: string | undefined): Promise<void> {
  if (!url) return Promise.resolve();
  if (remoteLoading) return remoteLoading;
  remoteLoading = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return;
      const data = (await res.json()) as RemoteCatalog;
      if (Array.isArray(data.models)) {
        remoteEntries = data.models
          .filter((m) => typeof m.id === "string" && typeof m.contextWindow === "number")
          .map((m) => ({ pattern: m.id, contextWindow: m.contextWindow }));
      }
    } catch {
      // 离线/失败: 保持内置表
    }
  })();
  return remoteLoading;
}

/** 解析上下文窗口: 显式设置 > 远程目录 > 内置目录 > 默认 200k */
export function resolveContextWindow(modelId: string, explicit?: number, url?: string): number {
  if (explicit && explicit > 0) return explicit;
  if (remoteEntries) {
    const hit = matchCatalog(modelId, remoteEntries);
    if (hit) return hit;
  }
  return matchCatalog(modelId, BUILTIN_CATALOG) ?? 200_000;
}
