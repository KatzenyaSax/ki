import type { LibraryFile } from "@ki/shared";
import type { SpreadsheetCell, SpreadsheetRange, SheetSummary, WorkbookSummary } from "@ki/shared";

export type { SheetSummary, SpreadsheetCell, SpreadsheetRange, WorkbookSummary } from "@ki/shared";

/** 表格 (XLSX/CSV) 结构化模型 */

export type BasicCellStyle = {
  bold?: boolean;
  italic?: boolean;
  fontSize?: number;
  fontColor?: string;
  fillColor?: string;
  align?: "left" | "center" | "right";
  numberFormat?: string;
};

export type SpreadsheetOperation =
  | { op: "set_cell_value"; sheetId?: string; sheetName?: string; cell: string; value: string | number | boolean | null }
  | { op: "set_cell_formula"; sheetId?: string; sheetName?: string; cell: string; formula: string }
  | { op: "set_range_values"; sheetId?: string; sheetName?: string; start: string; values: (string | number | boolean | null)[][] }
  | { op: "clear_range"; sheetId?: string; sheetName?: string; range: string }
  | { op: "insert_rows"; sheetId?: string; sheetName?: string; start: number; count: number }
  | { op: "delete_rows"; sheetId?: string; sheetName?: string; start: number; count: number }
  | { op: "add_sheet"; name: string }
  | { op: "rename_sheet"; sheetId?: string; sheetName?: string; name: string }
  | { op: "delete_sheet"; sheetId?: string; sheetName?: string }
  | { op: "set_cell_style_basic"; sheetId?: string; sheetName?: string; range: string; style: BasicCellStyle };

export type SpreadsheetErrorCode =
  | "UNSUPPORTED"
  | "UNSUPPORTED_XLSX_FEATURE"
  | "FORMULA_REFERENCE_REVIEW_REQUIRED"
  | "INVALID_RANGE"
  | "TARGET_NOT_FOUND"
  | "RANGE_TOO_LARGE"
  | "VERIFY_FAILED";

export class SpreadsheetError extends Error {
  constructor(
    readonly code: SpreadsheetErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SpreadsheetError";
  }
}

export interface SpreadsheetApplyResult {
  file: LibraryFile;
  applied: string[];
  summary: WorkbookSummary;
}
