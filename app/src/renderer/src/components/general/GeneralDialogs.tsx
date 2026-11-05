import type { KiApp } from "../../state.js";
import { Icon } from "../Icon.js";

/**
 * General 模式的全局确认弹窗:
 * - 切换模式时存在未保存修改 → 保存/放弃/取消;
 * - 关闭 dirty Tab → 保存/放弃/取消。
 * 默认焦点是"取消"(安全选项)。
 */
export function GeneralDialogs({ app }: { app: KiApp }) {
  const { state } = app;
  const dirtyCount = state.openedFiles.filter((t) => t.dirty).length;

  const modeDialog = state.pendingModeSwitch && (
    <div className="dialog-backdrop" onClick={() => void app.resolveModeSwitch("cancel")}>
      <div className="dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-title">切换模式前需要处理未保存的修改</div>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void app.resolveModeSwitch("cancel")}
            aria-label="取消切换"
          >
            <Icon name="x" size={15} />
          </button>
        </div>
        <p className="dialog-text">
          有 {dirtyCount} 个文件尚未保存。切换到
          {state.pendingModeSwitch === "coding" ? " Coding 模式" : " 通用模式"}前请选择处理方式。
        </p>
        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={() => void app.resolveModeSwitch("cancel")} autoFocus>
            取消
          </button>
          <button type="button" className="btn danger" onClick={() => void app.resolveModeSwitch("discard")}>
            放弃修改并切换
          </button>
          <button type="button" className="btn primary" onClick={() => void app.resolveModeSwitch("save")}>
            保存并切换
          </button>
        </div>
      </div>
    </div>
  );

  const closeTarget = state.openedFiles.find((t) => t.file.id === state.pendingCloseFileId);
  const closeDialog = closeTarget && (
    <div className="dialog-backdrop" onClick={() => void app.resolveCloseFile("cancel")}>
      <div className="dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-title">关闭「{closeTarget.file.name}」？</div>
          <button type="button" className="icon-btn" onClick={() => void app.resolveCloseFile("cancel")} aria-label="取消">
            <Icon name="x" size={15} />
          </button>
        </div>
        <p className="dialog-text">该文件有未保存的修改。关闭前请选择处理方式。</p>
        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={() => void app.resolveCloseFile("cancel")} autoFocus>
            取消
          </button>
          <button type="button" className="btn danger" onClick={() => void app.resolveCloseFile("discard")}>
            放弃修改
          </button>
          <button type="button" className="btn primary" onClick={() => void app.resolveCloseFile("save")}>
            保存并关闭
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {modeDialog}
      {closeDialog}
    </>
  );
}
