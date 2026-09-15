import type { McpServerConfig, McpServerInfo, ToolName } from "@ki/shared";
import type { Tool } from "../tools/tool.js";
import { capText } from "../util/misc.js";
import type { McpToolDef } from "./client.js";
import { McpClient } from "./client.js";

/**
 * MCP 管理器 (v2-② Part2):
 * - apply(configs): 与当前配置 diff — 新增连接, 变更/删除断开; 全部异步非阻塞
 * - 工具映射: mcp__<服务器>__<工具名> (Anthropic 工具名规则: [A-Za-z0-9_-]{1,64})
 * - 只读判定: 服务器 annotations.readOnlyHint 或配置 autoApprove → 免确认
 * - 状态变化通过 onStatus 推送 (mcp_status 事件), 工具集合变化通过 onToolsChanged
 */

export interface McpManagerOptions {
  /** 内置工具 (始终保留) */
  baseTools: Tool[];
  /** 全量工具集合变化 → 内核把新集合挂给 AgentLoop */
  onToolsChanged: (tools: Tool[]) => void;
  /** 服务器状态快照变化 */
  onStatus: (servers: McpServerInfo[]) => void;
  log?: (line: string) => void;
}

interface Entry {
  cfg: McpServerConfig;
  signature: string;
  /** 工具名前缀 (去重后): mcp__<server>__ */
  prefix: string;
  state: McpServerInfo["state"];
  error?: string;
  client?: McpClient;
  tools: Tool[];
}

export class McpManager {
  private readonly entries = new Map<string, Entry>();
  private queue: Promise<void> = Promise.resolve();
  private current: Tool[];

  constructor(private readonly opts: McpManagerOptions) {
    this.current = [...opts.baseTools];
  }

  list(): McpServerInfo[] {
    return [...this.entries.values()].map((e) => ({
      id: e.cfg.id,
      name: e.cfg.name || e.cfg.id,
      transport: e.cfg.transport,
      state: e.state,
      toolCount: e.tools.length,
      toolNames: e.tools.map((t) => t.name),
      error: e.error,
    }));
  }

  /** 全量工具 (内置 + 所有已连接 MCP) */
  allTools(): Tool[] {
    return this.current;
  }

  /** 应用配置 (串行化, 可反复调用做热更新) */
  apply(configs: McpServerConfig[]): Promise<void> {
    this.queue = this.queue
      .then(() => this.#apply(configs))
      .catch((err: unknown) => this.opts.log?.(`MCP 配置应用失败: ${err instanceof Error ? err.message : String(err)}`));
    return this.queue;
  }

  /** 重连指定服务器 (缺省 = 全部启用中的) */
  reconnect(id?: string): Promise<void> {
    this.queue = this.queue.then(() => this.#reconnect(id)).catch(() => undefined);
    return this.queue;
  }

  close(): void {
    for (const entry of this.entries.values()) this.#dispose(entry);
    this.entries.clear();
    this.#pushTools();
  }

  // ============ 内部 ============

  async #apply(configs: McpServerConfig[]): Promise<void> {
    const byId = new Map(configs.map((c) => [c.id, c]));

    // 1. 删除 / 变更 → 断开 (变更的稍后以新配置重连)
    for (const [id, entry] of [...this.entries]) {
      const next = byId.get(id);
      if (!next || signatureOf(next) !== entry.signature) {
        this.#dispose(entry);
        this.entries.delete(id);
      }
    }

    // 2. 新增 → 建条目
    const connects: Entry[] = [];
    for (const cfg of configs) {
      if (this.entries.has(cfg.id)) continue;
      const entry: Entry = {
        cfg,
        signature: signatureOf(cfg),
        prefix: this.#uniquePrefix(cfg.id),
        state: cfg.enabled ? "connecting" : "disabled",
        tools: [],
      };
      this.entries.set(cfg.id, entry);
      if (cfg.enabled) connects.push(entry);
    }

    this.#pushTools();
    this.#pushStatus();
    await Promise.all(connects.map((entry) => this.#connect(entry)));
  }

  async #reconnect(id?: string): Promise<void> {
    const targets = [...this.entries.values()].filter((e) => (!id || e.cfg.id === id) && e.cfg.enabled);
    for (const entry of targets) {
      this.#dispose(entry);
      entry.state = "connecting";
      entry.error = undefined;
    }
    this.#pushStatus();
    await Promise.all(targets.map((entry) => this.#connect(entry)));
  }

  async #connect(entry: Entry): Promise<void> {
    const server = entry.cfg.name || entry.cfg.id;
    const client = new McpClient(
      entry.cfg,
      (line) => this.opts.log?.(`[${server}] ${line}`),
      () => this.#rebuildTools(entry),
    );
    entry.client = client;
    try {
      await client.connect();
      if (this.entries.get(entry.cfg.id) !== entry) {
        client.close(); // 连接期间配置已变更
        return;
      }
      this.#rebuildTools(entry);
      entry.state = "connected";
      entry.error = undefined;
    } catch (err) {
      client.close();
      if (this.entries.get(entry.cfg.id) !== entry) return;
      entry.client = undefined;
      entry.tools = [];
      entry.state = "error";
      entry.error = err instanceof Error ? err.message : String(err);
      this.opts.log?.(`[${server}] 连接失败: ${entry.error}`);
    }
    this.#pushTools();
    this.#pushStatus();
  }

  /** 服务器工具清单 → ki 工具 (名字加前缀; 截断后去重) */
  #rebuildTools(entry: Entry): void {
    const client = entry.client;
    if (!client) {
      entry.tools = [];
    } else {
      const used = new Set<string>();
      entry.tools = client.toolDefs.map((def) => buildTool(entry, client, def, uniqueToolName(entry.prefix, def.name, used)));
    }
    this.#pushTools();
    this.#pushStatus();
  }

  #dispose(entry: Entry): void {
    entry.client?.close();
    entry.client = undefined;
    entry.tools = [];
  }

  /** 前缀去重: 不同 id 清洗后可能同名 (a-b vs a_b) */
  #uniquePrefix(id: string): string {
    const base = sanitizeName(id) || "server";
    const taken = new Set([...this.entries.values()].map((e) => e.prefix.slice("mcp__".length, -2)));
    let candidate = base;
    let n = 1;
    while (taken.has(candidate)) candidate = `${base}_${++n}`;
    return `mcp__${candidate}__`;
  }

