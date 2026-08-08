import { useEffect, useReducer, useRef, useCallback } from "react";
import type {
  AgentEvent,
  ConfirmDecision,
  Response,
  SessionMessage,
  ThinkingLevel,
  ToolName,
  Usage,
} from "@ki/shared";
import type { KernelStatus, KiSettings } from "../../shared/bridge.js";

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
  /** 当前会话累计 token 用量 (session_info 上报, 供上下文占用条) */
  usage: Usage | null;
  /** 上下文窗口大小 (hello 上报) */
  contextWindow: number;
  /** 当前模型 (settings.model) */
  model: string;
  /** 思考级别 */
  thinking: ThinkingLevel;
}

const DEFAULT_MODEL = "claude-sonnet-4-5";
const DEFAULT_THINKING: ThinkingLevel = "medium";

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
  contextWindow: 200_000,
  model: DEFAULT_MODEL,
  thinking: DEFAULT_THINKING,
};

export type Action =
  | { type: "event"; event: AgentEvent }
  | { type: "hello"; sessionFile: string }
  | { type: "hello-meta"; contextWindow?: number }
  | { type: "response"; msg: Response }
  | { type: "status"; status: KernelStatus; detail?: string }
  | { type: "settings-loaded"; settings: KiSettings }
  | { type: "set-settings-view"; on: boolean }
  | { type: "sessions"; sessions: SessionListItem[] }
  | { type: "local-user-msg"; text: string }
  | { type: "notice"; notice: Notice }
  | { type: "thinking"; level: ThinkingLevel }
  | { type: "confirm-resolved" }
  | { type: "auto-approve"; on: boolean }
  | { type: "dismiss-notice"; id: string };

const notice = (kind: Notice["kind"], text: string): Notice => ({
  id: crypto.randomUUID(),
  kind,
  text,
});

let localSeq = 0;

export function reducer(state: UiState, action: Action): UiState {
  switch (action.type) {
    case "hello":
      return { ...state, sessionFile: action.sessionFile };

    case "hello-meta":
      return { ...state, contextWindow: action.contextWindow ?? state.contextWindow };

    case "event": {
      const e = action.event;
      switch (e.type) {
        case "agent_start":
          return { ...state, busy: true, notices: state.notices.filter((n) => n.kind !== "error") };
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
          return { ...state, messages, streamingId: e.messageId };
        }
        case "message_complete":
          return { ...state, streamingId: null };
        case "tool_call": {
          const cards = { ...state.cards };
          cards[e.toolCallId] = {
            id: e.toolCallId,
            tool: e.tool,
            summary: e.summary,
            params: e.params,
            status: "queued",
          };
          return { ...state, cards };
        }
        case "tool_status": {
          const card = state.cards[e.toolCallId];
          if (!card) return state;
          const cards = {
            ...state.cards,
            [e.toolCallId]: { ...card, status: e.status, error: e.error ?? card.error },
          };
          return { ...state, cards };
        }
        case "tool_result": {
          const card = state.cards[e.toolCallId];
          if (!card) return state;
          const cards = {
            ...state.cards,
            [e.toolCallId]: { ...card, result: { content: e.content, truncated: e.truncated } },
          };
          return { ...state, cards };
        }
        case "confirm_request":
          return { ...state, pendingConfirm: e };
        case "auto_approve":
          return { ...state, autoApprove: e.on };
        case "agent_done":
          return { ...state, busy: false, streamingId: null };
        case "interrupted": {
          const notices = [...state.notices, notice("warn", "已中断" + (e.partialMessage ? " — 保留了部分回复" : ""))];
          return { ...state, busy: false, streamingId: null, notices };
        }
        case "error": {
          const text = e.retryable ? `${e.message} (可重试)` : e.message;
          return { ...state, notices: [...state.notices, notice("error", text)] };
        }
        case "compaction": {
          if (e.state === "started") {
            return { ...state, notices: [...state.notices, notice("info", "对话已很长, AI 正在压缩早期内容 (原始记录仍保留)...")] };
          }
          const text = `📦 早期对话已压缩 (${e.foldedTurns ?? 0} 轮) — 原始记录仍保留`;
          return { ...state, notices: [...state.notices, notice("compaction", text)] };
        }
        case "session_info":
          return {
            ...state,
            sessionFile: e.sessionFile,
            sessionTitle: e.title,
            usage: e.usage ?? state.usage,
            contextWindow: e.contextWindow ?? state.contextWindow,
          };
        default:
          return state;
      }
    }

    case "response": {
      const msg = action.msg;
      if (msg.ok) {
        const data = msg.data as { session?: { messages: SessionMessage[]; title: string; sessionFile: string }; sessions?: SessionListItem[] } | undefined;
        if (data?.session) {
          // resume / new_session: 清空重绘 (R7-2)
          return {
            ...state,
            messages: data.session.messages,
            sessionTitle: data.session.title,
            sessionFile: data.session.sessionFile,
            cards: {},
            streamingId: null,
            busy: false,
          };
        }
        if (data?.sessions) return { ...state, sessions: data.sessions };
        return state;
      }
      return { ...state, notices: [...state.notices, notice("error", `请求失败: ${msg.error.message}`)] };
    }

    case "status":
      return { ...state, kernelStatus: action.status, kernelDetail: action.detail };

    case "settings-loaded":
      return {
        ...state,
        settings: action.settings,
        // 关键: workspace 也来自 settings, 选完文件夹后据此切换到聊天页
        workspace: action.settings.workspace ?? state.workspace,
        model: action.settings.model ?? DEFAULT_MODEL,
      };

    case "thinking":
      return { ...state, thinking: action.level };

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
  }
}

