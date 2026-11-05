import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../Icon.js";

/**
 * 可调整双栏 (文件区 | Agent):
 * - 拖动分隔线实时调整比例 (受控);
 * - 聊天面板可收起/展开, 收起后文件区占满;
 * - 窄窗口退化为单栏 + 顶部切换 (避免横向溢出)。
 */

const MIN_RATIO = 0.25;
const MAX_RATIO = 0.85;
const CHAT_MIN_PX = 320;
const NARROW_BREAKPOINT = 900;

export function ResizableSplitView({
  ratio,
  chatCollapsed,
  onRatioChange,
  onToggleChat,
  left,
  right,
}: {
  ratio: number;
  chatCollapsed: boolean;
  onRatioChange: (ratio: number) => void;
  onToggleChat: () => void;
  left: React.ReactNode;
  right: React.ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const ratioRef = useRef(ratio);
  ratioRef.current = ratio;
  const [dragging, setDragging] = useState(false);
  const [width, setWidth] = useState<number>(() => window.innerWidth);
  const [narrowPane, setNarrowPane] = useState<"file" | "agent">("file");

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const narrow = width < NARROW_BREAKPOINT;

  const onDividerDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const host = hostRef.current;
      if (!host) return;
      setDragging(true);
      document.body.style.userSelect = "none";
      const rect = host.getBoundingClientRect();
      const onMove = (ev: MouseEvent) => {
        const raw = (ev.clientX - rect.left) / rect.width;
        const maxByChat = 1 - CHAT_MIN_PX / rect.width;
        const next = Math.min(MAX_RATIO, Math.max(MIN_RATIO, Math.min(raw, Math.max(MIN_RATIO, maxByChat))));
        onRatioChange(next);
      };
      const onUp = () => {
        setDragging(false);
        document.body.style.userSelect = "";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [onRatioChange],
  );

  // 窄窗口: 单栏切换 (文件 / Agent)
  if (narrow) {
    return (
      <div className="split-host narrow" ref={hostRef}>
        <div className="narrow-switch">
          <button
            type="button"
            className={`narrow-tab${narrowPane === "file" ? " active" : ""}`}
            onClick={() => setNarrowPane("file")}
          >
            <Icon name="file" size={13} /> 文件
          </button>
          <button
            type="button"
            className={`narrow-tab${narrowPane === "agent" ? " active" : ""}`}
            onClick={() => setNarrowPane("agent")}
          >
            <Icon name="spark" size={13} /> KI Agent
          </button>
        </div>
        <div className="split-pane single">{narrowPane === "file" ? left : right}</div>
      </div>
    );
  }

  return (
    <div className={`split-host${dragging ? " dragging" : ""}`} ref={hostRef}>
      {chatCollapsed ? (
        <>
          <div className="split-pane file-pane full">{left}</div>
          <button type="button" className="chat-reopen" onClick={onToggleChat} title="展开 Agent 面板">
            <Icon name="spark" size={14} /> 展开 Agent
          </button>
        </>
      ) : (
        <>
          <div
            className="split-pane file-pane"
            style={{ width: `${Math.round(ratio * 1000) / 10}%` }}
          >
            {left}
          </div>
          <div className="split-divider" onMouseDown={onDividerDown} title="拖动调整文件区/聊天区宽度">
            <span className="split-divider-grip" />
          </div>
          <div className="split-pane chat-pane">
            <button type="button" className="chat-collapse" onClick={onToggleChat} title="收起 Agent 面板">
              <Icon name="chevronRight" size={14} />
            </button>
            {right}
          </div>
        </>
      )}
    </div>
  );
}
