import type { Tool, ToolContext, ToolResult } from "./tool.js";
import type { ToolName } from "@ki/shared";
import read from "./read.js";
import write from "./write.js";
import edit from "./edit.js";
import bash from "./bash.js";
import grep from "./grep.js";
import find from "./find.js";
import ls from "./ls.js";

export type { Tool, ToolContext, ToolResult } from "./tool.js";

export const builtinTools: Tool[] = [read, write, edit, bash, grep, find, ls];

/** 工具调用的大白话动作描述 — 卡片标题与确认弹窗用 (R6-2) */
export function summarizeToolCall(tool: ToolName, params: unknown): string {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (tool) {
    case "read":
      return `读取文件 ${String(p.path ?? "")}`;
    case "write":
      return `修改文件 ${String(p.path ?? "")}`;
    case "edit":
      return `编辑文件 ${String(p.path ?? "")}`;
    case "bash":
      return `执行命令: ${String(p.command ?? "").slice(0, 100)}`;
    case "grep":
      return `搜索内容 ${String(p.pattern ?? "")}`;
    case "find":
      return `查找文件 ${String(p.pattern ?? "")}`;
    case "ls":
      return `列出目录 ${String(p.path ?? ".")}`;
    default:
      return "执行工具操作";
  }
}
