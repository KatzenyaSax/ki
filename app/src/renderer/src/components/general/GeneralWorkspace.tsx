import { useEffect, useRef, useState } from "react";
import { generalContextOf, type KiApp } from "../../state.js";
import { GeneralTopBar } from "./GeneralTopBar.js";
import { FileTabBar } from "./FileTabBar.js";
import { FileHeader } from "./FileHeader.js";
import { FileEditorPane } from "./FileEditorPane.js";
import { ResizableSplitView } from "./ResizableSplitView.js";
import { SelectionContextToolbar } from "./SelectionContextToolbar.js";
import { ChatPanel } from "../ChatView.js";
import { SettingsPage } from "../SettingsPage.js";
import { Icon } from "../Icon.js";

/**
 * General 工作区: 多文件 Tab + 可调整双栏 (文件编辑/预览 | Agent ChatPanel)。
 * prompt 上下文快照在提交时由 state 构建 (activeFile/openedFiles/selection);
 * Agent 修改完成后刷新对应文件的新 revision。
 */
export function GeneralWorkspace({ app, onHome }: { app: KiApp; onHome: () => void }) {
  const { state } = app;
  const [seed, setSeed] = useState<{ text: string; nonce: number } | undefined>(undefined);
  const activeTab = state.openedFiles.find((t) => t.file.id === state.activeFileId) ?? null;
  const prevBusy = useRef(state.busy);
  const { refreshTab, refreshFiles } = app;

  // Agent 一轮结束: 刷新受影响的文件 + 文件库列表 (变更卡片携带 fileId)
  useEffect(() => {
    if (prevBusy.current && !state.busy) {
      const ids = new Set<string>();
      for (const card of Object.values(state.cards)) {
        for (const c of card.changes ?? []) if (c.fileId) ids.add(c.fileId);
      }
      for (const id of ids) void refreshTab(id);
      void refreshFiles();
    }
    prevBusy.current = state.busy;
  }, [state.busy, state.cards, refreshTab, refreshFiles]);

  const context = generalContextOf(state);

  const askFromSelection = (text: string) => {
    setSeed({ text, nonce: Date.now() });
  };

  return (
    <div className="general-shell">
      <GeneralTopBar app={app} />

      {state.showSettings ? (
        <div className="general-main">
          <SettingsPage app={app} />
        </div>
      ) : (
        <div className="general-workspace">
          <div className="workspace-top">
            <button type="button" className="link-btn workspace-home" onClick={onHome}>
              <Icon name="chevronLeft" size={14} /> 文件库
            </button>
            <FileTabBar app={app} tabs={state.openedFiles} activeFileId={state.activeFileId} onAdd={onHome} />
          </div>

          {activeTab ? (
            <>
              <FileHeader app={app} tab={activeTab} />
              <SelectionContextToolbar
                selection={state.selectionContext}
                onAsk={askFromSelection}
                onClear={() => app.setSelection(null)}
              />
              <ResizableSplitView
                ratio={state.layout.splitRatio}
                chatCollapsed={state.layout.chatCollapsed}
                onRatioChange={(ratio) => app.updateLayout({ splitRatio: ratio })}
                onToggleChat={() => app.updateLayout({ chatCollapsed: !state.layout.chatCollapsed })}
                left={<FileEditorPane app={app} tab={activeTab} />}
                right={
                  <ChatPanel
                    app={app}
                    seed={seed}
                    general={{
                      context,
                      header: (
                        <div className="general-chat-head-inner">
                          <span>
                            <Icon name="spark" size={13} /> KI Agent
                          </span>
                          <span className="general-chat-current" title={activeTab.file.name}>
                            当前文件：{activeTab.file.name}
                          </span>
                        </div>
                      ),
                    }}
                  />
                }
              />
            </>
          ) : (
            <div className="editor-state">
              <Icon name="file" size={22} />
              <div>
                没有打开的文件。
                <button type="button" className="link-btn" onClick={onHome}>
                  回到文件库
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
