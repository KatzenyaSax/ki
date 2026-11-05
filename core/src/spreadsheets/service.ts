import path from "node:path";
import type { FileChange, LibraryFile } from "@ki/shared";
import type { LibraryService } from "../library/service.js";
import { LibraryError } from "../library/types.js";
import { generalFileChange } from "../util/general-change.js";
import { formatRange, parseCell, parseRange, rangeCellCount } from "./a1.js";
import { normalizeCsvRows, parseCsv, stringifyCsv } from "./csv-adapter.js";
import {
  SpreadsheetError,
  type BasicCellStyle,
  type SpreadsheetCell,
  type SpreadsheetOperation,
  type SpreadsheetRange,
  type WorkbookSummary,
} from "./types.js";
import {
  applyWorkbookOperations,
  createWorkbook,
  detectUnsupportedFeatures,
  loadWorkbook,
  readWorkbookRange,
  workbookToSummary,
} from "./xlsx-adapter.js";

/**
 * 表格服务: XLSX (ExcelJS) / CSV (自带 RFC4180 实现)。
 * Agent 工具与 RPC 共用; Renderer 不解析二进制。
 */

const MAX_RANGE_CELLS = 10_000;
const MAX_CSV_BYTES = 50 * 1024 * 1024;
const CSV_SHEET_ID = "1";
const CSV_SHEET_NAME = "Sheet1";

export interface RangeRef {
  sheetId?: string;
  sheetName?: string;
  range: string;
}

export interface SheetDefaults {
  sheetId?: string;
  sheetName?: string;
}

export class SpreadsheetService {
  constructor(private readonly library: LibraryService) {}

  async createSpreadsheet(name: string): Promise<LibraryFile> {
    const fileName = /\.xlsx$/i.test(name) ? name : `${name}.xlsx`;
    const bytes = await createWorkbook();
    return this.library.createFile({ name: fileName, kind: "spreadsheet", bytes });
  }

  async summary(fileId: string, revision?: number): Promise<WorkbookSummary> {
    const file = this.#spreadsheet(fileId);
    const rev = revision ?? file.revision;
    const bytes = this.library.readFileBytes(fileId, rev);
    if (isCsv(file)) return this.#csvSummary(file, rev, bytes);
    const unsupported = detectUnsupportedFeatures(bytes);
    const wb = await loadWorkbook(bytes);
    return workbookToSummary(wb, file.id, rev, {
      unsupportedFeatures: unsupported,
      warnings: unsupported.length > 0 ? ["检测到未验证的高级结构: 首期只读, 禁止写回"] : [],
    });
  }

  async getRange(fileId: string, ref: RangeRef, revision?: number, defaults?: SheetDefaults): Promise<SpreadsheetRange> {
    const file = this.#spreadsheet(fileId);
    const rev = revision ?? file.revision;
    const bytes = this.library.readFileBytes(fileId, rev);
    if (isCsv(file)) return this.#csvRange(file, rev, bytes, ref);
    const wb = await loadWorkbook(bytes);
    return readWorkbookRange(wb, file.id, rev, ref, defaults);
  }

  /** 执行一组原子操作: 全部成功才产生新 revision; 失败不留下半成品 */
  async applyOperations(
    fileId: string,
    expectedRevision: number,
    operations: SpreadsheetOperation[],
    defaults?: SheetDefaults,
  ): Promise<{ file: LibraryFile; changes: FileChange[]; applied: string[]; summary: WorkbookSummary }> {
    const file = this.#spreadsheet(fileId);
    if (!Array.isArray(operations) || operations.length === 0) {
      throw new SpreadsheetError("INVALID_RANGE", "没有要执行的操作");
    }
    if (operations.length > 50) throw new SpreadsheetError("INVALID_RANGE", "单次最多 50 个操作");
    const bytes = this.library.readFileBytes(fileId, file.revision);
    if (isCsv(file)) {
      const result = this.#csvApply(file, bytes, expectedRevision, operations);
      return result;
    }
    const result = await applyWorkbookOperations(bytes, operations, { defaults });
    const updated = this.library.writeRevision(fileId, result.bytes, { expectedRevision });
    const summary = await this.summary(updated.id, updated.revision);
    const changes = [
      generalFileChange({
        fileId: updated.id,
        fileName: updated.name,
        revision: updated.revision,
        fileKind: "spreadsheet",
        fallback: { added: result.applied.length, removed: 0 },
        location: firstLocation(operations, summary),
      }),
    ];
    return { file: updated, changes, applied: result.applied, summary };
  }

