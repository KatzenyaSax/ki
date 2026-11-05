import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import type {
  ContextSource,
  FileChange,
  GeneralPromptContext,
  GeneralWorkspaceState,
  SessionInfo,
  SessionMessage,
  SessionToolCall,
  ToolName,
  Usage,
  WorkspaceSummary,
} from "@ki/shared";
import { newId } from "../util/misc.js";
import { type FileIndex, formatFileIndex, isEmptyFileIndex } from "../context/file-index.js";

/**
 * 会话 (Session): 消息历史 JSONL 持久化, 每事件落盘 (R5-3)。
 * 条目带 id/parentId, 为 v2 的树/分支预留 (DECIDED #1: C 级架构)。
 */

export type SessionEntry =
  | { id: string; parentId?: string; ts: number; kind: "meta"; title: string }
  | { id: string; parentId?: string; ts: number; kind: "user"; text: string; generalContext?: GeneralPromptContext }
  | {
      id: string;
      parentId?: string;
      ts: number;
      kind: "assistant";
      text: string;
      interrupted?: boolean;
      thinking?: string;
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
      /** 文件变更元数据 (edit/write; 持久化, resume 后 Diff 仍可用) */
      changes?: FileChange[];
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
  // 视图状态快照 (渐进式压缩: 结构化归档 + 工具结果驱逐边界 + 文件索引; 重放取最后一条)
  | {
      id: string;
      parentId?: string;
      ts: number;
      kind: "view_state";
      archives: { from: number; to: number; text: string }[];
      evictBefore: number;
      /** 文件索引 ((借鉴 pi): 跨压缩累积, 旧条目缺省为空) */
      files?: FileIndex;
    }
  // 上下文污染登记 (v3-0003): 引入不可信外部内容的操作 (web/MCP/出界 read/未信任项目文档)
  | { id: string; parentId?: string; ts: number; kind: "taint"; sources: ContextSource[] }
  // 旧格式兼容: 单条摘要 (重放时映射为 view_state)
  | { id: string; parentId?: string; ts: number; kind: "summary"; text: string; from: number }
  /**
   * General 工作区状态 (单一权威 entry): 已打开文件 / activeFile / 分栏布局。
   * Coding 会话不写这个 entry; 两模式互不混淆。
   */
  | {
      id: string;
      parentId?: string;
      ts: number;
      kind: "general_workspace_state";
      state: GeneralWorkspaceState;
    };

const placeholderFor = (tc: SessionToolCall): string => {
  const p = (tc.params ?? {}) as Record<string, unknown>;
  const target = String(p.path ?? p.command ?? p.pattern ?? p.name ?? "").slice(0, 80);
  const size = tc.result ? ` ${tc.result.content.length} 字符` : "";
  return `${tc.tool} ${target}${size}`;
};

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
  /** 视图状态: 结构化归档条目 + 工具结果驱逐边界 + 文件索引 (渐进式压缩) */
  private viewState: {
    archives: { from: number; to: number; text: string }[];
    evictBefore: number;
    files: FileIndex;
  } = {
    archives: [],
    evictBefore: 0,
    files: { read: [], modified: [] },
  };
  /** 上下文污染来源 (去重累积; 持久化, 重放后污染状态不丢失) */
  private taintSources: ContextSource[] = [];
  /** General 工作区状态 (最后一条 entry 生效; Coding 会话为 null) */
  private generalState: GeneralWorkspaceState | null = null;

  private constructor(
    sessionFile: string,
    entries: SessionEntry[],
    /** false = 仅内存 (子代理会话, 不落盘; v3-0004) */
    private readonly persist = true,
  ) {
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

  /** 仅内存会话 (子代理): 不落盘、不参与 resume (v3-0004) */
  static createInMemory(): Session {
    return new Session("(memory)", [], false);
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

  appendUser(text: string, id = newId(), generalContext?: GeneralPromptContext): SessionMessage {
    const entry: SessionEntry = { id, ts: Date.now(), kind: "user", text, ...(generalContext ? { generalContext } : {}) };
    this.#append(entry);
    return this.messages.at(-1)!;
  }

  appendAssistant(
    id: string,
    text: string,
    toolUses: { id: string; tool: ToolName; params: unknown; summary: string }[],
    interrupted = false,
    thinking?: string,
  ): void {
    const entry: SessionEntry = { id, ts: Date.now(), kind: "assistant", text, interrupted, thinking, toolUses };
    this.#append(entry);
  }

  appendToolResult(
    toolUseId: string,
    content: string,
    opts: { truncated?: boolean; isError?: boolean; rejected?: boolean; changes?: FileChange[] } = {},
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

  /** 设置视图状态快照 (归档条目 + 驱逐边界; 写 JSONL, 重放取最后一条) */
  setViewState(archives: { from: number; to: number; text: string }[], evictBefore: number, files?: FileIndex): void {
    this.viewState = {
      archives,
      evictBefore: Math.max(0, Math.min(evictBefore, this.messages.length)),
      files: files ?? this.viewState.files,
    };
    const entry: SessionEntry = {
      id: newId(),
      ts: Date.now(),
      kind: "view_state",
      archives: this.viewState.archives,
      evictBefore: this.viewState.evictBefore,
      files: this.viewState.files,
    };
    this.#append(entry);
  }

  getViewState(): { archives: { from: number; to: number; text: string }[]; evictBefore: number; files: FileIndex } {
    return { archives: [...this.viewState.archives], evictBefore: this.viewState.evictBefore, files: this.viewState.files };
  }

  /** 是否已有压缩视图 (归档或驱逐) */
  hasViewState(): boolean {
    return this.viewState.archives.length > 0 || this.viewState.evictBefore > 0;
  }

  // ---- General 工作区状态 ----

  /** 保存 General 工作区状态 (打开文件/activeFile/布局); 单一权威 entry */
  setGeneralState(state: GeneralWorkspaceState): void {
    this.generalState = state;
    const entry: SessionEntry = { id: newId(), ts: Date.now(), kind: "general_workspace_state", state };
    this.#append(entry);
  }

  getGeneralState(): GeneralWorkspaceState | null {
    return this.generalState ? structuredClone(this.generalState) : null;
  }

  // ---- 上下文污染 (v3-0003) ----

  /** 登记不可信外部内容来源 (去重; 有新来源时持久化, 重放后污染状态保留) */
  appendTaint(sources: ContextSource[]): void {
    const fresh = sources.filter((s) => !this.taintSources.some((t) => t.kind === s.kind && t.label === s.label));
    if (fresh.length === 0) return;
    this.taintSources.push(...fresh);
    const entry: SessionEntry = { id: newId(), ts: Date.now(), kind: "taint", sources: fresh };
    this.entries.push(entry);
    this.#flush(entry);
  }

  /** 全部污染来源快照 */
  getTaintSources(): ContextSource[] {
    return [...this.taintSources];
  }

  /** 上下文是否已污染 (写工具敏感判定的一环) */
  isContaminated(): boolean {
    return this.taintSources.length > 0;
  }

  /** LLM 组装视图 (渐进式压缩): 归档条目 + 文件索引 + 保留段 + 旧工具结果驱逐为占位 */
  getContextMessages(): SessionMessage[] {
    const { archives, evictBefore, files } = this.viewState;
    const archivedTo = archives.length > 0 ? archives[archives.length - 1]!.to : 0;

    // 基础: 归档合成条 + 文件索引条 + 保留段 (深拷贝保留段, 驱逐会在拷贝上改)
    const base: SessionMessage[] = [];
    if (archives.length > 0) {
      base.push({
        id: "__archives__",
        role: "user",
        text: `[早期对话归档]\n${archives.map((a) => a.text).join("\n\n")}`,
        ts: 0,
      });
    }
    if (!isEmptyFileIndex(files)) {
      base.push({
        id: "__files__",
        role: "user",
        text: `[会话涉及文件]\n${formatFileIndex(files)}`,
        ts: 0,
      });
    }
    for (const m of this.messages.slice(archivedTo)) {
      base.push(structuredClone(m));
    }

    // 驱逐: messages 下标 < evictBefore 的助手消息的工具结果 → 占位
    if (evictBefore > 0) {
      const syntheticCount = (archives.length > 0 ? 1 : 0) + (isEmptyFileIndex(files) ? 0 : 1);
      for (let k = 0; k < base.length; k++) {
        // base 下标 k 对应 messages 下标: k - 合成条数 + archivedTo
        const msgIdx = k - syntheticCount + archivedTo;
        if (msgIdx >= evictBefore) break;
        const msg = base[k]!;
        if (msg.role !== "assistant") continue;
        for (const tc of msg.toolCalls) {
          if (tc.result && !tc.result.content.startsWith("[已驱逐]")) {
            tc.result = { ...tc.result, content: `[已驱逐] ${placeholderFor(tc)} — 需要时重新读取` };
          }
        }
      }
    }
    return base;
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

  /** 每事件落盘 (R5-3: 崩溃恢复的前提); 子代理内存会话不落盘 */
  #flush(entry: SessionEntry): void {
    if (!this.persist) return;
    fs.appendFileSync(this.sessionFile, JSON.stringify(entry) + "\n", "utf8");
  }

  /** 把 JSONL 条目应用为语义视图 (幂等, 重放安全) */
  #apply(entry: SessionEntry): void {
    switch (entry.kind) {
      case "user": {
        this.messages.push({
          id: entry.id,
          role: "user",
          text: entry.text,
          ts: entry.ts,
          ...(entry.generalContext ? { generalContext: entry.generalContext } : {}),
        });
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
        if (entry.changes && entry.changes.length > 0) tc.changes = entry.changes;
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
      case "view_state": {
        // 最后一条生效; 旧格式无 files 字段 → 保持空索引
        this.viewState = { archives: entry.archives, evictBefore: entry.evictBefore, files: entry.files ?? { read: [], modified: [] } };
        break;
      }
      case "taint": {
        for (const s of entry.sources) {
          if (!this.taintSources.some((t) => t.kind === s.kind && t.label === s.label)) this.taintSources.push(s);
        }
        break;
      }
      case "summary": {
        // 旧格式兼容: 单条摘要 → 归档条目
        this.viewState = {
          archives: [{ from: 0, to: entry.from, text: entry.text }],
          evictBefore: entry.from,
          files: { read: [], modified: [] },
        };
        break;
      }
      case "general_workspace_state": {
        this.generalState = entry.state; // 最后一条生效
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

  /**
   * General 模式会话目录: <root>/general (与所有 Coding 工作空间隔离)。
   * 不写 .workspace 标记 —— 它不是伪造的工作空间。
   */
  static forGeneral(): SessionManager {
    const dir = path.join(sessionsRoot(), "general");
    fs.mkdirSync(dir, { recursive: true });
    const marker = path.join(dir, ".general");
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, "general", "utf8");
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
