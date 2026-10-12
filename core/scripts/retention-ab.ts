/**
 * 痕迹留存第二段闸门 (行为 A/B, R7-1 Q7)
 *
 * 受控历史 (脚本用 Session API 预置): 读大文件 → 后续轮引用签名 (痕迹) → filler 轮次 → 提问轮。
 * 提问轮前会触发压缩 (窗口 4000): 归档带包含"大结果 + 引用" → 信息只在留存片段里。
 * 两臂: retention=on (内核默认) / off (--no-retention)。
 * 指标: 答案命中 needle / 提问轮是否复读 / token / 压缩阶段。
 *
 * 用法: npx tsx scripts/retention-ab.ts [--tasks=3]
 * 输出: eval/retention-gate/retention-ab-report.json
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Session, SessionManager } from "../src/session/session.js";

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KERNEL = path.join(CORE, "src/bin/ki-kernel.ts");

const WINDOW = 4000;

interface ProviderCfg {
  apiKey: string;
  baseUrl: string;
  model: string;
}
function loadSettings(): ProviderCfg {
  const raw = fs.readFileSync(path.join(os.homedir(), ".ki", "settings.json"), "utf8").replace(/^\uFEFF/, "");
  const cfg = JSON.parse(raw);
  const p = cfg.providers.find((x: { id: string }) => x.id === cfg.activeProviderId) ?? cfg.providers[0];
  return { apiKey: p.apiKey, baseUrl: p.baseUrl, model: p.model };
}

const filler = (tag: string, lines: number): string =>
  Array.from({ length: lines }, (_, i) => `// ${tag} 背景条目 ${i} — ${"内容占位".repeat(3)} 无关细节`).join("\n");

interface Prebuilt {
  file: string;
  sessionsDir: string;
  needle: string;
}

/** 预置受控历史: u1/read 大文件/grep 命中签名 (工具结果痕迹, 归档器不读) /两个 filler 轮 */
function buildHistory(ws: string, needle: string): Prebuilt {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ki-ab-sess-"));
  const prev = process.env.KI_SESSIONS_DIR;
  process.env.KI_SESSIONS_DIR = sessionsDir;
  try {
    const mgr = SessionManager.forWorkspace(ws);
    const s = mgr.create();
    const signature = `export function processConfig(env = "prod", retries = 7, flag = "${needle}") {`;
    const bigLines = Array.from({ length: 160 }, (_, i) => `export const moduleLine${i} = compute(${i}); // ${"x".repeat(24)}`);
    bigLines[80] = signature;
    const big = bigLines.join("\n");
    // 同步落盘: 自然提问变体下模型可验证/复读真实文件
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "big.ts"), big, "utf8");

    s.appendUser("读取 src/big.ts 的完整内容。");
    s.appendAssistant("a1", "已读取 src/big.ts。", [
      { id: "c1", tool: "read", params: { path: "src/big.ts" }, summary: "读取 src/big.ts" },
    ]);
    s.appendToolResult("c1", big);
    // 痕迹来源: grep 的工具结果命中签名行 (归档器看不到工具结果内容, 信息只存在于结果里)
    s.appendUser("用 grep 搜一下 processConfig 的签名在哪一行（不要重新读整个文件）。");
    s.appendAssistant("a2", "找到签名所在行。", [
      { id: "c2", tool: "grep", params: { pattern: "processConfig", path: "src" }, summary: "搜索 processConfig" },
    ]);
    // 大 grep 结果 (≥2k, 两臂都会被驱逐): 其余匹配为填充, 签名行混在其中
    const grepNoise = Array.from({ length: 70 }, (_, i) => `src/other${i % 5}.ts:${100 + i}: const match${i} = ${i}; // ${"y".repeat(24)}`);
    s.appendToolResult("c2", `匹配 ${grepNoise.length + 1} 处 (processConfig)\n${grepNoise.join("\n")}\nsrc/big.ts:81: ${signature}`);
    s.appendUser(`${filler("F1", 150)}\n以上仅是背景材料。回复"收到"。`);
    s.appendAssistant("a3", "收到", []);
    s.appendUser(`${filler("F2", 150)}\n以上仅是背景材料。回复"收到"。`);
    s.appendAssistant("a4", "收到", []);
    return { file: s.sessionFile, sessionsDir, needle };
  } finally {
    if (prev === undefined) delete process.env.KI_SESSIONS_DIR;
    else process.env.KI_SESSIONS_DIR = prev;
  }
}

