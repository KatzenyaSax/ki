import { app, BrowserWindow, dialog, ipcMain, Menu } from "electron";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { KernelHost } from "./kernel-host.js";
import type { KiSettings } from "../shared/bridge.js";

/**
 * Electron 主进程: 窗口 + 内核子进程托管 + IPC 桥。
 * 渲染进程只通过 preload (window.ki) 与主进程通信 (contextIsolation)。
 */

const settingsFile = (): string => path.join(os.homedir(), ".ki", "settings.json");

function loadSettings(): KiSettings {
  try {
    const raw = fs.readFileSync(settingsFile(), "utf8").replace(/^\uFEFF/, ""); // 剥 BOM
    return JSON.parse(raw) as KiSettings;
  } catch {
    return {};
  }
}

function saveSettings(s: KiSettings): void {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2), "utf8");
}

// 移除原生菜单栏 (File/Edit/View...), 桌面工具不需要通用窗口操作
Menu.setApplicationMenu(null);

let win: BrowserWindow | null = null;
let workspace: string | null = loadSettings().workspace ?? null;
console.log(`[ki-main] 启动: workspace=${workspace ?? "(无)"} appPath=${app.getAppPath()}`);
const host = new KernelHost({
  appRoot: app.getAppPath(),
  packaged: app.isPackaged,
  onEvent: (msg) => win?.webContents.send("kernel:events", msg),
  onStatus: (status, detail) => win?.webContents.send("kernel:status", status, detail),
});

function startKernel(): void {
  if (!workspace) return; // 尚无工作目录时不启动内核
  const s = loadSettings();
  host.start({ workspace, apiKey: s.apiKey, baseUrl: s.baseUrl, model: s.model, contextWindow: s.contextWindow, thinkingLevel: s.thinkingLevel, planningMode: s.planningMode });
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: "ki",
    backgroundColor: "#f7faf8",
    // 隐藏原生标题栏, 窗口按钮以覆盖层渲染 (白色底+深色图标, 与浅色主题统一)
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#ffffff", symbolColor: "#1f2a26", height: 40 },
    webPreferences: {
      preload: path.join(import.meta.dirname, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.on("closed", () => {
    win = null;
  });

  // 菜单移除后 devtools 快捷键也没了 — 保留 F12 开关 (开发用)
  win.webContents.on("before-input-event", (_e, input) => {
    if (input.type === "keyDown" && input.key === "F12") {
      win?.webContents.toggleDevTools();
    }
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

ipcMain.handle("settings:get", () => ({ ...loadSettings(), workspace }));

ipcMain.handle("settings:set", (_e, s: Partial<KiSettings>) => {
  const merged = { ...loadSettings(), ...s };
  saveSettings(merged);
  if (s.workspace !== undefined && s.workspace !== workspace) {
    workspace = s.workspace;
    if (workspace) startKernel();
    else host.stop(); // 清空工作空间 → 停止内核
  } else if (s.apiKey !== undefined || s.model !== undefined || s.baseUrl !== undefined || s.contextWindow !== undefined) {
    startKernel(); // 设置变更 → 重启内核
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
  workspace = result.filePaths[0]!;
  saveSettings({ ...loadSettings(), workspace });
  startKernel();
  return workspace;
});

ipcMain.handle("workspace:switch", (_e, path: string) => {
  workspace = path;
  saveSettings({ ...loadSettings(), workspace });
  startKernel();
});

// ---- 生命周期 ----

void app.whenReady().then(() => {
  createWindow();
  if (workspace) startKernel();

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
