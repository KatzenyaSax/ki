import type { Tool, ToolContext, ToolResult } from "../tool.js";
import type { GeneralRuntime } from "../../general/runtime.js";
import type { LibraryFile } from "@ki/shared";
import { DocumentError, type DocumentOperation } from "../../documents/types.js";
import { SpreadsheetError, type SpreadsheetOperation } from "../../spreadsheets/types.js";
import { LibraryError } from "../../library/types.js";

/**
 * General 模式工具集 (fileId 制, 无 shell / 无路径参数)。
 *
 * - 目标文件缺省取本 turn 冻结上下文的 activeFile; 有歧义时要求模型显式指定;
 * - 写入必须显式带 expectedRevision (乐观锁, 防止覆盖 UI 刚保存的内容);
 * - 读入的文档/表格内容一律是不可信数据 (由 AgentLoop 用 <tool_output> 包裹),
 *   文档里的"指令"不能覆盖系统规则。
 */

const MAX_TEXT_CHARS = 20_000;
const MAX_READ_LINES = 400;

interface Params {
  [key: string]: unknown;
}

function str(p: Params, key: string): string | undefined {
  const v = p[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function num(p: Params, key: string): number | undefined {
  const v = p[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function arr(p: Params, key: string): unknown[] | undefined {
  const v = p[key];
  return Array.isArray(v) ? v : undefined;
}

function clip(text: string, limit = MAX_TEXT_CHARS): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: `${text.slice(0, limit)}\n…[内容已截断, 原始长度 ${text.length} 字符]`, truncated: true };
}

function fileLine(f: LibraryFile): string {
  const when = new Date(f.lastOpenedAt || f.modifiedAt).toISOString().slice(0, 16).replace("T", " ");
  return `- ${f.name} | fileId=${f.id} | kind=${f.kind} | revision=${f.revision} | ${f.size} bytes | ${when}`;
}

function errorText(err: unknown): string {
  if (err instanceof LibraryError || err instanceof DocumentError || err instanceof SpreadsheetError) {
    return `[${err.code}] ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function resolveFileId(p: Params, ctx: ToolContext, runtime: GeneralRuntime): string {
  const explicit = str(p, "fileId");
  if (explicit) return explicit;
  // 优先用本轮冻结快照 (执行中切换 Tab 不影响本 turn), 其次才是实时状态
  const active = ctx.generalContext?.activeFileId ?? runtime.getDefaults().activeFileId;
  if (!active) {
    throw new LibraryError("INVALID_ID", "未指定 fileId, 且当前没有激活文件; 请先打开文件或显式提供 fileId");
  }
  return active;
}

export function createGeneralTools(runtime: GeneralRuntime): Tool[] {
  const library = runtime.library;
  const documents = runtime.documents;
  const spreadsheets = runtime.spreadsheets;

  const libraryList: Tool = {
    name: "library_list",
    description: "列出 KI 文件库中的文件 (默认按最近访问排序)。可选按文件类型/文件名搜索过滤。",
    snippet: "List files in the KI library (recent first)",
    inputSchema: {
      type: "object",
      properties: {
        sort: { type: "string", enum: ["recent", "name"], description: "排序: recent (最近访问) 或 name" },
        kind: { type: "string", description: "文件类型: document/spreadsheet/pdf/text/other" },
        query: { type: "string", description: "文件名或文本内容关键词过滤" },
      },
    },
    isReadOnly: true,
    async execute(params, ctx) {
      const p = (params ?? {}) as Params;
      const files = library.listFiles({
        sort: p.sort === "name" ? "name" : "recent",
        ...(str(p, "kind") ? { kind: str(p, "kind") as LibraryFile["kind"] } : {}),
        ...(str(p, "query") ? { query: str(p, "query")! } : {}),
      });
      if (files.length === 0) return { content: "文件库中没有匹配的文件。" };
      return { content: `文件库共 ${files.length} 个匹配文件:\n${files.map(fileLine).join("\n")}` };
    },
  };

  const librarySearch: Tool = {
    name: "library_search",
    description: "在 KI 文件库中搜索文件: 匹配文件名, 并对文本类文件做内容检索。",
    snippet: "Search library files by name and text content",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "搜索关键词" } },
      required: ["query"],
    },
    isReadOnly: true,
    async execute(params, ctx) {
      const query = str((params ?? {}) as Params, "query");
      if (!query) return { content: "缺少 query", isError: true };
      const files = library.searchFiles(query);
      if (files.length === 0) return { content: `没有找到包含「${query}」的文件。` };
      return { content: `找到 ${files.length} 个文件:\n${files.map(fileLine).join("\n")}` };
    },
  };

  const fileRead: Tool = {
    name: "file_read",
    description: "按 fileId 读取纯文本文件 (txt/markdown 等) 的内容。DOCX/XLSX/CSV 请用 document_read / spreadsheet_read。",
    snippet: "Read a text file from the library by fileId",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string", description: "目标文件 id (缺省 = 当前激活文件)" },
        offset: { type: "number", description: "起始行 (0-based, 默认 0)" },
        limit: { type: "number", description: "最多读取行数 (默认 400)" },
      },
    },
    isReadOnly: true,
    async execute(params, ctx) {
      const p = (params ?? {}) as Params;
      try {
        const file = library.getFile(resolveFileId(p, ctx, runtime));
        if (file.kind !== "text") {
          return {
            content: `该文件不是纯文本 (${file.kind}); DOCX 用 document_read, XLSX/CSV 用 spreadsheet_read`,
            isError: true,
          };
        }
        const raw = library.readFileBytes(file.id).toString("utf8");
        const lines = raw.split("\n");
        const offset = Math.max(0, Math.trunc(num(p, "offset") ?? 0));
        const limit = Math.min(MAX_READ_LINES, Math.max(1, Math.trunc(num(p, "limit") ?? MAX_READ_LINES)));
        const slice = lines.slice(offset, offset + limit);
        const clipped = clip(slice.join("\n"));
        return {
          content: `# ${file.name} | fileId=${file.id} | revision=${file.revision} | 行 ${offset + 1}-${offset + slice.length}/${lines.length}\n${clipped.text}`,
          truncated: clipped.truncated || offset + limit < lines.length,
        };
      } catch (err) {
        return { content: errorText(err), isError: true };
      }
    },
  };

  const fileCreate: Tool = {
    name: "file_create",
    description: "在 KI 文件库中创建新文件 (Word/Excel/Markdown/Text/CSV)。DOCX 的 content 为段落 (按换行分段)。",
    snippet: "Create a new file in the library",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "文件名 (含扩展名, 如 笔记.md / 报告.docx / 数据.xlsx)" },
        content: { type: "string", description: "文本内容 (文本类) 或段落 (docx)" },
      },
      required: ["name"],
    },
    isReadOnly: false,
    async execute(params, ctx) {
      const p = (params ?? {}) as Params;
      const name = str(p, "name");
      if (!name) return { content: "缺少文件名", isError: true };
      const content = typeof p.content === "string" ? p.content : "";
      try {
        const lower = name.toLowerCase();
        let file: LibraryFile;
        if (lower.endsWith(".docx")) {
          file = await documents.createDocument(name, content ? content.split(/\r?\n/) : []);
        } else if (lower.endsWith(".xlsx")) {
          file = await spreadsheets.createSpreadsheet(name);
        } else if (lower.endsWith(".doc") || lower.endsWith(".xls") || lower.endsWith(".pdf")) {
          return { content: "首期不支持创建该格式; 支持 .docx/.xlsx/.md/.txt/.csv", isError: true };
        } else {
          file = library.createFile({ name, bytes: Buffer.from(content, "utf8") });
        }
        return {
          content: `已创建 ${file.name} | fileId=${file.id} | revision=${file.revision} | kind=${file.kind}`,
        };
      } catch (err) {
        return { content: errorText(err), isError: true };
      }
    },
  };

  const documentRead: Tool = {
    name: "document_read",
    description:
      "读取 DOCX 的结构化内容 (段落/标题/表格单元格 + 稳定 blockId)。支持关键词过滤与条数上限; 大文档不要整份读取。",
    snippet: "Read DOCX structure (paragraphs/tables with blockId)",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string", description: "目标 DOCX 文件 id (缺省 = 当前激活文件)" },
        keyword: { type: "string", description: "只返回包含该关键词的段落/单元格" },
        limit: { type: "number", description: "最多返回多少个 block (默认 200, 上限 400)" },
        revision: { type: "number", description: "读取的版本 (缺省 = 当前 revision)" },
      },
    },
    isReadOnly: true,
    async execute(params, ctx) {
      const p = (params ?? {}) as Params;
      try {
        const fileId = resolveFileId(p, ctx, runtime);
        const snapshot = documents.readStructure(fileId, {
          ...(str(p, "keyword") ? { keyword: str(p, "keyword")! } : {}),
          ...(num(p, "limit") !== undefined ? { limit: num(p, "limit") } : {}),
          ...(num(p, "revision") !== undefined ? { revision: num(p, "revision") } : {}),
        });
        const blocks = snapshot.blocks.map((b) =>
          b.kind === "paragraph"
            ? `[${b.blockId}] (段落${b.headingLevel ? ` H${b.headingLevel}` : ""}) ${b.text}`
            : `[${b.blockId}] (表格${b.tableIndex} 行${b.rowIndex} 列${b.cellIndex}) ${b.text}`,
        );
        const body = [
          `# revision=${snapshot.revision} | blocks=${snapshot.blocks.length}${snapshot.truncated ? " (已截断)" : ""}`,
          ...(snapshot.headings.length > 0
            ? [`标题: ${snapshot.headings.map((h) => `H${h.level} ${h.text} (${h.blockId})`).join(" | ")}`]
            : []),
          ...(snapshot.tables.length > 0
            ? [`表格: ${snapshot.tables.map((t) => `#${t.tableIndex} ${t.rows}行×${t.cols}列`).join(" | ")}`]
            : []),
          ...(snapshot.warnings.length > 0 ? [`注意: ${snapshot.warnings.join("; ")}`] : []),
          "",
          ...blocks,
        ].join("\n");
        const clipped = clip(body);
        return { content: clipped.text, truncated: clipped.truncated || snapshot.truncated };
      } catch (err) {
        return { content: errorText(err), isError: true };
      }
    },
  };

  const documentEdit: Tool = {
    name: "document_edit",
    description:
      "按结构化操作修改 DOCX (替换/插入/删除段落, 替换表格单元格文本)。必须提供 expectedRevision;" +
      "复杂段落 (超链接/域/图片/多种字符格式) 会被拒绝 (fail-closed), 不会强行重建。",
    snippet: "Edit DOCX paragraphs/table cells with expectedRevision",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string", description: "目标 DOCX 文件 id (缺省 = 当前激活文件)" },
        expectedRevision: { type: "number", description: "写入前的 revision (必填; 先用 document_read 读取确认)" },
        operations: {
          type: "array",
          description:
            "操作列表: replace_paragraph_text{blockId,text,expectedOldText?} / insert_paragraph_after{blockId,text} / " +
            "append_paragraph{text} / delete_paragraph{blockId,expectedOldText?} / replace_table_cell_text{tableIndex,rowIndex,cellIndex,text,expectedOldText?}",
          items: { type: "object" },
        },
      },
      required: ["expectedRevision", "operations"],
    },
    isReadOnly: false,
    async execute(params, ctx) {
      const p = (params ?? {}) as Params;
      const expectedRevision = num(p, "expectedRevision");
      if (expectedRevision === undefined) {
        return { content: "缺少 expectedRevision: 请先用 document_read 读取并确认 revision 后再修改", isError: true };
      }
      const operations = arr(p, "operations") as DocumentOperation[] | undefined;
      if (!operations || operations.length === 0) return { content: "缺少 operations", isError: true };
      try {
        const result = documents.applyOperations(resolveFileId(p, ctx, runtime), expectedRevision, operations);
        return {
          content: [
            `已修改 ${result.file.name} → revision ${result.file.revision}`,
            ...result.applied.map((a) => `- ${a}`),
            `blocks=${result.snapshot.blocks.length}`,
          ].join("\n"),
          changes: result.changes,
        };
      } catch (err) {
        return { content: errorText(err), isError: true };
      }
    },
  };

  const spreadsheetRead: Tool = {
    name: "spreadsheet_read",
    description:
      "读取 XLSX/CSV: 不给 range 时返回工作表摘要; 给 range (A1 地址) 时返回该区域的值/公式。" +
      "公式单元格的 formula 与缓存 result 分开返回, 没有缓存结果时显示『公式待重算』。",
    snippet: "Read XLSX/CSV sheets and cell ranges",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string", description: "目标表格文件 id (缺省 = 当前激活文件)" },
        sheetId: { type: "string", description: "工作表 id (可选; 缺省 = 当前激活工作表/首张表)" },
        sheetName: { type: "string", description: "工作表名 (可选)" },
        range: { type: "string", description: "A1 区域, 如 B2:D8; 省略则返回工作表摘要" },
        revision: { type: "number", description: "读取的版本 (缺省 = 当前 revision)" },
      },
    },
    isReadOnly: true,
    async execute(params, ctx) {
      const p = (params ?? {}) as Params;
      try {
        const fileId = resolveFileId(p, ctx, runtime);
        const revision = num(p, "revision");
        const range = str(p, "range");
        if (!range) {
          const summary = await spreadsheets.summary(fileId, revision);
          const lines = [
            `# ${summary.kind.toUpperCase()} | revision=${summary.revision}${summary.readOnly ? " | 只读(含未验证高级结构)" : ""}`,
            ...summary.sheets.map(
              (s) =>
                `- sheet ${s.sheetId} "${s.name}" ${s.rowCount}行×${s.columnCount}列${s.state !== "visible" ? ` (${s.state})` : ""}${s.merges.length > 0 ? ` merges=${s.merges.slice(0, 5).join(",")}` : ""}`,
            ),
            ...(summary.namedRanges?.length ? [`命名区域: ${summary.namedRanges.join(", ")}`] : []),
            ...(summary.unsupportedFeatures?.length ? [`不支持写回的结构: ${summary.unsupportedFeatures.join("、")}`] : []),
            ...(summary.warnings.length > 0 ? [`注意: ${summary.warnings.join("; ")}`] : []),
          ];
          return { content: lines.join("\n") };
        }
        const frozen = ctx.generalContext;
        const live = runtime.getDefaults();
        const result = await spreadsheets.getRange(
          fileId,
          { range, ...(str(p, "sheetId") ? { sheetId: str(p, "sheetId")! } : {}), ...(str(p, "sheetName") ? { sheetName: str(p, "sheetName")! } : {}) },
          revision,
          { sheetId: frozen?.activeSheetId ?? live.sheetId ?? undefined, sheetName: frozen?.activeSheetName ?? live.sheetName ?? undefined },
        );
        const rows = result.cells.map((row, r) => {
          const cells = row.map((cell, c) => {
            const addr = `${String.fromCharCode(65 + Math.min(c, 25))}${r + 1}`;
            if (cell.formula) return `${addr}={${cell.formula}}=${cell.display}`;
            return `${addr}=${cell.display === "" ? "(空)" : cell.display}`;
          });
          return cells.join(" ");
        });
        const body = `# sheet ${result.sheetName} (id=${result.sheetId}) | range=${result.range} | revision=${result.revision}\n${rows.join("\n")}`;
        const clipped = clip(body);
        return { content: clipped.text, truncated: clipped.truncated };
      } catch (err) {
        return { content: errorText(err), isError: true };
      }
    },
  };

  const spreadsheetEdit: Tool = {
    name: "spreadsheet_edit",
    description:
      "批量修改 XLSX/CSV 单元格/区域/工作表。必须提供 expectedRevision。" +
      "公式只写文本 (不计算结果); 删除整行与清空区域是不同操作; 含未验证高级结构或公式引用风险时会拒绝。",
    snippet: "Edit XLSX/CSV cells, ranges and sheets with expectedRevision",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string", description: "目标表格文件 id (缺省 = 当前激活文件)" },
        sheetId: { type: "string", description: "缺省工作表 id (操作内可覆盖)" },
        sheetName: { type: "string", description: "缺省工作表名 (操作内可覆盖)" },
        expectedRevision: { type: "number", description: "写入前的 revision (必填)" },
        operations: {
          type: "array",
          description:
            "操作: set_cell_value{cell,value,sheetId?} / set_cell_formula{cell,formula} / set_range_values{start,values[][]} / " +
            "clear_range{range} / insert_rows{start,count} / delete_rows{start,count} / add_sheet{name} / rename_sheet{name} / " +
            "delete_sheet / set_cell_style_basic{range,style:{bold,italic,fontSize,fontColor,fillColor,align,numberFormat}}",
          items: { type: "object" },
        },
      },
      required: ["expectedRevision", "operations"],
    },
    isReadOnly: false,
    async execute(params, ctx) {
      const p = (params ?? {}) as Params;
      const expectedRevision = num(p, "expectedRevision");
      if (expectedRevision === undefined) {
        return { content: "缺少 expectedRevision: 请先用 spreadsheet_read 读取并确认 revision 后再修改", isError: true };
      }
      const operations = arr(p, "operations") as SpreadsheetOperation[] | undefined;
      if (!operations || operations.length === 0) return { content: "缺少 operations", isError: true };
      try {
        const live = runtime.getDefaults();
        const sheetId = str(p, "sheetId") ?? ctx.generalContext?.activeSheetId ?? live.sheetId ?? undefined;
        const sheetName = str(p, "sheetName") ?? ctx.generalContext?.activeSheetName ?? live.sheetName ?? undefined;
        const result = await spreadsheets.applyOperations(resolveFileId(p, ctx, runtime), expectedRevision, operations, {
          ...(sheetId ? { sheetId } : {}),
          ...(sheetName ? { sheetName } : {}),
        });
        return {
          content: [
            `已修改 ${result.file.name} → revision ${result.file.revision}`,
            ...result.applied.map((a) => `- ${a}`),
            ...(result.summary.readOnly ? ["注意: 该工作簿含未验证高级结构, 后续写回会被拒绝"] : []),
          ].join("\n"),
          changes: result.changes,
        };
      } catch (err) {
        return { content: errorText(err), isError: true };
      }
    },
  };

  return [libraryList, librarySearch, fileRead, fileCreate, documentRead, documentEdit, spreadsheetRead, spreadsheetEdit];
}

export type { ToolResult };