export interface KiApp {
  state: UiState;
  send: (msg: unknown) => void;
  request: (type: string, extra?: Record<string, unknown>) => string;
  confirm: (decision: ConfirmDecision) => void;
  sendPrompt: (text: string) => void;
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
}

export function useKiApp(): KiApp {
  const [state, dispatch] = useReducer(reducer, initialState);
  const seqRef = useRef(0);

  const send = useCallback((msg: unknown) => {
    void window.ki.send(msg);
  }, []);

  const request = useCallback((type: string, extra: Record<string, unknown> = {}) => {
    const id = `req-${++seqRef.current}`;
    send({ id, type, ...extra });
    return id;
  }, [send]);

  useEffect(() => {
    let resumed = false;
    let prevStatus: KernelStatus = "starting";

    const unsubEvent = window.ki.onEvent((msg) => {
      const m = msg as { type: string; sessionFile?: string; id?: string; contextWindow?: number } & Record<string, unknown>;
      if (m.type === "hello") {
        dispatch({ type: "hello", sessionFile: String(m.sessionFile ?? "") });
        dispatch({ type: "hello-meta", contextWindow: m.contextWindow });
        if (!resumed) {
          resumed = true;
          // R7-2: 请求完整会话, 清空重绘
          request("resume");
          request("list_sessions");
        }
        return;
      }
      if (m.type === "response") {
        dispatch({ type: "response", msg: m as unknown as Response });
        return;
      }
      dispatch({ type: "event", event: msg as AgentEvent });
      // 会话信息变化 (标题更新等) → 刷新侧边栏列表
      if ((msg as AgentEvent).type === "session_info") request("list_sessions");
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

    // StrictMode 开发模式会 mount 两次: 必须清理订阅, 否则事件重复派发
    return () => {
      unsubEvent();
      unsubStatus();
    };
  }, [request, send]);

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

  const sendPrompt = useCallback(
    (text: string) => {
      dispatch({ type: "local-user-msg", text });
      request("prompt", { text });
    },
    [request, dispatch],
  );

  const interrupt = useCallback(() => request("interrupt"), [request]);
  const refreshSessions = useCallback(() => request("list_sessions"), [request]);
  const newSession = useCallback(() => {
    request("new_session");
    request("list_sessions");
  }, [request]);
  const resumeSession = useCallback(
    (file: string) => {
      request("resume", { sessionFile: file });
      request("list_sessions");
    },
    [request],
  );
  const deleteSession = useCallback(
    (file: string) => {
      request("delete_session", { sessionFile: file });
      request("list_sessions");
    },
    [request],
  );
  const setAutoApprove = useCallback((on: boolean) => request("set_auto_approve", { on }), [request]);
  const dismissNotice = useCallback((id: string) => dispatch({ type: "dismiss-notice", id }), []);
  const toggleSettings = useCallback((on: boolean) => dispatch({ type: "set-settings-view", on }), []);
  /** 重新读取设置 (Onboarding 选完文件夹后调用, 触发 workspace 状态更新) */
  const refreshSettings = useCallback(() => {
    void window.ki.getSettings().then((s) => dispatch({ type: "settings-loaded", settings: s }));
  }, []);
  /** 思考级别 (RPC set_thinking, 下次生成生效) */
  const setThinking = useCallback(
    (level: ThinkingLevel) => {
      dispatch({ type: "thinking", level });
      request("set_thinking", { level });
    },
    [request],
  );

  return { state, send, request, confirm, sendPrompt, interrupt, refreshSessions, newSession, resumeSession, deleteSession, setAutoApprove, dismissNotice, toggleSettings, refreshSettings, setThinking };
}
