/**
 * T1（红→绿）：CaseSheet 增加「块」结构后，schema 不得把它静默剥掉。
 * @see docs/superpowers/plans/2026-11-14-生成测试用例对齐金标准-修复计划.md T1 / C-1
 */
import { describe, expect, it } from 'vitest';
import { CaseOutputSchema } from '../schemas/CaseSchema';

const meta = {
  systemName: 'S',
  testPointId: 'A_B_C',
  testPoint: '页面一',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '',
  precondition: '',
};

function outputWith(sheet: Record<string, unknown>) {
  return {
    caseWorkbook: [sheet],
    caseRows: [],
    metaHeader: meta,
    qualityGateIssues: [],
    complexLogicDetected: false,
  };
}

describe('CaseSheet.blocks 契约', () => {
  it('带 2 个页面块的 sheet 经 CaseOutputSchema.parse 后 blocks 仍在', () => {
    const blocks = [
      { blockKey: '页面一', meta, groups: [], screenshotRows: ['软件截图'] },
      {
        blockKey: '页面二',
        meta: { ...meta, testPoint: '页面二', testPointId: 'A_B_D' },
        groups: [],
        screenshotRows: ['软件截图'],
      },
    ];
    const parsed = CaseOutputSchema.parse(outputWith({ sheetName: '业务域', meta, rows: [], blocks }));
    expect((parsed.caseWorkbook[0] as unknown as { blocks?: unknown[] }).blocks).toHaveLength(2);
  });

  it('老格式（无 blocks）仍 parse 通过', () => {
    const parsed = CaseOutputSchema.parse(outputWith({ sheetName: '页面一', meta, rows: [] }));
    expect(parsed.caseWorkbook[0].sheetName).toBe('页面一');
    expect((parsed.caseWorkbook[0] as unknown as { blocks?: unknown[] }).blocks).toBeUndefined();
  });
});
