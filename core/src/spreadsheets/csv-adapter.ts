/**
 * CSV 读写 (RFC 4180 兼容): BOM、引号转义、字段内换行、CRLF。
 * 首期不引入额外依赖 — 需求边界清晰, 自带实现可被 fixture 覆盖。
 */

export interface CsvParseOptions {
  delimiter?: string;
  /** 输出行数上限 (防超大文件卡住内存; 缺省不限) */
  maxRows?: number;
}

export function parseCsv(text: string, opts: CsvParseOptions = {}): string[][] {
  const delim = opts.delimiter ?? ",";
  const src = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const pushRow = (): void => {
    row.push(field);
    rows.push(row);
    row = [];
    field = "";
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === delim) {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (ch === "\n") {
      pushRow();
      if (opts.maxRows !== undefined && rows.length >= opts.maxRows) return rows;
      i++;
      continue;
    }
    if (ch === "\r") {
      if (src[i + 1] === "\n") i++;
      pushRow();
      if (opts.maxRows !== undefined && rows.length >= opts.maxRows) return rows;
      i++;
      continue;
    }
    field += ch;
    i++;
  }
  if (field !== "" || row.length > 0) pushRow();
  // 文件以换行结尾时, 不额外产生尾随空行
  while (rows.length > 0 && rows[rows.length - 1]!.length === 1 && rows[rows.length - 1]![0] === "") rows.pop();
  return rows;
}

const needsQuote = (field: string, delim: string): boolean =>
  field.includes('"') || field.includes(delim) || field.includes("\n") || field.includes("\r") || /^\s|\s$/.test(field);

export function stringifyCsv(rows: string[][], opts: CsvParseOptions = {}): string {
  const delim = opts.delimiter ?? ",";
  const lines = rows.map((row) =>
    row
      .map((field) => {
        const text = field ?? "";
        return needsQuote(text, delim) ? `"${text.replace(/"/g, '""')}"` : text;
      })
      .join(delim),
  );
  return lines.length > 0 ? `${lines.join("\r\n")}\r\n` : "";
}

/** CSV → 二维字符串 → 统一成 SpreadsheetService 需要的矩阵 (trim 尾部空列) */
export function normalizeCsvRows(rows: string[][]): string[][] {
  let width = 0;
  for (const r of rows) width = Math.max(width, r.length);
  return rows.map((r) => [...r, ...Array.from({ length: width - r.length }, () => "")]);
}
