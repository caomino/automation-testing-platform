import { describe, expect, it, vi } from 'vitest';
import {
  buildCaseClipboardPayload,
  copyCaseToExcel,
} from './caseClipboard';
import { buildExportSheets } from './caseXlsExport';
import type { CaseGroupView, MetaHeader } from '../context';

const meta: MetaHeader = {
  system: '被测系统', testPointId: 'SYS_MOD', testPoint: '用户管理',
  testers: '', clientStaff: '', developerStaff: '',
  firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '已登录',
};
const groups: CaseGroupView[] = [
  {
    groupId: 'g1', caseNo: 'SYS_MOD_01', content: '查询',
    firstResult: '\\', regressionResult: '\\', conclusion: '\\',
    steps: [
      { stepId: 's1', stepNumber: 'Step1', operation: '操作A', expected: '预期A', firstResult: '\\', regressionResult: '\\', conclusion: '\\' },
      { stepId: 's2', stepNumber: 'Step2', operation: '操作B', expected: '预期B', firstResult: '\\', regressionResult: '\\', conclusion: '\\' },
    ],
  },
  {
    groupId: 'g2', caseNo: 'SYS_MOD_02', content: '列表',
    firstResult: '\\', regressionResult: '\\', conclusion: '\\',
    steps: [
      { stepId: 's3', stepNumber: 'Step1', operation: '操作C', expected: '预期C', firstResult: '\\', regressionResult: '\\', conclusion: '\\' },
    ],
  },
] as unknown as CaseGroupView[];

const sheets = buildExportSheets(groups, meta);

describe('buildCaseClipboardPayload — 双格式保真', () => {
  it('HTML 含八列表头、rowspan 纵向合并、截图行 colspan 8', () => {
    const { html } = buildCaseClipboardPayload(sheets);
    expect(html).toContain('用例编号');
    expect(html).toContain('输入及操作说明');
    expect(html).toContain('rowspan="2"');
    expect(html).toContain('colspan="8"');
    expect(html).toContain('软件截图');
  });

  it('TSV 每行恒为 8 列，且保留 Step 与用例编号', () => {
    const { tsv } = buildCaseClipboardPayload(sheets);
    const rows = tsv.split('\n');
    expect(rows.every((r) => r.split('\t').length === 8)).toBe(true);
    expect(tsv).toContain('SYS_MOD_01');
    expect(tsv).toContain('Step1');
    expect(tsv).toContain('Step2');
  });

  it('空产物返回空表格，不抛异常', () => {
    const { html, tsv } = buildCaseClipboardPayload([]);
    expect(html).toContain('<table');
    expect(tsv).toBe('');
  });
});

describe('copyCaseToExcel — 双格式写入与降级', () => {
  it('支持 ClipboardItem ⇒ 写 HTML + TSV 两个 part', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn();
    vi.stubGlobal('ClipboardItem', class { constructor(public parts: unknown) {} });
    const r = await copyCaseToExcel(sheets, { write, writeText } as unknown as Clipboard);
    expect(r).toBe('full');
    expect(write).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('write 抛错 ⇒ 降级纯 TSV，仍提示成功', async () => {
    const write = vi.fn().mockRejectedValue(new Error('denied'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('ClipboardItem', class { constructor(public parts: unknown) {} });
    const r = await copyCaseToExcel(sheets, { write, writeText } as unknown as Clipboard);
    expect(r).toBe('tsv');
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('SYS_MOD_01'));
    vi.unstubAllGlobals();
  });

  it('剪贴板不可用 ⇒ failed', async () => {
    expect(await copyCaseToExcel(sheets, undefined)).toBe('failed');
  });

  it('⭐ write 永久挂起 ⇒ 超时后降级 TSV，UI 不卡在无反馈态（2026-11-14 真机实测）', async () => {
    const write = vi.fn().mockImplementation(() => new Promise(() => {}));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('ClipboardItem', class { constructor(public parts: unknown) {} });
    const r = await copyCaseToExcel(sheets, { write, writeText } as unknown as Clipboard, 30);
    expect(r).toBe('tsv');
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('SYS_MOD_01'));
    vi.unstubAllGlobals();
  });

  it('⭐ write 与 writeText 都挂起 ⇒ 超时返回 failed，由 UI 明确报错', async () => {
    const hang = vi.fn().mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal('ClipboardItem', class { constructor(public parts: unknown) {} });
    const r = await copyCaseToExcel(sheets, { write: hang, writeText: hang } as unknown as Clipboard, 30);
    expect(r).toBe('failed');
    vi.unstubAllGlobals();
  });
});
