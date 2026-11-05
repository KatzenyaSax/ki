import { useEffect, useReducer, useRef, useCallback } from "react";
import type {
  AgentEvent,
  AppMode,
  ConfirmDecision,
  FileChange,
  GeneralPromptContext,
  GeneralWorkspaceState,
  LibraryFile,
  LibraryFileKind,
  McpServerConfig,
  McpServerInfo,
  Response,
  SelectionContext,
  SessionMessage,
  SkillInfo,
  ThinkingLevel,
  ToolName,
  ToolStatus,
  Usage,
  WorkspaceSummary,
} from "@ki/shared";
import type { KernelStatus, KiSettings, ProviderConfig } from "../../shared/bridge.js";

/**
 * 渲染进程状态: 事件流 → React 状态 (R7: 前端是事件流消费者, 单一数据源在 reducer)。
 * 消息/卡片/确认/状态条全部由内核事件驱动。
 */

export interface ToolCardState {
  id: string;
  tool: ToolName;
  summary: string;
  params: unknown;
  status: "queued" | "waiting_confirm" | "running" | "done" | "failed" | "rejected";
  error?: string;
  result?: { content: string; truncated?: boolean };
  /** 本次运行内实测的执行时间 (事件到达时间; resume 后无数据 → 不展示) */
  startedAt?: number;
  endedAt?: number;
  /** 文件变更元数据 (edit/write; 工具结果携带, 持久化) */
  changes?: FileChange[];
  /** 子代理进度 (v3-0004: tool === "subagent" 时, 由 subagent_event 驱动) */
  sub?: SubagentCardState;
  /** codemode 代码内工具调用 (0005: tool === "run_code" 时, 由 code_exec_event 驱动) */
  code?: CodeExecCardState;
}

/** 子代理折叠卡片内容 (ADR-0004): 任务 → 结论, 可展开工具序列 */
export interface SubagentCardState {
  /** 子循环流式文本 (结论文本, 完成后由父卡片 result 定稿) */
  text: string;
  tools: { id: string; tool: ToolName; summary: string; status: ToolStatus; error?: string; changes?: FileChange[] }[];
  phase: "running" | "done" | "error";
}

/** codemode 折叠卡片内容 (0005): 代码内工具调用序列; 日志与 return 值在父卡片 result */
export interface CodeExecCardState {
  tools: { id: string; tool: ToolName; summary: string; status: ToolStatus; error?: string; changes?: FileChange[] }[];
}

export interface Notice {
  id: string;
  kind: "info" | "warn" | "error" | "compaction";
  text: string;
}

export interface SessionListItem {
  sessionFile: string;
  title: string;
  updated: number;
}

// ---- General 模式 (文件库工作区) ----

/** 一个打开的 Tab: 文件元数据 + 每 Tab 独立状态 */
export interface OpenFileTab {
  file: LibraryFile;
  dirty: boolean;
  saving: boolean;
  loading: boolean;
  activeSheetId?: string | null;
  activeSheetName?: string | null;
}

export interface GeneralLayoutState {
  /** 文件区占可用宽度比例 (0.25-0.85) */
  splitRatio: number;
  chatCollapsed: boolean;
}

/** 未保存的文本编辑草稿 (只在渲染层; 二进制/表格操作直接提交) */
export interface FileDraft {
  content: string;
  revision: number;
}

export interface UiState {
  kernelStatus: KernelStatus;
  kernelDetail?: string;
  workspace: string | null;
  settings: KiSettings;
  showSettings: boolean;
  sessionFile: string | null;
  sessionTitle: string;
  messages: SessionMessage[];
  cards: Record<string, ToolCardState>;
  pendingConfirm: Extract<AgentEvent, { type: "confirm_request" }> | null;
  autoApprove: boolean;
  busy: boolean;
  notices: Notice[];
  sessions: SessionListItem[];
  streamingId: string | null;
  reqSeq: number;
  /** 当前会话累计 token 用量 (session_info 上报, 供 ↑↓R W CH $ 统计) */
  usage: Usage | null;
  /** 最近一次调用的输入规模 (当前上下文占用%, 持久化) */
  lastInput: number;
  /** 本轮增量用量 (agent_done 的累计值 - 轮开始时累计值; 中断则无) */
  turnUsage: Usage | null;
  /** 轮开始时的会话累计用量 (用于算本轮增量) */
  turnUsageBase: Usage | null;
  /** 最近一轮的结果 (用于任务栏状态徽标; 与 busy 配合) */
  lastOutcome: "done" | "interrupted" | "error" | null;
  /** 上下文窗口大小 (hello 上报) */
  contextWindow: number;
  /** 当前模型 (settings.model) */
  model: string;
  /** 思考级别 */
  thinking: ThinkingLevel;
  /** 思考过程 (messageId → 累积文本 + 完成标记; 流式展开, 完成折叠) */
  thinkingMap: Record<string, { text: string; done: boolean }>;
  /** agent 当前阶段 (状态提示条): idle/planning/thinking/output/tool/done */
  agentPhase: "idle" | "planning" | "thinking" | "output" | "tool" | "done" | "error";
  /** 最近工具动作 (tool 状态时显示) */
  toolLabel: string;
  /** 全部历史工作空间 + 会话 (侧边栏树) */
  workspaces: WorkspaceSummary[];
  /** 已加载技能 (v2-④) */
  skills: SkillInfo[];
  /** MCP 服务器状态 (v2-② Part2; 内核 mcp_status 事件驱动) */
  mcpServers: McpServerInfo[];
  /** 工作空间信任 (v3-0003; hello.trusted 驱动): false 时项目配置/技能只展示不注入 */
  workspaceTrusted: boolean;
  /** 信息面板: 技能/命令列表/模型选择 (v2-③④) */
  infoPanel: "skills" | "help" | "providers" | null;
  /** 切换工作空间后待恢复的会话文件; "new" = 开新会话 */
  pendingResume: string | "new" | null;
  // ---- General 模式 ----
  /** 应用模式 (general = 文件库工作台) */
  mode: AppMode;
  /** 文件库已就绪 (hello.libraryReady) */
  libraryReady: boolean;
  /** 文件库列表 (最近访问优先; 不含回收站) */
  files: LibraryFile[];
  /** 回收站文件 */
  trashFiles: LibraryFile[];
  /** 已打开 Tab (有序; 同一 fileId 只出现一次) */
  openedFiles: OpenFileTab[];
  /** 当前激活文件 */
  activeFileId: string | null;
  /** 文件区/聊天区布局 */
  layout: GeneralLayoutState;
  /** 当前选区 (DOCX/XLSX/PDF; 绑定 fileId + revision) */
  selectionContext: SelectionContext | null;
  /** 文件库列表加载中 */
  filesLoading: boolean;
  /** 待确认的模式切换 (有未保存修改时) */
  pendingModeSwitch: AppMode | null;
  /** 待确认关闭的 dirty Tab */
  pendingCloseFileId: string | null;
  /** 恢复工作区时被跳过的文件 ids */
  missingFileIds: string[];
}

const DEFAULT_MODEL = "claude-sonnet-4-5";
const DEFAULT_THINKING: ThinkingLevel = "medium";

/** 当前生效的模型配置 (与 main 进程同逻辑) */
export function activeProviderOf(s: KiSettings): ProviderConfig | undefined {
  return s.providers?.find((p) => p.id === s.activeProviderId) ?? s.providers?.[0];
}

const initialState: UiState = {
  kernelStatus: "starting",
  workspace: null,
  settings: {},
  showSettings: false,
  sessionFile: null,
  sessionTitle: "",
  messages: [],
  cards: {},
  pendingConfirm: null,
  autoApprove: false,
  busy: false,
  notices: [],
  sessions: [],
  streamingId: null,
  reqSeq: 0,
  usage: null,
  lastInput: 0,
  turnUsage: null,
  turnUsageBase: null,
  lastOutcome: null,
  contextWindow: 200_000,
  model: DEFAULT_MODEL,
  thinking: DEFAULT_THINKING,
  agentPhase: "idle",
  toolLabel: "",
  thinkingMap: {},
  workspaces: [],
  skills: [],
  mcpServers: [],
  workspaceTrusted: true,
  infoPanel: null,
  pendingResume: null,
  mode: "general",
  libraryReady: false,
  files: [],
  trashFiles: [],
  openedFiles: [],
  activeFileId: null,
  layout: { splitRatio: 0.6, chatCollapsed: false },
  selectionContext: null,
  filesLoading: false,
  pendingModeSwitch: null,
  pendingCloseFileId: null,
  missingFileIds: [],
};

