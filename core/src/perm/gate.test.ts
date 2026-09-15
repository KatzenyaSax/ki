import { test } from "node:test";
import assert from "node:assert/strict";
import type { ConfirmDecision } from "@ki/shared";
import { PermissionGate, type ConfirmRequestPayload } from "./gate.js";

const readPayload = { toolCallId: "c1", tool: "read" as const, summary: "读取文件", params: {} };
const writePayload = { toolCallId: "c2", tool: "write" as const, summary: "修改文件", params: {} };
const sensitivePayload = {
  toolCallId: "c3",
  tool: "write" as const,
  summary: "修改文件",
  params: {},
  sensitive: true,
  reasons: ["secret" as const],
};

test("权限门: 只读 (read) 自动放行, 不弹确认", async () => {
  let confirmCalls = 0;
  const gate = new PermissionGate();
  const r = await gate.check("read", readPayload, async () => {
    confirmCalls++;
    return "allow";
  });
  assert.equal(r, "run");
  assert.equal(confirmCalls, 0);
});

const confirmSpy =
  (decisions: ConfirmDecision[]) =>
  async (): Promise<ConfirmDecision> =>
    decisions.shift() ?? "allow";

test("权限门: 写工具 allow → 放行; reject → 拒绝", async () => {
  const gate = new PermissionGate();
  assert.equal(await gate.check("write", writePayload, confirmSpy(["allow"])), "run");

  const gate2 = new PermissionGate();
  assert.equal(await gate2.check("write", writePayload, confirmSpy(["reject"])), "reject");
});

test("权限门: allow_session → 后续写工具不再确认; disableAutoApprove 恢复", async () => {
  let confirmCalls = 0;
  const gate = new PermissionGate();
  const spy = async (): Promise<ConfirmDecision> => {
    confirmCalls++;
    return "allow_session";
  };
  assert.equal(await gate.check("write", writePayload, spy), "run");
  assert.equal(gate.autoApprove, true);
  // 会话级放行后: 直接放行, 不再弹确认
  assert.equal(await gate.check("write", writePayload, spy), "run");
  assert.equal(confirmCalls, 1);
  // 关闭后恢复确认
  gate.disableAutoApprove();
  assert.equal(await gate.check("write", writePayload, spy), "run");
  assert.equal(confirmCalls, 2);
});

test("权限门: sensitive 穿透会话级放行 (autoApprove 失效)", async () => {
  let confirmCalls = 0;
  let seen: ConfirmRequestPayload | undefined;
  const gate = new PermissionGate();
  gate.autoApprove = true;
  const r = await gate.check("sensitive", sensitivePayload, async (req) => {
    confirmCalls++;
    seen = req;
    return "allow";
  });
  assert.equal(r, "run");
  assert.equal(confirmCalls, 1, "sensitive 必须确认, 不受 autoApprove 影响");
  assert.equal(seen?.sensitive, true);
  assert.deepEqual(seen?.reasons, ["secret"]);
});

test("权限门: sensitive 确认时 allow_session 不开启会话放行", async () => {
  let confirmCalls = 0;
  const gate = new PermissionGate();
  const spy = async (): Promise<ConfirmDecision> => {
    confirmCalls++;
    return "allow_session";
  };
  assert.equal(await gate.check("sensitive", sensitivePayload, spy), "run");
  assert.equal(gate.autoApprove, false, "sensitive 的 allow_session 不应开启放行");
  // 后续普通写仍要确认
  assert.equal(await gate.check("write", writePayload, spy), "run");
  assert.equal(confirmCalls, 2);
});
