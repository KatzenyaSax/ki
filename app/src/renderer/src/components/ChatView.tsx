import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { SessionMessage, ToolName } from "@ki/shared";
import type { KiApp, Notice, ToolCardState } from "../state.js";
import { CodeBlock } from "./CodeBlock.js";

/**
 * 聊天主视图 (R6-1 布局中部):
 * 状态条/横幅 → 消息流 (用户气泡 / AI markdown / 工具卡片 / 压缩提示) → 输入框
 * 确认弹窗 (R4-1) 与自动允许状态条 (R4-2)。
 */

const STATUS_ICON: Record<ToolCardState["status"], string> = {
  queued: "⏳",
  waiting_confirm: "❓",
  running: "⚙️",
  done: "✅",
  failed: "❌",
  rejected: "🚫",
};

// ============ 工具卡片 (R6-2) ============

function ToolCard({ card }: { card: ToolCardState }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`tool-card ${card.status}`}>
      <div className="tool-card-head" onClick={() => setOpen(!open)}>
        <span className="tool-status-icon">{STATUS_ICON[card.status]}</span>
        <span className="tool-summary">{card.summary}</span>
        <span className="tool-expand">{open ? "▾" : "▸"}</span>
      </div>
      {card.status === "waiting_confirm" && (
        <div className="tool-card-waiting">等待你的确认…</div>
      )}
      {open && (
        <div className="tool-card-body">
          <div className="tool-card-label">参数</div>
          <pre className="tool-card-pre">{JSON.stringify(card.params, null, 2)}</pre>
          {card.result && (
            <>
              <div className="tool-card-label">
                输出{card.result.truncated ? "（已截断）" : ""}
              </div>
              <pre className="tool-card-pre">{card.result.content}</pre>
            </>
          )}
          {card.error && <div className="tool-card-error">{card.error}</div>}
        </div>
      )}
    </div>
  );
}

// ============ 消息项 ============

function UserMessage({ msg }: { msg: SessionMessage }) {
  return (
    <div className="msg-row user">
      <div className="msg-bubble user">{msg.text}</div>
    </div>
  );
}

function AssistantMessage({ msg, streaming, cards, liveThinking, livePlan }: { msg: SessionMessage; streaming: boolean; cards: Record<string, ToolCardState>; liveThinking?: { text: string; done: boolean }; livePlan?: { text: string; done: boolean } }) {
  if (msg.role !== "assistant") return null;
  // 持久化 (msg.thinking/msg.plan) 优先; 流式期间的用 live 增量 (done=false 时展开, 完成折叠)
  const thinking = liveThinking ? liveThinking : msg.thinking ? { text: msg.thinking, done: true } : null;
  const plan = livePlan ? livePlan : msg.plan ? { text: msg.plan, done: true } : null;
  return (
    <div className="msg-row assistant">
      <div className="msg-avatar">ki</div>
      <div className="msg-content">
        {msg.interrupted && <div className="msg-interrupted-tag">已中断</div>}
        {plan ? (
          <details className="thinking-block plan" open={!plan.done}>
            <summary>
              📋 执行计划{!plan.done ? "（生成中…）" : ""}
            </summary>
            <div className="thinking-content">{plan.text}</div>
          </details>
        ) : null}
        {thinking ? (
          <details className="thinking-block" open={!thinking.done}>
            <summary>
              🧠 思考过程{!thinking.done ? "（生成中…）" : ""}
            </summary>
            <div className="thinking-content">{thinking.text}</div>
          </details>
        ) : null}
        {msg.text.trim() ? (
          <div className="msg-bubble assistant">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                // 带语言标注的代码块 → CodeBlock (自带 pre); 其余保留默认渲染
                pre({ children }) {
                  const codeEl = children as React.ReactElement<{ className?: string; children?: React.ReactNode }>;
                  const match = /language-(\w+)/.exec(codeEl?.props?.className ?? "");
                  if (match) {
                    const code = String(codeEl?.props?.children ?? "").replace(/\n$/, "");
                    return <CodeBlock code={code} lang={match[1] ?? "text"} />;
                  }
                  return <pre>{children}</pre>;
                },
              }}
            >
              {msg.text}
            </ReactMarkdown>
            {streaming && <span className="cursor">▍</span>}
          </div>
        ) : (
          streaming && <span className="cursor">▍</span>
        )}
        {msg.toolCalls.map((tc) => {
          const card = cards[tc.id];
          if (!card) return null;
          return <ToolCard key={tc.id} card={card} />;
        })}
      </div>
    </div>
  );
}

function NoticeRow({ n, onDismiss }: { n: Notice; onDismiss: (id: string) => void }) {
  return (
    <div className={`notice-row ${n.kind}`}>
      <span>{n.text}</span>
      <button className="notice-dismiss" onClick={() => onDismiss(n.id)}>
        ✕
      </button>
    </div>
  );
}

// ============ 确认弹窗 (R4-1) ============

