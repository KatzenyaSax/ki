import type { KiApp } from "../state.js";
import { AppBar } from "./AppBar.js";
import { Icon } from "./Icon.js";

/**
 * 无会话引导页: 当前工作空间还没有任何会话时显示。
 * 只提供真实可用的两个动作 (新建任务 / 打开文件夹), 不伪造入口。
 */
export function EmptyGuide({ app }: { app: KiApp }) {
  const { state, createWorkspace, newSessionIn } = app;

  return (
    <main className="chat">
      <AppBar app={app} />
      <div className="empty-guide">
        <div className="empty-guide-icon">
          <Icon name="message" size={26} />
        </div>
        <h2>开始第一个任务</h2>
        <p>
          当前工作空间还没有会话。
          <br />
          描述你想让 ki 完成的事情，它会读文件、执行命令，并在改动前先问你。
        </p>
        <div className="empty-guide-actions">
          {state.workspace && (
            <button className="btn primary big" onClick={() => newSessionIn(state.workspace!)}>
              <Icon name="plus" size={16} /> 新建任务
            </button>
          )}
          <button className="btn ghost" onClick={() => void createWorkspace()}>
            <Icon name="folder" size={15} /> 打开其他文件夹
          </button>
        </div>
        <p className="empty-guide-hint">在左侧可以切换工作空间，或搜索历史会话</p>
      </div>
    </main>
  );
}
