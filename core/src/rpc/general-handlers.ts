import type { LibraryFileKind, Request } from "@ki/shared";
import type { GeneralRuntime } from "../general/runtime.js";
import { LibraryError } from "../library/types.js";

/**
 * General 模式 RPC 处理 (fileId 制)。
 * 所有路径都由 fileId/revision 推导; import/export 的目标路径只能来自
 * Electron 主进程的原生对话框 (RPC 层不再校验是否为用户所选, 由 Main 保证)。
 */

export const GENERAL_REQUEST_TYPES = new Set<string>([
  "list_files",
  "get_file",
  "get_file_content",
  "save_file_content",
  "create_file",
  "rename_file",
  "delete_file",
  "restore_file",
  "set_pinned",
  "search_files",
  "import_files",
  "export_file",
  "mark_opened",
  "revert_file",
  "set_open_files",
  "set_active_file",
  "set_workspace_layout",
  "get_general_state",
  "document_read",
  "spreadsheet_summary",
  "spreadsheet_range",
  "spreadsheet_edit",
]);

const MAX_EDITABLE_TEXT_BYTES = 5 * 1024 * 1024;
const TEXT_PREVIEW_BYTES = 1024 * 1024;

type Msg = Record<string, unknown> & { type: string };

function requireString(msg: Msg, key: string): string {
  const v = msg[key];
  if (typeof v !== "string" || !v.trim()) throw new LibraryError("INVALID_FILE", `缺少参数 ${key}`);
  return v;
}

function optionalRevision(msg: Msg): number | undefined {
  const v = msg.revision;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;
}

function isTextFile(file: LibraryFileKind, ext: string): boolean {
  if (file === "text") return true;
  return [".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".log", ".yaml", ".yml", ".xml", ".html", ".css", ".js", ".ts"].includes(
    ext.toLowerCase(),
  );
}

/** 未带扩展名时按 kind 补默认扩展 (新建入口) */
function withDefaultExtension(name: string, kind: LibraryFileKind | undefined): string {
  if (/\.[a-z0-9]{1,8}$/i.test(name)) return name;
  switch (kind) {
    case "document":
      return `${name}.docx`;
    case "spreadsheet":
      return `${name}.xlsx`;
    case "text":
      return `${name}.txt`;
    default:
      return name;
  }
}

