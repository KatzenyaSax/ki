import type { LibraryFile, LibraryFileKind } from "@ki/shared";

/** 文件库磁盘记录 = 用户可见元数据 + 软删除标记 */
export interface FileRecord extends LibraryFile {
  deletedAt?: number;
}

export interface LibraryMetadataFile {
  version: 1;
  files: FileRecord[];
}

export interface LibraryServiceOptions {
  /** 根目录 (默认 ~/.ki/library; 测试用临时目录隔离) */
  root?: string;
  /** 单文件大小上限 (字节, 默认 200MB) */
  maxFileBytes?: number;
  /** 文本内容索引读取上限 (默认 2MB) */
  maxIndexBytes?: number;
  /** 日志出口 (默认 stderr; 不输出用户文件内容) */
  log?: (line: string) => void;
}

export interface CreateFileInput {
  name: string;
  kind?: LibraryFileKind;
  /** 初始内容 (缺省 = 空字节; 文本模板由调用方生成) */
  bytes?: Buffer;
}

export interface WriteRevisionOptions {
  /** 期望的当前 revision (乐观锁; 不一致 → REVISION_CONFLICT) */
  expectedRevision: number;
  /** 用于 UI 的变更摘要 (可选) */
  name?: string;
}

export interface ListFilesOptions {
  sort?: "recent" | "name";
  kind?: LibraryFileKind;
  query?: string;
  includeDeleted?: boolean;
}

export type LibraryErrorCode =
  | "INVALID_ID"
  | "NOT_FOUND"
  | "INVALID_NAME"
  | "INVALID_FILE"
  | "SIZE_LIMIT"
  | "REVISION_CONFLICT"
  | "UNSUPPORTED"
  | "IO";

/** 文件库业务错误: code 供 RPC/工具映射成明确提示 */
export class LibraryError extends Error {
  constructor(
    readonly code: LibraryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LibraryError";
  }
}
