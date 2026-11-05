import { useEffect, useRef, useState } from "react";
import { useKiApp } from "./state.js";
import { Onboarding } from "./components/Onboarding.js";
import { Sidebar } from "./components/Sidebar.js";
import { ChatView } from "./components/ChatView.js";
import { SettingsPage } from "./components/SettingsPage.js";
import { EmptyGuide } from "./components/EmptyGuide.js";
import { GeneralHome } from "./components/general/GeneralHome.js";
import { GeneralWorkspace } from "./components/general/GeneralWorkspace.js";
import { GeneralDialogs } from "./components/general/GeneralDialogs.js";

const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 480;
const SIDEBAR_DEFAULT = 260;
const SIDEBAR_KEY = "ki.sidebarWidth";

/** 侧边栏与主区之间的可拖拽分割线 (宽度持久化到 localStorage) */
export function App() {
  const app = useKiApp();
  const { state } = app;
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number.parseInt(localStorage.getItem(SIDEBAR_KEY) ?? "", 10);
    return Number.isFinite(saved) && saved >= SIDEBAR_MIN && saved <= SIDEBAR_MAX ? saved : SIDEBAR_DEFAULT;
  });
  const widthRef = useRef(sidebarWidth);
  widthRef.current = sidebarWidth;
  const [dragging, setDragging] = useState(false);
  /** General: 文件库首页 / 文件工作区 (切回首页不关闭已打开 Tab) */
  const [generalView, setGeneralView] = useState<"home" | "workspace">("workspace");

  const onDividerMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    const startX = e.clientX;
    const startW = widthRef.current;
    document.body.style.userSelect = "none";
    const onMove = (ev: MouseEvent) => {
      const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, startW + (ev.clientX - startX)));
      setSidebarWidth(w);
    };
    const onUp = () => {
      setDragging(false);
      document.body.style.userSelect = "";
      localStorage.setItem(SIDEBAR_KEY, String(widthRef.current));
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // 全局弹层: 点击外部 / Esc 关闭原生 <details data-popover> 菜单
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      document.querySelectorAll("details[data-popover][open]").forEach((d) => {
        if (!d.contains(e.target as Node)) d.removeAttribute("open");
      });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        document.querySelectorAll("details[data-popover][open]").forEach((d) => d.removeAttribute("open"));
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  // 双击分割线恢复默认宽度
  useEffect(() => {
    const onDbl = () => {
      setSidebarWidth(SIDEBAR_DEFAULT);
      localStorage.setItem(SIDEBAR_KEY, String(SIDEBAR_DEFAULT));
    };
    const el = document.getElementById("sidebar-divider");
    el?.addEventListener("dblclick", onDbl);
    return () => el?.removeEventListener("dblclick", onDbl);
  }, []);

  // General 模式: 不依赖 workspace; 首页/工作区两个页面
  if (state.mode === "general") {
    const showHome = generalView === "home" || state.openedFiles.length === 0;
    return (
      <div className="app general-app">
        {showHome ? (
          <GeneralHome app={app} onOpened={() => setGeneralView("workspace")} />
        ) : (
          <GeneralWorkspace app={app} onHome={() => setGeneralView("home")} />
        )}
        <GeneralDialogs app={app} />
      </div>
    );
  }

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
      <Sidebar app={app} width={sidebarWidth} />
      <div
        id="sidebar-divider"
        className={`divider${dragging ? " dragging" : ""}`}
        onMouseDown={onDividerMouseDown}
        title="拖动调整侧边栏宽度 · 双击恢复默认"
      />
      {main}
    </div>
  );
}
