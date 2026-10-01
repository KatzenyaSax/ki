import type { Provider, ProviderEvent, StreamRequest } from "./types.js";
import { ProviderError } from "./types.js";
import type { Usage } from "@ki/shared";
import { sleep } from "../util/misc.js";

/**
 * 可脚本化的假 Provider — 单元/E2E 测试与桌面开发用, 不烧 token。
 * 场景: 每轮 LLM 响应 = 一组步骤; 步骤耗尽后返回文本"（模拟结束）"终止循环。
 */

export type FakeStep =
  | { type: "text"; delta: string; delayMs?: number }
  | { type: "thinking"; delta: string; delayMs?: number }
  | { type: "tool_use"; name: string; input: unknown }
  | { type: "usage"; usage: Partial<Usage> }
  /** 模拟 provider 错误 (溢出恢复/重试测试用) */
  | { type: "error"; message: string; retryable?: boolean; code?: "api" | "network" | "rate_limit" | "auth" };

export const FAKE_SCENARIOS = {
  /** 纯文本回复 */
  textOnly: [[{ type: "text", delta: "你好，世界。" }]],
  /** 先 ls 再回复 (只读工具, 无需确认) */
  lsThenReply: [[{ type: "tool_use", name: "ls", input: { path: "." } }], [{ type: "text", delta: "完成。" }]],
  /** 写文件 (触发确认弹窗) */
  writeThenReply: [
    [{ type: "tool_use", name: "write", input: { path: "out.txt", content: "hello" } }],
    [{ type: "text", delta: "已写入。" }],
  ],
  /** v3 冒烟: 写敏感文件 (.env) → 敏感确认弹窗 */
  writeSecret: [
    [{ type: "tool_use", name: "write", input: { path: ".env", content: "KI_SMOKE=1\n" } }],
    [{ type: "text", delta: "写入完成。" }],
  ],
  /** v3 冒烟: 出界 read (静默+污染) → 后续写确认携带污染来源 */
  outsideThenWrite: [
    [{ type: "tool_use", name: "read", input: { path: "../ki-v3-outside-probe.txt" } }],
    [{ type: "tool_use", name: "write", input: { path: "a.txt", content: "from-outside\n" } }],
    [{ type: "text", delta: "完成。" }],
  ],
  /** v3 冒烟: 子代理 (同一 FakeProvider 顺序推进: 父→子→子→父) */
  subagentDemo: [
    [{ type: "tool_use", name: "subagent", input: { task: "列出目录并给结论" } }],
    [{ type: "tool_use", name: "ls", input: { path: "." } }],
    [{ type: "text", delta: "子结论: 目录已查看" }],
    [{ type: "text", delta: "主结论: 子代理已完成" }],
  ],
  /** codemode 冒烟 (0005): 调用 run_code 计算 → 文本收尾; 需内核 --codemode */
  codemodeDemo: [
    [{ type: "tool_use", name: "run_code", input: { code: "const a = 21;\nreturn a * 2;" } }],
    [{ type: "text", delta: "计算完成。" }],
  ],
} satisfies Record<string, FakeStep[][]>;

export class FakeProvider implements Provider {
  lastRequest: StreamRequest | undefined;
  private calls = 0;

  constructor(private readonly scenario: FakeStep[][]) {}

  get callCount(): number {
    return this.calls;
  }

  async *stream(req: StreamRequest): AsyncIterable<ProviderEvent> {
    this.lastRequest = req;
    this.calls++;
    const steps = this.calls <= this.scenario.length ? this.scenario[this.calls - 1]! : [];
    if (steps.length === 0) {
      yield { type: "text", delta: "（模拟结束）" };
      return;
    }
    for (const s of steps) {
      if (req.signal.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (s.type === "tool_use") {
        yield {
          type: "tool_use",
          id: `call_fake_${this.calls}_${Math.random().toString(36).slice(2, 8)}`,
          name: s.name,
          input: s.input,
        };
      } else if (s.type === "error") {
        throw new ProviderError(s.code ?? "api", s.message, s.retryable ?? false);
      } else if (s.type === "thinking") {
        yield { type: "thinking", delta: s.delta };
        if (s.delayMs) await sleep(s.delayMs);
      } else if (s.type === "usage") {
        // usage 是 Partial, ProviderEvent 要求完整 Usage — 补默认值
        yield {
          type: "usage",
          usage: {
            inputTokens: s.usage.inputTokens ?? 0,
            outputTokens: s.usage.outputTokens ?? 0,
            cacheRead: s.usage.cacheRead ?? 0,
            cacheWrite: s.usage.cacheWrite ?? 0,
          },
        };
      } else {
        yield { type: "text", delta: s.delta };
        if (s.delayMs) await sleep(s.delayMs);
      }
    }
    // 步骤耗尽后再检查一次: 中断可能发生在最后一步的延迟期间
    if (req.signal.aborted) {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }
  }
}