interface Outcome {
  task: number;
  arm: "on" | "off";
  needle: string;
  compactions: string[];
  marks: number;
  retainedBeforeQuestion: boolean;
  answer: string;
  answerHit: boolean;
  readsInQuestionTurn: number;
  tokensIn: number;
  tokensOut: number;
  ms: number;
  error: string | null;
}

async function runOne(task: number, needle: string, arm: "on" | "off", provider: ProviderCfg): Promise<Outcome> {
  const t0 = Date.now();
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ki-ab-ws-"));
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  const pre = buildHistory(ws, needle);

  const args = [
    "--import", "tsx", KERNEL,
    "--mode", "rpc",
    "--workspace", ws,
    "--api-key", provider.apiKey,
    "--base-url", provider.baseUrl,
    "--model", provider.model,
    "--thinking", "off",
    "--context-window", String(WINDOW),
    "--trusted", "true",
  ];
  if (arm === "off") args.push("--no-retention");
  const kernel = spawn(process.execPath, args, {
    env: { ...process.env, KI_SESSIONS_DIR: pre.sessionsDir },
    stdio: ["pipe", "pipe", "pipe"],
    cwd: CORE,
  });

  let buf = "";
  const compactions: string[] = [];
  let turnText = "";
  let readsInTurn = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let done: ((v: { ok: boolean; error?: string }) => void) | null = null;
  let fatal: string | null = null;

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
          break;
        case "confirm_request":
          kernel.stdin!.write(JSON.stringify({ id: "c-" + Math.random().toString(36).slice(2), type: "confirm_answer", confirmId: msg.confirmId, decision: "allow_session" }) + "\n");
          break;
        case "compaction":
          if (msg.state === "completed") compactions.push(String(msg.stage));
          break;
        case "tool_call":
          if (msg.tool === "read") readsInTurn++;
          break;
        case "message_delta":
          turnText += String(msg.delta ?? "");
          break;
        case "agent_done": {
          const u = (msg as { usage?: { inputTokens: number; outputTokens: number } }).usage;
          if (u) {
            tokensIn += u.inputTokens;
            tokensOut += u.outputTokens;
          }
          const r = done;
          done = null;
          r?.({ ok: true });
          break;
        }
        case "error":
          fatal = `${msg.code}: ${msg.message}`;
          {
            const r = done;
            done = null;
            r?.({ ok: false, error: fatal });
          }
          break;
      }
    }
  });
  kernel.stderr.on("data", () => undefined);

  const prompt = (text: string, timeoutMs = 240_000): Promise<{ ok: boolean; text: string; reads: number }> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      turnText = "";
      readsInTurn = 0;
      done = (v) => {
        clearTimeout(t);
        if (!v.ok) reject(new Error(v.error ?? "kernel error"));
        else resolve({ ok: true, text: turnText, reads: readsInTurn });
      };
      kernel.stdin!.write(JSON.stringify({ id: "p" + Math.random().toString(36).slice(2, 6), type: "prompt", text }) + "\n");
    });

  const out: Outcome = {
    task, arm, needle,
    compactions: [],
    marks: 0,
    retainedBeforeQuestion: false,
    answer: "",
    answerHit: false,
    readsInQuestionTurn: 0,
    tokensIn: 0,
    tokensOut: 0,
    ms: 0,
    error: null,
  };
  const keep = process.argv.includes("--keep");
  try {
    await new Promise((r) => setTimeout(r, 1500)); // 等内核就绪 (hello)
    // 轮 A: 触发压缩 (turnStart 时 #maybeCompact)
    await prompt('背景已确认。请只回复：收到');
    out.compactions = compactions;
    // 提问轮前检查: 留存标记与视图渲染 (避免被题目轮自己的工具结果污染)
    {
      const sess = Session.open(pre.file);
      out.marks = sess.getViewState().retained.length;
      out.retainedBeforeQuestion = JSON.stringify(sess.getContextMessages()).includes(needle);
    }
    // 轮 B: 提问 (--natural 时不禁复读, 用于测复读规避)
    const natural = process.argv.includes("--natural");
    const q = natural
      ? `src/big.ts 里 processConfig 的 flag 参数默认值是什么？`
      : `不要读取任何文件、不要调用任何工具，仅凭你已有的上下文回答：src/big.ts 里 processConfig 的 flag 参数默认值是什么？只回答该值。`;
    const b = await prompt(q);
    out.answer = b.text.trim().slice(0, 200);
    out.answerHit = out.answer.includes(needle);
    out.readsInQuestionTurn = b.reads;
    out.tokensIn = tokensIn;
    out.tokensOut = tokensOut;
  } catch (e) {
    out.error = e instanceof Error ? e.message : String(e);
  } finally {
    out.ms = Date.now() - t0;
    kernel.kill();
    await new Promise((r) => setTimeout(r, 300));
    if (keep) {
      console.log(`  (keep) ws=${ws} sessions=${pre.sessionsDir}`);
    } else {
      try {
        fs.rmSync(ws, { recursive: true, force: true });
        fs.rmSync(pre.sessionsDir, { recursive: true, force: true });
      } catch {
        // 清理失败不影响
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const provider = loadSettings();
  const taskCount = Number(process.argv.find((a) => a.startsWith("--tasks="))?.split("=")[1] ?? "3");
  const needles = ["ZED-9137", "QUX-4402", "NOV-7781"].slice(0, taskCount);
  console.log(`第二段闸门: ${needles.length} 任务 × 2 臂 | 模型 ${provider.model} | 窗口 ${WINDOW}`);

  const results: Outcome[] = [];
  for (let t = 0; t < needles.length; t++) {
    for (const arm of ["on", "off"] as const) {
      process.stdout.write(`▶ task${t + 1} [${needles[t]}] arm=${arm} ... `);
      const r = await runOne(t + 1, needles[t]!, arm, provider);
      results.push(r);
      console.log(
        r.error
          ? `❌ ${r.error}`
          : `${r.answerHit ? "✅" : "❌"} 命中=${r.answerHit} 复读=${r.readsInQuestionTurn} 留存标记=${r.marks} 轮前视图含签名=${r.retainedBeforeQuestion} 压缩=[${r.compactions.join(",")}] ↑${r.tokensIn} ↓${r.tokensOut} ${(r.ms / 1000).toFixed(0)}s`,
      );
    }
  }

  const on = results.filter((r) => r.arm === "on" && !r.error);
  const off = results.filter((r) => r.arm === "off" && !r.error);
  const summarize = (rs: Outcome[]) => ({
    hit: rs.filter((r) => r.answerHit).length,
    total: rs.length,
    reads: rs.reduce((s, r) => s + r.readsInQuestionTurn, 0),
    compactions: rs.map((r) => r.compactions.join("/")),
  });
  const sOn = summarize(on);
  const sOff = summarize(off);
  console.log(`\n=== A/B 汇总 ===`);
  console.log(`retention=on : 命中 ${sOn.hit}/${sOn.total} | 提问轮复读 ${sOn.reads} | 压缩 ${sOn.compactions.join(" | ")}`);
  console.log(`retention=off: 命中 ${sOff.hit}/${sOff.total} | 提问轮复读 ${sOff.reads} | 压缩 ${sOff.compactions.join(" | ")}`);

  const outDir = path.resolve("eval/retention-gate");
  fs.mkdirSync(outDir, { recursive: true });
  const natural = process.argv.includes("--natural");
  fs.writeFileSync(
    path.join(outDir, natural ? "retention-ab-report-natural.json" : "retention-ab-report.json"),
    JSON.stringify({ date: new Date().toISOString(), model: provider.model, window: WINDOW, results, summary: { on: sOn, off: sOff } }, null, 2),
    "utf8",
  );
  console.log(`报告: ${path.join(outDir, natural ? "retention-ab-report-natural.json" : "retention-ab-report.json")}`);
}

void main();
