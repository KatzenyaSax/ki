import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AgentEvent } from "@ki/shared";
import { AgentLoop } from "../agent/loop.js";
import { ConfirmBroker } from "../agent/confirm.js";
import { SubagentRunner } from "./runner.js";
import { createSubagentTool } from "../tools/subagent.js";
import { builtinTools } from "../tools/index.js";
import type { Tool } from "../tools/tool.js";
import { PermissionGate } from "../perm/gate.js";
import { FakeProvider, type FakeStep } from "../provider/fake.js";
import { EventCollector, makeTempDir, makeSession, cleanupTempDir } from "../test-utils.js";

/**
 * v3-0004 子代理: 模型自主派发 / 独立上下文 / 工具全套禁嵌套 /
 * 权限继承 (autoApprove 穿透; 敏感确认穿透 autoApprove) / 防爆 (中断+超时)。
 */

interface Harness {
  loop: AgentLoop;
  events: EventCollector;
  dir: string;
  parentProvider: FakeProvider;
  childProvider: FakeProvider;
  cleanup: () => void;
}

function makeHarness(
  parentScenario: FakeStep[][],
  childScenario: FakeStep[][],
  opts: { autoApprove?: boolean; timeoutMs?: number } = {},
): Harness {
  const dir = makeTempDir();
  const events = new EventCollector();
  const gate = new PermissionGate();
  const broker = new ConfirmBroker();
  const parentProvider = new FakeProvider(parentScenario);
  const childProvider = new FakeProvider(childScenario);
  let tools: Tool[] = [];
  const runner = new SubagentRunner({
    workspace: dir,
    provider: childProvider,
    model: "fake-model",
    getTools: () => tools,
    gate,
    broker,
    contextFilesContent: "",
    emit: (e) => events.push(e),
    limits: { timeoutMs: opts.timeoutMs },
  });
  const subagentTool = createSubagentTool(runner);
  const loop = new AgentLoop({
    workspace: dir,
    model: "fake-model",
    provider: parentProvider,
    tools: builtinTools,
    gate,
    broker,
    session: makeSession(dir),
    contextFilesContent: "",
    emit: (e) => events.push(e),
    subagentRunner: runner,
  });
  tools = [...builtinTools, subagentTool];
  loop.setTools(tools);
  if (opts.autoApprove) loop.setAutoApprove(true);
  return { loop, events, dir, parentProvider, childProvider, cleanup: () => cleanupTempDir(dir) };
}

const innerEvents = (h: Harness): AgentEvent[] => h.events.ofType("subagent_event").map((s) => s.event);
const innerOf = <T extends AgentEvent["type"]>(h: Harness, type: T): Extract<AgentEvent, { type: T }>[] =>
  innerEvents(h).filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

test("subagent: 结论回填 + 独立上下文 + 禁嵌套 + 权限继承 (autoApprove 穿透)", async () => {
  const h = makeHarness(
    [
      [{ type: "tool_use", name: "subagent", input: { task: "探索项目并写一个文件" } }],
      [{ type: "text", delta: "主结论" }],
    ],
    [
      [{ type: "tool_use", name: "write", input: { path: "child.txt", content: "x" } }],
      [{ type: "text", delta: "子结论: 已完成" }],
    ],
    { autoApprove: true },
  );
  try {
    await h.loop.runTurn("派个子任务");

    // 结论作为主对话的工具结果 (ADR: 只有结论文本回主对话)
    const result = h.events.ofType("tool_result")[0]!;
    assert.ok(result.content.includes("子结论"), `工具结果应包含子代理结论: ${result.content}`);

    // 工具全套 - subagent 自身 (禁止嵌套)
    const childToolNames = (h.childProvider.lastRequest?.tools ?? []).map((t) => t.name);
    assert.ok(!childToolNames.includes("subagent"), "子代理不应持有 subagent 工具");
    assert.ok(childToolNames.includes("write"));
    assert.ok(childToolNames.includes("read"));

    // 独立上下文: 父会话只看到 subagent 一次调用, 看不到子代理的 write
    const parentCalls = h.loop
      .session!.getMessages()
      .flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((t) => t.tool) : []));
    assert.deepEqual(parentCalls, ["subagent"]);

    // 权限继承: autoApprove 穿透子代理 (子代理 write 无确认)
    assert.equal(h.events.ofType("confirm_request").length, 0);
    assert.ok(fs.existsSync(path.join(h.dir, "child.txt")), "子代理写操作应已执行");

    // 子事件经 subagent_event 转发 (折叠卡片数据源)
    assert.ok(innerOf(h, "message_delta").length > 0);
    assert.ok(innerOf(h, "tool_call").length > 0);
    assert.ok(innerOf(h, "tool_result").length > 0);
    assert.ok(innerOf(h, "agent_done").length > 0);
  } finally {
    h.cleanup();
  }
});

