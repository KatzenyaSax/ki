#!/usr/bin/env node
/**
 * 内核入口 — ki-kernel [--mode rpc] [--workspace <dir>] [--model <alias|id>] [--api-key <key>]
 * v1 只支持 rpc 模式 (DECIDED #4/#5: 桌面子进程 RPC)。
 */
import path from "node:path";
import { AgentLoop } from "../agent/loop.js";
import { AnthropicProvider } from "../provider/anthropic.js";
import { FakeProvider, FAKE_SCENARIOS } from "../provider/fake.js";
import { refreshCatalog, resolveContextWindow } from "../provider/catalog.js";
import type { ThinkingLevel } from "@ki/shared";
import { builtinTools } from "../tools/index.js";
import { PermissionGate } from "../perm/gate.js";
import { SessionManager } from "../session/session.js";
import { loadContextFiles } from "../context/agents.js";
import { scanSkills, formatSkillsForPrompt } from "../skills/skills.js";
import { RpcServer } from "../rpc/server.js";

interface Args {
  mode: string;
  workspace: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  thinking: ThinkingLevel;
  contextWindow?: number;
  tavilyKey?: string;
}

  /** 按模型目录解析: 显式设置 > 远程目录 > 内置目录 > 默认 (pi 同款机制) */
  function resolveContextWindowWithCatalog(model: string, explicit?: number): number {
    return resolveContextWindow(model, explicit, process.env.KI_MODEL_CATALOG_URL);
  }


/**
 * 解析命令行参数
 * @param argv 
 * @returns 
 */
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
      case "--tavily-key":
        args.tavilyKey = next();
        break;
    }
  }
  return args;
}

/**
 * 内核入口，启动 RPC 服务，等待前端连接
 * - 解析命令行参数
 * - 初始化 Provider、AgentLoop、RpcServer
 * - 启动 RPC 服务
 * - 刷新模型目录 (非阻塞)
 */
async function main(): Promise<void> {
  // 解析参数
  const args = parseArgs(process.argv.slice(2));
  if (args.mode !== "rpc") {
    process.stderr.write(`不支持的模式: ${args.mode} (v1 仅 rpc)\n`);
    process.exit(1);
  }
  if (!args.apiKey && !process.env.ANTHROPIC_API_KEY && process.env.KI_PROVIDER !== "fake") {
    process.stderr.write("未设置 ANTHROPIC_API_KEY\n");
    process.exit(1);
  }

  // Tavily 搜索 key 注入环境变量 (web_search 工具读取)
  if (args.tavilyKey) process.env.TAVILY_API_KEY = args.tavilyKey;

  const workspace = path.resolve(args.workspace);
  // KI_PROVIDER=fake: 假 Provider (测试/桌面开发, 不烧 token)
  const provider =
    process.env.KI_PROVIDER === "fake"
      ? new FakeProvider(FAKE_SCENARIOS.lsThenReply!)
      : new AnthropicProvider({ apiKey: args.apiKey, baseURL: args.baseUrl });
  const sessionManager = SessionManager.forWorkspace(workspace);
  const session = sessionManager.openLatest(); // 无会话时为 null (前端引导创建, 不自动建)
  const contextFiles = loadContextFiles(workspace);
  const skills = scanSkills(workspace); // v2-④: ki 专属技能目录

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
    skillsContent: formatSkillsForPrompt(skills),
    emit,
    thinkingLevel: args.thinking,
    contextWindow: resolveContextWindowWithCatalog(args.model, args.contextWindow),
  });

  const contextWindow = resolveContextWindowWithCatalog(args.model, args.contextWindow);
  const server = new RpcServer({
    workspace,
    loop,
    sessionManager,
    getSession: () => loop.session,
    emit,
    contextWindow,
    skills,
  });

  server.start();
  process.stderr.write(
    `ki-kernel ready: workspace=${workspace} model=${args.model} thinking=${args.thinking} contextWindow=${contextWindow} skills=${skills.length} session=${session?.sessionFile ?? "(无, 懒创建)"}\n`,
  );

  // 模型目录网络刷新 (KI_MODEL_CATALOG_URL): 非阻塞, 成功后更新 contextWindow 并通知前端
  if (process.env.KI_MODEL_CATALOG_URL) {
    void refreshCatalog(process.env.KI_MODEL_CATALOG_URL).then(() => {
      const updated = resolveContextWindowWithCatalog(args.model, args.contextWindow);
      if (updated !== contextWindow) {
        loop.setContextWindow(updated);
        process.stderr.write(`ki-kernel: 模型目录刷新, contextWindow ${contextWindow} → ${updated}\n`);
      }
    });
  }
}

main().catch((err) => {
  process.stderr.write(`ki-kernel 启动失败: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
