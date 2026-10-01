import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { AgentEvent } from "@ki/shared";
import { AgentLoop } from "../agent/loop.js";
import { ConfirmBroker } from "../agent/confirm.js";
import { CodeModeRunner } from "./bridge.js";
import { buildEntrySource, executeCode, splitLeadingImports } from "./executor.js";
import { formatToolsApi } from "./api.js";
import { createRunCodeTool } from "../tools/run_code.js";
import { builtinTools } from "../tools/index.js";
import type { Tool } from "../tools/tool.js";
import { PermissionGate } from "../perm/gate.js";
import { FakeProvider, type FakeStep } from "../provider/fake.js";
import { EventCollector, makeTempDir, makeSession, cleanupTempDir } from "../test-utils.js";

/**
 * v3-0005 codemode 内测:
 *   批处理读 (2 次 LLM 往返) / 写操作权限门拦截 (origin=codemode) / 报错自修 /
 *   超时 / 中断传播 / 内核 --codemode 开关 (关 → run_code 不存在)。
 * 真实模型冒烟见 core/scripts/codemode-smoke.ts。
 */

interface Harness {
  loop: AgentLoop;
  events: EventCollector;
  dir: string;
  provider: FakeProvider;
  cleanup: () => void;
}

function makeHarness(scenario: FakeStep[][], opts: { autoApprove?: boolean; timeoutMs?: number } = {}): Harness {
  const dir = makeTempDir();
  const events = new EventCollector();
  const gate = new PermissionGate();
  const broker = new ConfirmBroker();
  const provider = new FakeProvider(scenario);
  let tools: Tool[] = [];
  const runner = new CodeModeRunner({
    workspace: dir,
    getTools: () => tools,
    gate,
    broker,
    emit: (e) => events.push(e),
    getSession: () => loop.session,
    timeoutMs: opts.timeoutMs ?? 15_000,
  });
  const runCodeTool = createRunCodeTool(runner);
  const loop = new AgentLoop({
    workspace: dir,
    model: "fake-model",
    provider,
    tools: [],
    gate,
    broker,
    session: makeSession(dir),
    contextFilesContent: "",
    emit: (e) => events.push(e),
    codemodeEnabled: true,
  });
  tools = [...builtinTools, runCodeTool];
  loop.setTools(tools);
  if (opts.autoApprove) loop.setAutoApprove(true);
  return { loop, events, dir, provider, cleanup: () => cleanupTempDir(dir) };
}

const innerEvents = (h: Harness): AgentEvent[] =>
  h.events.ofType("code_exec_event").map((s) => s.event);
const innerOf = <T extends AgentEvent["type"]>(h: Harness, type: T): Extract<AgentEvent, { type: T }>[] =>
  innerEvents(h).filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

const runCodeScenario = (code: string): FakeStep[][] => [
  [{ type: "tool_use", name: "run_code", input: { code } }],
  [{ type: "text", delta: "结束" }],
];

// ============ executor 单元 ============

test("codemode: 单行 import 提升到模块顶层 + 用户代码包进 async 函数", () => {
  const { imports, body } = splitLeadingImports('import fs from "node:fs";\nconst x: number = 1;\nreturn x;');
  assert.deepEqual(imports, ['import fs from "node:fs";']);
  assert.ok(body.join("\n").includes("const x: number = 1;"));

  const src = buildEntrySource('import fs from "node:fs";\nreturn 1;');
  assert.ok(src.indexOf("import fs") < src.indexOf("async function __ki_main"));
  assert.ok(src.includes("__ki_main().then"));
});

test("codemode: executor 在 workspace 下运行, 捕获 console 与 return", async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, "t.txt"), "hello-codemode", "utf8");
    const code = [
      'import fs from "node:fs";',
      'console.log("cwd-file:" + fs.readFileSync("t.txt", "utf8"));',
      "const n: number = 7;",
      "return String(n);",
    ].join("\n");
    const r = await executeCode({
      code,
      workspace: dir,
      signal: new AbortController().signal,
      callTool: async () => ({ content: "unused" }),
    });
    assert.equal(r.ok, true, r.error);
    assert.ok(r.logs.includes("cwd-file:hello-codemode"), r.logs);
    assert.equal(r.value, "7");
  } finally {
    cleanupTempDir(dir);
  }
});

test("codemode: tools API 说明生成 (排除 run_code 递归)", () => {
  const api = formatToolsApi(builtinTools, ["run_code"]);
  assert.ok(api.includes("tools.read("));
  assert.ok(api.includes("tools.bash("));
  assert.ok(!api.includes("tools.run_code("));
});

// ============ 集成 (AgentLoop + 工具桥) ============

