/**
 * 协议类型 — 内核与 UI 的共享合同。
 * 对应 docs/design/protocol.md (v0.1)。分帧: JSONL, LF 唯一分隔符。
 * 线格式: 每行一个 JSON 对象, `type` 为判别字段, 扁平结构。
 */

export const PROTOCOL_VERSION = "1.0";

// ============ 基本类型 ============

export type ToolName =
  | "read"
  | "write"
  | "edit"
  | "bash"
  | "grep"
  | "find"
  | "ls"
  | "web_fetch"
  | "web_search"
  | "subagent"
  | "run_code"
  | (string & {}); // MCP 工具名为动态字符串 (mcp__server__tool)

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheRead?: number;
  cacheWrite?: number;
}

// ============ 文件变更 (diff 元数据) ============

/**
 * 文件级变更摘要 (edit/write 产出)。
 * 与工具结果正文分离: 正文进模型上下文, 这份元数据只给 UI 用 (含 resume)。
 * 只统计「编辑/写入工具」直接造成的改动, 不含 bash 等命令的副作用。
 */
export interface FileChange {
  /** 相对工作区路径 (工作区外保留绝对路径, 统一使用 /) */
  path: string;
  /** 新增行数 */
  added: number;
  /** 删除行数 */
  removed: number;
  /** 新建文件 */
  created?: boolean;
  /** 删除文件 (预留; 当前无删除工具) */
  deleted?: boolean;
  /** unified diff (带 @@ hunk); 过大或不可计时省略 */
  diff?: string;
  /** diff 因体积/行数上限被截断或省略 */
  diffTruncated?: boolean;
  // ---- General 模式 (文件库) 字段 ----
  /** 文件库 fileId (General 变更卡片定位用) */
  fileId?: string;
  /** 用户可见文件名 */
  fileName?: string;
  /** 变更后的 revision */
  revision?: number;
  /** 变更类型 (文档/表格) */
  fileKind?: LibraryFileKind;
  /** 结构化定位 (能精确定位时提供; 无法定位时省略, 不伪造) */
  location?: { blockId?: string; sheetId?: string; sheetName?: string; range?: string };
}

// ============ 应用模式 (通用 / Coding 双模式) ============

/** 应用模式: general = KI 本地文件库工作台 (默认); coding = 原 workspace 开发模式 */
export type AppMode = "general" | "coding";

// ============ KI 本地文件库 (General 模式) ============

/** 文件大类 (UI 选择展示器 / Agent 工具路由) */
export type LibraryFileKind = "document" | "spreadsheet" | "pdf" | "text" | "other";

/**
 * 文件库条目 (用户可见元数据)。
 * id 是 UUID, 不暴露磁盘路径; 内容按 fileId + revision 存为不可变 blob。
 */
export interface LibraryFile {
  id: string;
  /** 用户看到的文件名 (含扩展名) */
  name: string;
  extension: string;
  mimeType: string;
  kind: LibraryFileKind;
  size: number;
  createdAt: number;
  modifiedAt: number;
  lastOpenedAt: number;
  /** 单调递增正整数; 每次修改 +1 */
  revision: number;
  /** 当前 revision 的 SHA-256 */
  contentHash?: string;
  pinned?: boolean;
  /** 软删除时间 (回收站; 列表默认不返回) */
  deletedAt?: number;
}

/** 选区上下文 (DOCX 文本 / XLSX 区域 / PDF 文本); 一律绑定 fileId + revision */
export type SelectionContext =
  | {
      type: "document_text";
      fileId: string;
      revision: number;
      blockId?: string;
      selectedText: string;
      locator?: { startOffset?: number; endOffset?: number };
    }
  | {
      type: "spreadsheet_range";
      fileId: string;
      revision: number;
      sheetId: string;
      sheetName: string;
      /** Excel A1 地址, 例如 B2:D8 */
      range: string;
      values?: unknown[][];
      formulas?: (string | null)[][];
    }
  | {
      type: "pdf_text";
      fileId: string;
      revision: number;
      page?: number;
      selectedText: string;
    };

