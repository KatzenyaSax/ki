import type { SelectionContext } from "@ki/shared";
import { Icon } from "../Icon.js";

/**
 * 选区 → Agent 的轻量操作入口。
 * 只生成 prompt 种子 (不直接发送), 用户可在输入框补充要求后发送。
 */
export function SelectionContextToolbar({
  selection,
  onAsk,
  onClear,
}: {
  selection: SelectionContext | null;
  onAsk: (text: string) => void;
  onClear: () => void;
}) {
  if (!selection) return null;
  const label =
    selection.type === "spreadsheet_range"
      ? `${selection.sheetName}!${selection.range}`
      : selection.type === "pdf_text"
        ? `PDF${selection.page ? ` 第 ${selection.page} 页` : ""}`
        : selection.blockId
          ? `段落 ${selection.blockId}`
          : "选中文本";
  const preview =
    selection.type === "spreadsheet_range"
      ? selection.values
        ? `${selection.values.length} 行 × ${selection.values[0]?.length ?? 0} 列`
        : "区域"
      : selection.selectedText.replace(/\s+/g, " ").slice(0, 40);

  const ask = (prefix: string) => {
    const quote =
      selection.type === "document_text" || selection.type === "pdf_text"
        ? `“${selection.selectedText.slice(0, 1500)}”`
        : `${selection.sheetName}!${selection.range}`;
    onAsk(`${prefix} ${quote}`);
  };

  return (
    <div className="selection-toolbar">
      <span className="selection-label" title={preview}>
        <Icon name="file" size={12} /> {label}
      </span>
      <button type="button" className="btn ghost small" onClick={() => ask("解释这段内容：")}>
        解释
      </button>
      <button type="button" className="btn ghost small" onClick={() => ask("润色这段内容：")}>
        润色
      </button>
      <button type="button" className="btn ghost small" onClick={() => ask("改写这段内容：")}>
        改写
      </button>
      <button type="button" className="btn ghost small" onClick={() => ask("分析这段内容：")}>
        询问 AI
      </button>
      <button type="button" className="icon-btn" onClick={onClear} aria-label="清除选区">
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}
