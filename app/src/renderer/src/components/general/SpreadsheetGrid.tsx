import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  DataEditor,
  GridCellKind,
  type EditableGridCell,
  type GridCell,
  type GridColumn,
  type GridSelection,
  type Item,
  type Rectangle,
} from "@glideapps/glide-data-grid";
import "@glideapps/glide-data-grid/dist/index.css";
import type { SpreadsheetCell, SpreadsheetRange } from "@ki/shared";
import { formatRange, indexToColumn } from "./grid-coords.js";

/**
 * 虚拟化表格网格 (Glide Data Grid):
 * - Canvas 渲染, 只按可见区域向 Core 请求 range (不把整张表放进 React 状态);
 * - 坐标 0-based, A1 转换统一走 grid-coords;
 * - 公式单元格显示缓存结果 (无缓存时 Core 返回"公式待重算"), 本网格不计算公式。
 */

export interface SpreadsheetGridProps {
  fileId: string;
  revision: number;
  sheetId: string;
  sheetName: string;
  rowCount: number;
  columnCount: number;
  readOnly?: boolean;
  /** 按可见区域请求数据 (由父组件调用 RPC) */
  fetchRange: (range: string) => Promise<SpreadsheetRange>;
  /** 单元格编辑提交 (0-based) */
  onCommit: (row: number, col: number, value: string | number) => void;
  /** 选区变化 (A1 区域; 无选区传 null) */
  onSelectionChange: (range: string | null) => void;
}

const VISIBLE_MARGIN = 8;

function cellKey(row: number, col: number): string {
  return `${row}:${col}`;
}

export function SpreadsheetGrid(props: SpreadsheetGridProps) {
  const { fileId, revision, sheetId, rowCount, columnCount, readOnly, fetchRange } = props;
  const [, redraw] = useReducer((x: number) => x + 1, 0);
  const cacheRef = useRef(new Map<string, SpreadsheetCell>());
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 800, height: 480 });
  const loadingRef = useRef<string | null>(null);
  const timerRef = useRef<number | null>(null);
  const wantedRef = useRef<Rectangle | null>(null);

  // 切换文件/版本/工作表: 清空缓存
  useEffect(() => {
    cacheRef.current.clear();
    redraw();
  }, [fileId, revision, sheetId]);

  // 容器尺寸 (Canvas 网格需要显式宽高)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ width: el.clientWidth, height: el.clientHeight });
    });
    ro.observe(el);
    setSize({ width: el.clientWidth, height: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const load = useCallback(
    async (range: Rectangle) => {
      const rowStart = Math.max(0, range.y - VISIBLE_MARGIN);
      const rowEnd = range.y + range.height + VISIBLE_MARGIN;
      const colStart = Math.max(0, range.x - 2);
      const colEnd = range.x + range.width + 2;
      if (rowEnd <= rowStart || colEnd <= colStart) return;
      const a1 = formatRange({ row: rowStart, col: colStart }, { row: rowEnd - 1, col: colEnd - 1 });
      if (loadingRef.current === a1) return;
      loadingRef.current = a1;
      try {
        const data = await fetchRange(a1);
        const cache = cacheRef.current;
        data.cells.forEach((row, r) => {
          row.forEach((cell, c) => {
            cache.set(cellKey(rowStart + r, colStart + c), cell);
          });
        });
        redraw();
      } catch {
        /* 单次区域加载失败不破坏网格; 滚动会重试 */
      } finally {
        loadingRef.current = null;
      }
    },
    [fetchRange],
  );

  const onVisibleRegionChanged = useCallback(
    (range: Rectangle) => {
      wantedRef.current = range;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        if (wantedRef.current) void load(wantedRef.current);
      }, 80);
    },
    [load],
  );

  const columns = useMemo<GridColumn[]>(() => {
    const count = Math.min(Math.max(columnCount, 12) + 4, 300);
    return Array.from({ length: count }, (_, i) => ({
      id: indexToColumn(i),
      title: indexToColumn(i),
      width: 110,
    }));
  }, [columnCount]);

  const rows = Math.min(Math.max(rowCount, 30) + 20, 100_000);

  const getCellContent = useCallback(
    ([col, row]: Item): GridCell => {
      const cell = cacheRef.current.get(cellKey(row, col));
      if (!cell) {
        return { kind: GridCellKind.Loading, allowOverlay: false };
      }
      const display = cell.display ?? (cell.value === null || cell.value === undefined ? "" : String(cell.value));
      return {
        kind: GridCellKind.Text,
        data: display,
        displayData: display === "" ? "" : display,
        allowOverlay: !readOnly,
        readonly: readOnly,
      };
    },
    [readOnly],
  );

  const onCellEdited = useCallback(
    ([col, row]: Item, newValue: EditableGridCell) => {
      if (readOnly) return;
      if (newValue.kind !== GridCellKind.Text) return;
      const raw = newValue.data;
      const trimmed = raw.trim();
      const numeric = trimmed !== "" && /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : raw;
      props.onCommit(row, col, numeric);
      // 乐观更新本地缓存
      cacheRef.current.set(cellKey(row, col), {
        value: numeric,
        display: String(numeric),
      });
      redraw();
    },
    [props, readOnly],
  );

  const onGridSelectionChange = useCallback(
    (selection: GridSelection) => {
      const range = selection.current?.range;
      if (!range) {
        props.onSelectionChange(null);
        return;
      }
      props.onSelectionChange(
        formatRange(
          { row: range.y, col: range.x },
          { row: range.y + range.height - 1, col: range.x + range.width - 1 },
        ),
      );
    },
    [props],
  );

  return (
    <div className="grid-host" ref={containerRef}>
      <DataEditor
        width={size.width}
        height={size.height}
        columns={columns}
        rows={rows}
        rowMarkers="number"
        getCellContent={getCellContent}
        onVisibleRegionChanged={onVisibleRegionChanged}
        onCellEdited={onCellEdited}
        onGridSelectionChange={onGridSelectionChange}
        getCellsForSelection
        smoothScrollX
        smoothScrollY
        keybindings={{ search: false }}
        rangeSelect="multi-rect"
        columnSelect="multi"
        rowSelect="multi"
      />
      {readOnly && <div className="grid-readonly-badge">只读</div>}
    </div>
  );
}
