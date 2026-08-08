import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { builtinTools } from "./index.js";
import type { Tool } from "./tool.js";
import { makeTempDir, cleanupTempDir } from "../test-utils.js";

const tool = (name: string): Tool => builtinTools.find((t) => t.name === name)!;
const ctx = (cwd: string) => ({ cwd, signal: new AbortController().signal });

test("工具: read/write/edit 基本流", async () => {
  const dir = makeTempDir();
  try {
    const w = tool("write");
    await w.execute({ path: "a/b.txt", content: "line1\nline2\nline3\n" }, ctx(dir));
    assert.ok(fs.existsSync(path.join(dir, "a", "b.txt"))); // 自动创建父目录

    const r = tool("read");
    const res = await r.execute({ path: "a/b.txt" }, ctx(dir));
    assert.ok(res.content.includes("line2"));

    const limited = await r.execute({ path: "a/b.txt", offset: 2, limit: 1 }, ctx(dir));
    assert.ok(limited.content.includes("line2"));
    assert.ok(!limited.content.includes("line3"));
  } finally {
    cleanupTempDir(dir);
  }
});

test("工具: edit 唯一匹配 / 不唯一报错 / replaceAll", async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, "f.txt"), "aaa\nbbb\naaa\n");
    const e = tool("edit");
    await e.execute({ path: "f.txt", oldText: "bbb", newText: "BBB" }, ctx(dir));
    assert.ok(fs.readFileSync(path.join(dir, "f.txt"), "utf8").includes("BBB"));

    await assert.rejects(
      () => e.execute({ path: "f.txt", oldText: "aaa", newText: "XXX" }, ctx(dir)),
      /不唯一|多次/,
    );
    await e.execute({ path: "f.txt", oldText: "aaa", newText: "XXX", replaceAll: true }, ctx(dir));
    assert.ok(!fs.readFileSync(path.join(dir, "f.txt"), "utf8").includes("aaa"));
    await assert.rejects(() => e.execute({ path: "f.txt", oldText: "不存在", newText: "x" }, ctx(dir)));
  } finally {
    cleanupTempDir(dir);
  }
});

test("工具: bash 输出与退出码 (Windows cmd)", async () => {
  const dir = makeTempDir();
  try {
    const b = tool("bash");
    const ok = await b.execute({ command: "echo hello-ki" }, ctx(dir));
    assert.equal(ok.isError, undefined);
    assert.ok(ok.content.includes("hello-ki"));

    const bad = await b.execute({ command: "exit 3" }, ctx(dir));
    assert.equal(bad.isError, true);
    assert.ok(bad.content.includes("exit code 3"));
  } finally {
    cleanupTempDir(dir);
  }
});

test("工具: grep/find/ls", async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, "alpha.ts"), "const x = 1;\n// TODO: fix me\n");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "beta.md"), "hello world\n");

    const g = tool("grep");
    const gres = await g.execute({ pattern: "TODO" }, ctx(dir));
    assert.ok(gres.content.includes("alpha.ts:2"));
    assert.equal(gres.content.includes("beta.md"), false);

    const f = tool("find");
    const fres = await f.execute({ pattern: "\\.ts$" }, ctx(dir));
    assert.ok(fres.content.includes("alpha.ts"));
    assert.equal(fres.content.includes("beta.md"), false);

    const l = tool("ls");
    const lres = await l.execute({ path: "." }, ctx(dir));
    assert.ok(lres.content.includes("alpha.ts"));
    assert.ok(lres.content.includes("sub"));
  } finally {
    cleanupTempDir(dir);
  }
});

test("工具: read 不存在文件报错", async () => {
  const dir = makeTempDir();
  try {
    await assert.rejects(() => tool("read").execute({ path: "nope.txt" }, ctx(dir)));
  } finally {
    cleanupTempDir(dir);
  }
});
