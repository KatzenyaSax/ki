# 协议 Schema — AgentEvent 与 RPC 消息 (v0.2)

> 对应架构: ARCHITECTURE.md (RPC 一等公民, ADR-0001)。分帧: JSONL, LF 唯一分隔符 (R5-1)。
> 后续增补: `auto_approve` 事件 (R4-2 状态条) 与 `set_auto_approve` 请求, 已入 v0.1 类型。
> v3 增补: `confirm_request` 敏感字段 (0003) 与 `subagent_event` 转发 (0004)。
> v3-0005 增补: `code_exec_event` 转发 (codemode) 与 `confirm_request.origin` 来源标记。
> 线格式: 每行一个 JSON 对象, `type` 为判别字段, 扁平结构 (与 pi RPC 同构)。

## 握手

```jsonc
// 内核启动, 首条消息 (仅一次)
{ "type": "hello", "version": "1.0", "cwd": "/path", "sessionFile": "/path/s.jsonl",
  "contextWindow": 200000, "trusted": true }

// 前端回复
{ "type": "hello_ack", "version": "1.0" }
// 版本不匹配: 只警告不阻塞 (R5-3)
```

`trusted` (v3-0003): 工作空间信任状态; false 时项目级上下文文件与项目技能未注入 (仅展示), UI 显示未信任横幅。
`capabilities` (v3-0005): 内核启用的可选能力清单; 含 `"codemode"` 表示以 `--codemode` 启动 (工具集含 run_code)。

## AgentEvent (内核→前端, 单向推送)

```typescript
type ToolName = "read" | "write" | "edit" | "bash" | "grep" | "find" | "ls"

type AgentEvent =
  // 一轮开始
  | { type: "agent_start"; turnId: string; userMessageId: string }
  // 流式文本增量 (token 级, 前端拼接渲染; R5-2: 协议层不节流)
  | { type: "message_delta"; turnId: string; messageId: string; delta: string }
  // 流式思考过程增量 (extended thinking; 前端按 messageId 累积, 默认折叠展示; 随 assistant 消息持久化)
  | { type: "thinking_delta"; turnId: string; messageId: string; delta: string }
  | { type: "message_complete"; turnId: string; messageId: string }

  // 工具调用: 卡片单一事实源 (R6-2)
  | { type: "tool_call"; turnId: string; toolCallId: string; messageId: string;
      tool: ToolName; params: unknown; summary: string }      // summary = 大白话动作, 卡片标题
                                                             // messageId: 发起调用的助手消息 (卡片归属; 纯工具回复无文本也能建占位)
  | { type: "tool_status"; turnId: string; toolCallId: string;
      status: "queued" | "waiting_confirm" | "running" | "done" | "failed" | "rejected";
      error?: string }
  | { type: "tool_result"; turnId: string; toolCallId: string;
      content: string; truncated?: boolean;                   // R5-2: 100k 截断
      changes?: FileChange[] }                                // diff 元数据 (edit/write): 只给 UI, 不进模型上下文; 持久化到会话

  // 文件变更元数据 (edit/write 直接造成的改动; bash 副作用不在此列)
  // interface FileChange { path; added; removed; created?; deleted?; diff?; diffTruncated? }

  // 确认弹窗 (R4-1: 无限挂起, 挂起中可 interrupt)
  // R7-1: 复用 toolCallId 与卡片关联, 弹窗是卡片的投影 (单一事实源), 不重复发送工具信息
  // v3-0003: 敏感确认携带原因与污染来源; sensitive=true 时前端不提供"本次会话全部允许"
  // v3-0005: origin="codemode" 表示该确认来自 run_code 代码内的工具调用 (弹窗标注来源)
  | { type: "confirm_request"; confirmId: string; toolCallId: string;
      tool: ToolName; summary: string; params: unknown;
      sensitive?: boolean; reasons?: SensitiveReason[]; contextSources?: ContextSource[];
      origin?: "codemode" }

  // 子代理事件转发 (v3-0004): 子循环的 AgentEvent 原样包一层, 与父卡片 toolCallId 关联
  // 子代理的 confirm_request 也在此流中, 前端弹窗与主循环一致 (应答汇入同一确认注册表)
  | { type: "subagent_event"; toolCallId: string; event: AgentEvent }

  // codemode 代码执行子事件转发 (v3-0005): run_code 代码内工具调用的 AgentEvent 原样包一层 (结构同 subagent_event);
  // 代码内 confirm_request (origin="codemode") 也在此流中; confirm/auto_approve 在前端上浮到主界面
  | { type: "code_exec_event"; toolCallId: string; event: AgentEvent }

  // 轮结束与中断
  | { type: "agent_done"; turnId: string; usage: Usage }
  | { type: "interrupted"; turnId: string; partialMessage?: string }  // R2-3: 半截回复保留并标记

  // 错误: 均为最终错误 (重试已在内核耗尽, R2-2); UI 提供"重试"= 重发 prompt
  | { type: "error"; code: ErrorCode; message: string; retryable: boolean; turnId?: string }

  // compaction (R3: 预告→开始→完成; v2 渐进式: stage 标明阶段)
  | {
      type: "compaction";
      state: "started" | "completed";
      stage?: "evicted" | "archived" | "merged" | "truncated";
      foldedTurns?: number;
      summary?: string;
    }

  // 会话信息变化 (标题/文件/token 用量)
  | { type: "session_info"; sessionId: string; title: string; sessionFile: string;
      usage?: Usage; lastInput?: number; contextWindow?: number }

  // MCP 服务器状态变化 (v2-② Part2; 连接/断开/工具数)
  | { type: "mcp_status"; servers: McpServerInfo[] }

type Usage = { inputTokens: number; outputTokens: number; cacheRead?: number; cacheWrite?: number }

// v3-0003 安全模型类型
// ContextSource = 引入不可信外部内容的操作 (web 抓取 / MCP 外部输出 / 工作区外 read / 未信任项目文档)
type ContextSource = { kind: "web" | "mcp" | "file"; label: string }
// 敏感原因: 秘密路径 ∨ 工作区外 ∨ 上下文已污染 (任一命中 → 强制确认)
type SensitiveReason = "secret" | "outside" | "contaminated"

// MCP 服务器配置 (settings.mcpServers 持久化; 内核 --mcp-config 读取 / set_mcp_servers 热更新)
type McpServerConfig = {
  id: string; name: string;
  transport: "stdio" | "http" | "sse";   // 本地进程 / Streamable HTTP / 旧版 HTTP+SSE
  command?: string; args?: string[]; env?: Record<string, string>;  // stdio
  url?: string; headers?: Record<string, string>;                   // 远程
  autoApprove?: boolean;  // 该服务器工具免确认 (默认 false)
  enabled: boolean;
}

// 运行状态 (内核 → 前端)
type McpServerInfo = {
  id: string; name: string; transport: string;
  state: "disabled" | "connecting" | "connected" | "error";
  toolCount: number; toolNames?: string[]; error?: string;
}
type ErrorCode = "auth" | "rate_limit" | "network" | "api" | "tool" | "internal"
```

