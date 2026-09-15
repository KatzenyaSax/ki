import type { Tool } from "./tool.js";
import { capText } from "../util/misc.js";

/**
 * 联网搜索: Tavily (配置了 TAVILY_API_KEY 时) 优先, 否则 DuckDuckGo (免 key)。
 * key 由内核启动参数 --tavily-key 注入 (从 ~/.ki/settings.json 读取)。
 */

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

async function tavilySearch(query: string, maxResults: number, signal: AbortSignal): Promise<SearchResult[]> {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return [];
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: key, query, max_results: maxResults }),
  });
  if (!res.ok) throw new Error(`Tavily ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
  return (data.results ?? []).map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: (r.content ?? "").slice(0, 300),
  }));
}

async function bingSearch(query: string, maxResults: number, signal: AbortSignal): Promise<SearchResult[]> {
  const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}`, {
    signal,
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    },
  });
  if (!res.ok) throw new Error(`Bing ${res.status}`);
  const html = await res.text();
  const results: SearchResult[] = [];
  for (const block of html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) ?? []) {
    const linkM = block.match(/<h2[^>]*><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!linkM || !linkM[1]!.startsWith("http")) continue;
    const snipM = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    results.push({
      title: linkM[2]!.replace(/<[^>]+>/g, "").trim(),
      url: linkM[1]!,
      snippet: snipM ? snipM[1]!.replace(/<[^>]+>/g, "").slice(0, 300).trim() : "",
    });
    if (results.length >= maxResults) break;
  }
  return results;
}

async function ddgSearch(query: string, maxResults: number, signal: AbortSignal): Promise<SearchResult[]> {
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    signal,
    headers: { "User-Agent": "Mozilla/5.0 (compatible; ki-coding-agent/1.0)" },
  });
  if (!res.ok) throw new Error(`DuckDuckGo ${res.status}`);
  const html = await res.text();
  const results: SearchResult[] = [];
  // 结果链接: <a ... class="result__a" href="//duckduckgo.com/l/?uddg=<encoded>&...">标题</a>
  const linkRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) && results.length < maxResults) {
    let url = m[1]!;
    const uddg = url.match(/uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]!);
    if (!url.startsWith("http")) continue;
    const title = m[2]!.replace(/<[^>]+>/g, "").trim();
    results.push({ title, url, snippet: "" });
  }
  // 摘要: <a class="result__snippet" ...>text</a> 按顺序补
  const snipRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
  let i = 0;
  let s: RegExpExecArray | null;
  while ((s = snipRe.exec(html)) && i < results.length) {
    results[i]!.snippet = s[1]!.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
    i++;
  }
  return results;
}

const webSearch: Tool = {
  name: "web_search",
  description:
    "联网搜索。返回标题、URL 与摘要。用于查找最新信息、文档、报错解决方案等。结果可用 web_fetch 深入阅读。",
  snippet: "Search the web for current information",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索词" },
      maxResults: { type: "number", description: "最多返回条数, 可选 (默认 5)" },
    },
    required: ["query"],
  },
  isReadOnly: true,
  async execute(params, ctx) {
    const { query, maxResults } = params as { query: string; maxResults?: number };
    const n = Math.min(10, Math.max(1, maxResults ?? 5));
    // 后端链: Tavily (有 key) → Bing (免 key, 国内可达) → DuckDuckGo (免 key)
    let results: SearchResult[];
    let backend: string;
    if (process.env.TAVILY_API_KEY) {
      backend = "Tavily";
      results = await tavilySearch(query, n, ctx.signal);
    } else {
      try {
        backend = "Bing";
        results = await bingSearch(query, n, ctx.signal);
      } catch {
        backend = "DuckDuckGo";
        results = await ddgSearch(query, n, ctx.signal);
      }
    }
    if (results.length === 0) {
      return { content: `搜索无结果 (${backend}): ${query}`, contextSources: [{ kind: "web", label: `搜索: ${query}` }] };
    }
    const lines = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`);
    const { content, truncated } = capText(`[${backend}] 搜索: ${query}\n\n${lines.join("\n\n")}`);
    return { content, truncated, contextSources: [{ kind: "web", label: `搜索: ${query}` }] };
  },
};

export default webSearch;
