/**
 * 开发驱动 — 模拟桌面前端, 驱动内核 RPC 端到端冒烟。
 * 用法: npm run drive -- "你的问题" [--workspace <dir>]
 * 确认弹窗: 输入 y=允许 / n=拒绝 / a=允许本次会话 / 回车=允许
 * Ctrl+C: 发送 interrupt
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const promptText = args.find((a) => !a.startsWith("--")) ?? "";
const workspace = args.includes("--workspace") ? args[args.indexOf("--workspace") + 1]! : process.cwd();

const kernel = spawn(
  process.execPath,
  ["--import", "tsx", path.join(import.meta.dirname, "../src/bin/ki-kernel.ts"), "--mode", "rpc", "--workspace", workspace],
  { stdio: ["pipe", "pipe", "inherit"] },
);

const rl = readline.createInterface({ input: process.stdin, terminal: true });
const color = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

let buffer = "";
kernel.stdout!.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf8");
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim()) handleMessage(JSON.parse(line));
  }
});

let reqId = 0;
const send = (msg: Record<string, unknown>) => {
  kernel.stdin!.write(JSON.stringify(msg) + "\n");
};

const handleMessage = (msg: Record<string, unknown>) => {
  switch (msg.type) {
    case "hello":
      console.log(color.dim(`[hello] version=${msg.version} session=${msg.sessionFile}`));
      send({ type: "hello_ack", version: msg.version });
      if (promptText) send({ id: `req-${++reqId}`, type: "prompt", text: promptText });
      break;
    case "agent_start":
      console.log(color.bold("\n━━━ 开始处理 ━━━"));
      break;
    case "message_delta":
      process.stdout.write(msg.delta as string);
      break;
    case "message_complete":
      console.log();
      break;
    case "tool_call":
      console.log(color.cyan(`\n🛠  [${msg.tool}] ${msg.summary}`));
      break;
    case "tool_status":
      if (msg.status === "running") process.stdout.write(color.dim(`  ⚙️  执行中...\n`));
      if (msg.status === "done") process.stdout.write(color.green(`  ✅ 完成\n`));
      if (msg.status === "failed") process.stdout.write(color.red(`  ❌ 失败${msg.error ? `: ${msg.error}` : ""}\n`));
      if (msg.status === "rejected") process.stdout.write(color.yellow(`  🚫 已拒绝\n`));
      break;
    case "tool_result": {
      const text = String(msg.content ?? "");
      const preview = text.length > 400 ? text.slice(0, 400) + `… (共 ${text.length} 字符)` : text;
      console.log(color.dim(`  └─ ${preview.split("\n").join("\n     ")}`));
      break;
    }
    case "confirm_request": {
      rl.question(color.yellow(`\n❓ 允许 ${msg.summary}? [y=允许 / n=拒绝 / a=本次会话全部允许] `), (ans) => {
        const a = ans.trim().toLowerCase();
        const decision = a === "n" ? "reject" : a === "a" ? "allow_session" : "allow";
        send({ id: `req-${++reqId}`, type: "confirm_answer", confirmId: msg.confirmId, decision });
      });
      break;
    }
    case "agent_done":
      console.log(color.bold(`\n━━━ 完成 ━━━`));
      console.log(color.dim(`[usage] in=${msg.usage.inputTokens} out=${msg.usage.outputTokens}`));
      break;
    case "interrupted":
      console.log(color.yellow(`\n[已中断]${msg.partialMessage ? ` 半截回复: ${String(msg.partialMessage).slice(0, 80)}…` : ""}`));
      break;
    case "error":
      console.log(color.red(`\n[错误] ${msg.code}: ${msg.message}${msg.retryable ? " (可重试)" : ""}`));
      break;
    case "compaction":
      console.log(color.dim(`[compaction] ${msg.state}${msg.foldedTurns ? ` 折叠 ${msg.foldedTurns} 轮` : ""}`));
      break;
    case "session_info":
      console.log(color.dim(`[session] ${msg.title} (${msg.sessionFile})`));
      break;
    case "response":
      if (!(msg as { ok?: boolean }).ok) console.log(color.red(`[请求失败] ${JSON.stringify(msg)}`));
      break;
    default:
      console.log(color.dim(`[事件] ${JSON.stringify(msg).slice(0, 120)}`));
  }
};

const onSigint = () => {
  console.log(color.yellow("\n[发送 interrupt]"));
  send({ id: `req-${++reqId}`, type: "interrupt" });
};
process.on("SIGINT", onSigint);
kernel.on("exit", (code) => {
  console.log(color.dim(`\n[kernel exited ${code}]`));
  process.exit(code ?? 0);
});
