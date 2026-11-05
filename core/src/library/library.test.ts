import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { LibraryService } from "./service.js";
import { LibraryError } from "./types.js";
import { makeTempDir, cleanupTempDir } from "../test-utils.js";

function service(root: string): LibraryService {
  return new LibraryService({ root, log: () => {} });
}

test("LibraryService: 创建/读取/列表/最近访问/重命名/导出", () => {
  const dir = makeTempDir();
  try {
    const lib = service(dir);
    const f = lib.createFile({ name: "笔记.md", bytes: Buffer.from("# hello\nworld\n", "utf8") });
    assert.equal(f.revision, 1);
    assert.equal(f.kind, "text");
    assert.equal(f.extension, ".md");
    assert.equal(lib.readFileBytes(f.id).toString("utf8"), "# hello\nworld\n");

    lib.markOpened(f.id);
    assert.ok(lib.listFiles()[0]!.lastOpenedAt > 0);

    const renamed = lib.renameFile(f.id, "计划.md");
    assert.equal(renamed.name, "计划.md");
    assert.equal(renamed.revision, 1); // 重命名不产生新内容版本

    const out = path.join(dir, "out", "计划.md");
    lib.exportFile(f.id, out);
    assert.deepEqual(fs.readFileSync(out), Buffer.from("# hello\nworld\n", "utf8"));
    // 导出不改动库内 revision
    assert.equal(lib.getFile(f.id).revision, 1);
  } finally {
    cleanupTempDir(dir);
  }
});

test("LibraryService: 同名导入不覆盖 + 导入是复制", () => {
  const dir = makeTempDir();
  try {
    const src = path.join(dir, "src");
    fs.mkdirSync(src);
    const file = path.join(src, "data.csv");
    fs.writeFileSync(file, "a,b\n1,2\n", "utf8");
    const libDir = path.join(dir, "library");
    const lib = service(libDir);

    const [a] = lib.importFiles([file]);
    const [b] = lib.importFiles([file]);
    assert.equal(a!.name, "data.csv");
    assert.equal(b!.name, "data (2).csv");
    assert.notEqual(a!.id, b!.id);
    assert.equal(fs.readFileSync(file, "utf8"), "a,b\n1,2\n"); // 源文件不被移动/修改
    assert.equal(lib.readFileBytes(a!.id).toString("utf8"), "a,b\n1,2\n");
    assert.equal(lib.listFiles().length, 2);
  } finally {
    cleanupTempDir(dir);
  }
});

test("LibraryService: 任何 fileId/路径串都不能逃出 Library", () => {
  const dir = makeTempDir();
  try {
    const lib = service(dir);
    const outside = path.join(dir, "outside.txt");
    fs.writeFileSync(outside, "secret", "utf8");
    for (const id of ["../outside.txt", outside, "..", "a/b", "not-a-uuid"]) {
      assert.throws(
        () => lib.readFileBytes(id),
        (err: unknown) => err instanceof LibraryError && err.code === "INVALID_ID",
        `应拒绝 ${id}`,
      );
    }
    // 不存在的合法 id → NOT_FOUND (不泄露路径)
    assert.throws(
      () => lib.readFileBytes(crypto.randomUUID()),
      (err: unknown) => err instanceof LibraryError && err.code === "NOT_FOUND",
    );
    // 导入目录/符号链接被拒绝
    assert.throws(
      () => lib.importFiles([path.dirname(outside)]),
      (err: unknown) => err instanceof LibraryError && err.code === "INVALID_FILE",
    );
  } finally {
    cleanupTempDir(dir);
  }
});

test("LibraryService: revision 冲突不覆盖新内容 + 旧版本仍可读", () => {
  const dir = makeTempDir();
  try {
    const lib = service(dir);
    const f = lib.createFile({ name: "a.txt", bytes: Buffer.from("v1") });
    const v2 = lib.writeRevision(f.id, Buffer.from("v2"), { expectedRevision: 1 });
    assert.equal(v2.revision, 2);
    assert.throws(
      () => lib.writeRevision(f.id, Buffer.from("v3-stale"), { expectedRevision: 1 }),
      (err: unknown) => err instanceof LibraryError && err.code === "REVISION_CONFLICT",
    );
    assert.equal(lib.readFileBytes(f.id).toString("utf8"), "v2");
    assert.equal(lib.readFileBytes(f.id, 1).toString("utf8"), "v1"); // 旧 revision 不可变
    assert.equal(lib.getFile(f.id).revision, 2);
  } finally {
    cleanupTempDir(dir);
  }
});

test("LibraryService: 软删除 / 恢复 / 回收站列表", () => {
  const dir = makeTempDir();
  try {
    const lib = service(dir);
    const f = lib.createFile({ name: "临时.txt", bytes: Buffer.from("x") });
    lib.deleteFile(f.id);
    assert.equal(lib.listFiles().length, 0);
    assert.equal(lib.listTrash().length, 1);
    assert.throws(
      () => lib.readFileBytes(f.id),
      (err: unknown) => err instanceof LibraryError && err.code === "NOT_FOUND",
    );
    const restored = lib.restoreFile(f.id);
    assert.equal(restored.name, "临时.txt");
    assert.equal(lib.listTrash().length, 0);
    assert.equal(lib.readFileBytes(f.id).toString("utf8"), "x");
  } finally {
    cleanupTempDir(dir);
  }
});

test("LibraryService: 重启后列表与最近访问不丢", () => {
  const dir = makeTempDir();
  try {
    const lib = service(dir);
    const a = lib.createFile({ name: "a.txt", bytes: Buffer.from("a") });
    const b = lib.createFile({ name: "b.txt", bytes: Buffer.from("b") });
    lib.markOpened(a.id);

    const reopened = service(dir);
    const list = reopened.listFiles();
    assert.equal(list.length, 2);
    assert.equal(list[0]!.id, a.id); // 最近访问优先
    assert.ok(list[1]!.id === b.id);
  } finally {
    cleanupTempDir(dir);
  }
});

test("LibraryService: 元数据损坏不丢内容 (备份回退 / 对象重建)", () => {
  const dir = makeTempDir();
  try {
    const lib = service(dir);
    const f = lib.createFile({ name: "重要.txt", bytes: Buffer.from("important") });
    lib.renameFile(f.id, "重要-改名.txt"); // 触发第二次写入 → 生成 .bak

    const meta = path.join(dir, "metadata", "files.json");
    fs.writeFileSync(meta, "{ not json", "utf8");
    const recovered = service(dir);
    const list = recovered.listFiles();
    assert.equal(list.length, 1);
    assert.equal(recovered.readFileBytes(list[0]!.id).toString("utf8"), "important");
    // 回退到上一次成功写入的元数据 (上一次 save 之前): 名称回退一步, 内容不丢
    assert.equal(list[0]!.name, "重要.txt");

    // 备份也损坏 → 从 objects 重建 (内容仍在, 名称降级为恢复项)
    fs.writeFileSync(meta, "broken", "utf8");
    fs.rmSync(`${meta}.bak`, { force: true });
    const rebuilt = service(dir);
    const rebuiltList = rebuilt.listFiles();
    assert.equal(rebuiltList.length, 1);
    assert.equal(rebuilt.readFileBytes(rebuiltList[0]!.id).toString("utf8"), "important");
  } finally {
    cleanupTempDir(dir);
  }
});
