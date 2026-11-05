import type { KiApp, OpenFileTab } from "../../state.js";
import { Icon } from "../Icon.js";

/**
 * 多文件 Tab 条: 文件类型标签 + 文件名 + dirty 标记 + 关闭。
 * Tab 超出宽度横向滚动, 不压缩文件名; "+" 返回文件库首页。
 */
export function FileTabBar({
  app,
  tabs,
  activeFileId,
  onAdd,
}: {
  app: KiApp;
  tabs: OpenFileTab[];
  activeFileId: string | null;
  onAdd: () => void;
}) {
  return (
    <div className="file-tabs" role="tablist">
      <div className="file-tabs-scroll">
        {tabs.map((tab) => {
          const active = tab.file.id === activeFileId;
          return (
            <div
              key={tab.file.id}
              role="tab"
              aria-selected={active}
              className={`file-tab${active ? " active" : ""}${tab.dirty ? " dirty" : ""}`}
              onClick={() => app.activateFile(tab.file.id)}
              title={tab.file.name}
            >
              <span className="file-tab-kind">{tab.file.extension.replace(/^\./, "").toUpperCase() || "FILE"}</span>
              <span className="file-tab-name">{tab.file.name}</span>
              {tab.dirty && <span className="file-tab-dot" title="未保存" />}
              <button
                type="button"
                className="file-tab-close"
                aria-label={`关闭 ${tab.file.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  app.requestCloseFile(tab.file.id);
                }}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          );
        })}
        <button type="button" className="file-tab-add" onClick={onAdd} title="回到文件库">
          <Icon name="plus" size={14} />
        </button>
      </div>
    </div>
  );
}
