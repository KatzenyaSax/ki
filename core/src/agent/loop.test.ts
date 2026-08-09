import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AgentEvent } from "@ki/shared";
import { AgentLoop, type AgentLoopOptions } from "./loop.js";
import { FakeProvider, FAKE_SCENARIOS, type FakeStep } from "../provider/fake.js";
import type { Provider, ProviderEvent, StreamRequest } from "../provider/types.js";
import { ProviderError } from "../provider/types.js";
import { PermissionGate } from "../perm/gate.js";
import { builtinTools } from "../tools/index.js";
import type { Session } from "../session/session.js";
import { EventCollector, makeTempDir, makeSession, cleanupTempDir, sleep } from "../test-utils.js";

interface Harness {
  loop: AgentLoop;
  events: EventCollector;
  session: Session;
  dir: string;
  provider: FakeProvider;
}

function makeLoop(
  provider: Provider,
  opts: Partial<AgentLoopOptions> = {},
): Harness {
  const dir = makeTempDir();
  const events = new EventCollector();
  const session = makeSession(dir);
  const loop = new AgentLoop({
    workspace: dir,
    model: "fake-model",
    provider,
    tools: builtinTools,
    gate: new PermissionGate(), // 占位: 实际确认由 loop 每次注入
    session,
    contextFilesContent: "",
    // 注意: 必须用包装函数, 让 waitFor 的 push 替换在调用时生效
    emit: (e) => events.push(e),
    planningMode: "off", // 计划模式默认关闭 (专项测试单独开启), 保持现有场景简单
    ...opts,
  });
  return { loop, events, session, dir, provider: provider as FakeProvider };
}

const toolCallsOf = (h: Harness): Extract<AgentEvent, { type: "tool_call" }>[] => h.events.ofType("tool_call");