test("subagent: 敏感确认穿透 autoApprove, 确认经父循环应答 (broker 共享)", async () => {
  const outside = makeTempDir();
  const h = makeHarness(
    [
      [{ type: "tool_use", name: "subagent", input: { task: "写工作区外的文件" } }],
      [{ type: "text", delta: "主结束" }],
    ],
    [
      [{ type: "tool_use", name: "write", input: { path: path.join(outside, "x.txt"), content: "1" } }],
      [{ type: "text", delta: "子完成" }],
    ],
    { autoApprove: true },
  );
  try {
    const p = h.loop.runTurn("派活");
    const nested = (await h.events.waitFor(
      (e) => e.type === "subagent_event" && e.event.type === "confirm_request",
    )) as Extract<AgentEvent, { type: "subagent_event" }>;
    const req = nested.event as Extract<AgentEvent, { type: "confirm_request" }>;
    assert.equal(req.sensitive, true, "出界写即使 autoApprove 也必须确认");
    assert.ok((req.reasons ?? []).includes("outside"));
    // 主循环应答 (broker 共享: 子代理挂起确认由父循环 resolve)
    h.loop.resolveConfirm(req.confirmId, "allow");
    await p;
    assert.ok(fs.existsSync(path.join(outside, "x.txt")));
  } finally {
    h.cleanup();
    cleanupTempDir(outside);
  }
});

test("subagent: 中断从父循环传播 (防爆)", async () => {
  const h = makeHarness(
    [
      [{ type: "tool_use", name: "subagent", input: { task: "慢任务" } }],
      [{ type: "text", delta: "父结束" }],
    ],
    [
      [
        { type: "text", delta: "子开始", delayMs: 200 },
        { type: "text", delta: "子继续", delayMs: 200 },
      ],
    ],
    { autoApprove: true },
  );
  try {
    const p = h.loop.runTurn("派活");
    await h.events.waitFor((e) => e.type === "subagent_event" && e.event.type === "message_delta");
    h.loop.interrupt();
    await p;
    const result = h.events.ofType("tool_result")[0]!;
    assert.ok(
      result.content.includes("子代理失败") || result.content.includes("中断"),
      `中断应反馈到工具结果: ${result.content}`,
    );
    assert.ok(innerOf(h, "interrupted").length > 0, "子代理应有 interrupted 事件");
    assert.equal(h.loop.isBusy, false);
  } finally {
    h.cleanup();
  }
});

test("subagent: 超时中止 (防爆)", async () => {
  const h = makeHarness(
    [
      [{ type: "tool_use", name: "subagent", input: { task: "耗时任务" } }],
      [{ type: "text", delta: "父结束" }],
    ],
    [[{ type: "text", delta: "子开始", delayMs: 300 }]],
    { autoApprove: true, timeoutMs: 60 },
  );
  try {
    await h.loop.runTurn("派活");
    const result = h.events.ofType("tool_result")[0]!;
    assert.ok(result.content.includes("超时"), `超时应反馈到工具结果: ${result.content}`);
  } finally {
    h.cleanup();
  }
});
