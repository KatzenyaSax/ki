import { structuredPatch } from "diff";
import type { FileChange, LibraryFileKind } from "@ki/shared";

/**
 * General 模式 (文件库) 的变更元数据。
 * 与 util/diff.ts 的差异: 不走工作区路径语义 (文件库没有用户可见路径),
 * 只给 UI 用 fileId/fileName/revision/结构化定位。
 */

const MAX_LINES = 20_000;
const MAX_CHARS = 2_000_000;
const MAX_DIFF_LINES = 400;

export interface GeneralChangeInput {
  fileId: string;
  fileName: string;
  revision: number;
  fileKind: LibraryFileKind;
  before?: string;
  after?: string;
  /** 结构化定位 (可精确定位时提供) */
  location?: FileChange["location"];
  /** 无法做行级 diff 时的兜底统计 */
  fallback?: { added: number; removed: number };
}

function countLines(text: string): number {
  return text === "" ? 0 : text.split("\n").length;
}

export function generalFileChange(input: GeneralChangeInput): FileChange {
  const base: FileChange = {
    // path 保留文件名 (旧 UI 字段), General UI 用 fileId/fileName
    path: input.fileName,
    fileId: input.fileId,
    fileName: input.fileName,
    revision: input.revision,
    fileKind: input.fileKind,
    added: input.fallback?.added ?? 0,
    removed: input.fallback?.removed ?? 0,
    ...(input.location ? { location: input.location } : {}),
  };
  if (input.before === undefined || input.after === undefined) return base;
  if (input.before === input.after) return base;
  if (countLines(input.before) > MAX_LINES || countLines(input.after) > MAX_LINES) return base;
  if (input.before.length > MAX_CHARS || input.after.length > MAX_CHARS) return base;

  let patch;
  try {
    patch = structuredPatch(input.fileName, input.fileName, input.before, input.after, "", "", {
      context: 2,
      maxEditLength: 2000,
    });
  } catch {
    return base;
  }
  if (!patch || patch.hunks.length === 0) return base;

  let added = 0;
  let removed = 0;
  const lines: string[] = [];
  let truncated = false;
  outer: for (const h of patch.hunks) {
    lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const line of h.lines) {
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
      if (lines.length >= MAX_DIFF_LINES) {
        truncated = true;
        break outer;
      }
      lines.push(line);
    }
  }
  return {
    ...base,
    added,
    removed,
    diff: lines.join("\n"),
    ...(truncated ? { diffTruncated: true } : {}),
  };
}
