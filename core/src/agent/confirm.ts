import type { ConfirmDecision, ContextSource, SensitiveReason, ToolName } from "@ki/shared";

/**
 * 挂起确认的注册表 (v3-0004): 主循环与子代理共享同一实例 —
 * RPC 的 confirm_answer / interrupt 无需感知确认来自哪个循环, 统一路由。
 */

export interface BrokerConfirmRequest {
  confirmId: string;
  toolCallId: string;
  tool: ToolName;
  summary: string;
  params: unknown;
  sensitive?: boolean;
  reasons?: SensitiveReason[];
  contextSources?: ContextSource[];
}

export class ConfirmBroker {
  private pending = new Map<string, (d: ConfirmDecision) => void>();

  /** 注册一个挂起确认 (返回 Promise 直到 resolve/rejectAll) */
  request(confirmId: string): Promise<ConfirmDecision> {
    return new Promise<ConfirmDecision>((resolve) => {
      this.pending.set(confirmId, resolve);
    });
  }

  /** RPC confirm_answer 应答 */
  resolve(confirmId: string, decision: ConfirmDecision): void {
    this.pending.get(confirmId)?.(decision);
    this.pending.delete(confirmId);
  }

  /** 中断: 所有挂起确认视为拒绝 (R4-1) */
  rejectAll(): void {
    for (const resolve of this.pending.values()) resolve("reject");
    this.pending.clear();
  }
}
