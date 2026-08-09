/**
 * v2 评估运行器 — 每个任务: 临时工作区 + 真实内核 + 自动确认 + 断言。
 * 用法: npm run eval   (API 配置取自 ~/.ki/settings.json, 可用 KI_API_KEY/KI_BASE_URL/KI_MODEL 覆盖)
 * 输出: 终端汇总 + app 同级存档 eval-report.json
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TASKS, type EvalContext, type EvalTask } from "../eval/tasks.js";

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KERNEL = path.join(CORE, "src/bin/ki-kernel.ts");

interface Settings {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

function loadSettings(): Settings {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), ".ki", "settings.json"), "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw) as Settings;
  } catch {
    return {};
  }
}

interface RunResult {
  task: string;
  ok: boolean;
  detail: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  toolCalls: number;
  error: string | null;
}

function runKernelTask(task: EvalTask, settings: Settings, planning: boolean): Promise<RunResult> {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ki-eval-"));
    try {
      task.setup?.(dir);
    } catch (e) {
      resolve({ task: task.name, ok: false, detail: `setup 失败: ${e}`, durationMs: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, toolCalls: 0, error: "setup" });
      return;
    }

    const kernel = spawn(
      process.execPath,
      ["--import", "tsx", KERNEL, "--mode", "rpc", "--workspace", dir, "--api-key", settings.apiKey ?? "", "--base-url", settings.baseUrl ?? "", "--model", settings.model ?? "claude-sonnet-4-5", "--thinking", "off", ...(planning ? [] : ["--no-planning"])],
      {
        env: { ...process.env, KI_SESSIONS_DIR: path.join(dir, ".ki-sessions"), ANTHROPIC_API_KEY: settings.apiKey ?? "" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    // 透传内核 stderr (诊断)
    kernel.stderr.on("data", (c: Buffer) => {
      const line = c.toString("utf8").trim();
      if (line) console.error(`    [kernel] ${line.slice(0, 150)}`);
    });

    let buf = "";
    const events: import("@ki/shared").AgentEvent[] = [];
    const deltas = new Map<string, string>();
    let usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
    let toolCalls = 0;
    let done = false;
    let timedOut = false;
    let fatal: string | null = null;

    const timeout = setTimeout(() => {
      timedOut = true;
      kernel.kill();
    }, task.timeoutMs ?? 300_000);

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      // 任务完成即关闭内核 stdin, 让进程干净退出 (否则挂起等 EOF)
      try {
        kernel.stdin?.end();
      } catch {
        // 已关闭则忽略
      }
      const lastId = [...deltas.keys()].at(-1);
      const reply = lastId ? (deltas.get(lastId) ?? "") : "";
      const ctx: EvalContext = { dir, events, reply, usage };
      let verdict: { ok: boolean; detail: string };
      try {
        verdict = task.assert(ctx);
      } catch (e) {
        verdict = { ok: false, detail: `断言异常: ${e instanceof Error ? e.message : e}` };
      }
      const result: RunResult = {
        task: task.name,
        ok: timedOut ? false : verdict.ok,
        detail: timedOut ? "超时" : verdict.detail,
        durationMs: 0,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheRead: usage.cacheRead,
        toolCalls,
        error: fatal ?? (timedOut ? "timeout" : null),
      };
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // 清理失败不阻塞
      }
      resolve(result);
    };

    kernel.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        switch (msg.type) {
          case "hello":
            kernel.stdin!.write(JSON.stringify({ type: "hello_ack", version: "1.0" }) + "\n");
            kernel.stdin!.write(JSON.stringify({ id: "prompt-1", type: "prompt", text: task.prompt }) + "\n");
            break;
          case "confirm_request":
            // 评估模式: 自动允许 (关注任务完成, 不测权限交互)
            kernel.stdin!.write(JSON.stringify({ id: "c-" + Math.random().toString(36).slice(2), type: "confirm_answer", confirmId: msg.confirmId, decision: "allow_session" }) + "\n");
            break;
          case "plan_proposed":
            // 评估模式: 自动确认计划
            kernel.stdin!.write(JSON.stringify({ id: "p-" + Math.random().toString(36).slice(2), type: "plan_confirm", turnId: msg.turnId, approved: true }) + "\n");
            break;
          case "message_delta": {
            const mid = String(msg.messageId);
            deltas.set(mid, (deltas.get(mid) ?? "") + String(msg.delta));
            break;
          }
          case "tool_call":
            toolCalls++;
            break;
          case "agent_done": {
            const u = (msg as { usage?: { inputTokens: number; outputTokens: number; cacheRead?: number; cacheWrite?: number } }).usage;
            if (u) usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0 };
            finish();
            break;
          }
          case "error":
            fatal = `${String(msg.code)}: ${String(msg.message).slice(0, 120)}`;
            finish();
            break;
        }
      }
    });

    kernel.on("exit", () => finish());
    kernel.on("error", (e) => {
      fatal = e.message;
      finish();
    });
    events.push as never; // 类型占位 (events 保留给断言扩展)
  });
}

async function main() {
  const planning = process.argv.includes("--planning");
  const settings = loadSettings();
  if (!settings.apiKey) {
    console.error("未找到 API key (~/.ki/settings.json 或 KI_API_KEY)");
    process.exit(1);
  }
  console.log(`=== ki v2 评估 ===`);
  console.log(`模型: ${settings.model ?? "(默认)"} | baseUrl: ${settings.baseUrl ?? "官方"} | 任务数: ${TASKS.length} | 计划模式: ${planning ? "开" : "关"}\n`);

  const results: RunResult[] = [];
  for (const task of TASKS) {
    const t0 = Date.now();
    process.stdout.write(`▶ ${task.name} (${task.description}) ... `);
    const r = await runKernelTask(task, settings, planning);
    r.durationMs = Date.now() - t0;
    results.push(r);
    console.log(`${r.ok ? "✅" : "❌"} ${r.detail} [${(r.durationMs / 1000).toFixed(1)}s, ↑${r.inputTokens} ↓${r.outputTokens} R${r.cacheRead}]`);
  }

  const pass = results.filter((r) => r.ok).length;
  const total = results.length;
  const sumIn = results.reduce((s, r) => s + r.inputTokens, 0);
  const sumOut = results.reduce((s, r) => s + r.outputTokens, 0);
  const sumTime = results.reduce((s, r) => s + r.durationMs, 0);
  console.log(`\n=== 汇总 ===`);
  console.log(`通过率: ${pass}/${total} (${((pass / total) * 100).toFixed(0)}%)`);
  console.log(`总 token: ↑${sumIn} ↓${sumOut} | 总耗时: ${(sumTime / 1000).toFixed(0)}s | 平均: ${(sumTime / total / 1000).toFixed(1)}s/任务`);
  for (const r of results.filter((r) => !r.ok)) console.log(`  ❌ ${r.task}: ${r.detail}${r.error ? ` (${r.error})` : ""}`);

  const report = { date: new Date().toISOString(), model: settings.model ?? "", results, pass, total };
  fs.writeFileSync(path.join(CORE, "eval-report.json"), JSON.stringify(report, null, 2));
  console.log(`\n报告: ${path.join(CORE, "eval-report.json")}`);
}

void main();
