import type { LibraryFile } from "@ki/shared";
import type { DocumentBlock, DocumentSnapshot, DocumentTableSummary } from "@ki/shared";

export type { DocumentBlock, DocumentParagraphBlock, DocumentTableCellBlock, DocumentSnapshot, DocumentTableSummary } from "@ki/shared";

/** 文档 (DOCX) 结构化模型 — Agent 与 UI 通过 blockId 定位, 不接触 XML/绝对路径 */

export type DocumentOperation =
  | { op: "replace_paragraph_text"; blockId: string; text: string; expectedOldText?: string }
  | { op: "insert_paragraph_after"; blockId: string; text: string }
  | { op: "append_paragraph"; text: string }
  | { op: "delete_paragraph"; blockId: string; expectedOldText?: string }
  | { op: "replace_table_cell_text"; tableIndex: number; rowIndex: number; cellIndex: number; text: string; expectedOldText?: string };

export type DocumentErrorCode =
  | "INVALID_DOCX"
  | "UNSUPPORTED_DOCX_STRUCTURE"
  | "TARGET_NOT_FOUND"
  | "TARGET_MISMATCH"
  | "VERIFY_FAILED";

export class DocumentError extends Error {
  constructor(
    readonly code: DocumentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DocumentError";
  }
}

export interface DocumentApplyResult {
  file: LibraryFile;
  snapshot: DocumentSnapshot;
  /** 实际生效的操作描述 (供 Agent 摘要) */
  applied: string[];
}