export type Action =
  | { type: "event"; event: AgentEvent }
  | { type: "hello"; sessionFile: string; trusted?: boolean; mode?: AppMode; libraryReady?: boolean }
  | { type: "hello-meta"; contextWindow?: number }
  | { type: "response"; msg: Response }
  | { type: "status"; status: KernelStatus; detail?: string }
  | { type: "settings-loaded"; settings: KiSettings }
  | { type: "workspaces"; workspaces: WorkspaceSummary[] }
  | { type: "skills"; skills: SkillInfo[] }
  | { type: "mcp-servers"; servers: McpServerInfo[] }
  | { type: "info-panel"; panel: "skills" | "help" | "providers" | null }
  | { type: "workspace-switching"; path: string; resume?: string | null }
  | { type: "workspace-switched" }
  | { type: "set-settings-view"; on: boolean }
  | { type: "sessions"; sessions: SessionListItem[] }
  | { type: "local-user-msg"; text: string }
  | { type: "notice"; notice: Notice }
  | { type: "thinking"; level: ThinkingLevel }
  | { type: "workspace-trusted"; trusted: boolean }
  | { type: "confirm-resolved" }
  | { type: "auto-approve"; on: boolean }
  | { type: "dismiss-notice"; id: string }
  // ---- General 模式 ----
  | { type: "mode"; mode: AppMode }
  | { type: "library-ready"; ready: boolean }
  | { type: "files-loading"; loading: boolean }
  | { type: "files-loaded"; files: LibraryFile[] }
  | { type: "file-opened"; file: LibraryFile }
  | { type: "file-closed"; fileId: string }
  | { type: "active-file"; fileId: string | null }
  | { type: "file-updated"; file: LibraryFile }
  | { type: "file-dirty"; fileId: string; dirty: boolean }
  | { type: "file-saving"; fileId: string; saving: boolean }
  | { type: "file-loading"; fileId: string; loading: boolean }
  | { type: "tab-sheet"; fileId: string; sheetId: string; sheetName: string }
  | { type: "general-layout"; splitRatio?: number; chatCollapsed?: boolean }
  | { type: "selection"; selection: SelectionContext | null }
  | { type: "general-restored"; state: GeneralWorkspaceState | null; missing: string[] }
  | { type: "mode-switch-pending"; mode: AppMode | null }
  | { type: "close-pending"; fileId: string | null };

const notice = (kind: Notice["kind"], text: string): Notice => ({
  id: crypto.randomUUID(),
  kind,
  text,
});

let localSeq = 0;

/** 未保存的文本编辑草稿 (模块级; 供保存/模式切换/退出确认访问) */
const drafts = new Map<string, FileDraft>();

const dirtyCount = (): number => drafts.size;

/** 子代理事件融入父卡片 (phase/tools/文本), confirm/auto_approve 上浮到主界面 (v3-0004) */
function applySubagentEvent(state: UiState, parentId: string, event: AgentEvent): UiState {
  const card = state.cards[parentId];
  let next = state;
  if (card) {
    const sub = card.sub ?? { text: "", tools: [], phase: "running" as const };
    let patch: Partial<SubagentCardState> = {};
    switch (event.type) {
      case "message_delta":
        patch = { text: sub.text + event.delta, phase: "running" };
        break;
      case "tool_call":
        patch = {
          tools: [...sub.tools, { id: event.toolCallId, tool: event.tool, summary: event.summary, status: "queued" }],
          phase: "running",
        };
        break;
      case "tool_status": {
        const tools = sub.tools.map((t) =>
          t.id === event.toolCallId ? { ...t, status: event.status, error: event.error ?? t.error } : t,
        );
        patch = { tools };
        break;
      }
      case "tool_result": {
        const tools = event.changes?.length
          ? sub.tools.map((t) => (t.id === event.toolCallId ? { ...t, changes: event.changes } : t))
          : sub.tools;
        patch = { tools };
        break;
      }
      case "agent_done":
        patch = { phase: "done" };
        break;
      case "interrupted":
      case "error":
        patch = { phase: "error" };
        break;
      default:
        break;
    }
    next = { ...state, cards: { ...state.cards, [parentId]: { ...card, sub: { ...sub, ...patch } } } };
  }
  // 子代理确认弹窗 / 放行状态与主循环同权重 (弹窗是卡片的投影)
  if (event.type === "confirm_request") next = { ...next, pendingConfirm: event };
  if (event.type === "auto_approve") next = { ...next, autoApprove: event.on };
  return next;
}

/** codemode 子事件融入 run_code 卡片 (0005: 代码内工具序列); confirm/auto_approve 上浮到主界面 */
function applyCodeExecEvent(state: UiState, parentId: string, event: AgentEvent): UiState {
  const card = state.cards[parentId];
  let next = state;
  if (card) {
    const code = card.code ?? { tools: [] };
    let tools = code.tools;
    switch (event.type) {
      case "tool_call":
        tools = [...tools, { id: event.toolCallId, tool: event.tool, summary: event.summary, status: "queued" }];
        break;
      case "tool_status":
        tools = tools.map((t) =>
          t.id === event.toolCallId ? { ...t, status: event.status, error: event.error ?? t.error } : t,
        );
        break;
      case "tool_result":
        if (event.changes?.length) {
          tools = tools.map((t) => (t.id === event.toolCallId ? { ...t, changes: event.changes } : t));
        }
        break;
      default:
        break;
    }
    next = { ...state, cards: { ...state.cards, [parentId]: { ...card, code: { ...code, tools } } } };
  }
  if (event.type === "confirm_request") next = { ...next, pendingConfirm: event };
  if (event.type === "auto_approve") next = { ...next, autoApprove: event.on };
  return next;
}

/** 从文件元数据建立 Tab (保留独立状态) */
function tabOf(file: LibraryFile, prev?: OpenFileTab): OpenFileTab {
  return {
    file,
    dirty: prev?.dirty ?? false,
    saving: prev?.saving ?? false,
    loading: prev?.loading ?? false,
    activeSheetId: prev?.activeSheetId ?? null,
    activeSheetName: prev?.activeSheetName ?? null,
  };
}

const DEFAULT_SPLIT = 0.6;

function clampSplit(ratio: number): number {
  return Math.min(0.85, Math.max(0.25, Number.isFinite(ratio) ? ratio : DEFAULT_SPLIT));
}

/** 从 ids + 当前文件缓存重建 Tab 集合 (不存在/已删除的跳过) */
function rebuildTabs(
  files: LibraryFile[],
  ids: string[],
  activeFileId: string | null,
  prev: OpenFileTab[],
): { openedFiles: OpenFileTab[]; activeFileId: string | null } {
  const byId = new Map(files.filter((f) => !f.deletedAt).map((f) => [f.id, f]));
  const prevById = new Map(prev.map((t) => [t.file.id, t]));
  const openedFiles: OpenFileTab[] = [];
  for (const id of ids) {
    const file = byId.get(id);
    if (!file || openedFiles.some((t) => t.file.id === id)) continue;
    openedFiles.push(tabOf(file, prevById.get(id)));
  }
  const active = activeFileId && openedFiles.some((t) => t.file.id === activeFileId) ? activeFileId : (openedFiles[0]?.file.id ?? null);
  return { openedFiles, activeFileId: active };
}

/** 构造本轮 prompt 的 General 上下文快照 (不可变; Renderer 只负责提交时的状态) */
export function generalContextOf(state: UiState): GeneralPromptContext {
  const active = state.openedFiles.find((t) => t.file.id === state.activeFileId) ?? null;
  return {
    activeFileId: active?.file.id ?? null,
    ...(active ? { activeFileName: active.file.name, activeFileKind: active.file.kind, activeFileRevision: active.file.revision } : {}),
    openedFileIds: state.openedFiles.map((t) => t.file.id),
    openedFiles: state.openedFiles.map((t) => ({ id: t.file.id, name: t.file.name, kind: t.file.kind, revision: t.file.revision })),
    ...(active?.activeSheetId || active?.activeSheetName
      ? { activeSheetId: active.activeSheetId ?? null, activeSheetName: active.activeSheetName ?? null }
      : {}),
    ...(state.selectionContext ? { selectionContext: state.selectionContext } : {}),
  };
}

