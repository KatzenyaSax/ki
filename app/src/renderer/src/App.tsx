import { useKiApp } from "./state.js";
import { Onboarding } from "./components/Onboarding.js";
import { Sidebar } from "./components/Sidebar.js";
import { ChatView } from "./components/ChatView.js";
import { SettingsPage } from "./components/SettingsPage.js";
import { EmptyGuide } from "./components/EmptyGuide.js";

export function App() {
  const app = useKiApp();
  const { state } = app;

  // R6-1: 无工作目录 → 首次启动引导
  if (!state.workspace) {
    return (
      <div className="app">
        <Onboarding app={app} />
      </div>
    );
  }

  // 无任何会话 → 引导页 (不自动建会话)
  const main = state.showSettings ? <SettingsPage app={app} /> : state.sessionFile ? <ChatView app={app} /> : <EmptyGuide app={app} />;

  return (
    <div className="app">
      <Sidebar app={app} />
      {main}
    </div>
  );
}
