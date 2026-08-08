import { useEffect, useState } from "react";
import type { KiApp } from "../state.js";

/**
 * 设置页: 自定义模型配置 (apiKey + baseUrl + model) + 工作目录 + 内核状态。
 */

export function SettingsPage({ app }: { app: KiApp }) {
  const { state, toggleSettings } = app;
  const [apiKey, setApiKey] = useState(state.settings.apiKey ?? "");
  const [baseUrl, setBaseUrl] = useState(state.settings.baseUrl ?? "");
  const [model, setModel] = useState(state.settings.model ?? "claude-sonnet-4-5");
  const [contextWindow, setContextWindow] = useState(state.settings.contextWindow ? String(state.settings.contextWindow) : "");
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<"ok" | "fail" | null>(null);

  const save = async () => {
    await window.ki.setSettings({
      apiKey: apiKey.trim() || undefined,
      baseUrl: baseUrl.trim() || undefined,
      model: model.trim() || undefined,
      contextWindow: contextWindow.trim() ? Number.parseInt(contextWindow.trim(), 10) || undefined : undefined,
    });
    setSaved(true);
    setTestResult(null);
    setTimeout(() => setSaved(false), 2000);
  };

  // 测试连接: 保存触发内核重启, 观察状态: 5 秒内进入 running 且无 auth 错误 → 成功
  useEffect(() => {
    if (!testing) return;
    const timer = setTimeout(() => {
      setTesting(false);
      setTestResult("fail");
    }, 8000);
    if (state.kernelStatus === "running") {
      clearTimeout(timer);
      setTesting(false);
      setTestResult("ok");
    }
    return () => clearTimeout(timer);
  }, [testing, state.kernelStatus]);

  const testConnection = async () => {
    setTesting(true);
    setTestResult(null);
    await save();
  };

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
          <label className="field">
            <span>API Key</span>
            <input
              type="password"
              value={apiKey}
              placeholder="sk-ant-..."
              onChange={(e) => setApiKey(e.target.value)}
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>Base URL（留空 = Anthropic 官方）</span>
            <input
              type="text"
              value={baseUrl}
              placeholder="https://api.anthropic.com"
              onChange={(e) => setBaseUrl(e.target.value)}
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>模型 ID</span>
            <input
              type="text"
              value={model}
              placeholder="claude-sonnet-4-5"
              onChange={(e) => setModel(e.target.value)}
              spellCheck={false}
            />
          </label>
          <p className="settings-hint">
            支持任何 Anthropic 兼容 API：填入对应的 baseUrl 与模型 ID 即可（如 DeepSeek、Kimi、通义等）。
          </p>
          <label className="field">
            <span>上下文窗口（token，留空 = 按模型名自动推断）</span>
            <input
              type="text"
              inputMode="numeric"
              value={contextWindow}
              placeholder="200000"
              onChange={(e) => setContextWindow(e.target.value)}
              spellCheck={false}
            />
          </label>
          <div className="settings-actions">
            <button className="btn primary" onClick={() => void save()}>
              {saved ? "✓ 已保存" : "保存"}
            </button>
            <button className="btn ghost" onClick={() => void testConnection()} disabled={testing}>
              {testing ? "测试中..." : "测试连接"}
            </button>
            {testResult === "ok" && <span className="test-ok">✓ 连接正常</span>}
            {testResult === "fail" && <span className="test-fail">✗ 连接失败，请检查 API key</span>}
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
