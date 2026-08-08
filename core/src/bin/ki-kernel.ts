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
  const session = sessionManager.open(); // 缺省恢复最近会话 (R5-3)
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
  });

  const server = new RpcServer({
    workspace,
    loop,
    sessionManager,
    getSession: () => loop.session,
    emit,
    contextWindow: 200_000,
  });

  server.start();
  process.stderr.write(
    `ki-kernel ready: workspace=${workspace} model=${args.model} thinking=${args.thinking} session=${session.sessionFile}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`ki-kernel 启动失败: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
