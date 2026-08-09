import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import type { SessionInfo, SessionMessage, SessionToolCall, ToolName, Usage, WorkspaceSummary } from "@ki/shared";
import { newId } from "../util/misc.js";

/**
 * 会话 (Session): 消息历史 JSONL 持久化, 每事件落盘 (R5-3)。
 * 条目带 id/parentId, 为 v2 的树/分支预留 (DECIDED #1: C 级架构)。
 */

export type SessionEntry =
  | { id: string; parentId?: string; ts: number; kind: "meta"; title: string }
  | { id: string; parentId?: string; ts: number; kind: "user"; text: string }
  | {
      id: string;
      parentId?: string;
      ts: number;
      kind: "assistant";
      text: string;
      interrupted?: boolean;
      thinking?: string;
      plan?: string;
      toolUses: { id: string; tool: ToolName; params: unknown; summary: string }[];
    }
  | {
      id: string;
      parentId?: string;
      ts: number;
      kind: "tool_result";
      toolUseId: string;
      content: string;
      truncated?: boolean;
      isError?: boolean;
      rejected?: boolean;
    }
  // 用量增量条目 (agent_done 时追加, 重放时累加 = 会话总用量, 重启不丢失)
  | {
      id: string;
      parentId?: string;
      ts: number;
      kind: "usage";
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }
  // 上下文快照 (最近一次调用的输入规模, 用于"当前占用%"语义; 重放取最后一条)
  | { id: string; parentId?: string; ts: number; kind: "context"; input: number }
  // 压缩摘要 (R3-3): 早期对话的结构化摘要 + 保留起点; LLM 视图从此截断, JSONL 全量保留
  | { id: string; parentId?: string; ts: number; kind: "summary"; text: string; from: number };

export class Session {
  readonly sessionId: string;
  readonly sessionFile: string;
  title = "新会话";

  /** 语义视图 (供 LLM 组装与 resume), 随 append 增量维护 */
  private messages: SessionMessage[] = [];
  private entries: SessionEntry[] = [];
  /** 会话累计用量 (usage 条目累加, 持久化) */
  private usage: Usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
  /** 最近一次调用的输入规模 (context 快照, 最后一条生效) */
  private lastInput = 0;
  /** 压缩摘要 (最后一条生效); from = 保留的消息起始下标 */
  private summary: string | null = null;
  private summaryFrom = 0;

  private constructor(sessionFile: string, entries: SessionEntry[]) {
    this.sessionId = path.basename(sessionFile, ".jsonl");
    this.sessionFile = sessionFile;
    this.entries = entries;
    for (const e of entries) this.#apply(e);
    // 标题取最后一条 meta (setTitle 会追加新 meta, 后者生效)
    const lastMeta = entries.filter((e) => e.kind === "meta").at(-1);
    if (lastMeta?.kind === "meta") this.title = lastMeta.title;
  }

  static create(file: string): Session {
    const meta: SessionEntry = { id: newId(), ts: Date.now(), kind: "meta", title: "新会话" };
    const s = new Session(file, [meta]);
    s.#flush(meta);
    return s;
  }

