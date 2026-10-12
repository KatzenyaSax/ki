/**
 * 留存蒸馏离线闸门 (R7-1 Q7 第一段; 设计: docs/design/agent-loop.md R7-1)
 *
 * 对真实会话回放: 重建 messages → 推导压缩带 → 抽取带内大工具结果 (≥2k 字符)
 * → 真实调用留存蒸馏 (内部行号 + 批量) → 解析留存区间
 * → 计算: 留存覆盖率 (后续真实复用的行是否被保住) / 压缩率 / 调用成本
 *
 * 用法: npx tsx scripts/retention-gate.ts [session.jsonl] [--dry] [--band=N]
 * 输出: 终端报告 + retention-gate-report.json (仓库根)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";

// ---------- 类型 ----------
interface ToolCall {
  id: string;
  tool: string;
  params: Record<string, unknown>;
  result?: { content: string; isError?: boolean };
}
interface Msg {
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  calls: ToolCall[];
}
interface LargeResult {
  msgIdx: number;
  call: ToolCall;
  lines: string[];
  content: string;
}
interface Ranges {
  ranges: [number, number][];
  note: string;
  raw?: string;
}

// ---------- 常量 (与设计一致) ----------
const MIN_RESULT_CHARS = 2000; // 大结果门槛
const NEIGHBORHOOD = 3; // ±行邻域
const GAP_MERGE = 2 * NEIGHBORHOOD; // 间隔 ≤ 6 行合并 (邻域相接)
const CHUNK_CHARS = 100_000; // 单次蒸馏调用的结果内容预算
const CONTEXT_CHARS = 2000; // 会话背景 (到该带为止的用户消息) 上限
const REUSE_MIN_LEN = 20; // 复用判定的规范化行长度门槛
const MAX_TOKENS = 16384;

const SESSION_DEFAULT =
  "C:/Users/a1829/.ki/sessions/f5a52e18/13ece74d-7f80-4665-9810-ff509e92742f.jsonl";

const systemFor = (budget: number): string => `你是 ki 的留存蒸馏器。上下文压缩时，一批旧工具结果的正文将被替换为"留存视图"。你的任务：为每个结果选出**信息价值最高的行区间**，总保留量必须受预算约束。

硬性预算（每个结果）：保留行数 ≤ ⌈该结果总行数 × ${Math.round(budget * 100)}%⌉。

判定原则（按优先级）：
1. 正在被修改/调试/验证的目标代码或数据（含报错、决定性结论）；
2. 使片段不自相矛盾的结构锚点（函数签名、关键分支、闭合括号）；
3. 其余一律丢弃：重复内容、无关日志、样板文本、大段未被引用的正文、导入语句、被截断的尾巴、无信息量的列表。

重要经济学：被丢弃的行会在留存视图中显式标注"省略行号 + 重新获取方式"，后续需要时可精确重读，代价很低；而错误的保留（噪声）会长期占用上下文，代价很高。因此：**宁可少留，不可多留**。

其他规则：
- 若某结果与同批中另一个结果内容重复，ranges 返回 []；
- 行号从 1 开始，区间 [起, 止]（含两端），升序、不重叠；
- 每个结果最多返回 6 个区间；相邻行必须合并为连续区间，不要逐行挑拣；
- 每个结果给一句 ≤30 字的中文 note；
- 只输出 JSON，不要任何解释文字。

输出格式：
{"results":[{"i":1,"ranges":[[120,168]],"note":"压缩管线入口"}]}`;

// ---------- 工具函数 ----------
const loadSettings = (): { apiKey: string; baseUrl: string; model: string } => {
  const raw = fs
    .readFileSync(path.join(os.homedir(), ".ki", "settings.json"), "utf8")
    .replace(/^\uFEFF/, "");
  const cfg = JSON.parse(raw);
  const p = cfg.providers.find((x: { id: string }) => x.id === cfg.activeProviderId) ?? cfg.providers[0];
  return { apiKey: p.apiKey, baseUrl: p.baseUrl, model: p.model };
};

/** 与 Session.#apply 相同: JSONL 条目 → 语义消息数组 */
function reconstruct(file: string): { msgs: Msg[]; viewStates: { evictBefore: number }[]; entries: number } {
  const raw = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  const es: Record<string, unknown>[] = [];
  for (const l of raw) {
    try {
      es.push(JSON.parse(l));
    } catch {
      // 跳过损坏行
    }
  }
  const msgs: Msg[] = [];
  const viewStates: { evictBefore: number }[] = [];
  const lastAssistant = (): Msg | null => (msgs.length && msgs[msgs.length - 1]!.role === "assistant" ? msgs[msgs.length - 1]! : null);
  for (const e of es) {
    const kind = e.kind as string;
    if (kind === "user") {
      msgs.push({ role: "user", text: String(e.text ?? ""), calls: [] });
    } else if (kind === "assistant") {
      const uses = (e.toolUses ?? []) as { id: string; tool: string; params: Record<string, unknown> }[];
      msgs.push({
        role: "assistant",
        text: String(e.text ?? ""),
        thinking: String(e.thinking ?? ""),
        calls: uses.map((u) => ({ id: u.id, tool: u.tool, params: u.params ?? {} })),
      });
    } else if (kind === "tool_result") {
      const a = lastAssistant();
      const c = a?.calls.find((x) => x.id === e.toolUseId);
      if (c) c.result = { content: String(e.content ?? ""), isError: !!e.isError };
    } else if (kind === "view_state") {
      viewStates.push({ evictBefore: Number(e.evictBefore ?? 0) });
    }
  }
  return { msgs, viewStates, entries: es.length };
}

