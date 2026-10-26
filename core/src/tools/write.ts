import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./tool.js";
import { computeFileChange, MAX_DIFF_SOURCE_BYTES } from "../util/diff.js";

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
    // 写前读旧内容 — 只用于 diff 元数据; 读不到/太大不阻断写入
    let before: string | null = "";
    let created = false;
    try {
      const stat = await fs.stat(abs);
      if (stat.isFile() && stat.size <= MAX_DIFF_SOURCE_BYTES) before = await fs.readFile(abs, "utf8");
      else before = null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") created = true;
      else before = null;
    }
    if (before !== null && before.includes("\u0000")) before = null; // 二进制文件不算 diff
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
    const change =
      before === null ? undefined : computeFileChange({ cwd: ctx.cwd, path: abs, before, after: content, created });
    return {
      content: `已写入 ${content.length} 字符 → ${abs}`,
      ...(change ? { changes: [change] } : {}),
    };
  },
};

export default write;
