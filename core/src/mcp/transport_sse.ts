import { BaseTransport, SseParser } from "./jsonrpc.js";
import { McpError } from "./types.js";

/**
 * 旧版 HTTP+SSE 传输 (MCP 2024-11-05, 仍在大量服务器上使用):
 * - GET SSE 端点 → 服务器先发 event: endpoint (POST 回传地址)
 * - 请求 POST 到该地址, 响应经 SSE 流的 event: message 返回
 */

export interface SseTransportConfig {
  url: string;
  headers?: Record<string, string>;
}

export class SseTransport extends BaseTransport {
  private endpoint?: string;
  private readonly abort = new AbortController();

  constructor(
    private readonly cfg: SseTransportConfig,
    private readonly onLog?: (line: string) => void,
  ) {
    super();
  }

  async start(): Promise<void> {
    const url = new URL(this.cfg.url);
    const res = await fetch(url, {
      method: "GET",
      headers: { accept: "text/event-stream", ...this.cfg.headers },
      signal: this.abort.signal,
    });
    if (!res.ok || !res.body) {
      throw new McpError(`MCP SSE 连接失败: HTTP ${res.status} ${res.statusText}`);
    }

    let resolveEndpoint: (value: string) => void;
    let rejectEndpoint: (err: Error) => void;
    const endpointReady = new Promise<string>((resolve, reject) => {
      resolveEndpoint = resolve;
      rejectEndpoint = reject;
    });
    void this.#readLoop(res, resolveEndpoint!, rejectEndpoint!);

    const timeout = setTimeout(() => {
      rejectEndpoint(new McpError("MCP SSE 未收到 endpoint 事件 (超时)"));
    }, 15_000);
    timeout.unref?.();
    try {
      const endpoint = await endpointReady;
      this.endpoint = new URL(endpoint, url).toString();
    } finally {
      clearTimeout(timeout);
    }
  }

  async #readLoop(
    res: Response,
    resolveEndpoint: (value: string) => void,
    rejectEndpoint: (err: Error) => void,
  ): Promise<void> {
    const reader = res.body!.getReader();
    const parser = new SseParser();
    const decoder = new TextDecoder();
    let endpointSeen = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
          if (ev.event === "endpoint") {
            endpointSeen = true;
            resolveEndpoint(ev.data);
            continue;
          }
          if (ev.event === "message") {
            try {
              this.handleMessage(JSON.parse(ev.data));
            } catch {
              this.onLog?.(`无法解析 SSE 消息: ${ev.data.slice(0, 200)}`);
            }
          }
        }
      }
      // 流结束
      this.handleClose(new McpError("MCP SSE 连接已关闭"));
    } catch (err) {
      this.handleClose(err instanceof Error ? err : new McpError(String(err)));
    } finally {
      await reader.cancel().catch(() => undefined);
      if (!endpointSeen) rejectEndpoint(new McpError("MCP SSE 流结束但未收到 endpoint 事件"));
    }
  }

  protected async sendRaw(msg: Record<string, unknown>): Promise<void> {
    if (!this.endpoint) throw new McpError("MCP SSE 传输未就绪 (无 endpoint)");
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.cfg.headers },
      body: JSON.stringify(msg),
      signal: this.abort.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new McpError(`MCP SSE 发送失败: HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    await res.arrayBuffer().catch(() => undefined);
  }

  protected closeTransport(): void {
    this.abort.abort();
  }
}
