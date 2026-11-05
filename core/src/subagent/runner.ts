import type { AgentEvent, AppMode, GeneralPromptContext, ThinkingLevel } from "@ki/shared";
import type { Provider } from "../provider/types.js";
import type { Tool } from "../tools/tool.js";
import type { PermissionGate } from "../perm/gate.js";
import type { ConfirmBroker } from "../agent/confirm.js";
import { AgentLoop } from "../agent/loop.js";
import { Session } from "../session/session.js";

/**
 * 子代理运行器 (v3-0004, ADR-0004):
 * - 模型自主派发 (subagent 工具), 独立上下文 (仅内存会话), 只回结论
 * - 工具全套 - subagent 自身 (禁止嵌套); 权限继承会话级放行 (共享 gate + broker)
 * - 防爆: 轮次上限 + 墙钟超时 + 中断从父循环传播; 子事件经 subagent_event 转发
 */

export const SUBAGENT_MAX_TURNS = 30;
export const SUBAGENT_TIMEOUT_MS = 10 * 60_000; // 10 分钟

export interface SubagentLimits {
  /** 轮次上限 (默认 30) */
  maxTurns?: number;
  /** 墙钟超时毫秒 (默认 10 分钟) */
  timeoutMs?: number;
}

export interface SubagentRunnerOptions {
  workspace: string;
  provider: Provider;
  model: string;
  /** 全量工具提供者 (默认取 builtinTools + MCP; 子代理自动剔除 subagent 自身) */
  getTools: () => Tool[];
  /** 与主循环共享的权限门 (autoApprove 穿透子代理) */
  gate: PermissionGate;
  /** 与主循环共享的确认注册表 (子代理确认汇入同一条 RPC 应答链) */
  broker: ConfirmBroker;
  contextFilesContent: string;
  skillsContent?: string;
  contextWindow?: number;
  thinkingLevel?: ThinkingLevel;
  summarizerModel?: string;
  untrustedWorkspace?: boolean;
  /** codemode (0005): 子循环同步开启代码模式引导 (工具集由父循环透传) */
  codemodeEnabled?: boolean;
  /** 运行模式 (general 子代理继承同一套受限工具与 system prompt) */
  mode?: AppMode;
  /** General: 父循环本轮冻结的上下文 (子代理沿用同一 activeFile) */
  getGeneralContext?: () => GeneralPromptContext | null;
  limits?: SubagentLimits;
  /** 父循环事件出口: 子事件包一层 `subagent_event` (与父卡片 toolCallId 关联) */
  emit: (event: AgentEvent) => void;
}

export interface SubagentRunOptions {
  task: string;
  /** 父卡片 id (subagent 工具调用的 toolCallId) */
  toolCallId: string;
  /** 父调用链的中止信号 (用户中断向子代理传播) */
  signal: AbortSignal;
}

export interface SubagentRunResult {
  conclusion: string | null;
  isError: boolean;
  error?: string;
}

export class SubagentRunner {
  private readonly active = new Set<AgentLoop>();

  constructor(private readonly opts: SubagentRunnerOptions) {}

  /** 中断全部运行中的子代理 (主循环 interrupt 传播) */
  interruptAll(): void {
    for (const child of this.active) child.interrupt();
  }

  async run(run: SubagentRunOptions): Promise<SubagentRunResult> {
    const maxTurns = this.opts.limits?.maxTurns ?? SUBAGENT_MAX_TURNS;
    const timeoutMs = this.opts.limits?.timeoutMs ?? SUBAGENT_TIMEOUT_MS;

    const session = Session.createInMemory(); // 子会话不落盘
    let failure: string | undefined;
    const emit = (event: AgentEvent): void => {
      if (event.type === "error") failure = event.message;
      else if (event.type === "interrupted") failure = failure ?? "子代理已中断";
      this.opts.emit({ type: "subagent_event", toolCallId: run.toolCallId, event });
    };

    const child = new AgentLoop({
      workspace: this.opts.workspace,
      mode: this.opts.mode,
      model: this.opts.model,
      provider: this.opts.provider,
      tools: this.opts.getTools().filter((t) => t.name !== "subagent"), // 禁止嵌套
      gate: this.opts.gate,
      broker: this.opts.broker,
      session,
      contextFilesContent: this.opts.contextFilesContent,
      skillsContent: this.opts.skillsContent,
      emit,
      contextWindow: this.opts.contextWindow,
      thinkingLevel: this.opts.thinkingLevel,
      summarizerModel: this.opts.summarizerModel,
      untrustedWorkspace: this.opts.untrustedWorkspace,
      codemodeEnabled: this.opts.codemodeEnabled,
      maxTurns,
    });

    // 中断/超时: 父信号 + 计时器 → 本地 controller → 子循环 runTurn
    const controller = new AbortController();
    const link = (signal: AbortSignal): void => {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", () => controller.abort(), { once: true });
    };
    link(run.signal);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    this.active.add(child);
    try {
      await child.runTurn(run.task, {
        signal: controller.signal,
        generalContext: this.opts.getGeneralContext?.() ?? null,
      });
      const messages = session.getMessages();
      const last = messages.at(-1);
      const conclusion = last?.role === "assistant" && last.text.trim() ? last.text.trim() : null;
      if (timedOut) {
        return { conclusion, isError: true, error: `子代理执行超时 (${Math.round(timeoutMs / 1000)}s), 已中止` };
      }
      if (failure) return { conclusion, isError: true, error: failure };
      return { conclusion, isError: false };
    } catch (err) {
      return { conclusion: null, isError: true, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
      this.active.delete(child);
    }
  }
}
