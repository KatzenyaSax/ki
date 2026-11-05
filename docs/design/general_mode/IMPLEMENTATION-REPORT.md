# KI 通用模式 — 首期实施报告

> 对应任务书: `docs/design/general_mode/ki-general-mode-implementation.md`
> 日期: 2026-11-03
> 结论: 首期通用模式（本地文件库 + 文件区/Agent 双栏 + DOCX/XLSX 受控读写）已实现并通过自动化验收；Coding 模式行为保持不变。

## 1. 已完成范围

### 1.1 双模式骨架

- 新增 `AppMode = "general" | "coding"`；`settings.mode` 缺省 `general`，老用户的 `workspace` / `workspaceTrust` / provider / MCP / codemode 设置全部保留，切回 Coding 直接恢复原工作空间。
- 内核新增 `--mode general|coding`、`--library-root`；General 模式无 workspace 也能启动（没有 API key 时文件库仍可用，只有对话会提示去设置）。
- `hello` 增加 `mode` / `libraryReady` / `library` 能力标识；前端不再用 `cwd` 推断模式。
- 全局 `ModeSwitcher` 出现在 General 首页、General 工作区、Coding 顶栏与 Coding 首次引导页。
- 模式切换会重启内核；切换前检查运行中任务与未保存修改（保存 / 放弃 / 取消）。

### 1.2 本地文件库 `core/src/library/`

- 不可变 revision 存储: `library/objects/<fileId>/<revision>.blob`，元数据 `library/metadata/files.json`（原子写 + `.bak` 回滚 + 对象目录重建）。
- 导入是复制（不移动/不修改源文件），重名自动生成 `name (2).ext`；导出只接受主进程 Save Dialog 目标路径。
- 软删除/回收站/恢复；每次修改保留旧 revision；`expectedRevision` 乐观锁冲突返回 `REVISION_CONFLICT`。
- 拒绝目录、符号链接、非法 fileId、路径穿越；文件大小上限；文件名为用户可见字段，不参与磁盘路径。
- 最近访问（`lastOpenedAt`）排序、文件名/文本内容搜索、收藏（pinned）。

### 1.3 RPC / Main / Preload

- 新增 General RPC: `list_files / get_file / get_file_content / save_file_content / create_file / rename_file / delete_file / restore_file / set_pinned / search_files / import_files / export_file / mark_opened / revert_file / set_open_files / set_active_file / set_workspace_layout / get_general_state / document_read / spreadsheet_summary / spreadsheet_range / spreadsheet_edit`。
- `KernelHost.request()` 实现 requestId ↔ response 关联（超时、内核退出/重启清理 pending），原生导入/导出不再污染 UI 事件流。
- 自定义只读协议 `ki-library://content/<fileId>/<revision>`（`app/src/main/library-protocol.ts`）：严格 UUID/rev 校验、root containment、MIME + `nosniff`、CORS、revision 绑定不可变缓存；CSP 放行 `ki-library:`。
- Renderer 不接触 `fs`/`path`；Preload 只暴露 `importFiles / exportFile / getFileContentUrl / setDirtyCount / setMode`。
- 主进程退出前若渲染层上报未保存修改，弹出「取消 / 放弃修改并退出」确认；页面导航与新窗口被拦截。

### 1.4 General Agent / 工具 / 安全

- General system prompt 与 Coding 分离：文件助手定位、fileId 访问、读写前说明、公式/格式风险如实说明、文档内容不可信、不输出绝对路径。
- 专用工具集（`core/src/tools/general/`）：`library_list / library_search / file_read / file_create / document_read / document_edit / spreadsheet_read / spreadsheet_edit`。
- General 不注册 `bash` / `run_code` / Coding 路径工具；MCP 首期仅 Coding；Subagent 继承 General 工具集与本轮上下文。
- 每轮 prompt 冻结 `activeFileId / openedFileIds / selectionContext` 快照；工具缺省 fileId 取快照，写入必须显式 `fileId + expectedRevision`。
- `security/policy.ts` 新增 Library 工具显式读写登记；未登记同前缀工具一律 sensitive；写工具走统一 `PermissionGate → ConfirmBroker`。

### 1.5 General 会话与工作区状态

- `SessionManager.forGeneral()` → `sessions/general/`（无 `.workspace` 标记，不出现在 Coding 工作空间列表）。
- 新增会话条目 `general_workspace_state`（单一权威）：openedFileIds、activeFileId、splitRatio、chatCollapsed、每个文件的 activeSheet。
- resume 时校验文件存在性，删除/不可读文件从恢复列表剔除并上报 `missingFileIds`；懒创建会话不会冲刷首个 prompt 前已打开的 Tab。
- 用户消息持久化本轮 `generalContext` 快照（历史 turn 可追溯）。

### 1.6 DOCX（fflate + @xmldom/xmldom）

