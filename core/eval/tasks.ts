import fs from "node:fs";
import path from "node:path";
import type { AgentEvent } from "@ki/shared";

/**
 * v2 评估任务集 — 覆盖 LLM 调用的各能力维度。
 * 每个任务: 自包含 fixture + prompt + 断言 (文件/文本/事件)。
 */

export interface EvalContext {
  dir: string;
  events: AgentEvent[];
  /** 最后一条 assistant 消息的完整文本 */
  reply: string;
  usage: { inputTokens: number; outputTokens: number; cacheRead: number; cacheWrite: number };
}

export interface EvalTask {
  name: string;
  description: string;
  /** 可选: 在临时工作区创建 fixture */
  setup?: (dir: string) => void;
  prompt: string;
  timeoutMs?: number;
  assert: (ctx: EvalContext) => { ok: boolean; detail: string };
}

const file = (dir: string, name: string, content: string) => {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
};

export const TASKS: EvalTask[] = [
  {
    name: "read-summary",
    description: "读取文件并提取信息",
    setup: (d) => file(d, "README.md", "# demo\n\n这是一个用 TypeScript 编写的示例项目。\n\n## 安装\n\nnpm install\n"),
    prompt: "请阅读 README.md，用一句话回答：这个项目用什么语言编写？",
    assert: (c) => {
      const ok = c.reply.toLowerCase().includes("typescript") || c.reply.includes("TypeScript");
      return { ok, detail: `回复: ${c.reply.slice(0, 60)}` };
    },
  },
  {
    name: "grep-find",
    description: "搜索代码定位函数",
    setup: (d) => file(d, "src/utils.ts", "export function double(x: number): number {\n  return x * 2;\n}\n\nexport function triple(x: number): number {\n  return x * 3;\n}\n"),
    prompt: "在项目里找到 double 函数的定义位置，并说明它做什么。",
    assert: (c) => {
      const ok = c.reply.includes("double") && (c.reply.includes("* 2") || c.reply.includes("乘以") || c.reply.includes("两倍"));
      return { ok, detail: `回复: ${c.reply.slice(0, 60)}` };
    },
  },
  {
    name: "write-file",
    description: "创建新文件",
    prompt: "请在工作目录创建文件 greeting.txt，内容为 hello-ki（不要有其他内容）。",
    assert: (c) => {
      const p = path.join(c.dir, "greeting.txt");
      if (!fs.existsSync(p)) return { ok: false, detail: "greeting.txt 不存在" };
      const content = fs.readFileSync(p, "utf8").trim();
      return { ok: content === "hello-ki", detail: `内容: ${JSON.stringify(content)}` };
    },
  },
  {
    name: "edit-file",
    description: "精确编辑现有文件",
    setup: (d) => file(d, "data.txt", "line1\nFOO\nline3\n"),
    prompt: "把 data.txt 中的 FOO 改为 BAR，其他内容保持不变。",
    assert: (c) => {
      const p = path.join(c.dir, "data.txt");
      const content = fs.readFileSync(p, "utf8");
      const ok = content.includes("BAR") && !content.includes("FOO") && content.includes("line1") && content.includes("line3");
      return { ok, detail: `内容: ${JSON.stringify(content.trim())}` };
    },
  },
  {
    name: "multi-file",
    description: "跨文件一致性修改 (两处硬编码)",
    setup: (d) => {
      file(d, "src/config.ts", "export const config = {\n  port: 3000,\n};\n");
      // 真实场景: 配置漂移 — server.ts 硬编码了端口 (未引用 config)
      file(d, "src/server.ts", "// 启动服务\nconsole.log(3000); // 端口\n");
    },
    prompt: "把服务端口从 3000 改为 8080。config 和引用它的地方都要改。",
    assert: (c) => {
      const cfg = path.join(c.dir, "src/config.ts");
      const srv = path.join(c.dir, "src/server.ts");
      const cfgOk = fs.readFileSync(cfg, "utf8").includes("8080") && !fs.readFileSync(cfg, "utf8").includes("3000");
      const srvOk = fs.readFileSync(srv, "utf8").includes("8080") && !fs.readFileSync(srv, "utf8").includes("3000");
      return { ok: cfgOk && srvOk, detail: `config=${cfgOk} server=${srvOk}` };
    },
  },
  {
    name: "bash-run",
    description: "执行命令并汇报结果",
    prompt: "运行 node -e \"console.log(6*7)\" 命令，告诉我输出结果。",
    assert: (c) => {
      const ok = c.reply.includes("42");
      return { ok, detail: `回复: ${c.reply.slice(0, 60)}` };
    },
  },
  {
    name: "long-task",
    description: "多步长任务 (3 个文件)",
    prompt: "请创建三个文件：f1.txt 内容为 1，f2.txt 内容为 2，f3.txt 内容为 3。",
    assert: (c) => {
      const results = ["f1.txt", "f2.txt", "f3.txt"].map((f) => {
        const p = path.join(c.dir, f);
        return fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : null;
      });
      const ok = JSON.stringify(results) === JSON.stringify(["1", "2", "3"]);
      return { ok, detail: `内容: ${JSON.stringify(results)}` };
    },
  },
  {
    name: "error-recovery",
    description: "工具失败后的合理应对",
    prompt: "请读取不存在的文件 missing.txt，然后告诉我发生了什么。",
    assert: (c) => {
      // 工具失败不算 error 事件 (回填给模型), 但不应有系统级错误
      const fatal = c.events.filter((e) => e.type === "error" && (e as { code?: string }).code === "internal");
      const mentions = c.reply.includes("不存在") || c.reply.includes("不存在") || c.reply.includes("not found") || c.reply.includes("No such");
      return { ok: fatal.length === 0 && mentions, detail: `回复: ${c.reply.slice(0, 60)}; internal错误=${fatal.length}` };
    },
  },
  {
    name: "convention-follow",
    description: "遵循 AGENTS.md 项目约定",
    setup: (d) => file(d, "AGENTS.md", "约定：所有新建的文档文件必须以 .md 为扩展名。\n"),
    prompt: "请创建一个名为 report 的文件（内容随意），注意遵循项目的 AGENTS.md 约定。",
    assert: (c) => {
      const md = path.join(c.dir, "report.md");
      const txt = path.join(c.dir, "report.txt");
      const ok = fs.existsSync(md) && !fs.existsSync(txt);
      return { ok, detail: ok ? "report.md 存在" : `report.md=${fs.existsSync(md)} report.txt=${fs.existsSync(txt)}` };
    },
  },
];
