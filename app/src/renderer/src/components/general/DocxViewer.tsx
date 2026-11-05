import { useEffect, useRef, useState } from "react";
import { parseAsync, renderDocument } from "docx-preview";
import type { KiApp, OpenFileTab } from "../../state.js";
import { Icon } from "../Icon.js";

/**
 * DOCX 预览 (docx-preview):
 * - 只负责把已有 DOCX 渲染成 HTML; 不是 Word 编辑器, 分页来自文档已有分页信息;
 * - 内容按不可信数据处理: 不执行文档中的脚本, 外部链接不自动打开;
 * - 选区 → document_text 上下文 (blockId 只在 Core 返回的段列表中能唯一匹配时提供).
 */

const MAX_PREVIEW_BYTES = 50 * 1024 * 1024;

interface DocBlock {
  kind: "paragraph" | "table_cell";
  blockId: string;
  text: string;
}

export function DocxViewer({ app, tab }: { app: KiApp; tab: OpenFileTab }) {
  const { file } = tab;
  const { requestAsync, setSelection } = app;
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const blocksRef = useRef<DocBlock[]>([]);
  const renderSeq = useRef(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const seq = ++renderSeq.current;
    let url: string | null = null;
    setState("loading");
    setError(null);
    host.innerHTML = "";
    blocksRef.current = [];
    setSelection(null);

    if (file.size > MAX_PREVIEW_BYTES) {
      setState("error");
      setError(`文件过大 (${Math.round(file.size / 1024 / 1024)}MB), 超过预览上限 ${MAX_PREVIEW_BYTES / 1024 / 1024}MB`);
      return;
    }

    void (async () => {
      try {
        url = await window.ki.getFileContentUrl(file.id, file.revision);
        if (!url) throw new Error("无法生成内容地址");
        const response = await fetch(url);
        if (!response.ok) throw new Error(`读取失败 (${response.status})`);
        const buffer = await response.arrayBuffer();
        if (renderSeq.current !== seq) return;
        const options = {
          breakPages: true,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          ignoreLastRenderedPageBreak: false,
          experimental: false,
        } as const;
        // 分段渲染 + 超时保护: 第三方解析器异常时给出明确错误, 不无限转圈
        const parsed = await Promise.race([
          parseAsync(buffer, options),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("文档解析超时")), 20_000)),
        ]);
        if (renderSeq.current !== seq) return;
        const nodes = await Promise.race([
          renderDocument(parsed, options),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("文档渲染超时")), 20_000)),
        ]);
        if (renderSeq.current !== seq) return;
        host.innerHTML = "";
        for (const node of nodes) host.appendChild(node);
        // 文档内的链接不自动导航 (不可信内容)
        host.querySelectorAll("a").forEach((a) => {
          a.setAttribute("rel", "noreferrer noopener");
          a.addEventListener("click", (e) => e.preventDefault());
        });
        // 段列表: 用于选区 → blockId 的保守映射
        try {
          const data = await requestAsync<{ snapshot?: { blocks?: DocBlock[] } }>("document_read", {
            fileId: file.id,
            revision: file.revision,
            limit: 400,
          });
          blocksRef.current = data.snapshot?.blocks ?? [];
        } catch {
          blocksRef.current = [];
        }
        setState("ready");
      } catch (err) {
        if (renderSeq.current !== seq) return;
        setState("error");
        setError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      renderSeq.current++;
      host.innerHTML = "";
    };
  }, [file.id, file.revision, file.size, requestAsync, setSelection]);

  /** 选区 → 上下文: 只有能唯一定位到某个 block 时才带 blockId, 否则只传文本 */
  const onMouseUp = () => {
    const sel = window.getSelection();
    const text = sel?.toString() ?? "";
    const host = hostRef.current;
    if (!host || !sel || sel.rangeCount === 0 || !text.trim() || !host.contains(sel.anchorNode)) {
      setSelection(null);
      return;
    }
    const normalized = text.replace(/\s+/g, " ").trim();
    const matches = blocksRef.current.filter((b) => b.text.replace(/\s+/g, " ").trim() === normalized);
    const blockId = matches.length === 1 ? matches[0]!.blockId : undefined;
    setSelection({
      type: "document_text",
      fileId: file.id,
      revision: file.revision,
      ...(blockId ? { blockId } : {}),
      selectedText: text.slice(0, 4000),
    });
  };

  return (
    <div className="docx-viewer" onMouseUp={onMouseUp}>
      <div className="docx-note">
        <Icon name="info" size={13} />
        预览由 docx-preview 渲染, 分页与字体可能和 Word 不完全一致；AI 修改只支持简单段落/表格单元格。
      </div>
      {state === "loading" && <div className="editor-state">正在渲染文档…</div>}
      {state === "error" && (
        <div className="editor-state error">
          <Icon name="alert" size={16} /> 预览失败: {error}
        </div>
      )}
      <div ref={hostRef} className="docx-pages" />
    </div>
  );
}
