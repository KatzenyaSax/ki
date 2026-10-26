import type { ToolStatus } from "@ki/shared";
import { Icon } from "./Icon.js";

/** 工具状态: 文案 + 图标 (工具卡片 / 右侧执行面板共用) */

export const STATUS_LABEL: Record<ToolStatus, string> = {
  queued: "排队中",
  waiting_confirm: "等待确认",
  running: "运行中",
  done: "完成",
  failed: "失败",
  rejected: "已拒绝",
};

export function StatusGlyph({ status, size = 14 }: { status: ToolStatus; size?: number }) {
  switch (status) {
    case "running":
      return <span className="spinner tiny" />;
    case "queued":
      return <Icon name="clock" size={size} className="st-queued" />;
    case "waiting_confirm":
      return <Icon name="help" size={size} className="st-wait" />;
    case "done":
      return <Icon name="check" size={size} className="st-done" />;
    case "failed":
      return <Icon name="x" size={size} className="st-fail" />;
    case "rejected":
      return <Icon name="ban" size={size} className="st-reject" />;
  }
}
