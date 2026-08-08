# v1 验收清单 — 基本可用性

> 目标: LLM 交互可用 / 用户数据真实存储 / 客户端无已知 bug。每项附验证方式。

## 一、LLM 交互

| 项 | 状态 | 验证 |
|---|---|---|
| 流式输出 (message_delta) | ✅ | E2E + 真实 API |
| 工具调用循环 (顺序执行/结果回填) | ✅ | loop.test / e2e |
| 只读自动 + 写操作确认弹窗 | ✅ | loop.test (allow/reject/allow_session) |
| 中断 (流式/bash/确认挂起) | ✅ | loop.test (interrupt) |
| API 错误重试 (指数退避) | ✅ | loop.test (rate_limit/auth) |
| 思考过程展示 + 持久化 | ✅ | loop.test / session.test |
| 思考级别切换 + 持久化 | ✅ | 全链路 |
| 上下文占用显示 (真实占用语义) | ✅ | 持久化快照测试 |
| 上下文窗口 (模型目录/网络刷新) | ✅ | catalog.test |
| compaction 兜底截断 | ✅ | loop.test (触发路径) |
| 空消息/未知请求防护 | ✅ | RpcServer 校验 |

## 二、用户数据存储

| 项 | 状态 | 验证 |
|---|---|---|
| 会话 JSONL 持久化 (每事件落盘) | ✅ | session.test |
| 崩溃恢复 (resume 同一会话) | ✅ | E2E |
| 用量/上下文快照/思考 持久化 | ✅ | session.test |
| 工作空间树 (.workspace 标记/索引) | ✅ | session.test / E2E |
| 会话/工作空间删除 (防误删/活动会话保护) | ✅ | session.test / E2E |
| 测试隔离 (KI_SESSIONS_DIR) | ✅ | e2e 环境隔离 |
| 损坏行跳过 | ✅ | Session.open catch |

## 三、客户端可用性

| 项 | 状态 | 验证 |
|---|---|---|
| 内核崩溃自动重启 + busy 不卡死 | ✅ | state 防御性重置 (hello/restarting) |
| 删除当前会话自动切换 (防 ENOENT) | ✅ | E2E |
| 切换工作空间清空弹窗/状态 | ✅ | reducer 清理 |
| 事件订阅清理 (无重复渲染) | ✅ | preload unsubscribe |
| 工作空间树实时刷新 (标题/新会话) | ✅ | 修复验证 |
| 无会话引导页 (不自动建会话) | ✅ | E2E 空空间 |
| 菜单栏/标题栏统一 | ✅ | 主进程配置 |
| 侧边栏拖拽/思考折叠/主题 | ✅ | UI 实现 |

## 已知限制 (v2 范畴, 不阻塞 v1)

- 切换工作空间需重启内核 (1-2s)
- compaction 摘要路径 (haiku 生成) 未实现 — 兜底截断可用
- 打包分发未签名 (SmartScreen 提示)
- 应用图标为默认
- 无会话导出功能
