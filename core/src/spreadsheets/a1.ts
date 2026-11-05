/**
 * Excel A1 地址 ↔ 0-based 行列索引 (Core 与 UI 各自唯一一份, 禁止多处重复转换)。
 * 例: "A1" → {row:0,col:0}; "AZ9" → {row:8,col:51}; col 701 → "ZZ"。
 */

export interface CellPoint {
  row: number;
  col: number;
}

export interface A1Range {
  start: CellPoint;
  end: CellPoint;
}

const A1_CELL_RE = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/;

export function columnToIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) throw new Error(`无效列名: ${letters}`);
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

export function indexToColumn(index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new Error(`无效列索引: ${index}`);
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function parseCell(address: string): CellPoint {
  const m = A1_CELL_RE.exec(address.trim());
  if (!m) throw new Error(`无效单元格地址: ${address}`);
  const row = Number.parseInt(m[2]!, 10) - 1;
  if (row < 0) throw new Error(`无效单元格地址: ${address}`);
  return { row, col: columnToIndex(m[1]!) };
}

export function formatCell(point: CellPoint): string {
  return `${indexToColumn(point.col)}${point.row + 1}`;
}

/** 解析 "B2:D8" / "B2" (缺省结束 = 起点) */
export function parseRange(address: string): A1Range {
  const text = address.trim().toUpperCase();
  const parts = text.split(":");
  if (parts.length > 2) throw new Error(`无效区域地址: ${address}`);
  const a = parseCell(parts[0]!);
  const b = parts[1] ? parseCell(parts[1]) : { ...a };
  return {
    start: { row: Math.min(a.row, b.row), col: Math.min(a.col, b.col) },
    end: { row: Math.max(a.row, b.row), col: Math.max(a.col, b.col) },
  };
}

export function formatRange(range: A1Range): string {
  if (range.start.row === range.end.row && range.start.col === range.end.col) return formatCell(range.start);
  return `${formatCell(range.start)}:${formatCell(range.end)}`;
}

export function rangeCellCount(range: A1Range): number {
  return (range.end.row - range.start.row + 1) * (range.end.col - range.start.col + 1);
}
