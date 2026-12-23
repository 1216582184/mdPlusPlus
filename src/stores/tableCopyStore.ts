import { create } from 'zustand';
import { extractTableData, type ParsedTableData } from '../features/markdown/table-copy';

interface TableCopyState {
  open: boolean;
  tableData: ParsedTableData | null;
  onCopied: (() => void) | null;
  openModal: (table: HTMLTableElement, onCopied?: () => void) => void;
  openWithData: (tableData: ParsedTableData, onCopied?: () => void) => void;
  closeModal: () => void;
}

export const useTableCopyStore = create<TableCopyState>((set) => ({
  open: false,
  tableData: null,
  onCopied: null,

  openModal(table, onCopied) {
    const tableData = extractTableData(table);
    if (tableData.rowCount === 0 || tableData.colCount === 0) return;
    set({
      open: true,
      tableData,
      onCopied: onCopied ?? null,
    });
  },

  openWithData(tableData, onCopied) {
    if (tableData.rowCount === 0 || tableData.colCount === 0) return;
    set({
      open: true,
      tableData,
      onCopied: onCopied ?? null,
    });
  },

  closeModal() {
    set({
      open: false,
      onCopied: null,
    });
  },
}));

/** 仅测试用：重置弹窗状态 */
export function resetTableCopyStoreForTests(): void {
  useTableCopyStore.setState({
    open: false,
    tableData: null,
    onCopied: null,
  });
}
