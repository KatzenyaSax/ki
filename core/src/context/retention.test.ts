import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionMessage } from "@ki/shared";
import {
  capRetained,
  extractRetentionMarks,
  extractTraceRanges,
  formatTarget,
  normalizeRanges,
  renderRetentionView,
  type RetainedMark,
} from "./retention.js";

test("retention: 区间归一 (邻域 + 小间隔合并 + 裁剪)", () => {
  assert.deepEqual(normalizeRanges([[10, 12]], 100), [[7, 15]]);
  assert.deepEqual(normalizeRanges([[10, 12], [16, 20]], 100), [[7, 23]]); // 间隔 3 ≤ 6 → 合并
  assert.deepEqual(normalizeRanges([[10, 12], [30, 32]], 100), [[7, 15], [27, 35]]);
  assert.deepEqual(normalizeRanges([[1, 2]], 100), [[1, 5]]);
  assert.deepEqual(normalizeRanges([[99, 100]], 100), [[96, 100]]);
});

test("retention: 痕迹提取 (逐字命中 + 邻域; 无命中为空; 短行跳过)", () => {
  const needle = "const uniqueNeedleValue = computeSomething(1234);";
  const content = [
    "noise line 0",
    "pad",
    needle,
    ...Array.from({ length: 20 }, (_, i) => `filler line ${i} with some text to keep length`),
  ].join("\n");
  assert.deepEqual(extractTraceRanges(content, "nothing here"), []);
  assert.deepEqual(extractTraceRanges(content, `结论: ${needle} 是关键`), [[1, 6]]); // 行 3 ±3
  // 短行 (<20 字符) 不参与判定
  assert.deepEqual(extractTraceRanges("tiny\nshort", "tiny short"), []);
});

test("retention: 留存视图渲染 (头/行号/缺口/工具化提示/归档标记)", () => {
  const content = Array.from({ length: 20 }, (_, i) => `line-${i + 1} content`).join("\n");
  const view = renderRetentionView({ tool: "read", target: "src/a.ts", content, ranges: [[8, 10]] });
  assert.ok(view.startsWith("[留存视图: read src/a.ts, 原 20 行]"));
  assert.ok(view.includes("8→ line-8 content"));
  assert.ok(view.includes("[省略 行 1-7 (7 行) — 需要时 read offset=1 limit=7]"));
  assert.ok(view.includes("[省略 行 11-20 (10 行) — 需要时 read offset=11 limit=10]"));
  const bashView = renderRetentionView({ tool: "bash", target: "ls", content, ranges: [[8, 10]] });
  assert.ok(bashView.includes("需要时可重新获取"));
  const archived = renderRetentionView({ tool: "read", target: "a.ts", content, ranges: [[8, 10]], archived: true });
  assert.ok(archived.startsWith("[留存片段:"));
});

const filler = (n: number, tag: string): string =>
  Array.from({ length: n }, (_, i) => `${tag} line ${i} with enough text`).join("\n");

test("retention: 标记提取 (命中 → 区间; 未命中/小结果 → 无标记)", () => {
  const needle = "const uniqueNeedleValue = computeSomething(1234);";
  const bigTraced = `${filler(40, "filler")}\n${needle}\n${filler(40, "traced")}`;
  const bigUntraced = filler(80, "untraced");
  const messages: SessionMessage[] = [
    { id: "u1", role: "user", text: "看代码", ts: 0 },
    {
      id: "a1",
      role: "assistant",
      text: "",
      ts: 0,
      toolCalls: [
        { id: "c1", tool: "read", params: { path: "big.ts" }, summary: "读取", status: "done", result: { content: bigTraced } },
        { id: "c2", tool: "read", params: { path: "other.ts" }, summary: "读取", status: "done", result: { content: bigUntraced } },
        { id: "c3", tool: "ls", params: { path: "." }, summary: "列目录", status: "done", result: { content: "small ok" } },
      ],
    },
    { id: "u2", role: "user", text: "继续", ts: 0 },
    { id: "a2", role: "assistant", text: `关键行是 ${needle}`, ts: 0, toolCalls: [] },
  ];
  const marks = extractRetentionMarks(messages, 0, messages.length);
  assert.equal(marks.length, 1);
  assert.equal(marks[0]!.toolUseId, "c1");
  // 行 41 命中, ±3 → 38..44
  assert.deepEqual(marks[0]!.ranges, [[38, 44]]);
});

test("retention: 总量上限 → 丢最旧标记", () => {
  const content = Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(15)}`).join("\n");
  const messages: SessionMessage[] = [
    {
      id: "a1",
      role: "assistant",
      text: "",
      ts: 0,
      toolCalls: [
        { id: "c1", tool: "read", params: { path: "a.ts" }, summary: "读取", status: "done", result: { content } },
        { id: "c2", tool: "read", params: { path: "b.ts" }, summary: "读取", status: "done", result: { content } },
      ],
    },
  ];
  const mk = (id: string, from: number): RetainedMark => ({ toolUseId: id, bandFrom: from, bandTo: from + 1, ranges: [[1, 300]] });
  const capped = capRetained(messages, [mk("c1", 0), mk("c2", 1)], 10_000);
  assert.deepEqual(capped.map((m) => m.toolUseId), ["c2"]);
});

test("retention: 目标摘要与 session.placeholderFor 同口径", () => {
  assert.equal(formatTarget({ path: "src/a.ts" }), "src/a.ts");
  assert.equal(formatTarget({ command: "git status" }), "git status");
  assert.equal(formatTarget({ pattern: "foo", path: "src" }), "src");
  assert.equal(formatTarget(undefined), "");
});
