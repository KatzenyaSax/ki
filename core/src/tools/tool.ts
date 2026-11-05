import type { ContextSource, FileChange, GeneralPromptContext, ToolName } from "@ki/shared";

/** 工具层: 每个工具 = {name, schema, execute} (ARCHITECTURE.md) */

export interface ToolResult {
  content: string;
  truncated?: boolean;
  /** true → 卡片显示 ❌ (工具自身标记失败, 如 bash 非零退出) */
  isError?: boolean;
  /** 该结果引入的不可信外部上下文来源 (v3-0003: web/MCP 等; 内核据此登记污染) */
  contextSources?: ContextSource[];
  /** 文件变更元数据 (edit/write; 只给 UI, 不进模型上下文) */
  changes?: FileChange[];
}

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
  /** 当前工具调用 id (子代理事件转发等需要与卡片关联的场景使用) */
  toolCallId: string;
  /** 所属轮次/助手消息 (codemode 子事件转发用; 顶层工具一般不需要) */
  turnId?: string;
  messageId?: string;
  /** General 模式: 本轮冻结的上下文快照 (fileId/工作表/选区); coding 模式为 undefined */
  generalContext?: GeneralPromptContext | null;
}

export interface Tool {
  name: ToolName;
  description: string;
  /** 一行式用途描述 — 进系统提示词 (pi 风格) */
  snippet: string;
  inputSchema: Record<string, unknown>;
  /** 只读工具自动执行; 写工具经权限门确认。函数形式支持动态判断 (如 bash 的只读命令白名单) */
  isReadOnly: boolean | ((params: unknown) => boolean);
  execute(params: unknown, ctx: ToolContext): Promise<ToolResult>;
}