export function reducer(state: UiState, action: Action): UiState {
  switch (action.type) {
    case "hello":
      // 新内核就绪: 防御性重置 busy/弹窗 (崩溃重启后不会卡死); trusted 驱动未信任横幅
      return {
        ...state,
        sessionFile: action.sessionFile,
        workspaceTrusted: action.trusted ?? state.workspaceTrusted,
        mode: action.mode ?? state.mode,
        libraryReady: action.libraryReady ?? state.libraryReady,
        busy: false,
        pendingConfirm: null,
        agentPhase: "idle",
        toolLabel: "",
        lastOutcome: null,
        turnUsage: null,
        turnUsageBase: null,
      };

    case "hello-meta":
      return { ...state, contextWindow: action.contextWindow ?? state.contextWindow };

    case "event": {
      const e = action.event;
      switch (e.type) {
        case "agent_start":
          return {
            ...state,
            busy: true,
            agentPhase: "idle",
            toolLabel: "",
            lastOutcome: null,
            turnUsage: null,
            turnUsageBase: state.usage,
            notices: state.notices.filter((n) => n.kind !== "error"),
          };
        case "message_delta": {
          const messages = [...state.messages];
          let msg = messages.find((m) => m.id === e.messageId);
          if (!msg) {
            msg = { id: e.messageId, role: "assistant", text: "", ts: Date.now(), toolCalls: [] };
            messages.push(msg);
          }
          if (msg.role === "assistant") msg = { ...msg, text: msg.text + e.delta };
          const idx = messages.findIndex((m) => m.id === e.messageId);
          messages[idx] = msg!;
          return { ...state, messages, streamingId: e.messageId, agentPhase: "output" };
        }
        case "thinking_delta": {
          // 流式期间消息可能还不存在 — 先创建占位, 让思考块立即展开渲染
          const messages = [...state.messages];
          if (!messages.some((m) => m.id === e.messageId)) {
            messages.push({ id: e.messageId, role: "assistant", text: "", ts: Date.now(), toolCalls: [] });
          }
          const prev = state.thinkingMap[e.messageId] ?? { text: "", done: false };
          return { ...state, messages, thinkingMap: { ...state.thinkingMap, [e.messageId]: { text: prev.text + e.delta, done: false } }, agentPhase: "thinking" };
        }
        case "message_complete": {
          // 思考/计划完成 → 折叠 (输出时展开, 完成收起)
          const thinkingMap = { ...state.thinkingMap };
          const t = thinkingMap[e.messageId];
          if (t) thinkingMap[e.messageId] = { ...t, done: true };
          return { ...state, thinkingMap, streamingId: null };
        }
        case "tool_call": {
          const cards = { ...state.cards };
          cards[e.toolCallId] = {
            id: e.toolCallId,
            tool: e.tool,
            summary: e.summary,
            params: e.params,
            status: "queued",
          };
          // 卡片归属: 关联发起调用的助手消息 (纯工具回复无文本时也要能建立消息占位)
          const messages = [...state.messages];
          let msg = messages.find((m) => m.id === e.messageId);
          if (!msg) {
            msg = { id: e.messageId, role: "assistant", text: "", ts: Date.now(), toolCalls: [] };
            messages.push(msg);
          }
          if (msg.role === "assistant" && !msg.toolCalls.some((t) => t.id === e.toolCallId)) {
            const idx = messages.findIndex((m) => m.id === e.messageId);
            messages[idx] = {
              ...msg,
              toolCalls: [
                ...msg.toolCalls,
                { id: e.toolCallId, tool: e.tool, params: e.params, summary: e.summary, status: "queued" },
              ],
            };
          }
          return { ...state, messages, cards, toolLabel: e.summary };
        }
        case "tool_status": {
          const card = state.cards[e.toolCallId];
          if (!card) return state;
          const now = Date.now();
          const terminal = e.status === "done" || e.status === "failed" || e.status === "rejected";
          const cards = {
            ...state.cards,
            [e.toolCallId]: {
              ...card,
              status: e.status,
              error: e.error ?? card.error,
              startedAt: e.status === "running" && !card.startedAt ? now : card.startedAt,
              endedAt: terminal ? now : card.endedAt,
            },
          };
          return { ...state, cards, agentPhase: e.status === "running" ? "tool" : state.agentPhase };
        }
        case "tool_result": {
          const card = state.cards[e.toolCallId];
          if (!card) return state;
          const cards = {
            ...state.cards,
            [e.toolCallId]: {
              ...card,
              result: { content: e.content, truncated: e.truncated },
              ...(e.changes && e.changes.length > 0 ? { changes: e.changes } : {}),
            },
          };
          return { ...state, cards };
        }
        case "confirm_request":
          return { ...state, pendingConfirm: e };

        case "subagent_event":
          return applySubagentEvent(state, e.toolCallId, e.event);

        case "code_exec_event":
          return applyCodeExecEvent(state, e.toolCallId, e.event);

        case "auto_approve":
          return { ...state, autoApprove: e.on };
        case "agent_done": {
          // usage 是会话累计值 → 与轮开始时的累计值做差, 得到本轮真实用量
          const base = state.turnUsageBase;
          const u = e.usage;
          const turnUsage: Usage = base
            ? {
                inputTokens: Math.max(0, u.inputTokens - base.inputTokens),
                outputTokens: Math.max(0, u.outputTokens - base.outputTokens),
                cacheRead: Math.max(0, (u.cacheRead ?? 0) - (base.cacheRead ?? 0)),
                cacheWrite: Math.max(0, (u.cacheWrite ?? 0) - (base.cacheWrite ?? 0)),
              }
            : {
                inputTokens: u.inputTokens,
                outputTokens: u.outputTokens,
                cacheRead: u.cacheRead ?? 0,
                cacheWrite: u.cacheWrite ?? 0,
              };
          return {
            ...state,
            busy: false,
            streamingId: null,
            agentPhase: "done",
            usage: u,
            turnUsage,
            turnUsageBase: u,
            lastOutcome: "done",
          };
        }
        case "interrupted": {
          const notices = [...state.notices, notice("warn", "已中断" + (e.partialMessage ? " — 保留了部分回复" : ""))];
          return { ...state, busy: false, streamingId: null, notices, agentPhase: "done", lastOutcome: "interrupted" };
        }
        case "error": {
          const text = e.retryable ? `${e.message} (可重试)` : e.message;
          // 错误是最终态: 内核不会补发 agent_done, 这里必须解除 busy, 否则输入区一直停在"停止"
          return {
            ...state,
            busy: false,
            streamingId: null,
            notices: [...state.notices, notice("error", text)],
            agentPhase: "error",
            lastOutcome: "error",
          };
        }
        case "compaction": {
          if (e.state === "started") {
            return { ...state, notices: [...state.notices, notice("info", "对话已很长, AI 正在整理早期内容 (原始记录仍保留)...")] };
          }
          const text =
            e.stage === "evicted"
              ? `🧹 ${e.summary ?? "已清理旧工具结果"}`
              : e.stage === "archived"
                ? `📦 已归档早期对话 (${e.foldedTurns ?? 0} 轮) — 原始记录仍保留`
                : e.stage === "merged"
                  ? "📦 早期归档已合并为压缩摘要 — 原始记录仍保留"
                  : `📦 早期内容已省略 (兜底截断) — 原始记录仍保留`;
          return { ...state, notices: [...state.notices, notice("compaction", text)] };
        }
        case "session_info":
          return {
            ...state,
            sessionFile: e.sessionFile,
            sessionTitle: e.title,
            usage: e.usage ?? state.usage,
            lastInput: e.lastInput ?? state.lastInput,
            contextWindow: e.contextWindow ?? state.contextWindow,
          };
        case "mcp_status":
          return { ...state, mcpServers: e.servers };
        default:
          return state;
      }
    }

    case "response": {
      const msg = action.msg;
      if (msg.ok) {
        const data = msg.data as
          | {
              session?: { messages: SessionMessage[]; title: string; sessionFile: string; usage?: Usage; lastInput?: number };
              sessions?: SessionListItem[];
              workspaces?: WorkspaceSummary[];
              skills?: SkillInfo[];
              servers?: McpServerInfo[];
            }
          | undefined;
        if (data?.session) {
          // resume / new_session: 清空重绘 (R7-2); usage/lastInput 从持久化恢复 (重启后不归零)
          // 历史工具卡片从会话消息重建 (结论/状态可见; 子代理结论作为工具结果持久化)
          const cards: Record<string, ToolCardState> = {};
          for (const m of data.session.messages) {
            if (m.role !== "assistant") continue;
            for (const tc of m.toolCalls) {
              cards[tc.id] = {
                id: tc.id,
                tool: tc.tool,
                summary: tc.summary,
                params: tc.params,
                status: tc.status,
                result: tc.result,
                changes: tc.changes,
              };
            }
          }
          return {
            ...state,
            messages: data.session.messages,
            sessionTitle: data.session.title,
            sessionFile: data.session.sessionFile,
            usage: data.session.usage ?? state.usage,
            lastInput: data.session.lastInput ?? state.lastInput,
            cards,
            thinkingMap: {},
            streamingId: null,
            busy: false,
            agentPhase: "idle",
            toolLabel: "",
            lastOutcome: null,
            turnUsage: null,
            turnUsageBase: null,
            pendingConfirm: null,
          };
        }
        if (data?.sessions) return { ...state, sessions: data.sessions };
        if (data?.workspaces) return { ...state, workspaces: data.workspaces };
        if (data?.skills) return { ...state, skills: data.skills };
        if (data?.servers) return { ...state, mcpServers: data.servers };
        return state;
      }
      return { ...state, notices: [...state.notices, notice("error", `请求失败: ${msg.error.message}`)] };
    }

    case "status":
      // 内核重启/崩溃恢复: 重置运行态 (busy/弹窗), 防止界面卡死
      if (action.status === "restarting" || action.status === "starting") {
        return { ...state, kernelStatus: action.status, kernelDetail: action.detail, busy: false, pendingConfirm: null };
      }
      return { ...state, kernelStatus: action.status, kernelDetail: action.detail };

    case "settings-loaded":
      return {
        ...state,
        settings: action.settings,
        mode: action.settings.mode === "coding" ? "coding" : action.settings.mode === "general" ? "general" : state.mode,
        // 关键: workspace 也来自 settings, 选完文件夹后据此切换到聊天页
        workspace: action.settings.workspace ?? state.workspace,
        model: activeProviderOf(action.settings)?.model ?? DEFAULT_MODEL,
        thinking: action.settings.thinkingLevel ?? DEFAULT_THINKING,
      };

    case "workspaces":
      return { ...state, workspaces: action.workspaces };

    case "skills":
      return { ...state, skills: action.skills };

    case "mcp-servers":
      return { ...state, mcpServers: action.servers };

    case "info-panel":
      return { ...state, infoPanel: action.panel };

    case "workspace-switching":
      // 立即切 workspace + 清空旧会话视图; 等 hello 后 resume/new_session
      return {
        ...state,
        workspace: action.path,
        pendingResume: action.resume ?? null,
        messages: [],
        cards: {},
        thinkingMap: {},
              pendingConfirm: null,
        sessionTitle: "",
        usage: null,
        lastInput: 0,
        turnUsage: null,
        turnUsageBase: null,
        lastOutcome: null,
        streamingId: null,
        busy: false,
      };

    case "workspace-switched":
      return { ...state, pendingResume: null };

    case "thinking":
      return { ...state, thinking: action.level };

    case "workspace-trusted":
      // 即时反馈; 主进程重启内核后 hello 会带着权威状态回来
      return { ...state, workspaceTrusted: action.trusted };

    case "set-settings-view":
      return { ...state, showSettings: action.on };

    case "sessions":
      return { ...state, sessions: action.sessions };

    case "local-user-msg": {
      const msg: SessionMessage = { id: `local-${++localSeq}`, role: "user", text: action.text, ts: Date.now() };
      return { ...state, messages: [...state.messages, msg] };
    }

    case "notice":
      return { ...state, notices: [...state.notices, action.notice] };

    case "confirm-resolved":
      return { ...state, pendingConfirm: null };


    case "auto-approve":
      return { ...state, autoApprove: action.on };

    case "dismiss-notice":
      return { ...state, notices: state.notices.filter((n) => n.id !== action.id) };

    // ---- General 模式 ----

    case "mode":
      return { ...state, mode: action.mode, pendingModeSwitch: null };

    case "library-ready":
      return { ...state, libraryReady: action.ready };

    case "files-loading":
      return { ...state, filesLoading: action.loading };

    case "files-loaded": {
      const live = action.files.filter((f) => !f.deletedAt);
      const trashFiles = action.files.filter((f) => !!f.deletedAt);
      const byId = new Map(live.map((f) => [f.id, f]));
      // 已打开 Tab: 刷新元数据 (保留 dirty/saving/工作表状态)
      const openedFiles = state.openedFiles
        .map((t) => {
          const file = byId.get(t.file.id);
          return file ? { ...t, file } : null;
        })
        .filter((t): t is OpenFileTab => t !== null);
      const activeFileId =
        state.activeFileId && openedFiles.some((t) => t.file.id === state.activeFileId)
          ? state.activeFileId
          : (openedFiles[0]?.file.id ?? null);
      return { ...state, files: live, trashFiles, openedFiles, activeFileId, filesLoading: false };
    }

    case "file-opened": {
      const existing = state.openedFiles.find((t) => t.file.id === action.file.id);
      const openedFiles = existing
        ? state.openedFiles.map((t) => (t.file.id === action.file.id ? { ...t, file: action.file } : t))
        : [...state.openedFiles, tabOf(action.file)];
      const selectionContext = state.selectionContext && state.selectionContext.fileId !== action.file.id ? null : state.selectionContext;
      return { ...state, openedFiles, activeFileId: action.file.id, selectionContext };
    }

    case "file-closed": {
      const idx = state.openedFiles.findIndex((t) => t.file.id === action.fileId);
      const openedFiles = state.openedFiles.filter((t) => t.file.id !== action.fileId);
      let activeFileId = state.activeFileId;
      if (activeFileId === action.fileId) {
        activeFileId = openedFiles[Math.min(Math.max(idx, 0), openedFiles.length - 1)]?.file.id ?? null;
      }
      const selectionContext = state.selectionContext?.fileId === action.fileId ? null : state.selectionContext;
      return { ...state, openedFiles, activeFileId, selectionContext };
    }

    case "active-file": {
      if (action.fileId === null) return { ...state, activeFileId: null, selectionContext: null };
      const existing = state.openedFiles.find((t) => t.file.id === action.fileId);
      if (!existing) {
        const file = state.files.find((f) => f.id === action.fileId);
        if (!file) return state;
        return { ...state, openedFiles: [...state.openedFiles, tabOf(file)], activeFileId: file.id, selectionContext: null };
      }
      const selectionContext = state.selectionContext?.fileId === action.fileId ? state.selectionContext : null;
      return { ...state, activeFileId: action.fileId, selectionContext };
    }

    case "file-updated": {
      const file = action.file;
      const files = state.files.some((f) => f.id === file.id) ? state.files.map((f) => (f.id === file.id ? file : f)) : state.files;
      const openedFiles = state.openedFiles.map((t) => (t.file.id === file.id ? { ...t, file } : t));
      // 内容产生新 revision → 旧选区失效 (不允许对旧版本选区继续操作)
      const selectionContext = state.selectionContext?.fileId === file.id && state.selectionContext.revision !== file.revision ? null : state.selectionContext;
      return { ...state, files, openedFiles, selectionContext };
    }

    case "file-dirty":
      return {
        ...state,
        openedFiles: state.openedFiles.map((t) => (t.file.id === action.fileId ? { ...t, dirty: action.dirty } : t)),
      };

    case "file-saving":
      return {
        ...state,
        openedFiles: state.openedFiles.map((t) => (t.file.id === action.fileId ? { ...t, saving: action.saving } : t)),
      };

    case "file-loading":
      return {
        ...state,
        openedFiles: state.openedFiles.map((t) => (t.file.id === action.fileId ? { ...t, loading: action.loading } : t)),
      };

    case "tab-sheet":
      return {
        ...state,
        openedFiles: state.openedFiles.map((t) =>
          t.file.id === action.fileId ? { ...t, activeSheetId: action.sheetId, activeSheetName: action.sheetName } : t,
        ),
      };

    case "general-layout":
      return {
        ...state,
        layout: {
          splitRatio: action.splitRatio !== undefined ? clampSplit(action.splitRatio) : state.layout.splitRatio,
          chatCollapsed: action.chatCollapsed !== undefined ? action.chatCollapsed : state.layout.chatCollapsed,
        },
      };

    case "selection":
      return { ...state, selectionContext: action.selection };

    case "general-restored": {
      if (!action.state) {
        return { ...state, missingFileIds: action.missing };
      }
      const { openedFiles, activeFileId } = rebuildTabs(state.files, action.state.openedFileIds, action.state.activeFileId, state.openedFiles);
      return {
        ...state,
        openedFiles,
        activeFileId,
        layout: { splitRatio: clampSplit(action.state.splitRatio), chatCollapsed: action.state.chatCollapsed === true },
        missingFileIds: action.missing,
        selectionContext: null,
      };
    }

    case "mode-switch-pending":
      return { ...state, pendingModeSwitch: action.mode };

    case "close-pending":
      return { ...state, pendingCloseFileId: action.fileId };
  }
}

