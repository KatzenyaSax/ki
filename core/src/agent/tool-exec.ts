import type { AgentEvent, ConfirmDecision, ContextSource, FileChange, GeneralPromptContext, ToolName } from "@ki/shared";
import type { Tool, ToolResult } from "../tools/tool.js";
import { summarizeToolCall } from "../tools/index.js";
import type { ConfirmRequestPayload, PermissionGate } from "../perm/gate.js";
import { assessToolCall } from "../security/policy.js";

/**
 * 工具执行管线 (v3-0005 从 AgentLoop#executeTool 提取):
 * 权限评定 → 确认 (ConfirmBroker) → 执行 → 事件与会话回填。
 *
 * 主循环与 codemode 代码内调用共用这一条路径 —— "代码内每次调用回宿主过权限门"的落点，
 * 避免两套实现漂移导致绕过。调用方通过 `emit` 决定事件形态:
 * 顶层直发 AgentEvent; codemode 包成 `code_exec_event` 子事件。
 *
 * `session` 省略时不落会话 (codemode 代码内调用的中间结果不进上下文);
 * 污染评定与登记仍依赖调用方传入的会话句柄 (省略则视为未污染)。
 */

export interface ToolExecSession {
  isContaminated(): boolean;
  getTaintSources(): ContextSource[];
  appendTaint(sources: ContextSource[]): void;
  appendToolResult(
    toolUseId: string,
    content: string,
    opts?: { truncated?: boolean; isError?: boolean; rejected?: boolean; changes?: FileChange[] },
  ): void;
}

/** 确认注册表最小依赖 — ConfirmBroker 结构上满足; codemode 可注入跟踪代理 */
export interface ConfirmRequestSink {
  request(confirmId: string): Promise<ConfirmDecision>;
}

export interface ToolExecEnv {
  workspace: string;
  gate: PermissionGate;
  broker: ConfirmRequestSink;
  untrustedWorkspace?: boolean;
  /** 延迟取工具集 (MCP 热更新后仍取全量) */
  getTools: () => readonly Tool[];
  /** 原始事件出口 (顶层工具即 AgentLoop.emit; 代码内调用包 code_exec_event) */
  emit: (event: AgentEvent) => void;
  /** 会话记账; 省略 = 中间结果不落会话 (codemode) */
  session?: ToolExecSession;
  /** General 模式: 本轮冻结的上下文快照 (tools 的缺省 fileId / 工作表) */
  getGeneralContext?: () => GeneralPromptContext | null;
  /** 确认来源标记 (code_exec_event 内层调用; 弹窗据此标注"来自 codemode") */
  confirmOrigin?: "codemode";
}

export interface ToolUseRef {
  id: string;
  name: string;
  input: unknown;
  /** 顶层调用: 所属轮次与助手消息 id (子事件也带上, 供前端定位) */
  turnId?: string;
  messageId?: string;
}

export type ToolUseOutcome =
  | { kind: "result"; result: ToolResult }
  | { kind: "rejected"; message: string }
  | { kind: "unknown"; message: string };

export async function executeToolUse(env: ToolExecEnv, tu: ToolUseRef, signal: AbortSignal): Promise<ToolUseOutcome> {
  // 查找对应的工具
  const tool = env.getTools().find((t) => t.name === tu.name);
  // 生成工具调用摘要
  const summary = summarizeToolCall(tu.name as ToolName, tu.input);
  // 工具调用所属轮次 (顶层调用必有; 子事件可省略)
  const turnId = tu.turnId ?? "";

  // 工具不存在 → 直接失败
  if (!tool) {
    env.emit({
      type: "tool_call",
      turnId,
      toolCallId: tu.id,
      messageId: tu.messageId ?? "",
      tool: tu.name as ToolName,
      params: tu.input,
      summary,
    });
    env.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: "failed", error: "未知工具" });
    env.session?.appendToolResult(tu.id, `未知工具: ${tu.name}`, { isError: true });
    return { kind: "unknown", message: `未知工具: ${tu.name}` };
  }

  //工具存在 → 发出工具调用事件 (前端可显示工具调用意图)
  env.emit({
    type: "tool_call",
    turnId,
    toolCallId: tu.id,
    messageId: tu.messageId ?? "",
    tool: tool.name,
    params: tu.input,
    summary,
  });

  // v3-0003 安全评定: 敏感判定 = 秘密路径 ∨ 工作区外 ∨ 上下文已污染
  const isReadOnly = typeof tool.isReadOnly === "function" ? tool.isReadOnly(tu.input) : tool.isReadOnly;
  const assessment = assessToolCall({
    toolName: tool.name,
    isReadOnly,
    params: tu.input,
    workspace: env.workspace,
    contaminated: env.session?.isContaminated() ?? false,
    untrustedWorkspace: env.untrustedWorkspace,
  });
  const confirmPayload: Omit<ConfirmRequestPayload, "confirmId"> = {
    toolCallId: tu.id,
    tool: tool.name,
    summary,
    params: tu.input,
    ...(assessment.access === "sensitive"
      ? {
          sensitive: true,
          reasons: assessment.reasons,
          contextSources: assessment.reasons.includes("contaminated") ? env.session?.getTaintSources() : undefined,
        }
      : {}),
    ...(env.confirmOrigin ? { origin: env.confirmOrigin } : {}),
  };
  const wasAutoApprove = env.gate.autoApprove;

  //需要用户在前端确认 → 发出确认请求事件 (前端可弹窗)
  const decision = await env.gate.check(assessment.access, confirmPayload, (req) => {
    env.emit({ type: "tool_status", turnId, toolCallId: req.toolCallId, status: "waiting_confirm" });
    env.emit({ type: "confirm_request", ...req });
    return env.broker.request(req.confirmId);
  });
  if (!wasAutoApprove && env.gate.autoApprove) {
    // allow_session 生效 (sensitive 不生效 — 由权限门保证)
    env.emit({ type: "auto_approve", on: true });
  }
  if (decision === "reject") {
    env.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: "rejected" });
    env.session?.appendToolResult(tu.id, "用户拒绝了该操作", { rejected: true });
    return { kind: "rejected", message: "用户拒绝了该操作" };
  }

  //到此，工具已存在、权限已评定、用户已确认 → 执行工具
  env.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: "running" });
  try {
    const result = await tool.execute(tu.input, {
      cwd: env.workspace,
      signal,
      toolCallId: tu.id,
      turnId: tu.turnId,
      messageId: tu.messageId,
      generalContext: env.getGeneralContext?.() ?? null,
    });

    // 污染登记 (v3-0003): 工具自带来源 (web/MCP) + 评定出的路径来源 (仅成功读入时)
    const sources = [...(result.contextSources ?? []), ...(result.isError ? [] : assessment.taint)];
    if (sources.length > 0) env.session?.appendTaint(sources);
    env.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: result.isError ? "failed" : "done" });
    env.emit({
      type: "tool_result",
      turnId,
      toolCallId: tu.id,
      content: result.content,
      truncated: result.truncated,
      ...(result.changes && result.changes.length > 0 ? { changes: result.changes } : {}),
    });

    //回填工具结果到session本地 (供后续轮次使用; changes 一并持久化供 resume/Diff)
    env.session?.appendToolResult(tu.id, result.content, {
      truncated: result.truncated,
      isError: result.isError,
      changes: result.changes,
    });
    return { kind: "result", result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    env.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: "failed", error: message });
    env.emit({ type: "tool_result", turnId, toolCallId: tu.id, content: message });
    env.session?.appendToolResult(tu.id, message, { isError: true });
    return { kind: "result", result: { content: message, isError: true } };
  }
}
