import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  copyTableSelection,
  createDataOnlySelection,
  createFullSelection,
  extractTableData,
  getColumnLabel,
  getSelectionBounds,
  invertColSelection,
  invertRowSelection,
  resizeSelectionEdge,
  selectColRange,
  selectRectRange,
  selectRowRange,
  serializeTableToHtml,
  serializeTableToMarkdown,
  serializeTableToTsv,
  toggleColSelection,
  toggleRowSelection,
} from './table-copy';

function makeTable(html: string): HTMLTableElement {
  document.body.innerHTML = html;
  return document.querySelector('table')!;
}

describe('getColumnLabel', () => {
  it('按电子表格规则生成列标', () => {
    expect(getColumnLabel(0)).toBe('A');
    expect(getColumnLabel(25)).toBe('Z');
    expect(getColumnLabel(26)).toBe('AA');
    expect(getColumnLabel(27)).toBe('AB');
  });
});

describe('extractTableData', () => {
  it('提取表头、对齐与安全行内格式，并剥离应用内部 UI 注入物', () => {
    const table = makeTable(`
      <table>
        <thead>
          <tr>
            <th style="text-align:left">名称<span class="table-col-resizer"></span></th>
            <th style="text-align:center">状态<span class="table-col-resizer"></span></th>
            <th style="text-align:right">链接<span class="table-col-resizer"></span></th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>任务</strong> <mark class="search-mark">Alpha</mark></td>
            <td><mark class="ann-mark" data-ann-id="a1"><code>OK</code></mark><del class="rev-del">OLD</del></td>
            <td><a href="https://example.com">文档</a></td>
          </tr>
          <tr>
            <td>普通行</td>
          </tr>
        </tbody>
      </table>
    `);

    const parsed = extractTableData(table);
    expect(parsed.rowCount).toBe(3);
    expect(parsed.colCount).toBe(3);
    expect(parsed.hasHeaderRow).toBe(true);

    // 不含列宽手柄文本，保留对齐
    expect(parsed.rows[0][0].plainText).toBe('名称');
    expect(parsed.rows[0][1].align).toBe('center');
    expect(parsed.rows[0][2].align).toBe('right');

    // 搜索高亮与批注高亮已解包，rev-del 已移除
    expect(parsed.rows[1][0].sanitizedHtml).toBe('<strong>任务</strong> Alpha');
    expect(parsed.rows[1][0].plainText).toBe('任务 Alpha');
    expect(parsed.rows[1][1].plainText).toBe('OK');
    expect(parsed.rows[1][1].sanitizedHtml).toContain('<code style=');
    expect(parsed.rows[1][1].sanitizedHtml).not.toContain('OLD');
    expect(parsed.rows[1][1].sanitizedHtml).not.toContain('ann-mark');
    expect(parsed.rows[1][2].sanitizedHtml).toContain('href="https://example.com"');

    // 缺失单元格自动补齐
    expect(parsed.rows[2]).toHaveLength(3);
    expect(parsed.rows[2][1].plainText).toBe('');
  });

  it('过滤不安全的 javascript: 链接与内部 mdpp-img 图片地址', () => {
    const table = makeTable(`
      <table>
        <tbody>
          <tr>
            <td><a href="javascript:alert(1)">点我</a></td>
            <td><img src="mdpp-img://localhost/pic.png" alt="示意图" /></td>
          </tr>
        </tbody>
      </table>
    `);

    const parsed = extractTableData(table);
    expect(parsed.hasHeaderRow).toBe(false);
    expect(parsed.rows[0][0].sanitizedHtml).toBe('点我');
    expect(parsed.rows[0][1].sanitizedHtml).toBe('示意图');
  });
});

describe('selection & boundary algebra', () => {
  it('支持全选、仅数据行、单行/单列切换、范围与反选', () => {
    const table = extractTableData(
      makeTable(`
        <table>
          <thead><tr><th>A</th><th>B</th><th>C</th></tr></thead>
          <tbody>
            <tr><td>1</td><td>2</td><td>3</td></tr>
            <tr><td>4</td><td>5</td><td>6</td></tr>
          </tbody>
        </table>
      `),
    );

    const full = createFullSelection(table.rowCount, table.colCount);
    expect(Array.from(full.rows)).toEqual([0, 1, 2]);
    expect(Array.from(full.cols)).toEqual([0, 1, 2]);

    const dataOnly = createDataOnlySelection(table);
    expect(Array.from(dataOnly.rows)).toEqual([1, 2]);
    expect(Array.from(dataOnly.cols)).toEqual([0, 1, 2]);

    const toggled = toggleColSelection(toggleRowSelection(full, 1), 0);
    expect(Array.from(toggled.rows)).toEqual([0, 2]);
    expect(Array.from(toggled.cols)).toEqual([1, 2]);

    expect(Array.from(invertRowSelection(toggled, 3).rows)).toEqual([1]);
    expect(Array.from(invertColSelection(toggled, 3).cols)).toEqual([0]);
    expect(Array.from(selectRowRange(full, 2, 1).rows)).toEqual([1, 2]);
    expect(Array.from(selectColRange(full, 2, 0).cols)).toEqual([0, 1, 2]);
  });

  it('四边边界拖拽支持收缩、扩展、越界钳制并保留内部非连续间隔', () => {
    // 起始选区：行 {1, 3}（中间第 2 行手动取消勾选），列 {1, 2}
    const base = { rows: new Set([1, 3]), cols: new Set([1, 2]) };
    expect(getSelectionBounds(base)).toEqual({ minRow: 1, maxRow: 3, minCol: 1, maxCol: 2 });

    // 上边界向上扩到 0：纳入 0，保留第 2 行的未选状态
    const expandTop = resizeSelectionEdge(base, 'top', 0, 5, 4);
    expect(Array.from(expandTop.rows).sort()).toEqual([0, 1, 3]);

    // 上边界向下缩到 2：裁掉 1，保留 3
    const shrinkTop = resizeSelectionEdge(base, 'top', 2, 5, 4);
    expect(Array.from(shrinkTop.rows).sort()).toEqual([3]);

    // 上边界越过下边界（target=99）：钳制到 maxRow=3
    const clampTop = resizeSelectionEdge(base, 'top', 99, 5, 4);
    expect(Array.from(clampTop.rows).sort()).toEqual([3]);

    // 下边界向下扩到 4
    const expandBottom = resizeSelectionEdge(base, 'bottom', 4, 5, 4);
    expect(Array.from(expandBottom.rows).sort()).toEqual([1, 3, 4]);

    // 左边界向左扩到 0
    const expandLeft = resizeSelectionEdge(base, 'left', 0, 5, 4);
    expect(Array.from(expandLeft.cols).sort()).toEqual([0, 1, 2]);

    // 右边界向左缩到 1
    const shrinkRight = resizeSelectionEdge(base, 'right', 1, 5, 4);
    expect(Array.from(shrinkRight.cols).sort()).toEqual([1]);
  });
});

