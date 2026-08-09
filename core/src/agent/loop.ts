import type {
  AgentEvent,
  ConfirmDecision,
  SessionInfo,
  ThinkingLevel,
  PlanningMode,
  ToolName,
  Usage,
} from "@ki/shared";
import type { Provider, ProviderEvent, ProviderMessage, StreamRequest } from "../provider/types.js";
import { ProviderError } from "../provider/types.js";
import { THINKING_BUDGETS } from "../provider/anthropic.js";
import type { Tool } from "../tools/index.js";
import { summarizeToolCall } from "../tools/index.js";
import { PermissionGate } from "../perm/gate.js";
import type { Session } from "../session/session.js";
import { estimateTokens, isAbortError, newId, sleep } from "../util/misc.js";

/**
 * Agent 循环 (docs/design/agent-loop.md):
 * 消息组装 → 调 LLM → 顺序执行工具 (R2-1) → 结果回填 → 循环, 直到模型不再调用工具。
 */

export const MAX_TURNS = 100; // 安全网 (R2-4)
const MAX_RETRIES = 3; // R2-2: API 失败指数退避重试
const COMPACT_THRESHOLD = 0.85; // R3-1: 接近上限主动压缩
const COMPACT_KEEP_RATIO = 0.3; // R3-2: 保留最近 30%

export interface AgentLoopOptions {
  workspace: string;
  model: string; // 主模型 (R6-3: 默认 sonnet)
  provider: Provider;
  tools: Tool[];
  gate: PermissionGate;
  session: Session | null;
  contextFilesContent: string; // AGENTS.md 拼接结果
  emit: (event: AgentEvent) => void;
  contextWindow?: number;
  /** 测试用: 覆盖默认轮次上限 (默认 MAX_TURNS=100) */
  maxTurns?: number;
  /** 测试用: 重试初始延迟 (默认 1000ms) */
  retryDelayMs?: number;
  /** 初始思考级别 (默认 medium) */
  thinkingLevel?: ThinkingLevel;
  /** 摘要模型 (默认 haiku 便宜档; 可配置主模型) */
  summarizerModel?: string;
  /** 计划模式 (默认 auto: 计划调用自判断) */
  planningMode?: PlanningMode;
  /** 计划模型 (默认主模型; 可配置 haiku 等) */
  plannerModel?: string;
}

export class AgentLoop {
  private abort = new AbortController();
  private busy = false;
  private usage: Usage = { inputTokens: 0, outputTokens: 0 };
  private pendingConfirms = new Map<string, (d: ConfirmDecision) => void>();
  private compactedThisTurn = false;
  private thinkingLevel: ThinkingLevel = "medium";
  private lastInput = 0; // 最近一次调用的输入规模 (当前上下文占用)
  private hasCompacted = false; // 会话级: 已压缩过不再触发 (视图已变小)
  private pendingPlan: { turnId: string; resolve: (approved: boolean) => void } | null = null;
  private planText: string | null = null; // 已确认计划 (注入系统提示)
  private planningMode: PlanningMode = "auto";

  constructor(private readonly opts: AgentLoopOptions) {
    this.thinkingLevel = opts.thinkingLevel ?? "medium";
    this.planningMode = opts.planningMode ?? "auto";
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get session(): Session | null {
    return this.opts.session;
  }

  /** 内部统一取会话 (runTurn 已保证非空) */
  get #session(): Session {
    if (!this.opts.session) throw new Error("no session");
    return this.opts.session;
  }

  setSession(session: Session): void {
    this.opts.session = session;
    // 用量以持久化总账为基线 (重启后从 JSONL 恢复)
    this.usage = session.getUsage();
    this.compactedThisTurn = false;
    this.hasCompacted = session.getSummary() !== null; // 重启后摘要视图已恢复 → 不再触发
    this.planText = null;
  }

  /** R2-3: 用户中断 — 中止 LLM 请求, 杀 bash 子进程; 挂起的确认/计划等同拒绝 (R4-1) */
  interrupt(): void {
    this.abort.abort();
    for (const resolve of this.pendingConfirms.values()) resolve("reject");
    this.pendingConfirms.clear();
    if (this.pendingPlan) {
      this.pendingPlan.resolve(false);
      this.pendingPlan = null;
    }
  }

