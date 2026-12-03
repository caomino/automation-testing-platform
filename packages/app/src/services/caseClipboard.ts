/**
 * @file caseClipboard.ts
 * @description 屏④「📋 复制到 Excel」：HTML + TSV 双格式剪贴板（AC-67）。
 *
 * 与真实导出件共用 `goldenMetaRows` / `CASE_EXPORT_HEADERS` / `buildGoldenCaseWorkbook` 的分组口径
 * （**连续相同 caseNo = 一个用例组**），不另写一套判据。
 * HTML 用 rowspan 表达列 0/1 的纵向合并、colspan 8 表达截图行；TSV 始终 8 列，列结构不丢。
 */
import {
  CASE_EXPORT_HEADERS,
  goldenMetaRows,
  type CaseExportSheet,
} from './caseXlsExport';
import { resolveScreenshotRows } from './caseScreenshot';

export interface ClipboardPayload {
  html: string;
  tsv: string;
}
export type CopyResult = 'full' | 'tsv' | 'failed';

interface Cell {
  v: string;
  cs?: number;
  rs?: number;
  /** 被上方 rowspan 覆盖 ⇒ HTML 不输出该单元格，TSV 仍占一列 */
  hidden?: boolean;
}

const esc = (s: string): string => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 9 行 meta（布局 B）铺成 8 列，与导出件 aoa 逐字一致。 */
function metaCells(meta: CaseExportSheet['meta']): Cell[][] {
  return goldenMetaRows(meta).map((row) =>
    [...row, '', '', '', '', '', '', '', ''].slice(0, 8).map((v) => ({ v })),
  );
}

/** 连续相同 caseNo = 一组（与 buildGoldenCaseWorkbook:343-364 同口径）。 */
function groupSpans(sheet: CaseExportSheet): number[] {
  const spans: number[] = [];
  let i = 0;
  while (i < sheet.rows.length) {
    const no = sheet.rows[i].caseNo;
    let j = i + 1;
    while (j < sheet.rows.length && sheet.rows[j].caseNo === no) j += 1;
    spans.push(j - i);
    i = j;
  }
  return spans;
}

export function buildCaseClipboardPayload(sheets: CaseExportSheet[]): ClipboardPayload {
  const tableRows: Cell[][] = [];
  for (const sheet of sheets) {
    if (sheet.remarkRow) tableRows.push([{ v: sheet.remarkRow, cs: 8 }]);
    tableRows.push(...metaCells(sheet.meta));
    tableRows.push(CASE_EXPORT_HEADERS.map((h) => ({ v: h })));

    let rowIdx = 0;
    for (const span of groupSpans(sheet)) {
      for (let k = 0; k < span; k += 1) {
        const row = sheet.rows[rowIdx + k];
        const first = k === 0;
        tableRows.push([
          { v: first ? row.caseNo : '', ...(first && span > 1 ? { rs: span } : {}), hidden: !first },
          { v: first ? row.content : '', ...(first && span > 1 ? { rs: span } : {}), hidden: !first },
          { v: row.step },
          { v: row.operation },
          { v: row.expected },
          { v: row.firstResult },
          { v: row.regressionResult },
          { v: row.conclusion },
        ]);
      }
      rowIdx += span;
    }
    for (const line of resolveScreenshotRows(sheet.screenshotRef)) {
      tableRows.push([{ v: line, cs: 8 }]);
    }
  }

  const htmlBody = tableRows.map((cells) => {
    const tds = cells.filter((c) => !c.hidden).map((c) => {
      const attrs = [
        c.cs && c.cs > 1 ? ` colspan="${c.cs}"` : '',
        c.rs && c.rs > 1 ? ` rowspan="${c.rs}"` : '',
      ].join('');
      return `<td${attrs}>${esc(c.v)}</td>`;
    }).join('');
    return `<tr>${tds}</tr>`;
  }).join('');
  const html = `<table border="1" style="border-collapse:collapse;font-family:SimSun,serif;font-size:12px">${htmlBody}</table>`;

  const tsv = tableRows.map((cells) => {
    const flat: string[] = [];
    for (const c of cells) {
      flat.push(String(c.v ?? '').replace(/[\t\r\n]+/g, ' '));
      for (let i = 1; i < (c.cs ?? 1); i += 1) flat.push('');
    }
    return flat.join('\t');
  }).join('\n');
  return { html, tsv };
}

/**
 * 写 HTML + TSV；不支持 `ClipboardItem`、权限受限或 **浏览器实现挂起** 时降级纯 TSV / 明确失败。
 *
 * ⛔ 2026-11-14 真机实测：某些 Chromium 会话里 `clipboard.write` 会永久 pending
 *    （不 resolve 也不 reject），旧实现会让屏④ 按钮永远停在「无 toast、无反馈」，
 *    违反 PRD §6.4「生成中带进度与超时兜底」。故每次写入都加超时。
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('clipboard-timeout')), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function copyCaseToExcel(
  sheets: CaseExportSheet[],
  clipboard: Clipboard | undefined = typeof navigator === 'undefined' ? undefined : navigator.clipboard,
  timeoutMs = 1500,
): Promise<CopyResult> {
  if (!clipboard) return 'failed';
  const { html, tsv } = buildCaseClipboardPayload(sheets);
  try {
    if (typeof ClipboardItem !== 'undefined' && typeof clipboard.write === 'function') {
      await withTimeout(clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([tsv], { type: 'text/plain' }),
        }),
      ]), timeoutMs);
      return 'full';
    }
  } catch {
    // 权限/安全上下文限制 / 浏览器实现挂起 ⇒ 走 TSV 降级
  }
  try {
    await withTimeout(clipboard.writeText(tsv), timeoutMs);
    return 'tsv';
  } catch {
    return 'failed';
  }
}
