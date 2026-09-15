import { contextBridge, ipcRenderer } from "electron";
import type { KiBridge, KernelStatus } from "../shared/bridge.js";

/**
 * preload: contextBridge 暴露 window.ki — 渲染进程与主进程/内核的唯一通道。
 * 不暴露任何 Node API (contextIsolation)。
 */

const bridge: KiBridge = {
  send: (msg) => ipcRenderer.invoke("kernel:send", msg),
  onEvent: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, msg: unknown) => cb(msg);
    ipcRenderer.on("kernel:events", handler);
    return () => ipcRenderer.removeListener("kernel:events", handler);
  },
  onStatus: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, status: KernelStatus, detail?: string) => cb(status, detail);
    ipcRenderer.on("kernel:status", handler);
    return () => ipcRenderer.removeListener("kernel:status", handler);
  },
  ready: () => ipcRenderer.invoke("kernel:renderer-ready"),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (s) => ipcRenderer.invoke("settings:set", s),
  pickWorkspace: () => ipcRenderer.invoke("workspace:pick"),
  switchWorkspace: (path) => ipcRenderer.invoke("workspace:switch", path),
  setWorkspaceTrust: (path, trusted) => ipcRenderer.invoke("workspace:trust", path, trusted),
};

contextBridge.exposeInMainWorld("ki", bridge);