/** 压缩带: evictBefore 每次推进 = 一个新驱逐带 (与 #maybeCompact 阶段1 对齐) */
function deriveBands(viewStates: { evictBefore: number }[], total: number): [number, number][] {
  const bands: [number, number][] = [];
  let prev = 0;
  for (const v of viewStates) {
    if (v.evictBefore > prev) {
      bands.push([prev, Math.min(v.evictBefore, total)]);
      prev = v.evictBefore;
    }
  }
  return bands;
}

function targetOf(call: ToolCall): string {
  const p = call.params as Record<string, unknown>;
  const t = String(p.path ?? p.command ?? p.pattern ?? p.name ?? p.url ?? "");
  return t.replace(/\s+/g, " ").slice(0, 80);
}

function collectLarge(msgs: Msg[], from: number, to: number): LargeResult[] {
  const out: LargeResult[] = [];
  for (let i = from; i < to && i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.role !== "assistant") continue;
    for (const c of m.calls) {
      if (!c.result) continue;
      const content = c.result.content;
      if (content.length < MIN_RESULT_CHARS) continue;
      if (content.startsWith("[已驱逐]")) continue;
      out.push({ msgIdx: i, call: c, lines: content.split("\n"), content });
    }
  }
  return out;
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

/** 带内使用痕迹: 该结果的行在压缩前（带内后续消息）是否曾被引用/复读/编辑命中 */
function traceHintsOf(r: LargeResult, msgs: Msg[], bandEnd: number): string {
  const corpus = msgs
    .slice(r.msgIdx + 1, bandEnd)
    .map((m) => [m.text, m.thinking ?? "", ...m.calls.map((c) => JSON.stringify(c.params ?? {}) + (c.result ? c.result.content : ""))].join("\n"))
    .join("\n")
    .replace(/\s+/g, " ");
  const hits: number[] = [];
  for (let i = 0; i < r.lines.length && hits.length < 24; i++) {
    const t = norm(r.lines[i]!);
    if (t.length >= 20 && corpus.includes(t)) hits.push(i + 1);
  }
  return hits.length ? `[已用痕迹] 行 ${hits.join(",")} 曾在本轮后续被引用` : "";
}

/** 带行号的结果块 (内部坐标) */
function numberedBlock(idx: number, r: LargeResult, hint = ""): string {
  const head = `[结果 ${idx}] tool=${r.call.tool} target=${targetOf(r.call)} (共 ${r.lines.length} 行, ${r.content.length} 字符)`;
  const body = r.lines.map((l, i) => `${i + 1}→ ${l}`).join("\n");
  return `${head}${hint ? `\n${hint}` : ""}\n${body}`;
}

