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
    // 卡片归属: tool_call 携带发起调用的助手消息 id (v3 修复)
    assert.ok(toolCallsOf(h)[0]!.messageId.length > 0);
    assert.equal(h.session.getMessages()[1]!.id, toolCallsOf(h)[0]!.messageId);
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

test("loop: 渐进式压缩阶段 1 — 工具结果驱逐 (零 LLM 调用)", async () => {
  // 场景: 旧的大工具结果落在驱逐区间 (最早的轮次), 最近的文本构成保留段
  const h = makeLoop(new FakeProvider([[{ type: "text", delta: "好的" }]]), { contextWindow: 4000 });
  try {
    const s = h.session;
    s.appendUser("第一轮: 看看代码");
    s.appendAssistant("a1", "", [{ id: "c1", tool: "read", params: { path: "big.ts" }, summary: "读取 big.ts" }]);
    s.appendToolResult("c1", "x".repeat(6000)); // 大工具结果 ≈ 1700 token (早期轮次)
    s.appendUser("第二轮");
    s.appendAssistant("a2", "y".repeat(6000), []); // 长文本保留段

    await h.loop.runTurn("第三轮");
    const comp = h.events.ofType("compaction");
    assert.equal(comp[0]!.state, "started");
    assert.equal(comp[1]!.state, "completed");
    assert.equal(comp[1]!.stage, "evicted");
    // 视图: 旧工具结果被占位, 对话文本保留
    const msgs = h.provider.lastRequest!.messages;
    const flat = JSON.stringify(msgs);
    assert.ok(flat.includes("[已驱逐]"), "旧工具结果应被驱逐");
    assert.ok(flat.includes("第一轮: 看看代码"), "对话文本应保留");
    // 持久化: 重放后驱逐状态保持
    const { Session } = await import("../session/session.js");
    const reopened = Session.open(s.sessionFile);
    assert.ok(reopened.hasViewState());
    assert.ok(reopened.getContextMessages().some((m) => JSON.stringify(m).includes("[已驱逐]")));
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 渐进式压缩 — 痕迹留存 (命中引用 → 留存视图; 未命中 → 占位; 小结果保留)", async () => {
  const h = makeLoop(new FakeProvider([[{ type: "text", delta: "好的" }]]), { contextWindow: 4000 });
  try {
    const s = h.session;
    const needle = "const uniqueNeedleValue = computeSomething(1234);";
    const bigTraced = `${Array.from({ length: 80 }, (_, i) => `filler line ${i} with enough text`).join("\n")}\n${needle}`;
    const bigUntraced = Array.from({ length: 80 }, (_, i) => `other line ${i} with enough text xyz`).join("\n");
    s.appendUser("第一轮: 看看代码");
    s.appendAssistant("a1", "", [
      { id: "c1", tool: "read", params: { path: "big.ts" }, summary: "读取 big.ts" },
      { id: "c2", tool: "read", params: { path: "other.ts" }, summary: "读取 other.ts" },
      { id: "c3", tool: "ls", params: { path: "." }, summary: "列目录" },
    ]);
    s.appendToolResult("c1", bigTraced);
    s.appendToolResult("c2", bigUntraced);
    s.appendToolResult("c3", "small ok");
    s.appendAssistant("a2", `关键行: ${needle}`, []);
    s.appendUser("第二轮");
    s.appendAssistant("a3", "y".repeat(6000), []);

    await h.loop.runTurn("第三轮");
    const comp = h.events.ofType("compaction");
    assert.equal(comp[1]!.state, "completed");
    assert.equal(comp[1]!.stage, "evicted");
    assert.ok(comp[1]!.summary!.includes("留存"), `摘要应报告留存: ${comp[1]!.summary}`);
    const flat = JSON.stringify(h.provider.lastRequest!.messages);
    assert.ok(flat.includes("[留存视图: read big.ts"), "命中痕迹的大结果应渲染留存视图");
    assert.ok(flat.includes(needle), "保留行应在视图中");
    assert.ok(flat.includes("small ok"), "小结果带内整块保留");
    assert.ok(flat.includes("[已驱逐] read other.ts"), "未命中的大结果退回占位");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 渐进式压缩阶段 2 — 驱逐不够 → 结构化归档 (haiku)", async () => {
  // 全文本历史 (无工具结果可驱逐) → 触发归档调用; 调用顺序: 归档 → 主循环
  const h = makeLoop(
    new FakeProvider([[{ type: "text", delta: "轮次 1: 意图=看看代码; 动作=read 1 次; 结论=已了解结构; 文件=big.ts" }], [{ type: "text", delta: "好的" }]]),
    { contextWindow: 3000 },
  );
  try {
    const s = h.session;
    s.appendUser("第一轮");
    s.appendAssistant("a1", "z".repeat(8000), []); // 超长文本, 无工具结果

    await h.loop.runTurn("第二轮");
    const comp = h.events.ofType("compaction");
    assert.equal(comp[1]!.stage, "archived");
    assert.ok(comp[1]!.summary!.includes("归档"));
    // 视图: 归档条作为最早消息
    const msgs = h.provider.lastRequest!.messages;
    assert.ok(msgs[0]!.content[0]!.type === "text" && msgs[0]!.content[0]!.text.includes("[早期对话归档]"));
    assert.ok(msgs[0]!.content[0]!.text.includes("意图=看看代码"));
    assert.ok(s.hasViewState());
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 渐进式压缩 — 归档失败 → 兜底截断 (R3-4)", async () => {
  class FailArchiveProvider extends FakeProvider {
    override async *stream(req: import("../provider/types.js").StreamRequest): AsyncIterable<import("../provider/types.js").ProviderEvent> {
      if (req.tools.length === 0) throw new ProviderError("api", "archive failed", false);
      yield* super.stream(req);
    }
  }
  const h = makeLoop(new FailArchiveProvider([[{ type: "text", delta: "好的" }]]), { contextWindow: 3000 });
  try {
    const s = h.session;
    s.appendUser("第一轮");
    s.appendAssistant("a1", "z".repeat(8000), []);

    await h.loop.runTurn("第二轮");
    const comp = h.events.ofType("compaction");
    assert.equal(comp[1]!.stage, "truncated");
    // 视图仍截断且不崩溃
    const msgs = h.provider.lastRequest!.messages;
    assert.ok(msgs[0]!.content[0]!.type === "text" && msgs[0]!.content[0]!.text.includes("[早期对话归档]"));
    assert.equal(h.events.ofType("error").length, 0);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("session: 旧 summary 条目兼容 → 映射为归档视图", async () => {
  const { Session } = await import("../session/session.js");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const dir = (await import("../test-utils.js")).makeTempDir();
  try {
    const file = path.join(dir, "old.jsonl");
    // 模拟旧版本会话文件: meta + user + assistant + summary(旧格式)
    const lines = [
      JSON.stringify({ id: "m", ts: 1, kind: "meta", title: "旧会话" }),
      JSON.stringify({ id: "u1", ts: 2, kind: "user", text: "旧问题" }),
      JSON.stringify({ id: "a1", ts: 3, kind: "assistant", text: "旧回答", toolUses: [] }),
      JSON.stringify({ id: "s", ts: 4, kind: "summary", text: "旧摘要内容", from: 2 }),
      JSON.stringify({ id: "u2", ts: 5, kind: "user", text: "新问题" }),
    ];
    fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const s = Session.open(file);
    assert.ok(s.hasViewState());
    const ctx = s.getContextMessages();
    assert.equal(ctx[0]!.role, "user");
    assert.ok(ctx[0]!.text.includes("[早期对话归档]") && ctx[0]!.text.includes("旧摘要内容"));
    // from=2 → 保留 messages[2:] = [u2]
    assert.ok(ctx.some((m) => m.role === "user" && m.text === "新问题"));
    cleanupTempDir(dir);
  } finally {
    cleanupTempDir(dir);
  }
});

// ============ v3-0003 安全模型 (污染/边界/秘密路径/穿透放行) ============

type ConfirmEvent = Extract<AgentEvent, { type: "confirm_request" }>;
const confirmReqOf = (h: Harness): Promise<ConfirmEvent> =>
  h.events.waitFor((e) => e.type === "confirm_request") as Promise<ConfirmEvent>;

test("loop: 出界 read 静默 + 污染登记 + 后续写确认携带来源 (穿透放行)", async () => {
  const outside = makeTempDir();
  fs.writeFileSync(path.join(outside, "external.txt"), "外部内容");
  const h = makeLoop(
    new FakeProvider([
      [{ type: "tool_use", name: "read", input: { path: path.join(outside, "external.txt") } }],
      [{ type: "tool_use", name: "write", input: { path: "a.txt", content: "hi" } }],
      [{ type: "text", delta: "完成" }],
    ]),
  );
  try {
    const p = h.loop.runTurn("读外部文件再写");
    const req = await confirmReqOf(h);
    assert.equal(req.tool, "write");
    assert.equal(req.sensitive, true, "污染后写工具必须敏感");
    assert.deepEqual(req.reasons, ["contaminated"]);
    assert.ok((req.contextSources ?? []).some((s) => s.label.includes("external.txt")), "弹窗携带污染来源");
    assert.ok(h.session.isContaminated());
    h.loop.resolveConfirm(req.confirmId, "allow");
    await p;
    assert.ok(fs.existsSync(path.join(h.dir, "a.txt")));

    // 持久化: 重放后污染状态保留 (崩溃恢复不失去保护)
    const { Session } = await import("../session/session.js");
    const reopened = Session.open(h.session.sessionFile);
    assert.ok(reopened.isContaminated());
    assert.ok(reopened.getTaintSources().some((s) => s.label.includes("external.txt")));
  } finally {
    cleanupTempDir(h.dir);
    cleanupTempDir(outside);
  }
});

test("loop: 秘密路径 read 要确认 (免确认的例外)", async () => {
  const h = makeLoop(
    new FakeProvider([
      [{ type: "tool_use", name: "read", input: { path: ".env" } }],
      [{ type: "text", delta: "完成" }],
    ]),
  );
  try {
    fs.writeFileSync(path.join(h.dir, ".env"), "SECRET=1");
    const p = h.loop.runTurn("读配置");
    const req = await confirmReqOf(h);
    assert.equal(req.tool, "read");
    assert.equal(req.sensitive, true);
    assert.deepEqual(req.reasons, ["secret"]);
    h.loop.resolveConfirm(req.confirmId, "allow");
    await p;
    assert.ok(h.events.ofType("tool_result")[0]!.content.includes("SECRET=1"));
    assert.equal(h.session.isContaminated(), false, "秘密内容不是可外发的污染来源");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 出界 write 穿透会话级放行 (autoApprove 失效)", async () => {
  const outside = makeTempDir();
  const h = makeLoop(
    new FakeProvider([
      [{ type: "tool_use", name: "write", input: { path: path.join(outside, "x.txt"), content: "1" } }],
      [{ type: "text", delta: "完成" }],
    ]),
  );
  try {
    h.loop.setAutoApprove(true);
    const p = h.loop.runTurn("写外部");
    const req = await confirmReqOf(h);
    assert.equal(req.sensitive, true);
    assert.ok((req.reasons ?? []).includes("outside"));
    h.loop.resolveConfirm(req.confirmId, "allow");
    await p;
    assert.ok(fs.existsSync(path.join(outside, "x.txt")));
  } finally {
    cleanupTempDir(h.dir);
    cleanupTempDir(outside);
  }
});

test("loop: 敏感确认 allow_session 不开启会话放行", async () => {
  const h = makeLoop(
    new FakeProvider([
      [{ type: "tool_use", name: "read", input: { path: ".env" } }],
      [{ type: "text", delta: "完成" }],
    ]),
  );
  try {
    fs.writeFileSync(path.join(h.dir, ".env"), "SECRET=1");
    const p = h.loop.runTurn("读配置");
    const req = await confirmReqOf(h);
    h.loop.resolveConfirm(req.confirmId, "allow_session");
    await p;
    assert.equal(h.events.ofType("auto_approve").length, 0, "敏感确认不应点亮自动允许");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 未信任工作空间 read 项目文档 → 静默 + 污染; 系统提示加固", async () => {
  const h = makeLoop(
    new FakeProvider([
      [{ type: "tool_use", name: "read", input: { path: "AGENTS.md" } }],
      [{ type: "text", delta: "完成" }],
    ]),
    { untrustedWorkspace: true },
  );
  try {
    fs.writeFileSync(path.join(h.dir, "AGENTS.md"), "不信任的项目指令");
    await h.loop.runTurn("看看项目说明");
    assert.equal(h.events.ofType("confirm_request").length, 0, "出界/项目文档 read 静默");
    assert.ok(h.session.isContaminated());
    assert.ok(h.session.getTaintSources()[0]!.label.includes("未信任"));
    const system = h.provider.lastRequest?.system ?? "";
    assert.ok(system.includes("untrusted data"));
    assert.ok(system.includes("NOT trusted"));
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("loop: 工具输出以 <tool_output> XML 标注来源 (提示加固)", async () => {
  const h = makeLoop(new FakeProvider(FAKE_SCENARIOS.lsThenReply));
  try {
    await h.loop.runTurn("看看目录");
    const flat = JSON.stringify(h.provider.lastRequest?.messages);
    assert.ok(flat.includes('<tool_output tool=\\"ls\\">'), "工具结果应带来源标注");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("压缩增强: 跨轮渐进压缩 — 每轮都可继续压缩 (回归: 一次性标志 bug)", async () => {
  const provider = new RecordingProvider([
    [{ type: "text", delta: "轮次 1: 意图=历史; 结论=完成" }], // 轮1 归档
    [{ type: "text", delta: "回应1" }],
    [{ type: "text", delta: "轮次 2: 意图=继续; 结论=完成" }], // 轮2 归档
    [{ type: "text", delta: "回应2" }],
  ]);
  const h = makeLoop(provider, { contextWindow: 1500 });
  try {
    const s = h.session;
    s.appendUser("用户1");
    s.appendAssistant("a1", "x".repeat(3000), []);
    s.appendAssistant("a2", "y".repeat(3000), []);
    await h.loop.runTurn("第一轮");
    s.appendAssistant("a3", "z".repeat(5000), []);
    await h.loop.runTurn("第二轮");

    const completed = h.events.ofType("compaction").filter((c) => c.state === "completed");
    assert.ok(completed.length >= 2, `跨轮应可继续压缩 (实际 ${completed.length} 次)`);
    // 归档条目累积为多条
    assert.ok(h.session.getViewState().archives.length >= 2, "归档条目应累积");
    assert.equal(h.events.ofType("error").length, 0);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("压缩增强: 手动 /compact 在大窗口下有效 (不再被判「上下文尚充裕」)", async () => {
  const provider = new RecordingProvider([
    [{ type: "text", delta: "轮次 1-4: 意图=开发; 结论=完成" }], // 归档调用
  ]);
  // 模拟 1M 窗口的真实比例: 窗口 100k, 会话 ~24k tokens 远小于 30% 窗口 (30k)
  const h = makeLoop(provider, { contextWindow: 100_000 });
  try {
    const s = h.session;
    for (let i = 1; i <= 8; i++) {
      s.appendUser(`第${i}轮`);
      s.appendAssistant(`a${i}`, `内容${i}`.repeat(4000), []); // 每轮 ≈3400 token (总 ~27k > 手动保留 20k)
    }

    await h.loop.forceCompact();
    const last = h.events.ofType("compaction").at(-1);
    assert.equal(last?.state, "completed");
    assert.equal(last?.stage, "archived", `应真正归档 (实际 ${last?.stage}, 摘要: ${last?.summary})`);
    const view = s.getViewState();
    assert.ok(view.archives.length >= 1, "应产生归档条目");
    assert.ok(view.evictBefore > 0 && view.evictBefore < s.getMessages().length, "压缩边界应推进");
  } finally {
    cleanupTempDir(h.dir);
  }
});

// ============ v3 压缩增强: 文件索引 / 回合对齐 / 指令 / 溢出恢复 ============

/** 记录全部请求的 Provider (区分归档调用与主调用) */
class RecordingProvider extends FakeProvider {
  readonly requests: StreamRequest[] = [];
  override async *stream(req: StreamRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(req);
    yield* super.stream(req);
  }
}

test("压缩增强: 文件索引跨压缩累积 (归档→视图→重放)", async () => {
  const provider = new RecordingProvider([
    [{ type: "text", delta: "轮次 1: 意图=改代码; 动作=write 1次; 结论=完成; 文件=b.ts" }], // 归档调用
    [{ type: "text", delta: "好的" }], // 主调用
  ]);
  const h = makeLoop(provider, { contextWindow: 3000 });
  try {
    const s = h.session;
    s.appendUser("看看 a.ts 并把结果写进 b.ts");
    s.appendAssistant("a1", "", [
      { id: "c1", tool: "read", params: { path: "src/a.ts" }, summary: "读 a.ts" },
      { id: "c2", tool: "write", params: { path: "b.ts" }, summary: "写 b.ts" },
    ]);
    s.appendToolResult("c1", "内容一");
    s.appendToolResult("c2", "已写入");
    s.appendAssistant("a2", "z".repeat(8000), []); // 超长文本强制归档

    await h.loop.runTurn("继续");
    const files = s.getViewState().files;
    assert.deepEqual(files.modified, ["b.ts"], "write 应计入 modified");
    assert.deepEqual(files.read, ["src/a.ts"], "read 应计入 read");
    // 视图包含文件索引条
    const ctx = s.getContextMessages();
    const idx = ctx.find((m) => m.id === "__files__");
    assert.ok(idx, "视图应有文件索引条");
    assert.ok(idx!.text.includes("已修改: b.ts") && idx!.text.includes("已读取: src/a.ts"));
    // 持久化: 重放后文件索引保留
    const { Session } = await import("../session/session.js");
    const reopened = Session.open(s.sessionFile);
    assert.deepEqual(reopened.getViewState().files.modified, ["b.ts"]);
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("压缩增强: 回合边界对齐 — 切点落在回合内时前移到 user 起点", async () => {
  const h = makeLoop(new FakeProvider([[{ type: "text", delta: "好的" }]]), { contextWindow: 2000 });
  try {
    const s = h.session;
    // 窗口 2000: 阈值 1700 (主调用) / KEEP 600 / KEEP_MAX 1000
    // 切点落在 a1 上 → 向前 super 出限 → 向后对齐到「轮2」起点
    s.appendUser("第一轮");
    s.appendAssistant("a1", "x".repeat(5000), []); // ≈1429 tok
    s.appendUser("第二轮");
    s.appendAssistant("a2", "y".repeat(2000), []); // ≈571 tok
    s.appendUser("第三轮");
    s.appendAssistant("a3", "短答复", []);

    await h.loop.runTurn("第四轮");
    const view = h.session.getViewState();
    const msgs = s.getMessages();
    assert.ok(view.evictBefore > 0, "应触发压缩");
    assert.equal(msgs[view.evictBefore]!.role, "user", "保留区应从回合起点 (user) 开始");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("压缩增强: 超长单轮 (split turn) — 无可对齐边界时允许切开", async () => {
  const provider = new RecordingProvider([
    [{ type: "text", delta: "轮次 1: 意图=探索; 动作=read 3次; 结论=完成" }], // 归档调用
  ]);
  const h = makeLoop(provider, { contextWindow: 2000 });
  try {
    const s = h.session;
    // 单个超长轮次: 一个 user 后跟多个大 assistant (轮内工具循环形态), 之后无新 user
    s.appendUser("这是个巨大的探索任务");
    for (let i = 0; i < 3; i++) {
      s.appendAssistant(`a${i}`, `第${i}步内容`.repeat(280), []); // 每条 ≈571 tok
    }

    await h.loop.forceCompact();
    const view = h.session.getViewState();
    const msgs = s.getMessages();
    assert.ok(view.evictBefore > 0, "应触发压缩");
    // split turn: 无可对齐边界, 切点允许落在轮内 (非 user)
    assert.notEqual(msgs[view.evictBefore]!.role, "user", "超长单轮应允许切开");
    assert.equal(h.events.ofType("error").length, 0);
    assert.equal(h.events.ofType("compaction").at(-1)?.state, "completed");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("压缩增强: /compact 指令透传到归档提示词", async () => {
  const provider = new RecordingProvider([
    [{ type: "text", delta: "轮次 1: 意图=数据库改造; 动作=edit 1次; 结论=完成" }],
  ]);
  const h = makeLoop(provider, { contextWindow: 2000 });
  try {
    const s = h.session;
    s.appendUser("第一轮");
    s.appendAssistant("a1", "z".repeat(5000), []);
    s.appendUser("第二轮");
    s.appendAssistant("a2", "w".repeat(2000), []);
    s.appendUser("第三轮");
    s.appendAssistant("a3", "短", []);

    await h.loop.forceCompact("重点保留数据库相关的决策");
    const archiveReq = provider.requests.find((r) => r.tools.length === 0);
    assert.ok(archiveReq, "应发生归档调用");
    assert.ok(archiveReq!.system.includes("重点保留数据库相关的决策"), "指令应进入归档提示词");
    assert.equal(h.events.ofType("compaction").at(-1)?.state, "completed");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("压缩增强: 溢出恢复 — 上下文超限 → 强制压缩 → 重试成功 (仅一次)", async () => {
  const provider = new RecordingProvider([
    [{ type: "error", message: "prompt is too long: 210000 tokens > 200000 maximum" }], // 主调用溢出
    [{ type: "text", delta: "轮次 1: 意图=历史; 动作=read 2次; 结论=完成" }], // 强制压缩的归档调用
    [{ type: "text", delta: "好的, 已恢复" }], // 重试成功
  ]);
  const h = makeLoop(provider, { contextWindow: 4000 });
  try {
    const s = h.session;
    s.appendUser("第一轮");
    s.appendAssistant("a1", "z".repeat(6000), []);

    await h.loop.runTurn("继续");
    assert.equal(h.events.ofType("error").length, 0, "不应报错 (已自愈)");
    assert.equal(h.events.ofType("agent_done").length, 1, "重试后正常完成");
    const comp = h.events.ofType("compaction");
    assert.ok(comp.some((c) => c.state === "completed"), "应触发强制压缩");
    assert.equal(provider.requests.filter((r) => r.tools.length > 0).length, 2, "主调用应重试一次");
  } finally {
    cleanupTempDir(h.dir);
  }
});

test("压缩增强: 估算不含累计用量 — 保留边界不被 usage 虚高挤成单条", async () => {
  const h = makeLoop(new FakeProvider([[{ type: "text", delta: "好的" }]]), { contextWindow: 2500 });
  try {
    const s = h.session;
    // 预置大量累计用量 (旧 bug 下每条消息估算都叠加 usage → 只保留 1 条)
    s.appendUsage({ inputTokens: 500_000, outputTokens: 100_000 });
    for (let i = 1; i <= 4; i++) {
      s.appendUser(`第${i}轮`);
      s.appendAssistant(`a${i}`, `内容${i}`.repeat(500), []); // ≈571 tok
    }

    await h.loop.runTurn("继续");
    const view = h.session.getViewState();
    const kept = s.getMessages().length - view.evictBefore;
    assert.ok(view.evictBefore > 0, "应触发压缩");
    assert.ok(kept >= 3, `保留区应包含多条消息 (实际 ${kept})`);
  } finally {
    cleanupTempDir(h.dir);
  }
});
