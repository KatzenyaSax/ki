#!/usr/bin/env node
/**
 * 测试用假 MCP 服务器 (stdio 传输):
 * tools: echo / add / fail / readonly(注解只读) / env_probe / image
 * 协议: MCP 2025-06-18 子集 (initialize / tools/list / tools/call), JSONL 分帧。
 */
import readline from "node:readline";

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

const tools = () => [
  {
    name: "echo",
    description: "把文本原样回显 (测试用)",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "add",
    description: "两数相加",
    inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
  },
  {
    name: "fail",
    description: "总是失败 (测试 isError)",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "readonly-tool",
    description: "带只读注解的工具",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "env.probe",
    description: "读取环境变量 KI_MCP_TEST (测试 env 传递; 名字含非法字符验证清洗)",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "image",
    description: "返回图片内容块",
    inputSchema: { type: "object", properties: {} },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "echo-fixture", version: "0.1.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized") return;

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: tools() } });
    return;
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === "echo") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `echo: ${args.text}` }] } });
    } else if (name === "add") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(Number(args.a) + Number(args.b)) }] } });
    } else if (name === "fail") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "boom" }], isError: true } });
    } else if (name === "readonly-tool") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "read ok" }] } });
    } else if (name === "env.probe") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `env=${process.env.KI_MCP_TEST ?? "unset"}` }] } });
    } else if (name === "image") {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] },
      });
    } else {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `未知工具: ${name}` }], isError: true } });
    }
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `fixture 不支持: ${method}` } });
  }
});
