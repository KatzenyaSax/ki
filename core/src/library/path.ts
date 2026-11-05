import path from "node:path";
import os from "node:os";
import { LibraryError } from "./types.js";

/**
 * 文件库内部路径规则 (General 模式):
 * 用户/模型只提供 fileId (UUID) + revision (正整数), 内部路径由这两者推导,
 * 任何外部字符串都不会被拼进磁盘路径 — 这是"不许路径穿越"的第一道闸。
 */

/** UUID v4 严格格式 (小写/大写均可, 统一按小写存储) */
export const FILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertFileId(id: unknown): string {
  if (typeof id !== "string" || !FILE_ID_RE.test(id)) {
    throw new LibraryError("INVALID_ID", `无效的 fileId: ${String(id).slice(0, 80)}`);
  }
  return id.toLowerCase();
}

export function assertRevision(rev: unknown): number {
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 1 || rev > 1_000_000) {
    throw new LibraryError("INVALID_ID", `无效的 revision: ${String(rev)}`);
  }
  return rev;
}

/** 文件库根目录: 显式参数 > KI_LIBRARY_ROOT > $KI_HOME/library > ~/.ki/library */
export function resolveLibraryRoot(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  if (process.env.KI_LIBRARY_ROOT) return path.resolve(process.env.KI_LIBRARY_ROOT);
  const home = process.env.KI_HOME ? path.resolve(process.env.KI_HOME) : path.join(os.homedir(), ".ki");
  return path.join(home, "library");
}

/** 目标必须位于 root 内 (解析后仍被 root 前缀约束) */
export function isContained(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

/** 字符串化路径用于日志 (统一 /; 只在内部 stderr 使用, 不进模型上下文) */
export const toSlashes = (p: string): string => p.replace(/\\/g, "/");
