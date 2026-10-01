import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent } from "@ki/shared";
import { Session } from "./session/session.js";

/** 测试工具: 事件收集器 + 临时会话 */

export class EventCollector {
  readonly events: AgentEvent[] = [];

  push = (e: AgentEvent): void => {
    this.events.push(e);
  };

  ofType<T extends AgentEvent["type"]>(type: T): Extract<AgentEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
  }

  waitFor(predicate: (e: AgentEvent) => boolean, timeoutMs = 5000): Promise<AgentEvent> {
    const found = this.events.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("waitFor 超时")), timeoutMs);
      const original = this.push;
      this.push = (e) => {
        original(e);
        if (predicate(e)) {
          clearTimeout(timer);
          this.push = original;
          resolve(e);
        }
      };
    });
  }
}

export function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ki-test-"));
}

export function makeSession(dir: string): Session {
  return Session.create(path.join(dir, "test.jsonl"));
}

export function cleanupTempDir(dir: string): void {
  // Windows: 被杀子进程可能还短暂持有 cwd/文件句柄 → EBUSY, 重试式删除
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
