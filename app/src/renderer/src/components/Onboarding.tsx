import { useState } from "react";
import type { KiApp } from "../state.js";

/**
 * 首次启动 (R6-1): 一句话说明 → API key (可跳过) → 选择工作目录 → 进入聊天。
 */

export function Onboarding({ app }: { app: KiApp }) {
  const [apiKey, setApiKey] = useState(app.state.settings.apiKey ?? "");
  const [model, setModel] = useState(app.state.settings.model ?? "sonnet");
  const [busy, setBusy] = useState(false);

  const pickWorkspace = async () => {
    setBusy(true);
    try {
      // 先保存 key/模型, 再选文件夹 (主进程启动内核时能读到完整设置)
      await window.ki.setSettings({ apiKey: apiKey.trim() || undefined, model });
      const ws = await window.ki.pickWorkspace();
      if (ws) {
        // 同步渲染层 workspace 状态 → 切换到聊天页
        app.refreshSettings();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="onboarding">
      <div className="onboarding-card">
        <div className="logo">ki</div>
        <h1>你好，我是 ki 👋</h1>
        <p className="onboarding-sub">
          一个帮你读写项目文件、执行命令的 AI 助手。
          <br />
          我会先问你再做修改，每一步都看得见。
        </p>

        <label className="field">
          <span>API Key（可跳过，稍后在设置中填写）</span>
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

        <button className="btn primary big" onClick={() => void pickWorkspace()} disabled={busy}>
          {busy ? "请选择文件夹..." : "选择工作目录，开始使用"}
        </button>
        <p className="onboarding-hint">AI 将有权修改此文件夹内的文件（写操作会先询问你）</p>
      </div>
    </div>
  );
}
