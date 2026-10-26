import { memo, useEffect, useState } from "react";
import { codeToHtml } from "shiki";

/**
 * 代码块高亮 (shiki) — 借鉴 LobeChat/Claude Desktop 的观感。
 * 结果按 code+lang 缓存, 同段代码不高亮两次。
 */

const cache = new Map<string, string>();

export const CodeBlock = memo(function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const key = `${lang}\u0000${code}`;
  const [html, setHtml] = useState<string | undefined>(cache.get(key));

  useEffect(() => {
    let cancelled = false;
    if (html !== undefined) return;
    void codeToHtml(code, { lang: lang || "text", theme: "github-light" })
      .then((h) => {
        if (cancelled) return;
        cache.set(key, h);
        setHtml(h);
      })
      .catch(() => {
        // 未知语言等: 退回纯文本 pre
        if (!cancelled) setHtml("");
      });
    return () => {
      cancelled = true;
    };
  }, [key, code, lang, html]);

  if (!html) {
    return (
      <pre className="code-block">
        <code>{code}</code>
      </pre>
    );
  }
  if (html === "") {
    return (
      <pre className="code-block">
        <code>{code}</code>
      </pre>
    );
  }
  return <div className="code-block" dangerouslySetInnerHTML={{ __html: html }} />;
});
