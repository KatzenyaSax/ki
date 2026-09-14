import type { McpServerConfig } from "@ki/shared";
import type { JsonRpcTransport } from "./types.js";
import { McpError } from "./types.js";
import { StdioTransport } from "./transport_stdio.js";
import { HttpTransport, DEFAULT_PROTOCOL_VERSION } from "./transport_http.js";
import { SseTransport } from "./transport_sse.js";

/**
 * MCP 客户端 (v2-② Part2): 握手 → tools/list (分页) → tools/call。
 * 只实现 tools 能力 (ki 的工具语义天然对应); resources/prompts/sampling 不做 (MVP)。
 */

export const MCP_PROTOCOL_VERSION = DEFAULT_PROTOCOL_VERSION;
export const MCP_CLIENT_INFO = { name: "ki", version: "0.1.0" } as const;

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
}

export interface McpCallResult {
  content?: McpContentItem[];
  structuredContent?: unknown;
  isError?: boolean;
}

export class McpClient {
  private transport?: JsonRpcTransport;
  private tools: McpToolDef[] = [];

  constructor(
    private readonly cfg: McpServerConfig,
    private readonly onLog: (line: string) => void = () => {},
    /** 服务端 tools/list_changed → 外层刷新工具集 */
    private readonly onToolsChanged?: () => void,
  ) {}

  get toolDefs(): McpToolDef[] {
    return this.tools;
  }

  get serverName(): string {
    return this.cfg.name || this.cfg.id;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    const transport = this.#createTransport();
    this.transport = transport;
    transport.onNotification = (method) => {
      if (method === "notifications/tools/list_changed") {
        void this.refresh()
          .then(() => this.onToolsChanged?.())
          .catch((err: unknown) => this.onLog(`工具列表刷新失败: ${msgOf(err)}`));
      }
    };
    await transport.start();
    const init = (await transport.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      { timeoutMs: 20_000, signal },
    )) as { protocolVersion?: string; serverInfo?: { name?: string; version?: string } };
    if (init?.serverInfo?.name) this.onLog(`已连接 ${init.serverInfo.name}${init.serverInfo.version ? ` v${init.serverInfo.version}` : ""}`);
    if (transport instanceof HttpTransport && init?.protocolVersion) {
      transport.setProtocolVersion(init.protocolVersion);
    }
    transport.notify("notifications/initialized");
    await this.refresh(signal);
  }

  /** 重新拉取工具清单 (分页 cursor 跟随, 上限 50 页防死循环) */
  async refresh(signal?: AbortSignal): Promise<void> {
    const transport = this.#requireTransport();
    const tools: McpToolDef[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = (await transport.request("tools/list", cursor ? { cursor } : {}, { timeoutMs: 20_000, signal })) as {
        tools?: McpToolDef[];
        nextCursor?: string;
      };
      for (const t of res?.tools ?? []) {
        if (t && typeof t.name === "string" && t.name) tools.push(t);
      }
      cursor = res?.nextCursor;
      if (!cursor) break;
    }
    this.tools = tools;
  }

  /** 调用工具: MCP content 数组 → 纯文本 (图片/资源给占位说明, 不塞 base64) */
  async call(name: string, args: unknown, signal?: AbortSignal): Promise<{ content: string; isError?: boolean }> {
    const res = (await this.#requireTransport().request("tools/call", { name, arguments: args ?? {} }, { signal })) as McpCallResult;
    return { content: formatMcpResult(res), isError: res?.isError === true };
  }

  close(): void {
    this.transport?.close();
    this.transport = undefined;
  }

  #requireTransport(): JsonRpcTransport {
    if (!this.transport) throw new McpError(`MCP 服务器「${this.serverName}」未连接`);
    return this.transport;
  }

  #createTransport(): JsonRpcTransport {
    const log = this.onLog;
    if (this.cfg.transport === "stdio") {
      if (!this.cfg.command?.trim()) throw new McpError("stdio 服务器缺少 command 配置");
      return new StdioTransport(
        { command: this.cfg.command.trim(), args: this.cfg.args, env: this.cfg.env },
        log,
      );
    }
    const url = this.cfg.url?.trim();
    if (!url) throw new McpError("远程服务器缺少 url 配置");
    return this.cfg.transport === "sse"
      ? new SseTransport({ url, headers: this.cfg.headers }, log)
      : new HttpTransport({ url, headers: this.cfg.headers }, log);
  }
}

export function formatMcpResult(res: McpCallResult | undefined): string {
  const parts: string[] = [];
  for (const item of res?.content ?? []) {
    switch (item.type) {
      case "text":
        parts.push(item.text ?? "");
        break;
      case "image":
        parts.push(`[图片 ${item.mimeType ?? "?"}, ${item.data?.length ?? 0} base64 字符 — 当前无法直接查看]`);
        break;
      case "audio":
        parts.push(`[音频 ${item.mimeType ?? "?"}]`);
        break;
      case "resource":
        parts.push(`[资源 ${item.uri ?? ""}]`);
        break;
      default:
        parts.push(`[${item.type}]`);
    }
  }
  if (res?.structuredContent !== undefined) {
    parts.push(typeof res.structuredContent === "string" ? res.structuredContent : JSON.stringify(res.structuredContent, null, 2));
  }
  const text = parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join("\n");
  return text || "(无输出)";
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
