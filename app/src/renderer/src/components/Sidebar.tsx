import type { KiApp } from "../state.js";

/**
 * 会话侧边栏 (R6-1/R6-3): 新会话 + 会话列表 (自动标题) + 删除 (二次确认) + 设置入口。
 */

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

export function Sidebar({ app }: { app: KiApp }) {
  const { state, newSession, resumeSession, deleteSession, toggleSettings } = app;

  const handleDelete = (file: string, title: string) => {
    if (window.confirm(`删除会话「${title}」？此操作不可撤销。`)) {
      deleteSession(file);
    }
  };

  return (
    <aside className="sidebar">
      <button className="btn new-session" onClick={newSession}>
        ＋ 新会话
      </button>

      <div className="sidebar-workspace" title={state.workspace ?? ""}>
        <span className="sidebar-workspace-label">工作目录</span>
        <span className="sidebar-workspace-path">{state.workspace}</span>
      </div>

      <div className="session-list">
        {state.sessions.length === 0 && <div className="sidebar-empty">还没有会话</div>}
        {state.sessions.map((s) => {
          const active = s.sessionFile === state.sessionFile;
          return (
            <div
              key={s.sessionFile}
              className={`session-item${active ? " active" : ""}`}
              onClick={() => !active && resumeSession(s.sessionFile)}
              title={s.sessionFile}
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

      <div className="sidebar-footer">
        <button className="btn ghost" onClick={() => toggleSettings(true)}>
          ⚙ 设置
        </button>
      </div>
    </aside>
  );
}