export async function handleGeneralRequest(msg: Msg, runtime: GeneralRuntime): Promise<unknown> {
  const library = runtime.library;
  switch (msg.type) {
    case "list_files": {
      const includeDeleted = msg.includeDeleted === true;
      const files = includeDeleted ? runtime.listFiles(true) : library.listFiles({
        ...(msg.sort === "name" ? { sort: "name" as const } : {}),
        ...(typeof msg.kind === "string" ? { kind: msg.kind as LibraryFileKind } : {}),
        ...(typeof msg.query === "string" && msg.query.trim() ? { query: msg.query.trim() } : {}),
      });
      return { files };
    }
    case "get_file": {
      return { file: library.getFile(requireString(msg, "fileId"), { allowDeleted: true }) };
    }
    case "get_file_content": {
      const file = library.getFile(requireString(msg, "fileId"));
      const revision = optionalRevision(msg) ?? file.revision;
      if (!isTextFile(file.kind, file.extension)) {
        // 二进制内容不走 JSONL: Renderer 通过 ki-library:// 只读协议取
        return { kind: "binary", revision, name: file.name, mimeType: file.mimeType, size: file.size };
      }
      const bytes = library.readFileBytes(file.id, revision);
      const truncated = bytes.length > TEXT_PREVIEW_BYTES;
      const slice = truncated ? bytes.subarray(0, TEXT_PREVIEW_BYTES) : bytes;
      return {
        kind: "text",
        revision,
        name: file.name,
        mimeType: file.mimeType,
        size: file.size,
        text: slice.toString("utf8"),
        readOnly: truncated || bytes.length > MAX_EDITABLE_TEXT_BYTES,
        ...(truncated ? { truncated: true } : {}),
      };
    }
    case "save_file_content": {
      const file = library.getFile(requireString(msg, "fileId"));
      if (!isTextFile(file.kind, file.extension)) {
        throw new LibraryError("UNSUPPORTED", "该文件不是纯文本; 请通过文档/表格工具修改");
      }
      const expectedRevision =
        typeof msg.expectedRevision === "number" && Number.isInteger(msg.expectedRevision) && msg.expectedRevision >= 1
          ? msg.expectedRevision
          : optionalRevision(msg);
      if (expectedRevision === undefined) throw new LibraryError("REVISION_CONFLICT", "缺少 expectedRevision");
      const content = typeof msg.content === "string" ? msg.content : undefined;
      if (content === undefined) throw new LibraryError("INVALID_FILE", "缺少 content");
      const updated = library.writeRevision(file.id, Buffer.from(content, "utf8"), { expectedRevision });
      return { file: updated };
    }
    case "create_file": {
      const rawName = requireString(msg, "name");
      const kind = typeof msg.kind === "string" ? (msg.kind as LibraryFileKind) : undefined;
      const name = withDefaultExtension(rawName, kind);
      const lower = name.toLowerCase();
      if (lower.endsWith(".docx")) {
        const file = await runtime.documents.createDocument(name, []);
        return { file };
      }
      if (lower.endsWith(".xlsx")) {
        const file = await runtime.spreadsheets.createSpreadsheet(name);
        return { file };
      }
      if (lower.endsWith(".doc") || lower.endsWith(".xls") || lower.endsWith(".pdf")) {
        throw new LibraryError("UNSUPPORTED", "首期支持新建 .docx / .xlsx / .md / .txt / .csv");
      }
      const file = library.createFile({ name, bytes: Buffer.from("", "utf8") });
      return { file };
    }
    case "rename_file": {
      return { file: library.renameFile(requireString(msg, "fileId"), requireString(msg, "name")) };
    }
    case "delete_file": {
      library.deleteFile(requireString(msg, "fileId"));
      return { ok: true };
    }
    case "restore_file": {
      return { file: library.restoreFile(requireString(msg, "fileId")) };
    }
    case "set_pinned": {
      return { file: library.setPinned(requireString(msg, "fileId"), msg.pinned === true) };
    }
    case "search_files": {
      return { files: library.searchFiles(requireString(msg, "query")) };
    }
    case "import_files": {
      const paths = msg.sourcePaths;
      if (!Array.isArray(paths) || paths.length === 0) throw new LibraryError("INVALID_FILE", "缺少 sourcePaths");
      const files = library.importFiles(paths.filter((p): p is string => typeof p === "string"));
      return { files };
    }
    case "export_file": {
      library.exportFile(requireString(msg, "fileId"), requireString(msg, "destinationPath"));
      return { ok: true };
    }
    case "mark_opened": {
      library.markOpened(requireString(msg, "fileId"));
      return { ok: true };
    }
    case "revert_file": {
      const file = library.getFile(requireString(msg, "fileId"));
      const toRevision =
        typeof msg.toRevision === "number" && Number.isInteger(msg.toRevision) && msg.toRevision >= 1
          ? msg.toRevision
          : optionalRevision(msg);
      if (toRevision === undefined) throw new LibraryError("INVALID_ID", "缺少 toRevision");
      if (toRevision >= file.revision) {
        throw new LibraryError("UNSUPPORTED", `只能恢复到更早的版本 (当前 revision ${file.revision})`);
      }
      const bytes = library.readFileBytes(file.id, toRevision);
      // 回滚 = 以旧版本内容创建新 revision (历史不删除, 仍可再恢复)
      const updated = library.writeRevision(file.id, bytes, { expectedRevision: file.revision });
      return { file: updated };
    }
    case "set_open_files": {
      const result = runtime.setOpenFiles(msg.fileIds);
      return { state: result.state, missing: result.missing };
    }
    case "set_active_file": {
      const fileId = typeof msg.fileId === "string" && msg.fileId ? msg.fileId : null;
      const sheetId = typeof msg.sheetId === "string" ? msg.sheetId : undefined;
      const sheetName = typeof msg.sheetName === "string" ? msg.sheetName : undefined;
      return { state: runtime.setActiveFile(fileId, { sheetId, sheetName }) };
    }
    case "set_workspace_layout": {
      return { state: runtime.setLayout({ splitRatio: msg.splitRatio, chatCollapsed: msg.chatCollapsed }) };
    }
    case "get_general_state": {
      return { state: runtime.getState() };
    }
    case "document_read": {
      const snapshot = runtime.documents.readStructure(requireString(msg, "fileId"), {
        ...(optionalRevision(msg) !== undefined ? { revision: optionalRevision(msg) } : {}),
        ...(typeof msg.keyword === "string" ? { keyword: msg.keyword } : {}),
        ...(typeof msg.limit === "number" ? { limit: msg.limit } : {}),
      });
      return { snapshot };
    }
    case "spreadsheet_summary": {
      const summary = await runtime.spreadsheets.summary(requireString(msg, "fileId"), optionalRevision(msg));
      return { summary };
    }
    case "spreadsheet_range": {
      const defaults = runtime.getDefaults();
      const range = await runtime.spreadsheets.getRange(
        requireString(msg, "fileId"),
        {
          range: requireString(msg, "range"),
          ...(typeof msg.sheetId === "string" ? { sheetId: msg.sheetId } : {}),
          ...(typeof msg.sheetName === "string" ? { sheetName: msg.sheetName } : {}),
        },
        optionalRevision(msg),
        {
          ...(defaults.sheetId ? { sheetId: defaults.sheetId } : {}),
          ...(defaults.sheetName ? { sheetName: defaults.sheetName } : {}),
        },
      );
      return { range };
    }
    case "spreadsheet_edit": {
      const expectedRevision =
        typeof msg.expectedRevision === "number" && Number.isInteger(msg.expectedRevision) && msg.expectedRevision >= 1
          ? msg.expectedRevision
          : optionalRevision(msg);
      if (expectedRevision === undefined) throw new LibraryError("REVISION_CONFLICT", "缺少 expectedRevision");
      if (!Array.isArray(msg.operations) || msg.operations.length === 0) {
        throw new LibraryError("INVALID_FILE", "缺少 operations");
      }
      const result = await runtime.spreadsheets.applyOperations(
        requireString(msg, "fileId"),
        expectedRevision,
        msg.operations as Parameters<typeof runtime.spreadsheets.applyOperations>[2],
        {
          ...(typeof msg.sheetId === "string" ? { sheetId: msg.sheetId } : {}),
          ...(typeof msg.sheetName === "string" ? { sheetName: msg.sheetName } : {}),
        },
      );
      return { file: result.file, applied: result.applied, summary: result.summary };
    }
    default:
      throw new Error(`未知 General 请求: ${msg.type}`);
  }
}

export type GeneralRequest = Extract<Request, { type: string }>;
