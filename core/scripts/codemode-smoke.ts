/**
 * codemode 真实模型冒烟 (0005) — 卖点证据: 消灭多轮往返。
 *
 * 同一任务 ("读 5 个文件, 统计包含 MARKER 的行数") 分别在传统模式与 --codemode 下执行,
 * 统计 LLM 往返次数 (message_complete 数) 与最终答案: 要求答案一致, 且 codemode 往返更少。
 *
 * 用法: npm run smoke:codemode -w @ki/core   (~/.ki/settings.json 需有可用 provider)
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
const results: { name: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  results.push({ name, ok });
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 5 个文件, 3 行含 MARKER — 传统模式需要多轮读取才能回答 */
function makeWorkspace(): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ki-codemode-smoke-"));
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  const files: [string, string][] = [
    ["f1.ts", "export const a = 1;\n// MARKER alpha\n"],
    ["f2.ts", "export const b = 2;\n"],
    ["f3.ts", "// MARKER gamma\nexport const c = 3;\n"],
    ["f4.ts", "export const d = 4;\n// MARKER delta\n"],
    ["f5.ts", "export const e = 5;\n"],
  ];
  for (const [name, content] of files) fs.writeFileSync(path.join(ws, "src", name), content, "utf8");
  return ws;
}

interface RunResult {
  rounds: number;
  finalText: string;
  runCodeCalls: number;
  /** 顶层工具调用序列 */
  toolCalls: string[];
  /** run_code 代码内的工具调用序列 (code_exec_event) */
  innerCalls: string[];
  error?: string;
}

function spawnKernel(ws: string, codemode: boolean): { send: (m: unknown) => void; on: (fn: (m: any) => void) => void; kill: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ki-codemode-home-"));
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/bin/ki-kernel.ts",
      "--mode",
      "rpc",
      "--workspace",
      ws,
      "--api-key",
      p.apiKey,
      "--base-url",
      p.baseUrl,
      "--model",
      p.model,
      "--thinking",
      "off",
      "--trusted",
      "true",
      ...(codemode ? ["--codemode"] : []),
    ],
    {
      env: { ...process.env, KI_SESSIONS_DIR: path.join(home, "sessions"), KI_HOME: path.join(home, ".ki") },
      stdio: ["pipe", "pipe", "pipe"],
      cwd: path.join(KI, "core"),
    },
  );
  const listeners: ((m: any) => void)[] = [];
  let buf = "";
  child.stdout!.on("data", (c: Buffer) => {
    buf += c.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line);
        for (const fn of listeners) fn(m);
      } catch {
        /* 非 JSON 行忽略 */
      }
    }
  });
  return {
    on: (fn) => listeners.push(fn),
    send: (msg) => child.stdin!.write(JSON.stringify(msg) + "\n"),
    kill: () => child.kill(),
  };
}

async function runMode(title: string, prompt: string, codemode: boolean): Promise<RunResult> {
  const ws = makeWorkspace();
  const kernel = spawnKernel(ws, codemode);
  const r: RunResult = { rounds: 0, finalText: "", runCodeCalls: 0, toolCalls: [], innerCalls: [] };
  let done: (() => void) | null = null;

  kernel.on((m) => {
    if (m.type === "message_complete") r.rounds++;
    if (m.type === "message_delta" && m.delta) r.finalText += m.delta;
    if (m.type === "tool_call") {
      r.toolCalls.push(m.tool);
      if (m.tool === "run_code") r.runCodeCalls++;
    }
    if (m.type === "code_exec_event" && m.event?.type === "tool_call") r.innerCalls.push(m.event.tool);
    if (m.type === "confirm_request") kernel.send({ id: "ans", type: "confirm_answer", confirmId: m.confirmId, decision: "allow" });
    if (m.type === "error") r.error = String(m.message ?? "");
    if (m.type === "agent_done" && done) {
      const fn = done;
      done = null;
      fn();
    }
  });

  await sleep(2500); // 等 hello
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      done = null;
      reject(new Error(`${title} 超时`));
    }, 240_000);
    done = () => {
      clearTimeout(timer);
      resolve();
    };
    kernel.send({ id: "p1", type: "prompt", text: prompt });
  });
  kernel.kill();
  await sleep(300);
  fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return r;
}

// ============ 入口 ============

console.log("=== codemode 真实冒烟: 消灭多轮往返 (读 5 文件 + 过滤) ===\n");
console.log(`模型: ${p.model} (${p.baseUrl ?? "官方"})\n`);

const task = "统计 src 目录下 f1.ts、f2.ts、f3.ts、f4.ts、f5.ts 五个文件里包含字符串 MARKER 的行数。";
const terse = (arr: string[]): string => (arr.length === 0 ? "无" : arr.join(", "));
console.log("[A] 传统模式 (直接工具调用)...");
const a = await runMode("传统模式", `请逐个读取以下文件后回答：${task} 最后只回复数字。`, false);
console.log(`    A: LLM 往返 ${a.rounds} 次 | 顶层工具: ${terse(a.toolCalls)} | 回答: ${a.finalText.trim().slice(-60)}`);

console.log("[B] codemode (一次 run_code 批处理)...");
const b = await runMode(
  "codemode",
  `请使用 run_code 工具一次性完成任务: ${task} 用 return 返回数字。完成后只回复数字。`,
  true,
);
console.log(`    B: LLM 往返 ${b.rounds} 次 | 顶层工具: ${terse(b.toolCalls)} | run_code 内工具: ${terse(b.innerCalls)} | 回答: ${b.finalText.trim().slice(-60)}`);

check("A 传统模式完成", a.rounds > 0 && !a.error, a.error ?? "");
check("B codemode 完成", b.rounds > 0 && !b.error, b.error ?? "");
check("B 实际调用了 run_code", b.runCodeCalls >= 1, `调用 ${b.runCodeCalls} 次`);
check(
  "B 的 5 次 read 都在一次 run_code 内",
  b.innerCalls.filter((t) => t === "read").length >= 5,
  `run_code 内 read ${b.innerCalls.filter((t) => t === "read").length} 次`,
);
check("两模式答案一致 (都包含 3)", /\b3\b/.test(a.finalText) && /\b3\b/.test(b.finalText), `A=${a.rounds}轮 B=${b.rounds}轮`);
check(`codemode 往返更少 (A=${a.rounds} → B=${b.rounds})`, b.rounds < a.rounds);
check("codemode 仅 2 次 LLM 往返", b.rounds <= 2, `${b.rounds} 次`);

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${failed === 0 ? "✅ 全部通过" : `❌ ${failed} 项失败`} — 证据: LLM 往返 A=${a.rounds} B=${b.rounds}, run_code 调用 B=${b.runCodeCalls}`);
process.exit(failed === 0 ? 0 : 1);
