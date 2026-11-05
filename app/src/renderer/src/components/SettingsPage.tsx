import { useState } from "react";
import type { McpServerConfig, McpTransport } from "@ki/shared";
import type { KiApp } from "../state.js";
import { activeProviderOf } from "../state.js";
import type { ProviderConfig } from "../../../shared/bridge.js";

/**
 * 设置页 (v2): 模型配置列表 (选中/编辑/删除/添加) + MCP 服务器 (v2-② Part2) + 内核状态。
 * MCP 保存后由主进程热更新内核 (set_mcp_servers), 不重启、不打断会话。
 */

const newId = () => `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const newMcpId = () => `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

const autoName = (p: { baseUrl?: string; model?: string }): string => {
  if (p.baseUrl) {
    try {
      return new URL(p.baseUrl).host;
    } catch {
      /* fallthrough */
    }
  }
  return p.model ?? "默认配置";
};

// ============ MCP (v2-② Part2) ============

const TRANSPORT_LABEL: Record<McpTransport, string> = {
  stdio: "本地命令",
  http: "远程 HTTP",
  sse: "远程 SSE",
};

/** "KEY=VALUE" 多行 → 对象 (空行/注释跳过; 无有效行返回 undefined) */
function parsePairs(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function pairsToText(pairs: Record<string, string> | undefined): string {
  return Object.entries(pairs ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

/** 从名称生成可读 id (决定工具名前缀 mcp__<id>__tool); 无 ASCII 可用字符时回退随机 id */
function slugMcpId(name: string, existing: McpServerConfig[]): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32);
  if (!base) return newMcpId();
  let candidate = base;
  let n = 1;
  while (existing.some((c) => c.id === candidate)) candidate = `${base}-${++n}`;
  return candidate;
}

function autoMcpName(transport: McpTransport, command: string, url: string): string {
  if (transport === "stdio") {
    const file = command.trim().split(/[\\/]/).pop() ?? "MCP";
    return file.replace(/\.(cmd|exe|bat|com)$/i, "");
  }
  try {
    return new URL(url.trim()).host || url.trim();
  } catch {
    return "MCP";
  }
}

function McpForm({
  initial,
  onSave,
  onCancel,
  onDelete,
}: {
  initial: McpServerConfig;
  onSave: (cfg: McpServerConfig) => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const [name, setName] = useState(initial.name ?? "");
  const [transport, setTransport] = useState<McpTransport>(initial.transport ?? "stdio");
  const [command, setCommand] = useState(initial.command ?? "");
  const [argsText, setArgsText] = useState((initial.args ?? []).join("\n"));
  const [envText, setEnvText] = useState(pairsToText(initial.env));
  const [url, setUrl] = useState(initial.url ?? "");
  const [headersText, setHeadersText] = useState(pairsToText(initial.headers));
  const [autoApprove, setAutoApprove] = useState(initial.autoApprove === true);
  const [enabled, setEnabled] = useState(initial.enabled !== false);

  const isStdio = transport === "stdio";
  const invalid = isStdio ? !command.trim() : !url.trim();

  const save = () => {
    if (invalid) return;
    const args = argsText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    onSave({
      id: initial.id,
      name: name.trim() || autoMcpName(transport, command, url),
      transport,
      command: isStdio ? command.trim() : undefined,
      args: isStdio && args.length > 0 ? args : undefined,
      env: isStdio ? parsePairs(envText) : undefined,
      url: isStdio ? undefined : url.trim(),
      headers: isStdio ? undefined : parsePairs(headersText),
      autoApprove,
      enabled,
    });
  };

  return (
    <div className="settings-section">
      <h2>{initial.command === undefined && initial.url === undefined ? "添加 MCP 服务器" : "编辑 MCP 服务器"}</h2>
      <p className="settings-hint">
        MCP（Model Context Protocol）服务器为 ki 提供外部工具，连接成功后自动出现在对话中。
      </p>
      <label className="field">
        <span>名称（留空自动生成）</span>
        <input type="text" value={name} placeholder="如：文件系统 / 数据库" onChange={(e) => setName(e.target.value)} spellCheck={false} />
      </label>
      <label className="field">
        <span>连接方式</span>
        <select value={transport} onChange={(e) => setTransport(e.target.value as McpTransport)}>
          <option value="stdio">本地命令（stdio，如 npx / python 启动的服务器）</option>
          <option value="http">远程 HTTP（Streamable HTTP）</option>
          <option value="sse">远程 SSE（旧版 HTTP+SSE）</option>
        </select>
      </label>

      {isStdio ? (
        <>
          <label className="field">
            <span>命令</span>
            <input type="text" value={command} placeholder="如：npx / uvx / python" onChange={(e) => setCommand(e.target.value)} spellCheck={false} />
          </label>
          <label className="field">
            <span>参数（每行一个）</span>
            <textarea
              className="field-textarea"
              value={argsText}
              placeholder={"-y\n@modelcontextprotocol/server-filesystem\nC:\\项目目录"}
              onChange={(e) => setArgsText(e.target.value)}
              spellCheck={false}
              rows={4}
            />
          </label>
          <label className="field">
            <span>环境变量（每行 KEY=VALUE，可选）</span>
            <textarea
              className="field-textarea"
              value={envText}
              placeholder={"API_KEY=xxx"}
              onChange={(e) => setEnvText(e.target.value)}
              spellCheck={false}
              rows={3}
            />
          </label>
        </>
      ) : (
        <>
          <label className="field">
            <span>URL</span>
            <input type="text" value={url} placeholder="https://example.com/mcp" onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
          </label>
          <label className="field">
            <span>请求头（每行 KEY=VALUE，可选 — 如 Authorization 等）</span>
            <textarea
              className="field-textarea"
              value={headersText}
              placeholder={"Authorization=Bearer xxx"}
              onChange={(e) => setHeadersText(e.target.value)}
              spellCheck={false}
              rows={3}
            />
          </label>
        </>
      )}

      <label className="field-check">
        <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} />
        <span>此服务器的工具免确认（默认：每次调用都询问）</span>
      </label>
      <label className="field-check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        <span>启用此服务器</span>
      </label>

      <div className="settings-actions">
        <button className="btn primary" onClick={save} disabled={invalid}>
          保存
        </button>
        <button className="btn ghost" onClick={onCancel}>
          取消
        </button>
        {onDelete && (
          <button className="btn danger" onClick={onDelete}>
            删除此服务器
          </button>
        )}
      </div>
      {invalid && <p className="settings-hint">{isStdio ? "请填写启动命令" : "请填写 URL"}</p>}
    </div>
  );
}

// ============ 模型配置 ============

function ProviderForm({
  initial,
  onSave,
  onCancel,
  onDelete,
}: {
  initial: ProviderConfig;
  onSave: (p: ProviderConfig) => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const [name, setName] = useState(initial.name ?? "");
  const [apiKey, setApiKey] = useState(initial.apiKey ?? "");
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl ?? "");
  const [model, setModel] = useState(initial.model ?? "claude-sonnet-4-5");
  const [contextWindow, setContextWindow] = useState(initial.contextWindow ? String(initial.contextWindow) : "");

  const save = () => {
    const p: ProviderConfig = {
      id: initial.id,
      name: name.trim() || autoName({ baseUrl, model }),
      apiKey: apiKey.trim() || undefined,
      baseUrl: baseUrl.trim() || undefined,
      model: model.trim() || undefined,
      contextWindow: contextWindow.trim() ? Number.parseInt(contextWindow.trim(), 10) || undefined : undefined,
    };
    onSave(p);
  };

  return (
    <div className="settings-section">
      <h2>{initial.apiKey === undefined && initial.model === undefined ? "添加配置" : "编辑配置"}</h2>
      <label className="field">
        <span>名称（留空自动生成）</span>
        <input type="text" value={name} placeholder="如：DeepSeek 便宜版" onChange={(e) => setName(e.target.value)} spellCheck={false} />
      </label>
      <label className="field">
        <span>API Key</span>
        <input type="password" value={apiKey} placeholder="sk-ant-..." onChange={(e) => setApiKey(e.target.value)} spellCheck={false} />
      </label>
      <label className="field">
        <span>Base URL（留空 = Anthropic 官方）</span>
        <input type="text" value={baseUrl} placeholder="https://api.anthropic.com" onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} />
      </label>
      <label className="field">
        <span>模型 ID</span>
        <input type="text" value={model} placeholder="claude-sonnet-4-5" onChange={(e) => setModel(e.target.value)} spellCheck={false} />
      </label>
      <label className="field">
        <span>上下文窗口（token，留空 = 按模型名自动推断）</span>
        <input type="text" inputMode="numeric" value={contextWindow} placeholder="200000" onChange={(e) => setContextWindow(e.target.value)} spellCheck={false} />
      </label>
      <div className="settings-actions">
        <button className="btn primary" onClick={save}>
          保存
        </button>
        <button className="btn ghost" onClick={onCancel}>
          取消
        </button>
        {onDelete && (
          <button className="btn danger" onClick={onDelete}>
            删除此配置
          </button>
        )}
      </div>
    </div>
  );
}

