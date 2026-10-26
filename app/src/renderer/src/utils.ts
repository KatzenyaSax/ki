import type { Usage } from "@ki/shared";

/** 前端纯函数工具: 格式化、复制、弹层关闭、费用估算。 */

export function basename(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) || p;
}

const timeFmt = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
const dateFmt = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });

/** 会话时间: 刚刚 / 今天 HH:mm / MM-DD */
export function fmtTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff >= 0 && diff < 60_000) return "刚刚";
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return timeFmt.format(d);
  return dateFmt.format(d);
}

/** 工具执行耗时: 320ms / 3.2s / 42s / 1m 5s */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return rest > 0 ? `${m}m ${rest}s` : `${m}m`;
}

/** 183k / 268k / 60M */
export function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 复制文本 (clipboard 不可用时退回 execCommand); 返回是否成功 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // fallthrough
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 关闭按钮所在的原生 <details> 弹层 (菜单项点击后调用) */
export function closePopover(el: Element | null): void {
  const d = el?.closest("details[data-popover]");
  if (d instanceof HTMLDetailsElement) d.open = false;
}

// ---- 费用估算 (仅内置 Anthropic 档位有价; 自定义 provider 返回 null, UI 显示 —) ----

const PRICING = {
  opus: { in: 15, out: 75, read: 1.5, write: 18.75 },
  sonnet: { in: 3, out: 15, read: 0.3, write: 3.75 },
  haiku: { in: 1, out: 5, read: 0.1, write: 1.25 },
} as const;

export type PriceTier = keyof typeof PRICING;

export function priceTierOf(model: string): PriceTier | null {
  const m = model.toLowerCase();
  if (m.includes("opus")) return "opus";
  if (m.includes("haiku")) return "haiku";
  if (m.includes("sonnet")) return "sonnet";
  return null;
}

/** 粗略成本估算 (USD); 未知模型返回 null — 不拿别的档位硬套 */
export function estimateCost(model: string, u: Usage): number | null {
  const tier = priceTierOf(model);
  if (!tier) return null;
  const p = PRICING[tier];
  return (
    (u.inputTokens * p.in + u.outputTokens * p.out + (u.cacheRead ?? 0) * p.read + (u.cacheWrite ?? 0) * p.write) / 1e6
  );
}
