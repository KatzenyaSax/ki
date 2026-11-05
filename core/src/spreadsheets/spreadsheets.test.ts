import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { strToU8, unzipSync, zipSync } from "fflate";
import { LibraryService } from "../library/service.js";
import { SpreadsheetService } from "./service.js";
import { SpreadsheetError } from "./types.js";
import { columnToIndex, indexToColumn, parseCell, parseRange } from "./a1.js";
import { parseCsv, stringifyCsv } from "./csv-adapter.js";
import { makeTempDir, cleanupTempDir } from "../test-utils.js";

function setup() {
  const dir = makeTempDir();
  const library = new LibraryService({ root: dir, log: () => {} });
  const spreadsheets = new SpreadsheetService(library);
  return { dir, library, spreadsheets };
}

test("A1: 列号边界 (Z/AA/AZ/BA) 与区域解析", () => {
  assert.equal(columnToIndex("A"), 0);
  assert.equal(columnToIndex("Z"), 25);
  assert.equal(columnToIndex("AA"), 26);
  assert.equal(columnToIndex("AZ"), 51);
  assert.equal(columnToIndex("BA"), 52);
  assert.equal(indexToColumn(25), "Z");
  assert.equal(indexToColumn(26), "AA");
  assert.equal(indexToColumn(51), "AZ");
  assert.equal(indexToColumn(52), "BA");
  assert.deepEqual(parseCell("B3"), { row: 2, col: 1 });
  assert.deepEqual(parseRange("D8:B2"), { start: { row: 1, col: 1 }, end: { row: 7, col: 3 } });
});

test("CSV: RFC4180 往返 (引号/换行/BOM/CRLF)", () => {
  const text = '\uFEFFa,b\r\n"x,1","line1\nline2"\r\n"he said ""hi""",\r\n';
  const rows = parseCsv(text);
  assert.deepEqual(rows, [
    ["a", "b"],
    ["x,1", "line1\nline2"],
    ['he said "hi"', ""],
  ]);
  const back = parseCsv(stringifyCsv(rows));
  assert.deepEqual(back, rows);
});

test("CSV: 摘要 / 区域读取 / 编辑 / 插入删除行", async () => {
  const { dir, library, spreadsheets } = setup();
  try {
    const file = library.createFile({ name: "数据.csv", kind: "spreadsheet", bytes: Buffer.from("a,b\n1,2\n", "utf8") });
    const summary = await spreadsheets.summary(file.id);
    assert.equal(summary.kind, "csv");
    assert.equal(summary.sheets[0]!.rowCount, 2);
    assert.equal(summary.sheets[0]!.columnCount, 2);

    const range = await spreadsheets.getRange(file.id, { range: "A1:B2" });
    assert.deepEqual(
      range.cells.map((r) => r.map((c) => c.display)),
      [
        ["a", "b"],
        ["1", "2"],
      ],
    );

    const result = await spreadsheets.applyOperations(file.id, 1, [
      { op: "set_cell_value", cell: "B2", value: 20 },
      { op: "set_range_values", start: "C1", values: [["c1"], ["c2"]] },
      { op: "insert_rows", start: 2, count: 1 },
    ]);
    assert.equal(result.file.revision, 2);
    const after = await spreadsheets.getRange(file.id, { range: "A1:C3" });
    assert.deepEqual(
      after.cells.map((r) => r.map((c) => c.display)),
      [
        ["a", "b", "c1"],
        ["", "", ""],
        ["1", "20", "c2"],
      ],
    );
  } finally {
    cleanupTempDir(dir);
  }
});

