import type { AppMode, LibraryFile, McpServerConfig, ThinkingLevel } from "@ki/shared";

/**
 * 渲染进程 ↔ 主进程 桥接类型 (preload contextBridge 暴露 window.ki)。
 */

/** 单套模型配置 (多 provider 支持; v2) */
export interface ProviderConfig {
  id: string;
  /** 显示名 (小白可读; 留空自动生成) */
  name: string;
  apiKey?: string;
  /** 自定义 API 基地址 (留空 = 官方 Anthropic) */
  baseUrl?: string;
  /** 模型 ID */
  model?: string;
  /** 上下文窗口 (token; 留空 = 按模型名自动推断) */
  contextWindow?: number;
}

export interface KiSettings {
  /** 应用模式 (缺省 general; 老用户原 workspace 保留) */
  mode?: AppMode;
  /** 模型配置列表 (v2: 多配置切换) */
  providers?: ProviderConfig[];
  /** 当前使用的配置 id */
  activeProviderId?: string;
  /** 思考级别 (持久化, 重启后保持; 与 provider 无关) */
  thinkingLevel?: ThinkingLevel;
  /** Tavily 搜索 API key (v2: 配置后用 Tavily, 否则 DuckDuckGo 免 key) */
  tavilyApiKey?: string;
  /** MCP 服务器列表 (v2-② Part2: 内核启动时连接, 保存后热更新) */
  mcpServers?: McpServerConfig[];
  /** codemode 内测 (0005): 启用后工具集加入 run_code (默认关; 切换重启内核) */
  codemode?: boolean;
  /** 工作空间信任声明 (v3-0003): 目录路径 → 是否信任项目配置 (AGENTS.md/.ki/skills) */
  workspaceTrust?: Record<string, boolean>;
  workspace?: string | null;
  // ---- 旧版单配置字段 (仅迁移读, 迁移后删除) ----
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  contextWindow?: number;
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
  /** 渲染进程已订阅事件 — 主进程据此冲掉启动期缓冲的内核事件 (防 hello 丢失导致列表空白) */
  ready(): Promise<void>;
  getSettings(): Promise<KiSettings>;
  setSettings(s: Partial<KiSettings>): Promise<void>;
  /** 打开文件夹选择器, 返回新工作目录或 null */
  pickWorkspace(): Promise<string | null>;
  /** 切换工作空间: 保存设置并重启内核 (渲染层随后 resume) */
  switchWorkspace(path: string): Promise<void>;
  /** 设置工作空间信任 (v3-0003): 保存并重启内核 (项目配置注入与否随之变化) */
  setWorkspaceTrust(path: string, trusted: boolean): Promise<void>;
  // ---- General 模式 (文件库) ----
  /** 切换应用模式 (保存设置 + 重启内核; 调用前渲染层应处理未保存修改) */
  setMode(mode: AppMode): Promise<AppMode>;
  /** 打开原生文件选择器并导入到 KI 文件库; 取消返回 null */
  importFiles(): Promise<LibraryFile[] | null>;
  /** 导出到用户选择的保存位置; 取消/失败返回 false */
  exportFile(fileId: string): Promise<boolean>;
  /** 只读内容 URL: ki-library://content/<fileId>/<revision> */
  getFileContentUrl(fileId: string, revision: number): Promise<string | null>;
  /** 报告未保存修改数量 (主进程退出确认用) */
  setDirtyCount(count: number): Promise<void>;
}
