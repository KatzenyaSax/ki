# retention-gate — 留存实验证据归档

本目录保存「工具结果留存」实验的原始产物（该机制已否决并移除）：

- `retention-gate-report-b100/b25/b50/b25h.json` — 离线闸门四组变体报告（LLM 留存蒸馏，判定质量≈随机）
- `retention-ab-report.json` / `retention-ab-report-natural.json` — 行为 A/B 报告（禁用复读 4/4 vs 0/4；自然提问复读 2/6 vs 5/6 曾经的支持证据，后被"缺一行即全废/回声循环"复核推翻）
- `raw/` — 蒸馏调用的模型原始输出（含输出截断导致的解析失败样本）
- `gate-*.log` — 运行日志（注：`.log` 被 .gitignore 排除，仅在本地保留）

结论与复盘：`docs/retro/2026-10-retention-postmortem.md`；否决记录：`docs/adr/0006-retention-rejected.md`；闸门报告：`docs/design/retention-gate.md`。

复现脚本保留在 `core/scripts/`：`retention-gate.ts`（离线回放闸门）、`retention-analysis.mjs` / `retention-trace-analysis.mjs`（指标拆解）。
