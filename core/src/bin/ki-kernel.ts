#!/usr/bin/env node
/**
 * 内核入口 — ki-kernel [--mode rpc] [--workspace <dir>] [--model <alias|id>] [--api-key <key>]
 * v1 只支持 rpc 模式 (DECIDED #4/#5: 桌面子进程 RPC)。
 */
import path from "node:path";
import fs from "node:fs";
import { AgentLoop } from "../agent/loop.js";
import { AnthropicProvider } from "../provider/anthropic.js";
import { UnconfiguredProvider } from "../provider/unconfigured.js";
import { FakeProvider, FAKE_SCENARIOS } from "../provider/fake.js";
import { refreshCatalog, resolveContextWindow } from "../provider/catalog.js";
import type { ThinkingLevel } from "@ki/shared";
import { builtinTools } from "../tools/index.js";
import { PermissionGate } from "../perm/gate.js";
import { SessionManager } from "../session/session.js";
import { resolveLibraryRoot } from "../library/path.js";
import { loadContextFiles } from "../context/agents.js";
import { scanSkills, formatSkillsForPrompt } from "../skills/skills.js";
import { McpManager } from "../mcp/manager.js";
import { SubagentRunner } from "../subagent/runner.js";
import { createSubagentTool } from "../tools/subagent.js";
import { CodeModeRunner } from "../codemode/bridge.js";
import { createRunCodeTool } from "../tools/run_code.js";
import { RpcServer } from "../rpc/server.js";
import type { AppMode } from "@ki/shared";
import { GeneralRuntime } from "../general/runtime.js";
import { createGeneralTools } from "../tools/general/index.js";
import webFetch from "../tools/web_fetch.js";
import webSearch from "../tools/web_search.js";

interface Args {
  mode: string;
  /** 应用模式: coding = 原 workspace 开发模式; general = KI 文件库工作台 */
  appMode: AppMode;
  /** General: 文件库根目录 (缺省 $KI_HOME/library) */
  libraryRoot?: string;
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
  /** codemode 内测 (0005): 启用时工具集加入 run_code (默认关; General 模式始终关闭) */
  codemode: boolean;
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
    appMode: (process.env.KI_APP_MODE === "general" ? "general" : "coding") as AppMode,
    workspace: process.cwd(),
    model: "claude-sonnet-4-5",
    thinking: "medium",
    trusted: true,
    codemode: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string => argv[++i]!;
    switch (a) {
      case "--mode": {
        // 兼容旧用法 --mode rpc; 新增 --mode general|coding 选择应用模式
        const v = next();
        if (v === "general" || v === "coding") args.appMode = v;
        else args.mode = v;
        break;
      }
      case "--app-mode": {
        const v = next();
        if (v === "general" || v === "coding") args.appMode = v;
        else throw new Error(`--app-mode 只接受 general|coding (收到 ${v})`);
        break;
      }
      case "--library-root":
        args.libraryRoot = next();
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
    if (args.appMode !== "general") {
      process.stderr.write("未设置 ANTHROPIC_API_KEY\n");
      process.exit(1);
    }
    // General: 没有 key 也启动 (文件库操作不依赖模型); 对话时返回明确的 auth 错误
    process.stderr.write("ki-kernel: 未配置 API key — 文件库可用, AI 对话会提示去设置\n");
  }

  // Tavily 搜索 key 注入环境变量 (web_search 工具读取)
  if (args.tavilyKey) process.env.TAVILY_API_KEY = args.tavilyKey;

  // ---- 模式: general = KI 文件库工作台; coding = 原 workspace 开发模式 ----
  const isGeneral = args.appMode === "general";
  const libraryRoot = resolveLibraryRoot(args.libraryRoot);
  // General 没有 workspace; AgentLoop 需要一个 root 字符串用于内部接口, 但 General 工具不接收路径
  const workspace = isGeneral ? libraryRoot : path.resolve(args.workspace);
  // KI_PROVIDER=fake: 假 Provider (测试/桌面开发, 不烧 token)
  // KI_FAKE_SCENARIO 可选场景名 (CDP 冒烟用; 缺省 lsThenReply)
  const fakeScenario = process.env.KI_FAKE_SCENARIO;
  const provider =
    process.env.KI_PROVIDER === "fake"
      ? new FakeProvider(
          (fakeScenario ? FAKE_SCENARIOS[fakeScenario as keyof typeof FAKE_SCENARIOS] : undefined) ??
            FAKE_SCENARIOS.lsThenReply!,
        )
      : !args.apiKey && !process.env.ANTHROPIC_API_KEY && isGeneral
        ? new UnconfiguredProvider()
        : new AnthropicProvider({ apiKey: args.apiKey, baseURL: args.baseUrl });
  // General: 独立会话目录 (sessions/general), 不复用/伪造 workspace hash
  const sessionManager = isGeneral ? SessionManager.forGeneral() : SessionManager.forWorkspace(workspace);
  const session = sessionManager.openLatest(); // 无会话时为 null (前端引导创建, 不自动建)
  // General 运行时: 文件库 + 文档/表格服务; 载入会话里持久化的工作区状态
  const generalRuntime = isGeneral ? new GeneralRuntime({ libraryRoot }) : undefined;
  generalRuntime?.attach(session);
  // General 不加载项目级 Skills / AGENTS.md / CLAUDE.md (不是项目开发场景)
  const allSkills = isGeneral ? [] : scanSkills(workspace); // v2-④: ki 专属技能目录
  // v3-0003 工作空间信任: 不信任时项目级上下文文件/技能不注入 (仅展示), 全局技能不受影响
  const skillsForInjection = isGeneral ? [] : args.trusted ? allSkills : allSkills.filter((s) => s.source === "global");
  const contextFiles = isGeneral || !args.trusted ? { files: [], content: "" } : loadContextFiles(workspace);
  if (!args.trusted && !isGeneral) {
    process.stderr.write(`ki-kernel: 工作空间未信任 — 项目上下文文件与项目技能不注入 (仅展示)\n`);
  }

