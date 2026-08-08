import { useState } from "react";
import type { KiApp } from "../state.js";

/**
 * 侧边栏: 全部历史工作空间树。
 * - 顶部: 创建新的工作空间
 * - 每个工作空间: 名称 + 会话数 + "+" (该空间开新会话), 点击头部展开/收起
 * - 会话: 点击恢复 (跨工作空间自动切换), 删除需二次确认
 */

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

function basename(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) || p;
}

export function Sidebar({ app, width }: { app: KiApp; width?: number }) {
  const {
    state,
    resumeSession,
    deleteSession,
    toggleSettings,
    createWorkspace,
    newSessionIn,
    switchWorkspace,
    refreshWorkspaces,
    deleteWorkspace,
  } = app;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const activeWs = state.workspace;

  const toggle = (ws: string) => {
    const next = new Set(collapsed);
    if (next.has(ws)) next.delete(ws);
    else next.add(ws);
    setCollapsed(next);
  };

  const handleDeleteWs = (ws: string, name: string, count: number) => {
    if (window.confirm(`删除工作空间「${name}」及其全部 ${count} 个会话？此操作不可撤销。`)) {
      deleteWorkspace(ws);
    }
  };

  const handleDelete = (file: string, title: string) => {
    if (window.confirm(`删除会话「${title}」？此操作不可撤销。`)) {
      deleteSession(file);
      refreshWorkspaces();
    }
  };

  return (
    <aside className="sidebar" style={width ? { width } : undefined}>
      <button className="btn new-session" onClick={() => void createWorkspace()}>
        ＋ 创建新的工作空间
      </button>

      <div className="ws-list">
        {state.workspaces.length === 0 && <div className="sidebar-empty">还没有工作空间</div>}
        {state.workspaces.map((ws) => {
          const active = ws.workspace === activeWs;
          const isCollapsed = !active && collapsed.has(ws.workspace);
          return (
            <div key={ws.workspace} className={`ws-item${active ? " active" : ""}`}>
              <div
                className="ws-head"
                onClick={() => toggle(ws.workspace)}
                title={ws.workspace}
              >
                <span className="ws-icon">{active ? "🟢" : "📁"}</span>
                <span className="ws-name">{basename(ws.workspace)}</span>
                <span className="ws-count">{ws.sessions.length}</span>
                <span
                  className="ws-del"
                  role="button"
                  title="删除此工作空间"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDeleteWs(ws.workspace, basename(ws.workspace), ws.sessions.length);
                  }}
                >
                  🗑
                </span>
                <span
                  className="ws-add"
                  role="button"
                  title="在此工作空间开启新会话"
                  onClick={(e) => {
                    e.stopPropagation();
                    newSessionIn(ws.workspace);
                  }}
                >
                  ＋
                </span>
              </div>
              {!isCollapsed && (
                <div className="ws-sessions">
                  {ws.sessions.length === 0 && <div className="ws-empty">（无会话）</div>}
                  {ws.sessions.map((s) => {
                    const sActive = active && s.sessionFile === state.sessionFile;
                    return (
                      <div
                        key={s.sessionFile}
                        className={`session-item${sActive ? " active" : ""}`}
                        title={s.sessionFile}
                        onClick={() => {
                          if (active) resumeSession(s.sessionFile);
                          else switchWorkspace(ws.workspace, s.sessionFile);
                        }}
                      >
                        <div className="session-item-title">{s.title}</div>
                        <div className="session-item-meta">
                          {fmtTime(s.updated)}
                          <span
                            className="session-delete"
                            role="button"
                            title="删除会话"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDelete(s.sessionFile, s.title);
                            }}
                          >
                            ✕
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="sidebar-footer">
        <button className="btn ghost" onClick={() => toggleSettings(true)}>
          ⚙ 设置
        </button>
      </div>
    </aside>
  );
}
