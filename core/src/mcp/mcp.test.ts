import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { McpServerConfig, McpServerInfo } from "@ki/shared";
import { McpClient } from "./client.js";
import { McpManager } from "./manager.js";
import { SseParser } from "./jsonrpc.js";
import { sleep } from "../util/misc.js";

/**
 * MCP 测试 (v2-② Part2): 三种传输 + 管理器热更新。
 * 服务器均为测试内自建 (stdio 走假 fixture 脚本, HTTP/SSE 走本地 node:http), 不依赖外网。
 */

const FIXTURE = fileURLToPath(new URL("../../test/fixtures/mcp-echo-server.mjs", import.meta.url));

const stdioConfig = (over: Partial<McpServerConfig> = {}): McpServerConfig => ({
  id: "echo-server",
  name: "Echo",
  transport: "stdio",
  command: process.execPath,
  args: [FIXTURE],
  enabled: true,
  ...over,
});

async function until(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`超时等待: ${what}`);
    await sleep(25);
  }
}

const sig = () => new AbortController().signal;

// ============ SseParser ============

test("MCP: SseParser 解析 event/data 帧 (含 CRLF 与多行 data)", () => {
  const parser = new SseParser();
  const events = parser.push("event: message\r\ndata: {\"a\":1}\r\n\r\n: 心跳\ndata: line1\ndata: line2\n\n");
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { event: "message", data: '{"a":1}' });
  assert.deepEqual(events[1], { event: "message", data: "line1\nline2" });
});

// ============ stdio ============

test("MCP stdio: 握手/工具清单/调用/错误标记", async () => {
  const client = new McpClient(stdioConfig());
  try {
    await client.connect();
    assert.deepEqual(
      client.toolDefs.map((t) => t.name).sort(),
      ["add", "echo", "env.probe", "fail", "image", "readonly-tool"].sort(),
    );
    assert.equal((await client.call("echo", { text: "hi" })).content, "echo: hi");
    assert.equal((await client.call("add", { a: 2, b: 3 })).content, "5");

    const failed = await client.call("fail", {});
    assert.equal(failed.isError, true);
    assert.equal(failed.content, "boom");

    // 图片内容块: 只给占位, 不把 base64 塞进上下文
    const img = await client.call("image", {});
    assert.ok(img.content.includes("图片"));
    assert.ok(!img.content.includes("aGVsbG8="));
  } finally {
    client.close();
  }
});

test("MCP stdio: env 传递 + 未知命令报错", async () => {
  const ok = new McpClient(stdioConfig({ env: { KI_MCP_TEST: "hello-env" } }));
  try {
    await ok.connect();
    assert.equal((await ok.call("env.probe", {})).content, "env=hello-env");
  } finally {
    ok.close();
  }

  const bad = new McpClient(stdioConfig({ command: "ki-definitely-missing-command-xyz" }));
  await assert.rejects(() => bad.connect(), /找不到|ENOENT|EINVAL/);
  bad.close();
});

// ============ Manager (工具包装 + 热更新) ============

test("MCP Manager: 前缀命名/只读判定/热更新/失败服务器不上抛", async () => {
  const manager = new McpManager({
    baseTools: [],
    onToolsChanged: () => undefined,
    onStatus: () => undefined,
  });
  const good = stdioConfig({ env: { KI_MCP_TEST: "hello-env" } });
  const bad: McpServerConfig = {
    id: "bad-server",
    name: "Bad",
    transport: "stdio",
    command: "ki-definitely-missing-command-xyz",
    enabled: true,
  };

  try {
    await manager.apply([good, bad]);
    await until(
      () =>
        manager.list().find((s) => s.id === "echo-server")?.state === "connected" &&
        manager.list().find((s) => s.id === "bad-server")?.state === "error",
      "服务器连接完成",
    );

    const echoInfo = manager.list().find((s) => s.id === "echo-server")!;
    assert.equal(echoInfo.toolCount, 6);
    assert.ok(echoInfo.toolNames?.includes("mcp__echo-server__echo"));
    assert.ok(manager.list().find((s) => s.id === "bad-server")?.error);

    const tools = manager.allTools();
    const echo = tools.find((t) => t.name === "mcp__echo-server__echo")!;
    assert.ok(echo, "应有前缀化工具 mcp__echo-server__echo");
    assert.equal(echo.isReadOnly, false, "无注解且未开 autoApprove → 需确认");
    assert.equal(tools.find((t) => t.name === "mcp__echo-server__readonly-tool")!.isReadOnly, true, "readOnlyHint 生效");

    // 名字非法字符 (. → _) 清洗 + 真实调用
    const probe = tools.find((t) => t.name === "mcp__echo-server__env_probe")!;
    assert.ok(probe, "env.probe 应清洗为 env_probe");
    assert.equal((await probe.execute({}, { cwd: process.cwd(), signal: sig(), toolCallId: "test-call" })).content, "env=hello-env");

    // 工具执行失败 → ToolResult.isError (不抛异常)
    const failTool = tools.find((t) => t.name === "mcp__echo-server__fail")!;
    const failed = await failTool.execute({}, { cwd: process.cwd(), signal: sig(), toolCallId: "test-call" });
    assert.equal(failed.isError, true);

    // 热更新: 停用服务器 → 工具集回落
    await manager.apply([{ ...good, enabled: false }, bad]);
    await until(() => manager.list().find((s) => s.id === "echo-server")?.state === "disabled", "服务器已停用");
    assert.equal(manager.allTools().length, 0);

    // 配额: 重新启用 + autoApprove → 全部工具免确认
    await manager.apply([{ ...good, autoApprove: true }, bad]);
    await until(() => manager.allTools().some((t) => t.name === "mcp__echo-server__add"), "工具重新挂载");
    assert.equal(manager.allTools().find((t) => t.name === "mcp__echo-server__add")!.isReadOnly, true);
  } finally {
    manager.close();
  }
});

