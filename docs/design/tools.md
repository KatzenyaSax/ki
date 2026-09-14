# 工具系统设计 (v2-②, Part 1 IMPLEMENTED)

## 内置工具清单 (9 个)

| 工具 | 只读 | 说明 |
|---|---|---|
| read / grep / find / ls | ✅ 自动 | 文件读取与搜索 (原 7 工具) |
| write / edit | ❌ 确认 | 文件修改; **edit 支持 edits 数组一次多处替换**（全部匹配成功才写盘） |
| bash | **动态** | 只读命令白名单自动执行; 其余确认 |
| **web_fetch** | ✅ 自动 | 抓取 URL → 纯文本 (去 script/style/标签, 解实体, 100k 上限) |
| **web_search** | ✅ 自动 | 联网搜索, 后端链见下 |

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
- 实测: `git status --short` 免确认执行, 0 次弹窗

## 验证

- 单元: edit 多处替换 (原子性: 一处失败全部不写), 白名单 20 断言, htmlToText 净化 — 42 测试全过
- 真实 API 冒烟: web_search (Bing) → web_fetch 阅读 → 回答; bash 白名单免确认
