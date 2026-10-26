import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import crypto from "node:crypto";
import fs from "node:fs";
import { Session, SessionManager, listAllWorkspaces, findWorkspaceDir } from "./session.js";
import { makeTempDir, cleanupTempDir } from "../test-utils.js";

test("Session: 写入与重放 (resume) 保持一致", () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, "s.jsonl");
    const s = Session.create(file);
    s.setTitle("第一个会话");
    s.appendUser("帮我看看这个项目");
    s.appendAssistant("msg-1", "好的，我先看看。", [
      { id: "call-1", tool: "ls", params: { path: "." }, summary: "列出目录" },
    ]);
    s.appendToolResult("call-1", "file a.txt\nfile b.txt", {
      changes: [{ path: "a.txt", added: 1, removed: 0, diff: "@@ -1,0 +1,1 @@\n+a" }],
    });
    s.appendAssistant("msg-2", "这是文件列表。", []);
    assert.equal(s.title, "第一个会话");
    assert.equal(s.getMessages().length, 3);

    // 重新打开 (模拟崩溃后 resume)
    const reopened = Session.open(file);
    assert.equal(reopened.title, "第一个会话");
    assert.deepEqual(reopened.toInfo(), s.toInfo());
    const second = reopened.getMessages()[1]!;
    assert.equal(second.role, "assistant");
    if (second.role !== "assistant") throw new Error("unreachable");
    assert.equal(second.toolCalls[0]!.status, "done");
    assert.equal(second.toolCalls[0]!.result!.content, "file a.txt\nfile b.txt");
    assert.deepEqual(second.toolCalls[0]!.changes, [
      { path: "a.txt", added: 1, removed: 0, diff: "@@ -1,0 +1,1 @@\n+a" },
    ]);
  } finally {
    cleanupTempDir(dir);
  }
});

test("Session: 用量持久化 (重启后上下文占用不重置)", () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, "s.jsonl");
    const s = Session.create(file);
    s.appendUsage({ inputTokens: 100, outputTokens: 50 });
    s.appendContextSnapshot(8_000);
    s.appendUsage({ inputTokens: 30, outputTokens: 10, cacheRead: 500 });
    s.appendContextSnapshot(9_500);
    assert.equal(s.getUsage().inputTokens, 130);
    assert.equal(s.getUsage().outputTokens, 60);
    assert.equal(s.getUsage().cacheRead, 500);
    assert.equal(s.getLastInput(), 9_500);

    // 重放 (模拟重启)
    const reopened = Session.open(file);
    assert.equal(reopened.getUsage().inputTokens, 130);
    assert.equal(reopened.getUsage().outputTokens, 60);
    assert.equal(reopened.getUsage().cacheRead, 500);
    assert.equal(reopened.getLastInput(), 9_500); // 最后一条快照生效
    assert.equal(reopened.toInfo().usage?.inputTokens, 130);
    assert.equal(reopened.toInfo().lastInput, 9_500);
  } finally {
    cleanupTempDir(dir);
  }
});

test("Session: 思考过程持久化 (重启后可恢复)", () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, "s.jsonl");
    const s = Session.create(file);
    s.appendUser("问个问题");
    s.appendAssistant("a1", "回答", [], false, "思考过程全文");
    s.appendAssistant("a2", "", [{ id: "c1", tool: "ls", params: {}, summary: "列出" }], false, "先思考再行动");
    s.appendToolResult("c1", "ok");

    // 重放 (模拟重启)
    const reopened = Session.open(file);
    const msgs = reopened.getMessages();
    const a1 = msgs[1]!;
    const a2 = msgs[2]!;
    if (a1.role !== "assistant" || a2.role !== "assistant") throw new Error("unreachable");
    assert.equal(a1.thinking, "思考过程全文");
    assert.equal(a2.thinking, "先思考再行动");
    assert.equal(a2.toolCalls[0]!.status, "done");
  } finally {
    cleanupTempDir(dir);
  }
});

