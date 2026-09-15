import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { assessToolCall } from "./policy.js";
import { bashPathRisk, isInsideWorkspace, isSecretPath, isUntrustedProjectDoc } from "./paths.js";

const WS = path.resolve(os.tmpdir(), "ki-security-ws");

// ============ 秘密路径 ============

test("security: 秘密路径判定 (.env/.ssh/credentials/私钥)", () => {
  assert.equal(isSecretPath(path.join(WS, ".env")), true);
  assert.equal(isSecretPath(path.join(WS, ".env.local")), true);
  assert.equal(isSecretPath(path.join(WS, ".ssh", "id_rsa")), true);
  assert.equal(isSecretPath(path.join(WS, "config", "credentials.json")), true);
  assert.equal(isSecretPath(path.join(WS, "secrets.yaml")), true);
  assert.equal(isSecretPath(path.join(WS, "certs", "server.pem")), true);
  assert.equal(isSecretPath(path.join(WS, ".npmrc")), true);
  assert.equal(isSecretPath(path.join(WS, ".aws", "credentials")), true);
});

test("security: 普通路径不误报", () => {
  assert.equal(isSecretPath(path.join(WS, "src", "main.ts")), false);
  assert.equal(isSecretPath(path.join(WS, "environment.md")), false); // 非 .env
  assert.equal(isSecretPath(path.join(WS, "docs", "secrets-design.md")), false);
  assert.equal(isSecretPath(path.join(WS, ".ssh", "id_rsa.pub")), true); // .ssh 目录整体保守
  assert.equal(isSecretPath(path.join(WS, "public", "id_rsa.pub")), false); // 公钥不作为私钥
});

// ============ 工作区边界 ============

test("security: 工作区边界 (含子路径/父目录/兄弟目录)", () => {
  assert.equal(isInsideWorkspace(path.join(WS, "a", "b.txt"), WS), true);
  assert.equal(isInsideWorkspace(WS, WS), true);
  assert.equal(isInsideWorkspace(path.join(WS, "..", "other.txt"), WS), false);
  assert.equal(isInsideWorkspace(path.resolve(WS, "..", "sibling"), WS), false);
});

test("security: bash 命令路径风险粗判", () => {
  assert.deepEqual(bashPathRisk("git status", WS), { secret: false, outside: false });
  assert.deepEqual(bashPathRisk("ls .", WS), { secret: false, outside: false });
  assert.deepEqual(bashPathRisk("cat .env", WS), { secret: true, outside: false });
  assert.deepEqual(bashPathRisk("cat ../outside.txt", WS), { secret: false, outside: true });
  assert.deepEqual(bashPathRisk("cat /etc/hosts", WS), { secret: false, outside: true });
  assert.deepEqual(bashPathRisk("cat /dev/null", WS), { secret: false, outside: false });
  assert.deepEqual(bashPathRisk("echo hello-world", WS), { secret: false, outside: false });
  assert.deepEqual(bashPathRisk('wc -l "src/a b.txt"', WS), { secret: false, outside: false });
});

test("security: 未信任项目文档判定", () => {
  assert.equal(isUntrustedProjectDoc(path.join(WS, "AGENTS.md"), WS), true);
  assert.equal(isUntrustedProjectDoc(path.join(WS, "sub", "CLAUDE.md"), WS), true);
  assert.equal(isUntrustedProjectDoc(path.join(WS, ".ki", "skills", "x", "SKILL.md"), WS), true);
  assert.equal(isUntrustedProjectDoc(path.join(WS, "src", "main.ts"), WS), false);
  assert.equal(isUntrustedProjectDoc(path.join(WS, "..", "AGENTS.md"), WS), false);
});

// ============ 三态评定 ============

const assess = (toolName: string, isReadOnly: boolean, params: unknown, extra: { contaminated?: boolean; untrustedWorkspace?: boolean } = {}) =>
  assessToolCall({
    toolName,
    isReadOnly,
    params,
    workspace: WS,
    contaminated: extra.contaminated ?? false,
    untrustedWorkspace: extra.untrustedWorkspace,
  });

test("security: 工作区内 read → read 快速通道, 无污染", () => {
  const a = assess("read", true, { path: "src/main.ts" });
  assert.equal(a.access, "read");
  assert.deepEqual(a.reasons, []);
  assert.deepEqual(a.taint, []);
});

test("security: 秘密路径 read → sensitive (免确认的例外, 要确认)", () => {
  const a = assess("read", true, { path: ".env" });
  assert.equal(a.access, "sensitive");
  assert.deepEqual(a.reasons, ["secret"]);
});

test("security: 出界 read → 静默 read, 但登记污染", () => {
  const a = assess("read", true, { path: "../outside.txt" });
  assert.equal(a.access, "read");
  assert.deepEqual(a.reasons, []);
  assert.equal(a.taint.length, 1);
  assert.equal(a.taint[0]!.kind, "file");
});

test("security: 工作区内 write → write (会话放行可穿透)", () => {
  const a = assess("write", false, { path: "a.txt" });
  assert.equal(a.access, "write");
  assert.deepEqual(a.reasons, []);
});

test("security: 出界 write → sensitive (出界确认 = 穿透会话放行)", () => {
  const a = assess("write", false, { path: "../a.txt" });
  assert.equal(a.access, "sensitive");
  assert.deepEqual(a.reasons, ["outside"]);
});

test("security: 污染状态下写工具 → sensitive + contaminated", () => {
  const a = assess("write", false, { path: "a.txt" }, { contaminated: true });
  assert.equal(a.access, "sensitive");
  assert.deepEqual(a.reasons, ["contaminated"]);
  // 读工具保持静默 (污染只影响写类)
  const r = assess("read", true, { path: "a.txt" }, { contaminated: true });
  assert.equal(r.access, "read");
});

test("security: 未信任工作空间的项目文档 read → 污染但静默", () => {
  const a = assess("read", true, { path: "AGENTS.md" }, { untrustedWorkspace: true });
  assert.equal(a.access, "read");
  assert.equal(a.taint.length, 1);
  assert.ok(a.taint[0]!.label.includes("未信任"));
});

test("security: bash 白名单纯读含出界/秘密路径 → sensitive", () => {
  assert.equal(assess("bash", true, { command: "cat .env" }).access, "sensitive");
  assert.equal(assess("bash", true, { command: "cat ../x.txt" }).access, "sensitive");
  assert.equal(assess("bash", true, { command: "git status" }).access, "read");
  // 非白名单写命令 + 污染 → sensitive
  const b = assess("bash", false, { command: "npm install" }, { contaminated: true });
  assert.equal(b.access, "sensitive");
  assert.deepEqual(b.reasons, ["contaminated"]);
});

test("security: MCP 写工具 + 污染 → sensitive; MCP 读不计敏感", () => {
  assert.equal(assess("mcp__server__write", false, {}, { contaminated: true }).access, "sensitive");
  assert.equal(assess("mcp__server__read", true, {}, { contaminated: true }).access, "read");
});
