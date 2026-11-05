import { useState } from "react";
import type { KiApp } from "../state.js";
import { Icon } from "./Icon.js";
import { ModeSwitcher } from "./ModeSwitcher.js";
import { basename, closePopover, copyText } from "../utils.js";

/**
 * 顶部应用栏 (§4): 当前工作空间 → 完整路径。
 * 工作空间按钮打开真实列表 (切换 / 打开新文件夹); 路径点击复制。
 * 右侧留白避开 Windows 原生窗口按钮覆盖层 (titleBarOverlay)。
 */
export function AppBar({ app }: { app: KiApp }) {
  const { state, switchWorkspace, createWorkspace, notify } = app;
  const [copied, setCopied] = useState(false);
  const name = state.workspace ? basename(state.workspace) : "未选择工作空间";

  const copyPath = async () => {
    if (!state.workspace) return;
    const ok = await copyText(state.workspace);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } else {
      notify("复制失败");
    }
  };

  return (
    <header className="app-bar">
      <details className="chip-menu ws-switch" data-popover>
        <summary className="ws-switch-btn" title="切换工作空间">
          <Icon name="folder" />
          <span className="ws-switch-name">{name}</span>
          <Icon name="chevronDown" size={14} className="ws-switch-caret" />
        </summary>
        <div className="menu-pop down">
          <div className="menu-label">工作空间</div>
          {state.workspaces.length === 0 && <div className="menu-empty">还没有工作空间</div>}
          {state.workspaces.map((w) => {
            const active = w.workspace === state.workspace;
            return (
              <button
                key={w.workspace}
                type="button"
                className={`menu-item${active ? " active" : ""}`}
                title={w.workspace}
                onClick={(e) => {
                  closePopover(e.currentTarget);
                  if (!active) switchWorkspace(w.workspace);
                }}
              >
                <Icon name="folder" size={14} />
                <span className="menu-item-main">{basename(w.workspace)}</span>
                <span className="menu-item-meta">{w.sessions.length}</span>
              </button>
            );
          })}
          <div className="menu-sep" />
          <button
            type="button"
            className="menu-item"
            onClick={(e) => {
              closePopover(e.currentTarget);
              void createWorkspace();
            }}
          >
            <Icon name="plus" size={14} /> 打开文件夹作为工作空间…
          </button>
        </div>
      </details>

      <div className="app-bar-spacer" />

      <ModeSwitcher app={app} />

      {state.workspace && (
        <button
          type="button"
          className="path-chip"
          onClick={() => void copyPath()}
          title={`${state.workspace}\n点击复制路径`}
        >
          <span className="path-text">{state.workspace}</span>
          {copied && <span className="path-copied">已复制</span>}
          <Icon name={copied ? "check" : "copy"} size={13} className="path-copy" />
        </button>
      )}
    </header>
  );
}
