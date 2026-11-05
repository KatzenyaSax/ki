import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { FileChange, GeneralPromptContext, SessionMessage, ThinkingLevel, Usage } from "@ki/shared";
import type { KiApp, Notice, ToolCardState } from "../state.js";
import { activeProviderOf } from "../state.js";
import { CodeBlock } from "./CodeBlock.js";
import { ExecutionPanel } from "./ExecutionPanel.js";
import { buildCommands, parseCommand } from "../commands.js";
import { AppBar } from "./AppBar.js";
import { Icon, type IconName } from "./Icon.js";
import { STATUS_LABEL, StatusGlyph } from "./ToolStatus.js";
import { closePopover, copyText, estimateCost, fmtDuration, fmtTokens } from "../utils.js";

/**
 * 聊天主视图: 顶栏 (工作空间/路径) → 任务栏 (标题/状态/操作) → 消息流 → 输入区。
 * 所有状态仍由 state.ts 的事件 reducer 驱动; 这里只做展示与交互。
 */

// ============ 文件变更 / Diff ============

function sumChanges(changes: FileChange[]): { added: number; removed: number } {
  return changes.reduce(
    (acc, c) => ({ added: acc.added + c.added, removed: acc.removed + c.removed }),
    { added: 0, removed: 0 },
  );
}

/** 折叠头部的 +N/-N (真实统计) */
function ChangeStat({ changes }: { changes?: FileChange[] }) {
  if (!changes || changes.length === 0) return null;
  const { added, removed } = sumChanges(changes);
  if (added === 0 && removed === 0) return null;
  return (
    <span className="tool-change-stat" title={`${changes.length} 个文件 · +${added} / -${removed}`}>
      <span className="change-add">+{added}</span>
      <span className="change-del">-{removed}</span>
    </span>
  );
}

/** 子代理 / codemode 内层工具行上的紧凑变更标记 */
function InlineChanges({ changes, onDiff }: { changes?: FileChange[]; onDiff: (c: FileChange) => void }) {
  if (!changes || changes.length === 0) return null;
  const { added, removed } = sumChanges(changes);
  const first = changes.find((c) => c.diff);
  return (
    <span className="inline-changes">
      {added > 0 && <span className="change-add">+{added}</span>}
      {removed > 0 && <span className="change-del">-{removed}</span>}
      {first && (
        <button type="button" className="link-btn" onClick={() => onDiff(first)}>
          Diff
        </button>
      )}
    </span>
  );
}

/** 工具卡片展开后的文件变更列表 */
function ChangeList({
  changes,
  onDiff,
  onOpen,
}: {
  changes: FileChange[];
  onDiff: (c: FileChange) => void;
  onOpen?: (c: FileChange) => void;
}) {
  return (
    <div className="change-list">
      {changes.map((c, i) => (
        <div className="change-row" key={`${c.path}-${i}`}>
          <Icon name="file" size={13} className="change-icon" />
          <span className="change-path" title={c.path}>
            {c.fileName ?? c.path}
          </span>
          {onOpen && c.fileId && (
            <button type="button" className="link-btn" onClick={() => onOpen(c)}>
              打开
            </button>
          )}
          {c.created && <span className="change-tag">新建</span>}
          <span className="change-add">+{c.added}</span>
          <span className="change-del">-{c.removed}</span>
          {c.diff ? (
            <button type="button" className="link-btn" onClick={() => onDiff(c)}>
              查看 Diff
            </button>
          ) : (
            <span className="change-note">{c.diffTruncated ? "diff 已省略" : "无 diff"}</span>
          )}
          {c.diff && c.diffTruncated && <span className="change-note">已截断</span>}
        </div>
      ))}
    </div>
  );
}

