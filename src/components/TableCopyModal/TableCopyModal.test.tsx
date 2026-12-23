import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { TableCopyModal } from './TableCopyModal';
import {
  resetTableCopyStoreForTests,
  useTableCopyStore,
} from '../../stores/tableCopyStore';
import { useToastStore } from '../../stores/toastStore';

function openSampleModal(onCopied?: () => void) {
  const host = document.createElement('div');
  host.innerHTML = `
    <table>
      <thead>
        <tr>
          <th style="text-align:left">名称</th>
          <th style="text-align:center">状态</th>
          <th style="text-align:right">耗时</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><strong>用例 A</strong></td>
          <td><code>PASS</code></td>
          <td style="text-align:right">12ms</td>
        </tr>
        <tr>
          <td>用例 B</td>
          <td>FAIL</td>
          <td style="text-align:right">30ms</td>
        </tr>
      </tbody>
    </table>
  `;
  const table = host.querySelector('table')!;
  useTableCopyStore.getState().openModal(table, onCopied);
}

describe('TableCopyModal', () => {
  const originalClipboard = navigator.clipboard;
  const originalClipboardItem = globalThis.ClipboardItem;

  beforeEach(() => {
    resetTableCopyStoreForTests();
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
    if (originalClipboardItem) {
      globalThis.ClipboardItem = originalClipboardItem;
    } else {
      // @ts-expect-error cleanup test stub
      delete globalThis.ClipboardItem;
    }
    vi.restoreAllMocks();
  });

  it('打开后默认全选整表，并支持行/列勾选、仅数据行与反选', () => {
    openSampleModal();
    render(<TableCopyModal />);

    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 3 行 × 3 列 / 共 3 行 × 3 列');

    // 点击「仅数据行」
    fireEvent.click(screen.getByRole('button', { name: '仅数据行' }));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 2 行 × 3 列');

    // 取消勾选 B 列
    fireEvent.click(screen.getByLabelText('选择列 B'));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 2 行 × 2 列');

    // 反选列 -> 仅选中 B 列
    fireEvent.click(screen.getByRole('button', { name: '反选列' }));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 2 行 × 1 列');

    // 反选行 -> 仅选中表头行
    fireEvent.click(screen.getByRole('button', { name: '反选行' }));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 1 行 × 1 列');

    // 全选恢复
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 3 行 × 3 列');
  });

  it('支持拖拽框选与 Shift+点击扩展连续选区', () => {
    openSampleModal();
    render(<TableCopyModal />);

    const cell00 = document.querySelector<HTMLElement>('td[data-row="0"][data-col="0"]')!;
    const cell11 = document.querySelector<HTMLElement>('td[data-row="1"][data-col="1"]')!;
    const cell22 = document.querySelector<HTMLElement>('td[data-row="2"][data-col="2"]')!;

    // 拖拽从 (0,0) 到 (1,1)
    fireEvent(cell00, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    fireEvent.pointerEnter(cell11);
    fireEvent(window, new MouseEvent('pointerup', { bubbles: true }));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 2 行 × 2 列');

    // Shift+点击 (2,2) 扩展到 3×3
    fireEvent(cell22, new MouseEvent('pointerdown', { bubbles: true, button: 0, shiftKey: true }));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 3 行 × 3 列');
  });

  it('支持拖拽四边边界手柄收缩复制范围', () => {
    openSampleModal();
    render(<TableCopyModal />);

    // 模拟每行高度 40px（y: 0..40, 40..80, 80..120），每列宽度 100px（x: 0..100, 100..200, 200..300）
    const rows = Array.from(document.querySelectorAll<HTMLTableRowElement>('tbody tr'));
    rows.forEach((tr, idx) => {
      tr.getBoundingClientRect = () =>
        ({ top: idx * 40, bottom: (idx + 1) * 40, height: 40, left: 0, right: 300, width: 300 }) as DOMRect;
    });
    const colHeaders = Array.from(document.querySelectorAll<HTMLTableCellElement>('.table-copy-col-header'));
    colHeaders.forEach((th, idx) => {
      th.getBoundingClientRect = () =>
        ({ left: idx * 100, right: (idx + 1) * 100, width: 100, top: 0, bottom: 30, height: 30 }) as DOMRect;
    });

    // 拖动上边界到第 1 行（y=60）-> 裁掉第 0 行，剩 2 行 × 3 列
    const topEdge = document.querySelector<HTMLElement>('[data-edge="top"]')!;
    fireEvent(topEdge, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 5 }));
    fireEvent(window, new MouseEvent('pointermove', { clientY: 60 }));
    fireEvent(window, new MouseEvent('pointerup', { clientY: 60 }));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 2 行 × 3 列');

    // 拖动右边界到第 1 列（x=150）-> 裁掉第 2 列，剩 2 行 × 2 列
    const rightEdge = document.querySelector<HTMLElement>('[data-edge="right"]')!;
    fireEvent(rightEdge, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 295 }));
    fireEvent(window, new MouseEvent('pointermove', { clientX: 150 }));
    fireEvent(window, new MouseEvent('pointerup', { clientX: 150 }));
    expect(screen.getByTestId('table-copy-stats').textContent).toContain('已选 2 行 × 2 列');
  });

  it('确认复制写入剪贴板、触发回调与 Toast 并关闭弹窗；支持格式切换', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    const capturedBlobs: Record<string, Blob>[] = [];
    class FakeClipboardItem {
      constructor(items: Record<string, Blob>) {
        capturedBlobs.push(items);
      }
    }
    globalThis.ClipboardItem = FakeClipboardItem as unknown as typeof ClipboardItem;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write, writeText },
    });

    const onCopied = vi.fn();
    openSampleModal(onCopied);
    render(<TableCopyModal />);

    // 先测试默认富文本 HTML 复制
    fireEvent.click(screen.getByRole('button', { name: /复制表格 \(3×3\)/ }));

    await waitFor(() => {
      expect(write).toHaveBeenCalledTimes(1);
    });
    expect(capturedBlobs[0]['text/html']).toBeDefined();
    expect(capturedBlobs[0]['text/plain']).toBeDefined();
    expect(onCopied).toHaveBeenCalledTimes(1);
    expect(useTableCopyStore.getState().open).toBe(false);
    const toasts = useToastStore.getState().toasts;
    expect(toasts[toasts.length - 1]?.message).toContain('已复制 3 行 × 3 列（富文本 HTML）');

    // 重新打开并切换为 Markdown 格式 + 仅数据行
    act(() => {
      openSampleModal();
    });
    fireEvent.click(screen.getByRole('button', { name: '仅数据行' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Markdown' }));
    fireEvent.click(screen.getByRole('button', { name: /复制表格 \(2×3\)/ }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(writeText.mock.calls[0][0]).toContain('| **用例 A** | `PASS` | 12ms |');
  });

  it('0 行或 0 列时禁用复制按钮', () => {
    openSampleModal();
    render(<TableCopyModal />);

    // 点击左上角全选框取消全选
    fireEvent.click(screen.getByLabelText('全选所有行列'));
    const confirmBtn = screen.getByRole('button', { name: '请先选择行列' });
    expect(confirmBtn).toBeDisabled();
  });
});