  const emit = (event: import("@ki/shared").AgentEvent): void => {
    process.stdout.write(JSON.stringify(event) + "\n");
  };

  const gate = new PermissionGate(); // 占位: 实际确认由 loop 每次 check 注入 (#confirm)

  // 子代理 (v3-0004): 与主循环共享 gate/broker; getTools 迟绑定 (MCP 热更新后仍取全量)
  const subagentHolder: { runner: SubagentRunner | null } = { runner: null };
  // 工具集隔离: General 只有文件库工具 (+ 可保留的 web 工具), 没有 bash/run_code/路径工具
  const generalBaseTools = generalRuntime ? [...createGeneralTools(generalRuntime), webFetch, webSearch] : [];
  const loop = new AgentLoop({
    workspace,
    mode: args.appMode,
    model: args.model,
    provider,
    tools: isGeneral ? generalBaseTools : builtinTools,
    gate,
    session,
    contextFilesContent: contextFiles.content,
    skillsContent: isGeneral ? "" : formatSkillsForPrompt(skillsForInjection),
    emit,
    thinkingLevel: args.thinking,
    contextWindow: resolveContextWindowWithCatalog(args.model, args.contextWindow),
    untrustedWorkspace: !isGeneral && !args.trusted,
    codemodeEnabled: !isGeneral && args.codemode,
    subagentRunner: { interruptAll: () => subagentHolder.runner?.interruptAll() },
  });
  const subagentRunner = new SubagentRunner({
    workspace,
    mode: args.appMode,
    getGeneralContext: () => loop.generalContextSnapshot,
    provider,
    model: args.model,
    getTools: () => [...loop.tools],
    gate,
    broker: loop.broker,
    contextFilesContent: contextFiles.content,
    skillsContent: isGeneral ? "" : formatSkillsForPrompt(skillsForInjection),
    contextWindow: resolveContextWindowWithCatalog(args.model, args.contextWindow),
    thinkingLevel: args.thinking,
    untrustedWorkspace: !isGeneral && !args.trusted,
    codemodeEnabled: !isGeneral && args.codemode,
    emit,
  });
  subagentHolder.runner = subagentRunner;
  const subagentTool = createSubagentTool(subagentRunner);
  const allTools = [...(isGeneral ? generalBaseTools : builtinTools), subagentTool];

  // codemode 内测 (0005): 仅 Coding 模式; General 禁止任意代码执行
  if (!isGeneral && args.codemode) {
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

  // MCP (v2-② Part2): 首期仅 Coding 模式开放 (General 权限模型待单独验收)
  let mcp: McpManager | undefined;
  if (!isGeneral) {
    mcp = new McpManager({
      baseTools: allTools,
      onToolsChanged: (tools) => loop.setTools(tools),
      onStatus: (servers) => emit({ type: "mcp_status", servers }),
      log: (line) => process.stderr.write(`ki-mcp ${line}\n`),
    });
  }

  const contextWindow = resolveContextWindowWithCatalog(args.model, args.contextWindow);
  const server = new RpcServer({
    workspace,
    mode: args.appMode,
    loop,
    sessionManager,
    getSession: () => loop.session,
    emit,
    contextWindow,
    skills: allSkills, // 未信任时也展示 (含项目技能), 仅不注入系统提示
    workspaceTrusted: isGeneral ? true : args.trusted,
    ...(mcp ? { mcp } : {}),
    codemode: !isGeneral && args.codemode,
    ...(generalRuntime ? { general: generalRuntime } : {}),
  });

  server.start();
  process.stderr.write(
    isGeneral
      ? `ki-kernel ready: mode=general library=ready model=${args.model} thinking=${args.thinking} contextWindow=${contextWindow} session=${session?.sessionFile ?? "(无, 懒创建)"}\n`
      : `ki-kernel ready: workspace=${workspace} model=${args.model} thinking=${args.thinking} contextWindow=${contextWindow} trusted=${args.trusted} codemode=${args.codemode} skills=${allSkills.length} session=${session?.sessionFile ?? "(无, 懒创建)"}\n`,
  );

  // MCP 配置加载 (非阻塞; 失败不影响内核启动; General 模式不加载 MCP)
  if (args.mcpConfig && mcp) {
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
    mcp?.close();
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