/** 本轮 prompt 的通用模式上下文快照 (服务端在 turn 开始时冻结) */
export interface GeneralPromptContext {
  activeFileId: string | null;
  activeFileName?: string;
  activeFileKind?: LibraryFileKind;
  activeFileRevision?: number;
  openedFileIds: string[];
  openedFiles?: { id: string; name: string; kind: LibraryFileKind; revision: number }[];
  activeSheetId?: string | null;
  activeSheetName?: string | null;
  selectionContext?: SelectionContext | null;
}

/** General 工作区持久化状态 (单一权威 entry; 避免多处字段冲突) */
export interface GeneralWorkspaceState {
  openedFileIds: string[];
  activeFileId: string | null;
  splitRatio: number;
  chatCollapsed: boolean;
  /** 每个文件上次激活的工作表 (轻量编辑器状态) */
  sheetByFile?: Record<string, { sheetId: string; sheetName: string }>;
  updatedAt: number;
}

export type ErrorCode = "auth" | "rate_limit" | "network" | "api" | "tool" | "internal";

export type ToolStatus = "queued" | "waiting_confirm" | "running" | "done" | "failed" | "rejected";

/** 思考级别 (pi 同款): 控制 extended thinking 预算 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

// ============ 安全模型 (v3-0003: 遏制优先) ============

/** 上下文来源 — 引入不可信外部内容的操作 (污染追踪; 确认弹窗携带来源提示) */
export interface ContextSource {
  kind: "web" | "mcp" | "file";
  /** 人类可读描述 (URL / 服务器名 / 文件路径 / 说明) */
  label: string;
}

/** 敏感原因: 秘密路径 ∨ 工作区外 ∨ 上下文已污染 (任一命中 → 敏感) */
export type SensitiveReason = "secret" | "outside" | "contaminated";

/**
 * 权限门三态 (敏感判定结果):
 * - read:      只读快速通道 — 自动放行 (出界 read 静默但计污染)
 * - write:     普通确认 — 会话级放行可穿透
 * - sensitive: 强制确认 — isReadOnly 与 autoApprove 两条快速通道全部失效
 */
export type ToolAccess = "read" | "write" | "sensitive";

// ============ MCP (v2-② Part2: Model Context Protocol) ============

/** MCP 传输方式: stdio=本地进程; http=Streamable HTTP (2025 规范); sse=旧版 HTTP+SSE (2024-11-05) */
export type McpTransport = "stdio" | "http" | "sse";

/** MCP 服务器配置 (设置页持久化; 内核按此连接) */
export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransport;
  // ---- stdio ----
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  // ---- http / sse ----
  url?: string;
  headers?: Record<string, string>;
  /** 该服务器的工具免确认 (默认 false: 走权限门确认) */
  autoApprove?: boolean;
  enabled: boolean;
}

/** MCP 服务器运行状态 (内核 → 前端, mcp_status 事件) */
export interface McpServerInfo {
  id: string;
  name: string;
  transport: McpTransport;
  state: "disabled" | "connecting" | "connected" | "error";
  toolCount: number;
  /** 工具原名清单 (展示/调试用) */
  toolNames?: string[];
  error?: string;
}

// ============ AgentEvent (内核→前端, 单向推送) ============

