import crypto from "node:crypto";
import { strFromU8, strToU8, unzipSync, zipSync, type Unzipped } from "fflate";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { Document as DocxDocument, Packer, Paragraph as DocxParagraph } from "docx";
import {
  DocumentError,
  type DocumentBlock,
  type DocumentOperation,
  type DocumentSnapshot,
  type DocumentTableSummary,
} from "./types.js";

/**
 * DOCX 适配器: 只读解析 + 受限 OOXML 写入。
 *
 * 路线 (design/general_mode §7.1): fflate 读写 ZIP 包, @xmldom/xmldom 定向修改
 * word/document.xml。docx-preview 只负责渲染预览, 不参与写入。
 *
 * 硬约束:
 * - 只允许改 word/document.xml; 其余 ZIP 条目解压后字节必须完全一致 (重打包后校验 hash);
 * - 复杂段落 (超链接/域/修订/图片/公式等) 一律 fail-closed, 不强行重建;
 * - 拒绝 DOCTYPE/ENTITY, 限制解压体积 (ZIP bomb);
 * - 保存前重新解析并校验, 失败不产生新 revision。
 */

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const DOC_PART = "word/document.xml";
const CONTENT_TYPES = "[Content_Types].xml";

const MAX_ENTRIES = 4096;
const MAX_ENTRY_BYTES = 80 * 1024 * 1024;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const MAX_RATIO = 200;

/**
 * 最小 DOM 结构类型: xmldom 的官方类型依赖 lib.dom 的全局 Document,
 * 直接引入会让 Node 内核出现两套 DOM 类型。这里只声明用到的成员。
 */
interface XNode {
  nodeType: number;
  nodeName: string;
  localName?: string;
  namespaceURI?: string | null;
  textContent: string | null;
  childNodes: { length: number; item(index: number): XNode | null };
  parentNode: XNode | null;
  nextSibling: XNode | null;
  appendChild(node: XNode): XNode;
  removeChild(node: XNode): XNode;
  insertBefore(node: XNode, ref: XNode | null): XNode;
  cloneNode(deep?: boolean): XNode;
}
interface XEl extends XNode {
  getAttributeNS(ns: string, name: string): string | null;
  getAttribute(name: string): string | null;
  setAttributeNS(ns: string, qualified: string, value: string): void;
}
interface XDoc extends XNode {
  createElementNS(ns: string, qname: string): XEl;
  createTextNode(text: string): XNode;
  getElementsByTagNameNS(ns: string, name: string): { length: number; item(index: number): XEl | null };
}

/** 复杂段落子节点: 命中即拒绝写入 (会破坏结构或丢格式) */
const COMPLEX_LOCAL_NAMES = new Set([
  "hyperlink",
  "fldSimple",
  "fldChar",
  "instrText",
  "drawing",
  "pict",
  "object",
  "sdt",
  "sdtContent",
  "ins",
  "del",
  "moveFrom",
  "moveTo",
  "bookmarkStart",
  "bookmarkEnd",
  "commentRangeStart",
  "commentRangeEnd",
  "commentReference",
  "footnoteReference",
  "endnoteReference",
  "oMath",
  "oMathPara",
  "smartTag",
  "customXml",
  "txbxContent",
  "sym",
  "altChunk",
  "ruby",
  "subDoc",
]);

const lnOf = (n: XNode): string => n.localName ?? n.nodeName.replace(/^.*:/, "");
const nsOf = (n: XNode): string | null => n.namespaceURI ?? null;
const isEl = (n: XNode): n is XEl => n.nodeType === 1;
const isW = (n: XNode, name: string): n is XEl => isEl(n) && nsOf(n) === W_NS && lnOf(n) === name;

function childElements(parent: XNode, name?: string): XEl[] {
  const out: XEl[] = [];
  for (let i = 0; i < parent.childNodes.length; i++) {
    const c = parent.childNodes.item(i);
    if (!c || !isEl(c)) continue;
    if (name !== undefined && !isW(c, name)) continue;
    out.push(c);
  }
  return out;
}

