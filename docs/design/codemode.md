# 代码模式 codemode 设计 (v3-0005, ADR-0005 IMPLEMENTED)

> 形态 A: `run_code` 元工具; 主卖点消灭多轮往返; 权限不绕过; 诚实沙箱; 内测默认关。
> 决策背景见 docs/adr/0005-codemode.md。

## 定位

codemode 是**工具编排方式的补充**, 不是工具调用协议的替换:

- 模型在现有工具集里多了一个 `run_code(code)` (普通工具, 自行选择用不用);
- 代码在子进程执行, 代码内 `tools.*` 调用回宿主、逐个过权限门;
- 中间结果留在代码里, 只有 console 输出与 return 值进入对话。

**主收益 = 消灭多轮往返**: "读 5 个文件并过滤" 传统模式 6 次 LLM 调用 (每轮输入都重发全历史工具结果),
codemode 只需 2 次 (写代码 → 看结果)。省上下文是顺带收益 (驱逐机制已能零成本回收大部分工具结果)。

## 结构

```
core/src/codemode/executor.ts   子进程执行 (临时 .mts + node --import tsx + 超时/输出上限/树杀)
core/src/codemode/runtime.ts    子进程运行时源码 (内联进临时文件): tools 代理 + 输出捕获 + 终止消息
core/src/codemode/bridge.ts     CodeModeRunner: 工具桥 + code_exec_event 包装 + 调用串行化
core/src/codemode/api.ts        tools.* 签名说明 (进 run_code 工具描述, 随工具集动态生成)
core/src/tools/run_code.ts      run_code 元工具 (非只读 → 执行自身需确认)
core/src/agent/tool-exec.ts     主循环与代码内共用的一条工具执行管线 (权限门落点)
```

运行时以字符串内联 (而非独立模块文件): 内核打包成单文件后没有可供子进程 import 的同目录模块。

## 权限两层 (ADR: 不绕过)

1. **run_code 自身** — 非只读工具, 走权限门评估 (上下文污染时敏感) → 确认弹窗**展示完整代码预览**。
   软沙箱下代码可以绕过工具桥直接访问 fs, 用户批准的是整段代码本身;
2. **代码内每次 `tools.*` 调用** — 回到宿主走 `agent/tool-exec.ts` 同一条管线:
   安全评定 → 权限门 → 确认/放行, 行为与直接调用完全一致 (read 静默 / 写确认 / 敏感强制确认)。
   确认事件携带 `origin="codemode"`, 前端弹窗与卡片标注"来自 codemode"。

代码内调用按到达顺序**串行执行** (与 R2-1 一致; 代码里 `Promise.all` 也不会堆叠确认弹窗)。

## 沙箱的诚实边界

| 机制 | 值 / 做法 |
|---|---|
| 隔离 | **无强隔离**: 子进程 + cwd=workspace (可直访 fs, 与 bash 面同级威胁; 弹窗已明示) |
| 运行时 | `node --import tsx <临时 .mts>` (tsx 已在依赖中; 临时文件在系统临时目录, 结束即删) |
| 超时 | 60s 墙钟 (`CODEMODE_TIMEOUT_MS`), 超时杀进程树, 结果回填超时错误 |
| 输出上限 | 子进程日志累积 100k 字符; 工具结果再经 `capText` 100k 截断 |
| 中断传播 | 主循环 interrupt → run_code 的 AbortSignal → 杀子进程树 + 中止代码内进行中的工具调用 + 拒绝挂起确认 |
| 进程树杀 | Windows `taskkill /T /F` (复用 MCP stdio 先例); 其他平台 SIGTERM → SIGKILL |

运行时细节:

