import type { KiBridge } from "../../shared/bridge.js";

declare global {
  interface Window {
    ki: KiBridge;
  }
}

export {};
