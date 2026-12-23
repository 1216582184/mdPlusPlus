/**
 * 预览模式表格解析、行列与四边边界选区算法、多格式序列化及剪贴板写入。
 *
 * 设计要点：
 * - 从实时预览 DOM 提取表格时，主动剥离应用注入物（列宽拖拽手柄、搜索高亮、
 *   批注高亮、修订按钮与已删节点），避免内部 UI 泄漏到粘贴目标中。
 * - 选区以 `rows × cols` 笛卡尔积表达，既兼容逐行/逐列非连续勾选，也兼容
 *   矩形拖拽框选与四边边界手柄拖拽，且保证任意裁剪结果始终为合法矩形表格。
 * - 富文本 HTML 采用自包含浅色通用内联样式，确保在暗色主题下复制并粘贴到
 *   飞书 / TAPD / Jira / Confluence / Word / HTML 输入框时依旧清晰可读。
 */

export type CellAlign = 'left' | 'center' | 'right' | null;
export type TableCopyFormat = 'html' | 'markdown' | 'tsv';
export type BoundaryEdge = 'top' | 'bottom' | 'left' | 'right';

export interface TableCellData {
  isHeader: boolean;
  align: CellAlign;
  /** 清洗后的行内安全 HTML（带通用浅色内联样式） */
  sanitizedHtml: string;
  /** 纯文本（面向 TSV 与无格式回退） */
  plainText: string;
  /** GFM 行内 Markdown 文本（已转义管道符与换行） */
  markdownText: string;
}

export interface ParsedTableData {
  rows: TableCellData[][];
  rowCount: number;
  colCount: number;
  /** 第 0 行是否属于表头（来自 <thead> 或全部为 <th>） */
  hasHeaderRow: boolean;
}

export interface TableSelection {
  rows: Set<number>;
  cols: Set<number>;
}

export interface SelectionBounds {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
}

const REMOVE_CHROME_SELECTOR =
  '.table-col-resizer, .table-copy-btn, .rev-actions, del.rev-del, script, style';

const UNWRAP_MARK_SELECTOR = 'mark.search-mark, mark.ann-mark';

const SAFE_URL_RE = /^(?:https?:|mailto:|#)/i;
const SAFE_IMG_SRC_RE = /^(?:https?:|data:image\/)/i;

const TABLE_STYLE =
  'border-collapse:collapse;border-spacing:0;width:auto;max-width:100%;font-size:14px;line-height:1.5;color:#1f2328;background-color:#ffffff;border:1px solid #d0d7de;';
const TH_BASE_STYLE =
  'border:1px solid #d0d7de;padding:6px 12px;background-color:#f6f8fa;font-weight:600;color:#1f2328;vertical-align:top;';
const TD_BASE_STYLE =
  'border:1px solid #d0d7de;padding:6px 12px;background-color:#ffffff;color:#1f2328;vertical-align:top;';
const CODE_STYLE =
  'background-color:#f3f4f6;color:#1f2328;padding:1px 4px;border-radius:3px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:0.9em;';
const LINK_STYLE = 'color:#0969da;text-decoration:underline;';
const MARK_STYLE = 'background-color:#fff3b0;color:#1f2328;padding:0 2px;border-radius:2px;';

/** 将 0-based 列号转为电子表格风格列标：0 -> A, 25 -> Z, 26 -> AA */
export function getColumnLabel(index: number): string {
  let n = index;
  let label = '';
  while (n >= 0) {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  }
  return label;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

function normalizeAlign(cell: HTMLTableCellElement): CellAlign {
  const raw = (cell.style.textAlign || cell.getAttribute('align') || '').trim().toLowerCase();
  if (raw === 'left' || raw === 'center' || raw === 'right') return raw;
  return null;
}

function emptyCell(isHeader = false): TableCellData {
  return {
    isHeader,
    align: null,
    sanitizedHtml: '',
    plainText: '',
    markdownText: '',
  };
}

function cleanCellClone(cell: HTMLTableCellElement): HTMLElement {
  const clone = cell.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(REMOVE_CHROME_SELECTOR).forEach((el) => el.remove());

  // 解包搜索高亮和批注高亮，保留内部文本与其他内联格式
  clone.querySelectorAll(UNWRAP_MARK_SELECTOR).forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
  });

  return clone;
}

