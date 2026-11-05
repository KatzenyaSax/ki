/**
 * Excel A1 ↔ 0-based 行列索引 (渲染层唯一一份; 禁止在多个组件各自转换)。
 */

export interface CellPoint {
  row: number;
  col: number;
}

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
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function formatCell(point: CellPoint): string {
  return `${indexToColumn(point.col)}${point.row + 1}`;
}

export function formatRange(start: CellPoint, end: CellPoint): string {
  if (start.row === end.row && start.col === end.col) return formatCell(start);
  return `${formatCell(start)}:${formatCell(end)}`;
}
