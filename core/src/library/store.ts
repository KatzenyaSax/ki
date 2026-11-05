import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { LibraryFile } from "@ki/shared";
import { assertFileId, assertRevision, isContained } from "./path.js";
import { LibraryError, type FileRecord, type LibraryMetadataFile } from "./types.js";

/**
 * 文件库存储层: 元数据持久化 + 不可变内容 blob。
 *
 * 布局 (与 Electron 主进程的 ki-library:// 协议共享, 且是稳定契约):
 *   <root>/objects/<fileId>/<revision>.blob
 *   <root>/metadata/files.json  (+ files.json.bak = 上一次成功写入)
 *   <root>/trash/               (软删除记录保留区; 内容仍在 objects/)
 *
 * 可靠性: 元数据 temp → fsync → rename; 内容同理 (先写 tmp, 校验后 rename)。
 * 修复: 元数据损坏时回退 .bak; 仍失败则从 objects 目录重建 (不静默删除用户内容)。
 */

const META_FILE = "files.json";

/** 原子写: 同目录临时文件 → fsync → rename (避免写一半损坏索引) */
export function writeFileAtomic(file: string, data: string | Buffer): void {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, data as never);
    try {
      fs.fsyncSync(fd);
    } catch {
      // 部分文件系统不支持 fsync; 忽略 (rename 仍保证不出现半文件)
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function parseMetadata(raw: string): LibraryMetadataFile | null {
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as LibraryMetadataFile;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.files)) return null;
    const files: FileRecord[] = [];
    for (const f of parsed.files) {
      if (!f || typeof f !== "object") continue;
      if (typeof f.id !== "string" || !/^[0-9a-f-]{36}$/i.test(f.id)) continue;
      if (typeof f.name !== "string" || typeof f.revision !== "number" || f.revision < 1) continue;
      files.push(f as FileRecord);
    }
    return { version: 1, files };
  } catch {
    return null;
  }
}

export class LibraryStore {
  readonly root: string;
  readonly objectsDir: string;
  readonly metadataDir: string;
  readonly trashDir: string;
  private readonly metaFile: string;
  private readonly metaBackup: string;
  private records = new Map<string, FileRecord>();

  constructor(
    root: string,
    private readonly log: (line: string) => void = () => {},
  ) {
    this.root = path.resolve(root);
    this.objectsDir = path.join(this.root, "objects");
    this.metadataDir = path.join(this.root, "metadata");
    this.trashDir = path.join(this.root, "trash");
    this.metaFile = path.join(this.metadataDir, META_FILE);
    this.metaBackup = `${this.metaFile}.bak`;
  }

  /** 打开 (创建目录 + 载入/修复元数据) */
  open(): void {
    fs.mkdirSync(this.objectsDir, { recursive: true });
    fs.mkdirSync(this.metadataDir, { recursive: true });
    fs.mkdirSync(this.trashDir, { recursive: true });
    this.#load();
    this.#repair();
  }

