import { useEffect, useMemo, useRef } from "react";
import type { FileChange, ToolStatus } from "@ki/shared";
import type { KiApp } from "../state.js";
import { Icon } from "./Icon.js";
import { StatusGlyph } from "./ToolStatus.js";
import { basename, fmtDuration } from "../utils.js";

/**
 * 右侧执行面板 (S2): 只消费已有事件/会话数据, 不发明「计划步骤」。
 * - 说明 / 结论: 模型自己写过的可见文本 (真实意图来源); 可展开其思考依据
 * - 执行步骤: 工具动作分类 + 真实参数 (路径/命令/查询) + 状态/耗时/变更
 * - 文件变更: edit/write 的 diff 元数据 (同一文件多次修改时显示最近一次)
 */

interface Step {
  kind: "step";
  index: number;
  id: string;
  tool: string;
  summary: string;
  action: string;
  detail: string;
  status: ToolStatus;
  startedAt?: number;
  endedAt?: number;
  changes?: FileChange[];
  children: number;
}

interface Note {
  kind: "note";
  id: string;
  label: "说明" | "结论";
  text: string;
  thinking?: string;
  messageId: string;
}

type TimelineNode = Step | Note;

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

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

/** 命令 → 用户能看懂的动作 (确定性分类; 不改写实际命令) */
function classifyCommand(command: string): string {
  const c = command.trim().toLowerCase();
  if (!c) return "运行命令";
  if (/\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\b(vitest|jest|pytest|go test|cargo test|dotnet test)\b/.test(c)) {
    return "运行测试";
  }
  if (/\b(tsc|typecheck|type-check|mypy|pyright)\b/.test(c)) return "类型检查";
  if (/\b(lint|eslint|prettier|stylelint|ruff|flake8)\b/.test(c)) return "代码检查";
  if (
    /\b(npm|pnpm|yarn|bun)\s+run\s+build\b|\b(vite|webpack|rollup|esbuild)\s+build\b|\bcargo build\b|\bgo build\b|\bmake\b/.test(
      c,
    )
  ) {
    return "构建项目";
  }
  if (/\b(npm|pnpm|yarn|bun)\s+run\s+(dev|start|serve)\b/.test(c)) return "启动服务";
  if (/\b(npm|pnpm|yarn|bun)\s+(install|i|add)\b|\bpip\s+install\b|\bcargo add\b|\bgo get\b/.test(c)) {
    return "安装依赖";
  }
  if (/^git\s+(status|diff|log|show|branch)\b/.test(c)) return "查看改动";
  if (/^git\s+(commit|push|pull|merge|rebase|checkout|switch)\b/.test(c)) return "操作 Git";
  if (/^(ls|dir|find|tree)\b/.test(c)) return "浏览项目";
  if (/^(grep|rg|ag)\b/.test(c)) return "搜索代码";
  if (/^(rm|mv|cp|mkdir|touch)\b/.test(c)) return "调整文件";
  if (/^(cat|head|tail|less|more|wc)\b/.test(c)) return "查看文件";
  if (/^(node|tsx|python|python3|deno)\b/.test(c)) return "运行脚本";
  return "运行命令";
}

