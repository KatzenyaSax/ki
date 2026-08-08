import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./tool.js";
import { capText } from "../util/misc.js";

const ls: Tool = {
  name: "ls",
  description: "列出目录内容。返回文件名、类型 (dir/file) 与大小。",
    snippet: "List directory contents",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "目录路径 (默认工作目录), 可选" },
    },
  },
  isReadOnly: true,
  async execute(params, ctx) {
    const { path: subPath } = params as { path?: string };
    const abs = path.resolve(ctx.cwd, subPath ?? ".");
    const entries = await fs.readdir(abs, { withFileTypes: true });
    const lines = entries.map((e) => {
      const size = e.isFile() ? ` ${e.name.includes(".") ? "" : ""}` : "";
      void size;
      return `${e.isDirectory() ? "dir " : "file"} ${e.name}`;
    });
    const { content, truncated } = capText(lines.join("\n") || "(空目录)");
    return { content: `${abs}\n` + content, truncated };
  },
};

export default ls;
