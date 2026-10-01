import type { Tool } from "../tools/tool.js";

/**
 * codemode `tools.*` API 说明生成 (0005)。
 *
 * 从当前工具集 (内置 + subagent + MCP) 生成签名清单, 进 run_code 的工具描述 —
 * 模型据此知道代码里能调什么、必填参数是什么。工具集随 MCP 热更新,
 * run_code 的 description 用 getter 动态读取本函数结果。
 */

const MAX_API_LINES = 80;

export function formatToolsApi(tools: readonly Tool[], exclude: string[] = ["run_code"]): string {
  const available = tools.filter((t) => !exclude.includes(t.name));
  const lines: string[] = [];
  for (const t of available) {
    const schema = (t.inputSchema ?? {}) as { required?: unknown };
    const required = Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === "string")
      : [];
    const args = required.length > 0 ? `{ ${required.join(", ")} }` : "()";
    const access = typeof t.isReadOnly === "boolean" ? (t.isReadOnly ? " · 只读" : " · 写/需确认") : "";
    const ref = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t.name) ? `tools.${t.name}` : `tools[${JSON.stringify(t.name)}]`;
    lines.push(`${ref}(${args}) — ${t.snippet}${access}`);
  }
  if (lines.length === 0) return "(当前没有可调用的工具)";
  if (lines.length > MAX_API_LINES) {
    const rest = lines.length - MAX_API_LINES;
    lines.length = MAX_API_LINES;
    lines.push(`… 其余 ${rest} 个工具同理 (参数见各自 schema)`);
  }
  return lines.join("\n");
}
