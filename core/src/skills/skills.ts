import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { SkillInfo } from "@ki/shared";

/**
 * Skill 系统 (v2-④): 扫描 ki 专属目录, 解析 SKILL.md frontmatter (name/description)。
 * 渐进式披露: L1 = 清单注入系统提示; L2 = 模型按需 read SKILL.md 全文; L3 = 附件按需读取。
 * 只加载 ki 专属目录: <workspace>/.ki/skills (项目级) + ~/.ki/skills (全局); 项目级覆盖同名。
 */

export interface Skill {
  name: string;
  description: string;
  /** SKILL.md 绝对路径 (正斜杠, 供 read 工具使用) */
  filePath: string;
  baseDir: string;
  source: "project" | "global";
}

/** 解析 SKILL.md 的 frontmatter (name 单行 / description 单行或 `|` 块标量) */
function parseSkillFile(filePath: string, source: "project" | "global"): Skill | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""); // 剥 BOM
  } catch {
    return null;
  }
  if (!raw.startsWith("---")) return null;
  const end = raw.indexOf("\n---", 3);
  if (end < 0) return null;
  const fm = raw.slice(3, end);

  let name = "";
  let description = "";
  let inDescBlock = false;
  for (const line of fm.split("\n")) {
    if (inDescBlock) {
      if (/^\s+\S/.test(line)) {
        description += (description ? " " : "") + line.trim();
        continue;
      }
      inDescBlock = false;
    }
    const m = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!;
    const value = m[2] ?? "";
    if (key === "name") name = value.trim();
    else if (key === "description") {
      const v = value.trim();
      if (v === "|" || v === ">") inDescBlock = true;
      else description = v;
    }
  }
  if (!name) name = path.basename(path.dirname(filePath)); // fallback: 目录名
  return {
    name,
    description: description.slice(0, 500),
    filePath: filePath.replace(/\\/g, "/"),
    baseDir: path.dirname(filePath).replace(/\\/g, "/"),
    source,
  };
}

/** 扫描技能目录 (项目级优先, 同名覆盖全局); homeDir 可注入 (测试隔离) */
export function scanSkills(workspace: string, homeDir = os.homedir()): Skill[] {
  const dirs: { dir: string; source: "project" | "global" }[] = [
    { dir: path.join(workspace, ".ki", "skills"), source: "project" },
    { dir: path.join(homeDir, ".ki", "skills"), source: "global" },
  ];
  const map = new Map<string, Skill>();
  for (const { dir, source } of dirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // 目录不存在
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(dir, entry.name, "SKILL.md");
      const skill = parseSkillFile(skillFile, source);
      if (skill && !map.has(skill.name)) map.set(skill.name, skill); // 项目级先扫 → 同名不被覆盖
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** L1 清单: 注入系统提示的技能列表 (渐进式披露第一层) */
export function formatSkillsForPrompt(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((s) => `- ${s.name}: ${s.description || "(无描述)"}\n  load: read "${s.filePath}"`);
  return `\n\nSkills (load on demand — when the user's task matches a skill, read its SKILL.md file first, then follow it):\n${lines.join("\n")}`;
}

/** RPC 用的技能清单 (不含文件系统细节) */
export function toSkillInfos(skills: Skill[]): SkillInfo[] {
  return skills.map((s) => ({ name: s.name, description: s.description, source: s.source }));
}
