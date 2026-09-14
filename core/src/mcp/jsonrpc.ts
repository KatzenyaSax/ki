import type { JsonRpcMessage, JsonRpcTransport, TransportRequestOptions } from "./types.js";
import { McpError } from "./types.js";

/**
 * JSON-RPC 2.0 基座 (传输无关):
 * - 请求 id 自增, pending 表按 id 匹配响应
 * - 超时 / 中断 (AbortSignal) / 断开时批量拒绝挂起请求
 * - 服务端→客户端请求: ping 回空结果, 其余回 -32601 (ki 不支持 sampling/roots 等)
 * - 服务端通知: 交给 onNotification (tools/list_changed 等)
 */

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  settle: () => void;
}

export abstract class BaseTransport implements JsonRpcTransport {
  private seq = 0;
  private closed = false;
  private readonly pending = new Map<number | string, Pending>();

  onNotification?: (method: string, params: unknown) => void;

  abstract start(): Promise<void>;

  /** 真正把消息写到线上 (stdio 写 stdin; HTTP 发 POST); 可同步可异步 */
  protected abstract sendRaw(msg: Record<string, unknown>): void | Promise<void>;

  /** 释放底层资源 (杀进程 / 断流) */
  protected abstract closeTransport(): void;

  request(method: string, params?: unknown, opts: TransportRequestOptions = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(new McpError("MCP 连接已关闭"));
    const id = ++this.seq;
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const signal = opts.signal;

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError(`MCP 请求超时: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = (): void => {
        this.pending.delete(id);
        clearTimeout(timer);
        const err = new Error(`MCP 请求已中断: ${method}`);
        err.name = "AbortError";
        reject(err);
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(Object.assign(new Error(`MCP 请求已中断: ${method}`), { name: "AbortError" }));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve,
        reject,
        settle: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        },
      });

      const msg: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) msg.params = params;
      try {
        const sent = this.sendRaw(msg);
        if (sent instanceof Promise) {
          sent.catch((err: unknown) => this.failPending(id, err instanceof Error ? err : new Error(String(err))));
        }
      } catch (err) {
        this.failPending(id, err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    try {
      const sent = this.sendRaw(msg);
      if (sent instanceof Promise) sent.catch(() => undefined);
    } catch {
      // 通知失败不影响主流程
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.closeTransport();
    } catch {
      // ignore
    }
    this.rejectAll(new McpError("MCP 连接已关闭"));
  }

  /** 收到一条 JSON-RPC 消息 (子类解析后调用) */
  protected handleMessage(raw: unknown): void {
    const msg = raw as JsonRpcMessage;
    if (!msg || typeof msg !== "object") return;
    if (msg.jsonrpc !== undefined && msg.jsonrpc !== "2.0") return; // 宽容: 部分实现省略 jsonrpc 字段

    // 响应
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.settle();
      if (msg.error) p.reject(new McpError(msg.error.message || "MCP 调用失败", msg.error.code));
      else p.resolve(msg.result);
      return;
    }

    // 服务端请求 / 通知
    if (typeof msg.method === "string") {
      if (msg.id !== undefined) {
        const reply: Record<string, unknown> =
          msg.method === "ping"
            ? { jsonrpc: "2.0", id: msg.id, result: {} }
            : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `ki 不支持的服务端方法: ${msg.method}` } };
        try {
          const sent = this.sendRaw(reply);
          if (sent instanceof Promise) sent.catch(() => undefined);
        } catch {
          // ignore
        }
      } else {
        this.onNotification?.(msg.method, msg.params);
      }
    }
  }

  /** 传输断开: 拒绝全部挂起请求 (不再接受新请求) */
  protected handleClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(err ?? new McpError("MCP 连接已断开"));
  }

  private failPending(id: number | string, err: Error): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.settle();
    p.reject(err);
  }

  private rejectAll(err: Error): void {
    for (const p of this.pending.values()) {
      p.settle();
      p.reject(err);
    }
    this.pending.clear();
  }

  protected get isClosed(): boolean {
    return this.closed;
  }
}

export interface SseEvent {
  event: string;
  data: string;
}

/** SSE 增量解析器 (W3C EventSource 子集: event/data 字段 + 空行分帧) */
export class SseParser {
  private buffer = "";
  private eventName = "";
  private dataLines: string[] = [];

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const out: SseEvent[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);

      if (line === "") {
        if (this.dataLines.length > 0) {
          out.push({ event: this.eventName || "message", data: this.dataLines.join("\n") });
        }
        this.eventName = "";
        this.dataLines = [];
        continue;
      }
      if (line.startsWith(":")) continue; // 注释
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") this.eventName = value;
      else if (field === "data") this.dataLines.push(value);
    }
    return out;
  }
}
