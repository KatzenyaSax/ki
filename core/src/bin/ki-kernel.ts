#!/usr/bin/env node
/**
 * 内核入口 — ki-kernel [--mode rpc] [--workspace <dir>] [--model <alias|id>] [--api-key <key>]
 * v1 只支持 rpc 模式 (DECIDED #4/#5: 桌面子进程 RPC)。
 */
import path from "node:path";
import { AgentLoop } from "../agent/loop.js";
import { AnthropicProvider } from "../provider/anthropic.js";
import { FakeProvider, FAKE_SCENARIOS } from "../provider/fake.js";
import type { ThinkingLevel } from "@ki/shared";
import { builtinTools } from "../tools/index.js";
import { PermissionGate } from "../perm/gate.js";
import { SessionManager } from "../session/session.js";
import { loadContextFiles } from "../context/agents.js";
import { RpcServer } from "../rpc/server.js";

interface Args {
  mode: string;
  workspace: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  thinking: ThinkingLevel;
  contextWindow?: number;
}

/** 按模型名匹配的上下文窗口启发式 (可被 --context-window / 设置覆盖) */
const CONTEXT_WINDOW_HINTS: [RegExp, number][] = [
  [/claude/i, 200_000],
  [/gemini/i, 1_000_000],
  [/deepseek/i, 128_000], // 官方 API 档位; 网关/新版模型请在设置中覆盖
  [/gpt-5/i, 400_000],
  [/gpt-4/i, 128_000],
];

function resolveContextWindow(model: string, explicit?: number): number {
  if (explicit && explicit > 0) return explicit;
  for (const [re, win] of CONTEXT_WINDOW_HINTS) {
    if (re.test(model)) return win;
  }
  return 200_000;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { mode: "rpc", workspace: process.cwd(), model: "claude-sonnet-4-5", thinking: "medium" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string => argv[++i]!;
    switch (a) {
      case "--mode":
        args.mode = next();
        break;
      case "--workspace":
        args.workspace = next();
        break;
      case "--model":
        args.model = next();
        break;
      case "--api-key":
        args.apiKey = next();
        break;
      case "--base-url":
        args.baseUrl = next();
        break;
      case "--thinking":
        args.thinking = next() as ThinkingLevel;
        break;
      case "--context-window": {
        const n = Number.parseInt(next(), 10);
        if (!Number.isNaN(n)) args.contextWindow = n;
        break;
      }
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode !== "rpc") {
    process.stderr.write(`不支持的模式: ${args.mode} (v1 仅 rpc)\n`);
    process.exit(1);
  }
  if (!args.apiKey && !process.env.ANTHROPIC_API_KEY && process.env.KI_PROVIDER !== "fake") {
    process.stderr.write("未设置 ANTHROPIC_API_KEY\n");
    process.exit(1);
  }

  const workspace = path.resolve(args.workspace);
  // KI_PROVIDER=fake: 假 Provider (测试/桌面开发, 不烧 token)
  const provider =
    process.env.KI_PROVIDER === "fake"
      ? new FakeProvider(FAKE_SCENARIOS.lsThenReply!)
      : new AnthropicProvider({ apiKey: args.apiKey, baseURL: args.baseUrl });
  const sessionManager = SessionManager.forWorkspace(workspace);
  const session = sessionManager.openLatest(); // 无会话时为 null (前端引导创建, 不自动建)
  const contextFiles = loadContextFiles(workspace);

  const emit = (event: import("@ki/shared").AgentEvent): void => {
    process.stdout.write(JSON.stringify(event) + "\n");
  };

  const gate = new PermissionGate(); // 占位: 实际确认由 loop 每次 check 注入 (#confirm)

  const loop = new AgentLoop({
    workspace,
    model: args.model,
    provider,
    tools: builtinTools,
    gate,
    session,
    contextFilesContent: contextFiles.content,
    emit,
    thinkingLevel: args.thinking,
    contextWindow: resolveContextWindow(args.model, args.contextWindow),
  });

  const contextWindow = resolveContextWindow(args.model, args.contextWindow);
  const server = new RpcServer({
    workspace,
    loop,
    sessionManager,
    getSession: () => loop.session,
    emit,
    contextWindow,
  });

  server.start();
  process.stderr.write(
    `ki-kernel ready: workspace=${workspace} model=${args.model} thinking=${args.thinking} contextWindow=${contextWindow} session=${session?.sessionFile ?? "(无, 懒创建)"}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`ki-kernel 启动失败: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
