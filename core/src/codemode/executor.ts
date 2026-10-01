import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { RUNTIME_SOURCE } from "./runtime.js";

/**
 * codemode 执行器 (0005): 把模型代码写进临时 .mts, 以子进程运行 (tsx 直跑 TS)。
 *
 * 沙箱的诚实边界: 子进程 + cwd=workspace + 墙钟超时 + 输出上限 + 中断传播;
 * 不做强隔离 —— 代码可以绕过工具桥直接访问 fs (与 bash 面同等威胁, 权限确认里已向用户明示)。
 *
 * 生命周期: 首个终止消息 (return/error/超时/中断/退出) 落定结果, 随后杀进程树。
 * Windows 下 node 子进程可能有孙进程 → taskkill /T (复用 MCP stdio 先例)。
 */

export const CODEMODE_TIMEOUT_MS = 60_000; // ADR-0005: 默认 60s
/** 日志累积上限 (工具结果另有 100k 截断; 这里防内核内存被无限输出吃满) */
const MAX_LOG_CHARS = 100_000;

export interface CodeToolResult {
  content: string;
  isError?: boolean;
}

export interface CodeExecOptions {
  code: string;
  workspace: string;
  signal: AbortSignal;
  /** 墙钟超时 (默认 60s) */
  timeoutMs?: number;
  /** 代码内 tools.* 调用回宿主执行 (桥接层负责权限门与串行化) */
  callTool: (name: string, params: unknown) => Promise<CodeToolResult>;
}

export interface CodeExecResult {
  ok: boolean;
  logs: string;
  /** return 值的文本化 (无 return 时 undefined) */
  value?: string;
  error?: string;
  timedOut?: boolean;
  truncated?: boolean;
}

/** tsx 加载器 URL (绝对 file:// — --import 在 Windows 下不接受裸盘符路径); 不可用返回 null */
export function resolveTsxUrl(): string | null {
  try {
    const require = createRequire(import.meta.url);
    return pathToFileURL(require.resolve("tsx")).href;
  } catch {
    return null;
  }
}

/**
 * 单行 import 提升到模块顶层: 用户代码被包进 async 函数 (支持顶层 return),
 * 而 import 只能位于模块作用域。多行 import 原样保留 → 报语法错误由模型自修。
 */
export function splitLeadingImports(code: string): { imports: string[]; body: string[] } {
  const imports: string[] = [];
  const body: string[] = [];
  for (const line of code.split(/\r?\n/)) {
    if (/^\s*import\s.+?(;|["'])\s*$/.test(line) && !/^\s*import\s*\(/.test(line)) imports.push(line.trim());
    else body.push(line);
  }
  return { imports, body };
}

/** 生成可执行的临时入口文件内容 (运行时 + 提升的 import + 用户代码包进 async 函数) */
export function buildEntrySource(code: string): string {
  const { imports, body } = splitLeadingImports(code);
  return [
    RUNTIME_SOURCE,
    "",
    ...imports,
    "",
    "async function __ki_main() {",
    body.join("\n"),
    "}",
    "",
    "__ki_main().then((v) => __ki_finish(null, v)).catch((e) => __ki_finish(e));",
    "",
  ].join("\n");
}

/** Windows: 整树杀 (taskkill /T); 其他平台 SIGTERM → SIGKILL */
function killTree(child: ChildProcess): void {
  if (child.pid && process.platform === "win32") {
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
        // 已退出
      }
    }, 2000).unref?.();
  }
}

