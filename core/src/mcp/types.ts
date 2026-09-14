import type { McpServerConfig } from "@ki/shared";

/** MCP 客户端内部类型 (v2-② Part2)。协议: JSON-RPC 2.0 + MCP 2025-06-18。 */

export class McpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "McpError";
  }
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface TransportRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 传输抽象: 请求-响应 + 单向通知。三种实现: stdio / Streamable HTTP / 旧版 SSE。 */
export interface JsonRpcTransport {
  start(): Promise<void>;
  request(method: string, params?: unknown, opts?: TransportRequestOptions): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  close(): void;
  /** 服务端通知/请求回调 (tools/list_changed / ping 等) */
  onNotification?: (method: string, params: unknown) => void;
}

export type { McpServerConfig };
