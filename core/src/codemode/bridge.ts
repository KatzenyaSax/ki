import type { AgentEvent } from "@ki/shared";
import type { Tool } from "../tools/tool.js";
import type { PermissionGate } from "../perm/gate.js";
import type { ConfirmBroker } from "../agent/confirm.js";
import { executeToolUse, type ToolExecEnv, type ToolExecSession } from "../agent/tool-exec.js";
import { executeCode } from "./executor.js";
import { newId } from "../util/misc.js";

/**
 * codemode 工具桥 (0005): run_code 执行期间, 代码内 tools.* 调用回宿主执行的适配层。
 *
 * - 每个调用走 agent/tool-exec.ts 同一条管线 → 照常过权限门 (read 静默 / 写确认);
 *   确认经共享 ConfirmBroker 汇入 RPC 应答链, 前端弹窗标注 origin="codemode"。
 * - 事件包成 `code_exec_event` 子事件 (结构仿 subagent_event), 前端在 run_code 卡片内渲染。
 * - 调用按到达顺序串行执行 (与主循环 R2-1 一致, 确认不堆叠)。
 * - 代码内禁止再调 run_code (禁递归)。
 */

export interface CodeModeRunnerOptions {
  workspace: string;
  /** 全量工具提供者 (迟绑定: MCP 热更新后取最新) */
  getTools: () => readonly Tool[];
  gate: PermissionGate;
  broker: ConfirmBroker;
  /** 父事件出口 (内核 AgentLoop.emit) */
  emit: (event: AgentEvent) => void;
  /** 当前会话 (resume 会换实例); 用于污染评定与登记, 省略视为未污染 */
  getSession?: () => ToolExecSession | null;
  untrustedWorkspace?: boolean;
  /** 墙钟超时 (默认 60s; 测试可调小) */
  timeoutMs?: number;
}

export interface CodeRunOptions {
  code: string;
  /** run_code 自身的 toolCallId (子事件的父卡片关联键) */
  toolCallId: string;
  turnId?: string;
  messageId?: string;
  /** run_code 工具调用的中止信号 (用户中断/父循环停止传播) */
  signal: AbortSignal;
}

export interface CodeRunResult {
  content: string;
  isError: boolean;
  truncated?: boolean;
}

export class CodeModeRunner {
  constructor(private readonly opts: CodeModeRunnerOptions) {}

  /** 当前工具集 (run_code 描述生成用) */
  get tools(): readonly Tool[] {
    return this.opts.getTools();
  }

  async run(run: CodeRunOptions): Promise<CodeRunResult> {
    const controller = new AbortController();
    const link = (): void => controller.abort();
    if (run.signal.aborted) controller.abort();
    else run.signal.addEventListener("abort", link, { once: true });

    // 挂起确认跟踪: 子进程落定后若还有等待中的确认, 主动按拒绝清掉 (避免弹窗悬空)
    let pendingConfirmId: string | undefined;

    const env: ToolExecEnv = {
      workspace: this.opts.workspace,
      gate: this.opts.gate,
      broker: {
        request: (confirmId) => {
          pendingConfirmId = confirmId;
          return this.opts.broker.request(confirmId);
        },
      },
      untrustedWorkspace: this.opts.untrustedWorkspace,
      // 代码内中间结果不落会话 (主卖点), 但污染状态仍取自当前会话
      getTools: () => this.opts.getTools().filter((t) => t.name !== "run_code"),
      emit: (event) => this.opts.emit({ type: "code_exec_event", toolCallId: run.toolCallId, event }),
      session: this.opts.getSession?.() ?? undefined,
      confirmOrigin: "codemode",
    };

    // 串行化: 代码里 Promise.all 的多个调用按到达顺序执行
    let tail: Promise<void> = Promise.resolve();
    const callTool = (name: string, params: unknown): Promise<{ content: string; isError?: boolean }> => {
      const task = tail.then(async () => {
        const outcome = await executeToolUse(
          env,
          { id: newId(), name, input: params, turnId: run.turnId, messageId: run.messageId },
          controller.signal,
        );
        if (outcome.kind === "unknown") throw new Error(outcome.message);
        if (outcome.kind === "rejected") throw new Error(outcome.message);
        return { content: outcome.result.content, isError: outcome.result.isError };
      });
      tail = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    };

    try {
      const exec = await executeCode({
        code: run.code,
        workspace: this.opts.workspace,
        signal: controller.signal,
        timeoutMs: this.opts.timeoutMs,
        callTool,
      });
      // 落定后: 拒绝遗留确认 + 中止未完成的 fire-and-forget 工具调用
      if (pendingConfirmId) this.opts.broker.resolve(pendingConfirmId, "reject");
      if (!controller.signal.aborted) controller.abort();
      return this.#format(exec);
    } finally {
      run.signal.removeEventListener("abort", link);
    }
  }

  #format(exec: { logs: string; value?: string; error?: string; ok: boolean; timedOut?: boolean; truncated?: boolean }): CodeRunResult {
    const parts: string[] = [];
    const logs = exec.logs.trim();
    if (logs) parts.push(logs);
    if (exec.value !== undefined && exec.value !== "") parts.push(`[返回值]\n${exec.value}`);
    if (exec.error) parts.push(`[代码执行${exec.timedOut ? "超时" : "失败"}]\n${exec.error}`);
    return {
      content: parts.join("\n\n") || "(代码无输出)",
      isError: !exec.ok,
      truncated: exec.truncated,
    };
  }
}
