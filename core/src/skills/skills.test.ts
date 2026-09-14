import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { scanSkills, formatSkillsForPrompt, toSkillInfos } from "./skills.js";
import { makeTempDir, cleanupTempDir } from "../test-utils.js";

const writeSkill = (base: string, name: string, content: string) => {
  const dir = path.join(base, ".ki", "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), content, "utf8");
};

test("skills: 解析 frontmatter (单行 / 块描述 / BOM / 无 frontmatter)", () => {
  const dir = makeTempDir();
  try {
    writeSkill(dir, "single", "---\nname: single\ndescription: 单行描述\n---\n\n# Body\n");
    writeSkill(dir, "block", "---\nname: block\ndescription: |\n  第一行描述\n  第二行继续\n---\n\n# Body\n");
    writeSkill(dir, "bom", "\uFEFF---\nname: bom\ndescription: 带 BOM\n---\n\n");
    writeSkill(dir, "nofm", "# 无 frontmatter\n");
    const skills = scanSkills(dir);
    const byName = new Map(skills.map((s) => [s.name, s]));
    assert.equal(byName.get("single")!.description, "单行描述");
    assert.ok(byName.get("block")!.description.includes("第一行描述"));
    assert.ok(byName.get("block")!.description.includes("第二行继续"));
    assert.equal(byName.get("bom")!.description, "带 BOM");
    assert.equal(byName.has("nofm"), false); // 无 frontmatter 不加载
  } finally {
    cleanupTempDir(dir);
  }
});

test("skills: 项目级覆盖同名全局技能 + L1 清单格式", () => {
  const dir = makeTempDir();
  const fakeHome = path.join(dir, "fake-home");
  try {
    // 项目级技能 (优先级高)
    writeSkill(dir, "dup", "---\nname: dup\ndescription: 项目级版本\n---\n");
    // 全局同名技能 (应被项目级覆盖)
    const globalSkillDir = path.join(fakeHome, ".ki", "skills", "dup");
    fs.mkdirSync(globalSkillDir, { recursive: true });
    fs.writeFileSync(path.join(globalSkillDir, "SKILL.md"), "---\nname: dup\ndescription: 全局版本\n---\n", "utf8");
    // 全局独立技能
    const otherDir = path.join(fakeHome, ".ki", "skills", "other");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, "SKILL.md"), "---\nname: other\ndescription: 全局独立\n---\n", "utf8");

    const skills = scanSkills(dir, fakeHome);
    assert.equal(skills.length, 2); // dup 覆盖, other 保留
    const dup = skills.find((s) => s.name === "dup")!;
    assert.equal(dup.source, "project");
    assert.ok(dup.description.includes("项目级版本")); // 项目级覆盖全局
    const other = skills.find((s) => s.name === "other")!;
    assert.equal(other.source, "global");
    // L1 清单
    const prompt = formatSkillsForPrompt(skills);
    assert.ok(prompt.includes("Skills (load on demand"));
    assert.ok(prompt.includes("- dup: 项目级版本"));
    assert.ok(prompt.includes("load: read"));
    // RPC 清单
    const infos = toSkillInfos(skills);
    assert.equal(infos.length, 2);
  } finally {
    cleanupTempDir(dir);
  }
});

test("skills: 无技能时清单为空字符串", () => {
  const dir = makeTempDir();
  try {
    assert.equal(formatSkillsForPrompt(scanSkills(dir, path.join(dir, "fake-home"))), "");
  } finally {
    cleanupTempDir(dir);
  }
});
