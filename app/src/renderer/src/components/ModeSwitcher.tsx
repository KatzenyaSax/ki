import type { KiApp } from "../state.js";
import { Icon } from "./Icon.js";
import { closePopover } from "../utils.js";

/** 全局模式切换器 (General 与 Coding 顶栏都可见; 当前模式用文字标明) */
export function ModeSwitcher({ app }: { app: KiApp }) {
  const { state, requestModeSwitch } = app;
  const current = state.mode;
  const options = [
    { value: "general" as const, label: "通用模式", desc: "文件库 · 文档/表格工作台" },
    { value: "coding" as const, label: "Coding 模式", desc: "项目目录 · 代码开发" },
  ];
  return (
    <details className="chip-menu mode-switcher" data-popover>
      <summary className="mode-switch-btn" title="切换应用模式">
        <Icon name={current === "general" ? "file" : "terminal"} size={14} />
        <span className="mode-switch-label">{current === "general" ? "通用模式" : "Coding 模式"}</span>
        <Icon name="chevronDown" size={13} />
      </summary>
      <div className="menu-pop down">
        <div className="menu-label">应用模式</div>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            className={`menu-item${o.value === current ? " active" : ""}`}
            disabled={state.busy && o.value !== current}
            title={state.busy && o.value !== current ? "任务运行中，结束后再切换模式" : undefined}
            onClick={(e) => {
              closePopover(e.currentTarget);
              if (o.value !== current) requestModeSwitch(o.value);
            }}
          >
            <Icon name={o.value === "general" ? "file" : "terminal"} size={14} />
            <span className="menu-item-main">{o.label}</span>
            <span className="menu-item-meta">{o.desc}</span>
          </button>
        ))}
      </div>
    </details>
  );
}
