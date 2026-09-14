import { BaseTransport, SseParser } from "./jsonrpc.js";
import { McpError } from "./types.js";

/**
 * Streamable HTTP 传输 (MCP 2025-03-26+ 远程方式):
 * - 所有消息 POST 到同一 URL (Accept: application/json, text/event-stream)
 * - 响应可能是 JSON 或 SSE 流; SSE 流里 event: message 承载 JSON-RPC 消息
 * - initialize 响应头 mcp-session-id → 后续请求带回
 * - 协商后的协议版本以 MCP-Protocol-Version 头回传
 */

export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

export interface HttpTransportConfig {
  url: string;
  headers?: Record<string, string>;
}

export class HttpTransport extends BaseTransport {
  private sessionId?: string;
  private protocolVersion = DEFAULT_PROTOCOL_VERSION;
  private readonly abort = new AbortController();

  constructor(
    private readonly cfg: HttpTransportConfig,
    private readonly onLog?: (line: string) => void,
  ) {
    super();
  }

  async start(): Promise<void> {
    // 校验 URL 合法性 (Streamable HTTP 无握手前的长连接)
    new URL(this.cfg.url);
  }

  setProtocolVersion(version: string): void {
    if (version) this.protocolVersion = version;
  }

  protected async sendRaw(msg: Record<string, unknown>): Promise<void> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.cfg.headers,
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (msg.method !== "initialize") headers["mcp-protocol-version"] = this.protocolVersion;

    const res = await fetch(this.cfg.url, {
      method: "POST",
      headers,
      body: JSON.stringify(msg),
      signal: this.abort.signal,
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 404 && this.sessionId) this.sessionId = undefined;
      throw new McpError(`MCP HTTP ${res.status}: ${body.slice(0, 300) || res.statusText}`);
    }

    const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ctype.includes("text/event-stream")) {
      await this.#readSse(res, typeof msg.id === "number" ? msg.id : undefined);
    } else if (ctype.includes("application/json")) {
      const text = await res.text();
      if (text.trim()) this.handleMessage(safeJson(text, this.onLog));
    } else {
      // 202 Accepted / 204: 空体
      await res.arrayBuffer().catch(() => undefined);
    }
  }

  /** 读取 SSE 响应体直到目标任务响应到达 (流可能保持打开, 必须提前退出) */
  async #readSse(res: Response, forId?: number): Promise<void> {
    if (!res.body) return;
    const reader = res.body.getReader();
    const parser = new SseParser();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
          if (ev.event !== "message") continue;
          const parsed = safeJson(ev.data, this.onLog);
          if (parsed === undefined) continue;
          this.handleMessage(parsed);
          const id = (parsed as { id?: unknown }).id;
          if (forId !== undefined && id === forId) return;
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  protected closeTransport(): void {
    this.abort.abort();
  }
}

function safeJson(text: string, onLog?: (line: string) => void): unknown {
  try {
    return JSON.parse(text);
  } catch {
    onLog?.(`无法解析服务器响应: ${text.slice(0, 200)}`);
    return undefined;
  }
}
