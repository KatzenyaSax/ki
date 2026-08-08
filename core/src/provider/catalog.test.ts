import { test } from "node:test";
import assert from "node:assert/strict";
import { matchCatalog, resolveContextWindow, BUILTIN_CATALOG } from "./catalog.js";

test("模型目录: 前缀匹配 (pi 数据: deepseek-v4 = 1M, claude = 200k)", () => {
  assert.equal(matchCatalog("deepseek-v4-flash"), 1_000_000);
  assert.equal(matchCatalog("deepseek-v4-pro"), 1_000_000);
  assert.equal(matchCatalog("deepseek-chat"), 128_000);
  assert.equal(matchCatalog("claude-sonnet-4-5"), 200_000);
  assert.equal(matchCatalog("claude-fable-5"), 1_000_000);
  assert.equal(matchCatalog("gemini-2.5-pro"), 1_000_000);
  assert.equal(matchCatalog("gpt-5"), 400_000);
  assert.equal(matchCatalog("gpt-4o"), 128_000);
});

test("模型目录: 未知模型回退默认 200k; 显式设置最优先", () => {
  assert.equal(resolveContextWindow("my-custom-model"), 200_000);
  assert.equal(resolveContextWindow("deepseek-v4-flash", 64_000), 64_000);
  assert.equal(resolveContextWindow("my-custom-model", 500_000), 500_000);
});

test("模型目录: 远程目录覆盖内置表 (匹配优先于内置)", async () => {
  const url = "data:application/json," + encodeURIComponent(JSON.stringify({ models: [{ id: "custom-x", contextWindow: 999_999 }] }));
  // 远程条目在 refreshCatalog 后生效
  const { refreshCatalog } = await import("./catalog.js");
  await refreshCatalog(url);
  assert.equal(resolveContextWindow("custom-x"), 999_999);
  assert.equal(resolveContextWindow("deepseek-v4-flash"), 1_000_000); // 内置不受影响
  void BUILTIN_CATALOG;
});