export interface KiApp {
  state: UiState;
  send: (msg: unknown) => void;
  request: (type: string, extra?: Record<string, unknown>) => string;
  /** 带响应的 RPC (等待内核 response; 超时 reject) */
  requestAsync: <T = unknown>(type: string, extra?: Record<string, unknown>) => Promise<T>;
  confirm: (decision: ConfirmDecision) => void;

  sendPrompt: (text: string, generalContext?: GeneralPromptContext) => void;
  interrupt: () => void;
  refreshSessions: () => void;
  newSession: () => void;
  resumeSession: (file: string) => void;
  deleteSession: (file: string) => void;
  setAutoApprove: (on: boolean) => void;
  dismissNotice: (id: string) => void;
  toggleSettings: (on: boolean) => void;
  refreshSettings: () => void;
  setThinking: (level: ThinkingLevel) => void;
  /** 手动调用技能 (/skill:xxx) */
  invokeSkill: (name: string, task: string) => void;
  /** 手动压缩 (/compact; instructions = 聚焦要求) */
  compact: (instructions?: string) => void;
  /** 信息面板 (技能/命令列表) */
  openPanel: (panel: "skills" | "help" | "providers" | null) => void;
  /** 切换模型配置 (/model) */
  setActiveProvider: (id: string) => void;
  /** 保存配置列表 (设置页) */
  saveProviders: (providers: ProviderConfig[], activeProviderId?: string) => void;
  /** 保存 MCP 服务器列表 (v2-② Part2; 主进程热更新内核, 不重启) */
  saveMcpServers: (servers: McpServerConfig[]) => void;
  /** codemode 内测开关 (0005; 主进程重启内核, 工具集动态增删 run_code) */
  setCodemode: (on: boolean) => void;
  /** 设置当前工作空间信任 (v3-0003; 主进程重启内核使注入生效) */
  setWorkspaceTrust: (trusted: boolean) => void;
  /** 重连 MCP 服务器 (缺省 = 全部) */
  reconnectMcp: (id?: string) => void;
  /** 本地提示条 */
  notify: (text: string) => void;
  refreshWorkspaces: () => void;
  switchWorkspace: (path: string, resume?: string | "new" | null) => void;
  createWorkspace: () => Promise<void>;
  newSessionIn: (path: string) => void;
  deleteWorkspace: (path: string) => void;