/** 工具 + 参数 → 动作标题 + 真实细节 (路径/命令/查询) */
function describeStep(
  tool: string,
  params: unknown,
  summary: string,
  changes?: FileChange[],
): { action: string; detail: string } {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (tool) {
    case "read":
      return { action: "读取文件", detail: str(p.path) };
    case "write":
      return {
        action: changes?.some((c) => c.created) ? "新建文件" : "修改文件",
        detail: str(p.path),
      };
    case "edit":
      return { action: "修改文件", detail: str(p.path) };
    case "bash": {
      const command = str(p.command);
      return { action: classifyCommand(command), detail: command };
    }
    case "grep":
      return { action: "搜索内容", detail: str(p.pattern) };
    case "find":
      return { action: "查找文件", detail: str(p.pattern) };
    case "ls":
      return { action: "浏览目录", detail: str(p.path) || "." };
    case "web_fetch":
      return { action: "阅读网页", detail: str(p.url) };
    case "web_search":
      return { action: "联网搜索", detail: str(p.query) };
    case "subagent":
      return { action: "派发子任务", detail: str(p.task) };
    case "run_code": {
      const first = str(p.code)
        .split("\n")
        .find((line) => line.trim())
        ?.trim();
      return { action: "运行代码", detail: first || "子进程执行" };
    }
    default: {
      if (tool.startsWith("mcp__")) {
        const parts = tool.split("__");
        return { action: `调用 ${parts[1] ?? "MCP"}`, detail: parts.slice(2).join("__") || summary };
      }
      return { action: summary || "执行工具", detail: tool };
    }
  }
}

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

  const timeline = useMemo<TimelineNode[]>(() => {
    const out: TimelineNode[] = [];
    let stepIndex = 0;
    for (const m of state.messages) {
      if (m.role !== "assistant") continue;
      const thinking = m.thinking ?? state.thinkingMap[m.id]?.text;
      if (m.toolCalls.length > 0) {
        // 模型自己写的意图 (真实文本, 不是内核生成的 summary)
        if (m.text.trim()) {
          out.push({
            kind: "note",
            id: `note-${m.id}`,
            label: "说明",
            text: m.text,
            thinking,
            messageId: m.id,
          });
        }
        for (const tc of m.toolCalls) {
          stepIndex++;
          const card = state.cards[tc.id];
          const changes = card?.changes ?? tc.changes;
          const { action, detail } = describeStep(tc.tool, tc.params, tc.summary, changes);
          out.push({
            kind: "step",
            index: stepIndex,
            id: tc.id,
            tool: tc.tool,
            summary: tc.summary,
            action,
            detail,
            status: card?.status ?? tc.status,
            startedAt: card?.startedAt,
            endedAt: card?.endedAt,
            changes,
            children: card?.sub?.tools.length ?? card?.code?.tools.length ?? 0,
          });
        }
      } else if (m.text.trim()) {
        out.push({
          kind: "note",
          id: `note-${m.id}`,
          label: "结论",
          text: m.text,
          messageId: m.id,
        });
      }
    }
    return out;
  }, [state.messages, state.cards, state.thinkingMap]);

  const files = useMemo<FileRow[]>(() => {
    const map = new Map<string, FileRow>();
    for (const node of timeline) {
      if (node.kind !== "step") continue;
      for (const change of node.changes ?? []) {
        const prev = map.get(change.path);
        map.set(change.path, {
          change, // 按时间顺序覆盖 → 保留最近一次
          count: (prev?.count ?? 0) + 1,
          created: (prev?.created ?? false) || change.created === true,
        });
      }
    }
    return [...map.values()].sort((a, b) => a.change.path.localeCompare(b.change.path));
  }, [timeline]);

  const stepCount = useMemo(() => timeline.filter((n) => n.kind === "step").length, [timeline]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (stickRef.current) el.scrollTop = el.scrollHeight;
  }, [timeline.length, state.cards, state.busy, state.agentPhase]);

  // 打开面板 / 切换会话: 回到最新
  useEffect(() => {
    stickRef.current = true;
    const el = listRef.current;
    if (el) requestAnimationFrame(() => (el.scrollTop = el.scrollHeight));
  }, [state.sessionFile]);

  const flash = (el: HTMLElement | null) => {
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("tool-flash");
    window.setTimeout(() => el.classList.remove("tool-flash"), 1200);
  };

  const focusTool = (id: string) => flash(document.getElementById(`tool-${id}`));
  const focusMessage = (id: string) => flash(document.getElementById(`msg-${id}`));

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
          {stepCount > 0 && <span className="exec-count">{stepCount}</span>}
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
        {timeline.length === 0 && (
          <div className="exec-empty">
            {state.busy
              ? "AI 正在处理，暂时还没有工具调用。"
              : "还没有执行步骤。发一条任务后，工具调用会按顺序出现在这里。"}
          </div>
        )}

        {timeline.length > 0 && (
          <div className="exec-steps">
            {timeline.map((node) => {
              if (node.kind === "note") {
                return (
                  <div key={node.id} className={`exec-note-card${node.label === "结论" ? " conclusion" : ""}`}>
                    <div className="exec-note-head">
                      <span className="exec-note-label">{node.label}</span>
                      <button
                        type="button"
                        className="icon-btn exec-note-locate"
                        title="定位到对话中的这条消息"
                        aria-label="定位到对话中的这条消息"
                        onClick={() => focusMessage(node.messageId)}
                      >
                        <Icon name="message" size={12} />
                      </button>
                    </div>
                    {node.text.trim() && (
                      <p className="exec-note-text" title={node.text}>
                        {node.text}
                      </p>
                    )}
                    {node.thinking?.trim() && (
                      <details className="exec-think">
                        <summary>思考依据</summary>
                        <div>{node.thinking}</div>
                      </details>
                    )}
                  </div>
                );
              }

              const { added, removed } = sum(node.changes);
              return (
                <button
                  type="button"
                  key={node.id}
                  className={`exec-step ${node.status}`}
                  onClick={() => focusTool(node.id)}
                  title={`${node.summary}\n点击定位到对话中的工具卡片`}
                >
                  <span className="exec-index">{node.index}</span>
                  <span className="exec-step-status">
                    <StatusGlyph status={node.status} size={13} />
                  </span>
                  <span className="exec-step-body">
                    <span className="exec-step-summary">{node.action}</span>
                    {node.detail && (
                      <span className="exec-step-detail" title={node.detail}>
                        {node.detail}
                      </span>
                    )}
                    <span className="exec-step-meta">
                      <span className="exec-tool">{node.tool}</span>
                      {node.startedAt && node.endedAt && (
                        <span>· {fmtDuration(node.endedAt - node.startedAt)}</span>
                      )}
                      {node.children > 0 && <span>· {node.children} 子步骤</span>}
                      {(added > 0 || removed > 0) && (
                        <span className="exec-step-diff">
                          {added > 0 && <span className="change-add">+{added}</span>}
                          {removed > 0 && <span className="change-del">-{removed}</span>}
                        </span>
                      )}
                      {node.status === "waiting_confirm" && <span className="exec-waiting">等待确认</span>}
                      {node.status === "failed" && <span className="exec-failed">失败</span>}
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
