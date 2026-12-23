import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { useTableCopyStore } from '../../stores/tableCopyStore';
import { useToastStore } from '../../stores/toastStore';
import {
  copyTableSelection,
  createDataOnlySelection,
  createFullSelection,
  getColumnLabel,
  getSelectionBounds,
  invertColSelection,
  invertRowSelection,
  resizeSelectionEdge,
  selectColRange,
  selectRectRange,
  selectRowRange,
  toggleColSelection,
  toggleRowSelection,
  type BoundaryEdge,
  type TableCopyFormat,
  type TableSelection,
} from '../../features/markdown/table-copy';

interface BoundsRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const FORMAT_OPTIONS: Array<{
  value: TableCopyFormat;
  label: string;
  hint: string;
}> = [
  {
    value: 'html',
    label: '富文本 HTML',
    hint: '自带浅色表格样式，可直接粘贴到飞书 / TAPD / Jira / Word 等 HTML 输入框',
  },
  {
    value: 'markdown',
    label: 'Markdown',
    hint: '复制为标准 GFM Markdown 表格源码',
  },
  {
    value: 'tsv',
    label: 'TSV 纯文本',
    hint: 'Tab 分隔，适合粘贴到 Excel / 电子表格或纯文本框',
  },
];

function findAxisIndexByCoord(
  elements: Array<HTMLElement | null>,
  coord: number,
  axis: 'x' | 'y',
): number {
  const valid = elements
    .map((el, index) => (el ? { index, rect: el.getBoundingClientRect() } : null))
    .filter((item): item is { index: number; rect: DOMRect } => item !== null);
  if (valid.length === 0) return 0;

  const first = valid[0];
  const last = valid[valid.length - 1];
  const firstStart = axis === 'y' ? first.rect.top : first.rect.left;
  const lastEnd = axis === 'y' ? last.rect.bottom : last.rect.right;

  if (coord <= firstStart) return first.index;
  if (coord >= lastEnd) return last.index;

  let nearestIndex = first.index;
  let nearestDistance = Infinity;
  for (const item of valid) {
    const start = axis === 'y' ? item.rect.top : item.rect.left;
    const end = axis === 'y' ? item.rect.bottom : item.rect.right;
    if (coord >= start && coord <= end) return item.index;
    const mid = (start + end) / 2;
    const dist = Math.abs(coord - mid);
    if (dist < nearestDistance) {
      nearestDistance = dist;
      nearestIndex = item.index;
    }
  }
  return nearestIndex;
}