function extractKatexText(el: Element): string {
  const annotation = el.querySelector('annotation');
  if (annotation?.textContent) return annotation.textContent.trim();
  const htmlPart = el.querySelector('.katex-html');
  if (htmlPart?.textContent) return htmlPart.textContent.trim();
  return (el.textContent || '').trim();
}

function serializeNodeToSafeHtml(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return escapeHtml(node.textContent || '');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (el.classList.contains('katex')) {
    return escapeHtml(extractKatexText(el));
  }

  if (tag === 'br') return '<br>';

  if (tag === 'input' && (el as HTMLInputElement).type === 'checkbox') {
    return (el as HTMLInputElement).checked ? '☑ ' : '☐ ';
  }

  if (tag === 'img') {
    const src = (el.getAttribute('src') || '').trim();
    const alt = (el.getAttribute('alt') || '').trim();
    if (SAFE_IMG_SRC_RE.test(src)) {
      return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" style="max-width:100%;height:auto;vertical-align:middle;">`;
    }
    return alt ? escapeHtml(alt) : '';
  }

  const childrenHtml = serializeChildrenToSafeHtml(el);

  switch (tag) {
    case 'strong':
    case 'b':
      return childrenHtml ? `<strong>${childrenHtml}</strong>` : '';
    case 'em':
    case 'i':
      return childrenHtml ? `<em>${childrenHtml}</em>` : '';
    case 'del':
    case 's':
      return childrenHtml ? `<del>${childrenHtml}</del>` : '';
    case 'sub':
      return childrenHtml ? `<sub>${childrenHtml}</sub>` : '';
    case 'sup':
      return childrenHtml ? `<sup>${childrenHtml}</sup>` : '';
    case 'code':
      return `<code style="${CODE_STYLE}">${childrenHtml}</code>`;
    case 'mark':
      return childrenHtml ? `<mark style="${MARK_STYLE}">${childrenHtml}</mark>` : '';
    case 'a': {
      const href = (el.getAttribute('href') || '').trim();
      if (href && SAFE_URL_RE.test(href)) {
        return `<a href="${escapeAttr(href)}" style="${LINK_STYLE}">${childrenHtml}</a>`;
      }
      return childrenHtml;
    }
    default:
      return childrenHtml;
  }
}

function serializeChildrenToSafeHtml(parent: Element): string {
  const parts: string[] = [];
  const children = Array.from(parent.childNodes);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    const isBlock =
      child.nodeType === Node.ELEMENT_NODE
      && ['p', 'div', 'li'].includes((child as HTMLElement).tagName.toLowerCase());
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('<br>')) {
      parts.push('<br>');
    }
    parts.push(serializeNodeToSafeHtml(child));
  }
  return parts.join('').trim();
}

function serializeNodeToPlainText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (el.classList.contains('katex')) return extractKatexText(el);
  if (tag === 'br') return '\n';
  if (tag === 'input' && (el as HTMLInputElement).type === 'checkbox') {
    return (el as HTMLInputElement).checked ? '☑ ' : '☐ ';
  }
  if (tag === 'img') return (el.getAttribute('alt') || '').trim();

  const parts: string[] = [];
  const children = Array.from(el.childNodes);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    const isBlock =
      child.nodeType === Node.ELEMENT_NODE
      && ['p', 'div', 'li'].includes((child as HTMLElement).tagName.toLowerCase());
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n');
    }
    parts.push(serializeNodeToPlainText(child));
  }
  return parts.join('');
}

function escapeMarkdownTablePipe(text: string): string {
  return text.replace(/\|/g, '\\|');
}

