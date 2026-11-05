import type {
  GeneralPromptContext,
  GeneralSessionSnapshot,
  GeneralWorkspaceState,
  LibraryFile,
  SelectionContext,
} from "@ki/shared";
import { LibraryService } from "../library/service.js";
import { DocumentService } from "../documents/service.js";
import { SpreadsheetService } from "../spreadsheets/service.js";
import type { Session } from "../session/session.js";

/**
 * General 运行时: 文件库 + 文档/表格服务 + 当前工作区绑定。
 *
 * 职责边界:
 * - 会话状态 (openedFiles/activeFile/布局) 由 Session 持久化, 单一权威 entry;
 * - 本轮 prompt 的上下文快照在 turn 开始时冻结 (buildPromptContext), 之后切换 Tab 不影响;
 * - 已删除/不可读的文件从恢复列表中剔除并上报 (missingFileIds), 不阻塞会话恢复。
 */

const MAX_OPEN_FILES = 20;
const DEFAULT_SPLIT = 0.6;
const MIN_SPLIT = 0.25;
const MAX_SPLIT = 0.85;
const MAX_SELECTION_CHARS = 4000;
const MAX_SELECTION_CELLS = 200;

export interface GeneralRuntimeOptions {
  libraryRoot?: string;
  maxFileBytes?: number;
  log?: (line: string) => void;
}

export interface GeneralDefaults {
  activeFileId: string | null;
  sheetId?: string | null;
  sheetName?: string | null;
}

export interface PromptContextResult {
  context: GeneralPromptContext;
  notes: string[];
}

function emptyState(): GeneralWorkspaceState {
  return { openedFileIds: [], activeFileId: null, splitRatio: DEFAULT_SPLIT, chatCollapsed: false, updatedAt: Date.now() };
}

function clampSplit(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : DEFAULT_SPLIT;
  return Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, Number(n.toFixed(3))));
}

export class GeneralRuntime {
  readonly library: LibraryService;
  readonly documents: DocumentService;
  readonly spreadsheets: SpreadsheetService;
  private state: GeneralWorkspaceState = emptyState();
  private session: Session | null = null;
  private notes: string[] = [];

  constructor(opts: GeneralRuntimeOptions = {}) {
    this.library = new LibraryService({
      ...(opts.libraryRoot ? { root: opts.libraryRoot } : {}),
      ...(opts.maxFileBytes ? { maxFileBytes: opts.maxFileBytes } : {}),
      log: opts.log ?? ((line) => process.stderr.write(line + "\n")),
    });
    this.documents = new DocumentService(this.library);
    this.spreadsheets = new SpreadsheetService(this.library);
  }

  /**
   * 绑定会话并载入持久化状态 (resume / new_session / 懒创建后调用)。
   * - 会话里有 general_workspace_state → 恢复它 (已删除文件剔除);
   * - 新会话 (无状态): reset=true 时清空, 否则保留内存中的 Tab 并写入该会话
   *   (避免用户在首个 prompt 前已打开文件被懒创建会话冲刷)。
   */
  attach(session: Session | null, opts: { reset?: boolean } = {}): GeneralSessionSnapshot {
    this.session = session;
    const saved = session?.getGeneralState() ?? null;
    this.notes = [];
    const missing: string[] = [];
    if (!saved) {
      if (opts.reset || session === null) {
        this.state = emptyState();
        return { state: null, missingFileIds: [] };
      }
      this.#persist();
      return { state: this.getState(), missingFileIds: [] };
    }
    const opened = this.#validIds(saved.openedFileIds, missing);
    const active = saved.activeFileId && opened.includes(saved.activeFileId) ? saved.activeFileId : (opened[0] ?? null);
    const sheets: GeneralWorkspaceState["sheetByFile"] = {};
    for (const [id, sheet] of Object.entries(saved.sheetByFile ?? {})) {
      if (opened.includes(id)) sheets[id] = sheet;
    }
    this.state = {
      openedFileIds: opened,
      activeFileId: active,
      splitRatio: clampSplit(saved.splitRatio),
      chatCollapsed: saved.chatCollapsed === true,
      ...(Object.keys(sheets).length > 0 ? { sheetByFile: sheets } : {}),
      updatedAt: Date.now(),
    };
    if (missing.length > 0) {
      this.notes.push(`恢复工作区时跳过了 ${missing.length} 个已不存在的文件`);
    }
    this.#persist();
    return { state: this.getState(), missingFileIds: missing };
  }

  getState(): GeneralWorkspaceState {
    return structuredClone(this.state);
  }

  getDefaults(): GeneralDefaults {
    const activeFileId = this.state.activeFileId;
    const sheet = activeFileId ? this.state.sheetByFile?.[activeFileId] : undefined;
    return {
      activeFileId,
      ...(sheet ? { sheetId: sheet.sheetId, sheetName: sheet.sheetName } : {}),
    };
  }

