import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDir, cleanupTempDir } from "../src/test-utils.js";

/**
 * E2E: 以子进程方式启动 ki-kernel (KI_PROVIDER=fake), 走真实 JSONL RPC 全链路。
 * 验证: 握手 → prompt → 事件流 → agent_done; 二次启动恢复同一会话 (R5-3)。
 */

const KERNEL = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/bin/ki-kernel.ts");

interface WireMessage {
  type: string;
  [key: string]: unknown;
}

function spawnKernel(workspace: string, sessionsDir?: string): ChildProcess {
  return spawn(
    process.execPath,
    ["--import", "tsx", KERNEL, "--mode", "rpc", "--workspace", workspace, "--no-planning"],
    {
      env: {
        ...process.env,
        KI_PROVIDER: "fake",
        ANTHROPIC_API_KEY: "test-key",
        // 测试隔离: 不污染真实 ~/.ki/sessions
        ...(sessionsDir ? { KI_SESSIONS_DIR: sessionsDir } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

function collectUntil(
  kernel: ChildProcess,
  predicate: (m: WireMessage) => boolean,
  timeoutMs = 15_000,
): Promise<WireMessage[]> {
  const lines: WireMessage[] = [];
  let buf = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`E2E 超时, 已收到: ${JSON.stringify(lines.slice(-5))}`)),
      timeoutMs,
    );
    kernel.stdout!.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as WireMessage;
          lines.push(msg);
          if (predicate(msg)) {
            clearTimeout(timer);
            resolve(lines);
          }
        } catch {
          // 忽略损坏行
        }
      }
    });
    kernel.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`内核提前退出: code=${code}`));
    });
    kernel.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const waitExit = (kernel: ChildProcess): Promise<number | null> =>
  new Promise((resolve) => kernel.on("exit", resolve));

const send = (kernel: ChildProcess, msg: unknown): void => {
  kernel.stdin!.write(JSON.stringify(msg) + "\n");
};

test("E2E: 空工作空间 new_session 不产生双会话 (自动清理启动时空会话)", async () => {
  const dir = makeTempDir();
  try {
    const kernel = spawnKernel(dir, path.join(dir, "sessions"));
    await collectUntil(kernel, (m) => m.type === "hello");
    send(kernel, { type: "hello_ack", version: "1.0" });
    send(kernel, { id: "r1", type: "new_session" });
    await collectUntil(kernel, (m) => m.type === "response" && m.id === "r1");
    send(kernel, { id: "r2", type: "list_workspaces" });
    const lines = await collectUntil(kernel, (m) => m.type === "response" && m.id === "r2");
    const resp = lines.find((m) => m.id === "r2") as { data?: { workspaces?: { sessions: unknown[] }[] } };
    const ws = resp.data?.workspaces?.[0];
    assert.ok(ws, "应返回工作空间");
    assert.equal(ws.sessions.length, 1, "应只有 1 个会话 (非 2 个)");
    kernel.stdin!.end();
    await waitExit(kernel);
  } finally {
    cleanupTempDir(dir);
  }
});

test("E2E: 删除当前会话自动切换到新会话, 后续对话正常 (防 ENOENT)", async () => {
  const dir = makeTempDir();
  try {
    const kernel = spawnKernel(dir, path.join(dir, "sessions"));
    await collectUntil(kernel, (m) => m.type === "hello");
    send(kernel, { type: "hello_ack", version: "1.0" });
    // 创建会话并产生内容
    send(kernel, { id: "r1", type: "prompt", text: "看看目录" });
    await collectUntil(kernel, (m) => m.type === "agent_done");
    // 拿当前会话文件
    send(kernel, { id: "r2", type: "list_sessions" });
    const ls = await collectUntil(kernel, (m) => m.type === "response" && m.id === "r2");
    const sessions = (ls.find((m) => m.id === "r2") as { data?: { sessions?: { sessionFile: string }[] } }).data!.sessions!;
    const current = sessions[0]!.sessionFile;
    // 删除当前会话
    send(kernel, { id: "r3", type: "delete_session", sessionFile: current });
    const del = await collectUntil(kernel, (m) => m.type === "response" && m.id === "r3");
    const delResp = del.find((m) => m.id === "r3") as { ok?: boolean; data?: { session?: { sessionFile: string } } };
    assert.equal(delResp.ok, true);
    assert.ok(delResp.data?.session, "删除当前会话应返回新会话");
    assert.notEqual(delResp.data!.session!.sessionFile, current);
    // 旧文件已删
    const fs = await import("node:fs");
    assert.equal(fs.existsSync(current), false);
    // 后续对话正常 (不 ENOENT)
    send(kernel, { id: "r4", type: "prompt", text: "看看目录" });
    await collectUntil(kernel, (m) => m.type === "agent_done");
    kernel.stdin!.end();
    await waitExit(kernel);
  } finally {
    cleanupTempDir(dir);
  }
});

test("E2E: 子进程 RPC 全链路 + 懒创建会话 + resume 同一会话", async () => {
  const dir = makeTempDir();
  try {
    // ---- 第一次启动 (空工作空间: 不自动建会话) ----
    const kernel = spawnKernel(dir, path.join(dir, "sessions"));
    const hello = await collectUntil(kernel, (m) => m.type === "hello");
    assert.equal(hello[0]!.version, "1.0");
    assert.equal(hello[0]!.sessionFile, "", "空工作空间不应自动创建会话");

    send(kernel, { type: "hello_ack", version: "1.0" });
    send(kernel, { id: "r1", type: "prompt", text: "看看目录" });

    const untilDone = await collectUntil(kernel, (m) => m.type === "agent_done");
    const types = untilDone.map((m) => m.type);
    for (const expected of [
      "response", // prompt 被接受
      "agent_start",
      "message_delta",
      "tool_call", // fake 场景: ls
      "tool_status",
      "tool_result",
      "message_complete",
      "agent_done",
    ]) {
      assert.ok(types.includes(expected), `缺少事件: ${expected}`);
    }
    assert.equal(untilDone.filter((m) => m.type === "error").length, 0);
    const resp = untilDone.find((m) => m.id === "r1");
    assert.ok(resp && resp.ok === true);

    // prompt 懒创建了会话 → 工作空间应有 1 个会话
    send(kernel, { id: "r2", type: "list_workspaces" });
    const wsLines = await collectUntil(kernel, (m) => m.type === "response" && m.id === "r2");
    const wsResp = wsLines.find((m) => m.id === "r2") as { data?: { workspaces?: { sessions: unknown[] }[] } };
    assert.equal(wsResp.data?.workspaces?.[0]?.sessions.length, 1);
    const sessionFile = wsResp.data!.workspaces![0]!.sessions[0]!.sessionFile as string;
    assert.ok(sessionFile.endsWith(".jsonl"));

    kernel.stdin!.end();
    await waitExit(kernel);

    // ---- 第二次启动: 应恢复同一会话文件 (R5-3) ----
    const kernel2 = spawnKernel(dir, path.join(dir, "sessions"));
    const hello2 = await collectUntil(kernel2, (m) => m.type === "hello");
    assert.equal(hello2[0]!.sessionFile, sessionFile);
    kernel2.stdin!.end();
    await waitExit(kernel2);
  } finally {
    cleanupTempDir(dir);
  }
});
