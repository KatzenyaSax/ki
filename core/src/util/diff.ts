import path from "node:path";
import { structuredPatch, type StructuredPatch } from "diff";
import type { FileChange } from "@ki/shared";

/**
 * 文件变更元数据 (diff 元数据) — 只给 UI 用, 不进模型上下文。
 *
 * 统计的是「本次 edit/write 直接造成的改动」: 行级 added/removed + 可选 unified diff。
 * bash 等命令的副作用不在其中 (需要另做 git diff 之类的整体视图)。
 */

/** 超过这个行数就不算 diff, 避免在超大文件上做 O(N*D) 的行级对齐 */
const MAX_SOURCE_LINES = 20_000;
/** 超过这个字节数不读旧内容 (write 不会为了 diff 把大文件读进内存) */
export const MAX_DIFF_SOURCE_BYTES = 2_000_000;
/** 返回给前端的 diff 行数/字符上限 (统计数字仍然完整) */
const MAX_DIFF_LINES = 500;
const MAX_DIFF_CHARS = 60_000;

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length;
}

/** 工作区内 → 相对路径; 工作区外保留绝对路径; 统一 / 分隔符 (UI 友好) */
export function toChangePath(absPath: string, cwd: string): string {
  const abs = path.resolve(absPath);
  const base = path.resolve(cwd);
  const rel = path.relative(base, abs);
  const out = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : abs;
  return out.replace(/\\/g, "/");
}

/**
 * 计算一次文件修改的元数据。
 * 返回 undefined 表示「无法可靠计算」(超大文件/无变化) — UI 应隐藏, 而不是显示 0。
 */
export function computeFileChange(opts: {
  cwd: string;
  path: string;
  before: string;
  after: string;
  created?: boolean;
}): FileChange | undefined {
  if (countLines(opts.before) > MAX_SOURCE_LINES || countLines(opts.after) > MAX_SOURCE_LINES) {
    return undefined;
  }
  if (opts.before.length > MAX_DIFF_SOURCE_BYTES || opts.after.length > MAX_DIFF_SOURCE_BYTES) {
    return undefined;
  }

  let patch: StructuredPatch | undefined;
  try {
    // 前两个参数只用于 patch header, 这里不使用; hunk 里已经包含上下文行
    // maxEditLength: 大改动/完全不相关的文件直接放弃 (返回 undefined), 不阻塞内核事件循环
    patch = structuredPatch(opts.path, opts.path, opts.before, opts.after, "", "", {
      context: 3,
      maxEditLength: 2000,
    });
  } catch {
    return undefined;
  }
  if (!patch) return undefined;
  const hunks = patch.hunks;
  if (hunks.length === 0) return undefined;

  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    for (const line of h.lines) {
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
    }
  }
  if (added === 0 && removed === 0) return undefined;

  // diff 文本单独截断: 统计数字不受影响
  let diff = "";
  let diffLineCount = 0;
  let diffTruncated = false;
  outer: for (const h of hunks) {
    const header = `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`;
    for (const line of [header, ...h.lines]) {
      const nextLength = diff.length + (diff ? 1 : 0) + line.length;
      if (diffLineCount >= MAX_DIFF_LINES || nextLength > MAX_DIFF_CHARS) {
        diffTruncated = true;
        break outer;
      }
      diff += (diff ? "\n" : "") + line;
      diffLineCount++;
    }
  }

  return {
    path: toChangePath(opts.path, opts.cwd),
    added,
    removed,
    ...(opts.created ? { created: true } : {}),
    ...(diff ? { diff } : {}),
    ...(diffTruncated ? { diffTruncated: true } : {}),
  };
}