/** 会话背景: 到该带为止的用户消息 (取尾部, 截断) */
function contextOf(msgs: Msg[], bandEnd: number): string {
  const users = msgs
    .slice(0, bandEnd)
    .filter((m) => m.role === "user")
    .map((m) => m.text.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  let s = users.join(" | ");
  if (s.length > CONTEXT_CHARS) s = "…" + s.slice(-CONTEXT_CHARS);
  return s;
}

/** 解析模型输出为区间 (容错: 去围栏, 抓首尾大括号) */
function parseRanges(text: string, lineCount: number): { results: Map<number, Ranges>; parseOk: boolean; invalid: number } {
  const out = new Map<number, Ranges>();
  let parseOk = false;
  let invalid = 0;
  let body = text.trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) body = fence[1]!.trim();
  const first = body.indexOf("{");
  const last = body.lastIndexOf("}");
  if (first < 0 || last <= first) return { results: out, parseOk, invalid };
  let obj: { results?: { i?: number; ranges?: unknown; note?: unknown }[] };
  try {
    obj = JSON.parse(body.slice(first, last + 1));
  } catch {
    return { results: out, parseOk, invalid };
  }
  if (!Array.isArray(obj.results)) return { results: out, parseOk, invalid };
  parseOk = true;
  for (const item of obj.results) {
    const i = Number(item.i);
    if (!Number.isFinite(i)) continue;
    const rs: [number, number][] = [];
    if (Array.isArray(item.ranges)) {
      for (const pair of item.ranges) {
        if (!Array.isArray(pair) || pair.length !== 2) {
          invalid++;
          continue;
        }
        let s = Number(pair[0]);
        let e = Number(pair[1]);
        if (!Number.isFinite(s) || !Number.isFinite(e)) {
          invalid++;
          continue;
        }
        if (s > e) [s, e] = [e, s];
        s = Math.max(1, Math.round(s));
        e = lineCount > 0 ? Math.min(lineCount, Math.round(e)) : Math.round(e);
        if (lineCount > 0 && (s > lineCount || e < 1)) {
          invalid++;
          continue;
        }
        rs.push([s, e]);
      }
    }
    out.set(i, { ranges: rs, note: String(item.note ?? "").slice(0, 60), raw: JSON.stringify(item.ranges) });
  }
  return { results: out, parseOk, invalid };
}