export function SettingsPage({ app }: { app: KiApp }) {
  const { state, toggleSettings, saveProviders, setActiveProvider, saveMcpServers, reconnectMcp, setCodemode } = app;
  const providers = state.settings.providers ?? [];
  const active = activeProviderOf(state.settings);
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
  const [editingMcp, setEditingMcp] = useState<McpServerConfig | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<"ok" | "fail" | null>(null);

  // 测试连接: 重启内核观察状态 (复用原逻辑: 切换/保存后 8s 内 running 即成功)
  const testConnection = () => {
    setTesting(true);
    setTestResult(null);
    if (active) setActiveProvider(active.id);
    setTimeout(() => {
      setTesting(false);
      setTestResult(state.kernelStatus === "running" ? "ok" : "fail");
    }, 8000);
  };

  const saveProvider = (p: ProviderConfig) => {
    const exists = providers.some((x) => x.id === p.id);
    const next = exists ? providers.map((x) => (x.id === p.id ? p : x)) : [...providers, p];
    saveProviders(next, state.settings.activeProviderId ?? p.id);
    setEditing(null);
  };

  const deleteProvider = (id: string) => {
    if (providers.length <= 1) {
      app.notify("至少保留一套配置");
      return;
    }
    if (!window.confirm(`删除配置「${providers.find((p) => p.id === id)?.name}」？`)) return;
    const next = providers.filter((p) => p.id !== id);
    const nextActive = state.settings.activeProviderId === id ? next[0]!.id : undefined;
    saveProviders(next, nextActive);
    setEditing(null);
  };

  // ---- MCP ----

  const mcpConfigs = state.settings.mcpServers ?? [];
  const liveOf = (id: string) => state.mcpServers.find((s) => s.id === id);

  const saveMcp = (cfg: McpServerConfig) => {
    const exists = mcpConfigs.some((x) => x.id === cfg.id);
    if (exists) {
      saveMcpServers(mcpConfigs.map((x) => (x.id === cfg.id ? cfg : x)));
    } else {
      // 新建: id 用名称 slug (工具名可读, 如 mcp__filesystem__read_file); 编辑不改 id (避免工具名漂移)
      saveMcpServers([...mcpConfigs, { ...cfg, id: slugMcpId(cfg.name, mcpConfigs) }]);
    }
    setEditingMcp(null);
  };

  const deleteMcp = (id: string) => {
    const name = mcpConfigs.find((p) => p.id === id)?.name ?? id;
    if (!window.confirm(`删除 MCP 服务器「${name}」？`)) return;
    saveMcpServers(mcpConfigs.filter((p) => p.id !== id));
    setEditingMcp(null);
  };

  const toggleMcp = (cfg: McpServerConfig) => {
    saveMcpServers(mcpConfigs.map((x) => (x.id === cfg.id ? { ...x, enabled: !x.enabled } : x)));
  };

  const mcpStatusText = (cfg: McpServerConfig): { text: string; cls: string } => {
    if (!cfg.enabled) return { text: "已停用", cls: "disabled" };
    const live = liveOf(cfg.id);
    if (!live) return { text: "等待内核…", cls: "pending" };
    switch (live.state) {
      case "connected":
        return { text: `✅ 已连接 · ${live.toolCount} 个工具`, cls: "connected" };
      case "connecting":
        return { text: "⏳ 连接中…", cls: "connecting" };
      case "error":
        return { text: `❌ ${live.error ?? "连接失败"}`, cls: "error" };
      default:
        return { text: "已停用", cls: "disabled" };
    }
  };

  if (editing) {
    return (
      <main className="settings">
        <header className="chat-header">
          <span className="chat-title">设置</span>
          <button className="btn ghost small" onClick={() => setEditing(null)}>
            ← 返回
          </button>
        </header>
        <div className="settings-body">
          <ProviderForm initial={editing} onSave={saveProvider} onCancel={() => setEditing(null)} onDelete={() => deleteProvider(editing.id)} />
        </div>
      </main>
    );
  }

  if (editingMcp) {
    return (
      <main className="settings">
        <header className="chat-header">
          <span className="chat-title">设置</span>
          <button className="btn ghost small" onClick={() => setEditingMcp(null)}>
            ← 返回
          </button>
        </header>
        <div className="settings-body">
          <McpForm initial={editingMcp} onSave={saveMcp} onCancel={() => setEditingMcp(null)} onDelete={() => deleteMcp(editingMcp.id)} />
        </div>
      </main>
    );
  }

  return (
    <main className="settings">
      <header className="chat-header">
        <span className="chat-title">设置</span>
        <button className="btn ghost small" onClick={() => toggleSettings(false)}>
          ← 返回聊天
        </button>
      </header>

      <div className="settings-body">
        {state.mode === "general" && (
          <p className="settings-hint">
            通用模式使用模型配置；MCP 服务器与代码模式属于 Coding 模式，在此处修改不会在通用模式生效。
          </p>
        )}
        <section className="settings-section">
          <h2>模型配置</h2>
          {providers.length === 0 && <p className="settings-hint">还没有配置 — 点击下方「添加配置」开始。</p>}
          <div className="provider-list">
            {providers.map((p) => {
              const isActive = p.id === state.settings.activeProviderId || (!state.settings.activeProviderId && p === providers[0]);
              return (
                <div key={p.id} className={`provider-item${isActive ? " active" : ""}`} onClick={() => setActiveProvider(p.id)}>
                  <div className="provider-main">
                    <div className="provider-name">
                      {isActive && <span className="provider-dot">●</span>} {p.name}
                    </div>
                    <div className="provider-meta">
                      {p.model ?? "(默认模型)"}
                      {p.baseUrl ? ` · ${p.baseUrl}` : " · 官方"}
                    </div>
                  </div>
                  <button
                    className="btn ghost small"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditing(p);
                    }}
                  >
                    编辑
                  </button>
                </div>
              );
            })}
          </div>
          <div className="settings-actions">
            <button className="btn primary" onClick={() => setEditing({ id: newId(), name: "", model: "claude-sonnet-4-5" })}>
              ＋ 添加配置
            </button>
            <button className="btn ghost" onClick={testConnection} disabled={testing}>
              {testing ? "测试中..." : "测试连接"}
            </button>
            {testResult === "ok" && <span className="test-ok">✓ 连接正常</span>}
            {testResult === "fail" && <span className="test-fail">✗ 连接失败，请检查配置</span>}
          </div>
        </section>

        <section className="settings-section">
          <h2>MCP 服务器</h2>
          <p className="settings-hint">
            连接外部工具服务器（MCP 协议）— 连接成功后其工具会自动出现在对话中，调用前默认询问你。
          </p>
          {mcpConfigs.length === 0 && <p className="settings-hint">还没有 MCP 服务器 — 点击下方「添加服务器」。</p>}
          <div className="provider-list">
            {mcpConfigs.map((cfg) => {
              const status = mcpStatusText(cfg);
              const live = liveOf(cfg.id);
              return (
                <div key={cfg.id} className="provider-item mcp-item">
                  <div className="provider-main">
                    <div className="provider-name">
                      {cfg.name || cfg.id} <span className="info-badge">{TRANSPORT_LABEL[cfg.transport] ?? cfg.transport}</span>
                      {cfg.autoApprove && <span className="info-badge">免确认</span>}
                    </div>
                    <div className="provider-meta" title={live?.toolNames?.join(", ") ?? ""}>
                      {cfg.transport === "stdio"
                        ? `$ ${[cfg.command, ...(cfg.args ?? [])].join(" ")}`
                        : cfg.url ?? ""}
                      {" · "}
                      <span className={`mcp-state ${status.cls}`}>{status.text}</span>
                    </div>
                  </div>
                  <div className="mcp-actions">
                    {cfg.enabled && (
                      <button className="btn ghost small" onClick={() => reconnectMcp(cfg.id)} title="重新连接">
                        重连
                      </button>
                    )}
                    <button className="btn ghost small" onClick={() => toggleMcp(cfg)}>
                      {cfg.enabled ? "停用" : "启用"}
                    </button>
                    <button className="btn ghost small" onClick={() => setEditingMcp(cfg)}>
                      编辑
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="settings-actions">
            <button
              className="btn primary"
              onClick={() => setEditingMcp({ id: newMcpId(), name: "", transport: "stdio", enabled: true })}
            >
              ＋ 添加服务器
            </button>
            {mcpConfigs.length > 0 && (
              <button className="btn ghost" onClick={() => reconnectMcp()}>
                全部重连
              </button>
            )}
          </div>
        </section>

        <section className="settings-section">
          <h2>代码模式（内测）</h2>
          <p className="settings-hint">
            开启后，AI 可以把多步工具调用写成一段 TypeScript 一次性执行，中间结果不进入对话（适合“读取多个文件再过滤/汇总”）。
            代码会在独立子进程中运行，执行前会展示完整代码请你确认；代码内的写操作仍会逐个弹窗确认。
          </p>
          <label className="field-check">
            <input
              type="checkbox"
              checked={state.settings.codemode === true}
              onChange={(e) => setCodemode(e.target.checked)}
            />
            <span>启用代码模式（切换会重启 AI 引擎；已保存的会话不受影响）</span>
          </label>
        </section>

        <section className="settings-section">
          <h2>内核状态</h2>
          <div className={`kernel-status-chip ${state.kernelStatus}`}>{state.kernelStatus}</div>
          {state.kernelDetail && <p className="settings-hint">{state.kernelDetail}</p>}
        </section>
      </div>
    </main>
  );
}