  // ---- General 模式 (文件库工作区) ----
  /** 立即切换模式 (调用方已处理 dirty/运行中任务) */
  setMode: (mode: AppMode) => void;
  /** 带安全检查的模式切换 (运行中任务 / 未保存修改) */
  requestModeSwitch: (mode: AppMode) => void;
  resolveModeSwitch: (action: "save" | "discard" | "cancel") => Promise<void>;
  refreshFiles: () => Promise<LibraryFile[]>;
  importFiles: () => Promise<void>;
  exportFile: (fileId: string) => Promise<void>;
  createFile: (name: string, kind?: LibraryFileKind) => Promise<LibraryFile | null>;
  renameFile: (fileId: string, name: string) => Promise<void>;
  deleteFile: (fileId: string) => Promise<void>;
  restoreFile: (fileId: string) => Promise<void>;
  togglePinned: (fileId: string) => Promise<void>;
  openFile: (fileId: string) => Promise<void>;
  /** 关闭 Tab (dirty 时先弹确认) */
  requestCloseFile: (fileId: string) => void;
  resolveCloseFile: (action: "save" | "discard" | "cancel") => Promise<void>;
  activateFile: (fileId: string) => void;
  /** 文本编辑器草稿 (dirty 状态) */
  setDraft: (fileId: string, content: string, revision: number) => void;
  getDraft: (fileId: string) => FileDraft | null;
  dropDraft: (fileId: string) => void;
  saveTab: (fileId: string) => Promise<boolean>;
  saveAllDrafts: () => Promise<boolean>;
  discardAllDrafts: () => void;
  hasDirty: () => boolean;
  setSelection: (selection: SelectionContext | null) => void;
  updateLayout: (patch: { splitRatio?: number; chatCollapsed?: boolean }) => void;
  setTabSheet: (fileId: string, sheetId: string, sheetName: string) => void;
  refreshTab: (fileId: string) => Promise<void>;
  /** 回滚到历史 revision (旧内容写入新 revision, 历史不删除) */
  revertTab: (fileId: string, toRevision: number) => Promise<void>;
}

