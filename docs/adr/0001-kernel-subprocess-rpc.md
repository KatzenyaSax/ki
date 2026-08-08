# 0001: 内核以独立子进程运行，RPC 是一等公民

桌面 App 的 UI（Electron 渲染进程）与 Node 内核天然异进程，无法直接内嵌调用。我们决定：内核以独立子进程形态存在，通过 stdio 上的 JSONL RPC 与前端通信（请求-响应 + 事件推送）；事件流设计为纯数据、可 JSON 序列化，因此内嵌调用与 RPC 只是序列化层之差。v2 的终端 CLI 可选择内嵌或复用同一 RPC 契约。

**Considered Options**: 同进程内嵌（pi 的做法）——调试简单，但桌面端仍需 IPC 代理，等于 RPC 多绕一层且失去进程隔离；Tauri sidecar 模式——架构与我们的设计完全一致，但桌面壳选了 Electron（见 ADR-0002）。

**Consequences**: 内核必须可无状态重启（会话状态在 JSONL 文件中）；RPC 协议需要版本化；所有工具结果必须可 JSON 序列化（禁止传句柄/流穿越进程边界）。
