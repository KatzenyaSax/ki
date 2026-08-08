import type { KiApp } from "../state.js";

/**
 * 无会话引导页: 侧边栏没有任何会话时显示, 替代交互区。
 * 引导用户: 创建新的工作空间 / 在工作空间下新建会话。
 */

export function EmptyGuide({ app }: { app: KiApp }) {
  const { state, createWorkspace, newSessionIn } = app;

  return (
    <main className="chat">
      <header className="chat-header">
        <span className="chat-title">ki</span>
        <span className="chat-workspace" title={state.workspace ?? ""}>
          {state.workspace}
        </span>
      </header>
      <div className="empty-guide">
        <div className="empty-guide-icon">🗂️</div>
        <h2>这里还没有会话</h2>
        <p>
          当前工作空间还没有任何会话。
          <br />
          在左侧侧边栏可以：
        </p>
        <div className="empty-guide-steps">
          <div className="empty-guide-step">
            <span className="empty-guide-badge">1</span>
            <span>
              点击顶部 <b>＋ 创建新的工作空间</b>，选择一个目录作为新的工作空间
            </span>
          </div>
          <div className="empty-guide-step">
            <span className="empty-guide-badge">2</span>
            <span>
              或点击某个工作空间右侧的 <b>＋</b>，在该工作空间下开启一个新会话
            </span>
          </div>
        </div>
        <div className="empty-guide-actions">
          <button className="btn primary big" onClick={() => void createWorkspace()}>
            ＋ 创建新的工作空间
          </button>
          {state.workspace && (
            <button className="btn ghost" onClick={() => newSessionIn(state.workspace!)}>
              在当前工作空间新建会话
            </button>
          )}
        </div>
      </div>
    </main>
  );
}
