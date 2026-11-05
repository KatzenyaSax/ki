import path from "node:path";
import fs from "node:fs";
import { protocol } from "electron";

/**
 * ki-library:// 只读协议 (design/general_mode §5.4):
 *   ki-library://content/<fileId>/<revision>
 *
 * 安全边界:
 * - 只接受严格格式的 UUID fileId + 正整数 revision; 不接受路径/查询串/盘符/..
 * - 内部路径由 fileId/revision 推导, 并做 root containment 校验
 * - Content-Type 来自 Library 元数据 (白名单), 未知 → application/octet-stream;
 *   统一带 X-Content-Type-Options: nosniff
 * - 只读传输, 不承担文档解析/修改 (那些走 Core)
 */

const FILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
};

interface MetaRecord {
  id: string;
  mimeType?: string;
  extension?: string;
}

/** 元数据只读缓存 (mtime 变化时重读; 协议只读取, 不修改) */
function makeMetaLookup(libraryRoot: string): (id: string) => MetaRecord | undefined {
  const metaFile = path.join(libraryRoot, "metadata", "files.json");
  let cached: { mtime: number; byId: Map<string, MetaRecord> } = { mtime: -1, byId: new Map() };
  return (id: string): MetaRecord | undefined => {
    try {
      const stat = fs.statSync(metaFile);
      if (stat.mtimeMs !== cached.mtime) {
        const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8").replace(/^\uFEFF/, "")) as { files?: MetaRecord[] };
        const byId = new Map<string, MetaRecord>();
        for (const f of parsed.files ?? []) {
          if (f && typeof f.id === "string") byId.set(f.id.toLowerCase(), f);
        }
        cached = { mtime: stat.mtimeMs, byId };
      }
    } catch {
      return undefined;
    }
    return cached.byId.get(id.toLowerCase());
  };
}

export function registerLibraryScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "ki-library",
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, bypassCSP: false },
    },
  ]);
}

export function installLibraryProtocol(libraryRoot: string): void {
  const lookup = makeMetaLookup(libraryRoot);

  protocol.handle("ki-library", async (request) => {
    try {
      return await handleLibraryRequest(request, libraryRoot, lookup);
    } catch (err) {
      console.error(`[ki-library] 处理失败: ${err instanceof Error ? err.message : String(err)}`);
      return new Response("internal error", { status: 500, headers: { "X-Content-Type-Options": "nosniff" } });
    }
  });
}

async function handleLibraryRequest(
  request: Request,
  libraryRoot: string,
  lookup: (id: string) => MetaRecord | undefined,
): Promise<Response> {
  const deny = (status: number, message: string): Response =>
    new Response(message, {
      status,
      headers: { "X-Content-Type-Options": "nosniff", "Access-Control-Allow-Origin": "*" },
    });

  if (request.method !== "GET" && request.method !== "HEAD") return deny(405, "method not allowed");
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return deny(400, "bad request");
  }
  if (url.protocol !== "ki-library:" || url.hostname !== "content") return deny(404, "not found");
  if (url.search || url.hash) return deny(400, "query not allowed");
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length !== 2) return deny(400, "bad path");
  const [rawId, rawRev] = segments as [string, string];
  if (!FILE_ID_RE.test(rawId)) return deny(400, "bad file id");
  if (!/^\d{1,7}$/.test(rawRev)) return deny(400, "bad revision");
  const fileId = rawId.toLowerCase();
  const revision = Number.parseInt(rawRev, 10);
  if (revision < 1) return deny(400, "bad revision");

  const blob = path.join(libraryRoot, "objects", fileId, `${revision}.blob`);
  const rel = path.relative(path.resolve(libraryRoot), path.resolve(blob));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return deny(403, "forbidden");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(blob);
    if (!stat.isFile()) return deny(404, "not found");
  } catch {
    return deny(404, "not found");
  }

  const meta = lookup(fileId);
  const ext = (meta?.extension ?? path.extname(blob)).toLowerCase();
  const contentType = meta?.mimeType && meta.mimeType.includes("/") ? meta.mimeType : (MIME_BY_EXT[ext] ?? "application/octet-stream");
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Length": String(stat.size),
    "X-Content-Type-Options": "nosniff",
    // 自定义协议跨源读取 (dev: http://localhost; prod: file://) 需要 CORS 放行
    "Access-Control-Allow-Origin": "*",
    // revision 绑定的不可变内容 → 可长期缓存 (不同 revision 是不同 URL)
    "Cache-Control": "private, max-age=31536000, immutable",
  };
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  // 整块读取后返回: Electron 的 Response 不接受 Node 侧 ReadableStream;
  // 上限保护避免超大文件把主进程内存撑爆 (Renderer 侧另有预览上限)。
  if (stat.size > 150 * 1024 * 1024) return deny(413, "file too large");
  const bytes = fs.readFileSync(blob);
  return new Response(new Uint8Array(bytes), { status: 200, headers });
}

/** 供主进程构造 URL (不在渲染层拼接路径) */
export function libraryContentUrl(fileId: string, revision: number): string | null {
  if (!FILE_ID_RE.test(fileId) || !Number.isInteger(revision) || revision < 1) return null;
  return `ki-library://content/${fileId.toLowerCase()}/${revision}`;
}
