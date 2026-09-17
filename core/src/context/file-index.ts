import path from "node:path";
import type { SessionMessage } from "@ki/shared";

/**
 * 文件索引 (借鉴 pi 的跨压缩文件追踪): 程序化提取会话中 read/modified 的文件,
 * 跨多次归档累积, 保证"这个会话碰过哪些文件"在多轮压缩后不丢失。
 */

export interface FileIndex {
  read: string[];
  modified: string[];
}

export const EMPTY_FILE_INDEX: FileIndex = { read: [], modified: [] };

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const MAX_PER_LIST = 200;

/** workspace 相对路径化 (工作区外保留绝对路径, 便于模型理解) */
export function toRelPath(p: string, workspace: string): string {
  const abs = path.isAbsolute(p) ? p : path.resolve(workspace, p);
  const rel = path.relative(path.resolve(workspace), abs);
  const out = rel.startsWith("..") ? abs : rel;
  return out.replace(/\\/g, "/") || ".";
}

/** 从一组消息中提取文件操作 (仅供归档时调用; 驱逐会保留工具参数, 不影响提取) */
export function extractFileOps(messages: SessionMessage[], workspace: string): FileIndex {
  const read = new Set<string>();
  const modified = new Set<string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const tc of m.toolCalls) {
      const p = (tc.params ?? {}) as Record<string, unknown>;
      const raw = typeof p.path === "string" ? p.path : undefined;
      if (!raw) continue;
      if (WRITE_TOOLS.has(tc.tool)) modified.add(toRelPath(raw, workspace));
      else if (READ_TOOLS.has(tc.tool)) read.add(toRelPath(raw, workspace));
    }
  }
  return { read: [...read], modified: [...modified] };
}

/** 合并累积 (modified 优先保留, 每列表上限截断为最近的) */
export function mergeFileIndex(base: FileIndex, add: FileIndex): FileIndex {
  const modified = [...new Set([...base.modified, ...add.modified])].slice(-MAX_PER_LIST);
  const modifiedSet = new Set(modified);
  const read = [...new Set([...base.read, ...add.read])].filter((f) => !modifiedSet.has(f)).slice(-MAX_PER_LIST);
  return { read, modified };
}

export function isEmptyFileIndex(f: FileIndex | undefined): boolean {
  return !f || (f.read.length === 0 && f.modified.length === 0);
}

/** 归档区呈现文本 */
export function formatFileIndex(f: FileIndex): string {
  const lines: string[] = [];
  if (f.modified.length > 0) lines.push(`已修改: ${f.modified.join(", ")}`);
  if (f.read.length > 0) lines.push(`已读取: ${f.read.join(", ")}`);
  return lines.join("\n");
}
