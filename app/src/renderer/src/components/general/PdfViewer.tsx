import { useEffect, useState } from "react";
import type { KiApp, OpenFileTab } from "../../state.js";
import { Icon } from "../Icon.js";

/**
 * PDF 预览 (Electron 内置查看器)。
 * 首期只读; 内置 PDF 查看器不向页面暴露文本选区 API, 因此 PDF 选区上下文暂不提供
 * (限制在 UI 明确标注, 不用假数据冒充)。
 */
export function PdfViewer({ app, tab }: { app: KiApp; tab: OpenFileTab }) {
  const { file } = tab;
  const { setSelection } = app;
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSelection(null);
    void window.ki
      .getFileContentUrl(file.id, file.revision)
      .then((u) => {
        if (cancelled) return;
        if (!u) setError("无法生成内容地址");
        else setUrl(u);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [file.id, file.revision, setSelection]);

  if (error) {
    return (
      <div className="editor-state error">
        <Icon name="alert" size={16} /> {error}
      </div>
    );
  }
  if (!url) return <div className="editor-state">正在打开 PDF…</div>;

  return (
    <div className="pdf-viewer">
      <div className="editor-inline-note">
        PDF 首期只读预览。内置查看器不提供页面内选区 API，因此暂不能把 PDF 选中文字直接交给 AI；
        可以让 KI 读取文件名/结构信息，或在聊天里粘贴需要分析的文本。
      </div>
      <iframe className="pdf-frame" src={url} title={file.name} />
    </div>
  );
}