function ConfirmDialog({ app }: { app: KiApp }) {
  const { state, confirm } = app;
  const pending = state.pendingConfirm;
  if (!pending) return null;
  return (
    <div className="dialog-backdrop">
      <div className="dialog">
        <div className="dialog-title">需要你的确认</div>
        <div className="dialog-body">
          <p className="dialog-summary">AI 想要{pending.summary}</p>
          <details className="dialog-details">
            <summary>查看详情</summary>
            <pre>{JSON.stringify(pending.params, null, 2)}</pre>
          </details>
        </div>
        <div className="dialog-actions">
          <button className="btn danger" onClick={() => confirm("reject")}>
            拒绝
          </button>
          <button className="btn ghost" onClick={() => confirm("allow_session")}>
            本次会话全部允许
          </button>
          <button className="btn primary" onClick={() => confirm("allow")}>
            允许
          </button>
        </div>
      </div>
    </div>
  );
}

// ============ agent 状态提示条 (交互区与输入框之间) ============

const PHASE_LABEL: Record<string, string> = {
  planning: "正在计划",
  thinking: "正在思考",
  output: "正在输出",
  tool: "正在执行工具",
  done: "输出完成",
  error: "出错",
};

function AgentStatusBar({ state }: { state: { agentPhase: string; toolLabel: string } }) {
  const label = PHASE_LABEL[state.agentPhase];
  if (!label) return null; // idle 不显示
  const spinning = state.agentPhase !== "done" && state.agentPhase !== "error";
  return (
    <div className={`agent-status${state.agentPhase === "error" ? " error" : ""}`}>
      {spinning ? (
        <span className="spinner" />
      ) : (
        <span className="status-ok">{state.agentPhase === "error" ? "⚠" : "✓"}</span>
      )}
      <span>
        {label}
        {state.agentPhase === "tool" && state.toolLabel ? `：${state.toolLabel}` : ""}
        {state.agentPhase === "done" || state.agentPhase === "error" ? "" : "…"}
      </span>
    </div>
  );
}

// ============ 输入框 ============

const THINKING_OPTIONS: { level: "off" | "low" | "medium" | "high" | "max"; label: string }[] = [
  { level: "off", label: "关闭" },
  { level: "low", label: "低" },
  { level: "medium", label: "中" },
  { level: "high", label: "高" },
  { level: "max", label: "最高" },
];

const PLANNING_OPTIONS: { mode: "auto" | "always" | "off"; label: string }[] = [
  { mode: "auto", label: "自动" },
  { mode: "always", label: "总是计划" },
  { mode: "off", label: "关" },
];

/** pi 风格数字: 183k / 268k / 60M */
function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 粗略成本估算 (每百万 token USD; 按模型档位取价) */
const PRICING: Record<string, { in: number; out: number; read: number; write: number }> = {
  opus: { in: 15, out: 75, read: 1.5, write: 18.75 },
  sonnet: { in: 3, out: 15, read: 0.3, write: 3.75 },
  haiku: { in: 1, out: 5, read: 0.1, write: 1.25 },
};

function estimateCost(model: string, u: { inputTokens: number; outputTokens: number; cacheRead?: number; cacheWrite?: number }): number {
  const key = model.includes("opus") ? "opus" : model.includes("haiku") ? "haiku" : "sonnet";
  const p = PRICING[key] ?? PRICING.sonnet!;
  return (u.inputTokens * p.in + u.outputTokens * p.out + (u.cacheRead ?? 0) * p.read + (u.cacheWrite ?? 0) * p.write) / 1e6;
}

