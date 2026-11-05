import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { AppMode, ThinkingLevel } from "@ki/shared";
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
  /** 应用模式 (general = 文件库; coding = workspace 开发模式) */
  appMode?: AppMode;
  /** General: KI 文件库根目录 (内核 --library-root) */
  libraryRoot?: string;
  /** Coding 专属; General 模式可为空 */
  workspace?: string;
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

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class KernelHost {
  private child: ChildProcess | undefined;
  private buf = "";
  private requestedStop = false;
  private options: KernelStartOptions | undefined;
  /** 主进程发起的请求 (import/export 等) 的响应等待表 */
  private pending = new Map<string, PendingRequest>();
  private seq = 0;

  constructor(private readonly opts: KernelHostOptions) {}

  /** 启动/重启内核 (切换 workspace/mode 或设置变更时调用) */
  start(opts: KernelStartOptions): void {
    this.stop();
    this.options = opts;
    // General 模式即使没有 API key 也启动内核 (文件库可用, 对话时才报 auth 错误)
    if (!opts.apiKey && opts.appMode !== "general") {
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

  /**
   * 主进程发起一个 RPC 请求并等待对应 response (原生导入/导出用)。
   * 响应不会被当成普通 AgentEvent 推给渲染层。
   */
  request(type: string, payload: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<unknown> {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new Error("内核未运行"));
    }
    const id = `main-${++this.seq}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`内核请求超时: ${type}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, type, ...payload });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  stop(): void {
    this.requestedStop = true;
    this.#rejectPending("内核已停止");
    const child = this.child;
    if (child?.stdin?.writable) child.stdin.end();
    this.child = undefined;
  }

  #rejectPending(message: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
      this.pending.delete(id);
    }
  }

  private spawn(opts: KernelStartOptions): void {
    this.opts.onStatus("starting");
    // Electron 主进程里 process.execPath 是 electron.exe;
    // 用 ELECTRON_RUN_AS_NODE=1 让它以 node 模式运行内核 (无需依赖系统 PATH 的 node)
    const node = process.execPath;
    const appMode: AppMode = opts.appMode ?? "coding";
    const base = [
      // --mode 同时承载"过程模式"与"应用模式": general/coding = 应用模式, rpc = 旧默认
      "--mode",
      appMode,
      "--model",
      opts.model ?? "claude-sonnet-4-5",
      "--api-key",
      opts.apiKey ?? "",
      ...(opts.libraryRoot ? ["--library-root", opts.libraryRoot] : []),
      // Coding 模式需要 workspace; General 模式不传 (内核使用文件库根目录)
      ...(opts.workspace ? ["--workspace", opts.workspace] : []),
    ];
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
            const msg = JSON.parse(line) as { type?: string; id?: string; ok?: boolean; data?: unknown; error?: { message?: string } };
            // 主进程内部请求的响应: 先匹配 pending, 不作为 UI 事件派发
            if (msg.type === "response" && typeof msg.id === "string" && this.pending.has(msg.id)) {
              const entry = this.pending.get(msg.id)!;
              this.pending.delete(msg.id);
              clearTimeout(entry.timer);
              if (msg.ok) entry.resolve(msg.data);
              else entry.reject(new Error(msg.error?.message ?? "内核请求失败"));
              continue;
            }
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
      this.#rejectPending("内核已退出");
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
