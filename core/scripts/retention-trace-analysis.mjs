/**
 * 痕迹信号上界分析: 复用按"压缩前(带内)/压缩后(带外)"拆分;
 * 对比 b25/b50 蒸馏选区的带外覆盖率, 以及"只保留带内已复用行"(痕迹选择器)的带外覆盖率与保留比。
 * 用法: node scripts/retention-trace-analysis.mjs <session.jsonl> <report-b25.json> <report-b50.json>
 */
import fs from "node:fs";

const [, , sessionFile, r25File, r50File] = process.argv;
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
const corpus = (from, to) =>
  msgs
    .slice(from, to)
    .map((m) => [m.text, m.thinking ?? "", ...m.calls.map((c) => JSON.stringify(c.params ?? {}) + (c.result ? c.result.content : ""))].join("\n"))
    .join("\n");

const report = (f) => {
  const r = JSON.parse(fs.readFileSync(f, "utf8"));
  const map = new Map();
  for (const b of r.bands) {
    const [, to] = b.band;
    for (const d of b.detail) map.set(`${b.band[0]}:${d.i}`, { ranges: d.ranges, bandEnd: to });
  }
  return map;
};
const r25 = report(r25File);
const r50 = report(r50File);

function collectLarge(a, b) {
  const out = [];
  for (let i = a; i < b && i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== "assistant") continue;
    for (const c of m.calls) {
      if (!c.result || c.result.content.length < 2000) continue;
      out.push({ msgIdx: i, call: c, lines: c.result.content.split("\n"), content: c.result.content });
    }
  }
  return out;
}

const bands = [[0, 142], [142, 164], [164, 219]];
const agg = {
  future: 0,
  inBand: 0,
  b25: 0,
  b50: 0,
  trace: 0,
  traceKeptChars: 0,
  totalChars: 0,
  b25KeptChars: 0,
  b50KeptChars: 0,
  byCat: { text: [0, 0], edit: [0, 0], results: [0, 0] },
};
// 带外复用按类别拆分 (text=assistant 文本/thinking, edit=edit/write 参数, results=工具结果/复读)
function postCategoryCorpus(from, key) {
  return msgs
    .slice(from)
    .map((m) => {
      if (key === "text") return [m.text, m.thinking ?? ""].join("\n");
      if (key === "edit")
        return m.calls
          .filter((c) => c.tool === "edit" || c.tool === "write")
          .map((c) => JSON.stringify(c.params ?? {}))
          .join("\n");
      return m.calls.map((c) => (c.result ? c.result.content : "")).join("\n");
    })
    .join("\n");
}
for (const [a, b] of bands) {
  const large = collectLarge(a, b);
  for (let i = 0; i < large.length; i++) {
    const r = large[i];
    const inCorpus = corpus(r.msgIdx + 1, b); // 带内(压缩前)复用
    const postCorpus = corpus(b, msgs.length); // 带外(压缩后)复用
    const postCats = {
      text: postCategoryCorpus(b, "text"),
      edit: postCategoryCorpus(b, "edit"),
      results: postCategoryCorpus(b, "results"),
    };
    const d25 = r25.get(`${a}:${i + 1}`);
    const d50 = r50.get(`${a}:${i + 1}`);
    const keptSet = (d) => {
      const s = new Set();
      if (d) for (const [x, y] of d.ranges) for (let k = x; k <= y; k++) s.add(k);
      return s;
    };
    const k25 = keptSet(d25);
    const k50 = keptSet(d50);
    agg.totalChars += r.content.length;
    agg.b25KeptChars += [...k25].reduce((s, k) => s + r.lines[k - 1].length, 0);
    agg.b50KeptChars += [...k50].reduce((s, k) => s + r.lines[k - 1].length, 0);
    for (let li = 0; li < r.lines.length; li++) {
      const t = norm(r.lines[li]);
      if (t.length < 20) continue;
      const isPost = postCorpus.includes(t);
      const isPre = inCorpus.includes(t);
      if (!isPost && !isPre) continue;
      if (isPre) {
        agg.inBand++;
        agg.traceKeptChars += r.lines[li].length;
      }
      if (isPost) {
        agg.future++;
        if (isPre) agg.trace++; // 痕迹选择器能命中
        if (k25.has(li + 1)) agg.b25++;
        if (k50.has(li + 1)) agg.b50++;
      }
      if (isPre) {
        for (const [k, c] of Object.entries(postCats)) {
          if (c.includes(t)) {
            agg.byCat[k][0]++;
            agg.byCat[k][1]++;
          }
        }
      } else {
        for (const [k, c] of Object.entries(postCats)) {
          if (c.includes(t)) agg.byCat[k][0]++;
        }
      }
    }
  }
}
console.log("复用行拆分 (>=20 字符):");
console.log(`  带内(压缩前)复用: ${agg.inBand}`);
console.log(`  带外(压缩后)复用: ${agg.future}`);
console.log(`蒸馏选区对带外复用的覆盖: b25 ${agg.b25}/${agg.future} (${((agg.b25 / agg.future) * 100).toFixed(1)}%), b50 ${agg.b50}/${agg.future} (${((agg.b50 / agg.future) * 100).toFixed(1)}%)`);
console.log(`痕迹选择器(保留带内复用行)对带外复用的覆盖: ${agg.trace}/${agg.future} (${((agg.trace / agg.future) * 100).toFixed(1)}%)`);
console.log(`保留体积: 原 ${agg.totalChars} | b25 ${agg.b25KeptChars} (${((agg.b25KeptChars / agg.totalChars) * 100).toFixed(1)}%) | b50 ${agg.b50KeptChars} (${((agg.b50KeptChars / agg.totalChars) * 100).toFixed(1)}%) | 痕迹选择器 ${agg.traceKeptChars} (${((agg.traceKeptChars / agg.totalChars) * 100).toFixed(1)}%)`);
console.log("\n带外复用按类别 + 痕迹覆盖率:");
for (const [k, [tot, cov]] of Object.entries(agg.byCat)) {
  console.log(`  ${k.padEnd(8)} 带外复用 ${tot} 行, 痕迹命中 ${cov} (${tot ? ((cov / tot) * 100).toFixed(1) : "-"}%)`);
}