  #load(): void {
    this.records.clear();
    if (fs.existsSync(this.metaFile)) {
      const raw = fs.readFileSync(this.metaFile, "utf8");
      const meta = parseMetadata(raw);
      if (meta) {
        for (const f of meta.files) this.records.set(f.id.toLowerCase(), f);
        return;
      }
      this.log(`library: 元数据损坏, 尝试回滚备份 ${META_FILE}.bak`);
    }
    if (fs.existsSync(this.metaBackup)) {
      const meta = parseMetadata(fs.readFileSync(this.metaBackup, "utf8"));
      if (meta) {
        for (const f of meta.files) this.records.set(f.id.toLowerCase(), f);
        this.save();
        this.log("library: 已从备份恢复元数据");
        return;
      }
    }
    // 完全不可读 → 由 objects/ 重建 (内容不丢)
    if (fs.existsSync(this.metaFile)) {
      try {
        fs.renameSync(this.metaFile, `${this.metaFile}.corrupt-${Date.now()}`);
      } catch {
        /* ignore */
      }
    }
    this.log("library: 元数据不可读, 将从对象目录重建索引");
  }

  /** 启动检查: revision 指针修复 + 孤儿对象回收 + 无内容记录移入回收站 */
  #repair(): void {
    let changed = false;
    // 1) 记录 → 磁盘
    for (const record of [...this.records.values()]) {
      const revisions = this.listRevisions(record.id);
      if (revisions.length === 0) {
        if (!record.deletedAt) {
          record.deletedAt = Date.now();
          changed = true;
          this.log(`library: ${record.name} 的内容缺失, 已移入回收站 (记录保留)`);
        }
        continue;
      }
      const max = revisions[revisions.length - 1]!;
      if (record.revision > max || !revisions.includes(record.revision)) {
        record.revision = max;
        record.size = this.#blobSize(record.id, max);
        record.contentHash = this.#blobHash(record.id, max);
        changed = true;
      }
    }
    // 2) 磁盘 → 记录 (孤儿对象: 保留并标记为恢复项, 不删除)
    if (fs.existsSync(this.objectsDir)) {
      for (const entry of fs.readdirSync(this.objectsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const id = entry.name.toLowerCase();
        if (!/^[0-9a-f-]{36}$/.test(id)) continue;
        if (this.records.has(id)) continue;
        const revisions = this.listRevisions(id);
        if (revisions.length === 0) continue;
        const rev = revisions[revisions.length - 1]!;
        const now = Date.now();
        const record: FileRecord = {
          id,
          name: `恢复的文件-${id.slice(0, 8)}.bin`,
          extension: ".bin",
          mimeType: "application/octet-stream",
          kind: "other",
          size: this.#blobSize(id, rev),
          createdAt: now,
          modifiedAt: now,
          lastOpenedAt: 0,
          revision: rev,
          contentHash: this.#blobHash(id, rev),
        };
        this.records.set(id, record);
        changed = true;
        this.log(`library: 发现孤儿对象 ${id}, 已重建记录`);
      }
    }
    if (changed) this.save();
  }

  save(): void {
    const meta: LibraryMetadataFile = { version: 1, files: [...this.records.values()] };
    const payload = JSON.stringify(meta, null, 2);
    // 备份上一次成功写入 (损坏时的回退点)
    if (fs.existsSync(this.metaFile)) {
      try {
        fs.copyFileSync(this.metaFile, this.metaBackup);
      } catch {
        /* 备份失败不阻断主写入 */
      }
    }
    writeFileAtomic(this.metaFile, payload);
  }

  get(id: string): FileRecord | undefined {
    return this.records.get(id.toLowerCase());
  }

  all(): FileRecord[] {
    return [...this.records.values()];
  }

  upsert(record: LibraryFile): void {
    this.records.set(record.id.toLowerCase(), { ...record } as FileRecord);
  }

  deleteRecord(id: string): void {
    this.records.delete(id.toLowerCase());
  }

  blobPath(fileId: string, revision: number): string {
    const id = assertFileId(fileId);
    const rev = assertRevision(revision);
    const target = path.join(this.objectsDir, id, `${rev}.blob`);
    if (!isContained(this.root, target)) {
      throw new LibraryError("INVALID_ID", "内部路径越界");
    }
    return target;
  }

  listRevisions(fileId: string): number[] {
    const id = assertFileId(fileId);
    const dir = path.join(this.objectsDir, id);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .map((f) => /^(\d+)\.blob$/.exec(f)?.[1])
      .filter((s): s is string => s !== undefined)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isInteger(n) && n >= 1)
      .sort((a, b) => a - b);
  }

  /** 写入不可变 revision blob (先 tmp → fsync → rename; 已存在则拒绝覆盖) */
  writeBlob(fileId: string, revision: number, bytes: Buffer): void {
    const target = this.blobPath(fileId, revision);
    if (fs.existsSync(target)) {
      throw new LibraryError("REVISION_CONFLICT", `revision ${revision} 已存在, 不允许原地覆盖`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFileAtomic(target, bytes);
  }

  readBlob(fileId: string, revision: number): Buffer {
    const target = this.blobPath(fileId, revision);
    if (!fs.existsSync(target)) {
      throw new LibraryError("NOT_FOUND", `文件版本不存在 (revision ${revision})`);
    }
    return fs.readFileSync(target);
  }

  blobExists(fileId: string, revision: number): boolean {
    try {
      return fs.existsSync(this.blobPath(fileId, revision));
    } catch {
      return false;
    }
  }

  #blobSize(fileId: string, revision: number): number {
    try {
      return fs.statSync(this.blobPath(fileId, revision)).size;
    } catch {
      return 0;
    }
  }

  #blobHash(fileId: string, revision: number): string | undefined {
    try {
      return crypto.createHash("sha256").update(fs.readFileSync(this.blobPath(fileId, revision))).digest("hex");
    } catch {
      return undefined;
    }
  }
}
