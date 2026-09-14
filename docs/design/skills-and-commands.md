# Skill 系统与命令系统设计 (v2-③④, IMPLEMENTED)

## Skill 存储 (kit 专属, 不加载其他来源)

```
<workspace>/.ki/skills/<名>/SKILL.md    ← 项目级 (优先)
~/.ki/skills/<名>/SKILL.md              ← 全局
```

- 同名技能**项目级覆盖全局**；只扫 ki 专属目录（不加载 `~/.agents/skills/` 等标准目录——避免加载无关技能）
- SKILL.md frontmatter: `name`（单行）、`description`（单行或 `|` 块标量）；兼容 BOM；无 frontmatter 不加载
- 内核扫描（`core/src/skills/skills.ts`），不依赖外部库

## 渐进式披露 (Agent Skills 标准三层)

```
L1: 系统提示注入清单 (name + description + SKILL.md 路径, 每个 ~60 token)
L2: 模型判断相关 → read SKILL.md 全文 (工具调用, 按需)
L3: 附件 (scripts/、references/) 按需 read
```

技能本身**不需要新执行机制**——Markdown 文档 + 已有工具（bash 跑 scripts）。

## 命令系统 (统一接口, 分别路由)

渲染层维护命令注册表（`app/src/renderer/src/commands.ts`），补全菜单从它生成：

```
输入 "/" → 补全菜单 (↑↓ 选择 / Enter·Tab 填入 / Esc 关闭)
提交 "/xxx args" → 解析 → 路由:
  ├─ UI 命令 (本地): /new /model /settings /skills /help
  ├─ /compact → RPC (内核 forceCompact, 跳过阈值判断)
  └─ /skill:<名> <任务> → RPC invoke_skill
```

**`/skill:xxx` 调用语义**（决策 A）：内核构造展开指令 `请使用「xxx」技能完成以下任务：<任务>。技能说明位于 <路径>，请先 read 它…` 作为用户消息执行——模型自己 read SKILL.md（渐进式一致性）。前端本地显示原始命令文本。

**内置命令清单**: new / compact / model / settings / skills / help（+ 动态 skill:xxx）。

## 验证

- 单元: skills 扫描/解析（单行/块/BOM/无 frontmatter/覆盖/空清单），39 测试全过
- CDP 冒烟: 补全菜单（7 命令）/ 过滤 (/ski) / /skills 面板 / **/skill:demo 真实调用**（模型 read SKILL.md → 技能内容生效）
