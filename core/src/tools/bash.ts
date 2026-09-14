import { spawn } from "node:child_process";
import type { Tool } from "./tool.js";
import { capText } from "../util/misc.js";

/**
 * 只读命令白名单 (v2): 绝对安全的读命令自动执行, 其余一律确认。
 * 保守原则: 命令含任何组合/重定向/替换符 (; & | < > ` $) 一律不可信 → 走确认。
 */
const READONLY_PATTERNS: RegExp[] = [
  /^git (status|diff|log|show|branch|remote|tag|rev-parse|describe|blame|shortlog|ls-files|stash list)\b/,
  /^(ls|dir|pwd|cat|head|tail|wc|file|stat|du|df)\b/,
  /^(find|grep|rg|fd)\b/,
  /^echo\b/,
  /^(node|npm|npx|pnpm|yarn|python|python3|go|rustc|java|dotnet|bun) (--version|-v|--help)\b/,
  /^(npm|pnpm|yarn) (ls|list|outdated)\b/,
  /^(which|where|type|whoami|hostname|date|env|printenv)\b/,
  /^git log\b/,
];

export function isReadonlyCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  // 组合/重定向/替换符 → 不可信 (防 `cat x; rm y` 类注入)
  if (/[;&|<>`$]/.test(cmd)) return false;
  return READONLY_PATTERNS.some((re) => re.test(cmd));
}

const bash: Tool = {
  name: "bash",
  description:
    "在工作目录执行 shell 命令 (Windows 用 cmd, 其他用 sh)。只读命令 (git status/ls/cat 等) 自动执行; 写命令与含组合符的命令需确认。非零退出码视为失败。输出上限 100k 字符。",
  snippet: "Execute shell commands (read-only commands run automatically)",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "要执行的命令" },
      timeoutMs: { type: "number", description: "超时毫秒数, 可选 (默认 120000)" },
    },
    required: ["command"],
  },
  // 动态只读: 白名单内的纯读命令免确认, 其余走确认
  isReadOnly: (params: unknown) => isReadonlyCommand(String((params as { command?: unknown })?.command ?? "")),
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
