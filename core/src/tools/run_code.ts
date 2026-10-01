import type { Tool } from "./tool.js";
import type { CodeModeRunner } from "../codemode/bridge.js";
import { formatToolsApi } from "../codemode/api.js";
import { capText } from "../util/misc.js";

/**
 * run_code 元工具 (形态 A, ADR-0005): 普通工具, 模型自选。
 * 非只读 → 执行自身经过权限门 (弹窗展示代码预览: 软沙箱下代码可绕过工具桥直访 fs);
 * 代码内 tools.* 调用回宿主照常过权限门 (卡片/弹窗标注"来自 codemode")。
 * description 用 getter: 工具集随 MCP 热更新, API 说明每次请求动态生成。
 */
export function createRunCodeTool(runner: CodeModeRunner): Tool {
  return {
    name: "run_code",
    get description() {
      return [
        "执行一段 TypeScript 代码, 代码内可以通过 tools.* 调用 ki 的工具 (内置 + MCP)。",
        "适合「需要多次工具调用、但中间结果不需要进入对话」的任务, 例如: 读取多个文件后过滤/汇总、批处理小规模编辑后报告差异。",
        "代码在 async 函数内执行: 可以使用 await; 用 return 返回最终结果, 或 console.log 输出 (两者都会被收集)。",
        "每次 tools.* 调用都会回到宿主执行并照常经过权限确认 — 代码不能绕过权限门; 代码本身的执行也会先请你确认一次 (会展示完整代码)。",
        "代码在子进程中运行 (工作目录为 cwd, 默认 60 秒超时); 它拥有文件系统访问能力, 请只写完成任务所需的代码。",
        "",
        "可用工具 (参数细节见各工具 schema):",
        formatToolsApi(runner.tools, ["run_code"]),
      ].join("\n");
    },
    get snippet() {
      return "Run a TypeScript snippet that calls tools.* internally (batch multiple tool calls in one step)";
    },
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "TypeScript 代码体 (在 async 函数内执行; 用 return 返回最终结果, console 输出也会被收集; 单行 import 会提升到模块顶层)",
        },
      },
      required: ["code"],
    },
    // 非只读: 执行自身是新确认点 (ADR-0005 权限两层之第一层)
    isReadOnly: false,
    async execute(params, ctx) {
      const code = String((params as { code?: unknown })?.code ?? "");
      if (!code.trim()) return { content: "代码为空", isError: true };
      const result = await runner.run({
        code,
        toolCallId: ctx.toolCallId,
        turnId: ctx.turnId,
        messageId: ctx.messageId,
        signal: ctx.signal,
      });
      const { content, truncated } = capText(result.content);
      return { content, truncated: truncated || result.truncated, isError: result.isError };
    },
  };
}
