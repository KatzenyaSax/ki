import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { LibraryFile, LibraryFileKind } from "@ki/shared";
import { LibraryStore } from "./store.js";
import { assertFileId, assertRevision, resolveLibraryRoot } from "./path.js";
import {
  LibraryError,
  type CreateFileInput,
  type FileRecord,
  type LibraryServiceOptions,
  type ListFilesOptions,
  type WriteRevisionOptions,
} from "./types.js";
import { bytesToIndexText, contentSnippet, isTextIndexable, nameMatches } from "./search.js";

/**
 * KI 本地文件库 (General 模式唯一文件业务入口)。
 *
 * 铁律:
 * - 用户/模型只提供 fileId, 内部磁盘路径永远由 fileId + revision 推导;
 * - 导入是复制 (不动源文件); 导出是复制到用户经系统对话框选定的目标;
 * - 每次修改写新的不可变 revision blob, expectedRevision 不匹配即拒绝覆盖。
 */

const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_INDEX_BYTES = 2 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".zip": "application/zip",
};

const KIND_BY_EXT: Record<string, LibraryFileKind> = {
  ".docx": "document",
  ".doc": "document",
  ".rtf": "document",
  ".xlsx": "spreadsheet",
  ".xls": "spreadsheet",
  ".csv": "spreadsheet",
  ".tsv": "spreadsheet",
  ".pdf": "pdf",
  ".txt": "text",
  ".md": "text",
  ".markdown": "text",
  ".json": "text",
  ".log": "text",
  ".yaml": "text",
  ".yml": "text",
  ".xml": "text",
  ".html": "text",
  ".htm": "text",
  ".css": "text",
  ".js": "text",
  ".ts": "text",
};

export function extensionOf(name: string): string {
  return path.extname(name).toLowerCase();
}

export function mimeForExtension(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] ?? "application/octet-stream";
}

export function kindForExtension(ext: string): LibraryFileKind {
  return KIND_BY_EXT[ext.toLowerCase()] ?? "other";
}

/** 用户文件名清洗: 去掉路径分隔符/控制字符, 保留可读性 (磁盘路径与名字无关) */
export function sanitizeFileName(name: string): string {
  const base = String(name ?? "")
    .replace(/[\\/]/g, "-")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/^\.+/, "")
    .trim();
  const trimmed = base.slice(0, 180).trim();
  if (!trimmed) throw new LibraryError("INVALID_NAME", "文件名不能为空");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(trimmed)) {
    throw new LibraryError("INVALID_NAME", `文件名不被系统允许: ${trimmed}`);
  }
  return trimmed;
}

