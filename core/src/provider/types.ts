import type { ErrorCode, Usage } from "@ki/shared";

/** Provider 层: 将 LLM 供应商 API 归一为统一接口 (ARCHITECTURE.md DECIDED #7) */

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema
}

export type ProviderContent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export interface ProviderMessage {
  role: "user" | "assistant";
  content: ProviderContent[];
}

export type ProviderEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string } // extended thinking 增量
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "usage"; usage: Usage };

export interface StreamRequest {
  system: string;
  messages: ProviderMessage[];
  tools: ToolDefinition[];
  model: string;
  signal: AbortSignal;
  /** extended thinking (按思考级别映射的预算) */
  thinking?: { enabled: boolean; budget: number };
}

export interface Provider {
  stream(req: StreamRequest): AsyncIterable<ProviderEvent>;
}

export class ProviderError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