// ============ Streamable HTTP ============

type Handler = (req: IncomingMessage, res: ServerResponse, msg: { id?: number; method?: string; params?: unknown }) => void;

async function startHttpServer(handler: Handler): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      let msg: { id?: number; method?: string; params?: unknown } = {};
      try {
        msg = JSON.parse(body) as typeof msg;
      } catch {
        /* ignore */
      }
      handler(req, res, msg);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const jsonRes = (res: ServerResponse, msg: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(200, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(msg));
};

const INIT_RESULT = {
  protocolVersion: "2025-06-18",
  capabilities: { tools: {} },
  serverInfo: { name: "http-fixture", version: "0.1.0" },
};

test("MCP Streamable HTTP: JSON 响应 + session id/协议版本回传", async () => {
  const seen: { method?: string; session?: string; version?: string }[] = [];
  const srv = await startHttpServer((req, res, msg) => {
    seen.push({
      method: msg.method,
      session: req.headers["mcp-session-id"] as string | undefined,
      version: req.headers["mcp-protocol-version"] as string | undefined,
    });
    if (msg.method === "initialize") {
      jsonRes(res, { jsonrpc: "2.0", id: msg.id, result: INIT_RESULT }, { "mcp-session-id": "sess-123" });
    } else if (msg.method === "tools/list") {
      jsonRes(res, {
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: [{ name: "ping", description: "pong", inputSchema: { type: "object", properties: {} } }] },
      });
    } else if (msg.method === "tools/call") {
      jsonRes(res, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "called" }] } });
    } else {
      res.writeHead(202).end();
    }
  });

  const client = new McpClient({ id: "http", name: "HTTP", transport: "http", url: srv.url, enabled: true });
  try {
    await client.connect();
    assert.equal(client.toolDefs[0]?.name, "ping");
    assert.equal((await client.call("ping", {})).content, "called");
    assert.equal(seen.find((s) => s.method === "tools/list")?.session, "sess-123", "session id 应回传");
    assert.equal(seen.find((s) => s.method === "tools/call")?.version, "2025-06-18", "协商版本应回传");
  } finally {
    client.close();
    await srv.close();
  }
});

test("MCP Streamable HTTP: SSE 响应体解析", async () => {
  const srv = await startHttpServer((_req, res, msg) => {
    if (msg.method === "initialize") {
      jsonRes(res, { jsonrpc: "2.0", id: msg.id, result: INIT_RESULT });
      return;
    }
    const result =
      msg.method === "tools/list"
        ? { tools: [{ name: "sse_tool", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: "from-sse" }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
    res.end();
  });

  const client = new McpClient({ id: "http-sse", name: "HTTP SSE", transport: "http", url: srv.url, enabled: true });
  try {
    await client.connect();
    assert.equal(client.toolDefs[0]?.name, "sse_tool");
    assert.equal((await client.call("sse_tool", {})).content, "from-sse");
  } finally {
    client.close();
    await srv.close();
  }
});

// ============ 旧版 HTTP+SSE ============

test("MCP 旧版 HTTP+SSE: endpoint 发现 + 流式响应", async () => {
  const streams = new Set<ServerResponse>();
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("event: endpoint\ndata: /msg\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    if (req.method === "POST" && req.url === "/msg") {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString("utf8")));
      req.on("end", () => {
        const msg = JSON.parse(body) as { id?: number; method?: string };
        res.writeHead(202).end();
        const result =
          msg.method === "initialize"
            ? INIT_RESULT
            : msg.method === "tools/list"
              ? { tools: [{ name: "legacy_tool", inputSchema: { type: "object", properties: {} } }] }
              : { content: [{ type: "text", text: "from-legacy-sse" }] };
        const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`;
        for (const s of streams) s.write(frame);
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const client = new McpClient({
    id: "legacy",
    name: "Legacy SSE",
    transport: "sse",
    url: `http://127.0.0.1:${port}/sse`,
    enabled: true,
  });
  try {
    await client.connect();
    assert.equal(client.toolDefs[0]?.name, "legacy_tool");
    assert.equal((await client.call("legacy_tool", {})).content, "from-legacy-sse");
  } finally {
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ============ 状态事件形态 ============

test("MCP Manager: 状态快照结构 (id/name/transport/state)", async () => {
  const statuses: McpServerInfo[][] = [];
  const manager = new McpManager({
    baseTools: [],
    onToolsChanged: () => undefined,
    onStatus: (servers) => statuses.push(servers),
  });
  try {
    await manager.apply([stdioConfig({ enabled: false })]);
    const info = manager.list()[0]!;
    assert.deepEqual(
      { id: info.id, name: info.name, transport: info.transport, state: info.state, toolCount: info.toolCount },
      { id: "echo-server", name: "Echo", transport: "stdio", state: "disabled", toolCount: 0 },
    );
    assert.ok(statuses.length > 0);
  } finally {
    manager.close();
  }
});
