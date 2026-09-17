/**
 * 压缩真实验证冒烟 (需 ~/.ki/settings.json 有可用 provider; 小窗口真实模型驱动)
 * 覆盖: 渐进压缩触发 (归档+驱逐) / view_state 持久化 / 文件索引结构 / 跨轮继续压缩 / /compact 指令
 * 用法: npm run smoke:compact -w @ki/core
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const KI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".ki", "settings.json"), "utf8").replace(/^\uFEFF/, ""));
const p = cfg.providers.find((x: { id: string }) => x.id === cfg.activeProviderId) ?? cfg.providers[0];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const results: boolean[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  results.push(ok);
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ki-compact-ws-"));
fs.mkdirSync(path.join(ws, "src"), { recursive: true });
// 造两个源文件让模型 read/write (文件索引提取用)
fs.writeFileSync(path.join(ws, "src", "data.ts"), "export const items = [1, 2, 3];\n" + "// filler\n".repeat(200), "utf8");
fs.writeFileSync(path.join(ws, "src", "util.ts"), "export const id = (x) => x;\n" + "// filler\n".repeat(200), "utf8");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ki-compact-home-"));
const child = spawn(
  process.execPath,
  ["--import", "tsx", "src/bin/ki-kernel.ts", "--mode", "rpc", "--workspace", ws, "--api-key", p.apiKey, "--base-url", p.baseUrl, "--model", p.model, "--thinking", "off", "--trusted", "true", "--context-window", "2000"],
  { env: { ...process.env, KI_SESSIONS_DIR: path.join(home, "sessions"), KI_HOME: path.join(home, ".ki") }, stdio: ["pipe", "pipe", "pipe"], cwd: path.join(KI, "core") },
);
let buf = "";
const log: { compactEvents: string[]; done: ((m: unknown) => void) | null; usage: number } = { compactEvents: [], done: null, usage: 0 };
child.stdout!.on("data", (c: Buffer) => {
  buf += c.toString();
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.type === "compaction") {
      log.compactEvents.push(`${m.state}${m.stage ? ":" + m.stage : ""}`);
      if (m.summary) console.log("   [compaction]", m.summary);
    }
    if (m.type === "confirm_request") {
      child.stdin!.write(JSON.stringify({ id: "a", type: "confirm_answer", confirmId: m.confirmId, decision: m.sensitive ? "reject" : "allow" }) + "\n");
    }
    if (m.type === "tool_call") console.log("   →", m.tool, JSON.stringify(m.params).slice(0, 70));
    if (m.type === "agent_done" && log.done) {
      const r = log.done;
      log.done = null;
      r(m);
    }
  }
});
const prompt = (text: string, timeoutMs = 180_000): Promise<unknown> =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("timeout")), timeoutMs);
    log.done = (m) => {
      clearTimeout(t);
      res(m);
    };
    child.stdin!.write(JSON.stringify({ id: "p" + Math.random().toString(36).slice(2, 6), type: "prompt", text }) + "\n");
  });

await sleep(2500);
console.log("--- 轮 1: 读两个文件 (大 filler 撑上下文) ---");
await prompt("请读取 src/data.ts 和 src/util.ts 的完整内容，简单总结它们的导出。");

console.log("--- 轮 2: 改一个文件 + 继续对话, 逼近阈值 ---");
await prompt("请把 src/util.ts 里的 id 函数改名成 makeId（用 edit），然后告诉我改了什么。");

console.log("--- 轮 3: 普通对话, 把旧轮次推进归档区 ---");
await prompt("基于刚完成的改名，给一句话的变更说明。");
console.log("  压缩事件:", log.compactEvents.join(" → "));

console.log("--- 轮 4: /compact 带聚焦指令 ---");
child.stdin!.write(JSON.stringify({ id: "rq-compact", type: "compact", instructions: "重点保留文件改名相关的决策" }) + "\n");
for (let i = 0; i < 60 && !log.compactEvents.some((e) => e.includes("archived") || e.includes("merged")); i++) await sleep(1000);

check("触发渐进式压缩 (归档 + 驱逐均发生过)", log.compactEvents.some((e) => e.includes("archived")) && log.compactEvents.some((e) => e.includes("evicted")), log.compactEvents.join(" → "));

// 查询视图状态 (直接读会话文件)
const sessDir = path.join(home, "sessions");
const dirs = fs.readdirSync(sessDir);
const jsonl = path.join(sessDir, dirs[0]!, fs.readdirSync(path.join(sessDir, dirs[0]!)).find((f) => f.endsWith(".jsonl"))!);
const lines = fs
  .readFileSync(jsonl, "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));
const vs = lines.filter((l) => l.kind === "view_state").at(-1);
check("view_state 已持久化", !!vs, vs ? `archives=${vs.archives.length} evictBefore=${vs.evictBefore}` : "无");
check("文件索引结构就绪 (累积机制单测覆盖)", !!vs && vs.files !== undefined, JSON.stringify(vs?.files ?? null));

child.kill();
await sleep(300);
const passed = results.filter(Boolean).length;
console.log(`\n=== 汇总: ${passed}/${results.length} ===`);
process.exit(passed === results.length ? 0 : 1);