function childEl(parent: XNode, name: string): XEl | undefined {
  return childElements(parent, name)[0];
}

function attrVal(el: XEl, name: string): string | undefined {
  const v = el.getAttributeNS(W_NS, name);
  if (v !== null && v !== undefined) return v;
  const fallback = el.getAttribute(`w:${name}`);
  return fallback ?? undefined;
}

// ---- 包解析 ----

interface DocxPackage {
  files: Unzipped;
  names: string[];
  doc: XDoc;
  xml: string;
}

function openPackage(bytes: Buffer): DocxPackage {
  let total = 0;
  let count = 0;
  let files: Unzipped;
  try {
    files = unzipSync(new Uint8Array(bytes), {
      filter: (f) => {
        count++;
        if (count > MAX_ENTRIES) throw new DocumentError("INVALID_DOCX", "DOCX 压缩包条目过多, 拒绝处理");
        if (f.originalSize > MAX_ENTRY_BYTES) throw new DocumentError("INVALID_DOCX", "DOCX 单条目过大, 拒绝处理");
        total += f.originalSize;
        if (total > MAX_TOTAL_BYTES) throw new DocumentError("INVALID_DOCX", "DOCX 解压后体积过大, 拒绝处理");
        if (f.originalSize > 1024 && f.size > 0 && f.originalSize / f.size > MAX_RATIO) {
          throw new DocumentError("INVALID_DOCX", "DOCX 压缩比异常 (疑似 ZIP bomb), 拒绝处理");
        }
        return true;
      },
    });
  } catch (err) {
    if (err instanceof DocumentError) throw err;
    throw new DocumentError("INVALID_DOCX", `不是有效的 DOCX 文件: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!files[DOC_PART]) throw new DocumentError("INVALID_DOCX", "缺少 word/document.xml");
  if (!files[CONTENT_TYPES]) throw new DocumentError("INVALID_DOCX", "缺少 [Content_Types].xml");
  const xml = strFromU8(files[DOC_PART]!);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new DocumentError("UNSUPPORTED_DOCX_STRUCTURE", "DOCX 包含 DOCTYPE/ENTITY 声明, 为安全起见拒绝处理");
  }
  const doc = parseXml(xml);
  if (!doc.getElementsByTagNameNS(W_NS, "body").item(0)) {
    throw new DocumentError("INVALID_DOCX", "DOCX 缺少正文 body");
  }
  return { files, names: Object.keys(files).sort(), doc, xml };
}

function parseXml(xml: string): XDoc {
  let error: string | null = null;
  const parser = new DOMParser({
    errorHandler: (level, msg) => {
      if (level === "error" || level === "fatalError") error = String(msg);
    },
  });
  let doc: XDoc;
  try {
    doc = parser.parseFromString(xml, "text/xml") as unknown as XDoc;
  } catch (err) {
    throw new DocumentError("INVALID_DOCX", `word/document.xml 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (error) throw new DocumentError("INVALID_DOCX", `word/document.xml 不是合法 XML: ${error}`);
  return doc;
}

// ---- 读取 ----

function bodyOf(doc: XDoc): XEl {
  const body = doc.getElementsByTagNameNS(W_NS, "body").item(0);
  if (!body) throw new DocumentError("INVALID_DOCX", "DOCX 缺少正文 body");
  return body;
}

function paragraphText(p: XNode): string {
  let out = "";
  const walk = (n: XNode): void => {
    for (let i = 0; i < n.childNodes.length; i++) {
      const c = n.childNodes.item(i);
      if (!c || !isEl(c)) continue;
      if (nsOf(c) === W_NS) {
        const ln = lnOf(c);
        if (ln === "t") {
          out += c.textContent ?? "";
          continue;
        }
        if (ln === "tab") {
          out += "\t";
          continue;
        }
        if (ln === "br" || ln === "cr") {
          out += "\n";
          continue;
        }
        if (ln === "pPr" || ln === "rPr" || ln === "sectPr" || ln === "instrText" || ln === "delText") continue;
      }
      walk(c);
    }
  };
  walk(p);
  return out;
}

function headingLevelOf(p: XEl): number | undefined {
  const pPr = childEl(p, "pPr");
  if (!pPr) return undefined;
  const style = childEl(pPr, "pStyle");
  if (style) {
    const val = attrVal(style, "val") ?? "";
    const m = /^(?:heading|标题)\s*([1-9])$/i.exec(val);
    if (m) return Number.parseInt(m[1]!, 10);
  }
  const outline = childEl(pPr, "outlineLvl");
  if (outline) {
    const val = Number.parseInt(attrVal(outline, "val") ?? "", 10);
    if (Number.isInteger(val) && val >= 0 && val < 9) return val + 1;
  }
  return undefined;
}

function styleOf(p: XEl): string | undefined {
  const pPr = childEl(p, "pPr");
  const style = pPr ? childEl(pPr, "pStyle") : undefined;
  return style ? attrVal(style, "val") : undefined;
}

function cellText(tc: XEl): string {
  return childElements(tc, "p")
    .map((p) => paragraphText(p))
    .join("\n");
}

interface ParsedDoc {
  blocks: DocumentBlock[];
  tables: DocumentTableSummary[];
  plainText: string;
}

function parseBlocks(doc: XDoc): ParsedDoc {
  const body = bodyOf(doc);
  const blocks: DocumentBlock[] = [];
  const tables: DocumentTableSummary[] = [];
  let tableIndex = 0;
  const bodyChildren = childElements(body);
  for (let i = 0; i < bodyChildren.length; i++) {
    const el = bodyChildren[i]!;
    if (nsOf(el) !== W_NS) continue;
    const ln = lnOf(el);
    if (ln === "p") {
      blocks.push({
        kind: "paragraph",
        blockId: `p:${i}`,
        index: i,
        text: paragraphText(el),
        style: styleOf(el),
        headingLevel: headingLevelOf(el),
      });
      continue;
    }
    if (ln === "tbl") {
      const rows = childElements(el, "tr");
      let cols = 0;
      for (let r = 0; r < rows.length; r++) {
        const cells = childElements(rows[r]!, "tc");
        cols = Math.max(cols, cells.length);
        for (let c = 0; c < cells.length; c++) {
          blocks.push({
            kind: "table_cell",
            blockId: `t:${tableIndex}:${r}:${c}`,
            index: i,
            tableIndex,
            rowIndex: r,
            cellIndex: c,
            text: cellText(cells[c]!),
          });
        }
      }
      tables.push({ tableIndex, blockId: `table:${tableIndex}`, rows: rows.length, cols });
      tableIndex++;
    }
  }
  const plainText = blocks
    .map((b) => b.text)
    .join("\n")
    .trim();
  return { blocks, tables, plainText };
}

export function readDocxSnapshot(bytes: Buffer, fileId: string, revision: number): DocumentSnapshot {
  const pkg = openPackage(bytes);
  const parsed = parseBlocks(pkg.doc);
  const headings = parsed.blocks
    .filter((b): b is Extract<DocumentBlock, { kind: "paragraph" }> => b.kind === "paragraph" && !!b.headingLevel)
    .map((b) => ({ blockId: b.blockId, text: b.text, level: b.headingLevel! }));
  const warnings: string[] = [];
  if (!pkg.files["word/_rels/document.xml.rels"]) warnings.push("缺少 document.xml.rels (关系文件), 只读结构可能不完整");
  return {
    fileId,
    revision,
    blocks: parsed.blocks,
    plainText: parsed.plainText,
    tables: parsed.tables,
    headings,
    warnings,
  };
}

// ---- 写入 ----

function complexDescendant(node: XNode): string | null {
  for (let i = 0; i < node.childNodes.length; i++) {
    const c = node.childNodes.item(i);
    if (!c || !isEl(c)) continue;
    const ln = lnOf(c);
    if (nsOf(c) === W_NS && (ln === "pPr" || ln === "rPr")) continue;
    if (COMPLEX_LOCAL_NAMES.has(ln)) return ln;
    const nested = complexDescendant(c);
    if (nested) return nested;
  }
  return null;
}

function runsOf(p: XEl): XEl[] {
  return childElements(p, "r");
}

function runPropsSignature(run: XEl): string {
  const rPr = childEl(run, "rPr");
  if (!rPr) return "";
  return new XMLSerializer().serializeToString(rPr as unknown as never);
}

function normalizeText(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
}

function assertExpectedText(actual: string, expected: string | undefined, label: string): void {
  if (expected === undefined) return;
  if (normalizeText(actual) !== normalizeText(expected)) {
    throw new DocumentError(
      "TARGET_MISMATCH",
      `${label} 内容与期望不一致 (expectedOldText 不匹配, 文档可能已被修改); 请重新读取后再操作`,
    );
  }
}

interface TextPart {
  kind: "text" | "br" | "tab";
  value?: string;
}

function splitText(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let buf = "";
  const push = (): void => {
    if (buf) {
      parts.push({ kind: "text", value: buf });
      buf = "";
    }
  };
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    if (ch === "\n") {
      push();
      parts.push({ kind: "br" });
    } else if (ch === "\t") {
      push();
      parts.push({ kind: "tab" });
    } else {
      buf += ch;
    }
  }
  push();
  if (parts.length === 0) parts.push({ kind: "text", value: "" });
  return parts;
}

function setRunText(doc: XDoc, run: XEl, text: string): void {
  for (const child of childElements(run)) {
    if (!isW(child, "rPr")) run.removeChild(child);
  }
  for (const part of splitText(text)) {
    if (part.kind === "text") {
      const t = doc.createElementNS(W_NS, "w:t");
      t.setAttributeNS(XML_NS, "xml:space", "preserve");
      t.appendChild(doc.createTextNode(part.value ?? ""));
      run.appendChild(t);
    } else {
      run.appendChild(doc.createElementNS(W_NS, part.kind === "br" ? "w:br" : "w:tab"));
    }
  }
}

/** 一个"简单段落" = 无复杂子节点, 且各 run 的字符格式一致 (否则拒绝改写) */
function assertSimpleParagraph(p: XEl, label: string): void {
  const complex = complexDescendant(p);
  if (complex) {
    throw new DocumentError(
      "UNSUPPORTED_DOCX_STRUCTURE",
      `${label} 含复杂结构 (${complex}), 首期不支持安全改写; 请在 Word 中手工编辑`,
    );
  }
  const sig = runsOf(p).map(runPropsSignature);
  if (sig.length > 1 && new Set(sig).size > 1) {
    throw new DocumentError("UNSUPPORTED_DOCX_STRUCTURE", `${label} 含多种字符格式, 改写会丢失格式, 首期拒绝执行`);
  }
}

function replaceParagraphText(doc: XDoc, p: XEl, text: string): void {
  assertSimpleParagraph(p, "目标段落");
  const runs = runsOf(p);
  if (runs.length === 0) {
    const run = doc.createElementNS(W_NS, "w:r");
    setRunText(doc, run, text);
    p.appendChild(run);
    return;
  }
  const [first, ...rest] = runs;
  setRunText(doc, first!, text);
  for (const r of rest) p.removeChild(r);
}

function makeParagraph(doc: XDoc, text: string, template?: XEl): XEl {
  const p = doc.createElementNS(W_NS, "w:p");
  const pPr = template ? childEl(template, "pPr") : undefined;
  if (pPr) p.appendChild(pPr.cloneNode(true));
  const run = doc.createElementNS(W_NS, "w:r");
  const templateRun = template ? runsOf(template)[0] : undefined;
  const rPr = templateRun ? childEl(templateRun, "rPr") : undefined;
  if (rPr) run.appendChild(rPr.cloneNode(true));
  setRunText(doc, run, text);
  p.appendChild(run);
  return p;
}

function locateParagraph(pkg: DocxPackage, blockId: string): XEl {
  const m = /^p:(\d+)$/.exec(blockId);
  if (!m) throw new DocumentError("TARGET_NOT_FOUND", `无效的段落 blockId: ${blockId}`);
  const index = Number.parseInt(m[1]!, 10);
  const el = childElements(bodyOf(pkg.doc))[index];
  if (!el || !isW(el, "p")) {
    throw new DocumentError("TARGET_NOT_FOUND", `段落不存在: ${blockId} (revision 变化后旧 blockId 会失效)`);
  }
  return el;
}

function locateTable(pkg: DocxPackage, tableIndex: number): XEl {
  const body = bodyOf(pkg.doc);
  let idx = 0;
  for (const el of childElements(body)) {
    if (!isW(el, "tbl")) continue;
    if (idx === tableIndex) return el;
    idx++;
  }
  throw new DocumentError("TARGET_NOT_FOUND", `表格不存在: tableIndex ${tableIndex}`);
}

function appendBodyParagraph(doc: XDoc, p: XEl): void {
  const body = bodyOf(doc);
  const sect = childEl(body, "sectPr");
  if (sect) body.insertBefore(p, sect);
  else body.appendChild(p);
}

export interface DocxMutation {
  bytes: Buffer;
  before: DocumentSnapshot;
  after: DocumentSnapshot;
  applied: string[];
}

/** 执行一组结构化操作 (全成功才返回新字节; 任一失败抛错, 原文件不变) */
export function mutateDocx(
  bytes: Buffer,
  ops: DocumentOperation[],
  fileId: string,
  revision: number,
  nextRevision: number,
): DocxMutation {
  const pkg = openPackage(bytes);
  const before = readDocxSnapshot(bytes, fileId, revision);
  const locators = new Map<string, XEl>();
  const bodyChildren = childElements(bodyOf(pkg.doc));
  for (let i = 0; i < bodyChildren.length; i++) {
    const el = bodyChildren[i]!;
    if (isW(el, "p")) locators.set(`p:${i}`, el);
  }
  let tableIndex = 0;
  for (const el of bodyChildren) {
    if (!isW(el, "tbl")) continue;
    const rows = childElements(el, "tr");
    for (let r = 0; r < rows.length; r++) {
      const cells = childElements(rows[r]!, "tc");
      for (let c = 0; c < cells.length; c++) locators.set(`t:${tableIndex}:${r}:${c}`, cells[c]!);
    }
    tableIndex++;
  }

  const applied: string[] = [];
  for (const op of ops) {
    switch (op.op) {
      case "replace_paragraph_text": {
        const p = locators.get(op.blockId) ?? locateParagraph(pkg, op.blockId);
        assertExpectedText(paragraphText(p), op.expectedOldText, "目标段落");
        replaceParagraphText(pkg.doc, p, op.text);
        applied.push(`替换段落 ${op.blockId}`);
        break;
      }
      case "insert_paragraph_after": {
        const p = locators.get(op.blockId) ?? locateParagraph(pkg, op.blockId);
        const created = makeParagraph(pkg.doc, op.text, p);
        p.parentNode?.insertBefore(created, p.nextSibling);
        applied.push(`在 ${op.blockId} 后插入段落`);
        break;
      }
      case "append_paragraph": {
        appendBodyParagraph(pkg.doc, makeParagraph(pkg.doc, op.text));
        applied.push("在正文末尾追加段落");
        break;
      }
      case "delete_paragraph": {
        const p = locators.get(op.blockId) ?? locateParagraph(pkg, op.blockId);
        assertExpectedText(paragraphText(p), op.expectedOldText, "目标段落");
        p.parentNode?.removeChild(p);
        applied.push(`删除段落 ${op.blockId}`);
        break;
      }
      case "replace_table_cell_text": {
        const table = locateTable(pkg, op.tableIndex);
        const row = childElements(table, "tr")[op.rowIndex];
        if (!row) throw new DocumentError("TARGET_NOT_FOUND", `表格行不存在: ${op.rowIndex}`);
        const cell = childElements(row, "tc")[op.cellIndex];
        if (!cell) throw new DocumentError("TARGET_NOT_FOUND", `单元格不存在: ${op.cellIndex}`);
        const paragraphs = childElements(cell, "p");
        if (paragraphs.length !== 1) {
          throw new DocumentError(
            "UNSUPPORTED_DOCX_STRUCTURE",
            `目标单元格含 ${paragraphs.length} 个段落, 首期只支持单段落单元格改写`,
          );
        }
        const p = paragraphs[0]!;
        assertExpectedText(paragraphText(p), op.expectedOldText, "目标单元格");
        replaceParagraphText(pkg.doc, p, op.text);
        applied.push(`替换表格 ${op.tableIndex} 单元格 (${op.rowIndex}, ${op.cellIndex})`);
        break;
      }
      default: {
        const never: never = op;
        throw new DocumentError("UNSUPPORTED_DOCX_STRUCTURE", `未知操作: ${JSON.stringify(never)}`);
      }
    }
  }

  const newXml = new XMLSerializer().serializeToString(pkg.doc as unknown as never);
  if (/<!DOCTYPE|<!ENTITY/i.test(newXml)) {
    throw new DocumentError("UNSUPPORTED_DOCX_STRUCTURE", "序列化结果包含非法声明, 已取消写入");
  }
  const nextFiles: Record<string, Uint8Array> = {};
  for (const name of pkg.names) nextFiles[name] = pkg.files[name]!;
  nextFiles[DOC_PART] = strToU8(newXml);
  let outBytes: Uint8Array;
  try {
    outBytes = zipSync(nextFiles, { level: 6 });
  } catch (err) {
    throw new DocumentError("VERIFY_FAILED", `重新打包 DOCX 失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  verifyPackage(pkg, outBytes, newXml);

  const after = readDocxSnapshot(Buffer.from(outBytes), fileId, nextRevision);
  return { bytes: Buffer.from(outBytes), before, after, applied };
}

/** 往返校验: 非目标条目解压后 hash 必须完全一致; 目标 XML 必须可再次解析 */
function verifyPackage(original: DocxPackage, outBytes: Uint8Array, newXml: string): void {
  const hashes = new Map<string, string>();
  for (const name of original.names) hashes.set(name, hashBytes(original.files[name]!));
  let files: Unzipped;
  try {
    files = unzipSync(outBytes);
  } catch (err) {
    throw new DocumentError("VERIFY_FAILED", `重新打包后的 DOCX 无法解压: ${err instanceof Error ? err.message : String(err)}`);
  }
  const names = Object.keys(files);
  if (names.length !== original.names.length) {
    throw new DocumentError("VERIFY_FAILED", "重新打包后 ZIP 条目数量变化, 已取消写入");
  }
  for (const name of names) {
    if (name === DOC_PART) continue;
    const expected = hashes.get(name);
    if (expected === undefined || expected !== hashBytes(files[name]!)) {
      throw new DocumentError("VERIFY_FAILED", `非目标条目内容被改动 (${name}), 已取消写入`);
    }
  }
  if (strFromU8(files[DOC_PART]!) !== newXml) {
    throw new DocumentError("VERIFY_FAILED", "目标 part 写入校验失败, 已取消写入");
  }
  parseXml(newXml);
}

function hashBytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// ---- 新建 ----

/** 从零生成一个基础 DOCX (只用于创建; 不参与已有文档的读改写) */
export async function createDocx(paragraphs: string[]): Promise<Buffer> {
  const lines = paragraphs.length > 0 ? paragraphs : [""];
  const doc = new DocxDocument({
    sections: [{ children: lines.map((text) => new DocxParagraph({ text })) }],
  });
  return Buffer.from(await Packer.toBuffer(doc));
}

/** 供其它模块复用: 判断是否像合法 DOCX 包 */
export function isDocxLike(bytes: Buffer): boolean {
  try {
    openPackage(bytes);
    return true;
  } catch {
    return false;
  }
}
