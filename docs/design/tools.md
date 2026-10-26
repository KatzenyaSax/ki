# 工具系统设计 (v2-②, Part 1 + Part 2 IMPLEMENTED)

## 内置工具清单 (9 个 + subagent)

| 工具 | 只读 | 说明 |
|---|---|---|
| read / grep / find / ls | ✅ 自动 | 文件读取与搜索 (原 7 工具) |
| write / edit | ❌ 确认 | 文件修改; **edit 支持 edits 数组一次多处替换**（全部匹配成功才写盘） |
| bash | **动态** | 只读命令白名单自动执行; 其余确认 |
| **web_fetch** | ✅ 自动 | 抓取 URL → 纯文本 (去 script/style/标签, 解实体, 100k 上限) |
| **web_search** | ✅ 自动 | 联网搜索, 后端链见下 |
| **subagent** | ❌ 确认 | 派发子代理 (v3-0004: 独立上下文/禁嵌套/只回结论); 工厂形式组装, 详见 docs/design/subagent.md |

## web_search 后端链

```
TAVILY_API_KEY 存在 → Tavily (api.tavily.com)
否则 → Bing (免 key, 国内可达, b_algo HTML 解析)
  失败 → DuckDuckGo (免 key, html.duckduckgo.com; 部分网络不可达)
```

- Tavily key 来源: settings `tavilyApiKey` → 主进程 `--tavily-key` → 内核 `process.env.TAVILY_API_KEY`
- 实测 (国内网络): Tavily 可达 / Bing 可达 / DDG 超时 / SearXNG 公共实例全超时 → 因此 Bing 是默认免 key 兜底
- 工具失败时模型会自行降级 (实测: DDG 失败 → 改用 web_fetch 直抓官方博客)

## bash 只读白名单 (动态权限)

- `Tool.isReadOnly` 支持函数形式 `(params) => boolean` — bash 按命令内容动态判定
- 白名单: `git status/diff/log/show/branch/...`、`ls/cat/head/tail/wc/find/grep/rg`、`echo`、`--version/--help`、`pwd/whoami/date` 等
- **保守原则**: 命令含任何组合/重定向/替换符 (`; & | < > \` $`) 一律不可信 → 走确认（防 `cat x; rm y` 注入）
- **v3 边界检查**: 即使命中白名单, 命令串含秘密路径/工作区外引用也升级为敏感确认 (见 security.md)
- 实测: `git status --short` 免确认执行, 0 次弹窗

## v3 安全增补: 结果来源标注与污染 (0003)

- `ToolResult.contextSources`: 工具自身声明本次结果引入的不可信来源
  - web_fetch / web_search → `{kind:"web", label}`
  - MCP 工具包装 → `{kind:"mcp", label: 服务器名}`
- 出界 read 的污染来源由内核 `assessToolCall` 评定后登记 (工具不感知安全策略)
- `ToolContext.toolCallId`: 子代理事件转发需要与父卡片关联 (v3-0004)

## 文件变更元数据 (UI diff)

- `ToolResult.changes`: edit/write 写盘后计算行级 diff (added/removed + unified diff), 仅 edit/write 直接造成的改动
- 只给 UI: 不进入模型上下文 (`content` 保持原样), 但随 `tool_result` 事件发送并持久化到会话 JSONL (resume 后 Diff 仍可用)
- 上限: 源文件 20k 行 / 2MB (超出不算 diff, 不显示假 0); diff 文本 500 行 / 60k 字符 (超出只截断文本, 增删统计仍完整)
- 二进制文件 / 内容未变 → 不产出元数据; bash 等命令的副作用不在其中
- 依赖: `diff` (结构化 hunk + 行级统计)

## 验证

- 单元: edit 多处替换 (原子性: 一处失败全部不写), 白名单 20 断言, htmlToText 净化 — 42 测试全过
- 真实 API 冒烟: web_search (Bing) → web_fetch 阅读 → 回答; bash 白名单免确认

---

# Part 2: MCP (Model Context Protocol)

> 目标: 接入外部工具生态 (stdio 本地进程 + 远程 HTTP/SSE), 设置页可视化管理。
> 不引入官方 SDK — 自研最小客户端 (只做 tools 能力), 零新依赖。

## 架构

```
core/src/mcp/
  jsonrpc.ts        JSON-RPC 2.0 基座 (id 自增/pending/超时/中断) + SseParser
  transport_stdio.ts  spawn 本地进程, JSONL 分帧 (Windows .cmd/.bat 经 cmd.exe)
  transport_http.ts   Streamable HTTP (2025-03-26+): POST + JSON/SSE 响应, session id 回传
  transport_sse.ts    旧版 HTTP+SSE (2024-11-05): endpoint 发现 + 流式响应
  client.ts         握手 (initialize → notifications/initialized) → tools/list (分页) → tools/call
  manager.ts        配置 diff/热更新 + 工具包装 + 状态快照
```

## 工具映射与权限

- 命名: `mcp__<服务器id>__<工具名>` (清洗为 `[A-Za-z0-9_-]`, 截断 64 字符, 前缀/工具名双重去重)
- 只读判定: 工具 `annotations.readOnlyHint === true` **或** 服务器配置开启了「免确认」→ 自动执行; 否则走确认弹窗
- 调用结果: MCP content 数组 → 纯文本; 图片/音频/资源只给占位描述 (base64 不塞入上下文); `isError` 映射为卡片 ❌
- 支持 `notifications/tools/list_changed` → 自动刷新工具清单

## 进程与生命周期

- 内核启动参数 `--mcp-config <path>` 读取服务器列表 (桌面端把 settings.mcpServers 同步写入 `~/.ki/mcp-servers.json`)
- **热更新不重启**: 设置页保存 → 主进程 `set_mcp_servers` RPC → Manager diff (新增连接/变更重连/删除断开) → `mcp_status` 事件回推 UI
- 服务器连接失败不上抛内核: 状态置 `error` + message, 其余服务器与内置工具不受影响
- 退出清理: 父进程 stdin 关闭 / SIGINT / SIGTERM → 杀 stdio 子进程 (Windows 用 `taskkill /T /F` 杀进程树, 防 npx 包装泄漏)

## 协议增补 (v0.2)

- 事件: `mcp_status { servers: McpServerInfo[] }` (state: disabled/connecting/connected/error, toolCount, error?)
- 请求: `list_mcp` | `set_mcp_servers { servers }` | `mcp_reconnect { serverId? }`

## 验证

- 单元 (8 项): 假 stdio fixture 服务器 (握手/清单/调用/env 传递/错误标记/名字清洗), 本地 node:http 假服务器覆盖 Streamable HTTP (JSON + SSE 响应体) 与旧版 SSE, Manager 热更新/失败隔离/只读判定
- E2E: `--mcp-config` 启动加载 + `list_mcp` 轮询至 connected + `set_mcp_servers` 停用/启用热更新 (无重启)
- UI 验收 (CDP 驱动真实 Electron, 隔离 KI_HOME/KI_SESSIONS_DIR, 不烧 token): `npm run verify:mcp-ui -w @ki/app` — 11/11 (区块渲染/实时状态/停用↔启用热更新/表单切换/增删/双配置落盘)
- 真实服务器冒烟: `npm run mcp:smoke -w @ki/core -- npx -y @modelcontextprotocol/server-everything`
  → 7.2s 连接, 13 工具 (readOnlyHint 正确识别), echo 调用成功
