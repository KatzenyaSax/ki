import path from "node:path";
import type { Tool } from "./tool.js";
import { capText } from "../util/misc.js";
import { walk } from "./walk.js";

const find: Tool = {
  name: "find",
  description:
    "在工作目录中递归查找文件名匹配正则表达式的文件。自动跳过 node_modules/.git 等目录。",
    snippet: "Find files by pattern",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "匹配文件名的正则表达式" },
      path: { type: "string", description: "查找起点 (默认工作目录), 可选" },
      maxResults: { type: "number", description: "最多返回数, 可选 (默认 200)" },
    },
    required: ["pattern"],
  },
  isReadOnly: true,
  async execute(params, ctx) {
    const { pattern, path: subPath, maxResults } = params as {
      pattern: string;
      path?: string;
      maxResults?: number;
    };
    const regex = new RegExp(pattern);
    const root = path.resolve(ctx.cwd, subPath ?? ".");
    const limit = maxResults ?? 200;
    const results: string[] = [];
    for await (const file of walk(root)) {
      if (regex.test(path.basename(file))) {
        results.push(path.relative(ctx.cwd, file));
        if (results.length >= limit) break;
      }
    }
    const { content, truncated } = capText(
      results.length === 0 ? `未找到匹配文件: ${pattern}` : results.join("\n"),
    );
    return { content: `找到 ${results.length} 个文件 (${pattern})\n` + content, truncated };
  },
};

export default find;
