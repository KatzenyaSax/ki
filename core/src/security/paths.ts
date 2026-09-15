import path from "node:path";

/**
 * 路径敏感判定与工作区边界 (v3-0003 安全模型):
 * 纯函数, 不依赖 fs (write 的目标可能尚不存在; bash 的命令只是字符串)。
 * 判定目标是"保守"而非"精确": 宁可多一次确认, 不可漏掉一次越权。
 */

/** 整目录视为秘密的路径段 (.ssh 下的公钥等也一并保守处理) */
const SECRET_DIR_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker"]);

/** 秘密文件名模式 (只匹配 basename) */
const SECRET_BASENAME_RES: RegExp[] = [
  /^\.env(\..+)?$/i, // .env / .env.local / .env.production
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^\.pgpass$/i,
  /^\.htpasswd$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i, // 私钥 (id_rsa.pub 是公钥, 不在此列)
  /^(credentials?)(\.(json|ya?ml|txt|ini|toml|config))?$/i,
  /^secrets?(\.(json|ya?ml|txt|ini|toml|config))?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
];

export const toSlashes = (p: string): string => p.replace(/\\/g, "/");

/** 是否为秘密路径 (.env/.ssh/credentials/私钥等) */
export function isSecretPath(input: string): boolean {
  const norm = toSlashes(input);
  const segments = norm.split("/").filter(Boolean);
  if (segments.some((seg) => SECRET_DIR_SEGMENTS.has(seg.toLowerCase()))) return true;
  const base = segments.at(-1) ?? "";
  return SECRET_BASENAME_RES.some((re) => re.test(base));
}

/** 解析工具路径参数为绝对路径 */
export function resolveToolPath(inputPath: string, cwd: string): string {
  return path.resolve(cwd, inputPath);
}

/** 绝对路径是否位于工作区内 (Windows 大小写不敏感由 path.relative 处理) */
export function isInsideWorkspace(absPath: string, workspace: string): boolean {
  const rel = path.relative(path.resolve(workspace), path.resolve(absPath));
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

/** 未信任工作空间里的项目文档 (AGENTS.md/CLAUDE.md/.ki/skills) — 读取计入污染 */
export function isUntrustedProjectDoc(absPath: string, workspace: string): boolean {
  const rel = toSlashes(path.relative(path.resolve(workspace), path.resolve(absPath)));
  if (rel === "" || rel.startsWith("..")) return false;
  const lower = rel.toLowerCase();
  const base = lower.split("/").at(-1) ?? "";
  if (base === "agents.md" || base === "claude.md") return true;
  return lower.startsWith(".ki/skills/");
}

export interface BashPathRisk {
  /** 命令字符串引用了秘密路径 */
  secret: boolean;
  /** 命令字符串引用了工作区外的路径 (绝对路径/~/.. 逃逸) */
  outside: boolean;
}

/** bash 命令串的路径风险粗判 (保守): 扫描 token, 不做 shell 展开 */
export function bashPathRisk(command: string, workspace: string): BashPathRisk {
  let secret = false;
  let outside = false;
  // 去掉引号后按空白与 shell 分隔符切 token (引号内容不切)
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s|;&<>()]+/g) ?? [];
  for (let token of tokens) {
    token = token.replace(/^["']|["']$/g, "");
    if (!token) continue;
    if (isSecretPath(token)) {
      secret = true;
      continue;
    }
    if (token.startsWith("~")) {
      outside = true;
      continue;
    }
    const isAbsolute = /^[A-Za-z]:[\\/]/.test(token) || token.startsWith("/") || token.startsWith("\\\\");
    if (isAbsolute) {
      // /dev/null 等特殊设备不视为出界 (posix 常见, 读取无实际内容)
      if (/^\/dev\/(null|stdout|stderr|tty)$/.test(token)) continue;
      if (!isInsideWorkspace(token, workspace)) outside = true;
      continue;
    }
    // 相对路径: 含 .. 段即可能逃逸 (工具 cwd = 工作区根)
    if (token === ".." || token.startsWith("../") || token.startsWith("..\\") || /[\\/]\.\.[\\/]/.test(token) || token.endsWith("/..") || token.endsWith("\\..")) {
      outside = true;
    }
  }
  return { secret, outside };
}
