#!/usr/bin/env node
/**
 * 内核入口 — ki-kernel [--mode rpc] [--workspace <dir>] [--model <alias|id>] [--api-key <key>]
 * v1 只支持 rpc 模式 (DECIDED #4/#5: 桌面子进程 RPC)。
 */
import path from "node:path";
import fs from "node:fs";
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
import { McpManager } from "../mcp/manager.js";
import { SubagentRunner } from "../subagent/runner.js";
import { createSubagentTool } from "../tools/subagent.js";
import { CodeModeRunner } from "../codemode/bridge.js";
import { createRunCodeTool } from "../tools/run_code.js";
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
  /** MCP 服务器配置文件 (JSON 数组; 桌面端 settings 同步写入) */
  mcpConfig?: string;
  /** 工作空间信任 (v3-0003; 桌面端首开询问后传参; 直接 CLI 默认可信) */
  trusted: boolean;
  /** codemode 内测 (0005): 启用时工具集加入 run_code (默认关) */
  codemode: boolean;
  /** 痕迹留存 (R7-1): 默认开; --no-retention = 对照关闭 (A/B 验证用) */
  retention: boolean;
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
  const args: Args = {
    mode: "rpc",
    workspace: process.cwd(),
    model: "claude-sonnet-4-5",
    thinking: "medium",
    trusted: true,
    codemode: false,
    retention: true,
  };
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
      case "--mcp-config":
        args.mcpConfig = next();
        break;
      case "--trusted":
        args.trusted = next() !== "false";
        break;
      case "--codemode": {
        // 布尔开关: 裸 flag = true; 也接受显式 true/false (设置页接线用)
        const v = argv[i + 1];
        if (v === "true" || v === "false") {
          args.codemode = v === "true";
          i++;
        } else {
          args.codemode = true;
        }
        break;
      }
      case "--no-retention":
        args.retention = false;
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
  // KI_FAKE_SCENARIO 可选场景名 (CDP 冒烟用; 缺省 lsThenReply)
  const fakeScenario = process.env.KI_FAKE_SCENARIO;
  const provider =
    process.env.KI_PROVIDER === "fake"
      ? new FakeProvider(
          (fakeScenario ? FAKE_SCENARIOS[fakeScenario as keyof typeof FAKE_SCENARIOS] : undefined) ??
            FAKE_SCENARIOS.lsThenReply!,
        )
      : new AnthropicProvider({ apiKey: args.apiKey, baseURL: args.baseUrl });
  const sessionManager = SessionManager.forWorkspace(workspace);
  const session = sessionManager.openLatest(); // 无会话时为 null (前端引导创建, 不自动建)
  const allSkills = scanSkills(workspace); // v2-④: ki 专属技能目录
  // v3-0003 工作空间信任: 不信任时项目级上下文文件/技能不注入 (仅展示), 全局技能不受影响
  const skillsForInjection = args.trusted ? allSkills : allSkills.filter((s) => s.source === "global");
  const contextFiles = args.trusted ? loadContextFiles(workspace) : { files: [], content: "" };
  if (!args.trusted) {
    process.stderr.write(`ki-kernel: 工作空间未信任 — 项目上下文文件与项目技能不注入 (仅展示)\n`);
  }

  const emit = (event: import("@ki/shared").AgentEvent): void => {
    process.stdout.write(JSON.stringify(event) + "\n");
  };

  const gate = new PermissionGate(); // 占位: 实际确认由 loop 每次 check 注入 (#confirm)

  // 子代理 (v3-0004): 与主循环共享 gate/broker; getTools 迟绑定 (MCP 热更新后仍取全量)
  const subagentHolder: { runner: SubagentRunner | null } = { runner: null };
  const loop = new AgentLoop({
    workspace,
    model: args.model,
    provider,
    tools: builtinTools,
    gate,
    session,
    contextFilesContent: contextFiles.content,
    skillsContent: formatSkillsForPrompt(skillsForInjection),
    emit,
    thinkingLevel: args.thinking,
    contextWindow: resolveContextWindowWithCatalog(args.model, args.contextWindow),
    untrustedWorkspace: !args.trusted,
    codemodeEnabled: args.codemode,
    retention: args.retention,
    subagentRunner: { interruptAll: () => subagentHolder.runner?.interruptAll() },
  });
  const subagentRunner = new SubagentRunner({
    workspace,
    provider,
    model: args.model,
    getTools: () => [...loop.tools],
    gate,
    broker: loop.broker,
    contextFilesContent: contextFiles.content,
    skillsContent: formatSkillsForPrompt(skillsForInjection),
    contextWindow: resolveContextWindowWithCatalog(args.model, args.contextWindow),
    thinkingLevel: args.thinking,
    untrustedWorkspace: !args.trusted,
    codemodeEnabled: args.codemode,
    retention: args.retention,
    emit,
  });
  subagentHolder.runner = subagentRunner;
  const subagentTool = createSubagentTool(subagentRunner);
  const allTools = [...builtinTools, subagentTool];

  // codemode 内测 (0005): run_code 元工具 + 工具桥 (全套工具可调, 代码内调用过权限门)
  if (args.codemode) {
    const codeModeRunner = new CodeModeRunner({
      workspace,
      getTools: () => [...loop.tools],
      gate,
      broker: loop.broker,
      emit,
      getSession: () => loop.session,
      untrustedWorkspace: !args.trusted,
    });
    allTools.push(createRunCodeTool(codeModeRunner));
  }
  loop.setTools(allTools);

  // MCP (v2-② Part2): 内置工具 (含 subagent) + 动态 MCP 工具; 状态/工具变化实时推送事件
  const mcp = new McpManager({
    baseTools: allTools,
    onToolsChanged: (tools) => loop.setTools(tools),
    onStatus: (servers) => emit({ type: "mcp_status", servers }),
    log: (line) => process.stderr.write(`ki-mcp ${line}\n`),
  });

  const contextWindow = resolveContextWindowWithCatalog(args.model, args.contextWindow);
  const server = new RpcServer({
    workspace,
    loop,
    sessionManager,
    getSession: () => loop.session,
    emit,
    contextWindow,
    skills: allSkills, // 未信任时也展示 (含项目技能), 仅不注入系统提示
    workspaceTrusted: args.trusted,
    mcp,
    codemode: args.codemode,
  });

  server.start();
  process.stderr.write(
    `ki-kernel ready: workspace=${workspace} model=${args.model} thinking=${args.thinking} contextWindow=${contextWindow} trusted=${args.trusted} codemode=${args.codemode} skills=${allSkills.length} session=${session?.sessionFile ?? "(无, 懒创建)"}\n`,
  );

  // MCP 配置加载 (非阻塞; 失败不影响内核启动)
  if (args.mcpConfig) {
    try {
      const raw = fs.readFileSync(args.mcpConfig, "utf8").replace(/^\uFEFF/, "");
      const configs = JSON.parse(raw) as import("@ki/shared").McpServerConfig[];
      if (Array.isArray(configs) && configs.length > 0) {
        process.stderr.write(`ki-kernel: 加载 ${configs.length} 个 MCP 服务器配置\n`);
        void mcp.apply(configs.filter((c) => c && typeof c.id === "string"));
      }
    } catch (err) {
      process.stderr.write(`ki-kernel: MCP 配置读取失败: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  // 退出清理: 父进程关闭 stdin / 信号 / 正常退出 → 杀掉 MCP 子进程 (防泄漏)
  const shutdown = (): void => {
    mcp.close();
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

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
