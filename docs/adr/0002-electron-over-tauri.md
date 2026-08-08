# 0002: 桌面壳选 Electron（而非 Tauri），渲染层 React，运行时 Node 20+

参照 Codex Desktop / Claude Desktop 的形态做桌面 GUI，壳的选型是硬锁定的技术决策。我们选择 Electron：全 TypeScript 栈（内核零转换、零新语言）、chat 类 UI 生态最成熟（markdown 渲染、代码高亮、粘贴图片、自动更新均有现成方案）、且参照物本身就是 Electron 实现。Tauri 的核心优势（内核 sidecar 子进程 RPC 与架构天然契合）被 ADR-0001 已有的 RPC 设计抵消。运行时随之定为 Node 20+（Bun 与 Electron 集成是给自己找麻烦）。

**Considered Options**: Tauri——安装包 ~10MB vs Electron ~200MB、启动更快，但壳与插件需写 Rust，生态较新，小白友好度的边际收益对 v1 不致命。

**Consequences**: 安装包大、内存占用高；若未来"体积小"成为产品卖点，可换壳——但内核与 RPC 契约（ADR-0001）不受影响，这是本决策可逆性所在。