describe('serializers', () => {
  const sampleTable = () =>
    extractTableData(
      makeTable(`
        <table>
          <thead>
            <tr>
              <th style="text-align:left">字段</th>
              <th style="text-align:center">值 | 说明</th>
              <th style="text-align:right">数量</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>Alpha</strong></td>
              <td><code>a|b</code><br>第二行</td>
              <td style="text-align:right">42</td>
            </tr>
            <tr>
              <td>Beta</td>
              <td>普通文本</td>
              <td style="text-align:right">7</td>
            </tr>
          </tbody>
        </table>
      `),
    );

  it('HTML 序列化输出浅色内联样式、表头 thead/th 与列对齐', () => {
    const table = sampleTable();
    const html = serializeTableToHtml(table, selectRectRange(0, 0, 1, 2));
    expect(html).toContain('<table style="border-collapse:collapse;');
    expect(html).toContain('<thead><tr><th style=');
    expect(html).toContain('background-color:#f6f8fa;font-weight:600;');
    expect(html).toContain('text-align:center;');
    expect(html).toContain('text-align:right;');
    expect(html).toContain('<strong>Alpha</strong>');
    expect(html).toContain('<tbody><tr><td style=');
    expect(html).not.toContain('Beta');
  });

  it('排除原表头时 HTML 仅输出 tbody/td，不把首条数据行错标为 th', () => {
    const table = sampleTable();
    const html = serializeTableToHtml(table, createDataOnlySelection(table));
    expect(html).not.toContain('<thead>');
    expect(html).not.toContain('<th');
    expect(html).toContain('<tbody><tr><td');
    expect(html).toContain('Alpha');
    expect(html).toContain('Beta');
  });

  it('TSV 序列化按电子表格规范转义含换行单元格', () => {
    const table = sampleTable();
    const tsv = serializeTableToTsv(table, createFullSelection(table.rowCount, table.colCount));
    const lines = tsv.split('\n');
    expect(lines[0]).toBe('字段\t值 | 说明\t数量');
    expect(tsv).toContain('Alpha\t"a|b\n第二行"\t42');
    expect(tsv.endsWith('Beta\t普通文本\t7')).toBe(true);
  });

  it('Markdown 序列化生成合法 GFM 表格并转义管道符与换行', () => {
    const table = sampleTable();
    const md = serializeTableToMarkdown(table, createFullSelection(table.rowCount, table.colCount));
    expect(md).toBe(
      [
        '| 字段 | 值 \\| 说明 | 数量 |',
        '| :--- | :---: | ---: |',
        '| **Alpha** | `a\\|b`<br>第二行 | 42 |',
        '| Beta | 普通文本 | 7 |',
      ].join('\n'),
    );
  });
});

describe('copyTableSelection', () => {
  const originalClipboard = navigator.clipboard;
  const originalClipboardItem = globalThis.ClipboardItem;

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

  it('HTML 模式通过 ClipboardItem 同时写入 text/html 与 text/plain(TSV)', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const itemsCaptured: Record<string, Blob>[] = [];
    class FakeClipboardItem {
      constructor(items: Record<string, Blob>) {
        itemsCaptured.push(items);
      }
    }
    globalThis.ClipboardItem = FakeClipboardItem as unknown as typeof ClipboardItem;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write, writeText: vi.fn() },
    });

    const table = extractTableData(
      makeTable('<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'),
    );
    await copyTableSelection(table, createFullSelection(2, 2), 'html');

    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(itemsCaptured[0])).toEqual(['text/html', 'text/plain']);
    expect(itemsCaptured[0]['text/html'].type).toBe('text/html');
    expect(itemsCaptured[0]['text/plain'].type).toBe('text/plain');
  });

  it('Markdown 模式通过 writeText 写入 GFM 文本', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const table = extractTableData(
      makeTable('<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'),
    );
    await copyTableSelection(table, createFullSelection(2, 2), 'markdown');

    expect(writeText).toHaveBeenCalledWith('| A | B |\n| --- | --- |\n| 1 | 2 |');
  });
});
