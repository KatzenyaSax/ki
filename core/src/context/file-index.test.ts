import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionMessage, ToolName } from "@ki/shared";
import { extractFileOps, mergeFileIndex, isEmptyFileIndex, formatFileIndex, toRelPath } from "./file-index.js";

const msg = (tool: ToolName, params: Record<string, unknown>): SessionMessage => ({
  id: `m-${Math.random().toString(36).slice(2, 6)}`,
  role: "assistant",
  text: "",
  ts: 0,
  toolCalls: [{ id: "c1", tool, params, summary: "x", status: "done", result: { content: "ok" } }],
});

test("file-index: 提取 read/modified 分类", () => {
  const ws = "C:/proj";
  const idx = extractFileOps(
    [
      msg("read", { path: "src/a.ts" }),
      msg("grep", { pattern: "foo", path: "src" }),
      msg("write", { path: "out/b.md", content: "x" }),
      msg("edit", { path: "src/c.ts", oldText: "a", newText: "b" }),
      msg("bash", { command: "ls" }), // bash 不提取
      { id: "u1", role: "user", text: "hi", ts: 0 },
    ],
    ws,
  );
  assert.deepEqual(idx.read.sort(), ["src", "src/a.ts"]);
  assert.deepEqual(idx.modified, ["out/b.md", "src/c.ts"]);
});

test("file-index: 绝对路径相对化, 工作区外保留绝对", () => {
  const ws = "C:/proj";
  assert.equal(toRelPath("C:/proj/src/x.ts", ws), "src/x.ts");
  assert.equal(toRelPath("C:/other/y.ts", ws), "C:/other/y.ts");
  assert.equal(toRelPath("./a/b.ts", "C:/proj"), "a/b.ts");
});

test("file-index: 合并去重, modified 优先, 跨压缩累积", () => {
  const base = { read: ["a.ts"], modified: ["b.ts"] };
  const add = { read: ["a.ts", "c.ts", "b.ts"], modified: ["d.ts"] };
  const merged = mergeFileIndex(base, add);
  assert.deepEqual(merged.modified, ["b.ts", "d.ts"]);
  // b.ts 已修改 → 从 read 中剔除; a.ts/c.ts 保留
  assert.deepEqual(merged.read, ["a.ts", "c.ts"]);
  // 累积性: 再合并一次不丢历史
  const again = mergeFileIndex(merged, { read: ["e.ts"], modified: [] });
  assert.deepEqual(again.modified, ["b.ts", "d.ts"]);
  assert.deepEqual(again.read, ["a.ts", "c.ts", "e.ts"]);
});

test("file-index: 空索引与呈现", () => {
  assert.equal(isEmptyFileIndex(undefined), true);
  assert.equal(isEmptyFileIndex({ read: [], modified: [] }), true);
  assert.equal(isEmptyFileIndex({ read: ["a"], modified: [] }), false);
  assert.equal(formatFileIndex({ read: ["a.ts"], modified: ["b.ts"] }), "已修改: b.ts\n已读取: a.ts");
});
