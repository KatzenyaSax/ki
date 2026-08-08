import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./tool.js";
import { capText } from "../util/misc.js";
import { walk } from "./walk.js";

const grep: Tool = {
  name: "grep",
  description:
    "在工作目录中递归搜索文件内容 (正则表达式)。自动跳过 node_modules/.git 等目录。返回匹配的文件、行号与行内容。",
    snippet: "Search file contents for patterns",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "正则表达式" },
      path: { type: "string", description: "搜索起点 (默认工作目录), 可选" },
      maxMatches: { type: "number", description: "最多返回的匹配数, 可选 (默认 200)" },
    },
    required: ["pattern"],
  },
  isReadOnly: true,
  async execute(params, ctx) {
    const { pattern, path: subPath, maxMatches } = params as {
      pattern: string;
      path?: string;
      maxMatches?: number;
    };
    const regex = new RegExp(pattern);
    const root = path.resolve(ctx.cwd, subPath ?? ".");
    const limit = maxMatches ?? 200;
    const lines: string[] = [];
    for await (const file of walk(root)) {
      if (lines.length >= limit) break;
      let content: string;
      try {
        const stat = await fs.stat(file);
        if (stat.size > 1_000_000) continue; // 跳过超大文件
        content = await fs.readFile(file, "utf8");
      } catch {
        continue;
      }
      const fileLines = content.split("\n");
      for (let i = 0; i < fileLines.length; i++) {
        const line = fileLines[i]!;
        if (regex.test(line)) {
          lines.push(`${path.relative(ctx.cwd, file)}:${i + 1}: ${line.trim().slice(0, 200)}`);
          if (lines.length >= limit) break;
        }
      }
    }
    const { content, truncated } = capText(
      lines.length === 0 ? `未找到匹配: ${pattern}` : lines.join("\n"),
    );
    return { content: `匹配 ${lines.length} 处 (${pattern})\n` + content, truncated };
  },
};

export default grep;
