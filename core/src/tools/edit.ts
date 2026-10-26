import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./tool.js";
import { computeFileChange } from "../util/diff.js";

/** 单处替换 */
interface EditOp {
  oldText: string;
  newText: string;
}

const edit: Tool = {
  name: "edit",
  description:
    "精确替换文件中的文本。两种用法：① oldText/newText 单处替换（必须唯一匹配，除非 replaceAll）；② edits 数组一次多处替换。用于局部修改，不重写整个文件。",
  snippet: "Make precise file edits with exact text replacement",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "文件路径 (相对工作目录或绝对路径)" },
      oldText: { type: "string", description: "要被替换的原文，必须精确匹配且唯一（单处替换时必填）" },
      newText: { type: "string", description: "替换后的新文本（单处替换时必填）" },
      replaceAll: { type: "boolean", description: "true 时替换所有匹配，可选" },
      edits: {
        type: "array",
        description: "多处替换（与 oldText/newText 二选一）：每项 {oldText, newText}，逐个精确匹配后一次写盘",
        items: {
          type: "object",
          properties: {
            oldText: { type: "string" },
            newText: { type: "string" },
          },
          required: ["oldText", "newText"],
        },
      },
    },
    required: ["path"],
  },
  isReadOnly: false,
  async execute(params, ctx) {
    const { path: filePath, oldText, newText, replaceAll, edits } = params as {
      path: string;
      oldText?: string;
      newText?: string;
      replaceAll?: boolean;
      edits?: EditOp[];
    };
    const abs = path.resolve(ctx.cwd, filePath);
    const original = await fs.readFile(abs, "utf8");

    // 模式 ②: 多处替换
    if (Array.isArray(edits) && edits.length > 0) {
      let content = original;
      let applied = 0;
      for (const [i, op] of edits.entries()) {
        if (typeof op.oldText !== "string" || typeof op.newText !== "string") {
          throw new Error(`edits[${i}] 缺少 oldText/newText`);
        }
        const count = content.split(op.oldText).length - 1;
        if (count === 0) throw new Error(`edits[${i}] 未找到匹配文本: "${op.oldText.slice(0, 60)}"`);
        if (count > 1) throw new Error(`edits[${i}] 匹配不唯一 (${count} 次)，请提供更多上下文: "${op.oldText.slice(0, 60)}"`);
        content = content.replace(op.oldText, op.newText);
        applied++;
      }
      await fs.writeFile(abs, content, "utf8");
      const oldLines = original.split("\n").length;
      const newLines = content.split("\n").length;
      const change = computeFileChange({ cwd: ctx.cwd, path: abs, before: original, after: content });
      return {
        content: `已修改 ${abs}: ${applied} 处替换, ${oldLines} 行 → ${newLines} 行`,
        ...(change ? { changes: [change] } : {}),
      };
    }

    // 模式 ①: 单处替换
    if (typeof oldText !== "string" || typeof newText !== "string") {
      throw new Error("需要提供 oldText/newText（单处替换）或 edits 数组（多处替换）");
    }
    const count = original.split(oldText).length - 1;
    if (count === 0) throw new Error(`未找到匹配文本 (${abs})`);
    if (count > 1 && !replaceAll) {
      throw new Error(
        `匹配不唯一: "${oldText.slice(0, 60)}" 在文件中出现 ${count} 次。请提供更多上下文, 或设置 replaceAll=true`,
      );
    }
    const updated = replaceAll ? original.split(oldText).join(newText) : original.replace(oldText, newText);
    await fs.writeFile(abs, updated, "utf8");
    const oldLines = original.split("\n").length;
    const newLines = updated.split("\n").length;
    const change = computeFileChange({ cwd: ctx.cwd, path: abs, before: original, after: updated });
    return {
      content: `已修改 ${abs}: 替换 ${replaceAll ? count : 1} 处, ${oldLines} 行 → ${newLines} 行`,
      ...(change ? { changes: [change] } : {}),
    };
  },
};

export default edit;