export function useKiApp(): KiApp {
  const [state, dispatch] = useReducer(reducer, initialState);
  const seqRef = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const pendingResumeRef = useRef<string | null>(null);
  const pendingDeleteRef = useRef<string | null>(null);
  /** 等 response 的请求 (requestAsync); 响应先匹配这里, 不当普通事件派发 */
  const pendingResponsesRef = useRef(new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }>());
  const asyncSeqRef = useRef(0);
  const lastHelloModeRef = useRef<AppMode | null>(null);
  const layoutTimerRef = useRef<number | null>(null);

  const send = useCallback((msg: unknown) => {
    void window.ki.send(msg);
  }, []);

  const request = useCallback((type: string, extra: Record<string, unknown> = {}) => {
    const id = `req-${++seqRef.current}`;
    send({ id, type, ...extra });
    return id;
  }, [send]);

  const requestAsync = useCallback(
    <T,>(type: string, extra: Record<string, unknown> = {}): Promise<T> => {
      const id = `async-${++asyncSeqRef.current}`;
      return new Promise<T>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          pendingResponsesRef.current.delete(id);
          reject(new Error(`请求超时: ${type}`));
        }, 30_000);
        pendingResponsesRef.current.set(id, { resolve: (v) => resolve(v as T), reject, timer });
        send({ id, type, ...extra });
      });
    },
    [send],
  );

  /** 拉取文件库列表 (含回收站; reducer 内拆分) */
  const fetchFiles = useCallback(async (): Promise<LibraryFile[]> => {
    dispatch({ type: "files-loading", loading: true });
    try {
      const data = await requestAsync<{ files?: LibraryFile[] }>("list_files", { includeDeleted: true });
      const files = data?.files ?? [];
      dispatch({ type: "files-loaded", files });
      return files;
    } catch (err) {
      dispatch({ type: "files-loading", loading: false });
      dispatch({ type: "notice", notice: notice("error", `读取文件库失败: ${err instanceof Error ? err.message : String(err)}`) });
      return [];
    }
  }, [requestAsync]);

  /** 恢复会话 (General 先拉文件列表, 再恢复 Tab/activeFile/布局) */
  const restoreSession = useCallback(
    async (target: string | "new" | null, mode: AppMode) => {
      try {
        if (mode === "general") await fetchFiles();
        const data =
          target === "new"
            ? await requestAsync<Record<string, unknown>>("new_session", {})
            : await requestAsync<Record<string, unknown>>("resume", target ? { sessionFile: target } : {});
        if (data && typeof data === "object" && "session" in data) {
          dispatch({ type: "response", msg: { id: "restore", type: "response", ok: true, data } as Response });
        }
        const general = (data as { general?: { state: GeneralWorkspaceState | null; missingFileIds?: string[] } } | undefined)
          ?.general;
        if (general) dispatch({ type: "general-restored", state: general.state, missing: general.missingFileIds ?? [] });
      } catch (err) {
        dispatch({
          type: "notice",
          notice: notice("error", `恢复会话失败: ${err instanceof Error ? err.message : String(err)}`),
        });
      }
    },
    [fetchFiles, requestAsync],
  );

  useEffect(() => {
    let resumed = false;
    let prevStatus: KernelStatus = "starting";

    const unsubEvent = window.ki.onEvent((msg) => {
      const m = msg as { type: string; sessionFile?: string; id?: string; contextWindow?: number } & Record<string, unknown>;
      if (m.type === "hello") {
        const helloMode: AppMode =
          m.mode === "coding" ? "coding" : m.mode === "general" ? "general" : stateRef.current.mode;
        const modeChanged = lastHelloModeRef.current !== null && lastHelloModeRef.current !== helloMode;
        lastHelloModeRef.current = helloMode;
        dispatch({
          type: "hello",
          sessionFile: String(m.sessionFile ?? ""),
          trusted: m.trusted as boolean | undefined,
          mode: helloMode,
          libraryReady: m.libraryReady === true,
        });
        dispatch({ type: "hello-meta", contextWindow: m.contextWindow });
        const target = pendingResumeRef.current;
        const forceRestore = !resumed || target !== null || modeChanged;
        if (forceRestore) {
          // 模式/工作空间切换后: 恢复目标模式会话; 首次启动: 恢复该模式最近会话
          pendingResumeRef.current = null;
          dispatch({ type: "workspace-switched" });
          void restoreSession(target, helloMode);
          request("list_sessions");
          request("list_workspaces");
          request("list_skills");
          request("list_mcp");
          resumed = true;
        } else if (helloMode === "general") {
          // 内核重启后的普通 hello: 刷新文件列表 (库可能被其他入口修改)
          void fetchFiles();
        }
        // 切换完成后删除旧工作空间 (RPC 保护: 不允许删活动空间)
        if (pendingDeleteRef.current) {
          const victim = pendingDeleteRef.current;
          pendingDeleteRef.current = null;
          request("delete_workspace", { workspace: victim });
          request("list_workspaces");
        }
        return;
      }
      if (m.type === "response") {
        // 先匹配主进程/渲染层发起的待响应请求 (不当普通事件展示)
        const pendingEntry = m.id ? pendingResponsesRef.current.get(m.id) : undefined;
        if (pendingEntry) {
          pendingResponsesRef.current.delete(m.id!);
          window.clearTimeout(pendingEntry.timer);
          const res = m as unknown as Response;
          if (res.ok) pendingEntry.resolve(res.data);
          else pendingEntry.reject(new Error(res.error.message));
          return;
        }
        dispatch({ type: "response", msg: m as unknown as Response });
        return;
      }
      dispatch({ type: "event", event: msg as AgentEvent });
      // 会话信息变化 (标题更新等) → 刷新侧边栏工作空间树
      if ((msg as AgentEvent).type === "session_info") request("list_workspaces");
    });

    const unsubStatus = window.ki.onStatus((status, detail) => {
      dispatch({ type: "status", status, detail });
      // 就绪/恢复: 短暂提示后自动消失 (Bug 1: 启动横幅不再永远挂着)
      if (status === "running" && prevStatus !== "running") {
        const text = prevStatus === "restarting" ? "🔗 连接已恢复" : "✅ AI 引擎已就绪";
        const n: Notice = { id: crypto.randomUUID(), kind: "info", text };
        dispatch({ type: "notice", notice: n });
        setTimeout(() => dispatch({ type: "dismiss-notice", id: n.id }), 3000);
      }
      prevStatus = status;
    });

    void window.ki.getSettings().then((s) => dispatch({ type: "settings-loaded", settings: s }));

    // 告知主进程: 事件订阅已就绪 → 冲掉启动期缓冲 (内核 hello 常在渲染层加载完成前到达)
    void window.ki.ready();

    // StrictMode 开发模式会 mount 两次: 必须清理订阅, 否则事件重复派发
    return () => {
      unsubEvent();
      unsubStatus();
    };
  }, [fetchFiles, request, restoreSession]);

  const confirm = useCallback(
    (decision: ConfirmDecision) => {
      const pending = state.pendingConfirm;
      if (pending) {
        send({ id: `req-${++seqRef.current}`, type: "confirm_answer", confirmId: pending.confirmId, decision });
        dispatch({ type: "confirm-resolved" });
        if (decision === "allow_session") dispatch({ type: "auto-approve", on: true });
      }
    },
    [state.pendingConfirm, send],
  );

  /** 计划确认: 发送 RPC 并清除计划卡片 (拒绝同样清除, 内核终止本轮) */
  const sendPrompt = useCallback(
    (text: string, generalContext?: GeneralPromptContext) => {
      dispatch({ type: "local-user-msg", text });
      request("prompt", { text, ...(generalContext ? { generalContext } : {}) });
    },
    [request, dispatch],
  );

  const interrupt = useCallback(() => request("interrupt"), [request]);
  const refreshSessions = useCallback(() => request("list_sessions"), [request]);
  /** 刷新工作空间树 */
  const refreshWorkspaces = useCallback(() => {
    request("list_workspaces");
  }, [request]);
  const newSession = useCallback(() => {
    if (stateRef.current.busy) {
      dispatch({ type: "notice", notice: notice("info", "当前任务正在运行，请先停止再新建会话") });
      return;
    }
    request("new_session");
    refreshWorkspaces();
  }, [request, refreshWorkspaces]);
  const resumeSession = useCallback(
    (file: string) => {
      if (stateRef.current.busy) {
        dispatch({ type: "notice", notice: notice("info", "当前任务正在运行，请先停止再切换会话") });
        return;
      }
      request("resume", { sessionFile: file });
      refreshWorkspaces();
    },
    [request, refreshWorkspaces],
  );
  const deleteSession = useCallback(
    (file: string) => {
      request("delete_session", { sessionFile: file });
      refreshWorkspaces();
    },
    [request, refreshWorkspaces],
  );

  const setAutoApprove = useCallback((on: boolean) => request("set_auto_approve", { on }), [request]);
  const dismissNotice = useCallback((id: string) => dispatch({ type: "dismiss-notice", id }), []);
  const toggleSettings = useCallback((on: boolean) => dispatch({ type: "set-settings-view", on }), []);
  /** 重新读取设置 (Onboarding 选完文件夹后调用, 触发 workspace 状态更新) */
  const refreshSettings = useCallback(() => {
    void window.ki.getSettings().then((s) => dispatch({ type: "settings-loaded", settings: s }));
  }, []);
  /** 思考级别 (RPC set_thinking 实时生效 + 持久化到 settings) */
  const setThinking = useCallback(
    (level: ThinkingLevel) => {
      dispatch({ type: "thinking", level });
      request("set_thinking", { level });
      // 持久化: 重启后保持 (不触发内核重启 — main 的 settings:set 已排除 thinkingLevel)
      void window.ki.setSettings({ thinkingLevel: level });
    },
    [request],
  );

  /** 技能调用 (/skill:xxx): 本地显示原命令, 内核展开指令并执行 */
  const invokeSkill = useCallback(
    (name: string, task: string) => {
      dispatch({ type: "local-user-msg", text: `/skill:${name}${task ? ` ${task}` : ""}` });
      request("invoke_skill", { name, task });
    },
    [request],
  );

  /** 手动压缩 (/compact) */
  const compact = useCallback((instructions?: string) => request("compact", instructions ? { instructions } : {}), [request]);

  const openPanel = useCallback(
    (panel: "skills" | "help" | "providers" | null) => dispatch({ type: "info-panel", panel }),
    [],
  );

  /** 切换当前模型配置 (/model 选择): 主进程重启内核 → 同步设置 */
  const setActiveProvider = useCallback(
    (id: string) => {
      if (stateRef.current.busy) {
        dispatch({ type: "notice", notice: notice("info", "当前任务正在运行，结束后再切换模型") });
        return;
      }
      // 切模型会重启内核; 锁住当前会话, 否则 hello 后默认 resume 到"最新会话"
      if (stateRef.current.sessionFile) pendingResumeRef.current = stateRef.current.sessionFile;
      void window.ki.setSettings({ activeProviderId: id }).then(() => {
        void window.ki.getSettings().then((s) => dispatch({ type: "settings-loaded", settings: s }));
      });
    },
    [],
  );

  /** 保存配置列表 (设置页增删改) */
  const saveProviders = useCallback(
    (providers: ProviderConfig[], activeProviderId?: string) => {
      void window.ki.setSettings({ providers, ...(activeProviderId ? { activeProviderId } : {}) }).then(() => {
        void window.ki.getSettings().then((s) => dispatch({ type: "settings-loaded", settings: s }));
      });
    },
    [],
  );

  /** 保存 MCP 服务器 (主进程写配置 + set_mcp_servers 热更新; 状态由 mcp_status 事件回推) */
  const saveMcpServers = useCallback(
    (servers: McpServerConfig[]) => {
      void window.ki.setSettings({ mcpServers: servers }).then(() => {
        void window.ki.getSettings().then((s) => dispatch({ type: "settings-loaded", settings: s }));
      });
    },
    [],
  );

  /** MCP 重连 (缺省全部) */
  const reconnectMcp = useCallback((id?: string) => request("mcp_reconnect", id ? { serverId: id } : {}), [request]);

  /** codemode 内测开关 (0005): 保存设置 → 主进程重启内核 → 刷新设置 */
  const setCodemode = useCallback((on: boolean) => {
    if (stateRef.current.busy) {
      dispatch({ type: "notice", notice: notice("info", "当前任务正在运行，结束后再修改该设置") });
      return;
    }
    if (stateRef.current.sessionFile) pendingResumeRef.current = stateRef.current.sessionFile;
    void window.ki.setSettings({ codemode: on }).then(() => {
      void window.ki.getSettings().then((s) => dispatch({ type: "settings-loaded", settings: s }));
    });
  }, []);

  /** 设置当前工作空间信任 (v3-0003): 主进程保存并重启内核, hello 带回新状态 */
  const setWorkspaceTrust = useCallback((trusted: boolean) => {
    const ws = stateRef.current.workspace;
    if (!ws) return;
    if (stateRef.current.busy) {
      dispatch({ type: "notice", notice: notice("info", "当前任务正在运行，结束后再修改信任状态") });
      return;
    }
    if (stateRef.current.sessionFile) pendingResumeRef.current = stateRef.current.sessionFile;
    dispatch({ type: "workspace-trusted", trusted });
    void window.ki.setWorkspaceTrust(ws, trusted);
  }, []);

  const notify = useCallback(
    (text: string) => dispatch({ type: "notice", notice: notice("info", text) }),
    [],
  );

  /** 切换工作空间: 主进程重启内核 → hello → 恢复目标会话 */
  const switchWorkspace = useCallback(
    (path: string, resume?: string | null) => {
      if (stateRef.current.busy) {
        dispatch({ type: "notice", notice: notice("info", "当前任务正在运行，请先停止再切换工作空间") });
        return;
      }
      pendingResumeRef.current = resume ?? null;
      dispatch({ type: "workspace-switching", path, resume });
      void window.ki.switchWorkspace(path);
    },
    [],
  );

  /** 创建新的工作空间 (文件夹选择器) */
  const createWorkspace = useCallback(async () => {
    if (stateRef.current.busy) {
      dispatch({ type: "notice", notice: notice("info", "当前任务正在运行，请先停止再切换工作空间") });
      return;
    }
    const ws = await window.ki.pickWorkspace();
    if (ws) {
      dispatch({ type: "workspace-switching", path: ws, resume: null });
      pendingResumeRef.current = null;
      dispatch({ type: "settings-loaded", settings: await window.ki.getSettings() });
      refreshWorkspaces();
    }
  }, [refreshWorkspaces]);

  /** 在指定工作空间开新会话 (非当前空间先切换) */
  const newSessionIn = useCallback(
    (path: string) => {
      if (path === stateRef.current?.workspace) {
        newSession();
      } else {
        switchWorkspace(path, "new");
      }
    },
    [newSession, switchWorkspace],
  );

  /** 删除工作空间: 活跃空间先切走 (hello 后删), 其余直接删 */
  const deleteWorkspace = useCallback(
    (path: string) => {
      if (path === stateRef.current?.workspace) {
        pendingDeleteRef.current = path;
        const others = (stateRef.current?.workspaces ?? []).filter((w) => w.workspace !== path);
        if (others.length > 0) {
          switchWorkspace(others[0]!.workspace, null);
        } else {
          // 没有其他空间 → 清空工作空间 (回 Onboarding)
          void window.ki.setSettings({ workspace: null }).then(() => refreshSettings());
        }
      } else {
        request("delete_workspace", { workspace: path });
        refreshWorkspaces();
      }
    },
    [switchWorkspace, request, refreshWorkspaces, refreshSettings],
  );

  // ============ General 模式 (文件库工作区) ============

  /** 立即切换模式 (调用方已处理 dirty / 运行中任务) */
  const applyMode = useCallback((next: AppMode) => {
    dispatch({ type: "mode", mode: next });
    dispatch({ type: "mode-switch-pending", mode: null });
    void window.ki
      .setMode(next)
      .then(() => window.ki.getSettings())
      .then((s) => dispatch({ type: "settings-loaded", settings: s }))
      .catch((err) => {
        dispatch({ type: "notice", notice: notice("error", `切换模式失败: ${err instanceof Error ? err.message : String(err)}`) });
      });
  }, []);

  const hasDirty = useCallback(() => drafts.size > 0, []);

  const setDraft = useCallback((fileId: string, content: string, revision: number) => {
    const prev = drafts.get(fileId);
    if (prev && prev.content === content) return;
    drafts.set(fileId, { content, revision });
    dispatch({ type: "file-dirty", fileId, dirty: true });
    void window.ki.setDirtyCount(dirtyCount());
  }, []);

  const dropDraft = useCallback((fileId: string) => {
    if (!drafts.delete(fileId)) return;
    dispatch({ type: "file-dirty", fileId, dirty: false });
    void window.ki.setDirtyCount(dirtyCount());
  }, []);

  const getDraft = useCallback((fileId: string): FileDraft | null => {
    const draft = drafts.get(fileId);
    return draft ? { ...draft } : null;
  }, []);

  const saveTab = useCallback(
    async (fileId: string): Promise<boolean> => {
      const draft = drafts.get(fileId);
      if (!draft) return true;
      dispatch({ type: "file-saving", fileId, saving: true });
      try {
        const data = await requestAsync<{ file?: LibraryFile }>("save_file_content", {
          fileId,
          content: draft.content,
          expectedRevision: draft.revision,
        });
        if (data?.file) dispatch({ type: "file-updated", file: data.file });
        drafts.delete(fileId);
        dispatch({ type: "file-dirty", fileId, dirty: false });
        void window.ki.setDirtyCount(dirtyCount());
        return true;
      } catch (err) {
        // 保留草稿 (dirty) — 版本冲突时先重新打开文件
        dispatch({
          type: "notice",
          notice: notice("error", `保存失败: ${err instanceof Error ? err.message : String(err)}`),
        });
        return false;
      } finally {
        dispatch({ type: "file-saving", fileId, saving: false });
      }
    },
    [requestAsync],
  );

  const saveAllDrafts = useCallback(async (): Promise<boolean> => {
    let ok = true;
    for (const fileId of [...drafts.keys()]) {
      if (!(await saveTab(fileId))) ok = false;
    }
    return ok;
  }, [saveTab]);

  const discardAllDrafts = useCallback(() => {
    for (const fileId of [...drafts.keys()]) dispatch({ type: "file-dirty", fileId, dirty: false });
    drafts.clear();
    void window.ki.setDirtyCount(0);
  }, []);

  const requestModeSwitch = useCallback(
    (next: AppMode) => {
      if (next === stateRef.current.mode) return;
      if (stateRef.current.busy) {
        dispatch({ type: "notice", notice: notice("info", "当前任务正在运行，请先停止再切换模式") });
        return;
      }
      if (drafts.size > 0) {
        dispatch({ type: "mode-switch-pending", mode: next });
        return;
      }
      applyMode(next);
    },
    [applyMode],
  );

  const resolveModeSwitch = useCallback(
    async (action: "save" | "discard" | "cancel") => {
      const target = stateRef.current.pendingModeSwitch;
      if (!target) return;
      if (action === "cancel") {
        dispatch({ type: "mode-switch-pending", mode: null });
        return;
      }
      if (action === "discard") {
        discardAllDrafts();
        applyMode(target);
        return;
      }
      if (await saveAllDrafts()) applyMode(target);
    },
    [applyMode, discardAllDrafts, saveAllDrafts],
  );

  const refreshFiles = useCallback(() => fetchFiles(), [fetchFiles]);

  const openFile = useCallback(
    async (fileId: string) => {
      try {
        await requestAsync("mark_opened", { fileId });
        const data = await requestAsync<{ file?: LibraryFile }>("get_file", { fileId });
        if (!data?.file) throw new Error("文件不存在");
        dispatch({ type: "file-opened", file: data.file });
        const ids = stateRef.current.openedFiles.map((t) => t.file.id);
        if (!ids.includes(fileId)) ids.push(fileId);
        request("set_open_files", { fileIds: ids });
        request("set_active_file", { fileId });
      } catch (err) {
        dispatch({ type: "notice", notice: notice("error", `打开文件失败: ${err instanceof Error ? err.message : String(err)}`) });
      }
    },
    [requestAsync, request],
  );

  /** 真正关闭 Tab (不检查 dirty) + 同步会话绑定 */
  const closeNow = useCallback(
    (fileId: string) => {
      const ids = stateRef.current.openedFiles.filter((t) => t.file.id !== fileId).map((t) => t.file.id);
      const currentActive = stateRef.current.activeFileId;
      dispatch({ type: "file-closed", fileId });
      request("set_open_files", { fileIds: ids });
      request("set_active_file", { fileId: currentActive === fileId ? (ids[0] ?? null) : currentActive });
    },
    [request],
  );

  const requestCloseFile = useCallback(
    (fileId: string) => {
      const tab = stateRef.current.openedFiles.find((t) => t.file.id === fileId);
      if (tab?.dirty || drafts.has(fileId)) {
        dispatch({ type: "close-pending", fileId });
        return;
      }
      closeNow(fileId);
    },
    [closeNow],
  );

  const resolveCloseFile = useCallback(
    async (action: "save" | "discard" | "cancel") => {
      const fileId = stateRef.current.pendingCloseFileId;
      if (!fileId) return;
      if (action === "cancel") {
        dispatch({ type: "close-pending", fileId: null });
        return;
      }
      if (action === "save" && !(await saveTab(fileId))) return;
      if (action === "discard") dropDraft(fileId);
      dispatch({ type: "close-pending", fileId: null });
      closeNow(fileId);
    },
    [closeNow, dropDraft, saveTab],
  );

  const activateFile = useCallback(
    (fileId: string) => {
      dispatch({ type: "active-file", fileId });
      const tab = stateRef.current.openedFiles.find((t) => t.file.id === fileId);
      request("set_active_file", {
        fileId,
        ...(tab?.activeSheetId ? { sheetId: tab.activeSheetId } : {}),
        ...(tab?.activeSheetName ? { sheetName: tab.activeSheetName } : {}),
      });
    },
    [request],
  );

  const setSelection = useCallback((selection: SelectionContext | null) => {
    if (selection && selection.fileId !== stateRef.current.activeFileId) return;
    dispatch({ type: "selection", selection });
  }, []);

  const updateLayout = useCallback(
    (patch: { splitRatio?: number; chatCollapsed?: boolean }) => {
      dispatch({ type: "general-layout", ...patch });
      if (layoutTimerRef.current !== null) window.clearTimeout(layoutTimerRef.current);
      layoutTimerRef.current = window.setTimeout(() => {
        const l = stateRef.current.layout;
        request("set_workspace_layout", { splitRatio: l.splitRatio, chatCollapsed: l.chatCollapsed });
      }, 350);
    },
    [request],
  );

  const setTabSheet = useCallback(
    (fileId: string, sheetId: string, sheetName: string) => {
      dispatch({ type: "tab-sheet", fileId, sheetId, sheetName });
      request("set_active_file", { fileId, sheetId, sheetName });
    },
    [request],
  );

  const refreshTab = useCallback(
    async (fileId: string) => {
      try {
        const data = await requestAsync<{ file?: LibraryFile }>("get_file", { fileId });
        if (data?.file) dispatch({ type: "file-updated", file: data.file });
      } catch {
        /* 忽略: 下次刷新列表会同步 */
      }
    },
    [requestAsync],
  );

  /** 回滚到历史 revision (旧内容写入新 revision; 历史版本仍可再恢复) */
  const revertTab = useCallback(
    async (fileId: string, toRevision: number) => {
      try {
        const data = await requestAsync<{ file?: LibraryFile }>("revert_file", { fileId, toRevision });
        if (data?.file) {
          dispatch({ type: "file-updated", file: data.file });
          await fetchFiles();
          dispatch({
            type: "notice",
            notice: notice("info", `已恢复到 revision ${toRevision} (新版本 revision ${data.file.revision})`),
          });
        }
      } catch (err) {
        dispatch({
          type: "notice",
          notice: notice("error", `恢复历史版本失败: ${err instanceof Error ? err.message : String(err)}`),
        });
      }
    },
    [fetchFiles, requestAsync],
  );

  const importFiles = useCallback(async () => {
    try {
      const files = await window.ki.importFiles();
      if (!files) return; // 取消
      await fetchFiles();
      for (const f of files) dispatch({ type: "file-opened", file: f });
      if (files[0]) {
        void openFile(files[0].id);
        dispatch({ type: "notice", notice: notice("info", `已导入 ${files.length} 个文件到 KI 文件库`) });
      }
    } catch (err) {
      dispatch({ type: "notice", notice: notice("error", `导入失败: ${err instanceof Error ? err.message : String(err)}`) });
    }
  }, [fetchFiles, openFile]);

  const exportFile = useCallback(
    async (fileId: string) => {
      try {
        const ok = await window.ki.exportFile(fileId);
        if (ok) dispatch({ type: "notice", notice: notice("info", "已导出到选定位置") });
      } catch (err) {
        dispatch({ type: "notice", notice: notice("error", `导出失败: ${err instanceof Error ? err.message : String(err)}`) });
      }
    },
    [],
  );

  const createFile = useCallback(
    async (name: string, kind?: LibraryFileKind): Promise<LibraryFile | null> => {
      try {
        const data = await requestAsync<{ file?: LibraryFile }>("create_file", { name, ...(kind ? { kind } : {}) });
        if (data?.file) {
          await fetchFiles();
          dispatch({ type: "file-opened", file: data.file });
          const ids = stateRef.current.openedFiles.map((t) => t.file.id);
          if (!ids.includes(data.file.id)) ids.push(data.file.id);
          request("set_open_files", { fileIds: ids });
          request("set_active_file", { fileId: data.file.id });
          return data.file;
        }
      } catch (err) {
        dispatch({ type: "notice", notice: notice("error", `新建失败: ${err instanceof Error ? err.message : String(err)}`) });
      }
      return null;
    },
    [fetchFiles, requestAsync, request],
  );

  const renameFile = useCallback(
    async (fileId: string, name: string) => {
      try {
        const data = await requestAsync<{ file?: LibraryFile }>("rename_file", { fileId, name });
        if (data?.file) dispatch({ type: "file-updated", file: data.file });
        await fetchFiles();
      } catch (err) {
        dispatch({ type: "notice", notice: notice("error", `重命名失败: ${err instanceof Error ? err.message : String(err)}`) });
      }
    },
    [fetchFiles, requestAsync],
  );

  const deleteFile = useCallback(
    async (fileId: string) => {
      try {
        await requestAsync("delete_file", { fileId });
        await fetchFiles();
        if (stateRef.current.openedFiles.some((t) => t.file.id === fileId)) closeNow(fileId);
        dispatch({ type: "notice", notice: notice("info", "已移入回收站 (可在首页回收站恢复)") });
      } catch (err) {
        dispatch({ type: "notice", notice: notice("error", `删除失败: ${err instanceof Error ? err.message : String(err)}`) });
      }
    },
    [closeNow, fetchFiles, requestAsync],
  );

  const restoreFile = useCallback(
    async (fileId: string) => {
      try {
        await requestAsync("restore_file", { fileId });
        await fetchFiles();
      } catch (err) {
        dispatch({ type: "notice", notice: notice("error", `恢复失败: ${err instanceof Error ? err.message : String(err)}`) });
      }
    },
    [fetchFiles, requestAsync],
  );

  const togglePinned = useCallback(
    async (fileId: string, pinned?: boolean) => {
      const current = stateRef.current.files.find((f) => f.id === fileId)?.pinned === true;
      try {
        await requestAsync("set_pinned", { fileId, pinned: pinned ?? !current });
        await fetchFiles();
      } catch (err) {
        dispatch({ type: "notice", notice: notice("error", `更新收藏失败: ${err instanceof Error ? err.message : String(err)}`) });
      }
    },
    [fetchFiles, requestAsync],
  );

  return {
    state,
    send,
    request,
    requestAsync,
    confirm,
    sendPrompt,
    interrupt,
    refreshSessions,
    newSession,
    resumeSession,
    deleteSession,
    setAutoApprove,
    dismissNotice,
    toggleSettings,
    refreshSettings,
    setThinking,
    invokeSkill,
    compact,
    openPanel,
    notify,
    setActiveProvider,
    saveProviders,
    saveMcpServers,
    reconnectMcp,
    setCodemode,
    setWorkspaceTrust,
    refreshWorkspaces,
    switchWorkspace,
    createWorkspace,
    newSessionIn,
    deleteWorkspace,
    setMode: applyMode,
    requestModeSwitch,
    resolveModeSwitch,
    refreshFiles,
    importFiles,
    exportFile,
    createFile,
    renameFile,
    deleteFile,
    restoreFile,
    togglePinned,
    openFile,
    requestCloseFile,
    resolveCloseFile,
    activateFile,
    setDraft,
    getDraft,
    dropDraft,
    saveTab,
    saveAllDrafts,
    discardAllDrafts,
    hasDirty,
    setSelection,
    updateLayout,
    setTabSheet,
    refreshTab,
    revertTab,
  };
}
