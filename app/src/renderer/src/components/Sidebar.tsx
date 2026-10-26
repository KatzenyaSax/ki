import { useEffect, useMemo, useRef, useState } from "react";
import type { KiApp } from "../state.js";
import { Icon } from "./Icon.js";
import { basename, closePopover, fmtTime } from "../utils.js";

/**
 * 侧边栏 (§3): 品牌 / 搜索 / 新建任务 / 工作空间树 / 设置。
 * - 搜索仅过滤会话与工作空间名 (文件搜索需要后端接口, 暂不提供)
 * - 当前会话浅色高亮 + 细强调线; 工作空间不再整块高亮
 * - 破坏性操作沿用原有二次确认
 */
export function Sidebar({ app, width }: { app: KiApp; width?: number }) {
  const {
    state,
    resumeSession,
    deleteSession,
    toggleSettings,
    createWorkspace,
    newSessionIn,
    switchWorkspace,
    deleteWorkspace,
    newSession,
    notify,
  } = app;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  // Ctrl/Cmd+K 聚焦搜索
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      state.workspaces
        .map((ws) => {
          const nameHit = basename(ws.workspace).toLowerCase().includes(q);
          const sessions = q && !nameHit ? ws.sessions.filter((s) => s.title.toLowerCase().includes(q)) : ws.sessions;
          return { ws, sessions, show: !q || nameHit || sessions.length > 0 };
        })
        .filter((x) => x.show),
    [state.workspaces, q],
  );

  const toggle = (ws: string) => {
    const next = new Set(collapsed);
    if (next.has(ws)) next.delete(ws);
    else next.add(ws);
    setCollapsed(next);
  };

  const startNewTask = () => {
    if (state.busy) {
      notify("当前任务正在运行，请先停止再新建任务");
      return;
    }
    newSession();
  };

  const handleDeleteWs = (ws: string, name: string, count: number) => {
    if (state.busy) {
      notify("当前任务正在运行，请先停止再删除工作空间");
      return;
    }
    if (window.confirm(`删除工作空间「${name}」及其全部 ${count} 个会话？此操作不可撤销。`)) {
      deleteWorkspace(ws);
    }
  };

  const handleDelete = (file: string, title: string) => {
    if (state.busy) {
      notify("当前任务正在运行，请先停止再删除会话");
      return;
    }
    if (window.confirm(`删除会话「${title}」？此操作不可撤销。`)) {
      deleteSession(file);
    }
  };

  return (
    <aside className="sidebar" style={width ? { width } : undefined}>
      <div className="sidebar-head">
        <div className="brand-logo">ki</div>
        <div className="brand-text">
          <div className="brand-name">ki</div>
          <div className="brand-sub">AI Coding Agent</div>
        </div>
      </div>

      <div className="sidebar-actions">
        <label className="search-box">
          <Icon name="search" size={14} className="search-icon" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            placeholder="搜索会话"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQuery("");
                e.currentTarget.blur();
              }
            }}
            aria-label="搜索会话"
          />
          {query ? (
            <button type="button" className="search-clear" onClick={() => setQuery("")} aria-label="清除搜索">
              <Icon name="x" size={12} />
            </button>
          ) : (
            <kbd className="search-kbd">Ctrl K</kbd>
          )}
        </label>

        <div className="new-task-row">
          <button type="button" className="btn primary new-task" onClick={startNewTask} disabled={state.busy}>
            <Icon name="plus" size={15} />
            新建任务
          </button>
          <details className="chip-menu new-task-more" data-popover>
            <summary className="btn icon-btn new-task-caret" title="更多新建选项" aria-label="更多新建选项">
              <Icon name="chevronDown" size={14} />
            </summary>
            <div className="menu-pop down right">
              <button type="button" className="menu-item" onClick={(e) => { closePopover(e.currentTarget); startNewTask(); }}>
                <Icon name="plus" size={14} /> 在当前工作空间新建任务
              </button>
              <button
                type="button"
                className="menu-item"
                onClick={(e) => {
                  closePopover(e.currentTarget);
                  void createWorkspace();
                }}
              >
                <Icon name="folder" size={14} /> 打开文件夹作为工作空间…
              </button>
            </div>
          </details>
        </div>
      </div>

      <div className="ws-list">
        {state.workspaces.length === 0 && <div className="sidebar-empty">还没有工作空间</div>}
        {state.workspaces.length > 0 && filtered.length === 0 && (
          <div className="sidebar-empty">没有匹配「{query.trim()}」的会话</div>
        )}
        {filtered.map(({ ws, sessions }) => {
          const active = ws.workspace === state.workspace;
          const isCollapsed = !active && !q && collapsed.has(ws.workspace);
          const wsName = basename(ws.workspace);
          return (
            <div key={ws.workspace} className={`ws-item ws-group${active ? " active" : ""}`}>
              <div className="ws-head">
                <button
                  type="button"
                  className="ws-toggle"
                  onClick={() => toggle(ws.workspace)}
                  title={ws.workspace}
                  aria-expanded={!isCollapsed}
                >
                  <Icon name="chevronDown" size={13} className={`ws-caret${isCollapsed ? " collapsed" : ""}`} />
                  <Icon name="folder" size={14} className="ws-folder" />
                  <span className="ws-name">{wsName}</span>
                </button>
                <span className="ws-count">{ws.sessions.length}</span>
                <span className="ws-actions">
                  <button
                    type="button"
                    className="icon-btn ws-add"
                    title="在此工作空间新建任务"
                    aria-label="在此工作空间新建任务"
                    onClick={() => newSessionIn(ws.workspace)}
                  >
                    <Icon name="plus" size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger"
                    title="删除此工作空间"
                    aria-label="删除此工作空间"
                    onClick={() => handleDeleteWs(ws.workspace, wsName, ws.sessions.length)}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                </span>
              </div>

              {!isCollapsed && (
                <div className="ws-sessions">
                  {sessions.length === 0 && <div className="ws-empty">{q ? "无匹配会话" : "暂无会话"}</div>}
                  {sessions.map((s) => {
                    const sActive = active && s.sessionFile === state.sessionFile;
                    const openSession = () => {
                      if (active) resumeSession(s.sessionFile);
                      else switchWorkspace(ws.workspace, s.sessionFile);
                    };
                    return (
                      <div
                        key={s.sessionFile}
                        className={`session-item${sActive ? " active" : ""}`}
                        onClick={(e) => {
                          // 行内空白也可点击 (按钮点击由按钮自己处理, 避免双触发)
                          if (e.target === e.currentTarget) openSession();
                        }}
                      >
                        <button type="button" className="session-main" title={s.sessionFile} onClick={openSession}>
                          <Icon name="message" size={13} className="session-icon" />
                          <span className="session-title session-item-title">{s.title}</span>
                          <span className="session-time">{fmtTime(s.updated)}</span>
                        </button>
                        <button
                          type="button"
                          className="session-del session-delete icon-btn danger"
                          title="删除会话"
                          aria-label="删除会话"
                          onClick={() => handleDelete(s.sessionFile, s.title)}
                        >
                          <Icon name="trash" size={13} />
                        </button>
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
        <button
          type="button"
          className={`footer-item${state.showSettings ? " active" : ""}`}
          onClick={() => toggleSettings(true)}
        >
          <Icon name="settings" size={15} />
          设置
        </button>
      </div>
    </aside>
  );
}
