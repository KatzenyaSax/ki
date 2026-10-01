# CONTEXT — ki 领域术语表

> 只收录术语与定义。架构见 ARCHITECTURE.md，决策背景见 docs/adr/。

## 核心概念

| 术语 | 定义 |
|---|---|
| **内核** (kernel / core) | 不含任何 UI 的 agent 逻辑主体：循环、工具、权限、会话、上下文。以库或子进程形态存在。 |
| **前端** (client) | 消费事件流的 UI。v1 是桌面 App（app/），v2 可选终端 CLI（cli/）。 |
| **事件流** (event stream) | 内核对外唯一契约：一串纯数据事件（`AgentEvent`），可 JSON 序列化，可流式消费。 |
| **Agent 循环** (agent loop) | 内核的核心机制：组装消息 → 调 LLM → 执行工具 → 结果回填 → 重复，直到模型不再调用工具。 |
| **会话** (session) | 一次对话的完整历史，持久化为 JSONL 文件，可恢复（resume）。 |
| **工具** (tool) | 内核赋予模型的执行能力，形如 `{name, schema, execute}`。 |
| **工作目录** (workspace) | agent 被允许操作的项目根目录，由用户在桌面端选择。 |

## 工具与权限

| 术语 | 定义 |
|---|---|
| **只读工具** (read-only tools) | read / grep / find / ls / web_fetch / web_search，以及 bash 白名单内的纯读命令。自动执行，无需确认。 |
| **写工具** (write tools) | write / edit / bash（非白名单命令）。执行前必须经过确认。 |
| **确认** (confirmation) | 写工具执行前征求用户批准的交互，以 `confirm_request` 事件发起。 |
| **会话级放行** (auto-approve) | 用户选择"本会话自动允许"后，写工具不再逐个确认（仍可撤销）。 |
| **权限门** (permission gate) | 工具执行链上的拦截点，三态决定放行/确认/拒绝：read 自动放行、write 弹窗确认（会话级放行可穿透）、sensitive 强制确认（只读与放行两条快速通道失效）。 |
| **只读白名单** (read-only allowlist) | bash 的纯读命令集合；命中则免确认，含组合/重定向符一律不命中。 |
| **工作区边界** (workspace boundary) | 写工具可免确认操作的范围；越界写需确认且穿透会话级放行（出界确认的真实含义），越界读静默但计入污染标记。 |
| **秘密路径** (secret paths) | .env/.ssh/credentials 类敏感文件模式；读写均强制确认（即使会话已放行）并警告。 |
| **工作空间信任** (workspace trust) | 用户对某工作目录的显式信任声明；首次打开时询问。不信任时项目级 skill 与上下文文件不注入系统提示（仅展示），读取项目文档计入污染。 |
| **上下文污染** (context contamination) | 当前会话已引入不可信外部内容的状态；污染状态下写工具强制确认并携带来源提示；来源持久化于会话 JSONL（resume 后保留）。 |
| **敏感判定** (sensitive assessment) | 工具执行前的确定性分类：秘密路径 ∨ 工作区外 ∨ 上下文已污染 → sensitive（强制确认）；普通写为 write；读为 read。 |
| **污染来源** (context source) | 引入不可信外部内容的具体出处（web URL / MCP 服务器 / 工作区外文件 / 未信任项目文档）；污染追踪与确认弹窗提示的最小单位。 |

## 模型与上下文

| 术语 | 定义 |
|---|---|
| **适配器** (provider adapter) | 将某 LLM 供应商 API 归一为统一接口的实现。v1 仅 Anthropic。 |
| **上下文文件** (context files) | AGENTS.md / CLAUDE.md，从工作目录向上查找并拼入系统提示词。 |
| **系统提示词** (system prompt) | 发给模型的第一段指令：角色、规则、工具说明、上下文文件内容。 |
| **视图状态** (view state) | 渐进式压缩产生的会话视图快照（归档条目 + 驱逐边界 + 文件索引）；只影响 LLM 组装，JSONL 全量保留。 |
| **文件索引** (file index) | 跨压缩累积的会话文件操作清单（read / modified）；随视图状态持久化，保证多轮压缩后"碰过哪些文件"不丢失。 |
| **工具结果驱逐** (eviction) | 压缩阶段 1：旧工具结果正文 → 一行占位（零 LLM 调用），对话结构保留。 |
| **结构化归档** (archival) | 压缩阶段 2：旧对话轮次整体折叠为结构化条目（意图/动作/结论/文件），条目累积。 |
| **Skill** | 存储在 ki 专属目录的指令文档（SKILL.md + 可选附件），教模型如何完成某类任务；渐进式披露（清单→全文→附件），执行复用已有工具。 |
| **子代理** (subagent) | 由模型自主派发的独立上下文子任务执行者；工具全套（禁嵌套），权限继承会话级放行（敏感确认仍生效），只把结论文本返回主对话，子会话不落盘；事件经 `subagent_event` 转发，防爆=轮次上限+超时+中断传播。 |
| **codemode** | 内测功能：模型编写 TypeScript 在子进程执行，代码内经 `tools.*` 调用工具，中间结果不进上下文；随设置开关启停，主收益=消灭多轮往返。 |
| **工具桥** (tool bridge) | codemode 子进程内的工具调用回宿主执行的通路；调用照常过权限门，不引入绕过。 |
| **run_code** | codemode 的元工具（形态 A）：普通工具，模型自选；非只读 → 执行自身是一个确认点（弹窗展示完整代码预览）。 |
| **代码执行子事件** (code_exec_event) | run_code 代码内工具调用的事件转发（结构仿 subagent_event）；确认携带 `origin="codemode"`，前端在卡片/弹窗标注来源。 |
| **MCP 服务器** (MCP server) | 通过 Model Context Protocol 提供外部工具的服务：本地进程（stdio）或远程 HTTP/SSE；配置持久化在设置中，保存后热更新不重启内核。 |
| **MCP 工具** (MCP tool) | MCP 服务器暴露的工具，映射为内核工具 `mcp__<服务器>__<工具名>`；默认需确认，`readOnlyHint` 或服务器「免确认」开关则自动执行。 |
| **命令** (command) | 用户以 `/name args` 触发的快捷入口；UI 命令本地执行，内核命令走 RPC，skill:xxx 为动态技能命令。 |
| **模型配置** (provider config) | 一套完整的模型接入设置（name/apiKey/baseUrl/model/contextWindow）；可配置多套并切换（切换时内核重启）。 |
| **交互回传** (interaction callback) | 前端反向发给内核的请求：确认应答、中断、转向。 |

## 通信

| 术语 | 定义 |
|---|---|
| **子进程 RPC** | 桌面端与内核进程之间的通信方式：stdio 上的 JSONL 协议，请求-响应 + 事件推送。 |
| **内嵌调用** (in-process) | 同一进程内直接调用内核 API（v2 CLI 的选项，也用于测试）。 |
