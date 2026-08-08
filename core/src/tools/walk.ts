import fs from "node:fs";
import path from "node:path";

/** 递归遍历目录 (跳过噪音目录), 供 grep/find 共用 */
export const SKIP_DIRS = new Set(["node_modules", ".git", ".ki", "dist", "build", ".next", ".cache"]);

export async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* walk(path.join(dir, e.name));
    } else if (e.isFile()) {
      yield path.join(dir, e.name);
    }
  }
}