  // ---- CSV ----

  #csvRows(file: LibraryFile, bytes: Buffer): string[][] {
    if (bytes.length > MAX_CSV_BYTES) {
      throw new SpreadsheetError("UNSUPPORTED", `CSV 文件过大 (${Math.round(bytes.length / 1024 / 1024)}MB), 首期上限 ${MAX_CSV_BYTES / 1024 / 1024}MB`);
    }
    const delimiter = file.extension === ".tsv" ? "\t" : ",";
    return normalizeCsvRows(parseCsv(bytes.toString("utf8"), { delimiter }));
  }

  #csvSummary(file: LibraryFile, revision: number, bytes: Buffer): WorkbookSummary {
    const rows = this.#csvRows(file, bytes);
    const columnCount = rows.reduce((n, r) => Math.max(n, r.length), 0);
    return {
      fileId: file.id,
      revision,
      kind: "csv",
      sheets: [
        {
          sheetId: CSV_SHEET_ID,
          name: CSV_SHEET_NAME,
          state: "visible",
          rowCount: rows.length,
          columnCount,
          merges: [],
        },
      ],
      activeSheetId: CSV_SHEET_ID,
      warnings: ["CSV 为纯文本表格: 不支持公式/多工作表/样式 (首期)"],
    };
  }

  #csvRange(file: LibraryFile, revision: number, bytes: Buffer, ref: RangeRef): SpreadsheetRange {
    const rows = this.#csvRows(file, bytes);
    const range = parseRange(ref.range);
    const count = rangeCellCount(range);
    if (count > MAX_RANGE_CELLS) {
      throw new SpreadsheetError("RANGE_TOO_LARGE", `请求区域 ${ref.range} 超过 ${MAX_RANGE_CELLS} 个单元格; 请分块读取`);
    }
    const cells: SpreadsheetCell[][] = [];
    for (let r = range.start.row; r <= range.end.row; r++) {
      const out: SpreadsheetCell[] = [];
      for (let c = range.start.col; c <= range.end.col; c++) {
        const text = rows[r]?.[c] ?? "";
        out.push({ value: text === "" ? null : text, display: text });
      }
      cells.push(out);
    }
    return {
      fileId: file.id,
      revision,
      sheetId: CSV_SHEET_ID,
      sheetName: CSV_SHEET_NAME,
      range: formatRange(range),
      cells,
    };
  }

  #csvApply(
    file: LibraryFile,
    bytes: Buffer,
    expectedRevision: number,
    operations: SpreadsheetOperation[],
  ): { file: LibraryFile; changes: FileChange[]; applied: string[]; summary: WorkbookSummary } {
    const rows = this.#csvRows(file, bytes);
    const applied: string[] = [];
    const ensure = (row: number, col: number): void => {
      while (rows.length <= row) rows.push([]);
      const target = rows[row]!;
      while (target.length <= col) target.push("");
    };
    for (const op of operations) {
      switch (op.op) {
        case "set_cell_value": {
          const point = parseCell(op.cell);
          ensure(point.row, point.col);
          rows[point.row]![point.col] = op.value === null ? "" : String(op.value);
          applied.push(`${CSV_SHEET_NAME}!${formatRange({ start: point, end: point })} = ${JSON.stringify(op.value)}`);
          break;
        }
        case "set_range_values": {
          const start = parseCell(op.start);
          for (let r = 0; r < op.values.length; r++) {
            const row = op.values[r]!;
            for (let c = 0; c < row.length; c++) {
              ensure(start.row + r, start.col + c);
              rows[start.row + r]![start.col + c] = row[c] === null ? "" : String(row[c]);
            }
          }
          applied.push(`${CSV_SHEET_NAME}!${formatRange({ start, end: { row: start.row + op.values.length - 1, col: start.col + Math.max(...op.values.map((r) => r.length), 1) - 1 } })} 写入 ${op.values.length} 行`);
          break;
        }
        case "clear_range": {
          const range = parseRange(op.range);
          for (let r = range.start.row; r <= range.end.row; r++) {
            for (let c = range.start.col; c <= range.end.col; c++) {
              ensure(r, c);
              rows[r]![c] = "";
            }
          }
          applied.push(`${CSV_SHEET_NAME}!${op.range} 已清空`);
          break;
        }
        case "insert_rows": {
          const start = Math.trunc(op.start);
          if (!Number.isInteger(start) || start < 1 || !Number.isInteger(op.count) || op.count < 1) {
            throw new SpreadsheetError("INVALID_RANGE", "insert_rows 需要 start>=1 与 count>=1");
          }
          rows.splice(start - 1, 0, ...Array.from({ length: op.count }, () => [] as string[]));
          applied.push(`第 ${start} 行插入 ${op.count} 行`);
          break;
        }
        case "delete_rows": {
          const start = Math.trunc(op.start);
          if (!Number.isInteger(start) || start < 1 || !Number.isInteger(op.count) || op.count < 1) {
            throw new SpreadsheetError("INVALID_RANGE", "delete_rows 需要 start>=1 与 count>=1");
          }
          rows.splice(start - 1, op.count);
          applied.push(`删除第 ${start} 行起 ${op.count} 行`);
          break;
        }
        case "set_cell_style_basic":
        case "add_sheet":
        case "rename_sheet":
        case "delete_sheet":
          throw new SpreadsheetError("UNSUPPORTED", "CSV 是纯文本表格: 不支持工作表管理与样式操作");
        case "set_cell_formula":
          throw new SpreadsheetError("UNSUPPORTED", "CSV 不支持公式; 请把结果写成值");
        default: {
          const never: never = op;
          throw new SpreadsheetError("UNSUPPORTED", `未知操作: ${JSON.stringify(never)}`);
        }
      }
    }
    const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
    const normalized = rows.map((r) => [...r, ...Array.from({ length: width - r.length }, () => "")]);
    const out = Buffer.from(stringifyCsv(normalized, { delimiter: file.extension === ".tsv" ? "\t" : "," }), "utf8");
    // 回读校验: 行列数与目标单元格内容
    const verifyRows = normalizeCsvRows(parseCsv(out.toString("utf8"), { delimiter: file.extension === ".tsv" ? "\t" : "," }));
    if (verifyRows.length < rows.length) {
      throw new SpreadsheetError("VERIFY_FAILED", "CSV 回读校验失败 (行数变化)");
    }
    const updated = this.library.writeRevision(file.id, out, { expectedRevision });
    return {
      file: updated,
      changes: [
        generalFileChange({
          fileId: updated.id,
          fileName: updated.name,
          revision: updated.revision,
          fileKind: "spreadsheet",
          fallback: { added: applied.length, removed: 0 },
          location: firstLocation(operations, undefined),
        }),
      ],
      applied,
      summary: this.#csvSummary(updated, updated.revision, out),
    };
  }

  #spreadsheet(fileId: string): LibraryFile {
    const file = this.library.getFile(fileId);
    const ext = file.extension.toLowerCase();
    if (ext === ".xlsm" || ext === ".xls") {
      throw new LibraryError("UNSUPPORTED", `${ext} 首期不支持写入 (宏/旧格式); 可导入为只读文件`);
    }
    if (ext !== ".xlsx" && ext !== ".csv" && ext !== ".tsv") {
      throw new LibraryError("UNSUPPORTED", `该文件不是表格 (${file.name}); 表格工具只处理 .xlsx/.csv`);
    }
    return file;
  }
}

function isCsv(file: LibraryFile): boolean {
  const ext = path.extname(file.name).toLowerCase();
  return ext === ".csv" || ext === ".tsv";
}

function firstLocation(ops: SpreadsheetOperation[], summary: WorkbookSummary | undefined): FileChange["location"] {
  for (const op of ops) {
    if (op.op === "set_cell_value" || op.op === "set_cell_formula") {
      return { range: op.cell, sheetId: op.sheetId ?? summary?.activeSheetId, sheetName: op.sheetName };
    }
    if (op.op === "set_range_values") {
      return { range: op.start, sheetId: op.sheetId ?? summary?.activeSheetId, sheetName: op.sheetName };
    }
    if (op.op === "clear_range" || op.op === "set_cell_style_basic") {
      return { range: op.range, sheetId: op.sheetId ?? summary?.activeSheetId, sheetName: op.sheetName };
    }
    if (op.op === "insert_rows" || op.op === "delete_rows") {
      return { range: `A${op.start}:A${op.start + op.count - 1}`, sheetId: op.sheetId ?? summary?.activeSheetId, sheetName: op.sheetName };
    }
  }
  return undefined;
}

export type { BasicCellStyle };
