/**
 * 覆盖率偏差分析: 把"后续复用"按来源拆开 (assistant 文本/thinking vs 编辑参数 vs 工具结果/复读)
 * 用法: node scripts/retention-analysis.mjs <session.jsonl> <report.json>
 */
import fs from "node:fs";

const [, , sessionFile, reportFile] = process.argv;
const raw = fs.readFileSync(sessionFile, "utf8").split("\n").filter((l) => l.trim());
const msgs = [];
const lastAssistant = () => (msgs.length && msgs[msgs.length - 1].role === "assistant" ? msgs[msgs.length - 1] : null);
for (const l of raw) {
  let e;
  try {
    e = JSON.parse(l);
  } catch {
    continue;
  }
  if (e.kind === "user") msgs.push({ role: "user", text: e.text, calls: [] });
  else if (e.kind === "assistant")
    msgs.push({ role: "assistant", text: e.text, thinking: e.thinking ?? "", calls: (e.toolUses ?? []).map((t) => ({ id: t.id, tool: t.tool, params: t.params ?? {} })) });
  else if (e.kind === "tool_result") {
    const a = lastAssistant();
    const c = a?.calls.find((x) => x.id === e.toolUseId);
    if (c) c.result = { content: e.content ?? "" };
  }
}

const norm = (s) => s.replace(/\s+/g, " ").trim();
// 每消息分类语料
const cat = msgs.map((m) => {
  const text = [m.text, m.thinking ?? ""].map(norm).join("\n");
  const editParams = [];
  const otherParams = [];
  const results = [];
  for (const c of m.calls) {
    const p = JSON.stringify(c.params ?? {});
    if (c.tool === "edit" || c.tool === "write") editParams.push(norm(p));
    else otherParams.push(norm(p));
    if (c.result) results.push(norm(c.result.content));
  }
  return { text, edit: editParams.join("\n"), other: otherParams.join("\n"), results: results.join("\n") };
});
const catCorpus = (from, key) => cat.slice(from + 1).map((c) => c[key]).join("\n");

// 对齐报告: 重建 large results (与脚本同规则)
function collectLarge(a, b) {
  const out = [];
  for (let i = a; i < b && i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== "assistant") continue;
    for (const c of m.calls) {
      if (!c.result || c.result.content.length < 2000) continue;
      if (c.result.content.startsWith("[已驱逐]")) continue;
      out.push({ msgIdx: i, call: c, content: c.result.content, lines: c.result.content.split("\n") });
    }
  }
  return out;
}

const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
const MIN = 20;
const agg = {
  total: { reused: new Set().size, retained: 0 },
  byCat: { text: [0, 0], edit: [0, 0], other: [0, 0], results: [0, 0] },
};
// 逐 band 对齐
for (const band of report.bands) {
  const [a, b] = band.band;
  const large = collectLarge(a, b);
  for (const d of band.detail) {
    const r = large[d.i - 1];
    if (!r) continue;
    const kept = new Set();
    for (const [s, e] of d.ranges) for (let k = s; k <= e; k++) kept.add(k);
    for (const [key, corpus] of Object.entries({
      text: catCorpus(r.msgIdx, "text"),
      edit: catCorpus(r.msgIdx, "edit"),
      other: catCorpus(r.msgIdx, "other"),
      results: catCorpus(r.msgIdx, "results"),
    })) {
      for (let i = 0; i < r.lines.length; i++) {
        const t = norm(r.lines[i]);
        if (t.length < MIN) continue;
        if (!corpus.includes(t)) continue;
        agg.byCat[key][0]++;
        if (kept.has(i + 1)) agg.byCat[key][1]++;
      }
    }
  }
}
console.log("复用来源拆分 (>=20 字符行):");
for (const [k, [tot, ret]] of Object.entries(agg.byCat)) {
  console.log(`  ${k.padEnd(8)} 复用 ${tot} 行, 保住 ${ret} (${tot ? ((ret / tot) * 100).toFixed(1) : "-"}%)`);
}

// 下一次复读重叠分析 (read 结果 → 同路径的下一次 read)
console.log("\n下一次复读分析 (read → 同路径下一次 read):");
let nextTot = 0;
let nextOverlap = 0;
let nextCovered = 0;
const report2 = [];
for (const band of report.bands) {
  const [a, b] = band.band;
  const large = collectLarge(a, b);
  for (const d of band.detail) {
    const r = large[d.i - 1];
    if (!r || r.call.tool !== "read") continue;
    const p = String(r.call.params.path ?? "");
    const basename = p.split(/[\\/]/).pop();
    // 找下一次同路径 read
    let next = null;
    outer: for (let i = r.msgIdx + 1; i < msgs.length; i++) {
      for (const c of msgs[i].calls) {
        if (c.tool === "read" && c.result) {
          const p2 = String(c.params.path ?? "");
          if (p2 === p || (basename && p2.split(/[\\/]/).pop() === basename)) {
            next = c;
            break outer;
          }
        }
      }
    }
    if (!next) continue;
    const oldSet = new Set(r.lines.map(norm).filter((t) => t.length >= MIN));
    const kept = new Set();
    for (const [s, e] of d.ranges) for (let k = s; k <= e; k++) kept.add(k);
    const keptLines = new Set([...kept].map((k) => norm(r.lines[k - 1])));
    const nextLines = next.result.content.split("\n").map(norm).filter((t) => t.length >= MIN);
    let overlap = 0;
    let covered = 0;
    for (const t of nextLines) {
      if (oldSet.has(t)) {
        overlap++;
        if (keptLines.has(t)) covered++;
      }
    }
    nextTot += nextLines.length;
    nextOverlap += overlap;
    nextCovered += covered;
    report2.push({ target: basename, msgIdx: r.msgIdx, nextLines: nextLines.length, overlap, covered, ranges: d.ranges.length });
  }
}
for (const x of report2.slice(0, 20)) console.log(`  ${x.target} (msg ${x.msgIdx}): 下次读 ${x.nextLines} 行, 与旧读重叠 ${x.overlap} 行, 留存保住 ${x.covered} 行 [区间 ${x.ranges} 段]`);
console.log(`  Σ 下次读行数 ${nextTot} | 重叠旧读 ${nextOverlap} | 其中被留存保住 ${nextCovered} (${nextOverlap ? ((nextCovered / nextOverlap) * 100).toFixed(1) : "-"}% of 重叠)`);
