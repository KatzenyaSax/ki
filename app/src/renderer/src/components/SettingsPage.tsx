import { useState } from "react";
import type { KiApp } from "../state.js";
import { activeProviderOf } from "../state.js";
import type { ProviderConfig } from "../../../shared/bridge.js";

/**
 * 设置页 (v2 多配置): 模型配置列表 (选中/编辑/删除/添加) + 内核状态。
 * 每套配置: name / apiKey / baseUrl / model / contextWindow。
 */

const newId = () => `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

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
  const { state, toggleSettings, saveProviders, setActiveProvider } = app;
  const providers = state.settings.providers ?? [];
  const active = activeProviderOf(state.settings);
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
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

  return (
    <main className="settings">
      <header className="chat-header">
        <span className="chat-title">设置</span>
        <button className="btn ghost small" onClick={() => toggleSettings(false)}>
          ← 返回聊天
        </button>
      </header>

      <div className="settings-body">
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
          <h2>内核状态</h2>
          <div className={`kernel-status-chip ${state.kernelStatus}`}>{state.kernelStatus}</div>
          {state.kernelDetail && <p className="settings-hint">{state.kernelDetail}</p>}
        </section>
      </div>
    </main>
  );
}
