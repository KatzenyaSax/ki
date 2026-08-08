import Anthropic from "@anthropic-ai/sdk";
import type { ThinkingLevel, Usage } from "@ki/shared";
import type { Provider, ProviderEvent, StreamRequest, ToolDefinition } from "./types.js";
import { ProviderError } from "./types.js";

/** 模型别名 (R6-3: sonnet 默认 / opus / haiku)。raw ID 可直接传入。 */
export const MODEL_ALIASES: Record<string, string> = {
  sonnet: "claude-sonnet-4-5",
  opus: "claude-opus-4", // SDK 别名, Anthropic 解析到最新 opus
  haiku: "claude-haiku-4-5",
};

export const resolveModel = (model: string): string => MODEL_ALIASES[model] ?? model;

/** 思考级别 → token 预算 (pi 同款档位, 上限 32000) */
export const THINKING_BUDGETS: Record<ThinkingLevel, number> = {
  off: 0,
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16000,
  max: 32000,
};

const toAnthropicTool = (t: ToolDefinition): Anthropic.Tool => ({
  name: t.name,
  description: t.description,
  input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
});

const toAnthropicMessage = (m: StreamRequest["messages"][number]): Anthropic.MessageParam => ({
  role: m.role,
  content: m.content as Anthropic.MessageParam["content"],
});

export class AnthropicProvider implements Provider {
  private client: Anthropic;

  constructor(opts: { apiKey?: string; baseURL?: string } = {}) {
    this.client = new Anthropic({
      apiKey: opts.apiKey ?? process.env.ANTHROPIC_API_KEY,
      baseURL: opts.baseURL,
    });
  }

  async *stream(req: StreamRequest): AsyncIterable<ProviderEvent> {
    const stream = this.client.messages.stream(
      {
        model: resolveModel(req.model),
        // 思考开启时 max_tokens 必须大于预算
        max_tokens: req.thinking?.enabled ? req.thinking.budget + 8192 : 8192,
        system: req.system,
        messages: req.messages.map(toAnthropicMessage),
        ...(req.thinking?.enabled ? { thinking: { type: "enabled" as const, budget_tokens: req.thinking.budget } } : {}),
        ...(req.tools.length > 0 ? { tools: req.tools.map(toAnthropicTool) } : {}),
      },
      { signal: req.signal },
    );

    let pendingToolUse: { id: string; name: string; input: Record<string, unknown>; inputBuffer: string } | undefined;
    try {
      for await (const event of stream) {
        switch (event.type) {
          case "content_block_delta": {
            if (event.delta.type === "text_delta") {
              yield { type: "text", delta: event.delta.text };
            } else if (event.delta.type === "thinking_delta") {
              // 思考过程增量 (extended thinking)
              yield { type: "thinking", delta: event.delta.thinking };
            } else if (event.delta.type === "input_json_delta" && pendingToolUse) {
              // 工具参数以 JSON 增量到达, 累积后解析
              pendingToolUse.inputBuffer += event.delta.partial_json;
            }
            break;
          }
          case "content_block_start": {
            if (event.content_block.type === "tool_use") {
              pendingToolUse = {
                id: event.content_block.id,
                name: event.content_block.name,
                input: {},
                inputBuffer: "",
              };
            }
            break;
          }
          case "content_block_stop": {
            if (pendingToolUse) {
              let input: unknown = {};
              try {
                input = JSON.parse(pendingToolUse.inputBuffer || "{}");
              } catch {
                input = { _raw: pendingToolUse.inputBuffer };
              }
              yield {
                type: "tool_use",
                id: pendingToolUse.id,
                name: pendingToolUse.name,
                input,
              };
              pendingToolUse = undefined;
            }
            break;
          }
          case "message_delta": {
            if (event.usage) {
              yield { type: "usage", usage: mapUsage(event.usage) };
            }
            break;
          }
        }
      }
    } catch (err) {
      throw mapError(err);
    }
  }
}

const mapUsage = (u: {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}): Usage => ({
  inputTokens: u.input_tokens ?? 0,
  outputTokens: u.output_tokens ?? 0,
  cacheRead: u.cache_read_input_tokens ?? undefined,
  cacheWrite: u.cache_creation_input_tokens ?? undefined,
});

const mapError = (err: unknown): ProviderError => {
  if (err instanceof ProviderError) return err;
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
    const abort = new ProviderError("internal", "已中断", false);
    abort.name = "AbortError";
    return abort;
  }
  if (err instanceof Anthropic.APIError) {
    switch (err.status) {
      case 401:
      case 403:
        return new ProviderError("auth", err.message, false);
      case 429:
        return new ProviderError("rate_limit", err.message, true);
      case 400:
        return new ProviderError("api", err.message, false);
      case 500:
      case 502:
      case 503:
      case 529:
        return new ProviderError("api", err.message, true);
      default:
        return new ProviderError("api", err.message, (err.status ?? 0) >= 500);
    }
  }
  if (err instanceof Error) {
    return new ProviderError("network", err.message, true);
  }
  return new ProviderError("network", String(err), true);
};
