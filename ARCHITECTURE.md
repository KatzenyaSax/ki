# ki — 类 pi Coding Agent 架构 (v1.0 已定稿)

> 架构蓝图。领域术语见 CONTEXT.md；关键决策的来龙去脉见 docs/adr/。

## 目标

类 [pi](https://pi.dev) 的 coding agent：TypeScript 内核 + 桌面 GUI（类 Codex Desktop / Claude Desktop 风格，面向非技术用户）。

**v1 = 内核 + Electron 桌面 App**（终端 CLI 是 v2 可选前端）。

## 核心原则

1. `core/` 不依赖任何前端。内核对外只暴露"事件流"接口：纯数据、可 JSON 序列化。
2. 前端都是事件流的消费者，谁消费都一样。
3. **接口按 C（大而全）设计，实现只做 A（MVP）**；后续扩展只加模块，不重构。

## 分层

```
┌────────────────────────────────────────────────┐
│  前端层                                         │
│  app/   Electron 桌面 GUI (React)               │
│         ← spawn 内核子进程，JSONL RPC (stdio)    │
└──────────┬─────────────────────────────────────┘
           │ JSONL RPC
┌──────────▼─────────────────────────────────────┐
│  core/  内核 (纯TS, 零 UI 依赖, 可 headless)      │
│   agent/   loop.ts  events.ts  system.ts         │
│   tools/   内置工具: 文件读写 / 搜索 / 网络      │
│   mcp/     MCP 外部工具 (stdio / HTTP / SSE)     │
│   perm/    分层权限门 (三态: read/write/sensitive) │
│   security/ 敏感判定与污染追踪 (v3-0003)         │
│   subagent/ 子代理运行器 (v3-0004)               │
│   provider/ Anthropic 适配器 (抽象层保留)         │
│   session/  JSONL 持久化 + resume                │
│   context/  AGENTS.md 加载                       │
└─────────────────────────────────────────────────┘
```

**RPC 是一等公民**：内核以子进程形式存在，桌面端通过 stdio JSONL 通信（参考 pi `--mode rpc` 协议设计）。未来 CLI 前端可内嵌或复用同一 RPC。

## 模块职责

| 模块 | 职责 | 关键接口 |
|---|---|---|
| **agent/loop** | 消息组装 → 调 LLM → 执行工具 → 循环，直到无工具调用 | `prompt(userMsg) → AsyncIterable<AgentEvent>` |
| **agent/events** | `agent_start` / `message_delta` / `tool_call` / `tool_result` / `done` / `error` / `confirm_request` / `interrupt` | 前端唯一数据来源 |
| **tools/** | 每个工具 = `{name, schema, execute()}` | 只读：read/grep/find/ls/web_fetch/web_search；写：write/edit/bash/subagent/run_code（内测） |
| **mcp/** | MCP 客户端（自研最小实现，无官方 SDK）：JSON-RPC 基座 + 三种传输；管理器做配置 diff/热更新与工具包装 `mcp__server__tool` | 远程/本地服务器 → AgentLoop 动态工具集 |
| **perm/** | 分层权限门三态：read 自动 / write 确认（会话放行可穿透）/ sensitive 强制确认（v3-0003） | 挂在 tool 执行链上 |
| **security/** | 敏感判定（秘密路径 ∨ 工作区外 ∨ 污染）+ 工作区边界 + 污染追踪（v3-0003） | `assessToolCall` → 权限门三态 |
| **subagent/** | 子代理运行器：独立内存上下文、工具全套禁嵌套、权限/确认继承、防爆（v3-0004） | `subagent` 工具 → 结论回主对话 |
| **codemode/** | 代码模式（v3-0005 内测）：子进程执行 TS，代码内 `tools.*` 回宿主过权限门；`run_code` 元工具 | `run_code(code)` → 中间结果留在代码内，仅输出/return 回对话 |
| **provider/** | LLM 适配器，统一流式 + tool calling 协议 | `stream({system, messages, tools})` |
| **session/** | 消息历史 JSONL 持久化，resume；渐进式压缩（驱逐/归档/合并，v2 含） | 线性数组，树/分支是 v2 |
| **context/** | AGENTS.md/CLAUDE.md 从工作目录向上查找并拼进 system prompt | — |
| **rpc/** | 内核子进程入口：stdio JSONL 协议（读请求、发事件） | `ki-kernel --mode rpc` |

## v1 交付物清单（MVP）

- [x] **内核**: agent loop + Anthropic 流式/tool calling + 7 工具 + 权限门 + session JSONL + AGENTS.md + 渐进式压缩（v2: 驱逐→归档→合并→兼容旧摘要）
- [x] **RPC**: 内核子进程入口 (ki-kernel --mode rpc) + JSONL 协议（hello/prompt/confirm/interrupt/session 管理）
- [x] **桌面 App**: Electron + React — 聊天界面（流式 markdown、工具卡片状态流转）、确认弹窗、会话侧边栏、设置页（API key/模型/测试连接）、工作目录选择、Onboarding 引导、崩溃自动重启
- [x] **小白体验**: 大白话确认文案、每步可视化、"本次会话自动允许"状态条
- [x] **打包分发**: esbuild 内核单文件 + electron-builder NSIS 安装包 (`app/release/ki Setup 0.1.0.exe`, ~80MB)
- [ ] **收尾项**: markdown 代码高亮 (shiki)✅、应用图标、渐进式压缩已完成✅

## 决策记录

1. **scope = MVP 实现，C 级架构** — 接口按最终形态画，v1 只填 MVP。**（修正）compaction 因长程任务需求提升为 v1 必做项。**
2. **进程模型 = 内嵌 + RPC 双轨** — 事件流纯数据；桌面走子进程 RPC；CLI（v2）可内嵌可 RPC。
3. **UI 愿景 = 桌面 GUI** — 类 Codex/Claude Desktop，面向小白；事件流支持 `confirm_request`/`interrupt` 交互回传。
4. **桌面优先** — v1 = 内核 + 桌面 App；终端 CLI 降为 v2。
5. **Electron + Node 20+** — 全 TS 栈；内核子进程 + JSONL RPC（同 Tauri sidecar 姿势，无需 Rust）。
6. **权限 = 分层策略** — 只读自动；write/edit/bash 确认弹窗；会话级放行开关。
7. **v1 只实现 Anthropic 适配器** — Provider 抽象保留；OpenAI 兼容层是后续最优先补的适配器。
8. **渲染层 = React** — chat/markdown/高亮生态最全，参照 Claude Desktop/Codex 的实现基础。

## V2 进度

- ✅ **① 渐进式压缩**（上下文系统）: 工具结果驱逐（零 LLM，内容替换非删消息）→ 结构化归档（按轮次）→ 合并 → 免底截断。参考 Claude Code 多机制设计但未照搬（Microcompact 绑定 Anthropic 私有能力已舍弃）。视图状态 `view_state` 快照持久化，旧 `summary` 条目自动兼容。细节: docs/design/agent-loop.md R3-3/R3-4。
- ✅ **④ Skill 支持 + ③ 斜杠命令**: ki 专属技能目录（项目级覆盖全局），渐进式披露（L1 清单注入 → 模型按需 read）；统一命令系统（UI 本地命令 + 内核 RPC 命令 + 动态 skill:xxx），输入 / 触发补全菜单。细节: docs/design/skills-and-commands.md。
- ✅ **多模型配置**: settings 从单配置升级为 `providers[]` + `activeProviderId`（每套: name/apiKey/baseUrl/model/contextWindow）；`contextWindow` 从全局下沉到 per-provider；旧单配置自动迁移；`/model` 打开配置选择面板（点击切换+内核重启）。
- ✅ **② 工具系统 Part 1**: web_fetch + web_search（Tavily→Bing→DDG 后端链）+ edit 多处替换 + bash 只读命令白名单（动态权限）。细节: docs/design/tools.md。
- ✅ **② 工具系统 Part 2 (MCP)**: 自研最小 MCP 客户端（stdio + Streamable HTTP + 旧版 SSE，只做 tools 能力，零新依赖）；工具映射 `mcp__server__tool` + `readOnlyHint`/免确认权限策略；`--mcp-config` 启动加载 + `set_mcp_servers` 热更新（不重启内核）+ `mcp_status` 事件；设置页 MCP 区块 + `/mcp` 命令；51 测试 + 真实 server-everything 冒烟。细节: docs/design/tools.md Part 2。

## V3 进度 (安全模型 + 子代理)

- ✅ **安全模型 (0003)**: 权限门三态 (read/write/sensitive)；敏感判定 = 秘密路径 ∨ 工作区外 ∨ 上下文已污染；出界确认 = 穿透会话级放行；出界 read 静默 + 污染登记 (JSONL 持久化)；秘密路径读写确认；工作空间信任 (首开询问/不信任只展示不注入)；系统提示加固 (tool_output XML + 不可信声明)。细节: docs/design/security.md。
- ✅ **子代理 (0004)**: 模型自主派发 `subagent(task)`；独立上下文 (内存会话不落盘)；工具全套禁嵌套；权限继承会话级放行 (autoApprove 穿透，敏感确认仍生效)；折叠卡片 UI + `subagent_event` 转发；防爆 (轮次上限/超时/中断传播)。细节: docs/design/subagent.md。
- ✅ **codemode (0005, 内测默认关)**: 形态 A `run_code(code)` 元工具 — 模型自选，代码在子进程执行 (tsx 直跑 TS, cwd=workspace, 60s 超时 + 输出上限 + 中断传播)；代码内 `tools.*` 经工具桥回宿主照常过权限门 (确认/卡片标注 `origin="codemode"`)；权限两层 (run_code 自身确认展示完整代码预览)；`code_exec_event` 子事件转发 (结构仿 subagent_event)；设置页开关 → 内核 `--codemode` 动态增删工具。细节: docs/design/codemode.md。

## V4 进度 (痕迹留存)

- ✅ **痕迹留存 (0006, IMPLEMENTED)**: 压缩时零 LLM 提取“使用痕迹”命中行 → 留存视图（带行号 + 显式缺口 + 邻域）；标记随 view_state 跨归档存活；小结果带内整块保留。原“留存蒸馏”方案经离线闸门否决（判定质量≈随机；痕迹选择器 9.4% 体积覆盖 80% 显式引用）。两段闸门均已通过（离线: docs/design/retention-gate.md；行为 A/B: 只凭上下文 3/3 vs 0/3）。细节: docs/design/agent-loop.md R7-1、docs/adr/0006、docs/design/retention-gate.md。
