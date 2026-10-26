import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { builtinTools } from "./index.js";
import { isReadonlyCommand } from "./bash.js";
import { htmlToText } from "./web_fetch.js";
import type { Tool } from "./tool.js";
import { makeTempDir, cleanupTempDir } from "../test-utils.js";

const tool = (name: string): Tool => builtinTools.find((t) => t.name === name)!;
const ctx = (cwd: string) => ({ cwd, signal: new AbortController().signal, toolCallId: "test-call" });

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

test("工具: edit 多处替换 (edits 数组)", async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, "multi.txt"), "alpha\nbeta\ngamma\n", "utf8");
    const e = tool("edit");
    const res = await e.execute(
      { path: "multi.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }, { oldText: "gamma", newText: "GAMMA" }] },
      ctx(dir),
    );
    assert.ok(res.content.includes("2 处替换"));
    const content = fs.readFileSync(path.join(dir, "multi.txt"), "utf8");
    assert.ok(content.includes("ALPHA") && content.includes("GAMMA") && content.includes("beta"));
    // 某处未匹配 → 全部不写盘
    await assert.rejects(() => e.execute({ path: "multi.txt", edits: [{ oldText: "beta", newText: "B" }, { oldText: "不存在", newText: "x" }] }, ctx(dir)));
    assert.ok(fs.readFileSync(path.join(dir, "multi.txt"), "utf8").includes("beta")); // 第一个也不应生效
  } finally {
    cleanupTempDir(dir);
  }
});

test("工具: bash 只读命令白名单", () => {
  // 读命令自动执行
  assert.equal(isReadonlyCommand("git status"), true);
  assert.equal(isReadonlyCommand("git diff HEAD"), true);
  assert.equal(isReadonlyCommand("git log --oneline -5"), true);
  assert.equal(isReadonlyCommand("ls -la"), true);
  assert.equal(isReadonlyCommand("cat README.md"), true);
  assert.equal(isReadonlyCommand("node --version"), true);
  // 写命令需确认
  assert.equal(isReadonlyCommand("rm -rf build"), false);
  assert.equal(isReadonlyCommand("npm install"), false);
  assert.equal(isReadonlyCommand("git commit -m x"), false);
  assert.equal(isReadonlyCommand("git push"), false);
  // 组合/重定向/替换符 → 一律不可信
  assert.equal(isReadonlyCommand("cat x; rm -rf y"), false);
  assert.equal(isReadonlyCommand("ls && rm -rf x"), false);
  assert.equal(isReadonlyCommand("cat foo > bar"), false);
  assert.equal(isReadonlyCommand("echo $(whoami)"), false);
  // bash 工具的 isReadOnly 是动态函数
  const b = tool("bash");
  assert.equal(typeof b.isReadOnly, "function");
  assert.equal((b.isReadOnly as (p: unknown) => boolean)({ command: "git status" }), true);
  assert.equal((b.isReadOnly as (p: unknown) => boolean)({ command: "rm -rf x" }), false);
});

test("工具: htmlToText 基本净化", () => {
  const html = `<html><head><style>body{}</style><script>alert(1)</script></head><body><h1>标题</h1><p>段落 &amp; 实体</p><div>第二行</div></body></html>`;
  const text = htmlToText(html);
  assert.ok(text.includes("标题"));
  assert.ok(text.includes("段落 & 实体"));
  assert.ok(text.includes("第二行"));
  assert.equal(text.includes("alert"), false);
  assert.equal(text.includes("body{}"), false);
});

test("工具: edit/write 产出 diff 元数据 (+N/-N + unified diff)", async () => {
  const dir = makeTempDir();
  try {
    const w = tool("write");
    const created = await w.execute({ path: "src/a.ts", content: "const a = 1;\nconst b = 2;\n" }, ctx(dir));
    const c0 = created.changes?.[0];
    assert.ok(c0, "write 新文件应有 changes");
    assert.equal(c0.path, "src/a.ts");
    assert.equal(c0.created, true);
    assert.equal(c0.added, 2);
    assert.equal(c0.removed, 0);
    assert.ok(c0.diff?.includes("+const a = 1;"));

    const e = tool("edit");
    const edited = await e.execute(
      { path: "src/a.ts", oldText: "const b = 2;", newText: "const b = 3;\nconst c = 4;" },
      ctx(dir),
    );
    const c1 = edited.changes?.[0];
    assert.ok(c1, "edit 应有 changes");
    assert.equal(c1.added, 2);
    assert.equal(c1.removed, 1);
    assert.equal(c1.created, undefined);
    assert.ok(c1.diff?.startsWith("@@"));
    assert.ok(c1.diff?.includes("-const b = 2;"));
    assert.ok(c1.diff?.includes("+const c = 4;"));

    const overwritten = await w.execute({ path: "src/a.ts", content: "const a = 1;\n" }, ctx(dir));
    const c2 = overwritten.changes?.[0];
    assert.ok(c2, "write 覆盖应有 changes");
    assert.equal(c2.added, 0);
    assert.equal(c2.removed, 2);

    // 内容未变 → 不伪造 0/0 元数据
    const noop = await w.execute({ path: "src/a.ts", content: "const a = 1;\n" }, ctx(dir));
    assert.equal(noop.changes, undefined);
  } finally {
    cleanupTempDir(dir);
  }
});
