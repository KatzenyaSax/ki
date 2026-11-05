import ExcelJS from "exceljs";
import { unzipSync } from "fflate";
import {
  SpreadsheetError,
  type BasicCellStyle,
  type SheetSummary,
  type SpreadsheetCell,
  type SpreadsheetOperation,
  type SpreadsheetRange,
  type WorkbookSummary,
} from "./types.js";
import { formatCell, formatRange, parseCell, parseRange, rangeCellCount } from "./a1.js";

/**
 * XLSX 适配器 (ExcelJS): 结构化读取 + 受控写入。
 *
 * 重要语义:
 * - ExcelJS 不是 Excel 计算引擎: formula (公式文本) 与 result (文件内缓存结果) 分开返回,
 *   没有缓存结果时 display 显示"公式待重算", 绝不假装算出 0;
 * - 未验证的 OOXML 高级结构 (图表/透视/宏/外部链接/嵌入对象/切片器/自定义 XML 等)
 *   → fail-closed, 禁止写回 (只读);
 * - 插入/删除行可能破坏公式与命名区域引用 → 有公式时先要求人工复核, 不静默改。
 */

const MAX_RANGE_CELLS = 10_000;

const UNSUPPORTED_PARTS: { re: RegExp; label: string }[] = [
  { re: /^xl\/vbaProject\.bin$/i, label: "VBA 宏" },
  { re: /^xl\/charts\//i, label: "图表" },
  { re: /^xl\/pivotTables\//i, label: "透视表" },
  { re: /^xl\/pivotCache\//i, label: "透视缓存" },
  { re: /^xl\/externalLinks\//i, label: "外部链接" },
  { re: /^xl\/connections\.xml$/i, label: "外部连接" },
  { re: /^xl\/embeddings\//i, label: "嵌入对象" },
  { re: /^xl\/activeX\//i, label: "ActiveX 控件" },
  { re: /^xl\/slicers\//i, label: "切片器" },
  { re: /^xl\/customXml\//i, label: "自定义 XML" },
  { re: /^xl\/model\//i, label: "数据模型" },
];

/** 只读取 ZIP 条目名 (不解压), 用于功能检测 */
export function listPackageParts(bytes: Buffer): string[] {
  const names: string[] = [];
  try {
    unzipSync(new Uint8Array(bytes), {
      filter: (f) => {
        names.push(f.name);
        return false;
      },
    });
  } catch (err) {
    throw new SpreadsheetError("UNSUPPORTED", `无法读取 XLSX 包: ${err instanceof Error ? err.message : String(err)}`);
  }
  return names;
}

export function detectUnsupportedFeatures(bytes: Buffer): string[] {
  const parts = listPackageParts(bytes);
  const found: string[] = [];
  for (const { re, label } of UNSUPPORTED_PARTS) {
    if (parts.some((p) => re.test(p)) && !found.includes(label)) found.push(label);
  }
  return found;
}

export async function loadWorkbook(bytes: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  try {
    // exceljs 自带类型把 Buffer 重声明为 ArrayBuffer, 运行时接受 Node Buffer
    await wb.xlsx.load(bytes as unknown as never);
  } catch (err) {
    throw new SpreadsheetError("UNSUPPORTED", `XLSX 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  return wb;
}

// ---- 读取 ----

function cellData(cell: ExcelJS.Cell): SpreadsheetCell {
  const raw = cell.value as unknown;
  const out: SpreadsheetCell = { value: null, display: "" };
  const numFmt = typeof cell.numFmt === "string" ? cell.numFmt : undefined;
  if (numFmt) out.numberFormat = numFmt;
  const font = cell.font;
  if (font?.bold) out.bold = true;
  if (font?.italic) out.italic = true;
  const fg = (cell.fill as { fgColor?: { argb?: string } } | undefined)?.fgColor?.argb;
  if (fg) out.fill = `#${fg.length === 8 ? fg.slice(2) : fg}`;
  const horizontal = cell.alignment?.horizontal;
  if (horizontal === "left" || horizontal === "center" || horizontal === "right") out.align = horizontal;

  if (raw === null || raw === undefined) {
    out.display = "";
    return out;
  }
  if (raw instanceof Date) {
    out.value = raw.toISOString();
    out.display = raw.toISOString().slice(0, 19).replace("T", " ");
    return out;
  }
  if (typeof raw === "object") {
    const v = raw as Record<string, unknown>;
    if (typeof v.formula === "string" || typeof v.sharedFormula === "string") {
      const formula = (v.formula ?? v.sharedFormula) as string;
      const result = v.result;
      out.formula = formula;
      out.result = normalizeResult(result);
      out.value = out.result ?? null;
      out.display = result === undefined || result === null ? "公式待重算" : displayOf(result);
      return out;
    }
    if (Array.isArray(v.richText)) {
      const text = (v.richText as { text?: string }[]).map((r) => r.text ?? "").join("");
      out.value = text;
      out.display = text;
      return out;
    }
    if (typeof v.error === "string") {
      out.value = v.error;
      out.display = v.error;
      return out;
    }
    if (typeof v.text === "string") {
      out.value = v.text;
      out.display = v.text;
      return out;
    }
    out.value = JSON.stringify(raw);
    out.display = String(out.value);
    return out;
  }
  out.value = raw;
  out.display = displayOf(raw);
  return out;
}

function normalizeResult(result: unknown): unknown {
  if (result === null || result === undefined) return result;
  if (result instanceof Date) return result.toISOString();
  if (typeof result === "object") {
    const v = result as Record<string, unknown>;
    if (typeof v.error === "string") return v.error;
    if (Array.isArray(v.richText)) return (v.richText as { text?: string }[]).map((r) => r.text ?? "").join("");
  }
  return result;
}

function displayOf(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return String(value);
}

export function workbookToSummary(
  wb: ExcelJS.Workbook,
  fileId: string,
  revision: number,
  opts: { kind?: "xlsx" | "csv"; unsupportedFeatures?: string[]; warnings?: string[] } = {},
): WorkbookSummary {
  const sheets: SheetSummary[] = wb.worksheets.map((ws) => {
    const frozenView = (ws.views ?? []).find((v) => v.state === "frozen") as
      | { state?: string; xSplit?: number; ySplit?: number }
      | undefined;
    const merges = ((ws as unknown as { model?: { merges?: string[] } }).model?.merges ?? []).slice(0, 500);
    return {
      sheetId: String(ws.id),
      name: ws.name,
      state: (ws.state as SheetSummary["state"]) ?? "visible",
      rowCount: ws.rowCount ?? 0,
      columnCount: ws.columnCount ?? 0,
      merges,
      ...(frozenView ? { frozen: { rows: frozenView.ySplit ?? 0, cols: frozenView.xSplit ?? 0 } } : {}),
    };
  });
  let namedRanges: string[] | undefined;
  try {
    const model = (wb as unknown as { definedNames?: { model?: { name: string }[] } }).definedNames?.model;
    if (Array.isArray(model) && model.length > 0) namedRanges = model.map((m) => m.name).slice(0, 100);
  } catch {
    namedRanges = undefined;
  }
  const unsupported = opts.unsupportedFeatures ?? [];
  return {
    fileId,
    revision,
    kind: opts.kind ?? "xlsx",
    sheets,
    activeSheetId: sheets[0]?.sheetId,
    ...(namedRanges ? { namedRanges } : {}),
    ...(unsupported.length > 0 ? { unsupportedFeatures: unsupported, readOnly: true } : {}),
    warnings: opts.warnings ?? [],
  };
}

function findSheet(
  wb: ExcelJS.Workbook,
  ref: { sheetId?: string; sheetName?: string },
  defaults?: { sheetId?: string; sheetName?: string },
): ExcelJS.Worksheet {
  const sheetId = ref.sheetId ?? defaults?.sheetId;
  const sheetName = ref.sheetName ?? defaults?.sheetName;
  if (sheetId !== undefined) {
    const byId = wb.worksheets.find((ws) => String(ws.id) === String(sheetId));
    if (byId) return byId;
    throw new SpreadsheetError("TARGET_NOT_FOUND", `工作表不存在: sheetId ${sheetId}`);
  }
  if (sheetName !== undefined) {
    const byName = wb.getWorksheet(sheetName);
    if (byName) return byName;
    throw new SpreadsheetError("TARGET_NOT_FOUND", `工作表不存在: ${sheetName}`);
  }
  const first = wb.worksheets[0];
  if (!first) throw new SpreadsheetError("TARGET_NOT_FOUND", "工作簿没有工作表");
  return first;
}

export function readWorkbookRange(
  wb: ExcelJS.Workbook,
  fileId: string,
  revision: number,
  ref: { sheetId?: string; sheetName?: string; range: string },
  defaults?: { sheetId?: string; sheetName?: string },
): SpreadsheetRange {
  const ws = findSheet(wb, ref, defaults);
  let parsed;
  try {
    parsed = parseRange(ref.range);
  } catch (err) {
    throw new SpreadsheetError("INVALID_RANGE", err instanceof Error ? err.message : String(err));
  }
  const count = rangeCellCount(parsed);
  if (count > MAX_RANGE_CELLS) {
    throw new SpreadsheetError(
      "RANGE_TOO_LARGE",
      `请求区域 ${ref.range} 含 ${count} 个单元格, 超过上限 ${MAX_RANGE_CELLS}; 请按视口/更小区域分块读取`,
    );
  }
  const cells: SpreadsheetCell[][] = [];
  for (let r = parsed.start.row; r <= parsed.end.row; r++) {
    const row: SpreadsheetCell[] = [];
    for (let c = parsed.start.col; c <= parsed.end.col; c++) {
      row.push(cellData(ws.getCell(r + 1, c + 1)));
    }
    cells.push(row);
  }
  return {
    fileId,
    revision,
    sheetId: String(ws.id),
    sheetName: ws.name,
    range: formatRange(parsed),
    cells,
  };
}

/** 有公式/命名区域时, 插入删除行会破坏引用 → 先要求复核 (不静默改) */
function hasFormulaReferences(wb: ExcelJS.Workbook): boolean {
  for (const ws of wb.worksheets) {
    let found = false;
    ws.eachRow({ includeEmpty: false }, (row) => {
      if (found) return;
      row.eachCell({ includeEmpty: false }, (cell) => {
        if (found) return;
        const v = cell.value as unknown;
        if (v && typeof v === "object") {
          const rec = v as Record<string, unknown>;
          if (typeof rec.formula === "string" || typeof rec.sharedFormula === "string") found = true;
        }
      });
    });
    if (found) return true;
  }
  try {
    const model = (wb as unknown as { definedNames?: { model?: unknown[] } }).definedNames?.model;
    if (Array.isArray(model) && model.length > 0) return true;
  } catch {
    /* ignore */
  }
  return false;
}

// ---- 写入 ----

function argb(color: string | undefined): string | undefined {
  if (!color) return undefined;
  const hex = color.replace(/^#/, "").toUpperCase();
  if (/^[0-9A-F]{6}$/.test(hex)) return `FF${hex}`;
  if (/^[0-9A-F]{8}$/.test(hex)) return hex;
  return undefined;
}

function applyStyle(cell: ExcelJS.Cell, style: BasicCellStyle): void {
  if (style.bold !== undefined || style.italic !== undefined) {
    cell.font = { ...(cell.font ?? {}), ...(style.bold !== undefined ? { bold: style.bold } : {}), ...(style.italic !== undefined ? { italic: style.italic } : {}) };
  }
  if (style.fontSize !== undefined || style.fontColor !== undefined) {
    cell.font = {
      ...(cell.font ?? {}),
      ...(style.fontSize !== undefined ? { size: style.fontSize } : {}),
      ...(style.fontColor ? { color: { argb: argb(style.fontColor) } } : {}),
    } as ExcelJS.Font;
  }
  if (style.fillColor) {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: argb(style.fillColor) } };
  }
  if (style.align) {
    cell.alignment = { ...(cell.alignment ?? {}), horizontal: style.align };
  }
  if (style.numberFormat) cell.numFmt = style.numberFormat;
}

export interface WorkbookApplyContext {
  defaults?: { sheetId?: string; sheetName?: string };
}

export async function applyWorkbookOperations(
  bytes: Buffer,
  ops: SpreadsheetOperation[],
  context: WorkbookApplyContext = {},
): Promise<{ bytes: Buffer; applied: string[] }> {
  const unsupported = detectUnsupportedFeatures(bytes);
  if (unsupported.length > 0) {
    throw new SpreadsheetError(
      "UNSUPPORTED_XLSX_FEATURE",
      `该工作簿包含首期无法安全保留的结构 (${unsupported.join("、")}), 禁止写回; 请用兼容 Office 应用修改`,
    );
  }
  const wb = await loadWorkbook(bytes);
  const applied: string[] = [];
  const sheetOf = (op: { sheetId?: string; sheetName?: string }): ExcelJS.Worksheet => findSheet(wb, op, context.defaults);

  for (const op of ops) {
    switch (op.op) {
      case "set_cell_value": {
        const ws = sheetOf(op);
        const point = parseCell(op.cell);
        ws.getCell(point.row + 1, point.col + 1).value = op.value;
        applied.push(`${ws.name}!${formatCell(point)} = ${JSON.stringify(op.value)}`);
        break;
      }
      case "set_cell_formula": {
        if (!op.formula.trim()) throw new SpreadsheetError("INVALID_RANGE", "公式不能为空");
        const ws = sheetOf(op);
        const point = parseCell(op.cell);
        // 不计算: 公式文本写入, 缓存结果清空 → UI 显示"公式待重算"
        ws.getCell(point.row + 1, point.col + 1).value = { formula: op.formula.replace(/^=/, "") };
        applied.push(`${ws.name}!${formatCell(point)} 公式 = ${op.formula}`);
        break;
      }
      case "set_range_values": {
        const ws = sheetOf(op);
        const start = parseCell(op.start);
        if (!Array.isArray(op.values) || op.values.length === 0) {
          throw new SpreadsheetError("INVALID_RANGE", "values 不能为空");
        }
        for (let r = 0; r < op.values.length; r++) {
          const row = op.values[r]!;
          if (!Array.isArray(row)) throw new SpreadsheetError("INVALID_RANGE", "values 必须是二维数组");
          for (let c = 0; c < row.length; c++) {
            ws.getCell(start.row + 1 + r, start.col + 1 + c).value = row[c] ?? null;
          }
        }
        applied.push(`${ws.name}!${formatCell(start)} 起写入 ${op.values.length} 行`);
        break;
      }
      case "clear_range": {
        const ws = sheetOf(op);
        const range = parseRange(op.range);
        for (let r = range.start.row; r <= range.end.row; r++) {
          for (let c = range.start.col; c <= range.end.col; c++) {
            ws.getCell(r + 1, c + 1).value = null;
          }
        }
        applied.push(`${ws.name}!${op.range} 已清空 (保留格式)`);
        break;
      }
      case "insert_rows":
      case "delete_rows": {
        const ws = sheetOf(op);
        if (hasFormulaReferences(wb)) {
          throw new SpreadsheetError(
            "FORMULA_REFERENCE_REVIEW_REQUIRED",
            `${op.op === "insert_rows" ? "插入" : "删除"}行可能影响公式/命名区域引用; 该工作簿含公式或命名区域, 请人工复核后再操作`,
          );
        }
        const start = Math.trunc(op.start);
        const count = Math.trunc(op.count);
        if (!Number.isInteger(start) || start < 1) throw new SpreadsheetError("INVALID_RANGE", "start 必须是 >=1 的整数行号");
        if (!Number.isInteger(count) || count < 1 || count > 10_000) {
          throw new SpreadsheetError("INVALID_RANGE", "count 必须在 1..10000 之间");
        }
        if (op.op === "insert_rows") {
          ws.spliceRows(start, 0, ...Array.from({ length: count }, () => [] as unknown[]));
          applied.push(`${ws.name}: 第 ${start} 行插入 ${count} 行`);
        } else {
          ws.spliceRows(start, count);
          applied.push(`${ws.name}: 删除第 ${start} 行起 ${count} 行`);
        }
        break;
      }
      case "add_sheet": {
        const name = op.name.trim();
        if (!name) throw new SpreadsheetError("INVALID_RANGE", "工作表名不能为空");
        if (wb.getWorksheet(name)) throw new SpreadsheetError("INVALID_RANGE", `工作表已存在: ${name}`);
        wb.addWorksheet(name);
        applied.push(`新增工作表 ${name}`);
        break;
      }
      case "rename_sheet": {
        const ws = sheetOf(op);
        const name = op.name.trim();
        if (!name) throw new SpreadsheetError("INVALID_RANGE", "工作表名不能为空");
        const conflict = wb.getWorksheet(name);
        if (conflict && conflict.id !== ws.id) throw new SpreadsheetError("INVALID_RANGE", `工作表名冲突: ${name}`);
        ws.name = name;
        applied.push(`工作表改名 ${name}`);
        break;
      }
      case "delete_sheet": {
        const ws = sheetOf(op);
        if (wb.worksheets.length <= 1) throw new SpreadsheetError("UNSUPPORTED", "不能删除唯一的工作表");
        const name = ws.name;
        wb.removeWorksheet(ws.id);
        applied.push(`删除工作表 ${name}`);
        break;
      }
      case "set_cell_style_basic": {
        const ws = sheetOf(op);
        const range = parseRange(op.range);
        if (rangeCellCount(range) > MAX_RANGE_CELLS) {
          throw new SpreadsheetError("RANGE_TOO_LARGE", `样式区域过大 (> ${MAX_RANGE_CELLS} 单元格)`);
        }
        for (let r = range.start.row; r <= range.end.row; r++) {
          for (let c = range.start.col; c <= range.end.col; c++) {
            applyStyle(ws.getCell(r + 1, c + 1), op.style);
          }
        }
        applied.push(`${ws.name}!${op.range} 样式已更新`);
        break;
      }
      default: {
        const never: never = op;
        throw new SpreadsheetError("UNSUPPORTED", `未知操作: ${JSON.stringify(never)}`);
      }
    }
  }

  const out = Buffer.from((await wb.xlsx.writeBuffer()) as unknown as Uint8Array);
  await verifyWorkbook(out, ops, context);
  return { bytes: out, applied };
}

/** 保存后重新加载验证: sheet 数量/名称 + 目标 cell/range 写入生效 */
async function verifyWorkbook(bytes: Buffer, ops: SpreadsheetOperation[], context: WorkbookApplyContext): Promise<void> {
  const wb = await loadWorkbook(bytes);
  for (const op of ops) {
    if (op.op === "set_cell_value") {
      const ws = findSheet(wb, op, context.defaults);
      const point = parseCell(op.cell);
      const actual = ws.getCell(point.row + 1, point.col + 1).value;
      if (op.value === null) {
        if (actual !== null && actual !== undefined) throw new SpreadsheetError("VERIFY_FAILED", "清空单元格校验失败");
      } else if (actual !== op.value) {
        throw new SpreadsheetError("VERIFY_FAILED", `单元格 ${op.cell} 写入校验失败`);
      }
    } else if (op.op === "set_cell_formula") {
      const ws = findSheet(wb, op, context.defaults);
      const point = parseCell(op.cell);
      const actual = ws.getCell(point.row + 1, point.col + 1).value as { formula?: string } | null;
      if (!actual || typeof actual.formula !== "string") {
        throw new SpreadsheetError("VERIFY_FAILED", `公式 ${op.cell} 写入校验失败`);
      }
    } else if (op.op === "rename_sheet") {
      if (op.sheetId !== undefined || op.sheetName !== undefined) {
        const ws = findSheet(wb, op, context.defaults);
        if (ws.name !== op.name.trim()) throw new SpreadsheetError("VERIFY_FAILED", "工作表改名校验失败");
      }
    }
  }
}

export async function createWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Sheet1");
  return Buffer.from((await wb.xlsx.writeBuffer()) as unknown as Uint8Array);
}

/** 供测试/诊断: A1 辅助导出 */
export const _internal = { hasFormulaReferences, formatRange };
