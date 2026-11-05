import type { Tool, ToolContext, ToolResult } from "./tool.js";
import type { ToolName } from "@ki/shared";
import read from "./read.js";
import write from "./write.js";
import edit from "./edit.js";
import bash from "./bash.js";
import grep from "./grep.js";
import find from "./find.js";
import ls from "./ls.js";
import webFetch from "./web_fetch.js";
import webSearch from "./web_search.js";

export type { Tool, ToolContext, ToolResult } from "./tool.js";
export { isReadonlyCommand } from "./bash.js";

export const builtinTools: Tool[] = [read, write, edit, bash, grep, find, ls, webFetch, webSearch];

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
    case "web_fetch":
      return `抓取网页 ${String(p.url ?? "").slice(0, 80)}`;
    case "web_search":
      return `联网搜索: ${String(p.query ?? "").slice(0, 80)}`;
    case "subagent":
      return `派发子任务: ${String(p.task ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
    case "run_code": {
      const code = String(p.code ?? "");
      const lines = code.split("\n");
      const first = lines.find((l) => l.trim())?.trim() ?? "";
      return `运行代码（${lines.length} 行）: ${first.slice(0, 80)}`;
    }
    // ---- General 模式 (文件库) ----
    case "library_list":
      return "查看文件库";
    case "library_search":
      return `搜索文件: ${String(p.query ?? "")}`;
    case "file_read":
      return `读取文件 ${String(p.fileId ?? "(当前文件)")}`;
    case "file_create":
      return `创建文件 ${String(p.name ?? "")}`;
    case "document_read":
      return `读取文档 ${String(p.keyword ? `(关键词 ${p.keyword})` : String(p.fileId ?? "(当前文件)"))}`;
    case "document_edit":
      return `修改文档 ${String(p.fileId ?? "(当前文件)")} (${Array.isArray(p.operations) ? p.operations.length : 0} 处)`;
    case "spreadsheet_read":
      return `读取表格 ${String(p.range ?? "摘要")}`;
    case "spreadsheet_edit":
      return `修改表格 ${String(p.fileId ?? "(当前文件)")} (${Array.isArray(p.operations) ? p.operations.length : 0} 处)`;
    default:
      // MCP 工具: mcp__server__tool
      if (String(tool).startsWith("mcp__")) {
        const parts = String(tool).split("__");
        return `MCP 工具「${parts[1] ?? ""}」: ${parts.slice(2).join("__")}`;
      }
      return `执行工具 ${tool}`;
  }
}
