import { useEffect, useMemo, useRef } from "react";
import type { FileChange, ToolStatus } from "@ki/shared";
import type { KiApp } from "../state.js";
import { Icon } from "./Icon.js";
import { StatusGlyph } from "./ToolStatus.js";
import { basename, fmtDuration } from "../utils.js";

/**
 * 右侧执行面板 (S2): 只消费已有事件/会话数据, 不发明「计划步骤」。
 * - 执行过程: 工具调用顺序 + 真实状态/耗时 + 子步骤数
 * - 文件变更: edit/write 的 diff 元数据 (同一文件多次修改时显示最近一次)
 */

interface Step {
  id: string;
  tool: string;
  summary: string;
  status: ToolStatus;
  startedAt?: number;
  endedAt?: number;
  changes?: FileChange[];
  children: number;
}

interface FileRow {
  change: FileChange;
  count: number;
  created: boolean;
}

const sum = (changes?: FileChange[]): { added: number; removed: number } =>
  (changes ?? []).reduce(
    (acc, c) => ({ added: acc.added + c.added, removed: acc.removed + c.removed }),
    { added: 0, removed: 0 },
  );

export function ExecutionPanel({
  app,
  onClose,
  onDiff,
}: {
  app: KiApp;
  onClose: () => void;
  onDiff: (change: FileChange) => void;
}) {
  const { state } = app;
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const steps = useMemo<Step[]>(() => {
    const out: Step[] = [];
    for (const m of state.messages) {
      if (m.role !== "assistant") continue;
      for (const tc of m.toolCalls) {
        const card = state.cards[tc.id];
        out.push({
          id: tc.id,
          tool: tc.tool,
          summary: tc.summary,
          status: card?.status ?? tc.status,
          startedAt: card?.startedAt,
          endedAt: card?.endedAt,
          changes: card?.changes ?? tc.changes,
          children: card?.sub?.tools.length ?? card?.code?.tools.length ?? 0,
        });
      }
    }
    return out;
  }, [state.messages, state.cards]);

  const files = useMemo<FileRow[]>(() => {
    const map = new Map<string, FileRow>();
    for (const step of steps) {
      for (const change of step.changes ?? []) {
        const prev = map.get(change.path);
        map.set(change.path, {
          change, // 按时间顺序覆盖 → 保留最近一次
          count: (prev?.count ?? 0) + 1,
          created: (prev?.created ?? false) || change.created === true,
        });
      }
    }
    return [...map.values()].sort((a, b) => a.change.path.localeCompare(b.change.path));
  }, [steps]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (stickRef.current) el.scrollTop = el.scrollHeight;
  }, [steps.length, state.cards, state.busy, state.agentPhase]);

  // 打开面板 / 切换会话: 回到最新
  useEffect(() => {
    stickRef.current = true;
    const el = listRef.current;
    if (el) requestAnimationFrame(() => (el.scrollTop = el.scrollHeight));
  }, [state.sessionFile]);

  const focusTool = (id: string) => {
    const el = document.getElementById(`tool-${id}`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("tool-flash");
    window.setTimeout(() => el.classList.remove("tool-flash"), 1200);
  };

  const phaseLabel =
    state.agentPhase === "thinking"
      ? "AI 正在思考…"
      : state.agentPhase === "output"
        ? "AI 正在输出…"
        : state.agentPhase === "tool"
          ? "正在执行工具…"
          : "运行中…";

  const showLive = state.busy && state.agentPhase !== "tool";

  return (
    <aside className="exec-panel" aria-label="执行过程">
      <div className="exec-head">
        <div className="exec-title">
          <Icon name="terminal" size={14} />
          执行过程
          {steps.length > 0 && <span className="exec-count">{steps.length}</span>}
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title="收起执行面板" aria-label="收起执行面板">
          <Icon name="chevronRight" size={15} />
        </button>
      </div>

      <div
        className="exec-scroll"
        ref={listRef}
        onScroll={() => {
          const el = listRef.current;
          if (!el) return;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {steps.length === 0 && (
          <div className="exec-empty">
            {state.busy
              ? "AI 正在处理，暂时还没有工具调用。"
              : "还没有执行步骤。发一条任务后，工具调用会按顺序出现在这里。"}
          </div>
        )}

        {steps.length > 0 && (
          <div className="exec-steps">
            {steps.map((s, i) => {
              const { added, removed } = sum(s.changes);
              const duration = s.startedAt && s.endedAt ? fmtDuration(s.endedAt - s.startedAt) : null;
              return (
                <button
                  type="button"
                  key={s.id}
                  className={`exec-step ${s.status}`}
                  onClick={() => focusTool(s.id)}
                  title="定位到对话中的工具卡片"
                >
                  <span className="exec-index">{i + 1}</span>
                  <span className="exec-step-status">
                    <StatusGlyph status={s.status} size={13} />
                  </span>
                  <span className="exec-step-body">
                    <span className="exec-step-summary">{s.summary}</span>
                    <span className="exec-step-meta">
                      <span className="exec-tool">{s.tool}</span>
                      {duration && <span>· {duration}</span>}
                      {s.children > 0 && <span>· {s.children} 子步骤</span>}
                      {(added > 0 || removed > 0) && (
                        <span className="exec-step-diff">
                          {added > 0 && <span className="change-add">+{added}</span>}
                          {removed > 0 && <span className="change-del">-{removed}</span>}
                        </span>
                      )}
                      {s.status === "waiting_confirm" && <span className="exec-waiting">等待确认</span>}
                      {s.status === "failed" && <span className="exec-failed">失败</span>}
                    </span>
                  </span>
                </button>
              );
            })}

            {showLive && (
              <div className="exec-step live">
                <span className="exec-index">
                  <span className="spinner tiny" />
                </span>
                <span className="exec-step-body">
                  <span className="exec-step-summary">{phaseLabel}</span>
                </span>
              </div>
            )}
          </div>
        )}

        {files.length > 0 && (
          <div className="exec-files">
            <div className="exec-section-title">
              文件变更
              <span>{files.length}</span>
            </div>
            {files.map((f) => (
              <div className="exec-file-row" key={f.change.path}>
                <Icon name="file" size={12} className="change-icon" />
                <span className="exec-file-path" title={f.change.path}>
                  {basename(f.change.path)}
                </span>
                {f.created && <span className="change-tag">新建</span>}
                {f.count > 1 && <span className="exec-file-count">×{f.count}</span>}
                <span className="change-add">+{f.change.added}</span>
                <span className="change-del">-{f.change.removed}</span>
                {f.change.diff ? (
                  <button type="button" className="link-btn" onClick={() => onDiff(f.change)}>
                    Diff
                  </button>
                ) : (
                  <span className="change-note">{f.change.diffTruncated ? "已省略" : "—"}</span>
                )}
              </div>
            ))}
            <p className="exec-note">同一文件多次修改时显示最近一次；仅汇总顶层 edit / write。</p>
          </div>
        )}
      </div>
    </aside>
  );
}
