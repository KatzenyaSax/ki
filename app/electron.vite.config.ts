import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";

/**
 * electron-vite 约定目录:
 *   src/main/     主进程 (Node)
 *   src/preload/  preload (contextBridge)
 *   src/renderer/ 渲染进程 (React)
 */
export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    plugins: [react()],
  },
});
