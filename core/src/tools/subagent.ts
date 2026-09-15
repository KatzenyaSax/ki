import type { Tool } from "./tool.js";
import type { SubagentRunner } from "../subagent/runner.js";

/**
 * subagent 工具 (v3-0004, ADR-0004): 模型自主负责"分解问题"的判断力。
 * 工厂形式: 需要 runner 闭包, 因此不进 builtinTools, 由内核启动处组装。
 */
export function createSubagentTool(runner: SubagentRunner): Tool {
  return {
    name: "subagent",
    description:
      "把一个独立的子任务派发给子代理执行。子代理拥有独立上下文与全套工具（不能再派生子代理），" +
      "只把结论文本返回主对话。适合「需要读取大量文件/探索后只需结论」的任务, 可并行派发多个。",
    snippet: "Delegate an independent subtask to a subagent (separate context; returns conclusions only)",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "子任务的完整描述（子代理看不到主对话历史，需自包含全部背景与要求）",
        },
      },
      required: ["task"],
    },
    isReadOnly: false,
    async execute(params, ctx) {
      const task = String((params as { task?: unknown })?.task ?? "").trim();
      if (!task) return { content: "子任务描述为空", isError: true };
      const result = await runner.run({ task, toolCallId: ctx.toolCallId, signal: ctx.signal });
      if (result.isError) {
        const detail = result.error ?? "未知错误";
        return {
          content: result.conclusion ? `${result.conclusion}\n\n[子代理失败] ${detail}` : `子代理失败: ${detail}`,
          isError: true,
        };
      }
      return { content: result.conclusion ?? "(子代理未产出结论)" };
    },
  };
}
