import type { ConfirmDecision, ToolName } from "@ki/shared";

/**
 * 权限门 (DECIDED #6): 只读工具自动放行; 写工具弹窗确认; 支持会话级放行。
 * 确认请求的具体落地 (发 confirm_request 事件 + 等待应答) 由调用方每次注入,
 * 这样权限门不依赖事件通道, 可独立测试。
 */

export interface ConfirmRequestPayload {
  confirmId: string;
  toolCallId: string;
  tool: ToolName;
  summary: string;
  params: unknown;
}

export class PermissionGate {
  autoApprove = false;

  /**
   * 返回 "run" 或 "reject"。
   * allow_session 在此转为 autoApprove=true 并放行 (R4-2: 仅当前会话, 不持久化)。
   */
  async check(
    isReadOnly: boolean,
    payload: Omit<ConfirmRequestPayload, "confirmId">,
    requestConfirm: (req: ConfirmRequestPayload) => Promise<ConfirmDecision>,
  ): Promise<"run" | "reject"> {
    if (isReadOnly || this.autoApprove) return "run";
    const confirmId = crypto.randomUUID();
    const decision = await requestConfirm({ confirmId, ...payload });
    if (decision === "allow_session") this.autoApprove = true;
    return decision === "reject" ? "reject" : "run";
  }

  /** 供前端"关闭自动允许" (R4-2: 常驻状态条) 调用 */
  disableAutoApprove(): void {
    this.autoApprove = false;
  }
}
