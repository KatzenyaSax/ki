import { contextBridge, ipcRenderer } from "electron";
import type { KiBridge } from "../shared/bridge.js";

/**
 * preload: contextBridge 暴露 window.ki — 渲染进程与主进程/内核的唯一通道。
 * 不暴露任何 Node API (contextIsolation)。
 */

const bridge: KiBridge = {
  send: (msg) => ipcRenderer.invoke("kernel:send", msg),
  onEvent: (cb) => {
    ipcRenderer.on("kernel:events", (_e, msg) => cb(msg));
  },
  onStatus: (cb) => {
    ipcRenderer.on("kernel:status", (_e, status, detail) => cb(status, detail));
  },
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (s) => ipcRenderer.invoke("settings:set", s),
  pickWorkspace: () => ipcRenderer.invoke("workspace:pick"),
};

contextBridge.exposeInMainWorld("ki", bridge);
