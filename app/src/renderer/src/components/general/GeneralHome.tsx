import { useMemo, useState } from "react";
import type { LibraryFile, LibraryFileKind } from "@ki/shared";
import type { KiApp } from "../../state.js";
import { activeProviderOf } from "../../state.js";
import { GeneralTopBar } from "./GeneralTopBar.js";
import { SettingsPage } from "../SettingsPage.js";
import { Icon } from "../Icon.js";
import { closePopover } from "../../utils.js";

/**
 * 文件库首页: 搜索 / 导入 / 新建 / 最近访问 / 收藏 / 类型筛选 / 回收站。
 * 不显示 workspace、目录树或绝对路径。
 */

const KIND_LABEL: Record<LibraryFileKind, string> = {
  document: "文档",
  spreadsheet: "表格",
  pdf: "PDF",
  text: "文本",
  other: "其他",
};

function fmtTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const pad = (n: number): string => String(n).padStart(2, "0");
  if (sameDay) return `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const yesterday = new Date(now.getTime() - 86_400_000);
  if (d.toDateString() === yesterday.toDateString()) return "昨天";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function kindBadge(file: LibraryFile): string {
  return file.extension.replace(/^\./, "").toUpperCase() || "FILE";
}

/** 单行文件: 打开 / 重命名 / 收藏 / 导出 / 回收站 */
function FileRow({ app, file, onOpened }: { app: KiApp; file: LibraryFile; onOpened: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(file.name);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const open = () => {
    void app.openFile(file.id).then(onOpened);
  };

  return (
    <div className="file-row">
      <button type="button" className="file-row-main" onClick={open} title={`打开 ${file.name}`}>
        <span className="file-kind-badge small">{kindBadge(file)}</span>
        <span className="file-row-text">
          <span className="file-row-name">
            {file.pinned && <span className="file-pin" title="收藏">★</span>}
            {renaming ? (
              <input
                className="file-rename-input"
                value={name}
                autoFocus
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    void app.renameFile(file.id, name);
                    setRenaming(false);
                  }
                  if (e.key === "Escape") {
                    setName(file.name);
                    setRenaming(false);
                  }
                }}
              />
            ) : (
              file.name
            )}
          </span>
          <span className="file-row-meta">
            {KIND_LABEL[file.kind]} · {Math.max(1, Math.round(file.size / 1024))} KB · {fmtTime(file.lastOpenedAt || file.modifiedAt)}
          </span>
        </span>
      </button>
      {renaming ? (
        <span className="file-row-actions">
          <button
            type="button"
            className="btn ghost small"
            onClick={() => {
              void app.renameFile(file.id, name);
              setRenaming(false);
            }}
          >
            保存
          </button>
          <button
            type="button"
            className="btn ghost small"
            onClick={() => {
              setName(file.name);
              setRenaming(false);
            }}
          >
            取消
          </button>
        </span>
      ) : (
        <details className="file-row-menu chip-menu" data-popover>
          <summary className="icon-btn" aria-label="文件操作">
            <Icon name="more" size={15} />
          </summary>
          <div className="menu-pop down">
            <button type="button" className="menu-item" onClick={(e) => { closePopover(e.currentTarget); open(); }}>
              <Icon name="file" size={14} /> 打开
            </button>
            <button type="button" className="menu-item" onClick={(e) => { closePopover(e.currentTarget); setRenaming(true); }}>
              <Icon name="terminal" size={14} /> 重命名
            </button>
            <button
              type="button"
              className="menu-item"
              onClick={(e) => {
                closePopover(e.currentTarget);
                void app.togglePinned(file.id);
              }}
            >
              <Icon name="check" size={14} /> {file.pinned ? "取消收藏" : "收藏"}
            </button>
            <button
              type="button"
              className="menu-item"
              onClick={(e) => {
                closePopover(e.currentTarget);
                void app.exportFile(file.id);
              }}
            >
              <Icon name="folder" size={14} /> 导出…
            </button>
            <div className="menu-sep" />
            {confirmDelete ? (
              <button
                type="button"
                className="menu-item danger"
                onClick={(e) => {
                  closePopover(e.currentTarget);
                  setConfirmDelete(false);
                  void app.deleteFile(file.id);
                }}
              >
                <Icon name="trash" size={14} /> 确认移入回收站
              </button>
            ) : (
              <button type="button" className="menu-item" onClick={() => setConfirmDelete(true)}>
                <Icon name="trash" size={14} /> 移入回收站
              </button>
            )}
          </div>
        </details>
      )}
    </div>
  );
}

type NewKind = "docx" | "xlsx" | "md" | "txt" | "csv";

const NEW_KINDS: { value: NewKind; label: string; ext: string; hint: string }[] = [
  { value: "docx", label: "Word 文档", ext: ".docx", hint: "docx" },
  { value: "xlsx", label: "Excel 表格", ext: ".xlsx", hint: "xlsx" },
  { value: "md", label: "Markdown", ext: ".md", hint: "md" },
  { value: "txt", label: "文本文档", ext: ".txt", hint: "txt" },
  { value: "csv", label: "CSV 表格", ext: ".csv", hint: "csv" },
];

export function GeneralHome({ app, onOpened }: { app: KiApp; onOpened: () => void }) {
  const { state } = app;
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<LibraryFileKind | "all">("all");
  const [showTrash, setShowTrash] = useState(false);
  const [creating, setCreating] = useState<NewKind | null>(null);
  const [newName, setNewName] = useState("");
  const [onlyPinned, setOnlyPinned] = useState(false);

  const files = useMemo(() => {
    const q = query.trim().toLowerCase();
    return state.files
      .filter((f) => (kind === "all" ? true : f.kind === kind))
      .filter((f) => (onlyPinned ? f.pinned === true : true))
      .filter((f) => (q ? f.name.toLowerCase().includes(q) : true));
  }, [state.files, query, kind, onlyPinned]);

  const pinned = files.filter((f) => f.pinned);
  const recent = files.filter((f) => !f.pinned);

  const submitCreate = () => {
    if (!creating) return;
    const conf = NEW_KINDS.find((k) => k.value === creating)!;
    const raw = newName.trim() || `未命名${conf.label}`;
    const name = /\.[a-z0-9]{1,8}$/i.test(raw) ? raw : `${raw}${conf.ext}`;
    void app.createFile(name).then((file) => {
      if (file) {
        setCreating(null);
        setNewName("");
        onOpened();
      }
    });
  };

  const content = state.showSettings ? (
    <div className="general-main">
      <SettingsPage app={app} />
    </div>
  ) : (
    <div className="general-main">
      <div className="general-hero">
        <div>
          <h1 className="general-title">我的文件</h1>
          <p className="general-sub">
            导入或新建文件，选中文件右侧可与 KI 并排处理。导入会复制进 KI 文件库，原文件不受影响。
          </p>
        </div>
        {!(activeProviderOf(state.settings)?.apiKey ?? state.settings.apiKey) && (
          <div className="general-key-warning">
            未配置模型 API key：可以管理文件，但 AI 对话不可用。
            <button type="button" className="link-btn" onClick={() => app.toggleSettings(true)}>
              去设置
            </button>
          </div>
        )}
      </div>

      <div className="library-toolbar">
        <div className="library-search">
          <Icon name="search" size={15} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索文件名…"
            aria-label="搜索文件"
          />
          {query && (
            <button type="button" className="icon-btn" onClick={() => setQuery("")} aria-label="清除搜索">
              <Icon name="x" size={13} />
            </button>
          )}
        </div>
        <select
          className="select"
          value={kind}
          onChange={(e) => setKind(e.target.value as LibraryFileKind | "all")}
          aria-label="按类型筛选"
        >
          <option value="all">全部类型</option>
          <option value="document">文档</option>
          <option value="spreadsheet">表格</option>
          <option value="pdf">PDF</option>
          <option value="text">文本</option>
          <option value="other">其他</option>
        </select>
        <button
          type="button"
          className={`btn ghost${onlyPinned ? " active" : ""}`}
          onClick={() => setOnlyPinned((v) => !v)}
          title="只看收藏"
        >
          ★ 收藏
        </button>
        <span className="library-toolbar-spacer" />
        <button type="button" className="btn ghost" onClick={() => void app.importFiles().then(onOpened)}>
          <Icon name="plus" size={14} /> 导入文件
        </button>
        <button type="button" className="btn primary" onClick={() => setCreating("docx")}>
          <Icon name="plus" size={14} /> 新建文件
        </button>
      </div>

      {state.missingFileIds.length > 0 && (
        <div className="editor-inline-note warn">
          恢复上次工作区时跳过了 {state.missingFileIds.length} 个已不存在的文件。
        </div>
      )}

      {state.filesLoading && state.files.length === 0 && <div className="library-empty">正在读取文件库…</div>}

      {!state.filesLoading && files.length === 0 && (
        <div className="library-empty">
          <div className="library-empty-icon">
            <Icon name="file" size={26} />
          </div>
          <div className="library-empty-title">{query || kind !== "all" || onlyPinned ? "没有匹配的文件" : "文件库是空的"}</div>
          <p>导入已有文件，或新建一个 Word / Excel / Markdown 文件开始。</p>
          <div className="library-empty-actions">
            <button type="button" className="btn ghost" onClick={() => void app.importFiles().then(onOpened)}>
              导入文件
            </button>
            <button type="button" className="btn primary" onClick={() => setCreating("docx")}>
              新建文件
            </button>
          </div>
        </div>
      )}

      {pinned.length > 0 && (
        <section className="library-section">
          <h2 className="library-section-title">收藏</h2>
          <div className="file-list">
            {pinned.map((f) => (
              <FileRow key={f.id} app={app} file={f} onOpened={onOpened} />
            ))}
          </div>
        </section>
      )}

      {recent.length > 0 && (
        <section className="library-section">
          <h2 className="library-section-title">最近访问</h2>
          <div className="file-list">
            {recent.map((f) => (
              <FileRow key={f.id} app={app} file={f} onOpened={onOpened} />
            ))}
          </div>
        </section>
      )}

      {state.trashFiles.length > 0 && (
        <section className="library-section">
          <button type="button" className="library-trash-toggle" onClick={() => setShowTrash((v) => !v)}>
            <Icon name={showTrash ? "chevronDown" : "chevronRight"} size={13} /> 回收站 ({state.trashFiles.length})
          </button>
          {showTrash && (
            <div className="file-list">
              {state.trashFiles.map((f) => (
                <div className="file-row" key={f.id}>
                  <span className="file-row-main disabled">
                    <span className="file-kind-badge small">{kindBadge(f)}</span>
                    <span className="file-row-text">
                      <span className="file-row-name">{f.name}</span>
                      <span className="file-row-meta">已删除 · {fmtTime(f.deletedAt ?? 0)}</span>
                    </span>
                  </span>
                  <button type="button" className="btn ghost small" onClick={() => void app.restoreFile(f.id)}>
                    恢复
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );

  return (
    <div className="general-shell">
      <GeneralTopBar app={app} />
      {content}

      {creating && (
        <div className="dialog-backdrop" onClick={() => setCreating(null)}>
          <div className="dialog general-new-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="dialog-head">
              <div className="dialog-title">新建文件</div>
              <button type="button" className="icon-btn" onClick={() => setCreating(null)} aria-label="关闭">
                <Icon name="x" size={15} />
              </button>
            </div>
            <div className="new-file-kinds">
              {NEW_KINDS.map((k) => (
                <button
                  key={k.value}
                  type="button"
                  className={`new-file-kind${creating === k.value ? " active" : ""}`}
                  onClick={() => setCreating(k.value)}
                >
                  <span className="file-kind-badge small">{k.hint}</span>
                  {k.label}
                </button>
              ))}
            </div>
            <label className="field">
              <span className="field-label">文件名</span>
              <input
                className="input"
                value={newName}
                autoFocus
                placeholder={`未命名${NEW_KINDS.find((k) => k.value === creating)?.label ?? ""}`}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submitCreate();
                }}
              />
            </label>
            <div className="dialog-actions">
              <button type="button" className="btn ghost" onClick={() => setCreating(null)}>
                取消
              </button>
              <button type="button" className="btn primary" onClick={submitCreate}>
                创建并打开
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
