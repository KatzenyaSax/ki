import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./tool.js";
import { capText } from "../util/misc.js";

const read: Tool = {
  name: "read",
  description:
    "读取文件内容。支持 offset/limit 按行读取大文件。文件路径相对工作目录。",
    snippet: "Read file contents",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "文件路径 (相对工作目录或绝对路径)" },
      offset: { type: "number", description: "起始行号 (1 起), 可选" },
      limit: { type: "number", description: "读取行数, 可选" },
    },
    required: ["path"],
  },
  isReadOnly: true,
  async execute(params, ctx) {
    const { path: filePath, offset, limit } = params as {
      path: string;
      offset?: number;
      limit?: number;
    };
    const abs = path.resolve(ctx.cwd, filePath);
    const raw = await fs.readFile(abs, "utf8");
    const lines = raw.split("\n");
    const start = offset ? Math.max(1, offset) - 1 : 0;
    const end = limit ? Math.min(lines.length, start + limit) : lines.length;
    if (start >= lines.length) return { content: `文件共 ${lines.length} 行, offset 超出范围` };
    const body = lines.slice(start, end).join("\n");
    const head = `${abs} (${end - start} 行${offset ? `, 从第 ${offset} 行` : ""})\n`;
    const { content, truncated } = capText(head + body);
    return { content, truncated };
  },
};

export default read;