  static open(file: string): Session {
    const entries: SessionEntry[] = [];
    if (fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          // 跳过损坏行
        }
      }
    }
    return new Session(file, entries);
  }

  // ---- 写入 ----

  appendUser(text: string, id = newId()): SessionMessage {
    const entry: SessionEntry = { id, ts: Date.now(), kind: "user", text };
    this.#append(entry);
    return this.messages.at(-1)!;
  }

  appendAssistant(
    id: string,
    text: string,
    toolUses: { id: string; tool: ToolName; params: unknown; summary: string }[],
    interrupted = false,
    thinking?: string,
    plan?: string,
  ): void {
    const entry: SessionEntry = { id, ts: Date.now(), kind: "assistant", text, interrupted, thinking, plan, toolUses };
    this.#append(entry);
  }

  appendToolResult(
    toolUseId: string,
    content: string,
    opts: { truncated?: boolean; isError?: boolean; rejected?: boolean } = {},
  ): void {
    const entry: SessionEntry = {
      id: newId(),
      ts: Date.now(),
      kind: "tool_result",
      toolUseId,
      content,
      ...opts,
    };
    this.#append(entry);
  }

  setTitle(title: string): void {
    this.title = title;
    const entry: SessionEntry = { id: newId(), ts: Date.now(), kind: "meta", title };
    this.#flush(entry);
    this.entries.push(entry);
  }

  /** 追加用量增量 (绝对值的差, 重放时累加) */
  appendUsage(delta: { inputTokens: number; outputTokens: number; cacheRead?: number; cacheWrite?: number }): void {
    const entry: SessionEntry = {
      id: newId(),
      ts: Date.now(),
      kind: "usage",
      input: delta.inputTokens,
      output: delta.outputTokens,
      cacheRead: delta.cacheRead ?? 0,
      cacheWrite: delta.cacheWrite ?? 0,
    };
    this.#append(entry);
  }

  /** 会话累计用量 (含持久化部分) */
  getUsage(): Usage {
    return { ...this.usage };
  }

  /** 最近一次调用的输入规模 (当前上下文占用, 持久化) */
  getLastInput(): number {
    return this.lastInput;
  }

  /** 追加上下文快照 */
  appendContextSnapshot(input: number): void {
    const entry: SessionEntry = { id: newId(), ts: Date.now(), kind: "context", input };
    this.#append(entry);
  }

  /** 设置压缩摘要: LLM 上下文视图 = [摘要, ...消息.from:]; JSONL 全量保留 (UI/导出不受影响) */
  setSummary(text: string, from: number): void {
    this.summary = text;
    this.summaryFrom = Math.max(0, Math.min(from, this.messages.length));
    const entry: SessionEntry = { id: newId(), ts: Date.now(), kind: "summary", text, from: this.summaryFrom };
    this.#append(entry);
  }

  getSummary(): { text: string; from: number } | null {
    return this.summary ? { text: this.summary, from: this.summaryFrom } : null;
  }

  /** LLM 组装视图: 有摘要时 = 摘要 + 保留段 (v2 真视图截断); 无摘要 = 全量 */
  getContextMessages(): SessionMessage[] {
    if (!this.summary) return this.messages;
    const kept = this.messages.slice(this.summaryFrom);
    return [{ id: "__summary__", role: "user", text: `[早期对话摘要]\n${this.summary}`, ts: 0 }, ...kept];
  }

  // ---- 读取 ----

  getMessages(): SessionMessage[] {
    return this.messages;
  }

  toInfo(): SessionInfo {
    return {
      id: this.sessionId,
      title: this.title,
      sessionFile: this.sessionFile,
      messages: this.messages,
      usage: this.getUsage(),
      lastInput: this.lastInput,
    };
  }

  // ---- 内部 ----

  #append(entry: SessionEntry): void {
    this.entries.push(entry);
    this.#apply(entry);
    this.#flush(entry);
  }

  /** 每事件落盘 (R5-3: 崩溃恢复的前提) */
  #flush(entry: SessionEntry): void {
    fs.appendFileSync(this.sessionFile, JSON.stringify(entry) + "\n", "utf8");
  }

  /** 把 JSONL 条目应用为语义视图 (幂等, 重放安全) */
  #apply(entry: SessionEntry): void {
    switch (entry.kind) {
      case "user": {
        this.messages.push({ id: entry.id, role: "user", text: entry.text, ts: entry.ts });
        break;
      }
      case "assistant": {
        this.messages.push({
          id: entry.id,
          role: "assistant",
          text: entry.text,
          ts: entry.ts,
          interrupted: entry.interrupted,
          thinking: entry.thinking,
          plan: entry.plan,
          toolCalls: entry.toolUses.map(
            (tu): SessionToolCall => ({
              id: tu.id,
              tool: tu.tool,
              params: tu.params,
              summary: tu.summary,
              status: "queued",
            }),
          ),
        });
        break;
      }
      case "tool_result": {
        const msg = this.messages.at(-1);
        if (msg?.role !== "assistant") return;
        const tc = msg.toolCalls.find((t) => t.id === entry.toolUseId);
        if (!tc) return;
        tc.status = entry.rejected ? "rejected" : entry.isError ? "failed" : "done";
        tc.result = { content: entry.content, truncated: entry.truncated, isError: entry.isError };
        break;
      }
      case "usage": {
        this.usage.inputTokens += entry.input;
        this.usage.outputTokens += entry.output;
        this.usage.cacheRead = (this.usage.cacheRead ?? 0) + entry.cacheRead;
        this.usage.cacheWrite = (this.usage.cacheWrite ?? 0) + entry.cacheWrite;
        break;
      }
      case "context": {
        this.lastInput = entry.input; // 最后一条快照生效
        break;
      }
      case "summary": {
        this.summary = entry.text; // 最后一条生效
        this.summaryFrom = entry.from;
        break;
      }
    }
  }
}

// ============ SessionManager ============

export interface SessionSummary {
  sessionFile: string;
  title: string;
  updated: number;
}

