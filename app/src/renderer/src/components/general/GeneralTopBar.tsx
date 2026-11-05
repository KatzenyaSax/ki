import type { KiApp } from "../../state.js";
import { ModeSwitcher } from "../ModeSwitcher.js";
import { Icon } from "../Icon.js";

/** General 模式顶栏: KI 品牌 + 模式切换 + 设置 (不显示任何本地路径) */
export function GeneralTopBar({ app }: { app: KiApp }) {
  return (
    <header className="app-bar general-bar">
      <div className="brand">
        <span className="brand-mark">KI</span>
        <span className="brand-sub">文件工作台</span>
      </div>
      <ModeSwitcher app={app} />
      <div className="app-bar-spacer" />
      <button
        type="button"
        className={`icon-btn${app.state.showSettings ? " active" : ""}`}
        title="设置"
        onClick={() => app.toggleSettings(!app.state.showSettings)}
      >
        <Icon name="settings" size={16} />
      </button>
    </header>
  );
}
