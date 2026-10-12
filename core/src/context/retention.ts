import type { SessionMessage } from "@ki/shared";

/**
 * 痕迹留存 (R7-1 改版, 见 docs/design/agent-loop.md / docs/adr/0006):
 * 压缩时, 保留"压缩前已被引用/编辑/复读命中"的工具结果行区间 (零 LLM)。
 * 离线闸门 (docs/design/retention-gate.md): 9.4% 体积覆盖 80% 显式引用;
 * LLM 留存蒸馏因判定质量≈随机被否决。
 */

/** 大结果门槛: 低于此字符数的结果不驱逐、带内整块保留 */
export const RETENTION_MIN_RESULT_CHARS = 2000;
/** 留存区间邻域 (±行) */
export const RETENTION_NEIGHBORHOOD = 3;
/** 间隔 ≤ 2×邻域 (6 行) 的区间合并为一段 */
export const RETENTION_GAP_MERGE = 2 * RETENTION_NEIGHBORHOOD;
/** 痕迹命中判定的规范化行最小长度 */
export const TRACE_MIN_LEN = 20;
/** 留存总量上限 (保留内容字符数); 超限丢最旧标记 */
export const RETENTION_MAX_CHARS = 40_000;

/** 留存标记: 一个工具结果的保留行区间 + 所属驱逐带 */
export interface RetainedMark {
  toolUseId: string;
  /** 该标记所属的驱逐带 (消息下标区间 [from, to)), 归档后据此分组呈现 */
  bandFrom: number;
  bandTo: number;
  /** 保留行区间 (原始内容行号, 1 起, 升序不重叠) */
  ranges: [number, number][];
}

/** 规范化: 折叠空白 (与闸门脚本口径一致) */
export const normalizeLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** 邻域扩展 + 间隔合并 + 裁剪到 [1, lineCount] */
export function normalizeRanges(ranges: [number, number][], lineCount: number): [number, number][] {
  const expanded = ranges
    .map(([s, e]) => [Math.max(1, s - RETENTION_NEIGHBORHOOD), Math.min(lineCount, e + RETENTION_NEIGHBORHOOD)] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of expanded) {
    const last = merged[merged.length - 1];
    if (last && s - last[1] - 1 <= RETENTION_GAP_MERGE) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

/** 痕迹搜索面: [from, to) 消息的文本/思考/参数/工具结果 (规范化) */
export function traceCorpus(messages: SessionMessage[], from: number, to: number): string {
  const parts: string[] = [];
  for (let i = from; i < to && i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "user") {
      parts.push(m.text);
      continue;
    }
    parts.push(m.text);
    if (m.thinking) parts.push(m.thinking);
    for (const tc of m.toolCalls) {
      parts.push(JSON.stringify(tc.params ?? {}));
      if (tc.result) parts.push(tc.result.content);
    }
  }
  return parts.join("\n").replace(/\s+/g, " ");
}

/** 从结果内容中提取"被后续带内消息逐字命中"的行 → 区间 (无命中返回 []) */
export function extractTraceRanges(content: string, corpus: string): [number, number][] {
  const lines = content.split("\n");
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = normalizeLine(lines[i]!);
    if (t.length >= TRACE_MIN_LEN && corpus.includes(t)) hits.push(i + 1);
  }
  if (hits.length === 0) return [];
  return normalizeRanges(
    hits.map((h) => [h, h] as [number, number]),
    lines.length,
  );
}

/** 为当前驱逐带 [from, to) 提取留存标记 (只处理大结果; 无痕迹不产出标记) */
export function extractRetentionMarks(messages: SessionMessage[], from: number, to: number): RetainedMark[] {
  const marks: RetainedMark[] = [];
  for (let i = from; i < to && i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    for (const tc of m.toolCalls) {
      if (!tc.result || tc.result.content.length < RETENTION_MIN_RESULT_CHARS) continue;
      const corpus = traceCorpus(messages, i + 1, to);
      const ranges = extractTraceRanges(tc.result.content, corpus);
      if (ranges.length > 0) marks.push({ toolUseId: tc.id, bandFrom: from, bandTo: to, ranges });
    }
  }
  return marks;
}

/** 目标摘要 (与 session.placeholderFor 同口径): params 里最能标识目标的字段 */
export function formatTarget(params: unknown, maxLen = 80): string {
  const p = (params ?? {}) as Record<string, unknown>;
  return String(p.path ?? p.command ?? p.pattern ?? p.name ?? p.url ?? "")
    .replace(/\s+/g, " ")
    .slice(0, maxLen);
}

/** 留存视图渲染: 头声明 + 带行号保留行 + 显式缺口标注 (R7-1 Q5) */
export function renderRetentionView(opts: {
  tool: string;
  target: string;
  content: string;
  ranges: [number, number][];
  /** 归档带片段: 头标记为"留存片段" */
  archived?: boolean;
}): string {
  const lines = opts.content.split("\n");
  const n = lines.length;
  const out: string[] = [`[${opts.archived ? "留存片段" : "留存视图"}: ${opts.tool} ${opts.target}, 原 ${n} 行]`];
  const gapHint = (start: number, count: number): string =>
    opts.tool === "read" ? `需要时 read offset=${start} limit=${count}` : "需要时可重新获取";
  let cursor = 1;
  for (const [s, e] of opts.ranges) {
    if (s > cursor) out.push(`[省略 行 ${cursor}-${s - 1} (${s - cursor} 行) — ${gapHint(cursor, s - cursor)}]`);
    for (let i = s; i <= e; i++) out.push(`${i}→ ${lines[i - 1]}`);
    cursor = e + 1;
  }
  if (cursor <= n) out.push(`[省略 行 ${cursor}-${n} (${n - cursor + 1} 行) — ${gapHint(cursor, n - cursor + 1)}]`);
  return out.join("\n");
}

/** 留存标记覆盖的内容字符数 */
export function retainedKeptChars(messages: SessionMessage[], marks: RetainedMark[]): number {
  let contentById: Map<string, string> | null = null;
  const get = (id: string): string | undefined => {
    if (!contentById) {
      contentById = new Map();
      for (const m of messages) {
        if (m.role !== "assistant") continue;
        for (const tc of m.toolCalls) if (tc.result) contentById.set(tc.id, tc.result.content);
      }
    }
    return contentById.get(id);
  };
  let total = 0;
  for (const mark of marks) {
    const content = get(mark.toolUseId);
    if (!content) continue;
    const lines = content.split("\n");
    for (const [s, e] of mark.ranges) {
      for (let i = s; i <= e; i++) total += (lines[i - 1] ?? "").length;
    }
  }
  return total;
}

/** 总量上限: 超限丢最旧标记 (数组头部) */
export function capRetained(
  messages: SessionMessage[],
  marks: RetainedMark[],
  cap = RETENTION_MAX_CHARS,
): RetainedMark[] {
  const out = [...marks];
  while (out.length > 0 && retainedKeptChars(messages, out) > cap) out.shift();
  return out;
}