export async function executeCode(opts: CodeExecOptions): Promise<CodeExecResult> {
  const timeoutMs = opts.timeoutMs ?? CODEMODE_TIMEOUT_MS;
  const tsxUrl = resolveTsxUrl();
  if (!tsxUrl) {
    return { ok: false, logs: "", error: "codemode 运行时不可用: 未找到 tsx 加载器 (打包模式暂不支持代码模式)" };
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ki-codemode-"));
  const file = path.join(dir, "main.mts");
  try {
    fs.writeFileSync(file, buildEntrySource(opts.code), "utf8");
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: false, logs: "", error: `无法写入代码临时文件: ${err instanceof Error ? err.message : String(err)}` };
  }

  return await new Promise<CodeExecResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, ["--import", tsxUrl, file], {
        cwd: opts.workspace,
        env: { ...process.env, KI_CODEMODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ ok: false, logs: "", error: `无法启动代码执行进程: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }

    let settled = false;
    let logs = "";
    let stdoutBuf = "";
    let timedOut = false;
    let aborted = false;
    let logDropped = false;

    const appendLog = (text: string, stderr = false): void => {
      if (!text) return;
      if (logs.length >= MAX_LOG_CHARS) {
        logDropped = true;
        return;
      }
      const line = stderr ? text.split("\n").map((l) => (l ? `[stderr] ${l}` : l)).join("\n") : text;
      logs += (logs && !logs.endsWith("\n") ? "\n" : "") + line;
    };

    const cleanup = (): void => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        setTimeout(() => {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            // 留给系统临时目录清理
          }
        }, 1000).unref?.();
      }
    };

    const finish = (result: CodeExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      if (result.truncated === undefined && logDropped) result.truncated = true;
      result.logs = logs;
      killTree(child);
      // 等直接子进程退出后再定结果 (Windows: 进程持有 cwd/句柄, 提前返回会让调用方的清理/下一轮执行竞争)
      let resolved = false;
      const done = (): void => {
        if (resolved) return;
        resolved = true;
        cleanup();
        resolve(result);
      };
      if (child.exitCode !== null || child.signalCode !== null) done();
      else {
        const fallback = setTimeout(done, 2000);
        fallback.unref?.();
        child.once("close", () => {
          clearTimeout(fallback);
          done();
        });
      }
    };

    const reply = (msg: Record<string, unknown>): void => {
      if (settled || !child.stdin?.writable) return;
      child.stdin.write(JSON.stringify(msg) + "\n");
    };

    // 代码内工具调用: 交给桥 (桥负责权限门/串行化/结果形态), 结果回写子进程
    const handleCall = (msg: { id: number; tool: string; params: unknown }): void => {
      opts
        .callTool(String(msg.tool), msg.params)
        .then(
          (r) => reply({ type: "result", id: msg.id, ok: !r.isError, content: r.content }),
          (err) => reply({ type: "result", id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
        );
    };

    const onAbort = (): void => {
      aborted = true;
      finish({ ok: false, logs: "", error: "代码执行已中断" });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish({ ok: false, logs: "", error: `代码执行超时 (${timeoutMs}ms), 已终止`, timedOut: true });
    }, timeoutMs);

    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      let idx: number;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          // 非协议行 (用户直写 fd): 当作普通输出, 不中断执行
          appendLog(line);
          continue;
        }
        if (msg.type === "call") {
          handleCall(msg as { id: number; tool: string; params: unknown });
        } else if (msg.type === "log") {
          appendLog(String(msg.text ?? ""), msg.stream === "stderr");
        } else if (msg.type === "return") {
          finish({ ok: true, logs: "", value: msg.value === undefined ? undefined : String(msg.value) });
        } else if (msg.type === "error") {
          finish({ ok: false, logs: "", error: String(msg.message ?? "代码执行失败") });
        } else {
          appendLog(line);
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => appendLog(chunk.toString("utf8"), true));

    child.on("error", (err) => {
      finish({ ok: false, logs: "", error: `代码执行进程启动失败: ${err.message}` });
    });
    child.on("close", (code) => {
      if (settled) return;
      if (aborted) finish({ ok: false, logs: "", error: "代码执行已中断" });
      else if (timedOut) finish({ ok: false, logs: "", error: `代码执行超时 (${timeoutMs}ms), 已终止`, timedOut: true });
      else if (code === 0) finish({ ok: true, logs: "" }); // 用户主动 process.exit(0) 且无 return
      else finish({ ok: false, logs: "", error: `代码执行进程异常退出 (code=${code ?? "?"})` });
    });
  });
}