## Request (前端→内核)

```typescript
type Request =
  | { id: string; type: "prompt"; text: string }
  | { id: string; type: "confirm_answer"; confirmId: string;
      decision: "allow" | "reject" | "allow_session" }        // R4-1/R4-2
  | { id: string; type: "interrupt" }                          // R2-3: 杀 bash 子进程等
  | { id: string; type: "set_auto_approve"; on: boolean }       // R4-2: 状态条开关
  | { id: string; type: "new_session" }
  | { id: string; type: "resume"; sessionFile?: string }       // 缺省 = 最近会话 (R5-3)
  | { id: string; type: "list_sessions" }
  | { id: string; type: "delete_session"; sessionFile: string }
  | { id: string; type: "list_workspaces" }                     // 全部历史工作空间 + 各自会话
  | { id: string; type: "set_thinking"; level: ThinkingLevel } // 思考级别 (下次生成生效)
  | { id: string; type: "list_skills" }                         // 技能清单 (渐进式披露 L1 展示面)
  | { id: string; type: "invoke_skill"; name: string; task: string } // 手动调用技能 (/skill:xxx)
  | { id: string; type: "compact"; instructions?: string }   // 手动压缩 (/compact [聚焦要求])
  | { id: string; type: "list_mcp" }                           // MCP 服务器状态
  | { id: string; type: "set_mcp_servers"; servers: McpServerConfig[] } // 热更新 (连接/断开 diff, 不重启)
  | { id: string; type: "mcp_reconnect"; serverId?: string }   // 重连 (缺省 = 全部)
```

## Response (内核→前端, 与 Request.id 关联)

```typescript
type Response =
  | { id: string; type: "response"; ok: true; data?: unknown }
  | { id: string; type: "response"; ok: false;
      error: { code: ErrorCode; message: string } }
```

## 顺序与同步语义

- **顺序**: 内核单进程顺序推送, 事件天然有序, 无需序号 (R5-3: 每事件落盘)。
- **resume**: 响应 `data` 携带完整会话消息列表, 前端**清空重绘** (简单可靠, 不做增量同步)。
- **崩溃半途轮**: 丢弃 (R7-2) —— resume 只恢复已落盘的完整事件, 未完成 turn 不呈现, 用户自行重发; 不做自动恢复重试 (避免重复执行工具副作用)。
- **污染持久化 (v3-0003)**: 污染来源作为 `taint` 条目落盘 JSONL, resume 后写工具仍按已污染判定; 子代理会话仅内存不落盘 (v3-0004)。

## 启动就绪握手 (main ↔ renderer, v2 修复)

启动竞态: 内核 `hello` 事件常早于渲染进程订阅就绪 (dev 模式 vite 加载慢时必现),
而 `webContents.send` 不缓冲直接丢弃 → 初始 resume/list_* 全部不发 → 侧边栏空白
(直到用户点「新建会话」才被 refreshWorkspaces 拉起)。修复三件套:

1. **主进程缓冲**: renderer 就绪前, 内核事件进 `eventBuffer` 队列; status 只留最后一条。
2. **就绪握手**: 渲染层注册完 onEvent/onStatus 后调 `window.ki.ready()` → IPC `kernel:renderer-ready`
   → 主进程按序冲掉缓冲, 补发最后 status。
3. **hello 重放**: 页面重载时内核不会再发 hello — 主进程保留 `lastHello`,
   新页面就绪且未见过 hello 时重放 (StrictMode 双 mount 不重复: 靠 `helloSentInPage` 标志,
   页面导航 `did-start-loading` 时重置)。
