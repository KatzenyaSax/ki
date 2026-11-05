import path from "node:path";
import type { ContextSource, SensitiveReason, ToolAccess } from "@ki/shared";
import {
  bashPathRisk,
  isInsideWorkspace,
  isSecretPath,
  isUntrustedProjectDoc,
  resolveToolPath,
  toSlashes,
} from "./paths.js";

/**
 * 安全评定 (v3-0003): 把一次工具调用归入权限门三态。
 *
 *   敏感判定 = 秘密路径 ∨ 工作区外 ∨ 上下文已污染
 *   - read:      只读快速通道 (出界 read 静默, 但执行成功后计入污染)
 *   - write:     普通确认 (会话级放行可穿透)
 *   - sensitive: 强制确认 (isReadOnly 与 autoApprove 两条快速通道全部失效)
 *
 * 读类工具的出界访问属"静默但留痕": 放行由调用方执行后登记 taint。
 */

/** 以 path 参数访问文件系统的读类工具 */
const READ_PATH_TOOLS = new Set(["read", "grep", "find", "ls"]);
/** 以 path 参数写文件系统的写类工具 */
const WRITE_PATH_TOOLS = new Set(["write", "edit"]);

/**
 * General 模式: Library 工具的权限分类必须显式登记。
 * 这些工具只接受 fileId (不接收路径), 越界由 LibraryService 自己拦;
 * 若出现未登记的同前缀工具, 保守归为 sensitive (不允许默认放行)。
 */
const GENERAL_READ_TOOLS = new Set(["library_list", "library_search", "file_read", "document_read", "spreadsheet_read"]);
const GENERAL_WRITE_TOOLS = new Set(["file_create", "document_edit", "spreadsheet_edit"]);
const GENERAL_PREFIXES = ["library_", "file_", "document_", "spreadsheet_"];

export interface SecurityAssessmentInput {
  toolName: string;
  /** 工具自身声明 (函数形式已求值); 秘密路径 read 的例外由此上浮为 sensitive */
  isReadOnly: boolean;
  params: unknown;
  workspace: string;
  /** 当前会话上下文是否已污染 (Session.isContaminated) */
  contaminated: boolean;
  /** 工作空间是否未被信任 (不信任项目的 AGENTS.md/.ki/skills 读取计入污染) */
  untrustedWorkspace?: boolean;
}

export interface SecurityAssessment {
  access: ToolAccess;
  reasons: SensitiveReason[];
  /** 执行成功后应登记的污染来源 (工具结果自带的 contextSources 另算) */
  taint: ContextSource[];
}

function paramString(params: unknown, key: string): string | undefined {
  const p = (params ?? {}) as Record<string, unknown>;
  return typeof p[key] === "string" ? (p[key] as string) : undefined;
}

export function assessToolCall(input: SecurityAssessmentInput): SecurityAssessment {
  const reasons: SensitiveReason[] = [];
  const taint: ContextSource[] = [];
  const addReason = (r: SensitiveReason): void => {
    if (!reasons.includes(r)) reasons.push(r);
  };

  const name = input.toolName;
  const mcp = name.startsWith("mcp__");

  // ---- 读类路径: 秘密 → 敏感; 出界 → 静默 read + 污染; 未信任项目文档 → 污染 ----
  if (READ_PATH_TOOLS.has(name)) {
    const raw = paramString(input.params, "path");
    if (raw !== undefined) {
      const abs = resolveToolPath(raw, input.workspace);
      if (isSecretPath(abs)) {
        addReason("secret");
      } else if (!isInsideWorkspace(abs, input.workspace)) {
        taint.push({ kind: "file", label: `工作区外文件: ${toSlashes(abs)}` });
      } else if (input.untrustedWorkspace && isUntrustedProjectDoc(abs, input.workspace)) {
        const rel = toSlashes(path.relative(path.resolve(input.workspace), abs));
        taint.push({ kind: "file", label: `未信任项目文档: ${rel}` });
      }
    }
  }

  // ---- 写类路径: 秘密/出界 → 敏感 ----
  if (WRITE_PATH_TOOLS.has(name)) {
    const raw = paramString(input.params, "path");
    if (raw !== undefined) {
      const abs = resolveToolPath(raw, input.workspace);
      if (isSecretPath(abs)) addReason("secret");
      if (!isInsideWorkspace(abs, input.workspace)) addReason("outside");
    }
  }

  // ---- bash: 命令串路径风险 (白名单纯读命令也适用) ----
  if (name === "bash") {
    const cmd = paramString(input.params, "command") ?? "";
    const risk = bashPathRisk(cmd, input.workspace);
    if (risk.secret) addReason("secret");
    if (risk.outside) addReason("outside");
  }

  // ---- General 模式 (Library): 按显式登记的能力分类; 未登记的同前缀工具 → sensitive ----
  const looksGeneral = GENERAL_PREFIXES.some((pre) => name.startsWith(pre));
  if (looksGeneral && !GENERAL_READ_TOOLS.has(name) && !GENERAL_WRITE_TOOLS.has(name)) {
    addReason("outside");
  }

  // ---- 上下文污染: 仅写类命中 (读类保持静默; 弹窗携带来源提示) ----
  const writeClass = GENERAL_WRITE_TOOLS.has(name) || name === "subagent" || (!GENERAL_READ_TOOLS.has(name) && !input.isReadOnly);
  if (writeClass && input.contaminated) addReason("contaminated");

  let access: ToolAccess;
  if (reasons.length > 0) access = "sensitive";
  else if (input.isReadOnly) access = "read";
  else access = "write";

  return { access, reasons, taint };
}

/** MCP 工具结果/调用统一视为外部内容 (污染来源) */
export function mcpSource(serverLabel: string): ContextSource {
  return { kind: "mcp", label: serverLabel };
}