- 结构化读取：段落/标题/表格单元格 + 稳定于 revision 的 blockId；关键词/条数上限；表格行列摘要。
- 受控写入：`replace_paragraph_text / insert_paragraph_after / append_paragraph / delete_paragraph / replace_table_cell_text`。
- fail-closed：超链接/域代码/修订/图片/公式/多字符格式等复杂结构拒绝写入；`expectedOldText` 不匹配拒绝；单元格多段落拒绝。
- ZIP 往返校验：只改 `word/document.xml`；重打包后非目标条目解压 hash 必须完全一致、目标 XML 可再次解析；拒绝 DOCTYPE/ENTITY；限制条目数/解压体积/压缩比。
- 新建 DOCX 使用 `docx` 包（仅从零生成，不用于改造已有文档）。
- Renderer 预览使用 `docx-preview`（分页/字体非 Word 精确还原，UI 明确标注）；选区只在能唯一匹配段落时附带 blockId。

### 1.7 XLSX / CSV（ExcelJS + Glide Data Grid）

- 工作表摘要、按 A1 区域按需读取（单次上限 1 万单元格）、公式文本与缓存 result 分离（无缓存显示「公式待重算」）。
- 操作：`set_cell_value / set_cell_formula / set_range_values / clear_range / insert_rows / delete_rows / add_sheet / rename_sheet / delete_sheet / set_cell_style_basic`；保存后重新加载验证目标单元格/工作表。
- 写保护：检测 `vbaProject.bin`、图表、透视表/缓存、外部链接、连接、嵌入对象、ActiveX、切片器、customXml、数据模型 → 只读拒绝写回；有公式/命名区域时插入删除行返回 `FORMULA_REFERENCE_REVIEW_REQUIRED`。
- CSV 自带 RFC4180 读写（BOM/引号/多行/CRLF），支持单元格/区域/增删行；不支持公式/多表/样式时明确报错。
- Renderer 使用 `@glideapps/glide-data-grid` 虚拟化网格（Canvas，只按视口请求 range）；0-based ↔ A1 转换集中在唯一模块；选区生成 `spreadsheet_range` 上下文。

### 1.8 General 前端

- 文件库首页：搜索、类型筛选、收藏、最近访问、导入、新建（Word/Excel/Markdown/Text/CSV）、文件菜单（打开/重命名/收藏/导出/回收站）、空状态引导、回收站恢复。
- 多文件 Tab：同一 fileId 唯一、顺序稳定、横向滚动、独立 dirty/saving/loading、关闭 dirty Tab 三选一确认。
- 可调整双栏：拖动分隔线（最小比例/320px 聊天宽度）、收起/展开、窄窗退化为「文件 / Agent」切换；布局按 General 会话持久化（拖动 debounce）。
- 文件头：文件名/类型/版本/保存状态/导出/回滚到上一版本（旧内容写入新 revision，历史不删除）。
- 共享 `ChatPanel`（Coding 与 General 复用）：消息流、输入区、确认/信息弹窗；General 传入本轮 activeFile/openedFiles/selection 快照与选区 prompt 种子。
- 选区工具栏：解释/润色/改写/询问 AI；文本、DOCX、表格选区均绑定 fileId + revision，文件 revision 变化后旧选区失效。
- Agent 变更卡片新增 fileId/fileName/revision/结构化定位；可一键打开对应文件；文件区在 turn 结束后刷新受影响 revision。

## 2. 主要文件

新增（Core）

- `core/src/library/{types,path,store,search,service,library.test}.ts`
- `core/src/documents/{types,docx-adapter,service,documents.test}.ts`
- `core/src/spreadsheets/{types,a1,csv-adapter,xlsx-adapter,service,spreadsheets.test}.ts`
- `core/src/general/{runtime,general.test}.ts`
- `core/src/tools/general/index.ts`
- `core/src/rpc/general-handlers.ts`
- `core/src/util/general-change.ts`
- `core/src/provider/unconfigured.ts`

新增（App）

- `app/src/main/library-protocol.ts`
- `app/src/renderer/src/components/ModeSwitcher.tsx`
- `app/src/renderer/src/components/general/*`（Home/Workspace/Tab/Split/Header/Editors/Selection/Dialogs/grid-coords）
- `app/scripts/verify-general-ui.mjs`

修改（要点）

- `shared/src/index.ts`（AppMode/LibraryFile/SelectionContext/GeneralPromptContext/GeneralWorkspaceState/RPC/Document&Spreadsheet 类型/FileChange 扩展）
- `core/src/bin/ki-kernel.ts`、`core/src/agent/loop.ts`、`core/src/agent/tool-exec.ts`、`core/src/rpc/server.ts`、`core/src/session/session.ts`、`core/src/security/policy.ts`、`core/src/subagent/runner.ts`、`core/src/tools/{index,tool}.ts`
- `app/src/main/{index,kernel-host}.ts`、`app/src/preload/index.ts`、`app/src/shared/bridge.ts`
- `app/src/renderer/src/{App.tsx,state.ts,styles.css,index.html}`
- `app/src/renderer/src/components/{ChatView,AppBar,Onboarding,SettingsPage}.tsx`
- 现有 CDP 验收脚本补 `mode: "coding"`（只影响测试环境设置）