/** 邻域扩展 + 合并小间隔 + 排序 */
function normalizeRanges(ranges: [number, number][], lineCount: number): [number, number][] {
  const expanded = ranges
    .map(([s, e]) => [Math.max(1, s - NEIGHBORHOOD), Math.min(lineCount, e + NEIGHBORHOOD)] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of expanded) {
    const last = merged[merged.length - 1];
    if (last && s - last[1] - 1 <= GAP_MERGE) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

/** 留存视图渲染 (与设计一致: 头 + 行号 + 缺口标注) */
function renderView(r: LargeResult, ranges: [number, number][]): string {
  const n = r.lines.length;
  const out: string[] = [`[留存视图: ${r.call.tool} ${targetOf(r.call)}, 原 ${n} 行]`];
  let cursor = 1;
  for (const [s, e] of ranges) {
    if (s > cursor) {
      const gap = s - cursor;
      const hint = r.call.tool === "read" ? `需要时 read offset=${cursor} limit=${gap}` : "需要时可重新获取";
      out.push(`[省略 行 ${cursor}-${s - 1} (${gap} 行) — ${hint}]`);
    }
    for (let i = s; i <= e; i++) out.push(`${i}→ ${r.lines[i - 1]}`);
    cursor = e + 1;
  }
  if (cursor <= n) {
    const gap = n - cursor + 1;
    const hint = r.call.tool === "read" ? `需要时 read offset=${cursor} limit=${gap}` : "需要时可重新获取";
    out.push(`[省略 行 ${cursor}-${n} (${gap} 行) — ${hint}]`);
  }
  return out.join("\n");
}

/** 后续语料 (该结果之后的所有文本) + 复用行统计 */
function buildLaterChunks(msgs: Msg[]): string[] {
  return msgs.map((m) => {
    const parts = [m.text, m.thinking ?? ""];
    for (const c of m.calls) {
      parts.push(JSON.stringify(c.params ?? {}));
      if (c.result) parts.push(c.result.content);
    }
    return norm(parts.join("\n"));
  });
}

function reusedLinesOf(r: LargeResult, chunks: string[], afterIdx: number, minLen: number): Set<number> {
  const corpus = chunks.slice(afterIdx + 1).join("\n");
  const reused = new Set<number>();
  for (let i = 0; i < r.lines.length; i++) {
    const t = norm(r.lines[i]!);
    if (t.length < minLen) continue;
    if (corpus.includes(t)) reused.add(i + 1);
  }
  return reused;
}

// ---------- 蒸馏调用 ----------
let budgetTag = "b0";
let rawSeq = 1;

async function distillOnce(
  client: Anthropic,
  model: string,
  system: string,
  context: string,
  chunk: { idx: number; r: LargeResult; hint: string }[],
): Promise<{ text: string; usage: { in: number; out: number; cacheRead: number }; ms: number }> {
  const user = [
    `[会话背景] ${context || "(无)"}`,
    "",
    ...chunk.map(({ idx, r, hint }) => numberedBlock(idx, r, hint)),
  ].join("\n\n");
  const t0 = Date.now();
  const resp = await client.messages.create(
    { model, max_tokens: MAX_TOKENS, system, messages: [{ role: "user", content: user }] },
    { timeout: 300_000, maxRetries: 1 },
  );
  const text = resp.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  // 原始输出转储 (调试解析失败/截断)
  try {
    const dir = path.resolve("eval/retention-gate/raw");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${budgetTag}-call${rawSeq++}.txt`),
      `=== stop_reason=${resp.stop_reason} blocks=${resp.content.map((b) => b.type).join(",")} ===\n${text}`,
      "utf8",
    );
  } catch {
    // 转储失败不影响主流程
  }
  const u = resp.usage;
  return {
    text,
    usage: {
      in: u.input_tokens ?? 0,
      out: u.output_tokens ?? 0,
      cacheRead: (u as { cache_read_input_tokens?: number }).cache_read_input_tokens ?? 0,
    },
    ms: Date.now() - t0,
  };
}

// ---------- 主流程 ----------
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry");
  const bandFilter = args.find((a) => a.startsWith("--band="));
  const budget = Number(args.find((a) => a.startsWith("--budget="))?.split("=")[1] ?? "0.25");
  const hintsEnabled = args.includes("--hints");
  budgetTag = `b${Math.round(budget * 100)}${hintsEnabled ? "h" : ""}`;
  rawSeq = 1;
  const file = args.find((a) => !a.startsWith("--")) ?? SESSION_DEFAULT;

  console.log(`会话: ${file}`);
  const { msgs, viewStates, entries } = reconstruct(file);
  const bands = deriveBands(viewStates, msgs.length);
  console.log(`JSONL 条目 ${entries} | 语义消息 ${msgs.length} | 压缩带 ${bands.length}: ${JSON.stringify(bands)}`);

  const provider = loadSettings();
  console.log(`蒸馏模型: ${provider.model} @ ${provider.baseUrl} (summarizerModel ?? 主模型) | 保留预算 ${Math.round(budget * 100)}%`);

  interface BandReport {
    band: [number, number];
    results: number;
    chars: number;
    keptChars: number;
    renderedChars: number;
    calls: number;
    usage: { in: number; out: number; cacheRead: number };
    ms: number;
    parseOk: boolean;
    invalidRanges: number;
    reuseStats: { total: number; retained: number; total40: number; retained40: number };
    detail: { i: number; msgIdx: number; tool: string; target: string; lines: number; chars: number; ranges: [number, number][]; keptLines: number; note: string; reused: number; reusedRetained: number }[];
  }

  const client = dry ? null : new Anthropic({ apiKey: provider.apiKey, baseURL: provider.baseUrl });
  const chunks = buildLaterChunks(msgs);
  const reports: BandReport[] = [];

  for (let bi = 0; bi < bands.length; bi++) {
    const [from, to] = bands[bi]!;
    if (bandFilter && !bandFilter.endsWith(String(bi))) continue;
    const large = collectLarge(msgs, from, to);
    if (large.length === 0) {
      console.log(`\n=== 带 ${bi} [${from},${to}) — 无大结果, 跳过 ===`);
      continue;
    }
    const chars = large.reduce((s, r) => s + r.content.length, 0);
    const hints = hintsEnabled ? large.map((r) => traceHintsOf(r, msgs, to)) : large.map(() => "");
    const hintCount = hints.filter(Boolean).length;
    console.log(`\n=== 带 ${bi} [${from},${to}) — 大结果 ${large.length} 个 / ${chars} 字符${hintsEnabled ? ` | 痕迹命中 ${hintCount} 个` : ""} ===`);
    if (dry) {
      const ctxLen = contextOf(msgs, to).length;
      const blocks = large.map((r, i) => numberedBlock(i + 1, r, hints[i]).length);
      console.log(`上下文 ${ctxLen} 字符; 编号后块大小: ${blocks.join(", ")}`);
      continue;
    }

    // 分批 (结果内容预算)
    const batches: { idx: number; r: LargeResult; hint: string }[][] = [];
    let cur: { idx: number; r: LargeResult; hint: string }[] = [];
    let curChars = 0;
    for (let i = 0; i < large.length; i++) {
      const r = large[i]!;
      if (cur.length > 0 && curChars + r.content.length > CHUNK_CHARS) {
        batches.push(cur);
        cur = [];
        curChars = 0;
      }
      cur.push({ idx: i + 1, r, hint: hints[i]! });
      curChars += r.content.length;
    }
    if (cur.length) batches.push(cur);

    const context = contextOf(msgs, to);
    const rangesById = new Map<number, Ranges>();
    const usage = { in: 0, out: 0, cacheRead: 0 };
    let ms = 0;
    let parseOk = true;
    let invalidRanges = 0;
    for (const batch of batches) {
      console.log(`  → 蒸馏调用: ${batch.length} 个结果 / ${batch.reduce((s, b) => s + b.r.content.length, 0)} 字符 ...`);
      try {
        const res = await distillOnce(client!, provider.model, systemFor(budget), context, batch);
        usage.in += res.usage.in;
        usage.out += res.usage.out;
        usage.cacheRead += res.usage.cacheRead;
        ms += res.ms;
        const parsed = parseRanges(res.text, 0);
        // lineCount 在 parse 里需要每结果各自校验, 这里按批逐结果修正
        for (const b of batch) {
          const raw = parsed.results.get(b.idx);
          if (!raw) continue;
          const validated: [number, number][] = [];
          for (const [s0, e0] of raw.ranges) {
            if (s0 > b.r.lines.length) {
              invalidRanges++;
              continue;
            }
            validated.push([Math.max(1, s0), Math.min(e0, b.r.lines.length)]);
          }
          rangesById.set(b.idx, { ranges: validated, note: raw.note });
        }
        if (!parsed.parseOk) parseOk = false;
        console.log(`     ← ${res.usage.in} in / ${res.usage.out} out, ${(res.ms / 1000).toFixed(1)}s`);
      } catch (err) {
        parseOk = false;
        console.error(`     调用失败: ${err instanceof Error ? err.message : err}`);
      }
    }

    // 指标
    const detail: BandReport["detail"] = [];
    let keptChars = 0;
    let renderedChars = 0;
    let reuseTotal = 0;
    let reuseRetained = 0;
    let reuseTotal40 = 0;
    let reuseRetained40 = 0;
    for (let i = 0; i < large.length; i++) {
      const r = large[i]!;
      const raw = rangesById.get(i + 1);
      const normalized = normalizeRanges(raw?.ranges ?? [], r.lines.length);
      const view = renderView(r, normalized);
      renderedChars += view.length;
      const kept = new Set<number>();
      for (const [s, e] of normalized) for (let k = s; k <= e; k++) kept.add(k);
      keptChars += [...kept].reduce((s, k) => s + r.lines[k - 1]!.length, 0);
      const reuse20 = reusedLinesOf(r, chunks, r.msgIdx, REUSE_MIN_LEN);
      const reuse40 = reusedLinesOf(r, chunks, r.msgIdx, 40);
      let rr = 0;
      for (const k of reuse20) if (kept.has(k)) rr++;
      let rr40 = 0;
      for (const k of reuse40) if (kept.has(k)) rr40++;
      reuseTotal += reuse20.size;
      reuseRetained += rr;
      reuseTotal40 += reuse40.size;
      reuseRetained40 += rr40;
      detail.push({
        i: i + 1,
        msgIdx: r.msgIdx,
        tool: r.call.tool,
        target: targetOf(r.call),
        lines: r.lines.length,
        chars: r.content.length,
        ranges: normalized,
        keptLines: kept.size,
        note: raw?.note ?? "(无)",
        reused: reuse20.size,
        reusedRetained: rr,
      });
      console.log(
        `  结果 ${i + 1} [${r.call.tool}] ${r.lines.length} 行 → 保留 ${kept.size} 行 / 视图 ${view.length} 字符 (原 ${r.content.length}) | 复用行 ${reuse20.size}→保住 ${rr}`,
      );
    }

    const rep: BandReport = {
      band: [from, to],
      results: large.length,
      chars,
      keptChars,
      renderedChars,
      calls: batches.length,
      usage,
      ms,
      parseOk,
      invalidRanges,
      reuseStats: { total: reuseTotal, retained: reuseRetained, total40: reuseTotal40, retained40: reuseRetained40 },
      detail,
    };
    reports.push(rep);
    const comp = (1 - rep.renderedChars / rep.chars) * 100;
    const cov = rep.reuseStats.total ? (rep.reuseStats.retained / rep.reuseStats.total) * 100 : 100;
    const cov40 = rep.reuseStats.total40 ? (rep.reuseStats.retained40 / rep.reuseStats.total40) * 100 : 100;
    console.log(
      `  Σ 压缩率 ${comp.toFixed(1)}% (视图 ${rep.renderedChars} 字符) | 覆盖率 ${cov.toFixed(1)}% (≥40 字符行 ${cov40.toFixed(1)}%) | ${rep.calls} 次调用 ↑${usage.in} ↓${usage.out} ${(ms / 1000).toFixed(0)}s | 解析 ${parseOk ? "OK" : "失败"} 无效区间 ${invalidRanges}`,
    );
  }

  if (dry) return;

  const total = {
    bands: reports.length,
    results: reports.reduce((s, r) => s + r.results, 0),
    chars: reports.reduce((s, r) => s + r.chars, 0),
    renderedChars: reports.reduce((s, r) => s + r.renderedChars, 0),
    calls: reports.reduce((s, r) => s + r.calls, 0),
    usage: reports.reduce(
      (s, r) => ({ in: s.in + r.usage.in, out: s.out + r.usage.out, cacheRead: s.cacheRead + r.usage.cacheRead }),
      { in: 0, out: 0, cacheRead: 0 },
    ),
    ms: reports.reduce((s, r) => s + r.ms, 0),
    reuseTotal: reports.reduce((s, r) => s + r.reuseStats.total, 0),
    reuseRetained: reports.reduce((s, r) => s + r.reuseStats.retained, 0),
    reuseTotal40: reports.reduce((s, r) => s + r.reuseStats.total40, 0),
    reuseRetained40: reports.reduce((s, r) => s + r.reuseStats.retained40, 0),
  };
  const compression = (1 - total.renderedChars / total.chars) * 100;
  const coverage = total.reuseTotal ? (total.reuseRetained / total.reuseTotal) * 100 : 100;
  const coverage40 = total.reuseTotal40 ? (total.reuseRetained40 / total.reuseTotal40) * 100 : 100;
  console.log(`\n=== 闸门汇总 ===`);
  console.log(`带 ×${total.bands} | 大结果 ${total.results} | 原始 ${total.chars} 字符 → 留存视图 ${total.renderedChars} 字符 (压缩 ${compression.toFixed(1)}%)`);
  console.log(`覆盖率: ${coverage.toFixed(1)}% (≥20 字符行 ${total.reuseRetained}/${total.reuseTotal}) | ≥40 字符行 ${coverage40.toFixed(1)}% (${total.reuseRetained40}/${total.reuseTotal40})`);
  console.log(`成本: ${total.calls} 次调用 ↑${total.usage.in} ↓${total.usage.out} (cacheRead ${total.usage.cacheRead}) | ${(total.ms / 1000).toFixed(0)}s`);

  const report = {
    date: new Date().toISOString(),
    session: file,
    provider: { model: provider.model, baseUrl: provider.baseUrl },
    config: { MIN_RESULT_CHARS, NEIGHBORHOOD, GAP_MERGE, REUSE_MIN_LEN, budget, hintsEnabled },
    gate: {
      compressionPct: Number(compression.toFixed(1)),
      coveragePct: Number(coverage.toFixed(1)),
      coverage40Pct: Number(coverage40.toFixed(1)),
      calls: total.calls,
      tokensIn: total.usage.in,
      tokensOut: total.usage.out,
      parseAllOk: reports.every((r) => r.parseOk),
    },
    total,
    bands: reports,
  };
  const outDir = path.resolve("eval/retention-gate");
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `retention-gate-report-b${Math.round(budget * 100)}${hintsEnabled ? "h" : ""}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 2), "utf8");
  console.log(`报告: ${out}`);
}

void main();
