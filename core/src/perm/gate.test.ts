import { test } from "node:test";
import assert from "node:assert/strict";
import type { ConfirmDecision } from "@ki/shared";
import { PermissionGate } from "./gate.js";

const readOnlyPayload = { toolCallId: "c1", tool: "read" as const, summary: "读取文件", params: {} };
const writePayload = { toolCallId: "c2", tool: "write" as const, summary: "修改文件", params: {} };

test("权限门: 只读工具自动放行, 不弹确认", async () => {
  let confirmCalls = 0;
  const gate = new PermissionGate();
  const r = await gate.check(true, readOnlyPayload, async () => {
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
  assert.equal(await gate.check(false, writePayload, confirmSpy(["allow"])), "run");

  const gate2 = new PermissionGate();
  assert.equal(await gate2.check(false, writePayload, confirmSpy(["reject"])), "reject");
});

test("权限门: allow_session → 后续写工具不再确认; disableAutoApprove 恢复", async () => {
  let confirmCalls = 0;
  const gate = new PermissionGate();
  const spy = async (): Promise<ConfirmDecision> => {
    confirmCalls++;
    return "allow_session";
  };
  assert.equal(await gate.check(false, writePayload, spy), "run");
  assert.equal(gate.autoApprove, true);
  // 会话级放行后: 直接放行, 不再弹确认
  assert.equal(await gate.check(false, writePayload, spy), "run");
  assert.equal(confirmCalls, 1);
  // 关闭后恢复确认
  gate.disableAutoApprove();
  assert.equal(await gate.check(false, writePayload, spy), "run");
  assert.equal(confirmCalls, 2);
});
