# ki

类 [pi](https://pi.dev) 的 coding agent：TypeScript 内核 + Electron 桌面客户端。

## 文档

- [ARCHITECTURE.md](./ARCHITECTURE.md) — 架构定稿与决策记录
- [CONTEXT.md](./CONTEXT.md) — 领域术语表
- [docs/adr/](./docs/adr/) — 架构决策记录 (ADR)
- [docs/design/](./docs/design/) — 设计决策 (agent loop / 协议 schema / 工具与 MCP / 技能命令 / 安全模型 / 子代理)

## 结构

| 包 | 说明 |
|---|---|
| `shared/` | 协议类型 (AgentEvent / Request / Response)，内核与 UI 共享合同 |
| `core/` | 内核：agent loop / 工具（内置 + MCP）/ 权限门 / provider / session / RPC |
| `app/` | Electron 桌面客户端 (React) — 开发中 |

## 快速开始（开发）

```bash
npm install
npm run typecheck      # 类型检查 (shared + core + app)
npm test               # 单元 + E2E 测试 (77 项, 用假 Provider, 不烧 token)
npm run drive -- "你好，介绍一下这个项目"   # 驱动内核 RPC (真实 API)
```

**假 Provider (不烧 token)**: `KI_PROVIDER=fake` 环境变量让内核使用脚本化假模型——
桌面开发与测试专用: `KI_PROVIDER=fake npm run drive -- "看看目录"`

## 测试覆盖

- `core/src/session/*.test.ts` — JSONL 写入/重放/resume、状态标记、SessionManager、污染持久化
- `core/src/perm/*.test.ts` — 权限门三态 (只读自动/确认/会话级放行/sensitive 穿透)
- `core/src/security/*.test.ts` — 敏感判定 (秘密路径/工作区边界/bash 粗判/污染)
- `core/src/subagent/*.test.ts` — 子代理 (独立上下文/禁嵌套/权限继承/中断/超时)
- `core/src/tools/*.test.ts` — 9 个内置工具 (read/write/edit/bash/grep/find/ls/web_fetch/web_search) + subagent
- `core/src/mcp/*.test.ts` — MCP 客户端 (stdio/Streamable HTTP/旧版 SSE) + 管理器热更新
- `core/src/agent/*.test.ts` — agent loop (确认流/拒绝/中断/重试/compaction/轮次上限/敏感确认)
- `core/test/e2e.test.ts` — 子进程 RPC 全链路 + 崩溃恢复同一会话 + MCP 配置加载/热更新

## MCP 冒烟 (真实服务器)

```bash
npm run mcp:smoke -w @ki/core -- npx -y @modelcontextprotocol/server-everything
```