export type AgentEvent =
  // 一轮开始
  | { type: "agent_start"; turnId: string; userMessageId: string }
  // 流式文本增量 (token 级, 前端拼接渲染; 协议层不节流)
  | { type: "message_delta"; turnId: string; messageId: string; delta: string }
  // 流式思考过程增量 (extended thinking, 默认折叠展示)
  | { type: "thinking_delta"; turnId: string; messageId: string; delta: string }
  | { type: "message_complete"; turnId: string; messageId: string }

  // 工具调用: 卡片单一事实源 (messageId 关联发起调用的助手消息, 纯工具回复也能建立卡片归属)
  | { type: "tool_call"; turnId: string; toolCallId: string; messageId: string; tool: ToolName; params: unknown; summary: string }
  | { type: "tool_status"; turnId: string; toolCallId: string; status: ToolStatus; error?: string }
  | { type: "tool_result"; turnId: string; toolCallId: string; content: string; truncated?: boolean; changes?: FileChange[] }

  // 确认弹窗 (复用 toolCallId 与卡片关联, 弹窗是卡片的投影)
  // v3-0003: 敏感确认携带原因与污染来源 (sensitive=true 时前端不提供"本次会话全部允许")
  // codemode (0005): origin="codemode" 表示该确认来自 run_code 代码内的工具调用 (弹窗标注来源)
  | {
      type: "confirm_request";
      confirmId: string;
      toolCallId: string;
      tool: ToolName;
      summary: string;
      params: unknown;
      sensitive?: boolean;
      reasons?: SensitiveReason[];
      contextSources?: ContextSource[];
      origin?: "codemode";
    }

  // 子代理事件转发 (v3-0004): 子循环的 AgentEvent 原样包一层, 前端据此渲染折叠卡片;
  // 子代理的 confirm_request 也在此流中, 弹窗交互与主循环一致
  | { type: "subagent_event"; toolCallId: string; event: AgentEvent }

  // codemode 代码执行子事件转发 (内测, 0005): run_code 代码内工具调用的 AgentEvent 原样包一层;
  // 内层写操作的 confirm_request (origin="codemode") 也在此流中 → 前端折叠卡片 + 弹窗来源标注
  | { type: "code_exec_event"; toolCallId: string; event: AgentEvent }

  // 会话级放行状态变化 (R4-2: 前端常驻状态条)
  | { type: "auto_approve"; on: boolean }

  // 轮结束与中断
  | { type: "agent_done"; turnId: string; usage: Usage }
  | { type: "interrupted"; turnId: string; partialMessage?: string }

  // 错误: 均为最终错误 (重试已在内核耗尽); UI 提供"重试" = 重发 prompt
  | { type: "error"; code: ErrorCode; message: string; retryable: boolean; turnId?: string }

  // compaction (预告→开始→完成; stage 标明渐进式阶段)
  | {
      type: "compaction";
      state: "started" | "completed";
      stage?: "evicted" | "archived" | "merged" | "truncated";
      foldedTurns?: number;
      summary?: string;
    }

  // 会话信息变化 (含 token 用量, 供前端展示上下文占用)
  | {
      type: "session_info";
      sessionId: string;
      title: string;
      sessionFile: string;
      usage?: Usage;
      /** 最近一次调用的输入规模 (百分比语义) */
      lastInput?: number;
      contextWindow?: number;
    }

  // MCP 服务器状态变化 (连接/断开/工具数; 前端设置页展示)
  | { type: "mcp_status"; servers: McpServerInfo[] };

// ============ Request (前端→内核) ============

