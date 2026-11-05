import { app, BrowserWindow, dialog, ipcMain, Menu } from "electron";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { KernelHost } from "./kernel-host.js";
import { installLibraryProtocol, libraryContentUrl, registerLibraryScheme } from "./library-protocol.js";
import type { KiSettings, KernelStatus, ProviderConfig } from "../shared/bridge.js";
import type { AppMode, LibraryFile, McpServerConfig } from "@ki/shared";

/**
 * Electron 主进程: 窗口 + 内核子进程托管 + IPC 桥。
 * 渲染进程只通过 preload (window.ki) 与主进程通信 (contextIsolation)。
 */

/** ki 配置根目录: 默认 ~/.ki (KI_HOME 可覆盖, 供验收脚本/测试隔离环境) */
const kiHome = (): string => process.env.KI_HOME ?? path.join(os.homedir(), ".ki");

/** KI 文件库根目录 (General 模式唯一的文件存储位置; 不在 UI 暴露) */
const libraryRoot = (): string => path.join(kiHome(), "library");

const settingsFile = (): string => path.join(kiHome(), "settings.json");

/** MCP 服务器配置文件 (内核 --mcp-config 读取; 设置变更时同步写入) */
const mcpConfigFile = (): string => path.join(kiHome(), "mcp-servers.json");