function Composer({ app }: { app: KiApp }) {
  const { state, sendPrompt, interrupt, toggleSettings, setThinking, setPlanningMode } = app;
  const [text, setText] = useState("");
  const taRef = useRef<HTMLTextAreaElement>(null);

  const canSend = text.trim().length > 0 && !state.busy;

  // pi 风格用量: ↑↓R W CH $ 为累计统计; 百分比为"最近一次调用的输入规模 / 窗口" (真实占用)
  const usage = state.usage;
  const ctxPct = state.contextWindow > 0 ? Math.min(100, (state.lastInput / state.contextWindow) * 100) : 0;
  const usedTokens = usage ? usage.inputTokens + usage.outputTokens : 0;
  void usedTokens;
  const usageText = usage
    ? `↑${fmtTokens(usage.inputTokens)} ↓${fmtTokens(usage.outputTokens)} R${fmtTokens(usage.cacheRead ?? 0)} W${fmtTokens(usage.cacheWrite ?? 0)} ` +
      `CH${usage.inputTokens + (usage.cacheRead ?? 0) > 0 ? (((usage.cacheRead ?? 0) / (usage.inputTokens + (usage.cacheRead ?? 0))) * 100).toFixed(1) : "0.0"}% ` +
      `$${estimateCost(state.model, usage).toFixed(3)} ${ctxPct.toFixed(1)}%/${fmtTokens(state.contextWindow)} (auto)`
    : `↑0 ↓0 R0 W0 CH0.0% $0.000 0.0%/${fmtTokens(state.contextWindow)} (auto)`;

  const submit = () => {
    if (state.busy) return;
    if (!text.trim()) return;
    if (state.kernelStatus === "no_api_key") {
      toggleSettings(true);
      return;
    }
    sendPrompt(text);
    setText("");
    taRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="composer">
      {state.kernelStatus === "no_api_key" && (
        <div className="composer-hint">
          尚未设置 API key，<a onClick={() => toggleSettings(true)}>去设置</a>
        </div>
      )}
      <div className="composer-meta">
        <span className="model-chip" title="当前模型 (可在设置中修改)">
          {state.model}
        </span>
        <span className="thinking-group" title="思考级别 — 越高思考越久，回答质量越高">
          <span className="thinking-label">思考</span>
          {THINKING_OPTIONS.map((o) => (
            <button
              key={o.level}
              className={`thinking-btn${state.thinking === o.level ? " active" : ""}`}
              onClick={() => setThinking(o.level)}
            >
              {o.label}
            </button>
          ))}
        </span>
        <span className="thinking-group" title="计划模式 — 复杂任务先出计划再执行">
          <span className="thinking-label">计划</span>
          {PLANNING_OPTIONS.map((o) => (
            <button
              key={o.mode}
              className={`thinking-btn${state.planningMode === o.mode ? " active" : ""}`}
              onClick={() => setPlanningMode(o.mode)}
            >
              {o.label}
            </button>
          ))}
        </span>
        <span
          className={`usage-text${ctxPct >= 85 ? " red" : ctxPct >= 60 ? " yellow" : ""}`}
          title="↑输入 ↓输出 R缓存读 W缓存写 CH缓存命中率 $成本 · 上下文占用/窗口 (auto=自动压缩)"
        >
          {usageText}
        </span>
      </div>
      <textarea
        ref={taRef}
        className="composer-input"
        placeholder="描述你想做的事情，比如「帮我在项目里加一个读取配置的功能」"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        rows={Math.min(6, Math.max(2, text.split("\n").length))}
        autoFocus
      />
      <div className="composer-bar">
        <span className="composer-tip">Enter 发送 · Shift+Enter 换行</span>
        {state.busy ? (
          <button className="btn danger" onClick={interrupt}>
            ■ 停止
          </button>
        ) : (
          <button className="btn primary" disabled={!canSend} onClick={submit}>
            发送
          </button>
        )}
      </div>
    </div>
  );
}

// ============ 主视图 ============

export function ChatView({ app }: { app: KiApp }) {
  const { state, setAutoApprove, dismissNotice } = app;
  const listRef = useRef<HTMLDivElement>(null);
  const streamingId = state.streamingId;

  // 自动滚动到底部 (新消息/流式期间)
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.messages, state.notices, streamingId]);

  const kernelBanner = (() => {
    switch (state.kernelStatus) {
      case "starting":
        return <div className="kernel-banner info">正在启动 AI 引擎…</div>;
      case "restarting":
        return <div className="kernel-banner warn">⚠ {state.kernelDetail ?? "内核重启中…"}</div>;
      case "failed":
        return <div className="kernel-banner error">内核启动失败：{state.kernelDetail ?? "未知错误"}</div>;
      case "no_api_key":
        return null; // Composer 内提示
      default:
        return null;
    }
  })();

  return (
    <main className="chat">
      <header className="chat-header">
        <span className="chat-title">{state.sessionTitle || "新会话"}</span>
        <span className="chat-workspace" title={state.workspace ?? ""}>
          {state.workspace}
        </span>
      </header>

      {state.autoApprove && (
        <div className="auto-approve-bar">
          <span>⚡ 自动允许已开启 — AI 修改文件不再询问</span>
          <button className="btn ghost small" onClick={() => setAutoApprove(false)}>
            关闭
          </button>
        </div>
      )}

      <div className="message-list" ref={listRef}>
        {kernelBanner}
        {state.notices.map((n) => (
          <NoticeRow key={n.id} n={n} onDismiss={dismissNotice} />
        ))}
        {state.messages.length === 0 && (
          <div className="chat-empty">
            <div className="chat-empty-title">你好！我是 ki 👋</div>
            <p>我可以读取和修改你的项目文件。想让我做什么？</p>
          </div>
        )}
        {state.messages.map((m) =>
          m.role === "user" ? (
            <UserMessage key={m.id} msg={m} />
          ) : (
            <AssistantMessage
              key={m.id}
              msg={m}
              streaming={m.id === streamingId}
              cards={state.cards}
              liveThinking={state.thinkingMap[m.id]}
            />
          ),
        )}
      </div>

      <AgentStatusBar state={state} />

      <Composer app={app} />
      <ConfirmDialog app={app} />
    </main>
  );
}