export type Request =
  | { id: string; type: "prompt"; text: string; generalContext?: GeneralPromptContext }
  | { id: string; type: "confirm_answer"; confirmId: string; decision: "allow" | "reject" | "allow_session" }
  | { id: string; type: "interrupt" }
  | { id: string; type: "set_auto_approve"; on: boolean } // R4-2: 状态条开关
  | { id: string; type: "set_thinking"; level: ThinkingLevel } // 思考级别 (下次生成生效)
  | { id: string; type: "new_session" }
  | { id: string; type: "resume"; sessionFile?: string } // 缺省 = 最近会话
  | { id: string; type: "list_sessions" }
  | { id: string; type: "list_workspaces" } // 全部历史工作空间 + 各自会话
  | { id: string; type: "list_skills" } // 技能清单 (渐进式披露 L1 的展示面)
  | { id: string; type: "invoke_skill"; name: string; task: string } // 手动调用技能 (/skill:xxx)
  | { id: string; type: "compact" } // 手动压缩上下文 (/compact)
  | { id: string; type: "delete_workspace"; workspace: string } // 删除整个工作空间 (全部会话)
  | { id: string; type: "delete_session"; sessionFile: string }
  | { id: string; type: "list_mcp" } // MCP 服务器状态
  | { id: string; type: "set_mcp_servers"; servers: McpServerConfig[] } // 热更新 MCP 配置 (连接/断开 diff)
  | { id: string; type: "mcp_reconnect"; serverId?: string } // 重连某服务器 (缺省 = 全部)
  // ---- General 模式: 文件库 (fileId 制; 不接收任意路径) ----
  | { id: string; type: "list_files"; sort?: "recent" | "name"; kind?: LibraryFileKind; query?: string; includeDeleted?: boolean }
  | { id: string; type: "get_file"; fileId: string }
  | { id: string; type: "get_file_content"; fileId: string; revision?: number }
  | { id: string; type: "save_file_content"; fileId: string; content: string; expectedRevision: number }
  | { id: string; type: "create_file"; name: string; kind?: LibraryFileKind }
  | { id: string; type: "rename_file"; fileId: string; name: string }
  | { id: string; type: "delete_file"; fileId: string }
  | { id: string; type: "restore_file"; fileId: string }
  | { id: string; type: "set_pinned"; fileId: string; pinned: boolean }
  | { id: string; type: "search_files"; query: string }
  | { id: string; type: "import_files"; sourcePaths: string[] } // 只接受 Main 经原生对话框得到的路径
  | { id: string; type: "export_file"; fileId: string; destinationPath: string } // 同上 (Save Dialog)
  | { id: string; type: "mark_opened"; fileId: string }
  /** 回滚到历史 revision (写入一个新 revision; 不删除历史) */
  | { id: string; type: "revert_file"; fileId: string; toRevision: number }
  // ---- General 模式: 当前工作区绑定 / 会话状态 ----
  | { id: string; type: "set_open_files"; fileIds: string[] }
  | { id: string; type: "set_active_file"; fileId: string | null; sheetId?: string | null; sheetName?: string | null }
  | { id: string; type: "set_workspace_layout"; splitRatio?: number; chatCollapsed?: boolean }
  | { id: string; type: "get_general_state" }
  // ---- General 模式: 文档 / 表格结构化读取 (UI 预览辅助) ----
  | { id: string; type: "document_read"; fileId: string; revision?: number; keyword?: string; limit?: number }
  | { id: string; type: "spreadsheet_summary"; fileId: string; revision?: number }
  | { id: string; type: "spreadsheet_range"; fileId: string; revision?: number; sheetId?: string; sheetName?: string; range: string }
  | {
      id: string;
      type: "spreadsheet_edit";
      fileId: string;
      expectedRevision: number;
      sheetId?: string;
      sheetName?: string;
      /** 结构化编辑操作 (与 spreadsheet_edit 工具同构) */
      operations: unknown[];
    };

export type ConfirmDecision = "allow" | "reject" | "allow_session";

// ============ Response (内核→前端, 与 Request.id 关联) ============

export type Response =
  | { id: string; type: "response"; ok: true; data?: unknown }
  | { id: string; type: "response"; ok: false; error: { code: ErrorCode; message: string } };

// ============ 握手 ============

export interface HelloMessage {
  type: "hello";
  version: string;
  cwd: string;
  sessionFile: string;
  capabilities?: string[];
  contextWindow?: number;
  /** 工作空间信任状态 (v3-0003): false 时项目级上下文文件/技能未注入, 仅展示 */
  trusted?: boolean;
  /** 运行模式 (前端按此分流, 不再靠 cwd 推断) */
  mode?: AppMode;
  /** General: 文件库已就绪 */
  libraryReady?: boolean;
}

export interface HelloAck {
  type: "hello_ack";
  version: string;
}

// ============ 会话消息 (resume 响应与 JSONL 共用) ============

export interface SessionToolCall {
  id: string;
  tool: ToolName;
  params: unknown;
  summary: string;
  status: ToolStatus;
  result?: { content: string; truncated?: boolean; isError?: boolean };
  /** 文件变更元数据 (edit/write; 持久化, resume 后 Diff 仍可用) */
  changes?: FileChange[];
}

