import crypto from "node:crypto";

export const newId = (): string => crypto.randomUUID();

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 粗略 token 估算: 文本字符 / 3.5 (中文偏保守, 英文偏乐观, v1 够用) */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3.5);

export const isAbortError = (err: unknown): boolean =>
  err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");

/** 截断到 maxChars, 超限时在尾部附加提示 (R5-2) */
export function capText(text: string, maxChars = 100_000): { content: string; truncated: boolean } {
  if (text.length <= maxChars) return { content: text, truncated: false };
  return {
    content: text.slice(0, maxChars) + `\n\n[输出过长已截断, 共 ${text.length} 字符]`,
    truncated: true,
  };
}
