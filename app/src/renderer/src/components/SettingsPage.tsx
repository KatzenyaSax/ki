import { useEffect, useState } from "react";
import type { KiApp } from "../state.js";

/**
 * 设置页 (R6-3 最小集): API key (含测试连接) + 模型选择; 工作目录查看/更换。
 */

export function SettingsPage({ app }: { app: KiApp }) {
  const { state, toggleSettings } = app;
  const [apiKey, setApiKey] = useState(state.settings.apiKey ?? "");
  const [model, setModel] = useState(state.settings.model ?? "sonnet");
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<"ok" | "fail" | null>(null);

  const save = async () => {
    await window.ki.setSettings({ apiKey: apiKey.trim() || undefined, model });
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

  const changeWorkspace = async () => {
    await window.ki.pickWorkspace();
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
          <h2>AI 服务</h2>
          <label className="field">
            <span>Anthropic API Key</span>
            <input
              type="password"
              value={apiKey}
              placeholder="sk-ant-..."
              onChange={(e) => setApiKey(e.target.value)}
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>模型</span>
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              <option value="sonnet">sonnet — 均衡之选（默认）</option>
              <option value="opus">opus — 最强，更贵</option>
              <option value="haiku">haiku — 最快，便宜</option>
            </select>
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
          <h2>工作目录</h2>
          <div className="settings-workspace">
            <code>{state.workspace}</code>
            <button className="btn ghost small" onClick={() => void changeWorkspace()}>
              更换目录
            </button>
          </div>
          <p className="settings-hint">AI 可以读写此目录内的文件；写操作会先询问你。</p>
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
