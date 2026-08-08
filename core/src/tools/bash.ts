import { spawn } from "node:child_process";
import type { Tool } from "./tool.js";
import { capText } from "../util/misc.js";

const bash: Tool = {
  name: "bash",
  description:
    "在工作目录执行 shell 命令 (Windows 用 cmd, 其他用 sh)。非零退出码视为失败。输出上限 100k 字符。",
    snippet: "Execute shell commands (ls, grep, find, etc.)",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "要执行的命令" },
      timeoutMs: { type: "number", description: "超时毫秒数, 可选 (默认 120000)" },
    },
    required: ["command"],
  },
  isReadOnly: false,
  async execute(params, ctx) {
    const { command, timeoutMs } = params as { command: string; timeoutMs?: number };
    const timeout = timeoutMs ?? 120_000;
    return await new Promise((resolve, reject) => {
      const child = spawn(command, {
        shell: true,
        cwd: ctx.cwd,
        signal: ctx.signal,
        windowsHide: true,
      });
      let out = "";
      let killedByTimeout = false;

      const timer = setTimeout(() => {
        killedByTimeout = true;
        child.kill();
      }, timeout);

      const collect = (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.length > 150_000) child.kill(); // 防止输出无限增长
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);

      child.on("error", (err) => {
        clearTimeout(timer);
        if (err.name === "AbortError") reject(err);
        else reject(new Error(`无法启动命令: ${err.message}`));
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        const { content, truncated } = capText(out);
        const note = killedByTimeout
          ? `\n[命令超时 (${timeout}ms), 已终止]`
          : code === 0
            ? ""
            : `\n[exit code ${code}]`;
        if (code !== 0 || killedByTimeout) {
          resolve({ content: content + note, truncated, isError: true });
        } else {
          resolve({ content, truncated });
        }
      });
    });
  },
};

export default bash;
