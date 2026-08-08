import fs from "node:fs";
import path from "node:path";

/**
 * 上下文文件 (ARCHITECTURE.md context/ 模块):
 * AGENTS.md / CLAUDE.md 从工作目录向上查找并拼接。
 */

const NAMES = ["AGENTS.md", "CLAUDE.md"];

export function loadContextFiles(workspace: string): { files: string[]; content: string } {
  const files: string[] = [];
  const parts: string[] = [];
  let dir = path.resolve(workspace);
  for (;;) {
    for (const name of NAMES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        files.push(candidate);
        // XML 包裹 + 路径标注 (pi 风格 project_instructions)
        const rel = path.relative(workspace, candidate).replace(/\\/g, "/") || name;
        parts.push(`<project_instructions path="${rel}">\n${fs.readFileSync(candidate, "utf8")}\n</project_instructions>`);
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 从根到叶排序 (全局 → 项目)
  files.reverse();
  return { files, content: parts.reverse().join("\n\n") };
}
