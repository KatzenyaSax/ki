import type { ThinkingLevel, PlanningMode } from "@ki/shared";

/**
 * 渲染进程 ↔ 主进程 桥接类型 (preload contextBridge 暴露 window.ki)。
 */

export interface KiSettings {
  apiKey?: string;
  /** 自定义 API 基地址 (留空 = 官方 Anthropic) */
  baseUrl?: string;
  /** 模型 ID (可自定义, 如 claude-sonnet-4-5 / 其他兼容模型) */
  model?: string;
  /** 上下文窗口大小 (token; 留空 = 按模型名自动推断) */
  contextWindow?: number;
  /** 思考级别 (持久化, 重启后保持) */
  thinkingLevel?: ThinkingLevel;
  /** 计划模式 (持久化: auto/always/off) */
  planningMode?: PlanningMode;
  workspace?: string | null;
}

export type KernelStatus =
  | "no_api_key" // 未配置 API key, 内核未启动
  | "starting"
  | "running"
  | "restarting"
  | "stopped"
  | "failed";

export interface KiBridge {
  /** 向内核 RPC 发送请求 (prompt/confirm_answer/interrupt/...) */
  send(msg: unknown): Promise<unknown>;
  /** 订阅内核事件流 (AgentEvent), 返回取消订阅函数 */
  onEvent(cb: (msg: unknown) => void): () => void;
  /** 订阅内核进程状态, 返回取消订阅函数 */
  onStatus(cb: (status: KernelStatus, detail?: string) => void): () => void;
  getSettings(): Promise<KiSettings>;
  setSettings(s: Partial<KiSettings>): Promise<void>;
  /** 打开文件夹选择器, 返回新工作目录或 null */
  pickWorkspace(): Promise<string | null>;
  /** 切换工作空间: 保存设置并重启内核 (渲染层随后 resume) */
  switchWorkspace(path: string): Promise<void>;
}