  /** 已打开文件列表 (校验存在性; 不存在的从状态里剔除) */
  setOpenFiles(fileIds: unknown): { state: GeneralWorkspaceState; missing: string[] } {
    if (!Array.isArray(fileIds)) throw new Error("fileIds 必须是数组");
    const missing: string[] = [];
    const opened = this.#validIds(
      fileIds.filter((id): id is string => typeof id === "string"),
      missing,
    );
    const active = this.state.activeFileId && opened.includes(this.state.activeFileId) ? this.state.activeFileId : (opened[0] ?? null);
    this.state = { ...this.state, openedFileIds: opened, activeFileId: active, updatedAt: Date.now() };
    this.#persist();
    return { state: this.getState(), missing };
  }

  setActiveFile(fileId: string | null, sheet?: { sheetId?: string | null; sheetName?: string | null }): GeneralWorkspaceState {
    if (fileId === null) {
      this.state = { ...this.state, activeFileId: null, updatedAt: Date.now() };
      this.#persist();
      return this.getState();
    }
    const file = this.library.getFile(fileId); // 不存在/已删除 → 抛错 (RPC 层转成失败响应)
    const opened = this.state.openedFileIds.includes(file.id)
      ? this.state.openedFileIds
      : [...this.state.openedFileIds, file.id].slice(0, MAX_OPEN_FILES);
    const sheetByFile = { ...(this.state.sheetByFile ?? {}) };
    if (sheet?.sheetId || sheet?.sheetName) {
      sheetByFile[file.id] = { sheetId: sheet.sheetId ?? "", sheetName: sheet.sheetName ?? "" };
    }
    this.state = { ...this.state, openedFileIds: opened, activeFileId: file.id, sheetByFile, updatedAt: Date.now() };
    this.#persist();
    return this.getState();
  }

  setLayout(patch: { splitRatio?: unknown; chatCollapsed?: unknown }): GeneralWorkspaceState {
    this.state = {
      ...this.state,
      ...(patch.splitRatio !== undefined ? { splitRatio: clampSplit(patch.splitRatio) } : {}),
      ...(patch.chatCollapsed !== undefined ? { chatCollapsed: patch.chatCollapsed === true } : {}),
      updatedAt: Date.now(),
    };
    this.#persist();
    return this.getState();
  }

  listFiles(includeDeleted = false): LibraryFile[] {
    return includeDeleted ? [...this.library.listFiles(), ...this.library.listTrash()] : this.library.listFiles();
  }

  /**
   * 冻结本轮 prompt 上下文 (发送后切换 Tab 不影响本 turn)。
   * Renderer 提供的 fileId/revision 会重新校验; 过期选区被丢弃并给出提示。
   */
  buildPromptContext(requested: GeneralPromptContext | undefined): PromptContextResult {
    const notes: string[] = [...this.notes];
    const requestedOpened = requested?.openedFileIds ?? this.state.openedFileIds;
    const openedIds = this.#validIds(
      Array.isArray(requestedOpened) ? requestedOpened.filter((id): id is string => typeof id === "string") : [],
      notes,
    );
    const requestedActive = requested?.activeFileId ?? this.state.activeFileId;
    let active: LibraryFile | null = null;
    if (requestedActive) {
      try {
        active = this.library.getFile(requestedActive);
      } catch {
        notes.push("提交时指定的当前文件已不存在, 本轮未绑定当前文件");
      }
    }
    const openedFiles: GeneralPromptContext["openedFiles"] = [];
    const ids = [...new Set([...(active ? [active.id] : []), ...openedIds])].slice(0, MAX_OPEN_FILES);
    for (const id of ids) {
      try {
        const f = this.library.getFile(id);
        openedFiles.push({ id: f.id, name: f.name, kind: f.kind, revision: f.revision });
      } catch {
        /* 已剔除 */
      }
    }
    let sheetId = requested?.activeSheetId ?? null;
    let sheetName = requested?.activeSheetName ?? null;
    if (active && sheetId === null && sheetName === null) {
      const saved = this.state.sheetByFile?.[active.id];
      if (saved) {
        sheetId = saved.sheetId || null;
        sheetName = saved.sheetName || null;
      }
    }
    let selection: SelectionContext | null | undefined = requested?.selectionContext ?? null;
    if (selection) {
      if (!active || selection.fileId !== active.id) {
        notes.push("选区上下文与当前文件不一致, 已忽略该选区");
        selection = null;
      } else if (selection.revision !== active.revision) {
        notes.push(
          `选区对应的文件版本已过期 (revision ${selection.revision} → ${active.revision}), 已忽略该选区; 需要时请重新选择`,
        );
        selection = null;
      } else {
        selection = sanitizeSelection(selection);
      }
    }
    const context: GeneralPromptContext = {
      activeFileId: active?.id ?? null,
      ...(active ? { activeFileName: active.name, activeFileKind: active.kind, activeFileRevision: active.revision } : {}),
      openedFileIds: ids,
      openedFiles,
      ...(sheetId || sheetName ? { activeSheetId: sheetId, activeSheetName: sheetName } : {}),
      ...(selection ? { selectionContext: selection } : {}),
    };
    return { context, notes };
  }

  #validIds(ids: string[], missing: string[]): string[] {
    const out: string[] = [];
    for (const id of ids) {
      if (typeof id !== "string" || out.includes(id)) continue;
      try {
        const file = this.library.getFile(id);
        out.push(file.id);
      } catch {
        missing.push(String(id));
      }
      if (out.length >= MAX_OPEN_FILES) break;
    }
    return out;
  }

  #persist(): void {
    try {
      this.session?.setGeneralState(this.state);
    } catch (err) {
      process.stderr.write(`general: 保存工作区状态失败: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
}

function sanitizeSelection(selection: SelectionContext): SelectionContext {
  if (selection.type === "spreadsheet_range") {
    const values = selection.values?.slice(0, 20).map((row) => row.slice(0, 10));
    const formulas = selection.formulas?.slice(0, 20).map((row) => row.slice(0, 10));
    const cells = (values?.length ?? 0) * (values?.[0]?.length ?? 0);
    return {
      ...selection,
      ...(cells > 0 && cells <= MAX_SELECTION_CELLS && values ? { values } : {}),
      ...(formulas ? { formulas } : {}),
    };
  }
  const text = selection.selectedText ?? "";
  return {
    ...selection,
    selectedText: text.length > MAX_SELECTION_CHARS ? `${text.slice(0, MAX_SELECTION_CHARS)}…` : text,
  };
}
