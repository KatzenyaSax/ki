import type { Tool } from "./tool.js";
import { capText } from "../util/misc.js";

/** HTML → 纯文本 (去脚本/样式/标签 + 解实体 + 压缩空行) */
export function htmlToText(html: string): string {
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n");
  text = text.trim();
  return text;
}

const webFetch: Tool = {
  name: "web_fetch",
  description:
    "抓取一个网页 URL 并返回纯文本内容。用于阅读在线文档、文章、API 说明等。输出上限 100k 字符。",
  snippet: "Fetch a web page and return its text content",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "完整 URL (https://...)" },
    },
    required: ["url"],
  },
  isReadOnly: true,
  async execute(params, ctx) {
    const { url } = params as { url: string };
    if (!/^https?:\/\//i.test(url)) throw new Error("URL 必须以 http(s):// 开头");
    const res = await fetch(url, {
      signal: ctx.signal,
      headers: { "User-Agent": "ki-coding-agent/1.0" },
      redirect: "follow",
    });
    const raw = await res.text();
    const text = htmlToText(raw);
    const { content, truncated } = capText(`[${res.status}] ${url}\n\n${text}`);
    return { content, truncated, isError: !res.ok, contextSources: [{ kind: "web", label: url }] };
  },
};

export default webFetch;
