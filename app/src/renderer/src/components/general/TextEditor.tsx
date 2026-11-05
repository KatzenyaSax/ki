import { useCallback, useEffect, useRef, useState } from "react";
import type { KiApp, OpenFileTab } from "../../state.js";
import { Icon } from "../Icon.js";

/**
 * 纯文本 / Markdown 编辑器。
 * - 草稿存在模块级 draft store (state.ts), dirty 标记驱动 Tab 状态与退出确认;
 * - Ctrl/Cmd+S 保存 (乐观锁 revision);
 * - 选区 → document_text 上下文 (带 revision; 无 blockId, DOCX 才有).
 */

export function TextEditor({ app, tab }: { app: KiApp; tab: OpenFileTab }) {
  const { file } = tab;
  const { requestAsync, getDraft, setSelection } = app;
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const baseContentRef = useRef<string>("");

  // 载入内容 (fileId / revision 变化时重读; 避免慢请求覆盖新文件)
  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setError(null);
    void app
      .requestAsync<{ kind: string; text?: string; truncated?: boolean; readOnly?: boolean }>("get_file_content", {
        fileId: file.id,
        revision: file.revision,
      })      .then((data) => {
        if (cancelled) return;
        if (data.kind !== "text") {
          setError("该文件不是纯文本");
          return;
        }
        baseContentRef.current = data.text ?? "";
        // 切换 Tab 后回来: 优先恢复未保存草稿; 若文件已被其他操作修改 (revision 变化),
        // 保留用户草稿并明确提示冲突, 不静默丢掉输入
        const draft = getDraft(file.id);
        if (draft) {
          setContent(draft.content);
          if (draft.revision !== file.revision) {
            setError(
              `文件已被其他操作修改 (revision ${draft.revision} → ${file.revision})；未保存内容仍保留，保存会提示版本冲突，可复制备份后重新载入`,
            );
          }
        } else {
          setContent(data.text ?? "");
        }
        if (data.truncated) setError("文件较大, 只加载了前 1MB (只读预览)");
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [file.id, file.revision, reloadKey, requestAsync, getDraft]);

  const syncSelection = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    const { selectionStart, selectionEnd } = ta;
    if (selectionStart === selectionEnd) {
      setSelection(null);
      return;
    }
    const selectedText = ta.value.slice(selectionStart, selectionEnd);
    if (!selectedText.trim()) {
      setSelection(null);
      return;
    }
    setSelection({
      type: "document_text",
      fileId: file.id,
      revision: file.revision,
      selectedText: selectedText.slice(0, 4000),
      locator: { startOffset: selectionStart, endOffset: selectionEnd },
    });
  }, [file.id, file.revision, setSelection]);

  const onChange = (value: string) => {
    setContent(value);
    if (value === baseContentRef.current) app.dropDraft(file.id);
    else app.setDraft(file.id, value, file.revision);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void app.saveTab(file.id);
    }
  };

  if (error && content === null) {
    return (
      <div className="editor-state error">
        <Icon name="alert" size={16} /> {error}
      </div>
    );
  }
  if (content === null) {
    return <div className="editor-state">正在读取文件…</div>;
  }

  return (
    <div className="text-editor">
      <div className="text-editor-bar">
        <span className="text-editor-hint">纯文本编辑 · Ctrl+S 保存 · 选中文字可作为 AI 上下文</span>
        <span className="text-editor-meta">
          revision {file.revision}
          {tab.dirty ? " · 未保存" : ""}
          {tab.saving ? " · 保存中…" : ""}
        </span>
        <button
          type="button"
          className="btn ghost small"
          disabled={!tab.dirty || tab.saving}
          onClick={() => void app.saveTab(file.id)}
        >
          保存
        </button>
        <button
          type="button"
          className="btn ghost small"
          onClick={() => {
            if (tab.dirty && !window.confirm("放弃未保存的修改并重新从文件库载入？")) return;
            app.dropDraft(file.id);
            setReloadKey((k) => k + 1);
          }}
          title="重新从文件库读取 (会放弃未保存草稿)"
        >
          重新载入
        </button>
      </div>
      {error && <div className="editor-inline-note">{error}</div>}
      <textarea
        ref={taRef}
        className="text-editor-area"
        value={content}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onKeyUp={syncSelection}
        onMouseUp={syncSelection}
        onBlur={() => setSelection(null)}
      />
    </div>
  );
}