function wrapInlineCode(text: string): string {
  const escaped = escapeMarkdownTablePipe(text);
  const longestRun = (escaped.match(/`+/g) || []).reduce((max, s) => Math.max(max, s.length), 0);
  const fence = '`'.repeat(longestRun + 1);
  const needsPad = escaped.startsWith('`') || escaped.endsWith('`');
  return needsPad ? `${fence} ${escaped} ${fence}` : `${fence}${escaped}${fence}`;
}

function serializeNodeToMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return escapeMarkdownTablePipe(node.textContent || '');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (el.classList.contains('katex')) {
    return `$${escapeMarkdownTablePipe(extractKatexText(el))}$`;
  }
  if (tag === 'br') return '<br>';
  if (tag === 'input' && (el as HTMLInputElement).type === 'checkbox') {
    return (el as HTMLInputElement).checked ? '[x] ' : '[ ] ';
  }
  if (tag === 'img') {
    const alt = escapeMarkdownTablePipe((el.getAttribute('alt') || '').trim());
    const src = (el.getAttribute('src') || '').trim();
    return SAFE_IMG_SRC_RE.test(src) ? `![${alt}](${src})` : alt;
  }
  if (tag === 'code') {
    return wrapInlineCode(el.textContent || '');
  }

  const childrenMd = Array.from(el.childNodes)
    .map((child, idx, arr) => {
      const isBlock =
        child.nodeType === Node.ELEMENT_NODE
        && ['p', 'div', 'li'].includes((child as HTMLElement).tagName.toLowerCase());
      const prefix = isBlock && idx > 0 && arr[idx - 1] ? '<br>' : '';
      return prefix + serializeNodeToMarkdown(child);
    })
    .join('');

  switch (tag) {
    case 'strong':
    case 'b':
      return childrenMd ? `**${childrenMd}**` : '';
    case 'em':
    case 'i':
      return childrenMd ? `*${childrenMd}*` : '';
    case 'del':
    case 's':
      return childrenMd ? `~~${childrenMd}~~` : '';
    case 'a': {
      const href = (el.getAttribute('href') || '').trim();
      if (href && SAFE_URL_RE.test(href)) {
        return `[${childrenMd || escapeMarkdownTablePipe(href)}](${href})`;
      }
      return childrenMd;
    }
    default:
      return childrenMd;
  }
}

function collectTableRows(table: HTMLTableElement): {
  trElements: HTMLTableRowElement[];
  hasTHead: boolean;
} {
  const trElements: HTMLTableRowElement[] = [];
  let hasTHead = false;

  if (table.tHead && table.tHead.rows.length > 0) {
    hasTHead = true;
    trElements.push(...Array.from(table.tHead.rows));
  }
  for (const tbody of Array.from(table.tBodies)) {
    trElements.push(...Array.from(tbody.rows));
  }
  if (table.tFoot && table.tFoot.rows.length > 0) {
    trElements.push(...Array.from(table.tFoot.rows));
  }

  if (trElements.length === 0) {
    trElements.push(...Array.from(table.querySelectorAll<HTMLTableRowElement>(':scope > tr')));
  }

  return { trElements, hasTHead };
}

/** 从预览 DOM 中的 <table> 提取清洗、归一化后的结构化表格数据 */
export function extractTableData(table: HTMLTableElement): ParsedTableData {
  const { trElements, hasTHead } = collectTableRows(table);
  const rawRows: TableCellData[][] = [];
  let maxCols = 0;

  for (const tr of trElements) {
    const rowCells: TableCellData[] = [];
    const domCells = Array.from(tr.cells);
    for (const cell of domCells) {
      const isHeader = cell.tagName.toLowerCase() === 'th';
      const align = normalizeAlign(cell);
      const cleaned = cleanCellClone(cell);
      const sanitizedHtml = serializeChildrenToSafeHtml(cleaned);
      const plainText = serializeNodeToPlainText(cleaned)
        .replace(/\r\n/g, '\n')
        .replace(/\u00a0/g, ' ')
        .trim();
      const markdownText = serializeNodeToMarkdown(cleaned)
        .replace(/\r?\n/g, '<br>')
        .trim();

      const parsedCell: TableCellData = {
        isHeader,
        align,
        sanitizedHtml,
        plainText,
        markdownText,
      };
      rowCells.push(parsedCell);

      const span = Math.max(1, cell.colSpan || 1);
      for (let s = 1; s < span; s += 1) {
        rowCells.push(emptyCell(isHeader));
      }
    }
    maxCols = Math.max(maxCols, rowCells.length);
    rawRows.push(rowCells);
  }

  // 归一化为完整矩形矩阵
  const rows = rawRows.map((row, rowIndex) => {
    const isHeaderRow = rowIndex === 0 && (hasTHead || (row.length > 0 && row.every((c) => c.isHeader)));
    const padded = [...row];
    while (padded.length < maxCols) {
      padded.push(emptyCell(isHeaderRow));
    }
    return padded;
  });

  const hasHeaderRow =
    rows.length > 0
    && (hasTHead || (rows[0].length > 0 && rows[0].every((c) => c.isHeader)));

  return {
    rows,
    rowCount: rows.length,
    colCount: maxCols,
    hasHeaderRow,
  };
}

/* ── 行列选区与边界算法 ──────────────────────────────────────── */

export function createFullSelection(rowCount: number, colCount: number): TableSelection {
  const rows = new Set<number>();
  const cols = new Set<number>();
  for (let r = 0; r < rowCount; r += 1) rows.add(r);
  for (let c = 0; c < colCount; c += 1) cols.add(c);
  return { rows, cols };
}

export function createDataOnlySelection(table: ParsedTableData): TableSelection {
  const rows = new Set<number>();
  const cols = new Set<number>();
  const startRow = table.hasHeaderRow && table.rowCount > 1 ? 1 : 0;
  for (let r = startRow; r < table.rowCount; r += 1) rows.add(r);
  for (let c = 0; c < table.colCount; c += 1) cols.add(c);
  return { rows, cols };
}

export function toggleRowSelection(sel: TableSelection, rowIndex: number): TableSelection {
  const rows = new Set(sel.rows);
  if (rows.has(rowIndex)) rows.delete(rowIndex);
  else rows.add(rowIndex);
  return { rows, cols: new Set(sel.cols) };
}

export function toggleColSelection(sel: TableSelection, colIndex: number): TableSelection {
  const cols = new Set(sel.cols);
  if (cols.has(colIndex)) cols.delete(colIndex);
  else cols.add(colIndex);
  return { rows: new Set(sel.rows), cols };
}

export function selectRowRange(sel: TableSelection, r1: number, r2: number): TableSelection {
  const rows = new Set<number>();
  const start = Math.min(r1, r2);
  const end = Math.max(r1, r2);
  for (let r = start; r <= end; r += 1) rows.add(r);
  return { rows, cols: new Set(sel.cols) };
}

export function selectColRange(sel: TableSelection, c1: number, c2: number): TableSelection {
  const cols = new Set<number>();
  const start = Math.min(c1, c2);
  const end = Math.max(c1, c2);
  for (let c = start; c <= end; c += 1) cols.add(c);
  return { rows: new Set(sel.rows), cols };
}

export function invertRowSelection(sel: TableSelection, rowCount: number): TableSelection {
  const rows = new Set<number>();
  for (let r = 0; r < rowCount; r += 1) {
    if (!sel.rows.has(r)) rows.add(r);
  }
  return { rows, cols: new Set(sel.cols) };
}

export function invertColSelection(sel: TableSelection, colCount: number): TableSelection {
  const cols = new Set<number>();
  for (let c = 0; c < colCount; c += 1) {
    if (!sel.cols.has(c)) cols.add(c);
  }
  return { rows: new Set(sel.rows), cols };
}

export function selectRectRange(r1: number, c1: number, r2: number, c2: number): TableSelection {
  const rows = new Set<number>();
  const cols = new Set<number>();
  const minR = Math.min(r1, r2);
  const maxR = Math.max(r1, r2);
  const minC = Math.min(c1, c2);
  const maxC = Math.max(c1, c2);
  for (let r = minR; r <= maxR; r += 1) rows.add(r);
  for (let c = minC; c <= maxC; c += 1) cols.add(c);
  return { rows, cols };
}

export function getSelectionBounds(sel: TableSelection): SelectionBounds | null {
  if (sel.rows.size === 0 || sel.cols.size === 0) return null;
  let minRow = Infinity;
  let maxRow = -Infinity;
  let minCol = Infinity;
  let maxCol = -Infinity;
  for (const r of sel.rows) {
    if (r < minRow) minRow = r;
    if (r > maxRow) maxRow = r;
  }
  for (const c of sel.cols) {
    if (c < minCol) minCol = c;
    if (c > maxCol) maxCol = c;
  }
  return { minRow, maxRow, minCol, maxCol };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * 拖拽选区外框的某一条边调整复制边界。
 *
 * 始终以拖拽起始快照 `baseSel` 为基准计算：
 * - 向外拖：补齐新纳入的边界行/列；
 * - 向内拖：裁掉超出新边界的行/列，同时保留内部手动取消勾选的间隔。
 */
export function resizeSelectionEdge(
  baseSel: TableSelection,
  edge: BoundaryEdge,
  targetIndex: number,
  rowCount: number,
  colCount: number,
): TableSelection {
  const baseBounds = getSelectionBounds(baseSel);
  if (!baseBounds || rowCount <= 0 || colCount <= 0) {
    return { rows: new Set(baseSel.rows), cols: new Set(baseSel.cols) };
  }

  const rows = new Set(baseSel.rows);
  const cols = new Set(baseSel.cols);

  if (edge === 'top') {
    const newMin = clamp(targetIndex, 0, baseBounds.maxRow);
    for (const r of Array.from(rows)) {
      if (r < newMin) rows.delete(r);
    }
    for (let r = newMin; r <= baseBounds.minRow; r += 1) {
      rows.add(r);
    }
  } else if (edge === 'bottom') {
    const newMax = clamp(targetIndex, baseBounds.minRow, rowCount - 1);
    for (const r of Array.from(rows)) {
      if (r > newMax) rows.delete(r);
    }
    for (let r = baseBounds.maxRow; r <= newMax; r += 1) {
      rows.add(r);
    }
  } else if (edge === 'left') {
    const newMin = clamp(targetIndex, 0, baseBounds.maxCol);
    for (const c of Array.from(cols)) {
      if (c < newMin) cols.delete(c);
    }
    for (let c = newMin; c <= baseBounds.minCol; c += 1) {
      cols.add(c);
    }
  } else if (edge === 'right') {
    const newMax = clamp(targetIndex, baseBounds.minCol, colCount - 1);
    for (const c of Array.from(cols)) {
      if (c > newMax) cols.delete(c);
    }
    for (let c = baseBounds.maxCol; c <= newMax; c += 1) {
      cols.add(c);
    }
  }

  return { rows, cols };
}

/* ── 序列化器：HTML / TSV / Markdown ─────────────────────────── */

function sortedIndices(set: Set<number>, limit: number): number[] {
  return Array.from(set)
    .filter((i) => i >= 0 && i < limit)
    .sort((a, b) => a - b);
}

/**
 * 序列化为带通用浅色内联样式的富文本 HTML 表格。
 * 排除原表头行时，仅生成 <tbody><td>，不会把首条数据行强转为表头样式。
 */
export function serializeTableToHtml(
  table: ParsedTableData,
  selection: TableSelection,
): string {
  const rowIndices = sortedIndices(selection.rows, table.rowCount);
  const colIndices = sortedIndices(selection.cols, table.colCount);
  if (rowIndices.length === 0 || colIndices.length === 0) return '';

  const includeHeader = table.hasHeaderRow && rowIndices[0] === 0;
  const headerRows = includeHeader ? [rowIndices[0]] : [];
  const bodyRows = includeHeader ? rowIndices.slice(1) : rowIndices;

  const renderRow = (rowIndex: number, asHeader: boolean): string => {
    const row = table.rows[rowIndex];
    const tag = asHeader ? 'th' : 'td';
    const baseStyle = asHeader ? TH_BASE_STYLE : TD_BASE_STYLE;
    const cellsHtml = colIndices
      .map((colIndex) => {
        const cell = row[colIndex];
        const align = cell?.align ?? 'left';
        const style = `${baseStyle}text-align:${align};`;
        const content = cell?.sanitizedHtml || '&nbsp;';
        return `<${tag} style="${style}">${content}</${tag}>`;
      })
      .join('');
    return `<tr>${cellsHtml}</tr>`;
  };

  let inner = '';
  if (headerRows.length > 0) {
    inner += `<thead>${headerRows.map((r) => renderRow(r, true)).join('')}</thead>`;
  }
  if (bodyRows.length > 0) {
    inner += `<tbody>${bodyRows.map((r) => renderRow(r, false)).join('')}</tbody>`;
  }

  return `<table style="${TABLE_STYLE}">${inner}</table>`;
}

function escapeTsvCell(value: string): string {
  if (/[\t\r\n"]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** 序列化为 TSV（Tab 分隔），适合粘贴到 Excel / WPS / 纯文本输入框 */
export function serializeTableToTsv(
  table: ParsedTableData,
  selection: TableSelection,
): string {
  const rowIndices = sortedIndices(selection.rows, table.rowCount);
  const colIndices = sortedIndices(selection.cols, table.colCount);
  if (rowIndices.length === 0 || colIndices.length === 0) return '';

  return rowIndices
    .map((r) =>
      colIndices
        .map((c) => escapeTsvCell(table.rows[r]?.[c]?.plainText ?? ''))
        .join('\t'),
    )
    .join('\n');
}

function alignDelimiter(align: CellAlign): string {
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  if (align === 'left') return ':---';
  return '---';
}

/** 序列化为标准 GFM Markdown 表格；若排除了原表头，以所选首行作为合法表头行 */
export function serializeTableToMarkdown(
  table: ParsedTableData,
  selection: TableSelection,
): string {
  const rowIndices = sortedIndices(selection.rows, table.rowCount);
  const colIndices = sortedIndices(selection.cols, table.colCount);
  if (rowIndices.length === 0 || colIndices.length === 0) return '';

  const formatRow = (r: number) =>
    `| ${colIndices.map((c) => table.rows[r]?.[c]?.markdownText ?? '').join(' | ')} |`;

  const firstRow = rowIndices[0];
  const divider = `| ${colIndices
    .map((c) => alignDelimiter(table.rows[firstRow]?.[c]?.align ?? table.rows[0]?.[c]?.align ?? null))
    .join(' | ')} |`;

  const lines = [formatRow(firstRow), divider];
  for (let i = 1; i < rowIndices.length; i += 1) {
    lines.push(formatRow(rowIndices[i]));
  }
  return lines.join('\n');
}

/* ── 剪贴板写入（含多级降级） ────────────────────────────────── */

function fallbackCopyHtmlViaExecCommand(html: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const host = document.createElement('div');
  host.setAttribute('contenteditable', 'true');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '0';
  host.style.opacity = '0';
  host.innerHTML = html;
  document.body.appendChild(host);

  const selection = window.getSelection();
  const prevRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      prevRanges.push(selection.getRangeAt(i));
    }
  }

  let ok = false;
  try {
    const range = document.createRange();
    range.selectNodeContents(host);
    selection?.removeAllRanges();
    selection?.addRange(range);
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    selection?.removeAllRanges();
    prevRanges.forEach((r) => selection?.addRange(r));
    host.remove();
  }
  return ok;
}

function fallbackCopyTextViaExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.left = '-99999px';
  textarea.style.top = '0';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    textarea.remove();
  }
  return ok;
}

/** 按指定格式把选中表格区域写入剪贴板 */
export async function copyTableSelection(
  table: ParsedTableData,
  selection: TableSelection,
  format: TableCopyFormat,
): Promise<void> {
  if (format === 'html') {
    const html = serializeTableToHtml(table, selection);
    const tsv = serializeTableToTsv(table, selection);
    if (!html) throw new Error('empty table selection');

    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([tsv], { type: 'text/plain' }),
          }),
        ]);
        return;
      } catch {
        // 某些受限 WebView 下 ClipboardItem 可能失败，继续尝试富文本 execCommand 降级
      }
    }

    if (fallbackCopyHtmlViaExecCommand(html)) return;
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(tsv);
      return;
    }
    if (fallbackCopyTextViaExecCommand(tsv)) return;
    throw new Error('clipboard unavailable');
  }

  const text =
    format === 'markdown'
      ? serializeTableToMarkdown(table, selection)
      : serializeTableToTsv(table, selection);
  if (!text) throw new Error('empty table selection');

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 降级到 execCommand
    }
  }
  if (fallbackCopyTextViaExecCommand(text)) return;
  throw new Error('clipboard unavailable');
}