- 用户代码被包进 `async function` (可使用 `await` / `return`); 单行 `import` 提升到模块顶层;
- `console.*` 与 `process.stdout/stderr.write` 被覆写为 log 协议消息 (用户输出不污染 JSONL 协议);
- 协议与 MCP stdio 同构 (换行 JSON): `call/log/return/error` ↔ `result`;
- 子进程终止消息落定后, 宿主等待直接子进程退出再返回结果 (Windows 进程持有 cwd/句柄, 避免与调用方清理竞争)。

## 生命周期 (一次 run_code 调用)

```
主循环 #executeTool(run_code)
  ├─ 权限门: write (污染时 sensitive) → 弹窗展示代码预览 → 用户批准
  ├─ CodeModeRunner.run(code)
  │    ├─ executor: 临时 .mts + node --import tsx (cwd=workspace)
  │    ├─ 代码内 tools.* → 桥 → executeToolUse (权限门) → 结果回写子进程
  │    │    └─ 事件 → {type:"code_exec_event", toolCallId, event} → 主事件流
  │    └─ return/console → 汇总为 run_code 的工具结果 (唯一进入上下文的部分)
  └─ 工具结果 → 会话 JSONL
```

## 事件与 UI

- **协议**: `code_exec_event { toolCallId, event }` (结构仿 `subagent_event`);
  代码内调用的 `confirm_request` 带 `origin:"codemode"`;
  confirm / auto_approve 在前端**上浮**到主界面 (与子代理同款逻辑), 其余事件融入 run_code 折叠卡片。
- **UI**: run_code 卡片展开 = 代码高亮 + 代码内工具调用序列 (状态图标 + "codemode" 徽标) + 输出与返回值;
  确认弹窗: run_code 自身显示完整代码与"可访问文件系统"警告; 代码内调用标注"来自 codemode"。
- 子事件不落盘: 与子代理同理, run_code 的工具结果 (最终输出) 写入 JSONL, 代码内明细靠事件流回放。

## 提示词引导 (何时用代码 vs 直接工具)

- `--codemode` 启用时系统提示增加一条: 多步且中间结果不需要保留时优先 `run_code`;
  需要逐条查看结果 / 单次调用 / 每步都要确认的任务直接调工具。
- run_code 的 description 用 getter 动态附带 `tools.*` 签名清单 (MCP 热更新后描述随之变化)。
- 边界依赖提示词引导, 行为有不确定性 (ADR Consequences 已确认)。

## 开关 (内测默认关)

设置页「代码模式（内测）」→ `settings.codemode` → 主进程内核参数 `--codemode` →
内核组装工具集时增删 run_code (切换重启内核; 会话已持久化, 不受影响)。

## 已知限制

- **打包模式暂不支持**: esbuild 单文件内核里 `import.meta.url` 被替换, 且 tsx / esbuild 原生模块未随包分发;
  运行时返回明确错误。开发模式 (tsx 直跑内核) 完整可用, 随包分发列入后续项。
- 多行 `import` 不提升 → 语法错误回填, 由模型自修 (工具描述要求单行 import)。
- 代码内多次写操作会逐个弹确认 (该场景本就不适合代码模式, ADR 已列为预期行为)。
- 代码内调用 `subagent` 时, 子代理事件仍是顶层 `subagent_event` (无内层卡片关联), 内层卡片只显示其调用状态; 结论仍返回给代码。
- 会话级放行 (autoApprove) 对代码内普通写同样穿透 — 与全局权限语义一致; 敏感操作仍强制确认。

## 验证

- fixture (`core/src/codemode/codemode.test.ts`, 10 项): 批处理读 (2 次 LLM 往返) /
  代码内写操作权限门 (允许 + 拒绝, origin=codemode) / 报错自修 / 超时 / 中断传播 /
  executor 单元 (cwd + console + return) / import 提升 / tools API 生成 /
  内核 `--codemode` 开关 (关 → 未知工具, 开 → 可用)。
- 真实模型冒烟 (`core/scripts/codemode-smoke.ts`): 同一"读多文件+过滤"任务对比传统模式与
  codemode 的 LLM 往返次数 (卖点证据)。
