import { useCallback, useEffect, useState } from "react";
import type { SpreadsheetRange, WorkbookSummary } from "@ki/shared";
import type { KiApp, OpenFileTab } from "../../state.js";
import { Icon } from "../Icon.js";
import { SpreadsheetGrid } from "./SpreadsheetGrid.js";
import { formatCell } from "./grid-coords.js";

/**
 * 表格编辑区: 工作表切换 + 虚拟化网格 + 单元格直接编辑。
 *
 * - Core (ExcelJS) 解析/保存; Renderer 只按视口读取 range;
 * - 单元格编辑立即提交一个新 revision (乐观锁), 不做"未保存"缓冲;
 * - 公式只显示 (缓存结果或"公式待重算"), 本 UI 不计算公式; 单元格直接输入会覆盖公式为值。
 */

export function SpreadsheetEditor({ app, tab }: { app: KiApp; tab: OpenFileTab }) {
  const { file } = tab;
  const { requestAsync, setSelection: setAppSelection, setTabSheet, refreshTab } = app;
  const [summary, setSummary] = useState<WorkbookSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeSheetId, setActiveSheetId] = useState<string | null>(tab.activeSheetId ?? null);
  const [selection, setSelection] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // 载入工作簿摘要 (fileId/revision 变化 → 重新读取)
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void app
      .requestAsync<{ summary?: WorkbookSummary }>("spreadsheet_summary", { fileId: file.id, revision: file.revision })
      .then((data) => {
        if (cancelled) return;
        if (!data.summary) throw new Error("无法读取工作簿信息");
        setSummary(data.summary);
        const preferred =
          data.summary.sheets.find((s) => s.sheetId === tab.activeSheetId)?.sheetId ??
          data.summary.activeSheetId ??
          data.summary.sheets[0]?.sheetId ??
          null;
        setActiveSheetId(preferred);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [file.id, file.revision, requestAsync]);

  const sheet = summary?.sheets.find((s) => s.sheetId === activeSheetId) ?? summary?.sheets[0] ?? null;

  // 切换工作表 → 持久化到会话 (重启后恢复); 不伪造选区
  useEffect(() => {
    if (!sheet) return;
    if (tab.activeSheetId === sheet.sheetId && tab.activeSheetName === sheet.name) return;
    setTabSheet(file.id, sheet.sheetId, sheet.name);
    setAppSelection(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet?.sheetId]);

  const fetchRange = useCallback(
    async (range: string): Promise<SpreadsheetRange> => {
      if (!sheet) throw new Error("没有活动工作表");
      const data = await requestAsync<{ range: SpreadsheetRange }>("spreadsheet_range", {
        fileId: file.id,
        revision: file.revision,
        sheetId: sheet.sheetId,
        range,
      });
      if (!data.range) throw new Error("读取区域失败");
      return data.range;
    },
    [file.id, file.revision, sheet, requestAsync, setAppSelection],
  );

  const onCommit = useCallback(
    async (row: number, col: number, value: string | number) => {
      if (!sheet || !summary || summary.readOnly) return;
      const cell = formatCell({ row, col });
      setBusy(true);
      try {
        const data = await requestAsync<{ applied?: string[] }>("spreadsheet_edit", {
          fileId: file.id,
          expectedRevision: file.revision,
          sheetId: sheet.sheetId,
          operations: [{ op: "set_cell_value", cell, value }],
        });
        setNotice(`已保存 ${data.applied?.[0] ?? cell}`);
        await refreshTab(file.id);
      } catch (err) {
        setNotice(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
        await refreshTab(file.id);
      } finally {
        setBusy(false);
      }
    },
    [file.id, file.revision, sheet, summary, requestAsync, refreshTab],
  );

  const onSelectionChange = useCallback(
    async (range: string | null) => {
      setSelection(range);
      if (!sheet || !range) {
        setSelection(null);
        return;
      }
      // 选区摘要: 只带有限值/公式, 大区域只带范围定位
      try {
        const data = await requestAsync<{ range: SpreadsheetRange }>("spreadsheet_range", {
          fileId: file.id,
          revision: file.revision,
          sheetId: sheet.sheetId,
          range,
        });
        const cells = data.range?.cells ?? [];
        const cellCount = cells.reduce((n, r) => n + r.length, 0);
        const values = cellCount <= 50 ? cells.map((r) => r.map((c) => c.value)) : undefined;
        const formulas = cellCount <= 50 ? cells.map((r) => r.map((c) => c.formula ?? null)) : undefined;
        setAppSelection({
          type: "spreadsheet_range",
          fileId: file.id,
          revision: file.revision,
          sheetId: sheet.sheetId,
          sheetName: sheet.name,
          range,
          ...(values ? { values } : {}),
          ...(formulas ? { formulas } : {}),
        });
      } catch {
        setAppSelection({
          type: "spreadsheet_range",
          fileId: file.id,
          revision: file.revision,
          sheetId: sheet.sheetId,
          sheetName: sheet.name,
          range,
        });
      }
    },
    [file.id, file.revision, sheet, requestAsync, setAppSelection],
  );

  if (loading && !summary) return <div className="editor-state">正在读取表格…</div>;
  if (error && !summary) {
    return (
      <div className="editor-state error">
        <Icon name="alert" size={16} /> {error}
      </div>
    );
  }
  if (!summary || !sheet) return <div className="editor-state">工作簿没有工作表</div>;

  return (
    <div className="spreadsheet-editor">
      <div className="sheet-tabs">
        {summary.sheets.map((s) => (
          <button
            key={s.sheetId}
            type="button"
            className={`sheet-tab${s.sheetId === sheet.sheetId ? " active" : ""}`}
            onClick={() => setActiveSheetId(s.sheetId)}
            title={`${s.name} · ${s.rowCount}行×${s.columnCount}列${s.state !== "visible" ? ` (${s.state})` : ""}`}
          >
            {s.name}
          </button>
        ))}
        <span className="sheet-tabs-spacer" />
        <span className="sheet-meta">
          {sheet.rowCount} 行 × {sheet.columnCount} 列
          {summary.kind === "csv" ? " · CSV" : ""}
        </span>
      </div>

      {summary.readOnly && (
        <div className="editor-inline-note warn">
          检测到未验证的高级结构 ({summary.unsupportedFeatures?.join("、")}), 该工作簿首期只读。
        </div>
      )}
      {summary.warnings.length > 0 && !summary.readOnly && (
        <div className="editor-inline-note">{summary.warnings.join("；")}</div>
      )}
      {(notice || busy) && <div className="editor-inline-note">{busy ? "正在保存…" : notice}</div>}

      <div className="sheet-selection-bar">
        <span className="sheet-selection-range">{selection ?? "未选择"}</span>
        <span className="sheet-selection-hint">
          单击/拖动选择单元格 · 直接输入会写入新版本 · 公式单元格显示缓存值（无缓存显示“公式待重算”，不自动计算）
        </span>
      </div>

      <SpreadsheetGrid
        fileId={file.id}
        revision={file.revision}
        sheetId={sheet.sheetId}
        sheetName={sheet.name}
        rowCount={sheet.rowCount}
        columnCount={sheet.columnCount}
        readOnly={summary.readOnly}
        fetchRange={fetchRange}
        onCommit={(row, col, value) => void onCommit(row, col, value)}
        onSelectionChange={(range) => void onSelectionChange(range)}
      />
    </div>
  );
}
