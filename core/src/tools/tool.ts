import type { ToolName } from "@ki/shared";

/** 工具层: 每个工具 = {name, schema, execute} (ARCHITECTURE.md) */

export interface ToolResult {
  content: string;
  truncated?: boolean;
  /** true → 卡片显示 ❌ (工具自身标记失败, 如 bash 非零退出) */
  isError?: boolean;
}

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
}

export interface Tool {
  name: ToolName;
  description: string;
  /** 一行式用途描述 — 进系统提示词 (pi 风格) */
  snippet: string;
  inputSchema: Record<string, unknown>;
  /** 只读工具自动执行; 写工具经权限门确认 (DECIDED #6) */
  isReadOnly: boolean;
  execute(params: unknown, ctx: ToolContext): Promise<ToolResult>;
}