test("codemode: 批处理读 — 3 次 read 在 1 次 run_code 内完成 (2 次 LLM 往返)", async () => {
  const code = [
    'const names = ["a.txt", "b.txt", "c.txt"];',
    "const parts = [];",
    "for (const n of names) parts.push(await tools.read({ path: n }));",
    'const betas = parts.join("\\n").split("\\n").filter((l) => l.includes("beta"));',
    'return betas.length + ":" + betas.join("|");',
  ].join("\n");
  const h = makeHarness(runCodeScenario(code), { autoApprove: true });
  try {
    fs.writeFileSync(path.join(h.dir, "a.txt"), "alpha\nbeta", "utf8");
    fs.writeFileSync(path.join(h.dir, "b.txt"), "beta\ngamma", "utf8");
    fs.writeFileSync(path.join(h.dir, "c.txt"), "gamma", "utf8");

    await h.loop.runTurn("统计 beta");

    const result = h.events.ofType("tool_result")[0]!;
    assert.ok(result.content.includes("2:beta|beta"), result.content);
    // 中间结果留在代码里: 会话只看到 run_code 一次调用
    const parentCalls = h.loop.session!.getMessages().flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((t) => t.tool) : []));
    assert.deepEqual(parentCalls, ["run_code"]);
    // 代码内 3 次 read 经 code_exec_event 转发
    const readCalls = innerOf(h, "tool_call").filter((e) => e.tool === "read");
    assert.equal(readCalls.length, 3);
    assert.equal(h.provider.callCount, 2, "run_code + 最终文本 = 2 次 LLM 往返");
  } finally {
    h.cleanup();
  }
});

test("codemode: 代码内写操作照常弹确认 (origin=codemode), 允许后执行", async () => {
  const code = 'await tools.write({ path: "out.txt", content: "hello" });\nreturn "written";';
  const h = makeHarness(runCodeScenario(code));
  try {
    const p = h.loop.runTurn("写文件");
    // 第一层: run_code 自身确认
    const outer = (await h.events.waitFor(
      (e) => e.type === "confirm_request" && e.tool === "run_code",
    )) as Extract<AgentEvent, { type: "confirm_request" }>;
    h.loop.resolveConfirm(outer.confirmId, "allow");
    // 第二层: 代码内 write 确认 (标注来自 codemode)
    const inner = (await h.events.waitFor(
      (e) => e.type === "code_exec_event" && e.event.type === "confirm_request",
    )) as Extract<AgentEvent, { type: "code_exec_event" }>;
    const req = inner.event as Extract<AgentEvent, { type: "confirm_request" }>;
    assert.equal(req.tool, "write");
    assert.equal(req.origin, "codemode");
    h.loop.resolveConfirm(req.confirmId, "allow");
    await p;
    assert.ok(fs.existsSync(path.join(h.dir, "out.txt")), "允许后文件应写入");
    const result = h.events.ofType("tool_result")[0]!;
    assert.ok(result.content.includes("written"), result.content);
  } finally {
    h.cleanup();
  }
});

test("codemode: 代码内写操作被拒 → 工具调用拒绝反馈给代码, 文件不落盘", async () => {
  const code = 'await tools.write({ path: "out.txt", content: "hello" });\nreturn "written";';
  const h = makeHarness(runCodeScenario(code));
  try {
    const p = h.loop.runTurn("写文件");
    const outer = (await h.events.waitFor(
      (e) => e.type === "confirm_request" && e.tool === "run_code",
    )) as Extract<AgentEvent, { type: "confirm_request" }>;
    h.loop.resolveConfirm(outer.confirmId, "allow");
    const inner = (await h.events.waitFor(
      (e) => e.type === "code_exec_event" && e.event.type === "confirm_request",
    )) as Extract<AgentEvent, { type: "code_exec_event" }>;
    h.loop.resolveConfirm((inner.event as Extract<AgentEvent, { type: "confirm_request" }>).confirmId, "reject");
    await p;
    assert.ok(!fs.existsSync(path.join(h.dir, "out.txt")), "拒绝后不应写入");
    const rejected = innerOf(h, "tool_status").filter((e) => e.status === "rejected");
    assert.equal(rejected.length, 1);
    const result = h.events.ofType("tool_result")[0]!;
    assert.ok(result.content.includes("用户拒绝了该操作"), result.content);
  } finally {
    h.cleanup();
  }
});

test("codemode: 代码报错 → 错误回填 → 模型修正后重试成功 (自修)", async () => {
  const h = makeHarness([
    [{ type: "tool_use", name: "run_code", input: { code: 'await tools.read({ path: "missing.txt" });\nreturn "ok";' } }],
    [{ type: "tool_use", name: "run_code", input: { code: 'const r = await tools.read({ path: "a.txt" });\nreturn r.trim();' } }],
    [{ type: "text", delta: "修好了" }],
  ], { autoApprove: true });
  try {
    fs.writeFileSync(path.join(h.dir, "a.txt"), "fixed-content\n", "utf8");
    await h.loop.runTurn("读文件");
    const results = h.events.ofType("tool_result");
    assert.equal(results.length, 2);
    assert.ok(results[0]!.content.length > 0, "首次失败应有错误信息");
    assert.ok(results[1]!.content.includes("fixed-content"), results[1]!.content);
    assert.equal(h.provider.callCount, 3);
  } finally {
    h.cleanup();
  }
});

