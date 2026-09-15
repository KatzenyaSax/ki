# 子代理设计 (v3-0004, ADR-0004 IMPLEMENTED)

> 模型自主派发, 独立上下文, 工具全套, 权限继承, 结论回填。决策背景见 docs/adr/0004-subagent.md。

## 定位

子代理是**压缩（事后削减）的事前对偶**：把"读大量文件才能回答"的脏活在子上下文里烧完，
只把结论文本带回主对话，同属上下文工程。

- **触发权在模型**：`subagent(task)` 工具由模型自行判断何时分解；用户可以提示 agent 触发，但没有命令式入口。
- **工具集** = 全套内置工具 + MCP（动态跟随主循环工具集）**剔除 subagent 自身 → 禁止嵌套**。
- **权限继承**：子代理与主循环**共享同一个 `PermissionGate` 与 `ConfirmBroker`**。
  - `autoApprove` 穿透子代理（ADR 已确认接受的风险）；
  - 子代理内部的敏感判定（秘密路径/工作区外/污染）独立进行，仍然强制确认；
  - 子代理的确认弹窗汇入主循环的挂起注册表（RPC `confirm_answer` 无需感知来源）。

## 结构

```
core/src/subagent/runner.ts   SubagentRunner: 每次 run 建子 AgentLoop + 内存 Session
core/src/tools/subagent.ts    createSubagentTool(runner): 工具包装 (task → 结论)
core/src/agent/confirm.ts     ConfirmBroker: 主/子共享的挂起确认注册表
core/src/agent/loop.ts        AgentLoopOptions.subagentRunner (中断传播) / broker / runTurn(signal)
core/src/session/session.ts   Session.createInMemory(): 子会话不落盘
```

## 生命周期 (一次 subagent 调用)

```
主循环 #executeTool(subagent)
  ├─ 安全评定: write 类 (污染时 sensitive) → 权限门 (autoApprove 可穿透)
  ├─ SubagentRunner.run({ task, toolCallId, signal })
  │    ├─ Session.createInMemory()          独立上下文, 不落盘
  │    ├─ 子 AgentLoop(tools = 全套 - subagent, 共享 gate/broker)
  │    ├─ abort 链: 父 signal + 超时计时器 → 子 runTurn(signal)
  │    └─ 子事件 → {type:"subagent_event", toolCallId, event} → 主事件流
  └─ 结论文本 → 主对话的 tool_result (会话 JSONL 落盘)
```

## 事件与 UI

- **协议**: `subagent_event { toolCallId, event }`，`event` 是完整 `AgentEvent`（递归包一层）。
  子代理的 `confirm_request` / `auto_approve` 也在此流中；前端 reducer 把确认弹窗与放行条**上浮**到主界面，
  其余事件（message_delta / tool_call / tool_status / agent_done / error / interrupted）融入父工具的折叠卡片。
- **UI (ADR)**: 主对话中的折叠卡片 = 任务 → 结论，可展开工具序列。
  - 卡片头：`派发子任务: <task>` + 执行中标签；
  - 展开：子代理工具序列（状态图标 + 大白话摘要）与子代理流式文本（中间过程）；
  - 工具结果：最终结论文本（子代理失败时为「结论 + [子代理失败] 原因」并标 ❌）。
- **子会话不落盘**: 结论作为主对话工具结果写入；子代理的工具明细只能通过事件流回放查看。

## 防爆 (ADR: 轮次上限 + 超时 + 中断传播)

| 机制 | 默认 | 说明 |
|---|---|---|
| 轮次上限 | 30 (`SUBAGENT_MAX_TURNS`) | 超过 → 子循环 `error` → 工具结果标失败 |
| 墙钟超时 | 10 分钟 (`SUBAGENT_TIMEOUT_MS`) | 超时 abort 子循环 → 工具结果「子代理执行超时…」 |
| 中断传播 | — | 主循环 `interrupt()` → `SubagentRunner.interruptAll()` → 子 `AgentLoop.interrupt()`；挂起确认一并拒绝 |
| 禁止嵌套 | — | 子工具集剔除 `subagent` |

## 模型

- 子代理默认跟随主模型；`SubagentRunnerOptions` 预留在字段层面（runner 独立接收 provider/model/summarizerModel），
  per-subagent 模型配置是后续项。
- 子代理用量计入子会话（内存），不并入主会话累计 usage；子 `agent_done` 事件带 usage 供 UI 展开查看。

## 验证

- `core/src/subagent/subagent.test.ts`：
  1. 结论回填 + 独立上下文（父会话只见 subagent 一次调用）+ 禁嵌套 + `autoApprove` 穿透；
  2. 出界写在子代理中仍然敏感（穿透 autoApprove），确认经父循环应答（broker 共享）；
  3. 中断从父循环传播（子 `interrupted` + 工具结果失败 + 主循环正常收尾）；
  4. 超时中止。