export function TableCopyModal() {
  const open = useTableCopyStore((s) => s.open);
  const tableData = useTableCopyStore((s) => s.tableData);
  const onCopied = useTableCopyStore((s) => s.onCopied);
  const closeModal = useTableCopyStore((s) => s.closeModal);

  const [selection, setSelection] = useState<TableSelection>(() => ({
    rows: new Set(),
    cols: new Set(),
  }));
  const [format, setFormat] = useState<TableCopyFormat>('html');
  const [copying, setCopying] = useState(false);
  const [activeEdge, setActiveEdge] = useState<BoundaryEdge | null>(null);
  const [boundsRect, setBoundsRect] = useState<BoundsRect | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const masterCheckboxRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);
  const colHeaderRefs = useRef<Array<HTMLTableCellElement | null>>([]);
  const cellRefs = useRef<Map<string, HTMLTableCellElement>>(new Map());

  const rowAnchorRef = useRef<number | null>(null);
  const colAnchorRef = useRef<number | null>(null);
  const cellAnchorRef = useRef<{ r: number; c: number } | null>(null);
  const marqueeActiveRef = useRef(false);

  // 打开弹窗或目标表格变更时默认全选
  useEffect(() => {
    if (!open || !tableData) return;
    setSelection(createFullSelection(tableData.rowCount, tableData.colCount));
    setFormat('html');
    setCopying(false);
    setActiveEdge(null);
    rowAnchorRef.current = null;
    colAnchorRef.current = null;
    cellAnchorRef.current = null;
    marqueeActiveRef.current = false;
  }, [open, tableData]);

  const selectedRowCount = selection.rows.size;
  const selectedColCount = selection.cols.size;
  const canCopy = Boolean(tableData && selectedRowCount > 0 && selectedColCount > 0 && !copying);
  const isAllSelected = Boolean(
    tableData
      && selectedRowCount === tableData.rowCount
      && selectedColCount === tableData.colCount,
  );
  const isPartiallySelected =
    Boolean(tableData)
    && !isAllSelected
    && (selectedRowCount > 0 || selectedColCount > 0);
  const canSkipHeader = Boolean(tableData && tableData.hasHeaderRow && tableData.rowCount > 1);

  const bounds = useMemo(() => getSelectionBounds(selection), [selection]);

  useEffect(() => {
    if (masterCheckboxRef.current) {
      masterCheckboxRef.current.indeterminate = isPartiallySelected;
    }
  }, [isPartiallySelected]);

  const measureBoundsRect = useCallback(() => {
    if (!open || !bounds || !stageRef.current) {
      setBoundsRect(null);
      return;
    }
    const topLeft = cellRefs.current.get(`${bounds.minRow}:${bounds.minCol}`);
    const bottomRight = cellRefs.current.get(`${bounds.maxRow}:${bounds.maxCol}`);
    if (!topLeft || !bottomRight) {
      setBoundsRect(null);
      return;
    }
    const stageBox = stageRef.current.getBoundingClientRect();
    const tlBox = topLeft.getBoundingClientRect();
    const brBox = bottomRight.getBoundingClientRect();
    const width = brBox.right - tlBox.left;
    const height = brBox.bottom - tlBox.top;

    // jsdom 无布局时给出回退框，保证四边手柄始终可渲染与交互
    if (width <= 0 && height <= 0) {
      setBoundsRect({ left: 0, top: 0, width: 0, height: 0 });
      return;
    }
    setBoundsRect({
      left: tlBox.left - stageBox.left,
      top: tlBox.top - stageBox.top,
      width,
      height,
    });
  }, [open, bounds]);

  useLayoutEffect(() => {
    measureBoundsRect();
  }, [measureBoundsRect, tableData]);

  useEffect(() => {
    if (!open || !tableRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureBoundsRect());
    observer.observe(tableRef.current);
    return () => observer.disconnect();
  }, [open, measureBoundsRect]);

  const handleConfirm = useCallback(async () => {
    if (!tableData || !canCopy) return;
    setCopying(true);
    try {
      await copyTableSelection(tableData, selection, format);
      const formatLabel = FORMAT_OPTIONS.find((item) => item.value === format)?.label ?? format;
      useToastStore.getState().push(
        `已复制 ${selectedRowCount} 行 × ${selectedColCount} 列（${formatLabel}）`,
        'success',
      );
      onCopied?.();
      closeModal();
    } catch {
      useToastStore.getState().push('复制表格失败，请重试', 'error');
    } finally {
      setCopying(false);
    }
  }, [
    tableData,
    canCopy,
    selection,
    format,
    selectedRowCount,
    selectedColCount,
    onCopied,
    closeModal,
  ]);

  // 弹窗内快捷键：Ctrl/Cmd+A 全选，Enter 快速复制
  useEffect(() => {
    if (!open || !tableData) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelection(createFullSelection(tableData.rowCount, tableData.colCount));
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
        const active = document.activeElement;
        const isOtherControl =
          active instanceof HTMLElement
          && active.matches('button:not([data-primary]), input');
        if (!isOtherControl && canCopy) {
          e.preventDefault();
          void handleConfirm();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, tableData, canCopy, handleConfirm]);

  const handleToggleAll = () => {
    if (!tableData) return;
    if (isAllSelected) {
      setSelection({ rows: new Set(), cols: new Set() });
    } else {
      setSelection(createFullSelection(tableData.rowCount, tableData.colCount));
    }
  };

  const handleRowHeaderClick = (rowIndex: number, shiftKey: boolean) => {
    if (shiftKey && rowAnchorRef.current !== null) {
      setSelection((prev) => selectRowRange(prev, rowAnchorRef.current!, rowIndex));
    } else {
      rowAnchorRef.current = rowIndex;
      setSelection((prev) => toggleRowSelection(prev, rowIndex));
    }
  };

  const handleColHeaderClick = (colIndex: number, shiftKey: boolean) => {
    if (shiftKey && colAnchorRef.current !== null) {
      setSelection((prev) => selectColRange(prev, colAnchorRef.current!, colIndex));
    } else {
      colAnchorRef.current = colIndex;
      setSelection((prev) => toggleColSelection(prev, colIndex));
    }
  };

  const handleCellPointerDown = (
    e: React.PointerEvent<HTMLTableCellElement>,
    r: number,
    c: number,
  ) => {
    if ((e.button != null && e.button !== 0) || !tableData) return;
    e.preventDefault();

    if (e.shiftKey && cellAnchorRef.current) {
      const anchor = cellAnchorRef.current;
      setSelection(selectRectRange(anchor.r, anchor.c, r, c));
      return;
    }

    cellAnchorRef.current = { r, c };
    marqueeActiveRef.current = true;
    setSelection(selectRectRange(r, c, r, c));

    const anchor = { r, c };
    const onMove = (move: PointerEvent) => {
      if (!marqueeActiveRef.current) return;
      const hit = typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(move.clientX, move.clientY)?.closest<HTMLElement>('[data-row][data-col]')
        : null;
      if (hit) {
        const hr = Number(hit.dataset.row);
        const hc = Number(hit.dataset.col);
        if (!Number.isNaN(hr) && !Number.isNaN(hc)) {
          setSelection(selectRectRange(anchor.r, anchor.c, hr, hc));
          return;
        }
      }
      // 鼠标拖出表格边缘时按坐标映射到最近行列
      const rows = rowRefs.current;
      const cols = colHeaderRefs.current;
      const hasLayout = rows.some((el) => (el?.getBoundingClientRect().height ?? 0) > 0);
      if (!hasLayout) return;
      const tr = findAxisIndexByCoord(rows, move.clientY, 'y');
      const tc = findAxisIndexByCoord(cols, move.clientX, 'x');
      setSelection(selectRectRange(anchor.r, anchor.c, tr, tc));
    };

    const onUp = () => {
      marqueeActiveRef.current = false;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleCellPointerEnter = (r: number, c: number) => {
    if (!marqueeActiveRef.current || !cellAnchorRef.current) return;
    const anchor = cellAnchorRef.current;
    setSelection(selectRectRange(anchor.r, anchor.c, r, c));
  };

  const handleEdgePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    edge: BoundaryEdge,
  ) => {
    if ((e.button != null && e.button !== 0) || !tableData) return;
    e.preventDefault();
    e.stopPropagation();

    const baseSel: TableSelection = {
      rows: new Set(selection.rows),
      cols: new Set(selection.cols),
    };
    setActiveEdge(edge);

    const isVertical = edge === 'top' || edge === 'bottom';

    const onMove = (move: PointerEvent) => {
      const targetIndex = isVertical
        ? findAxisIndexByCoord(rowRefs.current, move.clientY, 'y')
        : findAxisIndexByCoord(colHeaderRefs.current, move.clientX, 'x');
      setSelection(
        resizeSelectionEdge(baseSel, edge, targetIndex, tableData.rowCount, tableData.colCount),
      );
    };

    const onUp = () => {
      setActiveEdge(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const activeFormatHint =
    FORMAT_OPTIONS.find((item) => item.value === format)?.hint ?? '';

  return (
    <Modal
      open={open && Boolean(tableData)}
      onClose={closeModal}
      labelledBy="table-copy-modal-title"
      cardClassName="table-copy-modal"
      locked={copying}
    >
      {tableData && (
        <div className={`table-copy-modal-inner ${activeEdge ? `is-edge-${activeEdge}` : ''}`}>
          <div className="table-copy-header">
            <div className="table-copy-title-group">
              <h3 id="table-copy-modal-title">复制表格</h3>
              <span className="table-copy-stats" data-testid="table-copy-stats">
                已选 {selectedRowCount} 行 × {selectedColCount} 列 / 共 {tableData.rowCount} 行 × {tableData.colCount} 列
              </span>
            </div>
            <button
              type="button"
              className="table-copy-close"
              onClick={closeModal}
              aria-label="关闭"
              disabled={copying}
            >
              <X size={16} strokeWidth={1.8} />
            </button>
          </div>

          <div className="table-copy-toolbar">
            <div className="table-copy-quick-actions">
              <button
                type="button"
                className="table-copy-tool-btn"
                onClick={() =>
                  setSelection(createFullSelection(tableData.rowCount, tableData.colCount))
                }
              >
                全选
              </button>
              <button
                type="button"
                className="table-copy-tool-btn"
                disabled={!canSkipHeader}
                onClick={() => setSelection(createDataOnlySelection(tableData))}
                title={canSkipHeader ? '取消表头行，仅复制数据行' : '当前表格无独立表头行'}
              >
                仅数据行
              </button>
              <button
                type="button"
                className="table-copy-tool-btn"
                onClick={() =>
                  setSelection((prev) => invertRowSelection(prev, tableData.rowCount))
                }
              >
                反选行
              </button>
              <button
                type="button"
                className="table-copy-tool-btn"
                onClick={() =>
                  setSelection((prev) => invertColSelection(prev, tableData.colCount))
                }
              >
                反选列
              </button>
              <button
                type="button"
                className="table-copy-tool-btn"
                onClick={() => {
                  setSelection(createFullSelection(tableData.rowCount, tableData.colCount));
                  setFormat('html');
                }}
              >
                重置
              </button>
            </div>
            <span className="table-copy-tip">
              勾选行/列、拖拽框选或 Shift+点击，拖动选区四边可调整复制边界
            </span>
          </div>

          <div className="table-copy-grid-scroll">
            <div className="table-copy-grid-stage" ref={stageRef}>
              <table className="table-copy-grid" ref={tableRef}>
                <thead>
                  <tr className="table-copy-col-bar">
                    <th className="table-copy-corner">
                      <label className="table-copy-check-wrap" title="全选 / 取消全选">
                        <input
                          ref={masterCheckboxRef}
                          type="checkbox"
                          checked={isAllSelected}
                          onChange={handleToggleAll}
                          aria-label="全选所有行列"
                        />
                      </label>
                    </th>
                    {Array.from({ length: tableData.colCount }, (_, colIndex) => {
                      const colSelected = selection.cols.has(colIndex);
                      const colLabel = getColumnLabel(colIndex);
                      return (
                        <th
                          key={colIndex}
                          ref={(el) => {
                            colHeaderRefs.current[colIndex] = el;
                          }}
                          className={`table-copy-col-header ${colSelected ? 'is-selected' : ''}`}
                          onClick={(e) => {
                            if ((e.target as HTMLElement).tagName === 'INPUT') return;
                            handleColHeaderClick(colIndex, e.shiftKey);
                          }}
                          title={`点击切换第 ${colLabel} 列（Shift+点击连选）`}
                        >
                          <label className="table-copy-axis-label">
                            <input
                              type="checkbox"
                              checked={colSelected}
                              onChange={(e) =>
                                handleColHeaderClick(
                                  colIndex,
                                  (e.nativeEvent as MouseEvent).shiftKey ?? false,
                                )
                              }
                              aria-label={`选择列 ${colLabel}`}
                            />
                            <span>{colLabel}</span>
                          </label>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {tableData.rows.map((row, rowIndex) => {
                    const rowSelected = selection.rows.has(rowIndex);
                    const isHeaderRow = tableData.hasHeaderRow && rowIndex === 0;
                    const rowLabel = isHeaderRow
                      ? '表头'
                      : String(tableData.hasHeaderRow ? rowIndex : rowIndex + 1);
                    return (
                      <tr
                        key={rowIndex}
                        ref={(el) => {
                          rowRefs.current[rowIndex] = el;
                        }}
                        className={`${isHeaderRow ? 'is-header-row' : ''} ${rowSelected ? 'is-row-selected' : ''}`}
                      >
                        <th
                          className={`table-copy-row-header ${rowSelected ? 'is-selected' : ''}`}
                          onClick={(e) => {
                            if ((e.target as HTMLElement).tagName === 'INPUT') return;
                            handleRowHeaderClick(rowIndex, e.shiftKey);
                          }}
                          title={`点击切换${isHeaderRow ? '表头行' : `第 ${rowLabel} 行`}（Shift+点击连选）`}
                        >
                          <label className="table-copy-axis-label">
                            <input
                              type="checkbox"
                              checked={rowSelected}
                              onChange={(e) =>
                                handleRowHeaderClick(
                                  rowIndex,
                                  (e.nativeEvent as MouseEvent).shiftKey ?? false,
                                )
                              }
                              aria-label={`选择${isHeaderRow ? '表头行' : `第 ${rowLabel} 行`}`}
                            />
                            <span>{rowLabel}</span>
                          </label>
                        </th>
                        {row.map((cell, colIndex) => {
                          const cellSelected = rowSelected && selection.cols.has(colIndex);
                          return (
                            <td
                              key={colIndex}
                              ref={(el) => {
                                const key = `${rowIndex}:${colIndex}`;
                                if (el) cellRefs.current.set(key, el);
                                else cellRefs.current.delete(key);
                              }}
                              data-row={rowIndex}
                              data-col={colIndex}
                              className={`table-copy-cell ${cellSelected ? 'is-selected' : 'is-unselected'} ${isHeaderRow ? 'is-header-cell' : ''}`}
                              style={{ textAlign: cell.align ?? 'left' }}
                              onPointerDown={(e) => handleCellPointerDown(e, rowIndex, colIndex)}
                              onPointerEnter={() => handleCellPointerEnter(rowIndex, colIndex)}
                            >
                              <div
                                className="table-copy-cell-content"
                                dangerouslySetInnerHTML={{
                                  __html: cell.sanitizedHtml || '&nbsp;',
                                }}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              {bounds && boundsRect && (
                <div
                  className="table-copy-bounds"
                  data-testid="table-copy-bounds"
                  style={{
                    left: `${boundsRect.left}px`,
                    top: `${boundsRect.top}px`,
                    width: `${boundsRect.width}px`,
                    height: `${boundsRect.height}px`,
                  }}
                >
                  <div
                    className={`table-copy-edge table-copy-edge-top ${activeEdge === 'top' ? 'is-dragging' : ''}`}
                    data-edge="top"
                    title="拖动调整上边界"
                    aria-label="拖动调整上边界"
                    onPointerDown={(e) => handleEdgePointerDown(e, 'top')}
                  />
                  <div
                    className={`table-copy-edge table-copy-edge-bottom ${activeEdge === 'bottom' ? 'is-dragging' : ''}`}
                    data-edge="bottom"
                    title="拖动调整下边界"
                    aria-label="拖动调整下边界"
                    onPointerDown={(e) => handleEdgePointerDown(e, 'bottom')}
                  />
                  <div
                    className={`table-copy-edge table-copy-edge-left ${activeEdge === 'left' ? 'is-dragging' : ''}`}
                    data-edge="left"
                    title="拖动调整左边界"
                    aria-label="拖动调整左边界"
                    onPointerDown={(e) => handleEdgePointerDown(e, 'left')}
                  />
                  <div
                    className={`table-copy-edge table-copy-edge-right ${activeEdge === 'right' ? 'is-dragging' : ''}`}
                    data-edge="right"
                    title="拖动调整右边界"
                    aria-label="拖动调整右边界"
                    onPointerDown={(e) => handleEdgePointerDown(e, 'right')}
                  />
                </div>
              )}
            </div>
          </div>

          <div className="table-copy-footer">
            <div className="table-copy-format-group">
              <div className="table-copy-format-tabs" role="radiogroup" aria-label="复制格式">
                {FORMAT_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={format === option.value}
                    className={`table-copy-format-tab ${format === option.value ? 'active' : ''}`}
                    onClick={() => setFormat(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <span className="table-copy-format-hint">{activeFormatHint}</span>
            </div>

            <div className="table-copy-actions">
              <button
                type="button"
                className="export-modal-btn"
                onClick={closeModal}
                disabled={copying}
              >
                取消
              </button>
              <button
                type="button"
                className="export-modal-btn primary table-copy-confirm-btn"
                data-primary
                data-autofocus
                onClick={() => void handleConfirm()}
                disabled={!canCopy}
              >
                {copying ? <Check size={14} strokeWidth={2} /> : <Copy size={14} strokeWidth={1.8} />}
                <span>
                  {copying
                    ? '复制中…'
                    : canCopy
                      ? `复制表格 (${selectedRowCount}×${selectedColCount})`
                      : '请先选择行列'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