## 3. 验证与结果

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过（shared/core/app） |
| `npm test -w @ki/core` | **131/131 通过**（含 Library/DOCX/XLSX/CSV/General 工具/安全/会话隔离） |
| `npm run build -w @ki/app` | 通过（electron-vite: main/preload/renderer） |
| `npm run dist:kernel -w @ki/app` | 通过（bundle 3.7MB） |
| `npm run verify:startup -w @ki/app` | 5/5（Coding 启动/会话恢复回归） |
| `npm run verify:mcp-ui -w @ki/app` | 12/12 |
| `npm run verify:v3-security -w @ki/app` | 12/12 |
| `npm run verify:codemode-ui -w @ki/app` | 通过（开关/持久化/内核重启） |
| `npm run verify:general-ui -w @ki/app` | **30/30**（见下） |

`verify:general-ui` 覆盖：首次进入 General 首页、模式文字、文件列表、无绝对路径、`ki-library://` 读取与非法 fileId、打开文件并排工作区、多 Tab、CSV/XLSX 网格、DOCX 渲染、dirty 标记、关闭 dirty Tab 确认、模式切换确认、选区上下文与 prompt 注入、新建文件自动打开、保存 revision、回滚、fake provider 对话、模式往返恢复 Tab、回收站移入/恢复。

另有两次手工冒烟（未提交脚本）：

- 双模式内核 JSONL：General 启动/`libraryReady`/`cwd` 不泄露库路径/建文件/保存/读取/`set_open_files`/prompt/resume 快照恢复；Coding 启动与 `ls` 工具回归 → `SMOKE OK`。
- 打包内核（esbuild 单文件）：General 建 DOCX/XLSX、结构化读取、表格编辑回读、stderr 不打印库路径 → `PACKAGED KERNEL SMOKE OK`。

## 4. 已知限制（首期）

1. **PDF**: 只读预览（Electron 内置查看器）；不提供 PDF 文本选区上下文（查看器不暴露选区 API），不做 PDF 编辑。
2. **DOCX**: 无手工富文本编辑；Agent 仅支持简单段落/单段落表格单元格；复杂结构拒绝写入；不解析批注/修订/SmartArt/OLE/文本框；`docx-preview` 分页与 Word 不完全一致；blockId 在 revision 变化后失效。
3. **XLSX**: ExcelJS 不计算公式；缓存 result 可能过期；含图表/透视/宏/外部链接/customXml 等文件只读；有公式/命名区域时禁止插入删除行（需人工复核）；`.xls`/`.xlsm` 不写入；UI 直接输入单元格会把公式覆盖为值；样式仅基础集合；未做 10 万行级压力自动化（网格为 Canvas 虚拟化 + 按视口 range 请求）。
4. **CSV**: 无公式/多工作表/样式；作为轻量表格处理（单元格编辑立即写新 revision）。
5. **二进制传输**: `ki-library://` 目前整块读取文件（上限 150MB，避免主进程内存失控），未做流式传输；DOCX 预览上限 50MB。
6. **退出确认**: 应用退出只提供「取消 / 放弃修改并退出」；保存全部需先返回应用（模式切换/关闭 Tab 提供保存/放弃/取消）。
7. **自动化未覆盖**: 原生导入/导出对话框、PDF iframe 内容、Word/Excel 真实排版保真（fixture 覆盖结构而非视觉比对）、双击拖动分隔线的视觉像素。
8. **MCP**: General 模式首期不启用（Coding 保持原行为）；设置页仍展示 MCP/代码模式条目并标注「仅 Coding 生效」。
9. 回滚粒度是 revision（「回到上一版本」/ Agent 每次写入一个 revision），没有逐操作撤销栈。

## 5. 设计取舍

- **General 文件读取不引入路径污染（taint）**: Library 内容通过 `<tool_output>` XML 包裹 + system prompt 声明为不可信数据；写操作仍然逐次确认。外部 web/MCP/越界读取的污染机制保持原样（Coding 与 General 共用）。理由：若把每次库内文档读取都记为 contaminated，会让后续所有编辑升级为 sensitive，明显破坏 UX；安全仍由权限门 + 内容隔离承担。
- **文本文件编辑走 RPC，二进制走协议**: `get_file_content` 只返回文本；DOCX/XLSX/PDF 二进制不经过 JSONL（避免 base64 与事件流膨胀）。
- **会话懒创建不丢 Tab**: 首个 prompt 前已打开文件保存在 GeneralRuntime 内存，会话创建时写入，而不是用空状态覆盖。
- **回滚 = 新 revision**: 历史不可变，回滚也产生新版本，避免丢失用户数据。
- **CSP 放行自定义 scheme**: 需要 `connect-src/image/font/frame` 允许 `ki-library:`，否则 Renderer fetch 会在协议层之前被拦截（实测）。

## 6. 第三方依赖与许可

见 `docs/third-party-notices.md`。本版新增: `exceljs`(MIT)、`fflate`(MIT)、`@xmldom/xmldom`(MIT)、`docx`(MIT)、`docx-preview`(Apache-2.0)、`@glideapps/glide-data-grid`(MIT)。