  /** R4-1: 确认应答 (由 RPC 层调用) */
  resolveConfirm(confirmId: string, decision: ConfirmDecision): void {
    this.pendingConfirms.get(confirmId)?.(decision);
    this.pendingConfirms.delete(confirmId);
  }

  /** R4-2: 会话级放行开关 (前端常驻状态条) */
  setAutoApprove(on: boolean): void {
    this.opts.gate.autoApprove = on;
    this.emit({ type: "auto_approve", on });
  }

  /** 思考级别: 影响下一次生成的 thinking 预算 */
  setThinking(level: ThinkingLevel): void {
    this.thinkingLevel = level;
  }

  /** 计划模式: auto (自判断) / always (总是计划) / off (关闭) */
  setPlanningMode(mode: PlanningMode): void {
    this.planningMode = mode;
  }

  /** 计划确认 (由 RPC 层调用); 拒绝 = 终止本轮 */
  resolvePlan(turnId: string, approved: boolean): void {
    if (this.pendingPlan?.turnId === turnId) {
      this.pendingPlan.resolve(approved);
      this.pendingPlan = null;
    }
  }

  /** 上下文窗口 (模型目录网络刷新后更新) */
  setContextWindow(n: number): void {
    this.opts.contextWindow = n;
    this.#emitSessionInfo();
  }

  async runTurn(userText: string): Promise<void> {
    if (this.busy) throw new Error("agent busy");
    if (!this.opts.session) throw new Error("no session"); // RPC 层保证: prompt 前已建会话
    this.busy = true;
    this.abort = new AbortController();
    const turnId = newId();
    const userMessageId = newId();

    this.emit({ type: "agent_start", turnId, userMessageId });
    this.#session.appendUser(userText, userMessageId);
    if (this.#session.title === "新会话") {
      this.#session.setTitle(userText.replace(/\s+/g, " ").slice(0, 40));
    }
    this.#emitSessionInfo();

    // 计划模式: 复杂任务先出计划并等待确认 (v2-④)
    if (this.planningMode !== "off") {
      const plan = await this.#maybePlan(userText, turnId);
      if (!plan) return; // 计划被拒绝 → 本轮终止 (已 emit interrupted)
    }

    try {
      await this.#loop(turnId);
    } catch (err) {
      if (isAbortError(err)) {
        // 中断的流式场景已在 #loop 内处理; 此处兜底
        this.emit({ type: "interrupted", turnId });
      } else if (err instanceof ProviderError) {
        this.emit({
          type: "error",
          code: err.code,
          message: err.message,
          retryable: err.retryable,
          turnId,
        });
      } else {
        this.emit({
          type: "error",
          code: "internal",
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
          turnId,
        });
      }
    } finally {
      this.busy = false;
      // 每轮结束上报用量 (前端展示上下文占用)
      this.#emitSessionInfo();
    }
  }

  // ============ 内部 ============