test("XLSX: 创建/读写/公式语义 (formula 与 cached result 分离)", async () => {
  const { dir, library, spreadsheets } = setup();
  try {
    const file = await spreadsheets.createSpreadsheet("实验数据");
    assert.equal(file.extension, ".xlsx");
    let summary = await spreadsheets.summary(file.id);
    assert.equal(summary.sheets.length, 1);
    const sheetId = summary.sheets[0]!.sheetId;

    const result = await spreadsheets.applyOperations(file.id, 1, [
      { op: "set_range_values", sheetId, start: "A1", values: [["x", "y"], [1, 2], [3, 4]] },
      { op: "set_cell_formula", sheetId, cell: "B4", formula: "=SUM(B2:B3)" },
      { op: "add_sheet", name: "汇总" },
      { op: "set_cell_style_basic", sheetId, range: "A1:B1", style: { bold: true, fillColor: "#FFEEAA" } },
    ]);
    assert.equal(result.file.revision, 2);
    summary = result.summary;
    assert.equal(summary.sheets.length, 2);

    const range = await spreadsheets.getRange(file.id, { sheetId, range: "A1:B4" });
    const header = range.cells[0]![0]!;
    assert.equal(header.value, "x");
    assert.equal(header.bold, true);
    assert.equal(header.fill, "#FFEEAA");
    const formulaCell = range.cells[3]![1]!;
    assert.equal(formulaCell.formula, "SUM(B2:B3)");
    assert.equal(formulaCell.value, null);
    assert.equal(formulaCell.display, "公式待重算");
  } finally {
    cleanupTempDir(dir);
  }
});

test("XLSX: 已有缓存结果的公式保持 result, 结构变化后仍禁止行操作", async () => {
  const { dir, library, spreadsheets } = setup();
  try {
    // 用 ExcelJS 直接造一个带 cached result 的工作簿
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("S");
    ws.getCell("A1").value = 1;
    ws.getCell("A2").value = 2;
    ws.getCell("A3").value = { formula: "A1+A2", result: 3 };
    const bytes = Buffer.from((await wb.xlsx.writeBuffer()) as unknown as Uint8Array);
    const file = library.createFile({ name: "cached.xlsx", kind: "spreadsheet", bytes });

    const range = await spreadsheets.getRange(file.id, { range: "A3" });
    assert.equal(range.cells[0]![0]!.formula, "A1+A2");
    assert.equal(range.cells[0]![0]!.result, 3);
    assert.equal(range.cells[0]![0]!.display, "3");

    // 删除行会破坏公式引用 → 返回 review-required, 不改文件
    await assert.rejects(
      () => spreadsheets.applyOperations(file.id, 1, [{ op: "delete_rows", sheetId: "1", start: 1, count: 1 }]),
      (err: unknown) => err instanceof SpreadsheetError && err.code === "FORMULA_REFERENCE_REVIEW_REQUIRED",
    );
    assert.equal(library.getFile(file.id).revision, 1);
  } finally {
    cleanupTempDir(dir);
  }
});

test("XLSX: 图表/宏等未验证结构 → 禁止写回 (只读)", async () => {
  const { dir, library, spreadsheets } = setup();
  try {
    const base = Buffer.from((await new ExcelJS.Workbook().xlsx.writeBuffer()) as unknown as Uint8Array);
    const files = unzipSync(new Uint8Array(base));
    const injected = {
      ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v])),
      "xl/charts/chart1.xml": strToU8("<chart/>"),
    };
    const bytes = Buffer.from(zipSync(injected));
    const file = library.createFile({ name: "chart.xlsx", kind: "spreadsheet", bytes });

    const summary = await spreadsheets.summary(file.id);
    assert.equal(summary.readOnly, true);
    assert.deepEqual(summary.unsupportedFeatures, ["图表"]);

    await assert.rejects(
      () => spreadsheets.applyOperations(file.id, 1, [{ op: "add_sheet", name: "x" }]),
      (err: unknown) => err instanceof SpreadsheetError && err.code === "UNSUPPORTED_XLSX_FEATURE",
    );
    assert.equal(library.getFile(file.id).revision, 1);
  } finally {
    cleanupTempDir(dir);
  }
});

test("表格: revision 冲突与非法区域被拒绝", async () => {
  const { dir, library, spreadsheets } = setup();
  try {
    const file = await spreadsheets.createSpreadsheet("t");
    await spreadsheets.applyOperations(file.id, 1, [{ op: "set_cell_value", cell: "A1", value: 1 }]);
    await assert.rejects(
      () => spreadsheets.applyOperations(file.id, 1, [{ op: "set_cell_value", cell: "A1", value: 2 }]),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "REVISION_CONFLICT",
    );
    await assert.rejects(
      () => spreadsheets.getRange(file.id, { range: "A1:ZZ999" }),
      (err: unknown) => err instanceof SpreadsheetError && err.code === "RANGE_TOO_LARGE",
    );
    assert.equal(library.getFile(file.id).revision, 2);
  } finally {
    cleanupTempDir(dir);
  }
});