/** unified diff 查看器 (行级着色, 只读) */
function DiffDialog({ change, onClose }: { change: FileChange; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const lines = (change.diff ?? "").split("\n");
  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog diff-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-title diff-title">
            <Icon name="file" size={15} />
            <span className="diff-title-path" title={change.path}>
              {change.path}
            </span>
            <span className="change-add">+{change.added}</span>
            <span className="change-del">-{change.removed}</span>
            {change.created && <span className="change-tag">新建</span>}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="x" size={15} />
          </button>
        </div>
        {change.diffTruncated && (
          <p className="details-note">Diff 过大，仅展示前一部分；增删行数统计仍然完整。</p>
        )}
        <div className="diff-view">
          {lines.map((line, i) => {
            const cls = line.startsWith("@@")
              ? "diff-hunk"
              : line.startsWith("+")
                ? "diff-add"
                : line.startsWith("-")
                  ? "diff-del"
                  : "diff-ctx";
            return (
              <div key={i} className={`diff-line ${cls}`}>
                {line || " "}
              </div>
            );
          })}
        </div>
        <div className="dialog-actions">
          <button className="btn primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

// ============ 工具卡片 ============

function ToolCard({ card, onOpenChange }: { card: ToolCardState; onOpenChange?: (c: FileChange) => void }) {
  const [open, setOpen] = useState(false);
  const [diff, setDiff] = useState<FileChange | null>(null);
  const isSubagent = card.tool === "subagent";
  const isRunCode = card.tool === "run_code";
  // 失败节点默认展开, 错误细节不用二次点击
  useEffect(() => {
    if (card.status === "failed") setOpen(true);
  }, [card.status]);

  const duration =
    card.startedAt && card.endedAt ? fmtDuration(Math.max(0, card.endedAt - card.startedAt)) : null;

  return (
    <div className={`tool-card ${card.status}`} id={`tool-${card.id}`}>
      <button type="button" className="tool-card-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="tool-status-icon">
          <StatusGlyph status={card.status} />
        </span>
        <span className="tool-name">{card.tool}</span>
        <span className="tool-summary">{card.summary}</span>
        <ChangeStat changes={card.changes} />
        {duration && <span className="tool-duration">{duration}</span>}
        <Icon name="chevronDown" size={13} className={`tool-expand${open ? " open" : ""}`} />
      </button>
      {card.status === "waiting_confirm" && <div className="tool-card-waiting">等待你的确认…</div>}
      {open && (
        <div className="tool-card-body">
          {isSubagent && card.sub && (
            <>
              <div className="tool-card-label">子代理进度（独立上下文）</div>
              <div className="subagent-timeline">
                {card.sub.tools.length === 0 && <div className="subagent-empty">（尚未执行工具）</div>}
                {card.sub.tools.map((t) => (
                  <div className="subagent-tool-row" key={t.id}>
                    <span className="tool-status-icon">
                      <StatusGlyph status={t.status} />
                    </span>
                    <span className="subagent-tool-summary">{t.summary}</span>
                    <InlineChanges changes={t.changes} onDiff={setDiff} />
                  </div>
                ))}
              </div>
              {card.sub.text.trim() && (
                <>
                  <div className="tool-card-label">子代理输出（中间过程）</div>
                  <pre className="tool-card-pre subagent-output">{card.sub.text}</pre>
                </>
              )}
            </>
          )}
          {isRunCode && (
            <>
              <div className="tool-card-label">代码（子进程执行，中间结果不进入对话）</div>
              <CodeBlock code={String((card.params as { code?: unknown })?.code ?? "")} lang="typescript" />
              {card.code && card.code.tools.length > 0 && (
                <>
                  <div className="tool-card-label">代码内工具调用（来自 codemode）</div>
                  <div className="subagent-timeline">
                    {card.code.tools.map((t) => (
                      <div className="subagent-tool-row" key={t.id}>
                        <span className="tool-status-icon">
                          <StatusGlyph status={t.status} />
                        </span>
                        <span className="subagent-tool-summary">{t.summary}</span>
                        <InlineChanges changes={t.changes} onDiff={setDiff} />
                        <span className="info-badge">codemode</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
          {card.changes && card.changes.length > 0 && (
            <>
              <div className="tool-card-label">文件变更</div>
              <ChangeList changes={card.changes} onDiff={setDiff} onOpen={onOpenChange} />
            </>
          )}
          {!isRunCode && (
            <>
              <div className="tool-card-label">参数</div>
              <pre className="tool-card-pre">{JSON.stringify(card.params, null, 2)}</pre>
            </>
          )}
          {card.result && (
            <>
              <div className="tool-card-label">
                {isSubagent ? "结论" : "输出"}
                {card.result.truncated ? "（已截断）" : ""}
              </div>
              <pre className="tool-card-pre">{card.result.content}</pre>
            </>
          )}
          {card.error && <div className="tool-card-error">{card.error}</div>}
          {!card.result && !card.error && <div className="tool-card-label">{STATUS_LABEL[card.status]}</div>}
        </div>
      )}
      {diff && createPortal(<DiffDialog change={diff} onClose={() => setDiff(null)} />, document.body)}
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

function AssistantMessage({
  msg,
  streaming,
  cards,
  liveThinking,
  onOpenChange,
}: {
  msg: SessionMessage;
  streaming: boolean;
  cards: Record<string, ToolCardState>;
  liveThinking?: { text: string; done: boolean };
  onOpenChange?: (c: FileChange) => void;
}) {
  if (msg.role !== "assistant") return null;
  // 持久化 (msg.thinking) 优先; 流式期间用 live 增量 (done=false 时展开, 完成折叠)
  const thinking = liveThinking ? liveThinking : msg.thinking ? { text: msg.thinking, done: true } : null;
  return (
    <div className="msg-row assistant" id={`msg-${msg.id}`}>
      <div className="msg-avatar">ki</div>
      <div className="msg-content">
        {msg.interrupted && <div className="msg-interrupted-tag">已中断</div>}
        {thinking ? (
          <details className="thinking-block" open={!thinking.done}>
            <summary>
              <Icon name="spark" size={13} />
              思考过程{!thinking.done ? "（生成中…）" : ""}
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
          return <ToolCard key={tc.id} card={card} onOpenChange={onOpenChange} />;
        })}
      </div>
    </div>
  );
}

const NOTICE_ICON: Record<Notice["kind"], IconName> = {
  info: "info",
  warn: "alert",
  error: "x",
  compaction: "refresh",
};

function NoticeRow({ n, onDismiss }: { n: Notice; onDismiss: (id: string) => void }) {
  return (
    <div className={`notice-row ${n.kind}`}>
      <Icon name={NOTICE_ICON[n.kind]} size={14} className="notice-icon" />
      <span className="notice-text">{n.text}</span>
      <button type="button" className="notice-dismiss" onClick={() => onDismiss(n.id)} aria-label="关闭提示">
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

// ============ 确认弹窗 (R4-1 + v3-0003 敏感确认) ============

/** 敏感原因 → 大白话警告 */
const SENSITIVE_TEXT: Record<string, string> = {
  secret: "该操作涉及敏感文件（.env / .ssh / 凭据 / 私钥等）",
  outside: "该操作位于当前项目文件夹之外",
  contaminated: "本次对话已包含外部内容，该操作不会被「自动允许」跳过",
};

function ConfirmDialog({ app }: { app: KiApp }) {
  const { state, confirm } = app;
  const pending = state.pendingConfirm;
  if (!pending) return null;
  const reasons = pending.sensitive ? (pending.reasons ?? ["secret"]) : [];
  const fromCodemode = pending.origin === "codemode";
  const code = pending.tool === "run_code" ? String((pending.params as { code?: unknown })?.code ?? "") : null;
  return (
    <div className="dialog-backdrop">
      <div className={`dialog${pending.sensitive ? " sensitive" : ""}`} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-title">
            <Icon name={pending.sensitive ? "alert" : "help"} size={16} className="dialog-title-icon" />
            需要你的确认{pending.sensitive ? "（敏感操作）" : ""}
            {fromCodemode ? "（来自 codemode）" : ""}
          </div>
        </div>
        <div className="dialog-body">
          <p className="dialog-summary">AI 想要{pending.summary}</p>
          {fromCodemode && <p className="settings-hint">该操作由 run_code 中的代码发起，中间结果不进入对话。</p>}
          {code !== null && (
            <>
              <div className="dialog-warning">⚠ 这段代码将在子进程中执行，可以访问文件系统；请确认它只做你允许的事</div>
              <pre className="tool-card-pre dialog-code">{code}</pre>
            </>
          )}
          {pending.sensitive && (
            <div className="dialog-warning">
              {reasons.map((r) => (
                <div key={r}>
                  ⚠ {SENSITIVE_TEXT[r] ?? r}
                  {r === "contaminated" && pending.contextSources && pending.contextSources.length > 0 && (
                    <ul className="dialog-sources">
                      {pending.contextSources.slice(0, 5).map((s, i) => (
                        <li key={i}>{s.label}</li>
                      ))}
                      {pending.contextSources.length > 5 && <li>…</li>}
                    </ul>
                  )}
                </div>
              ))}
              <div className="dialog-sensitive-note">敏感操作不提供「本次会话全部允许」</div>
            </div>
          )}
          <details className="dialog-details">
            <summary>查看详情</summary>
            <pre>{JSON.stringify(pending.params, null, 2)}</pre>
          </details>
        </div>
        <div className="dialog-actions">
          <button className="btn danger" onClick={() => confirm("reject")}>
            拒绝
          </button>
          {!pending.sensitive && (
            <button className="btn ghost" onClick={() => confirm("allow_session")}>
              本次会话全部允许
            </button>
          )}
          <button className="btn primary" onClick={() => confirm("allow")}>
            允许
          </button>
        </div>
      </div>
    </div>
  );
}

// ============ 信息面板 (技能/命令/模型, v2-③④) ============

function InfoDialog({ app }: { app: KiApp }) {
  const { state, openPanel, setActiveProvider, toggleSettings } = app;
  const panel = state.infoPanel;
  if (!panel) return null;
  const isSkills = panel === "skills";
  const isProviders = panel === "providers";
  const commands = buildCommands(app);
  const providers = state.settings.providers ?? [];
  const activeId = state.settings.activeProviderId ?? providers[0]?.id;
  const title = isSkills ? "已加载技能" : isProviders ? "选择模型配置" : "命令列表";
  return (
    <div className="dialog-backdrop" onClick={() => openPanel(null)}>
      <div className="dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-title">{title}</div>
          <button type="button" className="icon-btn" onClick={() => openPanel(null)} aria-label="关闭">
            <Icon name="x" size={15} />
          </button>
        </div>
        <div className="dialog-body info-list">
          {isProviders ? (
            providers.length === 0 ? (
              <p className="dialog-summary">（暂无配置）在设置中添加模型配置。</p>
            ) : (
              providers.map((p) => (
                <button
                  type="button"
                  key={p.id}
                  className={`info-row provider-pick${p.id === activeId ? " active" : ""}`}
                  onClick={() => {
                    setActiveProvider(p.id);
                    openPanel(null);
                  }}
                >
                  <div className="info-name">
                    {p.id === activeId ? "● " : "○ "}
                    {p.name}
                  </div>
                  <div className="info-desc">
                    {p.model ?? "(默认模型)"}
                    {p.baseUrl ? ` · ${p.baseUrl}` : " · 官方"}
                  </div>
                </button>
              ))
            )
          ) : isSkills ? (
            state.skills.length === 0 ? (
              <p className="dialog-summary">
                （暂无技能）将技能放入 ~/.ki/skills/&lt;名&gt;/SKILL.md 或 &lt;工作目录&gt;/.ki/skills/&lt;名&gt;/SKILL.md
              </p>
            ) : (
              state.skills.map((s) => (
                <div key={s.name} className="info-row">
                  <div className="info-name">
                    {s.name}
                    <span className="info-badge">{s.source === "project" ? "项目" : "全局"}</span>
                  </div>
                  <div className="info-desc">{s.description || "(无描述)"}</div>
                </div>
              ))
            )
          ) : (
            commands.map((c) => (
              <div key={c.name} className="info-row">
                <div className="info-name">/{c.name}</div>
                <div className="info-desc">{c.description}</div>
              </div>
            ))
          )}
        </div>
        <div className="dialog-actions">
          {isProviders && (
            <button
              className="btn ghost"
              onClick={() => {
                openPanel(null);
                toggleSettings(true);
              }}
            >
              打开设置
            </button>
          )}
          <button className="btn primary" onClick={() => openPanel(null)}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

// ============ 任务栏 ============

function TaskStatus({ state }: { state: KiApp["state"] }) {
  if (state.busy) {
    const label =
      state.agentPhase === "tool"
        ? "执行工具中"
        : state.agentPhase === "thinking"
          ? "思考中"
          : state.agentPhase === "output"
            ? "输出中"
            : "运行中";
    return (
      <span className="task-status running">
        <span className="spinner tiny" />
        {label}
      </span>
    );
  }
  if (state.lastOutcome === "done") {
    return (
      <span className="task-status ok">
        <Icon name="check" size={12} />
        本轮完成
      </span>
    );
  }
  if (state.lastOutcome === "interrupted") {
    return (
      <span className="task-status warn">
        <Icon name="ban" size={12} />
        已中断
      </span>
    );
  }
  if (state.lastOutcome === "error") {
    return (
      <span className="task-status error">
        <Icon name="alert" size={12} />
        本轮出错
      </span>
    );
  }
  return null;
}

function TaskBar({
  app,
  onDetails,
  panelOpen,
  onTogglePanel,
}: {
  app: KiApp;
  onDetails: () => void;
  panelOpen: boolean;
  onTogglePanel: () => void;
}) {
  const { state, deleteSession, compact, notify } = app;
  const title = state.sessionTitle || "新会话";
  const sessionFile = state.sessionFile;

  const copySession = async () => {
    if (!sessionFile) return;
    const ok = await copyText(sessionFile);
    notify(ok ? "已复制会话文件路径" : "复制失败");
  };

  const remove = () => {
    if (!sessionFile) return;
    if (window.confirm(`删除会话「${title}」？此操作不可撤销。`)) deleteSession(sessionFile);
  };

  return (
    <div className="task-bar">
      <div className="task-title-row">
        <h1 className="task-title" title={title}>
          {title}
        </h1>
        <TaskStatus state={state} />
      </div>
      <div className="task-actions">
        <button
          type="button"
          className={`btn subtle small panel-toggle${panelOpen ? " active" : ""}`}
          onClick={onTogglePanel}
          aria-pressed={panelOpen}
          title={panelOpen ? "收起执行面板" : "展开执行面板"}
        >
          <Icon name="panel" size={13} />
          <span className="task-action-label">执行过程</span>
        </button>
        <button type="button" className="btn subtle small" onClick={onDetails}>
          <Icon name="info" size={13} /> 查看详情
        </button>
        <details className="chip-menu" data-popover>
          <summary className="icon-btn" title="会话操作" aria-label="会话操作">
            <Icon name="more" size={16} />
          </summary>
          <div className="menu-pop down right">
            <button
              type="button"
              className="menu-item"
              disabled={state.busy}
              onClick={(e) => {
                closePopover(e.currentTarget);
                compact();
              }}
            >
              <Icon name="refresh" size={14} /> 压缩上下文
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={!sessionFile}
              onClick={(e) => {
                closePopover(e.currentTarget);
                void copySession();
              }}
            >
              <Icon name="copy" size={14} /> 复制会话文件路径
            </button>
            <div className="menu-sep" />
            <button
              type="button"
              className="menu-item danger"
              disabled={!sessionFile || state.busy}
              onClick={(e) => {
                closePopover(e.currentTarget);
                remove();
              }}
            >
              <Icon name="trash" size={14} /> 删除此会话
            </button>
          </div>
        </details>
      </div>
    </div>
  );
}

// ============ 会话详情 ============

const THINKING_LABEL: Record<ThinkingLevel, string> = {
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

function UsageStats({ u, model }: { u: Usage | null; model: string }) {
  if (!u) return <div className="details-empty">暂无数据</div>;
  const cost = estimateCost(model, u);
  return (
    <div className="usage-grid">
      <span className="k">输入</span>
      <span>{fmtTokens(u.inputTokens)}</span>
      <span className="k">输出</span>
      <span>{fmtTokens(u.outputTokens)}</span>
      <span className="k">缓存读</span>
      <span>{fmtTokens(u.cacheRead ?? 0)}</span>
      <span className="k">缓存写</span>
      <span>{fmtTokens(u.cacheWrite ?? 0)}</span>
      <span className="k">费用</span>
      <span>{cost === null ? "—" : `≈$${cost.toFixed(4)}`}</span>
    </div>
  );
}

function SessionDetailsDialog({ app, onClose }: { app: KiApp; onClose: () => void }) {
  const { state, notify } = app;
  const [copied, setCopied] = useState<string | null>(null);
  const provider = activeProviderOf(state.settings);
  const model = provider?.model ?? state.model;
  const ctxPct =
    state.contextWindow > 0 && state.lastInput > 0
      ? Math.min(100, (state.lastInput / state.contextWindow) * 100)
      : null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copy = async (text: string | null, label: string) => {
    if (!text) return;
    const ok = await copyText(text);
    if (ok) {
      setCopied(label);
      setTimeout(() => setCopied(null), 1500);
    } else {
      notify("复制失败");
    }
  };

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog details-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-title">会话详情</div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="x" size={15} />
          </button>
        </div>

        <div className="details-grid">
          <span className="details-label">模型</span>
          <span className="details-value">
            {provider?.name ?? "—"} · <code>{model || "—"}</code>
          </span>
          <span className="details-label">思考级别</span>
          <span className="details-value">{THINKING_LABEL[state.thinking] ?? state.thinking}</span>
          <span className="details-label">上下文</span>
          <span className="details-value">
            {ctxPct === null ? "—" : `${ctxPct.toFixed(1)}% · ${fmtTokens(state.lastInput)} / ${fmtTokens(state.contextWindow)}`}
            {ctxPct !== null && (
              <div className="ctx-bar">
                <div className={ctxPct >= 85 ? "red" : ctxPct >= 60 ? "yellow" : ""} style={{ width: `${ctxPct}%` }} />
              </div>
            )}
          </span>
          <span className="details-label">工作区</span>
          <span className="details-value">
            <code>{state.workspace ?? "—"}</code>
            {state.workspace && (
              <button type="button" className="link-btn" onClick={() => void copy(state.workspace, "工作区路径")}>
                {copied === "工作区路径" ? "已复制" : "复制"}
              </button>
            )}
          </span>
          <span className="details-label">会话文件</span>
          <span className="details-value">
            <code>{state.sessionFile ?? "—"}</code>
            {state.sessionFile && (
              <button type="button" className="link-btn" onClick={() => void copy(state.sessionFile, "会话文件路径")}>
                {copied === "会话文件路径" ? "已复制" : "复制"}
              </button>
            )}
          </span>
          <span className="details-label">项目配置</span>
          <span className="details-value">
            {state.workspaceTrusted ? "已信任（AGENTS.md / 项目技能已注入）" : "未信任（仅在界面展示，不注入 AI）"}
          </span>
          <span className="details-label">自动允许</span>
          <span className="details-value">{state.autoApprove ? "已开启（敏感操作仍会询问）" : "关闭"}</span>
        </div>

        <div className="usage-cards">
          <div className="usage-card">
            <div className="usage-title">本次会话累计</div>
            <UsageStats u={state.usage} model={model} />
          </div>
          <div className="usage-card">
            <div className="usage-title">本轮（最近一次）</div>
            <UsageStats u={state.turnUsage} model={model} />
          </div>
        </div>
        <p className="details-note">Token 为内核上报真实用量；费用按内置 Anthropic 档位估算，自定义模型不显示金额。</p>

        <div className="dialog-actions">
          <button className="btn primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

// ============ 输入框 ============

const THINKING_OPTIONS: { level: ThinkingLevel; label: string }[] = [
  { level: "off", label: "关闭" },
  { level: "low", label: "低" },
  { level: "medium", label: "中" },
  { level: "high", label: "高" },
  { level: "max", label: "最高" },
];

function Composer({
  app,
  onDetails,
  general,
  seed,
}: {
  app: KiApp;
  onDetails: () => void;
  general?: GeneralChatContext;
  seed?: { text: string; nonce: number };
}) {
  const { state, sendPrompt, interrupt, toggleSettings, setThinking, setActiveProvider } = app;
  const [text, setText] = useState("");
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  // 选区工具栏 "询问 AI" → 把提示词种子填进输入框 (不直接发送)
  useEffect(() => {
    if (!seed) return;
    setText(seed.text);
    requestAnimationFrame(() => {
      taRef.current?.focus();
      const len = seed.text.length;
      taRef.current?.setSelectionRange(len, len);
    });
  }, [seed?.nonce]);

  const canSend = text.trim().length > 0 && !state.busy;
  // 未配置 key: General 内核仍运行 (文件库可用), 但对话入口提示去设置
  const hasKey = Boolean(activeProviderOf(state.settings)?.apiKey ?? state.settings.apiKey);
  const noKey = state.kernelStatus === "no_api_key" || !hasKey;

  // 命令补全菜单 (v2-③): 输入 / 开头时展示匹配命令 (内置 + 技能)
  const commands = buildCommands(app);
  const showMenu = !menuDismissed && text.startsWith("/") && !text.includes(" ") && !text.includes("\n");
  const filtered = showMenu ? commands.filter((c) => c.name.toLowerCase().startsWith(text.slice(1).toLowerCase())) : [];

  const providers = state.settings.providers ?? [];
  const activeId = state.settings.activeProviderId ?? providers[0]?.id;
  const modelLabel = state.model || "(默认模型)";

  // 上下文占用 = 最近一次调用输入 / 窗口 (真实); 本轮费用 = 累计差值, 未知模型不显示金额
  const ctxPct =
    state.contextWindow > 0 && state.lastInput > 0
      ? Math.min(100, (state.lastInput / state.contextWindow) * 100)
      : null;
  const turn = state.turnUsage;
  const turnCost = turn ? estimateCost(state.model, turn) : null;

  const submit = () => {
    if (state.busy) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    // 命令路由 (v2-③): /xxx 不发 prompt, 走命令处理
    if (trimmed.startsWith("/")) {
      const parsed = parseCommand(trimmed);
      const cmd = parsed ? commands.find((c) => c.name === parsed.name) : null;
      if (cmd) {
        setText("");
        setMenuDismissed(false);
        void cmd.run(parsed!.args);
        return;
      }
      app.notify(`未知命令: ${trimmed.split(/\s/)[0]}（输入 /help 查看全部命令）`);
      return;
    }
    if (state.kernelStatus === "no_api_key" || noKey) {
      toggleSettings(true);
      return;
    }
    sendPrompt(trimmed, general?.context);
    setText("");
    taRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (filtered.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenuIndex((i) => (i + 1) % filtered.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenuIndex((i) => (i - 1 + filtered.length) % filtered.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const c = filtered[Math.min(menuIndex, filtered.length - 1)]!;
        setText(`/${c.name} `);
        setMenuIndex(0);
        taRef.current?.focus();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMenuDismissed(true);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="composer">
      {noKey && (
        <div className="composer-hint">
          尚未设置 API key，<a onClick={() => toggleSettings(true)}>去设置</a>
        </div>
      )}

      <div className="composer-box">
        <textarea
          ref={taRef}
          className="composer-input"
          placeholder={general ? "告诉 KI 要处理什么（可先选中文字/单元格再提问）" : "描述你想完成的任务，输入 / 查看命令"}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setMenuDismissed(false);
            setMenuIndex(0);
          }}
          onKeyDown={onKeyDown}
          rows={Math.min(6, Math.max(2, text.split("\n").length))}
          autoFocus
        />

        {filtered.length > 0 && (
          <div className="command-menu">
            {filtered.slice(0, 8).map((c, i) => (
              <div
                key={c.name}
                className={`command-item${i === Math.min(menuIndex, filtered.length - 1) ? " active" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  setText(`/${c.name} `);
                  taRef.current?.focus();
                }}
              >
                <span className="command-name">/{c.name}</span>
                <span className="command-desc">{c.description.slice(0, 60)}</span>
              </div>
            ))}
          </div>
        )}

        <div className="composer-tools composer-bar">
          <div className="composer-left">
            <button type="button" className="tool-chip" onClick={() => app.openPanel("help")} title="查看全部命令">
              <Icon name="terminal" size={13} />
              命令
            </button>

            <details className="chip-menu" data-popover>
              <summary className="tool-chip" title="切换模型配置（会重启 AI 引擎）">
                <Icon name="cpu" size={13} />
                <span className="chip-text">{modelLabel}</span>
                <Icon name="chevronDown" size={12} />
              </summary>
              <div className="menu-pop up">
                <div className="menu-label">模型配置</div>
                {state.busy && <div className="menu-empty">任务运行中，结束后可切换模型</div>}
                {providers.length === 0 && <div className="menu-empty">尚未配置模型</div>}
                {providers.map((p) => (
                  <button
                    type="button"
                    key={p.id}
                    className={`menu-item${p.id === activeId ? " active" : ""}`}
                    disabled={state.busy}
                    onClick={(e) => {
                      closePopover(e.currentTarget);
                      if (p.id !== activeId) setActiveProvider(p.id);
                    }}
                  >
                    <Icon name="cpu" size={14} />
                    <span className="menu-item-main">{p.name}</span>
                    <span className="menu-item-meta">{p.model ?? "默认"}</span>
                  </button>
                ))}
                <div className="menu-sep" />
                <button
                  type="button"
                  className="menu-item"
                  onClick={(e) => {
                    closePopover(e.currentTarget);
                    toggleSettings(true);
                  }}
                >
                  <Icon name="settings" size={14} /> 管理模型配置…
                </button>
              </div>
            </details>

            <details className="chip-menu" data-popover>
              <summary className="tool-chip" title="思考级别 — 越高思考越久，回答质量越高">
                <Icon name="spark" size={13} />
                <span className="chip-text">思考 {THINKING_LABEL[state.thinking] ?? state.thinking}</span>
                <Icon name="chevronDown" size={12} />
              </summary>
              <div className="menu-pop up">
                {THINKING_OPTIONS.map((o) => (
                  <button
                    type="button"
                    key={o.level}
                    className={`menu-item thinking-btn${state.thinking === o.level ? " active" : ""}`}
                    onClick={(e) => {
                      closePopover(e.currentTarget);
                      setThinking(o.level);
                    }}
                  >
                    <span className="menu-item-main">{o.label}</span>
                    {state.thinking === o.level && <Icon name="check" size={13} />}
                  </button>
                ))}
              </div>
            </details>
          </div>

          <div className="composer-right">
            {state.busy ? (
              <button className="btn danger" onClick={interrupt}>
                <Icon name="stop" size={13} /> 停止
              </button>
            ) : (
              <button className="btn primary" disabled={!canSend || noKey} onClick={submit}>
                <Icon name="send" size={14} /> 发送
              </button>
            )}
          </div>
        </div>
      </div>

              <div className="composer-foot usage-text">
        <span className={`ctx-dot${ctxPct !== null && ctxPct >= 85 ? " red" : ctxPct !== null && ctxPct >= 60 ? " yellow" : ""}`} />
        <span>上下文 {ctxPct === null ? "—" : `${ctxPct.toFixed(0)}%`}</span>
        {turn && (
          <>
            <span className="foot-sep">·</span>
            <span>
              本轮 {turnCost !== null ? `≈$${turnCost.toFixed(3)}` : `${fmtTokens(turn.inputTokens + turn.outputTokens)} tok`}
            </span>
          </>
        )}
        <button type="button" className="link-btn" onClick={onDetails}>
          查看详情
        </button>
        <span className="foot-spacer" />
        <span className="foot-hint">Enter 发送 · Shift+Enter 换行</span>
      </div>
    </div>
  );
}

// ============ 共享聊天面板 (Coding / General 复用) ============

export interface GeneralChatContext {
  /** 本轮 prompt 的上下文快照 (activeFile/openedFiles/selection) */
  context: GeneralPromptContext;
  /** 面板头部 (当前文件等工作区信息) */
  header?: React.ReactNode;
}

export interface ChatPanelProps {
  app: KiApp;
  general?: GeneralChatContext;
  /** 外部注入输入框内容 (选区工具栏 "询问 AI") */
  seed?: { text: string; nonce: number };
  onDetails?: () => void;
}

/**
 * 聊天面板: 消息流 + 输入区 + 确认/信息弹窗。
 * Coding 与 General 共用同一实现 (通用模式把文件区放在左侧并列)。
 */
export function ChatPanel({ app, general, seed, onDetails }: ChatPanelProps) {
  const { state, dismissNotice } = app;
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const streamingId = state.streamingId;

  // 只有用户在底部附近时才自动跟随; 正在读旧消息时不被拉回
  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
    stickRef.current = near;
    setShowJump(!near);
  };

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const last = state.messages[state.messages.length - 1];
    const force = last?.role === "user"; // 自己刚发消息 → 总是回到最新
    if (stickRef.current || force) {
      el.scrollTop = el.scrollHeight;
      if (force) {
        stickRef.current = true;
        setShowJump(false);
      }
    }
  }, [state.messages, state.notices, streamingId]);

  // 切换会话: 回到最新
  useEffect(() => {
    stickRef.current = true;
    setShowJump(false);
    const el = listRef.current;
    if (el) {
      requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
      });
    }
  }, [state.sessionFile]);

  const openChange = useCallback(
    (c: FileChange) => {
      if (!c.fileId) return;
      if (app.state.openedFiles.some((t) => t.file.id === c.fileId)) app.activateFile(c.fileId);
      else void app.openFile(c.fileId);
    },
    [app],
  );

  return (
    <div className="chat-panel">
      <ConfirmDialog app={app} />
      <InfoDialog app={app} />
      {general?.header && <div className="general-chat-head">{general.header}</div>}

      <div className="message-area">
        <div className="message-list" ref={listRef} onScroll={handleScroll}>
          <div className="message-stream">
            {state.notices.map((n) => (
              <NoticeRow key={n.id} n={n} onDismiss={dismissNotice} />
            ))}
            {state.messages.length === 0 && (
              <div className="chat-empty">
                <div className="chat-empty-icon">
                  <Icon name="message" size={22} />
                </div>
                <div className="chat-empty-title">你好，我是 KI</div>
                <p>
                  {general
                    ? "我可以读写你的文件、分析和修改表格。左侧打开文件后，直接告诉我要做什么。"
                    : "我可以读取和修改这个项目里的文件。说说你想完成什么？"}
                </p>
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
                  onOpenChange={openChange}
                />
              ),
            )}
          </div>
        </div>

        {showJump && (
          <button
            type="button"
            className="jump-bottom"
            onClick={() => {
              const el = listRef.current;
              stickRef.current = true;
              setShowJump(false);
              if (el) el.scrollTop = el.scrollHeight;
            }}
          >
            <Icon name="arrowDown" size={13} /> 回到最新
          </button>
        )}
      </div>

      <Composer app={app} onDetails={onDetails ?? (() => {})} general={general} seed={seed} />
    </div>
  );
}

// ============ Coding 主视图 ============

export function ChatView({ app }: { app: KiApp }) {
  const { state, setAutoApprove, setWorkspaceTrust } = app;
  const chatMainRef = useRef<HTMLDivElement>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [panelDiff, setPanelDiff] = useState<FileChange | null>(null);
  const [panelOpen, setPanelOpen] = useState(() => {
    const saved = localStorage.getItem("ki.execPanel");
    if (saved === "0") return false;
    return window.innerWidth >= 1200;
  });

  // 窄窗优先保障对话区; 用户可手动展开 (>=1200 才有入口)
  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth < 1200) setPanelOpen(false);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 侧栏拖宽 / 窗口变窄时, 对话区不足就自动收起面板 (右侧不能挤死正文)
  useEffect(() => {
    const el = chatMainRef.current;
    if (!el || !panelOpen) return;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth < 540) setPanelOpen(false);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [panelOpen]);

  const togglePanel = useCallback(() => {
    setPanelOpen((v) => {
      const next = !v;
      localStorage.setItem("ki.execPanel", next ? "1" : "0");
      return next;
    });
  }, []);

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
      <AppBar app={app} />
      <div className="chat-body">
        <div className="chat-main" ref={chatMainRef}>
          <TaskBar
            app={app}
            onDetails={() => setShowDetails(true)}
            panelOpen={panelOpen}
            onTogglePanel={togglePanel}
          />

          {kernelBanner}

          {state.autoApprove && (
            <div className="auto-approve-bar">
              <span className="banner-text">
                <Icon name="spark" size={14} /> 自动允许已开启 — 但敏感操作（项目外/敏感文件/含外部内容）仍会询问
              </span>
              <button className="btn ghost small" onClick={() => setAutoApprove(false)}>
                关闭
              </button>
            </div>
          )}

          {!state.workspaceTrusted && (
            <div className="trust-banner">
              <span className="banner-text">
                <Icon name="alert" size={14} /> 此工作空间未信任 — 项目配置（AGENTS.md）与项目技能未注入 AI，仅在界面展示
              </span>
              <button
                className="btn ghost small"
                onClick={() => setWorkspaceTrust(true)}
                disabled={state.busy}
                title={state.busy ? "任务运行中，结束后再修改信任状态" : undefined}
              >
                信任此项目
              </button>
            </div>
          )}

          <ChatPanel app={app} onDetails={() => setShowDetails(true)} />
        </div>
        {panelOpen && <ExecutionPanel app={app} onClose={togglePanel} onDiff={setPanelDiff} />}
      </div>
      {showDetails && <SessionDetailsDialog app={app} onClose={() => setShowDetails(false)} />}
      {panelDiff && <DiffDialog change={panelDiff} onClose={() => setPanelDiff(null)} />}
    </main>
  );
}
