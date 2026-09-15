import type { ConfirmDecision, ContextSource, SensitiveReason, ToolAccess, ToolName } from "@ki/shared";

/**
 * 权限门 (DECIDED #6, v3-0003): 敏感三态判定。
 *
 *   read      → 只读快速通道, 自动放行
 *   write     → 弹窗确认; "本次会话全部允许" 后 autoApprove 穿透
 *   sensitive → 强制确认: isReadOnly 与 autoApprove 两条快速通道全部失效
 *               (秘密路径 ∨ 工作区外 ∨ 上下文已污染)
 *
 * 确认请求的具体落地 (发 confirm_request 事件 + 等待应答) 由调用方每次注入,
 * 这样权限门不依赖事件通道, 可独立测试。
 */

export interface ConfirmRequestPayload {
  confirmId: string;
  toolCallId: string;
  tool: ToolName;
  summary: string;
  params: unknown;
  /** 敏感确认 (前端据此隐藏"本次会话全部允许") */
  sensitive?: boolean;
  reasons?: SensitiveReason[];
  /** 污染来源提示 (sensitive 因 contaminated 时给出) */
  contextSources?: ContextSource[];
}

export class PermissionGate {
  autoApprove = false;

  /**
   * 返回 "run" 或 "reject"。
   * allow_session 仅在非 sensitive 时转为 autoApprove=true 并放行 (R4-2: 仅当前会话, 不持久化)。
   */
  async check(
    access: ToolAccess,
    payload: Omit<ConfirmRequestPayload, "confirmId">,
    requestConfirm: (req: ConfirmRequestPayload) => Promise<ConfirmDecision>,
  ): Promise<"run" | "reject"> {
    if (access === "read") return "run"; // 只读快速通道
    if (access === "write" && this.autoApprove) return "run"; // 会话级放行 (sensitive 不可穿透)
    const confirmId = crypto.randomUUID();
    const decision = await requestConfirm({ confirmId, ...payload, sensitive: access === "sensitive" || payload.sensitive });
    if (decision === "allow_session" && access !== "sensitive") this.autoApprove = true;
    return decision === "reject" ? "reject" : "run";
  }

  /** 供前端"关闭自动允许" (R4-2: 常驻状态条) 调用 */
  disableAutoApprove(): void {
    this.autoApprove = false;
  }
}
