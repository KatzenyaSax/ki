import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { ThinkingLevel } from "@ki/shared";
import type { KernelStatus } from "../shared/bridge.js";

/**
 * 内核子进程托管 (ADR-0001 / R5-3):
 * - spawn ki-kernel (--mode rpc), stdio JSONL
 * - 崩溃自动重启 + resume (内核启动时自动打开最近会话)
 * - 无 API key 时不启动, 状态 no_api_key (R6-1: key 可跳过)
 */

export interface KernelHostEvents {
  onEvent: (msg: unknown) => void;
  onStatus: (status: KernelStatus, detail?: string) => void;
}

export interface KernelHostOptions extends KernelHostEvents {
  /** Electron 应用根目录 (app.getAppPath()), 用于定位 core 内核源码 */
  appRoot: string;
  /** 打包模式: 内核从 process.resourcesPath 加载单文件 (无需 tsx) */
  packaged: boolean;
}

export interface KernelStartOptions {
  workspace: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  contextWindow?: number;
  thinkingLevel?: ThinkingLevel;
  /** Tavily 搜索 API key (v2) */
  tavilyApiKey?: string;
  /** MCP 服务器配置文件路径 (内核 --mcp-config 读取) */
  mcpConfigPath?: string;
  /** 工作空间信任 (v3-0003): 内核据此决定项目配置/技能是否注入 */
  workspaceTrusted?: boolean;
  /** codemode 内测 (0005): 启用时内核加 --codemode (工具集加入 run_code) */
  codemode?: boolean;
}

export class KernelHost {
  private child: ChildProcess | undefined;
  private buf = "";
  private requestedStop = false;
  private options: KernelStartOptions | undefined;

  constructor(private readonly opts: KernelHostOptions) {}

  /** 启动/重启内核 (切换 workspace 或设置变更时调用) */
  start(opts: KernelStartOptions): void {
    this.stop();
    this.options = opts;
    if (!opts.apiKey) {
      this.opts.onStatus("no_api_key");
      return;
    }
    this.spawn(opts);
  }

  send(msg: unknown): void {
    const child = this.child;
    if (child?.stdin?.writable) {
      child.stdin.write(JSON.stringify(msg) + "\n");
    }
  }

  stop(): void {
    this.requestedStop = true;
    const child = this.child;
    if (child?.stdin?.writable) child.stdin.end();
    this.child = undefined;
  }

  private spawn(opts: KernelStartOptions): void {
    this.opts.onStatus("starting");
    // Electron 主进程里 process.execPath 是 electron.exe;
    // 用 ELECTRON_RUN_AS_NODE=1 让它以 node 模式运行内核 (无需依赖系统 PATH 的 node)
    const node = process.execPath;
    const base = ["--mode", "rpc", "--workspace", opts.workspace, "--model", opts.model ?? "claude-sonnet-4-5", "--api-key", opts.apiKey ?? ""];
    const extra = [
      ...(opts.baseUrl ? ["--base-url", opts.baseUrl] : []),
      ...(opts.contextWindow ? ["--context-window", String(opts.contextWindow)] : []),
      ...(opts.thinkingLevel ? ["--thinking", opts.thinkingLevel] : []),
      ...(opts.tavilyApiKey ? ["--tavily-key", opts.tavilyApiKey] : []),
      ...(opts.mcpConfigPath ? ["--mcp-config", opts.mcpConfigPath] : []),
      ...(opts.codemode ? ["--codemode"] : []),
      "--trusted",
      opts.workspaceTrusted === false ? "false" : "true",
    ];
    let args: string[];
    let cwd: string;
    if (this.opts.packaged) {
      // 生产: 单文件内核 (esbuild bundle, CJS), 随应用分发在 resources/kernel/
      args = [path.join(process.resourcesPath, "kernel", "ki-kernel.cjs"), ...base, ...extra];
      cwd = process.cwd();
    } else {
      // 开发: 直接跑 core 源码 (tsx 加载)
      const kernelPath = path.resolve(this.opts.appRoot, "../core/src/bin/ki-kernel.ts");
      args = ["--import", "tsx", kernelPath, ...base, ...extra];
      cwd = this.opts.appRoot;
    }
    const child = spawn(node, args, {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.buf = "";

    // 消费 stderr (防止管道缓冲阻塞子进程; 日志进主进程控制台)
    child.stderr?.on("data", (chunk: Buffer) => {
      console.error(`[kernel] ${chunk.toString("utf8").trimEnd()}`);
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (line.trim()) {
          try {
            const msg = JSON.parse(line) as { type?: string };
            // hello 到达 = 内核就绪 (握手完成)
            if (msg.type === "hello") this.opts.onStatus("running");
            this.opts.onEvent(msg);
          } catch {
            // 忽略损坏行
          }
        }
      }
    });

    child.on("error", (err) => {
      this.opts.onStatus("failed", err.message);
    });

    child.on("exit", (code) => {
      if (this.child !== child) return; // 已被 stop/替换
      this.child = undefined;
      if (this.requestedStop) {
        this.opts.onStatus("stopped");
        return;
      }
      // R5-3: 崩溃自动重启, 用户无感 (内核 resume 最近会话)
      this.opts.onStatus("restarting", `内核退出 (code=${code}), 正在重启...`);
      setTimeout(() => {
        if (this.options) this.spawn(this.options);
      }, 500);
    });
  }
}
