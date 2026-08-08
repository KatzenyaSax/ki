import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./tool.js";

const edit: Tool = {
  name: "edit",
  description:
    "精确替换文件中的一段文本 (oldText → newText)。oldText 必须在文件中唯一匹配 (除非 replaceAll=true)。用于局部修改, 不重写整个文件。",
    snippet: "Make precise file edits with exact text replacement",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "文件路径 (相对工作目录或绝对路径)" },
      oldText: { type: "string", description: "要被替换的原文, 必须精确匹配且唯一" },
      newText: { type: "string", description: "替换后的新文本" },
      replaceAll: { type: "boolean", description: "true 时替换所有匹配, 可选" },
    },
    required: ["path", "oldText", "newText"],
  },
  isReadOnly: false,
  async execute(params, ctx) {
    const { path: filePath, oldText, newText, replaceAll } = params as {
      path: string;
      oldText: string;
      newText: string;
      replaceAll?: boolean;
    };
    const abs = path.resolve(ctx.cwd, filePath);
    const content = await fs.readFile(abs, "utf8");
    const count = content.split(oldText).length - 1;
    if (count === 0) throw new Error(`未找到匹配文本 (${abs})`);
    if (count > 1 && !replaceAll) {
      throw new Error(
        `匹配不唯一: "${oldText.slice(0, 60)}" 在文件中出现 ${count} 次。请提供更多上下文, 或设置 replaceAll=true`,
      );
    }
    const updated = replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, newText);
    await fs.writeFile(abs, updated, "utf8");
    const oldLines = content.split("\n").length;
    const newLines = updated.split("\n").length;
    return {
      content: `已修改 ${abs}: 替换 ${replaceAll ? count : 1} 处, ${oldLines} 行 → ${newLines} 行`,
    };
  },
};

export default edit;
