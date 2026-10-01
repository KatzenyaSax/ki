/**
 * codemode 子进程运行时源码 (0005) — 以字符串内联进生成的临时 .mts 文件。
 *
 * 独立成本文件仅为可读; 内核打包成单文件后没有可供子进程 import 的模块路径,
 * 所以运行时必须随代码一起生成。协议与 MCP stdio 同构 (换行 JSON):
 *
 *   子 → 宿主: {"type":"call", id, tool, params} | {"type":"log", stream, text}
 *              {"type":"return", value}            | {"type":"error", message}
 *   宿主 → 子: {"type":"result", id, ok, content}  | {"type":"result", id, ok:false, error}
 *
 * 运行时职责: 暴露 tools.* 代理 → 回宿主执行; 捕获 console/进程输出 → log 消息
 * (防止用户输出污染协议); 统一 return/异常 → 终止消息。
 */
export const RUNTIME_SOURCE = `import fs from "node:fs";
import { inspect } from "node:util";

/** 协议消息走同步原始写 (用户输出已被下面覆写截获, 不会污染协议; exit 前保证已落盘) */
const __ki_raw = fs.writeSync.bind(fs, 1);
function __ki_send(msg) {
  __ki_raw(JSON.stringify(msg) + "\\n");
}
let __ki_done = false;

function __ki_serialize(value) {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return inspect(value, { depth: 4, maxArrayLength: 100 });
  }
}

// ---- 输出捕获: console / stdout / stderr 全部转为 log 消息 ----
let __ki_log_bytes = 0;
const __ki_MAX_LOG = 400000;
function __ki_log(stream, text) {
  const s = String(text);
  if (__ki_log_bytes >= __ki_MAX_LOG) return;
  __ki_log_bytes += s.length;
  __ki_send({ type: "log", stream: stream, text: s });
}
function __ki_fmt(args) {
  return args.map((x) => (typeof x === "string" ? x : inspect(x, { depth: 3 }))).join(" ");
}
console.log = (...a) => __ki_log("stdout", __ki_fmt(a));
console.info = (...a) => __ki_log("stdout", __ki_fmt(a));
console.warn = (...a) => __ki_log("stderr", __ki_fmt(a));
console.error = (...a) => __ki_log("stderr", __ki_fmt(a));
console.debug = (...a) => __ki_log("stderr", __ki_fmt(a));
process.stdout.write = (chunk) => { __ki_log("stdout", chunk); return true; };
process.stderr.write = (chunk) => { __ki_log("stderr", chunk); return true; };

// ---- 工具桥: tools.name(params) → 回宿主执行 (权限门在宿主) ----
const __ki_pending = new Map();
let __ki_seq = 0;
function __ki_call(tool, params) {
  const id = ++__ki_seq;
  __ki_send({ type: "call", id: id, tool: tool, params: params });
  return new Promise((resolve, reject) => __ki_pending.set(id, { resolve: resolve, reject: reject }));
}
const tools = new Proxy(Object.create(null), {
  get(_target, name) {
    if (typeof name !== "string") return undefined;
    return (params) => __ki_call(name, params);
  },
});

let __ki_buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  __ki_buf += chunk;
  let i;
  while ((i = __ki_buf.indexOf("\\n")) >= 0) {
    const line = __ki_buf.slice(0, i);
    __ki_buf = __ki_buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg && msg.type === "result" && __ki_pending.has(msg.id)) {
      const p = __ki_pending.get(msg.id);
      __ki_pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.content);
      else p.reject(new Error(String(msg.error || "工具调用失败")));
    }
  }
});

function __ki_finish(err, value) {
  if (__ki_done) return;
  __ki_done = true;
  if (err) {
    __ki_send({ type: "error", message: err && err.stack ? String(err.stack) : String(err) });
    process.exit(1);
  }
  __ki_send({ type: "return", value: __ki_serialize(value) });
  process.exit(0);
}
process.on("uncaughtException", (e) => __ki_finish(e));
process.on("unhandledRejection", (e) => __ki_finish(e));
`;