test("codemode: 超时 → 杀子进程并回填超时错误", async () => {
  const h = makeHarness(runCodeScenario("await new Promise((r) => setTimeout(r, 3000));\nreturn 1;"), {
    autoApprove: true,
    timeoutMs: 300,
  });
  try {
    const start = Date.now();
    await h.loop.runTurn("超时任务");
    const elapsed = Date.now() - start;
    const result = h.events.ofType("tool_result")[0]!;
    assert.ok(result.content.includes("超时"), result.content);
    assert.ok(elapsed < 2500, `应在超时后立即返回 (elapsed=${elapsed}ms)`);
  } finally {
    h.cleanup();
  }
});

test("codemode: 用户中断传播到执行子进程", async () => {
  const h = makeHarness(runCodeScenario("await new Promise(() => {});\nreturn 1;"), { autoApprove: true });
  try {
    const p = h.loop.runTurn("长任务");
    await h.events.waitFor((e) => e.type === "tool_status" && e.status === "running");
    h.loop.interrupt();
    await p;
    assert.equal(h.loop.isBusy, false);
    const failed = h.events.ofType("tool_status").filter((e) => e.status === "failed");
    assert.ok(failed.length > 0, "应有失败状态");
    const result = h.events.ofType("tool_result")[0]!;
    assert.ok(result.content.includes("中断"), result.content);
    assert.ok(h.events.ofType("interrupted").length > 0, "主循环应收到 interrupted");
  } finally {
    h.cleanup();
  }
});

// ============ 内核开关 (真实子进程: 关 → 工具不存在; 开 → 可用) ============

interface KernelRun {
  hello: { capabilities?: string[] } | null;
  sawRunCodeCall: boolean;
  toolResult: string;
  /** 未知工具等失败原因 (tool_status.error) */
  statusError: string;
}

async function runKernelScenario(extraArgs: string[]): Promise<KernelRun> {
  const ws = makeTempDir();
  const home = makeTempDir();
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      path.resolve(import.meta.dirname, "../bin/ki-kernel.ts"),
      "--mode",
      "rpc",
      "--workspace",
      ws,
      "--trusted",
      "true",
      ...extraArgs,
    ],
    {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: {
        ...process.env,
        KI_PROVIDER: "fake",
        KI_FAKE_SCENARIO: "codemodeDemo",
        KI_SESSIONS_DIR: path.join(home, "sessions"),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  return await new Promise<KernelRun>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("kernel 冒烟超时"));
    }, 40_000);
    let buf = "";
    let hello: KernelRun["hello"] = null;
    let sawRunCodeCall = false;
    let toolResult = "";
    let statusError = "";
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      cleanupTempDir(ws);
      cleanupTempDir(home);
      resolve({ hello, sawRunCodeCall, toolResult, statusError });
    };
    const send = (msg: unknown): void => {
      child.stdin.write(JSON.stringify(msg) + "\n");
    };
    child.stdout.on("data", (c: Buffer) => {
      buf += c.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m: { type: string; [k: string]: unknown };
        try {
          m = JSON.parse(line) as typeof m;
        } catch {
          continue;
        }
        if (m.type === "hello") {
          hello = m as KernelRun["hello"];
          send({ id: "p1", type: "prompt", text: "请计算 21*2" });
        } else if (m.type === "confirm_request") {
          send({ id: "c1", type: "confirm_answer", confirmId: m.confirmId, decision: "allow" });
        } else if (m.type === "tool_call" && m.tool === "run_code") {
          sawRunCodeCall = true;
        } else if (m.type === "tool_status" && typeof m.error === "string") {
          statusError = m.error;
        } else if (m.type === "tool_result") {
          toolResult = String(m.content ?? "");
        } else if (m.type === "agent_done") {
          finish();
        }
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test("codemode: 内核 --codemode 开启 → run_code 可用; 关闭 → 工具集无 run_code", async () => {
  const off = await runKernelScenario([]);
  assert.equal(off.sawRunCodeCall, true, "fake 模型应调用 run_code");
  assert.ok(off.statusError.includes("未知工具"), `未开启应报未知工具: ${off.statusError}`);
  assert.ok(!(off.hello?.capabilities ?? []).includes("codemode"));

  const on = await runKernelScenario(["--codemode"]);
  assert.ok((on.hello?.capabilities ?? []).includes("codemode"), "开启时 capabilities 应含 codemode");
  assert.ok(on.toolResult.includes("42"), `开启后应算出 42: ${on.toolResult}`);
});
