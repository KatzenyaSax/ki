import type { LibraryFile } from "@ki/shared";
import type { FileRecord } from "./types.js";

/** 文件名/文本内容搜索 (内容索引后期增强; 这里先做有上限的即时扫描) */

/** 可作为纯文本索引的扩展名 (DOCX/XLSX/PDF 不在此列: 需要结构化解析) */
const TEXT_INDEX_EXT = new Set([".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".log", ".yaml", ".yml", ".xml", ".html", ".css", ".js", ".ts"]);

export function isTextIndexable(record: Pick<FileRecord, "extension">): boolean {
  return TEXT_INDEX_EXT.has(record.extension.toLowerCase());
}

/** 从字节里取可搜索文本 (有二进制嫌疑则返回 null; 超限截断) */
export function bytesToIndexText(bytes: Buffer, maxBytes: number): string | null {
  const slice = bytes.subarray(0, maxBytes);
  // NUL 视为二进制 (避免把 DOCX/ZIP 当文本扫)
  if (slice.includes(0)) return null;
  return slice.toString("utf8").replace(/^\uFEFF/, "");
}

export function normalizeQuery(query: string): string {
  return query.trim().toLowerCase();
}

/** 文件名匹配 (忽略大小写; 空格分词全部命中才算) */
export function nameMatches(record: Pick<LibraryFile, "name">, query: string): boolean {
  const n = record.name.toLowerCase();
  return normalizeQuery(query)
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => n.includes(part));
}

/** 文本内容匹配 (返回关键词附近摘要; 不命中返回 null) */
export function contentSnippet(text: string, query: string, radius = 60): string | null {
  const q = normalizeQuery(query).split(/\s+/).filter(Boolean)[0];
  if (!q) return null;
  const idx = text.toLowerCase().indexOf(q);
  if (idx < 0) return null;
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + q.length + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`;
}