/** 会话存储根目录: 默认 ~/.ki/sessions, 可用 KI_SESSIONS_DIR 覆盖 (测试隔离) */
export function sessionsRoot(): string {
  return process.env.KI_SESSIONS_DIR
    ? path.resolve(process.env.KI_SESSIONS_DIR)
    : path.join(os.homedir(), ".ki", "sessions");
}

export class SessionManager {
  constructor(private readonly dir: string) {}

  /** 会话目录: <root>/<workspace-hash> (不污染用户项目); 写入 .workspace 标记便于反向查找 */
  static forWorkspace(workspace: string): SessionManager {
    const resolved = path.resolve(workspace);
    const hash = crypto.createHash("sha1").update(resolved).digest("hex").slice(0, 8);
    const dir = path.join(sessionsRoot(), hash);
    fs.mkdirSync(dir, { recursive: true });
    const marker = path.join(dir, ".workspace");
    if (!fs.existsSync(marker) || fs.readFileSync(marker, "utf8").trim() !== resolved) {
      fs.writeFileSync(marker, resolved, "utf8");
    }
    return new SessionManager(dir);
  }

  /** 最近会话索引: mtime 精度不足以区分同毫秒创建, 用索引文件保证确定性 */
  private get latestFile(): string {
    return path.join(this.dir, ".latest");
  }

  list(): SessionSummary[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => {
        const file = path.join(this.dir, f);
        // 标题取最后一条 meta (setTitle 追加新 meta, 后者生效)
        let title = "新会话";
        for (const line of fs.readFileSync(file, "utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line);
            if (entry.kind === "meta") title = entry.title;
          } catch {
            // 忽略损坏行
          }
        }
        return { sessionFile: file, title, updated: fs.statSync(file).mtimeMs };
      })
      .sort((a, b) => b.updated - a.updated);
  }

  create(): Session {
    fs.mkdirSync(this.dir, { recursive: true });
    const s = Session.create(path.join(this.dir, `${newId()}.jsonl`));
    fs.writeFileSync(this.latestFile, s.sessionFile, "utf8");
    return s;
  }

  /** 打开指定/最近会话; 无任何会话时返回 null (不自动创建 — 由前端引导创建) */
  openLatest(file?: string): Session | null {
    if (file) return Session.open(file);
    // 优先 .latest 索引 (R5-3: 崩溃后恢复最近会话)
    if (fs.existsSync(this.latestFile)) {
      const latest = fs.readFileSync(this.latestFile, "utf8").trim();
      if (latest && fs.existsSync(latest)) return Session.open(latest);
    }
    const top = this.list()[0];
    if (top) return Session.open(top.sessionFile);
    return null;
  }

  /** 兼容: 无会话时自动创建 (仅测试/工具用) */
  open(file?: string): Session {
    return this.openLatest(file) ?? this.create();
  }

  delete(file: string): void {
    fs.rmSync(file, { force: true });
    if (fs.existsSync(this.latestFile) && fs.readFileSync(this.latestFile, "utf8").trim() === file) {
      fs.rmSync(this.latestFile, { force: true });
    }
  }
}

/** 按 .workspace 标记定位工作空间目录 (防误删: 只匹配标记一致的目录) */
export function findWorkspaceDir(workspace: string, baseDir?: string): string | null {
  const root = baseDir ?? sessionsRoot();
  const target = path.resolve(workspace);
  if (!fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const marker = path.join(root, entry.name, ".workspace");
    if (!fs.existsSync(marker)) continue;
    try {
      if (fs.readFileSync(marker, "utf8").trim() === target) {
        return path.join(root, entry.name);
      }
    } catch {
      // 忽略损坏标记
    }
  }
  return null;
}

/** 全部历史工作空间 + 各自会话 (侧边栏树, 按最近会话时间倒序) */
export function listAllWorkspaces(baseDir?: string): WorkspaceSummary[] {
  const root = baseDir ?? sessionsRoot();
  if (!fs.existsSync(root)) return [];
  const out: WorkspaceSummary[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const marker = path.join(root, entry.name, ".workspace");
    if (!fs.existsSync(marker)) continue; // 无标记的目录不是工作空间
    const workspace = fs.readFileSync(marker, "utf8").trim();
    if (!workspace) continue;
    const sessions = new SessionManager(path.join(root, entry.name)).list();
    out.push({ workspace, sessions });
  }
  out.sort((a, b) => {
    const ta = a.sessions[0]?.updated ?? 0;
    const tb = b.sessions[0]?.updated ?? 0;
    return tb - ta;
  });
  return out;
}
