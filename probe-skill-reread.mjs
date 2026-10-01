// 实测: 同一会话连续调用同一 skill, 第二次是否重新读取 SKILL.md
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const KI = "C:/Users/a1829/Desktop/ki";
const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".ki", "settings.json"), "utf8").replace(/^\uFEFF/, ""));
const p = cfg.providers.find((x) => x.id === cfg.activeProviderId) ?? cfg.providers[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ki-skill-home-"));
const child = spawn(
  process.execPath,
  ["--import", "tsx", "src/bin/ki-kernel.ts", "--mode", "rpc", "--workspace", KI, "--api-key", p.apiKey, "--base-url", p.baseUrl, "--model", p.model, "--thinking", "off", "--trusted", "true"],
  { env: { ...process.env, KI_SESSIONS_DIR: path.join(home, "sessions"), KI_HOME: path.join(home, ".ki") }, stdio: ["pipe", "pipe", "pipe"], cwd: path.join(KI, "core") },
);
let buf = "";
const log = { done: null, toolCalls: [], skills: [] };
child.stdout.on("data", (c) => {
  buf += c.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.type === "tool_call") {
      log.toolCalls.push(m.tool + ":" + JSON.stringify(m.params ?? {}).slice(0, 60));
    }
    if (m.type === "hello") {
      console.log("   可用技能:", (m.skills ?? []).map((s) => s.name).join(", "));
    }
    if (m.type === "agent_done" && log.done) {
      const r = log.done;
      log.done = null;
      r(m);
    }
  }
});
const waitTurn = (timeoutMs = 120000) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("timeout")), timeoutMs);
    log.done = (m) => {
      clearTimeout(t);
      res(m);
    };
  });

await sleep(2500);

console.log("--- 调用 #1: invoke_skill demo ---");
const t1 = waitTurn();
child.stdin.write(JSON.stringify({ id: "s1", type: "invoke_skill", name: "demo", task: "回答：这个技能的第一步是什么？" }) + "\n");
await t1;
console.log("   工具调用:", JSON.stringify(log.toolCalls));

const firstRound = [...log.toolCalls];
log.toolCalls.length = 0;

console.log("--- 调用 #2: 同一技能, 同一会话 ---");
const t2 = waitTurn();
child.stdin.write(JSON.stringify({ id: "s2", type: "invoke_skill", name: "demo", task: "回答：这个技能叫什么名字？" }) + "\n");
await t2;
console.log("   工具调用:", JSON.stringify(log.toolCalls));

const reread = log.toolCalls.some((t) => t.startsWith("read:") && t.includes("SKILL.md"));
console.log(`\n结果: 第一次 ${firstRound.filter((t) => t.startsWith("read")).length} 次 read | 第二次 ${log.toolCalls.filter((t) => t.startsWith("read")).length} 次 read`);
console.log(reread ? "→ 模型第二次仍重新读取了 SKILL.md" : "→ 模型第二次没有重新读取 (直接复用上下文)");
child.kill();
process.exit(0);