/** 重名不覆盖: 生成 "name (2).ext" */
export function uniqueName(existing: Iterable<string>, name: string): string {
  const taken = new Set([...existing].map((n) => n.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem} (${crypto.randomBytes(3).toString("hex")})${ext}`;
}

function sha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export class LibraryService {
  private readonly store: LibraryStore;
  private readonly maxBytes: number;
  private readonly maxIndexBytes: number;
  private readonly log: (line: string) => void;

  constructor(opts: LibraryServiceOptions = {}) {
    this.maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_BYTES;
    this.maxIndexBytes = opts.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES;
    this.log = opts.log ?? ((line) => process.stderr.write(line + "\n"));
    this.store = new LibraryStore(resolveLibraryRoot(opts.root), this.log);
    this.store.open();
  }

  get root(): string {
    return this.store.root;
  }

  // ---- 读取 ----

  listFiles(opts: ListFilesOptions = {}): LibraryFile[] {
    const query = opts.query?.trim();
    let files = this.store.all().filter((f) => (opts.includeDeleted ? true : !f.deletedAt));
    if (opts.kind) files = files.filter((f) => f.kind === opts.kind);
    if (query) {
      files = files.filter((f) => nameMatches(f, query) || this.#matchesContent(f, query));
    }
    const sort = opts.sort ?? "recent";
    files.sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name, "zh-Hans-CN");
      // 最近访问优先 (未打开过用 modifiedAt 兜底), 再按 pinned
      if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
      const ta = a.lastOpenedAt || a.modifiedAt;
      const tb = b.lastOpenedAt || b.modifiedAt;
      return tb - ta;
    });
    return files.map((f) => this.#toLibraryFile(f));
  }

  listTrash(): LibraryFile[] {
    return this.store
      .all()
      .filter((f) => !!f.deletedAt)
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
      .map((f) => this.#toLibraryFile(f));
  }

  getFile(fileId: string, opts: { allowDeleted?: boolean } = {}): LibraryFile {
    const record = this.#record(fileId);
    if (record.deletedAt && !opts.allowDeleted) {
      throw new LibraryError("NOT_FOUND", "文件已在回收站");
    }
    return this.#toLibraryFile(record);
  }

  readFileBytes(fileId: string, revision?: number): Buffer {
    const record = this.#record(fileId);
    if (record.deletedAt) throw new LibraryError("NOT_FOUND", "文件已在回收站");
    const rev = revision === undefined ? record.revision : assertRevision(revision);
    return this.store.readBlob(record.id, rev);
  }

  /** 导入/创建时的文件类型校验 (按扩展名) */
  assertSupportedKind(record: Pick<LibraryFile, "extension">): void {
    const ext = record.extension.toLowerCase();
    if (ext === ".docm" || ext === ".xlsm") {
      throw new LibraryError("UNSUPPORTED", `${ext} (含宏) 首期不支持写入, 允许只读查看`);
    }
  }

  // ---- 创建 / 导入 / 导出 ----

  createFile(input: CreateFileInput): LibraryFile {
    const name = sanitizeFileName(input.name);
    const ext = extensionOf(name);
    const kind = input.kind ?? kindForExtension(ext);
    const bytes = input.bytes ?? Buffer.alloc(0);
    this.#assertSize(bytes, "创建文件");
    const id = crypto.randomUUID();
    const now = Date.now();
    this.store.writeBlob(id, 1, bytes);
    const record: FileRecord = {
      id,
      name: uniqueName(
        this.store.all().filter((f) => !f.deletedAt).map((f) => f.name),
        name,
      ),
      extension: ext,
      mimeType: mimeForExtension(ext),
      kind,
      size: bytes.length,
      createdAt: now,
      modifiedAt: now,
      lastOpenedAt: 0,
      revision: 1,
      contentHash: sha256(bytes),
    };
    this.store.upsert(record);
    this.store.save();
    return this.#toLibraryFile(record);
  }

  /** 导入用户选定的外部文件 (复制; 源文件不做任何修改) */
  importFiles(sourcePaths: string[]): LibraryFile[] {
    const out: LibraryFile[] = [];
    for (const src of sourcePaths) {
      const stat = fs.lstatSync(src, { throwIfNoEntry: false });
      if (!stat) throw new LibraryError("INVALID_FILE", `文件不存在: ${path.basename(src)}`);
      if (stat.isSymbolicLink()) throw new LibraryError("INVALID_FILE", `不支持符号链接: ${path.basename(src)}`);
      if (!stat.isFile()) throw new LibraryError("INVALID_FILE", `不是普通文件: ${path.basename(src)}`);
      if (stat.size > this.maxBytes) {
        throw new LibraryError("SIZE_LIMIT", `文件过大 (${Math.round(stat.size / 1024 / 1024)}MB), 上限 ${Math.round(this.maxBytes / 1024 / 1024)}MB`);
      }
      const bytes = fs.readFileSync(src);
      out.push(this.createFile({ name: path.basename(src), bytes }));
    }
    return out;
  }

  /** 导出到用户经系统 Save Dialog 选定的目标 (仅复制, 不改 Library) */
  exportFile(fileId: string, destinationPath: string): void {
    const record = this.#record(fileId);
    if (record.deletedAt) throw new LibraryError("NOT_FOUND", "文件已在回收站");
    if (typeof destinationPath !== "string" || !destinationPath.trim()) {
      throw new LibraryError("INVALID_FILE", "导出目标路径无效");
    }
    const target = path.resolve(destinationPath);
    const bytes = this.store.readBlob(record.id, record.revision);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }

  // ---- 修改 ----

  /**
   * 写入新 revision (乐观锁)。先写新的不可变 blob, 校验后更新元数据;
   * 任何失败都不会破坏当前 revision。
   */
  writeRevision(fileId: string, bytes: Buffer, opts: WriteRevisionOptions): LibraryFile {
    const record = this.#record(fileId);
    if (record.deletedAt) throw new LibraryError("NOT_FOUND", "文件已在回收站");
    if (record.revision !== opts.expectedRevision) {
      throw new LibraryError(
        "REVISION_CONFLICT",
        `文件已被修改 (当前 revision ${record.revision}, 期望 ${opts.expectedRevision}); 请重新读取后再修改`,
      );
    }
    this.#assertSize(bytes, "保存文件");
    const next = record.revision + 1;
    this.store.writeBlob(record.id, next, bytes);
    const updated: FileRecord = {
      ...record,
      name: opts.name ? sanitizeFileName(opts.name) : record.name,
      size: bytes.length,
      modifiedAt: Date.now(),
      revision: next,
      contentHash: sha256(bytes),
    };
    updated.extension = extensionOf(updated.name);
    updated.mimeType = mimeForExtension(updated.extension);
    updated.kind = kindForExtension(updated.extension);
    this.store.upsert(updated);
    this.store.save();
    return this.#toLibraryFile(updated);
  }

  renameFile(fileId: string, name: string): LibraryFile {
    const record = this.#record(fileId);
    const next = sanitizeFileName(name);
    const ext = extensionOf(next);
    const updated: FileRecord = {
      ...record,
      name: next,
      extension: ext,
      mimeType: mimeForExtension(ext),
      kind: kindForExtension(ext),
      modifiedAt: Date.now(),
    };
    this.store.upsert(updated);
    this.store.save();
    return this.#toLibraryFile(updated);
  }

  /** 软删除 (回收站; 内容 blob 保留, 可恢复) */
  deleteFile(fileId: string): void {
    const record = this.#record(fileId);
    if (record.deletedAt) return;
    this.store.upsert({ ...record, deletedAt: Date.now() } as LibraryFile);
    this.store.save();
  }

  restoreFile(fileId: string): LibraryFile {
    const record = this.#record(fileId, { allowDeleted: true });
    if (!record.deletedAt) return this.#toLibraryFile(record);
    const { deletedAt: _drop, ...rest } = record;
    this.store.upsert({ ...rest, name: uniqueName(this.#liveNames(), record.name) });
    this.store.save();
    return this.getFile(fileId);
  }

  setPinned(fileId: string, pinned: boolean): LibraryFile {
    const record = this.#record(fileId);
    this.store.upsert({ ...record, pinned });
    this.store.save();
    return this.getFile(fileId);
  }

  markOpened(fileId: string): void {
    const record = this.#record(fileId);
    this.store.upsert({ ...record, lastOpenedAt: Date.now() });
    this.store.save();
  }

  searchFiles(query: string): LibraryFile[] {
    return this.listFiles({ query });
  }

  // ---- 内部 ----

  #liveNames(): string[] {
    return this.store
      .all()
      .filter((f) => !f.deletedAt)
      .map((f) => f.name);
  }

  #record(fileId: string, opts: { allowDeleted?: boolean } = {}): FileRecord {
    const id = assertFileId(fileId);
    const record = this.store.get(id);
    if (!record) throw new LibraryError("NOT_FOUND", "文件不存在");
    if (record.deletedAt && !opts.allowDeleted) throw new LibraryError("NOT_FOUND", "文件已在回收站");
    return record;
  }

  #assertSize(bytes: Buffer, action: string): void {
    if (bytes.length > this.maxBytes) {
      throw new LibraryError(
        "SIZE_LIMIT",
        `${action}失败: 内容 ${Math.round(bytes.length / 1024 / 1024)}MB 超过上限 ${Math.round(this.maxBytes / 1024 / 1024)}MB`,
      );
    }
  }

  #matchesContent(record: FileRecord, query: string): boolean {
    if (!isTextIndexable(record)) return false;
    if (record.size > this.maxIndexBytes) return false;
    try {
      const text = bytesToIndexText(this.store.readBlob(record.id, record.revision), this.maxIndexBytes);
      return !!text && contentSnippet(text, query) !== null;
    } catch {
      return false;
    }
  }

  #toLibraryFile(record: FileRecord): LibraryFile {
    return { ...record };
  }
}