  async #loop(turnId: string): Promise<void> {
    const maxTurns = this.opts.maxTurns ?? MAX_TURNS;
    for (let turns = 0; turns < maxTurns; turns++) {
      await this.#maybeCompact();
      const request = this.#buildRequest();
      const assistantMessageId = newId();
      const toolUses: { id: string; name: string; input: unknown }[] = [];
      let partialText = "";

      const stream = this.#streamWithRetry(request);
      let partialThinking = "";
      try {
        for await (const ev of stream) {
          if (ev.type === "text") {
            partialText += ev.delta;
            this.emit({ type: "message_delta", turnId, messageId: assistantMessageId, delta: ev.delta });
          } else if (ev.type === "thinking") {
            partialThinking += ev.delta;
            this.emit({ type: "thinking_delta", turnId, messageId: assistantMessageId, delta: ev.delta });
          } else if (ev.type === "tool_use") {
            toolUses.push(ev);
          } else if (ev.type === "usage") {
            this.usage = {
              inputTokens: this.usage.inputTokens + ev.usage.inputTokens,
              outputTokens: this.usage.outputTokens + ev.usage.outputTokens,
              cacheRead: (this.usage.cacheRead ?? 0) + (ev.usage.cacheRead ?? 0),
              cacheWrite: (this.usage.cacheWrite ?? 0) + (ev.usage.cacheWrite ?? 0),
            };
            // 最近一次调用的输入规模 = 该次调用上报的 input + cacheRead
            this.lastInput = ev.usage.inputTokens + (ev.usage.cacheRead ?? 0);
          }
        }
      } catch (err) {
        if (isAbortError(err)) {
          // R2-3: 中断 — 已生成部分保留并标记"已中断" (含思考过程)
          if (partialText.trim() || partialThinking.trim()) {
            this.#session.appendAssistant(assistantMessageId, partialText, [], true, partialThinking || undefined);
          }
          this.emit({ type: "interrupted", turnId, partialMessage: partialText || undefined });
          return;
        }
        throw err;
      }

      // 流式结束: 文本完成 (无论本轮是否有工具调用)
      this.emit({ type: "message_complete", turnId, messageId: assistantMessageId });

      if (toolUses.length === 0) {
        // 主终止条件: 模型不再调用工具
        if (partialText.trim() || partialThinking.trim()) {
          this.#session.appendAssistant(assistantMessageId, partialText, [], false, partialThinking || undefined);
        }
        // 用量增量落盘 (重启后上下文占用不重置)
        this.#persistUsage();
        this.emit({ type: "agent_done", turnId, usage: this.usage });
        this.#emitSessionInfo();
        return;
      }

      // 顺序执行工具 (R2-1)
      this.#session.appendAssistant(
        assistantMessageId,
        partialText,
        toolUses.map((tu) => ({
          id: tu.id,
          tool: tu.name as ToolName,
          params: tu.input,
          summary: summarizeToolCall(tu.name as ToolName, tu.input),
        })),
        false,
        partialThinking || undefined,
      );
      for (const tu of toolUses) {
        await this.#executeTool(turnId, tu);
      }
    }
    this.emit({
      type: "error",
      code: "api",
      message: `超过最大轮次上限 (${maxTurns}), 已停止`,
      retryable: false,
      turnId,
    });
  }

  async #executeTool(
    turnId: string,
    tu: { id: string; name: string; input: unknown },
  ): Promise<void> {
    const tool = this.opts.tools.find((t) => t.name === tu.name);
    const summary = summarizeToolCall(tu.name as ToolName, tu.input);

    if (!tool) {
      this.emit({
        type: "tool_call",
        turnId,
        toolCallId: tu.id,
        tool: tu.name as ToolName,
        params: tu.input,
        summary,
      });
      this.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: "failed", error: "未知工具" });
      this.#session.appendToolResult(tu.id, `未知工具: ${tu.name}`, { isError: true });
      return;
    }

    this.emit({ type: "tool_call", turnId, toolCallId: tu.id, tool: tool.name, params: tu.input, summary });

    const decision = await this.opts.gate.check(
      tool.isReadOnly,
      {
        toolCallId: tu.id,
        tool: tool.name,
        summary,
        params: tu.input,
      },
      (req) => this.#confirm(req, turnId),
    );
    if (decision === "reject") {
      // R4-1: 拒绝不当作错误 (不触发重试)
      this.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: "rejected" });
      this.#session.appendToolResult(tu.id, "用户拒绝了该操作", { rejected: true });
      return;
    }

    this.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: "running" });
    try {
      const result = await tool.execute(tu.input, {
        cwd: this.opts.workspace,
        signal: this.abort.signal,
      });
      this.emit({
        type: "tool_status",
        turnId,
        toolCallId: tu.id,
        status: result.isError ? "failed" : "done",
      });
      this.emit({
        type: "tool_result",
        turnId,
        toolCallId: tu.id,
        content: result.content,
        truncated: result.truncated,
      });
      this.#session.appendToolResult(tu.id, result.content, {
        truncated: result.truncated,
        isError: result.isError,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emit({ type: "tool_status", turnId, toolCallId: tu.id, status: "failed", error: message });
      this.emit({ type: "tool_result", turnId, toolCallId: tu.id, content: message });
      this.#session.appendToolResult(tu.id, message, { isError: true });
    }
  }

  // ---- 确认 (R4-1): 发事件 + 注册挂起应答; allow_session 时通知前端状态条 (R4-2) ----

  #confirm(
    req: { confirmId: string; toolCallId: string; tool: ToolName; summary: string; params: unknown },
    turnId: string,
  ): Promise<ConfirmDecision> {
    this.emit({
      type: "tool_status",
      turnId,
      toolCallId: req.toolCallId,
      status: "waiting_confirm",
    });
    this.emit({ type: "confirm_request", ...req });
    return new Promise<ConfirmDecision>((resolve) => {
      this.pendingConfirms.set(req.confirmId, (d) => {
        if (d === "allow_session") this.emit({ type: "auto_approve", on: true });
        resolve(d);
      });
    });
  }

  #buildRequest(): StreamRequest {
    return {
      system: this.#buildSystemPrompt(),
      messages: this.#toProviderMessages(),
      tools: this.opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
      model: this.opts.model,
      signal: this.abort.signal,
      thinking: { enabled: this.thinkingLevel !== "off", budget: THINKING_BUDGETS[this.thinkingLevel] ?? 0 },
    };
  }

  /** 会话语义视图 → Provider 消息 (assistant 的 tool_use 后紧跟 tool_result 的 user 消息); 使用上下文视图 (摘要截断) */
  #toProviderMessages(): ProviderMessage[] {
    const out: ProviderMessage[] = [];
    for (const msg of this.#session.getContextMessages()) {
      if (msg.role === "user") {
        out.push({ role: "user", content: [{ type: "text", text: msg.text }] });
        continue;
      }
      const content: ProviderMessage["content"] = [];
      if (msg.text.trim()) content.push({ type: "text", text: msg.text });
      for (const tc of msg.toolCalls) {
        content.push({ type: "tool_use", id: tc.id, name: tc.tool, input: tc.params });
      }
      out.push({ role: "assistant", content });
      // 该 assistant 消息的所有 tool_result 合并为紧随其后的单条 user 消息 (API 硬性要求)
      const results = msg.toolCalls.filter((tc) => tc.result);
      if (results.length > 0) {
        out.push({
          role: "user",
          content: results.map((tc) => ({
            type: "tool_result",
            tool_use_id: tc.id,
            content: tc.result!.content,
            is_error: tc.result!.isError,
          })),
        });
      }
    }
    return out;
  }

  // ---- 计划模式 (v2-④): 轻量计划调用 → 确认 → 注入执行 ----

  /** 返回 true = 继续执行; false = 计划被拒, 本轮终止 */
  async #maybePlan(userText: string, turnId: string): Promise<boolean> {
    const mode = this.planningMode;
    if (mode === "off") return true;

    let plan: string | null = null;
    try {
      plan = await this.#generatePlan(userText, mode === "always");
    } catch {
      plan = null; // 计划调用失败不阻塞任务
    }
    if (!plan) return true; // auto 模式判定无需计划

    // 等待用户确认 (无限挂起, 中断=拒绝)
    const approved = await new Promise<boolean>((resolve) => {
      this.pendingPlan = { turnId, resolve };
      this.emit({ type: "plan_proposed", turnId, plan });
    });
    if (!approved) {
      this.emit({ type: "interrupted", turnId, partialMessage: `计划被拒绝: ${plan.slice(0, 60)}…` });
      return false;
    }
    // 确认: 计划作为 assistant 消息落盘 (resume 后仍在上下文) + 注入系统提示
    this.#session.appendAssistant(newId(), `[计划]\n${plan}`, []);
    this.planText = plan;
    return true;
  }

  /** 计划调用: auto 模式判断是否需要计划; always 模式强制输出计划 (thinking off, 轻量) */
  async #generatePlan(userText: string, force: boolean): Promise<string | null> {
    const system = force
      ? "你是任务规划器。把用户请求拆解为分步执行计划，每行一步，标注涉及的文件路径。只输出计划正文，不要其他说明。"
      : "你是任务规划器。判断用户的请求是否需要分步执行（涉及多个文件、多步骤、或需要先探查再动手的任务）。" +
        "如果需要：输出分步计划，每行一步，标注涉及的文件路径。" +
        "如果任务很简单（单文件读取、简短问答、单一操作）：只输出四个字：无需计划。";
    let text = "";
    const req: StreamRequest = {
      system,
      messages: [{ role: "user", content: [{ type: "text", text: `工作目录: ${this.opts.workspace}\n\n任务: ${userText}` }] }],
      tools: [],
      model: this.opts.plannerModel ?? this.opts.model,
      signal: this.abort.signal,
      thinking: { enabled: false, budget: 0 },
    };
    for await (const ev of this.#streamWithRetry(req)) {
      if (ev.type === "text") text += ev.delta;
    }
    const trimmed = text.trim();
    if (!trimmed) return null;
    if (!force && trimmed.includes("无需计划")) return null;
    return trimmed;
  }

  #buildSystemPrompt(): string {
    // 工具一行式描述 (pi 风格 promptSnippet)
    const toolLines = this.opts.tools.map((t) => `- ${t.name}: ${t.snippet}`).join("\n");
    // 上下文文件: XML 包裹 (path 标注, pi 风格 project_instructions)
    const contextFiles = this.opts.contextFilesContent.trim()
      ? `\n\n<project_context>\n${this.opts.contextFilesContent.trim()}\n</project_context>`
      : "";
    // 已确认计划: 严格按步骤执行
    const planSection = this.planText
      ? `\n\n[已确认计划 — 严格按步骤执行, 不要跳过或合并步骤, 每完成一步核对下一步]\n${this.planText}`
      : "";
    return [
      "You are an expert coding assistant running inside ki, a desktop coding agent.",
      "You help users by reading files, executing commands, editing code, and writing new files.",
      "The user may be non-technical — explain your operations in plain language.",
      "",
      "Available tools:",
      toolLines,
      "",
      "Guidelines:",
      "- Use read to examine files instead of cat or sed.",
      "- Use write only for new files or complete rewrites; use edit for partial changes.",
      "- Be concise in your responses.",
      "- Show file paths clearly when working with files.",
      "- Don't guess file contents; read first when unsure.",
      "- Read-only tools (read/grep/find/ls) run automatically; write operations (write/edit/bash) ask the user for confirmation.",
      "- If the user rejects an operation, don't retry the same operation — change approach or explain why it's needed.",
      "- Follow the user's language; summarize what you did when the task is done.",
      "- Only operate on files inside the working directory.",
      contextFiles,
      planSection,
      "",
      `Current working directory: ${this.opts.workspace.replace(/\\/g, "/")}`,
    ].join("\n");
  }

  #emitSessionInfo(): void {
    if (!this.opts.session) return;
    const info: SessionInfo = this.opts.session.toInfo();
    this.emit({
      type: "session_info",
      sessionId: info.id,
      title: info.title,
      sessionFile: info.sessionFile,
      usage: info.usage,
      lastInput: info.lastInput,
      contextWindow: this.opts.contextWindow ?? 200_000,
    });
  }

  /** 将本轮的用量增量持久化 (绝对值 - 上次落盘基线); 同时落上下文快照 */
  #persistUsage(): void {
    const baseline = this.#session.getUsage();
    const delta = {
      inputTokens: Math.max(0, this.usage.inputTokens - baseline.inputTokens),
      outputTokens: Math.max(0, this.usage.outputTokens - baseline.outputTokens),
      cacheRead: Math.max(0, (this.usage.cacheRead ?? 0) - (baseline.cacheRead ?? 0)),
      cacheWrite: Math.max(0, (this.usage.cacheWrite ?? 0) - (baseline.cacheWrite ?? 0)),
    };
    this.#session.appendUsage(delta);
    this.#session.appendContextSnapshot(this.lastInput);
    // 内存与持久化对齐
    this.usage = this.#session.getUsage();
  }

  private emit(event: AgentEvent): void {
    this.opts.emit(event);
  }

  // ---- 重试 (R2-2): 指数退避, 最多 3 次; 已产生输出的错误不重试 (避免重复文本) ----

  async *#streamWithRetry(req: StreamRequest): AsyncGenerator<ProviderEvent> {
    let attempt = 0;
    let delay = this.opts.retryDelayMs ?? 1000;
    for (;;) {
      let yielded = false;
      try {
        for await (const ev of this.opts.provider.stream(req)) {
          yielded = true;
          yield ev;
        }
        return;
      } catch (err) {
        if (err instanceof ProviderError && err.retryable && !yielded && attempt < MAX_RETRIES - 1) {
          attempt++;
          await sleep(delay);
          delay *= 2;
          continue;
        }
        throw err;
      }
    }
  }

  // ---- compaction (R3): 85% 主动触发; 摘要路径 (haiku) + 兜底截断 (R3-4) ----

  async #maybeCompact(): Promise<void> {
    if (this.compactedThisTurn || this.hasCompacted) return;
    const window = this.opts.contextWindow ?? 200_000;
    // 用最近一次调用的真实输入规模 (优先) 或文本估算; 压缩后视图变小, 不再重复触发
    const est = this.lastInput > 0 ? this.lastInput : this.#estimateTokens();
    if (est < window * COMPACT_THRESHOLD) return;

    this.compactedThisTurn = true;
    this.hasCompacted = true;
    this.emit({ type: "compaction", state: "started" });

    const messages = this.#session.getMessages();
    // 保留最近 ~30% 窗口的完整回合 (R3-2), 从尾部往回累计
    let keepFrom = 0;
    let keptTokens = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      keptTokens += this.#estimateMessages([messages[i]!]);
      if (keptTokens >= window * COMPACT_KEEP_RATIO) {
        keepFrom = i;
        break;
      }
    }
    const oldMessages = messages.slice(0, keepFrom);
    const foldedTurns =
      messages.filter((m) => m.role === "user").length -
      messages.slice(keepFrom).filter((m) => m.role === "user").length;

    // 摘要路径 (R3-3): haiku 结构化摘要; 失败/中断/空 → 兜底截断 (R3-4)
    let summary: string | null = null;
    try {
      summary = await this.#summarize(oldMessages);
    } catch {
      summary = null; // 摘要失败 → 截断兜底
    }
    if (!summary || !summary.trim()) {
      summary = "早期对话内容已省略（摘要生成失败）。如需要相关信息，请向用户询问。";
    }
    this.#session.setSummary(summary, keepFrom);
    this.emit({
      type: "compaction",
      state: "completed",
      foldedTurns,
      summary: summary.startsWith("早期对话内容已省略") ? "早期内容已省略 (兜底截断)" : "早期内容已压缩为摘要",
    });
    // 视图已截断: 后续调用输入变小, 上下文占用自然回落
  }

  /** 摘要调用: 旧消息文本化 → haiku 生成结构化摘要 (thinking 关闭, 可中断) */
  async #summarize(oldMessages: import("@ki/shared").SessionMessage[]): Promise<string | null> {
    if (oldMessages.length === 0) return null;
    // 文本化, 工具调用折叠为计数, 限制长度 (摘要模型不需要全部细节)
    let toolCalls = 0;
    let toolResults = 0;
    const parts = oldMessages.map((m) => {
      if (m.role === "user") return `用户: ${m.text}`;
      toolCalls += m.toolCalls.length;
      toolResults += m.toolCalls.filter((t) => t.result).length;
      const text = m.text.trim() ? m.text : "(工具调用轮次)";
      return `助手: ${text}`;
    });
    let body = parts.join("\n\n");
    if (body.length > 60_000) body = body.slice(0, 60_000) + "\n...(截断)";
    body += `\n\n[统计] 工具调用 ${toolCalls} 次, 已返回结果 ${toolResults} 次。`;

    const system =
      "你是对话摘要器。把用户的对话历史压缩成结构化中文摘要，保留：用户意图、关键决策、已完成/未完成事项、涉及的文件路径。" +
      "工具调用细节不要逐字保留，折叠为计数。摘要控制在 300 字以内，只输出摘要正文。";
    const model = this.opts.summarizerModel ?? "haiku";
    let text = "";
    for await (const ev of this.opts.provider.stream({
      system,
      messages: [{ role: "user", content: [{ type: "text", text: body }] }],
      tools: [],
      model,
      signal: this.abort.signal,
      thinking: { enabled: false, budget: 0 },
    })) {
      if (ev.type === "text") text += ev.delta;
    }
    return text.trim() || null;
  }

  #estimateTokens(): number {
    return this.#estimateMessages(this.#session.getMessages());
  }

  #estimateMessages(
    messages: { role: string; text: string; toolCalls?: { params: unknown; result?: { content: string } }[] }[],
  ): number {
    let tokens = 0;
    for (const m of messages) {
      tokens += estimateTokens(m.text);
      for (const tc of m.toolCalls ?? []) {
        tokens += estimateTokens(JSON.stringify(tc.params));
        if (tc.result) tokens += estimateTokens(tc.result.content);
      }
    }
    return tokens + this.usage.inputTokens + this.usage.outputTokens;
  }
}