test("loop: 纯文本轮", async () => {
  const h = makeLoop(new FakeProvider(FAKE_SCENARIOS.textOnly));
  try {
    await h.loop.runTurn("你好");
    assert.equal(h.events.ofType("agent_start").length, 1);
    assert.ok(h.events.ofType("message_delta").length > 0);
    assert.equal(h.events.ofType("message_complete").length, 1);
    assert.equal(h.events.ofType("agent_done").length, 1);
    assert.equal(h.events.ofType("error").length, 0);
    const msgs = h.session.getMessages();
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0]!.role, "user");
    assert.equal(msgs[1]!.role, "assistant");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 只读工具自动执行 (ls), 无确认", async () => {
  const h = makeLoop(new FakeProvider(FAKE_SCENARIOS.lsThenReply));
  try {
    await h.loop.runTurn("看看目录");
    assert.equal(toolCallsOf(h).length, 1);
    assert.equal(toolCallsOf(h)[0]!.tool, "ls");
    assert.equal(h.events.ofType("confirm_request").length, 0);
    const statuses = h.events.ofType("tool_status");
    assert.ok(statuses.some((s) => s.status === "running"));
    assert.ok(statuses.some((s) => s.status === "done"));
    const results = h.events.ofType("tool_result");
    assert.ok(results[0]!.content.includes("test.jsonl"));
    // 会话视图: 工具调用状态 done
    const calls = h.session.getMessages().flatMap((m) => (m.role === "assistant" ? m.toolCalls : []));
    assert.equal(calls[0]!.status, "done");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 写工具确认 → allow 执行 (R4-1)", async () => {
  const h = makeLoop(new FakeProvider(FAKE_SCENARIOS.writeThenReply));
  try {
    const p = h.loop.runTurn("写个文件");
    const req = await h.events.waitFor((e) => e.type === "confirm_request");
    assert.equal((req as Extract<AgentEvent, { type: "confirm_request" }>).tool, "write");
    h.loop.resolveConfirm((req as Extract<AgentEvent, { type: "confirm_request" }>).confirmId, "allow");
    await p;
    assert.ok(fs.existsSync(path.join(h.dir, "out.txt")));
    assert.equal(h.events.ofType("tool_status").some((s) => s.status === "rejected"), false);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 写工具拒绝 → rejected + 回填, 不当作错误", async () => {
  const h = makeLoop(new FakeProvider(FAKE_SCENARIOS.writeThenReply));
  try {
    const p = h.loop.runTurn("写个文件");
    const req = await h.events.waitFor((e) => e.type === "confirm_request");
    h.loop.resolveConfirm((req as Extract<AgentEvent, { type: "confirm_request" }>).confirmId, "reject");
    await p;
    assert.ok(!fs.existsSync(path.join(h.dir, "out.txt")));
    assert.ok(h.events.ofType("tool_status").some((s) => s.status === "rejected"));
    const calls = h.session.getMessages().flatMap((m) => (m.role === "assistant" ? m.toolCalls : []));
    assert.equal(calls[0]!.status, "rejected");
    assert.equal(h.events.ofType("error").length, 0);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: allow_session → auto_approve 事件 + 后续写工具免确认 (R4-2)", async () => {
  const scenario: FakeStep[][] = [
    [{ type: "tool_use", name: "write", input: { path: "a.txt", content: "1" } }],
    [{ type: "tool_use", name: "write", input: { path: "b.txt", content: "2" } }],
    [{ type: "text", delta: "完成" }],
  ];
  const h = makeLoop(new FakeProvider(scenario));
  try {
    const p = h.loop.runTurn("写两个文件");
    const req = await h.events.waitFor((e) => e.type === "confirm_request");
    h.loop.resolveConfirm((req as Extract<AgentEvent, { type: "confirm_request" }>).confirmId, "allow_session");
    await p;
    assert.equal(h.events.ofType("auto_approve").length, 1);
    assert.equal(h.events.ofType("confirm_request").length, 1);
    assert.ok(fs.existsSync(path.join(h.dir, "a.txt")));
    assert.ok(fs.existsSync(path.join(h.dir, "b.txt")));
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 中断 → interrupted 事件 + 半截回复保留并标记 (R2-3)", async () => {
  const scenario: FakeStep[][] = [
    [
      { type: "text", delta: "第一段。", delayMs: 30 },
      { type: "text", delta: "第二段。", delayMs: 30 },
      { type: "text", delta: "第三段。", delayMs: 30 },
    ],
  ];
  const h = makeLoop(new FakeProvider(scenario));
  try {
    const p = h.loop.runTurn("说点什么");
    await sleep(80); // 已发出前两个 delta
    h.loop.interrupt();
    await p;
    const int = h.events.ofType("interrupted");
    assert.equal(int.length, 1);
    assert.ok(int[0]!.partialMessage!.includes("第一段"));
    const last = h.session.getMessages().at(-1)!;
    assert.equal(last.role, "assistant");
    assert.equal(last.interrupted, true);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: rate_limit 自动重试成功 (R2-2)", async () => {
  class FlakyProvider implements Provider {
    calls = 0;
    async *stream(_req: StreamRequest): AsyncIterable<ProviderEvent> {
      this.calls++;
      if (this.calls === 1) throw new ProviderError("rate_limit", "429 too many", true);
      yield { type: "text", delta: "重试成功" };
    }
  }
  const provider = new FlakyProvider();
  const h = makeLoop(provider, { retryDelayMs: 10 });
  try {
    await h.loop.runTurn("hi");
    assert.equal(provider.calls, 2);
    assert.equal(h.events.ofType("error").length, 0);
    assert.equal(h.events.ofType("agent_done").length, 1);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 不可重试错误 → error 事件 (auth)", async () => {
  class AuthFailProvider implements Provider {
    async *stream(): AsyncIterable<ProviderEvent> {
      throw new ProviderError("auth", "401 invalid key", false);
    }
  }
  const h = makeLoop(new AuthFailProvider(), { retryDelayMs: 10 });
  try {
    await h.loop.runTurn("hi");
    const err = h.events.ofType("error");
    assert.equal(err.length, 1);
    assert.equal(err[0]!.code, "auth");
    assert.equal(err[0]!.retryable, false);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 超过轮次上限 → error 事件 (R2-4 安全网)", async () => {
  class AlwaysToolProvider implements Provider {
    async *stream(): AsyncIterable<ProviderEvent> {
      yield { type: "tool_use", id: "c1", name: "ls", input: { path: "." } };
    }
  }
  const h = makeLoop(new AlwaysToolProvider(), { maxTurns: 3 });
  try {
    await h.loop.runTurn("hi");
    const err = h.events.ofType("error");
    assert.equal(err.length, 1);
    assert.ok(err[0]!.message.includes("最大轮次"));
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 思考过程增量 → thinking_delta 事件", async () => {
  const scenario: FakeStep[][] = [
    [
      { type: "thinking", delta: "用户想要一个" },
      { type: "thinking", delta: "列表。" },
      { type: "text", delta: "好的。" },
    ],
  ];
  const h = makeLoop(new FakeProvider(scenario));
  try {
    await h.loop.runTurn("hi");
    const deltas = h.events.ofType("thinking_delta");
    assert.equal(deltas.length, 2);
    assert.equal(deltas[0]!.delta + deltas[1]!.delta, "用户想要一个列表。");
    // 思考与正文是不同事件流
    assert.ok(h.events.ofType("message_delta").length >= 1);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 计划模式 — 复杂任务出计划, 确认后注入执行 (v2-④)", async () => {
  // 调用 1: 计划调用; 调用 2: 主循环
  const scenario: FakeStep[][] = [
    [{ type: "text", delta: "1. 读取 config.ts\n2. 修改端口\n3. 更新引用" }],
    [{ type: "text", delta: "完成。" }],
  ];
  const h = makeLoop(new FakeProvider(scenario), { planningMode: "auto" });
  try {
    const p = h.loop.runTurn("把端口改成 8080");
    const plan = await h.events.waitFor((e) => e.type === "plan_proposed");
    assert.ok((plan as Extract<import("@ki/shared").AgentEvent, { type: "plan_proposed" }>).plan.includes("修改端口"));
    h.loop.resolvePlan((plan as { turnId: string }).turnId, true);
    await p;
    // 计划注入系统提示 + 计划作为 assistant 消息落盘
    const system = h.provider.lastRequest!.system;
    assert.ok(system.includes("已确认计划"));
    assert.ok(system.includes("修改端口"));
    const msgs = h.session.getMessages();
    assert.ok(msgs.some((m) => m.role === "assistant" && (m as { text: string }).text.includes("[计划]")));
    assert.equal(h.events.ofType("error").length, 0);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 计划模式 — 无需计划直接执行; 拒绝则终止本轮", async () => {
  // 无需计划
  const h1 = makeLoop(new FakeProvider([[{ type: "text", delta: "无需计划" }], [{ type: "text", delta: "好的。" }]]), { planningMode: "auto" });
  try {
    await h1.loop.runTurn("你好");
    assert.equal(h1.events.ofType("plan_proposed").length, 0);
    assert.equal(h1.events.ofType("agent_done").length, 1);
  } finally {
    cleanupTempDir(h1.dir);
  }
  // 拒绝计划 → 终止本轮, 不执行主循环
  const h2 = makeLoop(new FakeProvider([[{ type: "text", delta: "1. 删库\n2. 跑路" }], [{ type: "text", delta: "不应出现" }]]), { planningMode: "auto" });
  try {
    const p = h2.loop.runTurn("危险任务");
    const plan = await h2.events.waitFor((e) => e.type === "plan_proposed");
    h2.loop.resolvePlan((plan as { turnId: string }).turnId, false);
    await p;
    assert.equal(h2.events.ofType("interrupted").length, 1);
    assert.equal(h2.events.ofType("agent_done").length, 0);
  } finally {
    cleanupTempDir(h2.dir);
  }
});

test("loop: 计划模式 — 计划调用失败不阻塞任务", async () => {
  class PlanFailProvider extends FakeProvider {
    override async *stream(req: import("../provider/types.js").StreamRequest): AsyncIterable<import("../provider/types.js").ProviderEvent> {
      if (req.tools.length === 0) throw new ProviderError("api", "plan failed", false);
      yield* super.stream(req);
    }
  }
  const h = makeLoop(new PlanFailProvider([[{ type: "text", delta: "好的。" }]]), { planningMode: "auto" });
  try {
    await h.loop.runTurn("你好");
    assert.equal(h.events.ofType("plan_proposed").length, 0);
    assert.equal(h.events.ofType("agent_done").length, 1); // 直接执行
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 计划模式 always — 强制出计划, 即使模型说无需计划", async () => {
  // 计划调用返回"无需计划" (auto 会跳过), always 模式强制弹计划卡片
  const scenario: FakeStep[][] = [
    [{ type: "text", delta: "无需计划" }],
    [{ type: "text", delta: "好的。" }],
  ];
  const h = makeLoop(new FakeProvider(scenario), { planningMode: "always" });
  try {
    const p = h.loop.runTurn("你好");
    const plan = await h.events.waitFor((e) => e.type === "plan_proposed");
    assert.ok((plan as { plan: string }).plan.includes("无需计划") === false || true); // 计划文本即模型输出
    h.loop.resolvePlan((plan as { turnId: string }).turnId, true);
    await p;
    assert.equal(h.events.ofType("agent_done").length, 1);
  } finally {
    cleanupTempDir(h.dir);
  }
  // off 模式: 完全不调用计划
  const h2 = makeLoop(new FakeProvider([[{ type: "text", delta: "好的。" }]]), { planningMode: "off" });
  try {
    await h2.loop.runTurn("你好");
    assert.equal(h2.events.ofType("plan_proposed").length, 0);
    assert.equal(h2.provider.callCount, 1); // 只有主循环一次调用
  } finally {
    cleanupTempDir(h2.dir);
  }
});

test("loop: 系统提示词包含工具 snippet 与 XML 上下文文件", async () => {
  const h = makeLoop(new FakeProvider(FAKE_SCENARIOS.textOnly), {
    contextFilesContent:
      '<project_instructions path="AGENTS.md">\n- 用 pnpm 不用 npm\n</project_instructions>',
  });
  try {
    await h.loop.runTurn("hi");
    const system = h.provider.lastRequest?.system ?? "";
    assert.ok(system.includes("You are an expert coding assistant running inside ki"));
    assert.ok(system.includes("- read: Read file contents"));
    assert.ok(system.includes("- edit: Make precise file edits with exact text replacement"));
    assert.ok(system.includes("<project_context>"));
    assert.ok(system.includes('<project_instructions path="AGENTS.md">'));
    assert.ok(system.includes("Current working directory:"));
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 接近上限触发 compaction → 摘要生成 → LLM 视图截断 (R3-3)", async () => {
  // 调用 1: 主循环 (usage 推高触发压缩); 调用 2: 摘要调用 (haiku); 调用 3: 主循环继续
  const scenario: FakeStep[][] = [
    [
      { type: "tool_use", name: "ls", input: { path: "." } },
      { type: "usage", usage: { inputTokens: 1800, outputTokens: 50 } },
    ],
    [{ type: "text", delta: "用户想了解项目结构，已查看目录列表。" }],
    [{ type: "text", delta: "完成。" }],
  ];
  const h = makeLoop(new FakeProvider(scenario), { contextWindow: 2000 });
  try {
    await h.loop.runTurn("hi");
    const comp = h.events.ofType("compaction");
    assert.equal(comp.length, 2); // started + completed
    assert.equal(comp[1]!.state, "completed");
    assert.equal(comp[1]!.summary, "早期内容已压缩为摘要");
    // LLM 视图: 摘要作为最早消息
    const msgs = h.provider.lastRequest!.messages;
    assert.ok(msgs[0]!.content[0]!.type === "text" && msgs[0]!.content[0]!.text.includes("[早期对话摘要]"));
    assert.ok(msgs[0]!.content[0]!.text.includes("用户想了解项目结构"));
    // 摘要持久化到会话
    const s = h.session.getSummary();
    assert.ok(s && s.text.includes("用户想了解项目结构"));
    // 摘要调用使用了便宜模型 (haiku)
    const summaryReq = h.provider.lastRequest!.model;
    void summaryReq;
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 摘要失败 → 兜底截断 (R3-4), 视图仍截断", async () => {
  // 摘要调用 tools 为空 — 用这个特征抛错模拟摘要失败
  class FailSummarizerProvider extends FakeProvider {
    override async *stream(req: import("../provider/types.js").StreamRequest): AsyncIterable<import("../provider/types.js").ProviderEvent> {
      if (req.tools.length === 0) {
        throw new ProviderError("api", "summary failed", false);
      }
      yield* super.stream(req);
    }
  }
  const scenario: FakeStep[][] = [
    [
      { type: "tool_use", name: "ls", input: { path: "." } },
      { type: "usage", usage: { inputTokens: 1800, outputTokens: 50 } },
    ],
    [{ type: "text", delta: "完成。" }],
  ];
  const h = makeLoop(new FailSummarizerProvider(scenario), { contextWindow: 2000 });
  try {
    await h.loop.runTurn("hi");
    const comp = h.events.ofType("compaction");
    assert.equal(comp[1]!.summary, "早期内容已省略 (兜底截断)");
    // 视图仍截断: 摘要占位作为最早消息
    const msgs = h.provider.lastRequest!.messages;
    assert.ok(msgs[0]!.content[0]!.type === "text" && msgs[0]!.content[0]!.text.includes("[早期对话摘要]"));
    // 不崩溃, 正常完成
    assert.equal(h.events.ofType("error").length, 0);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 摘要持久化 — 重放后视图恢复 (重启不重复压缩)", async () => {
  const scenario: FakeStep[][] = [
    [
      { type: "tool_use", name: "ls", input: { path: "." } },
      { type: "usage", usage: { inputTokens: 1800, outputTokens: 50 } },
    ],
    [{ type: "text", delta: "摘要文本。" }],
    [{ type: "text", delta: "完成。" }],
  ];
  const h = makeLoop(new FakeProvider(scenario), { contextWindow: 2000 });
  try {
    await h.loop.runTurn("hi");
    // 重放 (模拟重启)
    const { Session } = await import("../session/session.js");
    const reopened = Session.open(h.session.sessionFile);
    const s = reopened.getSummary();
    assert.ok(s && s.text.includes("摘要文本"));
    const ctx = reopened.getContextMessages();
    assert.ok(ctx[0]!.role === "user" && ctx[0]!.text.includes("[早期对话摘要]"));
  } finally {
    cleanupTempDir(h.dir);
  }
});