test("Session: 拒绝与失败的状态标记", () => {
  const dir = makeTempDir();
  try {
    const s = Session.create(path.join(dir, "s.jsonl"));
    s.appendUser("改一下");
    s.appendAssistant("a1", "", [
      { id: "c1", tool: "write", params: {}, summary: "修改文件" },
      { id: "c2", tool: "bash", params: {}, summary: "执行命令" },
    ]);
    s.appendToolResult("c1", "用户拒绝了该操作", { rejected: true });
    s.appendToolResult("c2", "boom", { isError: true });
    const second = s.getMessages()[1]!;
    if (second.role !== "assistant") throw new Error("unreachable");
    const [c1, c2] = second.toolCalls;
    assert.equal(c1!.status, "rejected");
    assert.equal(c2!.status, "failed");
    assert.equal(c2!.result!.isError, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test("listAllWorkspaces: 扫描全部工作空间与会话 (按最近会话倒序)", () => {
  const base = makeTempDir();
  try {
    const wsA = path.join(base, "proj-a");
    const wsB = path.join(base, "proj-b");
    const hashA = crypto.createHash("sha1").update(path.resolve(wsA)).digest("hex").slice(0, 8);
    const hashB = crypto.createHash("sha1").update(path.resolve(wsB)).digest("hex").slice(0, 8);
    const dirA = path.join(base, hashA);
    const dirB = path.join(base, hashB);
    for (const [dir, ws] of [[dirA, wsA], [dirB, wsB]] as const) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, ".workspace"), path.resolve(ws), "utf8");
    }
    const sA = new SessionManager(dirA).create();
    sA.setTitle("项目 A 会话");
    const sB = new SessionManager(dirB).create();
    sB.setTitle("项目 B 会话");

    const list = listAllWorkspaces(base);
    assert.equal(list.length, 2);
    const a = list.find((w) => w.workspace === path.resolve(wsA));
    assert.ok(a);
    assert.equal(a!.sessions[0]!.title, "项目 A 会话");
    // 无 .workspace 标记的目录被忽略
    fs.mkdirSync(path.join(base, "no-marker"), { recursive: true });
    assert.equal(listAllWorkspaces(base).length, 2);
  } finally {
    cleanupTempDir(base);
  }
});

test("findWorkspaceDir: 按标记定位目录 (防误删)", () => {
  const base = makeTempDir();
  try {
    const ws = path.join(base, "proj");
    const hash = crypto.createHash("sha1").update(path.resolve(ws)).digest("hex").slice(0, 8);
    const dir = path.join(base, hash);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ".workspace"), path.resolve(ws), "utf8");
    // 无标记目录不被匹配
    fs.mkdirSync(path.join(base, "ghost"), { recursive: true });

    assert.equal(findWorkspaceDir(ws, base), dir);
    assert.equal(findWorkspaceDir(path.join(base, "other"), base), null);
  } finally {
    cleanupTempDir(base);
  }
});

test("SessionManager: 创建/列出/删除/打开最近", () => {
  const dir = makeTempDir();
  try {
    const mgr = new SessionManager(dir);
    const s1 = mgr.create();
    s1.setTitle("会话 A");
    const s2 = mgr.create();
    s2.setTitle("会话 B");
    const list = mgr.list();
    assert.equal(list.length, 2);
    // 标题反映最后一次 setTitle (追加的 meta, 而非首行的"新会话")
    assert.equal(list.find((s) => s.sessionFile === s1.sessionFile)?.title, "会话 A");
    assert.equal(list.find((s) => s.sessionFile === s2.sessionFile)?.title, "会话 B");
    assert.equal(mgr.open().sessionFile, s2.sessionFile); // 最近的在最前
    mgr.delete(s2.sessionFile);
    assert.equal(mgr.list().length, 1);
    assert.equal(mgr.open().sessionFile, s1.sessionFile);
  } finally {
    cleanupTempDir(dir);
  }
});
