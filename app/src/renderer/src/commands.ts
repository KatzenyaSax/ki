import type { KiApp } from "./state.js";

/**
 * 命令系统 (v2-③④): 统一处理接口, 分别路由。
 * - UI 命令: 渲染层本地动作 (/new /model /settings /skills /help)
 * - 内核命令: 发 RPC (/compact /skill:xxx)
 * 补全菜单从命令清单生成; 技能命令由内核 list_skills 动态提供。
 */

export interface Command {
  /** 不含前缀 / 的命令名 (如 "new" | "skill:pdf") */
  name: string;
  description: string;
  run(args: string): void | Promise<void>;
}

/** 解析 "/name args" → { name, args }; 非命令返回 null */
export function parseCommand(input: string): { name: string; args: string } | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;
  const body = trimmed.slice(1);
  const spaceIdx = body.search(/\s/);
  if (spaceIdx < 0) return { name: body, args: "" };
  return { name: body.slice(0, spaceIdx), args: body.slice(spaceIdx + 1).trim() };
}

/** 构建命令清单: 内置 + 动态技能 */
export function buildCommands(app: KiApp): Command[] {
  const ui = "UI" as const;
  void ui;
  const builtins: Command[] = [
    {
      name: "new",
      description: "新建会话",
      run: () => app.newSession(),
    },
    {
      name: "compact",
      description: "压缩上下文（可跟聚焦要求，如 /compact 保留数据库相关决策）",
      run: (args) => app.compact(args.trim() || undefined),
    },
    {
      name: "model",
      description: "切换模型配置",
      run: () => app.openPanel("providers"),
    },
    {
      name: "settings",
      description: "打开设置",
      run: () => app.toggleSettings(true),
    },
    {
      name: "mcp",
      description: "MCP 服务器（查看状态 / 添加，在设置页）",
      run: () => app.toggleSettings(true),
    },
    {
      name: "skills",
      description: "查看已加载技能",
      run: () => app.openPanel("skills"),
    },
    {
      name: "help",
      description: "查看全部命令",
      run: () => app.openPanel("help"),
    },
  ];
  const skillCommands: Command[] = app.state.skills.map((s) => ({
    name: `skill:${s.name}`,
    description: s.description || "(无描述)",
    run: (args) => app.invokeSkill(s.name, args),
  }));
  return [...builtins, ...skillCommands];
}
