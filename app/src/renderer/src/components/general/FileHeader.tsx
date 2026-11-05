import { useState } from "react";
import type { KiApp, OpenFileTab } from "../../state.js";
import { Icon } from "../Icon.js";

/** 文件区顶部信息条: 文件名/类型/版本/保存状态/导出/回滚 — 不显示任何本地路径 */
export function FileHeader({ app, tab }: { app: KiApp; tab: OpenFileTab }) {
  const { file } = tab;
  const [confirmRevert, setConfirmRevert] = useState(false);
  const kindLabel =
    file.kind === "document" ? "Word 文档" : file.kind === "spreadsheet" ? "表格" : file.kind === "pdf" ? "PDF" : file.kind === "text" ? "文本" : "文件";
  return (
    <div className="file-header">
      <div className="file-header-main">
        <span className="file-kind-badge">{file.extension.replace(/^\./, "").toUpperCase() || "FILE"}</span>
        <span className="file-header-name" title={file.name}>
          {file.name}
        </span>
        <span className={`file-status${tab.dirty ? " dirty" : ""}`}>
          {tab.loading ? "载入中…" : tab.saving ? "保存中…" : tab.dirty ? "未保存" : `已保存 · revision ${file.revision}`}
        </span>
      </div>
      <span className="file-header-meta">
        {kindLabel} · {Math.max(1, Math.round(file.size / 1024))} KB
      </span>
      <div className="file-header-actions">
        {tab.dirty && (
          <button type="button" className="btn ghost small" disabled={tab.saving} onClick={() => void app.saveTab(file.id)}>
            保存
          </button>
        )}
        {file.revision > 1 &&
          !tab.dirty &&
          (confirmRevert ? (
            <button
              type="button"
              className="btn ghost small danger"
              onClick={() => {
                setConfirmRevert(false);
                void app.revertTab(file.id, file.revision - 1);
              }}
            >
              确认回到 revision {file.revision - 1}
            </button>
          ) : (
            <button type="button" className="btn ghost small" onClick={() => setConfirmRevert(true)} title="用上一版本内容创建新版本 (历史不删除)">
              回到上一版本
            </button>
          ))}
        <button type="button" className="btn ghost small" onClick={() => void app.exportFile(file.id)}>
          <Icon name="folder" size={13} /> 导出
        </button>
        <button type="button" className="icon-btn" title="关闭" onClick={() => app.requestCloseFile(file.id)}>
          <Icon name="x" size={15} />
        </button>
      </div>
    </div>
  );
}
