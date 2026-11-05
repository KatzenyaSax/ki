import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { strToU8, unzipSync, zipSync } from "fflate";
import { LibraryService } from "../library/service.js";
import { DocumentService } from "./service.js";
import { DocumentError } from "./types.js";
import { makeTempDir, cleanupTempDir } from "../test-utils.js";

/** 最小 DOCX fixture: 直接用 OOXML 写 word/document.xml, 便于覆盖复杂结构 */
function makeDocx(bodyXml: string): Buffer {
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    "</Types>";
  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>";
  const docRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';
  const document =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${bodyXml}<w:sectPr/></w:body></w:document>`;
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(contentTypes),
      "_rels/.rels": strToU8(rootRels),
      "word/document.xml": strToU8(document),
      "word/_rels/document.xml.rels": strToU8(docRels),
      "word/styles.xml": strToU8('<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'),
    }),
  );
}

function partHashes(bytes: Buffer): Record<string, string> {
  const files = unzipSync(new Uint8Array(bytes));
  const out: Record<string, string> = {};
  for (const [name, data] of Object.entries(files)) {
    if (name === "word/document.xml") continue;
    out[name] = crypto.createHash("sha256").update(data).digest("hex");
  }
  return out;
}

function setup() {
  const dir = makeTempDir();
  const library = new LibraryService({ root: dir, log: () => {} });
  const documents = new DocumentService(library);
  return { dir, library, documents };
}

const SIMPLE = `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>第一章</w:t></w:r></w:p>` +
  `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>正文第一段</w:t></w:r></w:p>` +
  `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr>` +
  `<w:tr><w:tc><w:p><w:r><w:t>A2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;

test("DOCX: 结构化读取 (标题/段落/表格单元格)", () => {
  const { dir, library, documents } = setup();
  try {
    const file = library.createFile({ name: "论文.docx", kind: "document", bytes: makeDocx(SIMPLE) });
    const snapshot = documents.readStructure(file.id);
    assert.equal(snapshot.revision, 1);
    const paragraphs = snapshot.blocks.filter((b) => b.kind === "paragraph");
    assert.equal(paragraphs.length, 2);
    assert.equal(paragraphs[0]!.text, "第一章");
    assert.equal(snapshot.headings.length, 1);
    assert.equal(snapshot.headings[0]!.level, 1);
    const cells = snapshot.blocks.filter((b) => b.kind === "table_cell");
    assert.equal(cells.length, 4);
    assert.equal(cells[0]!.blockId, "t:0:0:0");
    assert.equal(snapshot.tables[0]!.rows, 2);
    assert.equal(snapshot.tables[0]!.cols, 2);
    assert.ok(snapshot.plainText.includes("正文第一段"));
    // 关键词过滤
    const filtered = documents.readStructure(file.id, { keyword: "正文" });
    assert.equal(filtered.blocks.length, 1);
    assert.equal(filtered.truncated, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test("DOCX: 替换段落文本保留样式, 非目标 ZIP 条目 hash 不变", () => {
  const { dir, library, documents } = setup();
  try {
    const original = makeDocx(SIMPLE);
    const file = library.createFile({ name: "a.docx", kind: "document", bytes: original });
    const result = documents.applyOperations(file.id, 1, [
      { op: "replace_paragraph_text", blockId: "p:1", text: "改写后的正文", expectedOldText: "正文第一段" },
    ]);
    assert.equal(result.file.revision, 2);
    assert.equal(result.applied.length, 1);
    assert.equal(result.changes[0]!.fileId, file.id);
    assert.equal(result.changes[0]!.revision, 2);
    const before = partHashes(original);
    const after = partHashes(library.readFileBytes(file.id));
    assert.deepEqual(after, before);
    const snapshot = documents.readStructure(file.id);
    const paragraph = snapshot.blocks.find((b) => b.blockId === "p:1");
    assert.equal(paragraph?.text, "改写后的正文");
    // 旧 revision 仍可读回原文本
    const old = documents.readStructure(file.id, { revision: 1 });
    assert.equal(old.blocks.find((b) => b.blockId === "p:1")?.text, "正文第一段");
  } finally {
    cleanupTempDir(dir);
  }
});

test("DOCX: expectedOldText 不匹配 → 拒绝写入且不产生新 revision", () => {
  const { dir, library, documents } = setup();
  try {
    const file = library.createFile({ name: "a.docx", kind: "document", bytes: makeDocx(SIMPLE) });
    assert.throws(
      () =>
        documents.applyOperations(file.id, 1, [
          { op: "replace_paragraph_text", blockId: "p:1", text: "新", expectedOldText: "别的文本" },
        ]),
      (err: unknown) => err instanceof DocumentError && err.code === "TARGET_MISMATCH",
    );
    assert.equal(library.getFile(file.id).revision, 1);
    assert.equal(documents.readStructure(file.id).blocks.find((b) => b.blockId === "p:1")?.text, "正文第一段");
  } finally {
    cleanupTempDir(dir);
  }
});

test("DOCX: 复杂段落 fail-closed (超链接 / 多字符格式)", () => {
  const { dir, library, documents } = setup();
  try {
    const hyperlink =
      `<w:p><w:r><w:t>前</w:t></w:r><w:hyperlink r:id="rId9" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:r><w:t>链接</w:t></w:r></w:hyperlink></w:p>`;
    const mixed = `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>粗</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>斜</w:t></w:r></w:p>`;
    const file = library.createFile({ name: "complex.docx", kind: "document", bytes: makeDocx(hyperlink + mixed) });
    assert.throws(
      () => documents.applyOperations(file.id, 1, [{ op: "replace_paragraph_text", blockId: "p:0", text: "x" }]),
      (err: unknown) => err instanceof DocumentError && err.code === "UNSUPPORTED_DOCX_STRUCTURE",
    );
    assert.throws(
      () => documents.applyOperations(file.id, 1, [{ op: "replace_paragraph_text", blockId: "p:1", text: "x" }]),
      (err: unknown) => err instanceof DocumentError && err.code === "UNSUPPORTED_DOCX_STRUCTURE",
    );
    assert.equal(library.getFile(file.id).revision, 1);
  } finally {
    cleanupTempDir(dir);
  }
});

test("DOCX: 表格单元格 / 插入 / 追加 / 删除", () => {
  const { dir, library, documents } = setup();
  try {
    const file = library.createFile({ name: "t.docx", kind: "document", bytes: makeDocx(SIMPLE) });
    const edited = documents.applyOperations(file.id, 1, [
      { op: "replace_table_cell_text", tableIndex: 0, rowIndex: 1, cellIndex: 0, text: "A2-新", expectedOldText: "A2" },
      { op: "insert_paragraph_after", blockId: "p:1", text: "插入的段落" },
      { op: "append_paragraph", text: "末尾段落" },
      { op: "delete_paragraph", blockId: "p:0", expectedOldText: "第一章" },
    ]);
    assert.equal(edited.file.revision, 2);
    const texts = edited.snapshot.blocks.filter((b) => b.kind === "paragraph").map((b) => b.text);
    assert.ok(texts.includes("末尾段落"));
    assert.ok(texts.includes("插入的段落"));
    assert.ok(!texts.includes("第一章"));
    const cell = edited.snapshot.blocks.find((b) => b.blockId === "t:0:1:0");
    assert.equal(cell?.text, "A2-新");
  } finally {
    cleanupTempDir(dir);
  }
});

test("DOCX: 损坏包 / DOCTYPE 拒绝", () => {
  const { dir, library, documents } = setup();
  try {
    const broken = library.createFile({ name: "bad.docx", kind: "document", bytes: Buffer.from("not a zip") });
    assert.throws(
      () => documents.readStructure(broken.id),
      (err: unknown) => err instanceof DocumentError && err.code === "INVALID_DOCX",
    );
    const doctype = makeDocx(`<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p>`);
    const file = library.createFile({ name: "xxe.docx", kind: "document", bytes: doctype });
    assert.throws(
      () => documents.readStructure(file.id),
      (err: unknown) => err instanceof DocumentError && err.code === "UNSUPPORTED_DOCX_STRUCTURE",
    );
  } finally {
    cleanupTempDir(dir);
  }
});
