import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BaseTransport } from "./jsonrpc.js";
import { McpError } from "./types.js";

/**
 * stdio 传输: spawn 本地 MCP 服务器进程, 换行分隔 JSON (LF 唯一分隔符)。
 * Windows 兼容: 先按 PATH + PATHEXT 解析命令 (npx → npx.cmd);
 * .cmd/.bat 经 cmd.exe (shell) 执行 — CreateProcess 不能直接执行脚本。
 */

export interface StdioTransportConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export class StdioTransport extends BaseTransport {
  private child?: ChildProcess;
  private buf = "";

  constructor(
    private readonly cfg: StdioTransportConfig,
    private readonly onLog?: (line: string) => void,
  ) {
    super();
  }

  async start(): Promise<void> {
    const resolved = resolveCommand(this.cfg.command);
    if (!resolved) throw new McpError(`找不到 MCP 服务器命令: ${this.cfg.command}`);
    this.child = await this.#spawn(resolved);
  }

  #spawn(resolved: { file: string; shell: boolean }): Promise<ChildProcess> {
    return new Promise<ChildProcess>((resolve, reject) => {
      let child: ChildProcess;
      try {
        // shell 模式 (cmd.exe) 下路径含空格需手动加引号
        const file = resolved.shell && /\s/.test(resolved.file) ? `"${resolved.file}"` : resolved.file;
        child = spawn(file, this.cfg.args ?? [], {
          cwd: this.cfg.cwd,
          env: { ...process.env, ...this.cfg.env },
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          shell: resolved.shell,
        });
      } catch (err) {
        reject(err instanceof Error ? err : new McpError(String(err)));
        return;
      }
      let spawned = false;
      child.once("spawn", () => {
        spawned = true;
        this.child = child;
        resolve(child);
      });
      child.once("error", (err) => {
        if (!spawned) reject(err);
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        if (this.child === child) this.#onStdout(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (this.child === child) this.onLog?.(chunk.toString("utf8").trimEnd());
      });
      child.on("exit", (code, signal) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.handleClose(
          new McpError(`MCP 服务器进程退出 (code=${code}${signal ? `, signal=${signal}` : ""})`),
        );
      });
    });
  }

  #onStdout(chunk: Buffer): void {
    this.buf += chunk.toString("utf8");
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        this.handleMessage(JSON.parse(line));
      } catch {
        this.onLog?.(`无法解析服务器输出: ${line.slice(0, 200)}`);
      }
    }
  }

  protected sendRaw(msg: Record<string, unknown>): void {
    const child = this.child;
    if (!child?.stdin?.writable) throw new McpError("MCP stdio 传输未启动或已关闭");
    child.stdin.write(JSON.stringify(msg) + "\n");
  }

  protected closeTransport(): void {
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    if (child.pid && process.platform === "win32") {
      // Windows: npx 等包装进程需整树杀 (taskkill /T), 否则子进程泄漏
      try {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).unref();
      } catch {
        child.kill();
      }
    } else {
      child.kill("SIGTERM");
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2000).unref?.();
    }
  }
}

/** 按 PATH + PATHEXT 解析命令 (Windows: npx → .../npx.cmd); 找不到返回 null */
export function resolveCommand(command: string): { file: string; shell: boolean } | null {
  const isWin = process.platform === "win32";
  const hasSep = /[\\/]/.test(command);
  const dirs = hasSep
    ? [path.dirname(command)]
    : (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const base = hasSep ? path.basename(command) : command;
  const exts = isWin
    ? /\.[A-Za-z0-9]+$/.test(base)
      ? [""]
      : (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, base + ext);
      try {
        if (fs.statSync(file).isFile()) {
          return { file, shell: isWin && /\.(cmd|bat)$/i.test(file) };
        }
      } catch {
        // 下一个候选
      }
    }
  }
  return null;
}
