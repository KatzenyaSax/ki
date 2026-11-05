import type { KiApp, OpenFileTab } from "../../state.js";
import { TextEditor } from "./TextEditor.js";
import { DocxViewer } from "./DocxViewer.js";
import { SpreadsheetEditor } from "./SpreadsheetEditor.js";
import { PdfViewer } from "./PdfViewer.js";
import { Icon } from "../Icon.js";

/**
 * 按文件类型选择展示器/编辑器。
 * 每种文件类型独立组件状态 (以 fileId 为 key), 切换 Tab 不丢失其他文件的编辑状态。
 */
export function FileEditorPane({ app, tab }: { app: KiApp; tab: OpenFileTab }) {
  const ext = tab.file.extension.toLowerCase();
  const key = `${tab.file.id}:${tab.file.revision}`;

  if (tab.file.kind === "text" || [".txt", ".md", ".markdown"].includes(ext)) {
    return <TextEditor key={tab.file.id} app={app} tab={tab} />;
  }
  if (ext === ".docx") return <DocxViewer key={key} app={app} tab={tab} />;
  if (ext === ".xlsx" || ext === ".csv" || ext === ".tsv") {
    return <SpreadsheetEditor key={key} app={app} tab={tab} />;
  }
  if (ext === ".pdf") return <PdfViewer key={key} app={app} tab={tab} />;

  return (
    <div className="editor-state unsupported">
      <Icon name="file" size={22} />
      <div>
        该格式首期只能在文件库中保留与导出（{ext || "未知类型"}）。
        <br />
        文档/表格 Agent 工具支持 .docx / .xlsx / .csv；其他格式暂不解析。
      </div>
    </div>
  );
}