  #pushTools(): void {
    this.current = [...this.opts.baseTools, ...[...this.entries.values()].flatMap((e) => e.tools)];
    this.opts.onToolsChanged(this.current);
  }

  #pushStatus(): void {
    this.opts.onStatus(this.list());
  }
}

// ============ 工具包装 ============

function buildTool(entry: Entry, client: McpClient, def: McpToolDef, qualified: string): Tool {
  const server = entry.cfg.name || entry.cfg.id;
  const desc = (def.description ?? "").trim();
  return {
    name: qualified as ToolName,
    description: `${desc || `MCP 工具 ${def.name}`}\n(来自 MCP 服务器「${server}」)`,
    snippet: `MCP「${server}」: ${firstLine(desc) || def.name}`.slice(0, 140),
    inputSchema: def.inputSchema ?? { type: "object", properties: {} },
    isReadOnly: def.annotations?.readOnlyHint === true || entry.cfg.autoApprove === true,
    async execute(params, ctx) {
      const res = await client.call(def.name, params, ctx.signal);
      const { content, truncated } = capText(res.content);
      // v3-0003: MCP 输出视为外部内容 → 污染来源
      return { content, truncated, isError: res.isError, contextSources: [{ kind: "mcp", label: server }] };
    },
  };
}

/** Anthropic 工具名约束: ^[a-zA-Z0-9_-]{1,64}$ — 其余字符替换为 _ */
export function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+/, "") || "x";
}

function uniqueToolName(prefix: string, raw: string, used: Set<string>): string {
  const base = sanitizeName(raw);
  const room = Math.max(1, 64 - prefix.length - 4);
  let candidate = (prefix + base.slice(0, room)).slice(0, 64);
  let n = 1;
  while (used.has(candidate)) {
    const suffix = `_${++n}`;
    candidate = prefix + base.slice(0, room - suffix.length) + suffix;
  }
  used.add(candidate);
  return candidate;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

/** 配置签名: 决定是否需要重连 (JSON 键序固定) */
function signatureOf(cfg: McpServerConfig): string {
  return JSON.stringify({
    transport: cfg.transport,
    enabled: cfg.enabled,
    command: cfg.command ?? "",
    args: cfg.args ?? [],
    env: cfg.env ?? {},
    url: cfg.url ?? "",
    headers: cfg.headers ?? {},
    autoApprove: cfg.autoApprove === true,
  });
}