function writeMcpConfig(servers: McpServerConfig[] | undefined): void {
  try {
    const file = mcpConfigFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(servers ?? [], null, 2), "utf8");
  } catch (err) {
    console.error(`[ki-main] 写入 MCP 配置失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 当前生效的模型配置 */
export function activeProvider(s: KiSettings): ProviderConfig | undefined {
  return s.providers?.find((p) => p.id === s.activeProviderId) ?? s.providers?.[0];
}

/** 自动生成配置显示名 (baseUrl 域名 > 模型名 > 默认) */
function autoProviderName(p: { baseUrl?: string; model?: string }): string {
  if (p.baseUrl) {
    try {
      return new URL(p.baseUrl).host;
    } catch {
      /* fallthrough */
    }
  }
  return p.model ?? "默认配置";
}

function loadSettings(): KiSettings {
  let s: KiSettings = {};
  try {
    const raw = fs.readFileSync(settingsFile(), "utf8").replace(/^\uFEFF/, ""); // 剥 BOM
    s = JSON.parse(raw) as KiSettings;
  } catch {
    return {};
  }
  // 迁移: 旧单配置 → providers[0] (无感, 写回)
  if ((!Array.isArray(s.providers) || s.providers.length === 0) && (s.apiKey || s.model || s.baseUrl)) {
    const p: ProviderConfig = {
      id: `p-${Date.now().toString(36)}`,
      name: autoProviderName(s),
      apiKey: s.apiKey,
      baseUrl: s.baseUrl,
      model: s.model,
      contextWindow: s.contextWindow,
    };
    s = { ...s, providers: [p], activeProviderId: p.id };
    delete s.apiKey;
    delete s.baseUrl;
    delete s.model;
    delete s.contextWindow;
    saveSettings(s);
  }
  // 迁移: v3 前已在使用的当前工作空间默认信任 (新目录由 workspace:pick/switch 询问; v3-0003)
  if (s.workspace && (!s.workspaceTrust || s.workspaceTrust[s.workspace] === undefined)) {
    s = { ...s, workspaceTrust: { ...(s.workspaceTrust ?? {}), [s.workspace]: true } };
    saveSettings(s);
  }
  // 迁移: 缺少 mode 的老设置 → 默认进入通用模式 (原 workspace 保留, 切回 Coding 时恢复)
  if (s.mode !== "general" && s.mode !== "coding") {
    s = { ...s, mode: "general" };
    saveSettings(s);
  }
  return s;
}

function saveSettings(s: KiSettings): void {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2), "utf8");
}

// 移除原生菜单栏 (File/Edit/View...), 桌面工具不需要通用窗口操作
Menu.setApplicationMenu(null);

// ki-library:// 只读内容协议 (必须在 app ready 之前注册 scheme 权限)
registerLibraryScheme();

let win: BrowserWindow | null = null;
let workspace: string | null = loadSettings().workspace ?? null;
/** 当前应用模式 (general = 文件库工作台 / coding = workspace 开发) */
let mode: AppMode = loadSettings().mode === "coding" ? "coding" : "general";
/** 未保存修改数量 (渲染层上报): 关闭窗口时用于安全确认 */
let dirtyCount = 0;
/** 用户已在退出确认中选择"放弃修改" */
let allowClose = false;
console.log(`[ki-main] 启动: mode=${mode} workspace=${workspace ?? "(无)"} appPath=${app.getAppPath()}`);

// ---- 内核事件缓冲 ----
// 启动竞态: 内核 hello 常早于渲染进程订阅就绪 (dev 模式下 vite 加载更慢),
// webContents.send 不缓冲会直接丢弃 → 会话列表空白。这里先排队, 渲染进程 ready 后按序冲掉。
let rendererReady = false;
let helloSentInPage = false; // 本次页面生命周期内是否已发送过 hello (StrictMode 双 mount 防重复)
let lastHello: unknown = null;
let lastStatus: { status: KernelStatus; detail?: string } | null = null;
const eventBuffer: unknown[] = [];

const host = new KernelHost({
  appRoot: app.getAppPath(),
  packaged: app.isPackaged,
  onEvent: (msg) => {
    if (msg && typeof msg === "object" && (msg as { type?: string }).type === "hello") lastHello = msg;
    if (rendererReady && win && !win.isDestroyed()) win.webContents.send("kernel:events", msg);
    else eventBuffer.push(msg);
  },
  onStatus: (status, detail) => {
    lastStatus = { status, detail };
    if (rendererReady && win && !win.isDestroyed()) win.webContents.send("kernel:status", status, detail);
  },
});

function startKernel(): void {
  const s = loadSettings();
  const p: Partial<ProviderConfig> = activeProvider(s) ?? {};
  writeMcpConfig(s.mcpServers); // 内核 --mcp-config 读取 (首启也保证文件存在)
  if (mode === "general") {
    // General: 无 workspace 也能启动; 内核使用独立会话目录与文件库根目录
    host.start({
      appMode: "general",
      libraryRoot: libraryRoot(),
      apiKey: p.apiKey ?? s.apiKey,
      baseUrl: p.baseUrl ?? s.baseUrl,
      model: p.model ?? s.model,
      contextWindow: p.contextWindow ?? s.contextWindow,
      thinkingLevel: s.thinkingLevel,
      tavilyApiKey: s.tavilyApiKey,
      // General 首期不启用 MCP / codemode
    });
    return;
  }
  if (!workspace) {
    host.stop(); // Coding 尚无工作目录: 不启动内核 (引导页选择目录)
    return;
  }
  host.start({
    appMode: "coding",
    workspace,
    apiKey: p.apiKey ?? s.apiKey, // 旧字段兼容
    baseUrl: p.baseUrl ?? s.baseUrl,
    model: p.model ?? s.model,
    contextWindow: p.contextWindow ?? s.contextWindow,
    thinkingLevel: s.thinkingLevel,
    tavilyApiKey: s.tavilyApiKey,
    mcpConfigPath: mcpConfigFile(),
    // codemode 内测 (0005): 默认关; 开启/关闭都重启内核以增删 run_code 工具
    codemode: s.codemode === true,
    // v3-0003: 内核不认识 settings, 信任状态由主进程显式传入 (缺省不信任)
    workspaceTrusted: s.workspaceTrust?.[workspace] ?? false,
  });
}

/**
 * 工作空间信任 (v3-0003): 首次打开某目录时询问, 结果持久化。
 * 不信任时项目配置/技能不注入内核 (仅展示)。已声明过的目录直接返回。
 */
async function askWorkspaceTrust(target: string): Promise<boolean> {
  const known = loadSettings().workspaceTrust?.[target];
  if (known !== undefined) return known;
  const result = await dialog.showMessageBox({
    title: "工作空间信任",
    type: "question",
    buttons: ["信任项目配置", "不信任（更安全）"],
    defaultId: 1,
    cancelId: 1,
    message: "是否信任此文件夹中的项目配置？",
    detail:
      "信任后，项目内的 AGENTS.md / CLAUDE.md 与 .ki/skills 技能会注入给 AI；\n" +
      "不信任则仅在界面展示、不进入 AI 提示词。\n\n" +
      "仅在项目来源可信（自己创建或可信来源）时选择信任。",
  });
  const trusted = result.response === 0;
  const s = loadSettings();
  saveSettings({ ...s, workspaceTrust: { ...(s.workspaceTrust ?? {}), [target]: trusted } });
  return trusted;
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: "ki",
    backgroundColor: "#f7f9f8",
    // 隐藏原生标题栏, 窗口按钮以覆盖层渲染 (白色底+深色图标, 与浅色主题统一)
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#ffffff", symbolColor: "#18231e", height: 48 },
    webPreferences: {
      preload: path.join(import.meta.dirname, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.on("closed", () => {
    win = null;
    rendererReady = false;
    helloSentInPage = false;
  });

  // 未保存修改: 退出前明确确认 (不静默丢失缓冲区)
  win.on("close", (e) => {
    if (allowClose || dirtyCount === 0) return;
    e.preventDefault();
    const bubble = win;
    if (!bubble) return;
    const choice = dialog.showMessageBoxSync(bubble, {
      type: "warning",
      buttons: ["取消", "放弃修改并退出"],
      defaultId: 0,
      cancelId: 0,
      title: "未保存的修改",
      message: `有 ${dirtyCount} 个文件尚未保存`,
      detail: "选择「取消」返回应用保存修改；选择「放弃修改并退出」会丢失未保存的修改。",
    });
    if (choice === 1) {
      allowClose = true;
      bubble.close();
    }
  });

  // 页面重载/导航: 新页面即将重新订阅 — 重置握手标志, 保证重放 hello (StrictMode 双 mount 不触发导航, 不受影响)
  win.webContents.on("did-start-loading", () => {
    rendererReady = false;
    helloSentInPage = false;
  });

  // 菜单移除后 devtools 快捷键也没了 — 保留 F12 开关 (开发用)
  win.webContents.on("before-input-event", (_e, input) => {
    if (input.type === "keyDown" && input.key === "F12") {
      win?.webContents.toggleDevTools();
    }
  });

  // 安全: 禁止页面导航/新窗口 (文档中的外部链接等不可信内容)
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e, url) => {
    const devUrl = process.env["ELECTRON_RENDERER_URL"];
    if (devUrl && url.startsWith(devUrl)) return;
    e.preventDefault();
  });

  // electron-vite dev 注入渲染进程开发服务器地址
  if (process.env["ELECTRON_RENDERER_URL"]) {
    void win.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    void win.loadFile(path.join(import.meta.dirname, "../renderer/index.html"));
  }
}

// ---- IPC ----

ipcMain.handle("kernel:send", (_e, msg: unknown) => {
  host.send(msg);
});

// 渲染进程已订阅事件: 冲掉缓冲, 并补发状态 / 重放 hello (窗口重载时内核早跑完了)
ipcMain.handle("kernel:renderer-ready", () => {
  rendererReady = true;
  const pending = eventBuffer.splice(0, eventBuffer.length);
  for (const msg of pending) {
    win?.webContents.send("kernel:events", msg);
    if (msg && typeof msg === "object" && (msg as { type?: string }).type === "hello") helloSentInPage = true;
  }
  // 重载场景: 本页还没见过 hello 但内核已运行 (hello 被上一页消费) → 重放, 渲染层据此恢复会话
  if (!helloSentInPage && lastHello) {
    win?.webContents.send("kernel:events", lastHello);
    helloSentInPage = true;
  }
  if (lastStatus) win?.webContents.send("kernel:status", lastStatus.status, lastStatus.detail);
  return true;
});

ipcMain.handle("settings:get", () => ({ ...loadSettings(), workspace }));

ipcMain.handle("settings:set", (_e, s: Partial<KiSettings>) => {
  const before = activeProvider(loadSettings());
  const merged = { ...loadSettings(), ...s };
  saveSettings(merged);
  // 模式变更走显式 IPC (mode:set) 以统一重启流程; 兼容从设置页直接写入
  if (s.mode !== undefined && s.mode !== mode) {
    mode = s.mode === "coding" ? "coding" : "general";
    startKernel();
    return;
  }
  // MCP 服务器变更: 写配置文件 + 向运行中的内核热更新 (不重启, 不打断当前会话)
  if (s.mcpServers !== undefined) {
    writeMcpConfig(merged.mcpServers);
    host.send({ type: "set_mcp_servers", servers: merged.mcpServers ?? [] });
  }
  if (s.workspace !== undefined && s.workspace !== workspace) {
    workspace = s.workspace;
    if (workspace) startKernel();
    else host.stop(); // 清空工作空间 → 停止内核
  } else if (
    s.providers !== undefined ||
    s.activeProviderId !== undefined ||
    s.apiKey !== undefined ||
    s.model !== undefined ||
    s.baseUrl !== undefined ||
    s.contextWindow !== undefined ||
    s.tavilyApiKey !== undefined || // 注意: mcpServers 不在此列 — 它走 set_mcp_servers 热更新, 不重启内核
    s.codemode !== undefined // codemode 切换需重启内核增减 run_code 工具
  ) {
    // 当前生效配置的内核参数变化 → 重启内核
    const after = activeProvider(merged);
    if (
      s.providers !== undefined ||
      s.activeProviderId !== undefined ||
      s.codemode !== undefined ||
      JSON.stringify(before) !== JSON.stringify(after)
    ) {
      startKernel();
    }
  }
  // 注意: thinkingLevel 不在此列 — 它通过 RPC set_thinking 实时生效, 重启会打断当前会话
});

ipcMain.handle("workspace:pick", async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, {
    title: "选择工作目录",
    properties: ["openDirectory"],
    buttonLabel: "选择此文件夹",
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const picked = result.filePaths[0]!;
  await askWorkspaceTrust(picked); // v3-0003: 首次打开先问信任
  workspace = picked;
  saveSettings({ ...loadSettings(), workspace });
  startKernel();
  return workspace;
});

ipcMain.handle("workspace:switch", async (_e, p: string) => {
  await askWorkspaceTrust(p); // v3-0003: 首次切换到此目录先问信任
  workspace = p;
  saveSettings({ ...loadSettings(), workspace });
  startKernel();
});

// v3-0003: 信任状态切换 → 保存并重启内核 (项目配置注入与否随之变化)
ipcMain.handle("workspace:trust", (_e, p: string, trusted: boolean) => {
  const s = loadSettings();
  saveSettings({ ...s, workspaceTrust: { ...(s.workspaceTrust ?? {}), [p]: trusted } });
  if (p === workspace) startKernel();
});

// ---- General 模式 (文件库 / 模式切换 / 退出保护) ----

/** 切换应用模式: 保存设置 + 重启内核 (调用前渲染层已处理未保存修改与运行中任务) */
ipcMain.handle("mode:set", (_e, next: AppMode) => {
  if (next !== "general" && next !== "coding") throw new Error(`无效模式: ${String(next)}`);
  saveSettings({ ...loadSettings(), mode: next });
  mode = next;
  startKernel();
  return mode;
});

/** 导入: 原生多选对话框 → Core import_files (复制进文件库) */
ipcMain.handle("library:import", async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, {
    title: "导入到 KI 文件库",
    buttonLabel: "导入",
    properties: ["openFile", "multiSelections"],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const data = (await host.request("import_files", { sourcePaths: result.filePaths }, 120_000)) as { files?: LibraryFile[] };
  return data?.files ?? null;
});

/** 导出: 先查文件名, 再原生另存对话框 → Core export_file (复制到用户选定位置) */
ipcMain.handle("library:export", async (_e, fileId: string) => {
  if (!win || typeof fileId !== "string") return false;
  const meta = (await host.request("get_file", { fileId })) as { file?: { name?: string } };
  const name = meta?.file?.name;
  if (!name) return false;
  const ext = path.extname(name).replace(/^\./, "");
  const result = await dialog.showSaveDialog(win, {
    title: "导出文件",
    defaultPath: path.join(app.getPath("documents"), name),
    ...(ext ? { filters: [{ name: ext.toUpperCase(), extensions: [ext] }] } : {}),
  });
  if (result.canceled || !result.filePath) return false;
  await host.request("export_file", { fileId, destinationPath: result.filePath }, 120_000);
  return true;
});

/** 只读内容 URL (Renderer 不接触真实路径) */
ipcMain.handle("library:content-url", (_e, fileId: string, revision: number) => libraryContentUrl(fileId, revision));

/** 未保存修改数量 (窗口关闭确认用; 渲染层上报) */
ipcMain.handle("general:dirty", (_e, count: number) => {
  dirtyCount = typeof count === "number" && Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  return true;
});

// ---- 生命周期 ----

void app.whenReady().then(() => {
  // 文件库根目录 + 只读内容协议 (General 模式二进制传输)
  fs.mkdirSync(libraryRoot(), { recursive: true });
  installLibraryProtocol(libraryRoot());
  createWindow();
  startKernel(); // Coding 无 workspace 时 startKernel 内部不启动 (引导页选择目录)

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  host.stop();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  host.stop();
});
