import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./tool.js";

const write: Tool = {
  name: "write",
  description:
    "写入文件 (整体覆盖)。自动创建父目录。用于创建新文件或完全重写已有文件。",
    snippet: "Create or overwrite files",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "文件路径 (相对工作目录或绝对路径)" },
      content: { type: "string", description: "完整文件内容" },
    },
    required: ["path", "content"],
  },
  isReadOnly: false,
  async execute(params, ctx) {
    const { path: filePath, content } = params as { path: string; content: string };
    const abs = path.resolve(ctx.cwd, filePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
    return { content: `已写入 ${content.length} 字符 → ${abs}` };
  },
};

export default write;
