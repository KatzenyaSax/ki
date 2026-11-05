import type { FileChange, LibraryFile } from "@ki/shared";
import type { LibraryService } from "../library/service.js";
import { LibraryError } from "../library/types.js";
import { createDocx, mutateDocx, readDocxSnapshot } from "./docx-adapter.js";
import { DocumentError, type DocumentOperation, type DocumentSnapshot } from "./types.js";
import { generalFileChange } from "../util/general-change.js";

/**
 * 文档服务: LibraryService(字节/版本) + DOCX 适配器(结构) 的组合层。
 * Agent 工具与 RPC 都只经过这里, 不直接碰 fflate/xmldom。
 */

const MAX_BLOCKS_PER_READ = 400;
const MAX_OPS_PER_CALL = 50;

export interface DocumentReadOptions {
  revision?: number;
  /** 关键词过滤 (大小写不敏感) */
  keyword?: string;
  limit?: number;
}

export class DocumentService {
  constructor(private readonly library: LibraryService) {}

  /** 从零创建 DOCX (新建入口; 不用于已有文档的读改写) */
  async createDocument(name: string, paragraphs: string[] = []): Promise<LibraryFile> {
    const fileName = /\.docx$/i.test(name) ? name : `${name}.docx`;
    const bytes = await createDocx(paragraphs.length > 0 ? paragraphs : [""]);
    return this.library.createFile({ name: fileName, kind: "document", bytes });
  }

  readStructure(fileId: string, opts: DocumentReadOptions = {}): DocumentSnapshot {
    const file = this.#docx(fileId);
    const revision = opts.revision ?? file.revision;
    const bytes = this.library.readFileBytes(fileId, revision);
    const snapshot = readDocxSnapshot(bytes, file.id, revision);
    let blocks = snapshot.blocks;
    let truncated = false;
    if (opts.keyword && opts.keyword.trim()) {
      const kw = opts.keyword.trim().toLowerCase();
      blocks = blocks.filter((b) => b.text.toLowerCase().includes(kw));
      truncated = true;
    }
    const limit = Math.min(opts.limit ?? MAX_BLOCKS_PER_READ, MAX_BLOCKS_PER_READ);
    if (blocks.length > limit) {
      blocks = blocks.slice(0, limit);
      truncated = true;
    }
    return { ...snapshot, blocks, truncated: truncated || undefined };
  }

  applyOperations(
    fileId: string,
    expectedRevision: number,
    operations: DocumentOperation[],
  ): { file: LibraryFile; snapshot: DocumentSnapshot; changes: FileChange[]; applied: string[] } {
    const file = this.#docx(fileId);
    if (!Array.isArray(operations) || operations.length === 0) {
      throw new DocumentError("TARGET_NOT_FOUND", "没有要执行的操作");
    }
    if (operations.length > MAX_OPS_PER_CALL) {
      throw new DocumentError("UNSUPPORTED_DOCX_STRUCTURE", `单次最多 ${MAX_OPS_PER_CALL} 个操作`);
    }
    const bytes = this.library.readFileBytes(fileId, file.revision);
    const mutation = mutateDocx(bytes, operations, file.id, file.revision, file.revision + 1);
    // 写入新 revision (乐观锁; 冲突则整个操作失败, 原文件不变)
    const updated = this.library.writeRevision(fileId, mutation.bytes, { expectedRevision });
    const changes = operations.map((op, i) =>
      generalFileChange({
        fileId: updated.id,
        fileName: updated.name,
        revision: updated.revision,
        fileKind: "document",
        before: mutation.before.plainText,
        after: mutation.after.plainText,
        location:
          "blockId" in op && typeof op.blockId === "string"
            ? { blockId: op.blockId }
            : op.op === "replace_table_cell_text"
              ? { blockId: `t:${op.tableIndex}:${op.rowIndex}:${op.cellIndex}` }
              : undefined,
        fallback: { added: i === 0 ? 1 : 0, removed: 0 },
      }),
    );
    return { file: updated, snapshot: mutation.after, changes, applied: mutation.applied };
  }

  #docx(fileId: string): LibraryFile {
    const file = this.library.getFile(fileId);
    if (file.extension.toLowerCase() !== ".docx") {
      throw new LibraryError("UNSUPPORTED", `该文件不是 DOCX (${file.name}); 文档工具只处理 .docx`);
    }
    if (file.extension.toLowerCase() === ".docm") {
      throw new LibraryError("UNSUPPORTED", "含宏的 .docm 首期只读, 不支持写入");
    }
    return file;
  }
}