export type SessionMessage =
  | {
      id: string;
      role: "user";
      text: string;
      ts: number;
      /** General: 本轮 prompt 发起时的上下文快照 (历史 turn 可追溯) */
      generalContext?: GeneralPromptContext;
    }
  | {
      id: string;
      role: "assistant";
      text: string;
      ts: number;
      interrupted?: boolean;
      /** 思考过程全文 (persisted: 重启后仍可展开查看) */
      thinking?: string;
      toolCalls: SessionToolCall[];
    };

export interface SessionInfo {
  id: string;
  title: string;
  sessionFile: string;
  messages: SessionMessage[];
  /** 会话累计 token 用量 (持久化, 重启后保留) */
  usage?: Usage;
  /** 最近一次调用的输入规模 (当前上下文占用, 持久化) */
  lastInput?: number;
}

export interface WorkspaceSummary {
  workspace: string;
  sessions: { sessionFile: string; title: string; updated: number }[];
}

/** General 文件库会话恢复包 (resume 响应附带) */
export interface GeneralSessionSnapshot {
  state: GeneralWorkspaceState | null;
  /** 已失效的文件 (被删除/不可读), 前端恢复时剔除并提示 */
  missingFileIds: string[];
}

// ============ DOCX 结构化读取 (General) ============

export interface DocumentParagraphBlock {
  kind: "paragraph";
  /** 稳定于本 revision 的定位符 (revision 变化后旧 blockId 失效) */
  blockId: string;
  /** 正文顺序位置 (body 子节点下标) */
  index: number;
  text: string;
  style?: string;
  headingLevel?: number;
}

export interface DocumentTableCellBlock {
  kind: "table_cell";
  blockId: string;
  index: number;
  tableIndex: number;
  rowIndex: number;
  cellIndex: number;
  text: string;
}

export type DocumentBlock = DocumentParagraphBlock | DocumentTableCellBlock;

export interface DocumentTableSummary {
  tableIndex: number;
  blockId: string;
  rows: number;
  cols: number;
}

export interface DocumentSnapshot {
  fileId: string;
  revision: number;
  blocks: DocumentBlock[];
  plainText: string;
  tables: DocumentTableSummary[];
  headings: { blockId: string; text: string; level: number }[];
  warnings: string[];
  truncated?: boolean;
}

// ============ XLSX/CSV 结构化读取 (General) ============

export interface SheetSummary {
  sheetId: string;
  name: string;
  state: "visible" | "hidden" | "veryHidden";
  rowCount: number;
  columnCount: number;
  /** 合并区域 (A1 地址) */
  merges: string[];
  frozen?: { rows: number; cols: number };
}

export interface WorkbookSummary {
  fileId: string;
  revision: number;
  kind: "xlsx" | "csv";
  sheets: SheetSummary[];
  activeSheetId?: string;
  namedRanges?: string[];
  /** 检测到首期无法安全回写的高级结构 (图表/透视/宏/外部链接等) */
  unsupportedFeatures?: string[];
  /** 有 unsupportedFeatures 时禁止写回 (只读) */
  readOnly?: boolean;
  warnings: string[];
}

export interface SpreadsheetCell {
  /** 值 (公式单元格 = 缓存结果, 可能过期/缺失) */
  value: unknown;
  formula?: string | null;
  result?: unknown;
  /** UI 展示值; 公式无缓存结果时为 "公式待重算" */
  display: string;
  numberFormat?: string;
  bold?: boolean;
  italic?: boolean;
  fill?: string;
  align?: string;
}

export interface SpreadsheetRange {
  fileId: string;
  revision: number;
  sheetId: string;
  sheetName: string;
  /** 实际返回的 A1 区域 */
  range: string;
  cells: SpreadsheetCell[][];
  truncated?: boolean;
}

/** Skill 清单条目 (v2-④: 技能列表, 前端补全菜单用) */
export interface SkillInfo {
  name: string;
  description: string;
  source: "project" | "global";
}

export const isRequest = (obj: unknown): obj is Request =>
  typeof obj === "object" && obj !== null && "type" in obj && typeof (obj as { type: unknown }).type === "string";
