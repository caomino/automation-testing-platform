/**
 * @file caseGroupingFix.test.ts
 * @description 2026-11-17 修 B 类：导出工作表归组 + 组级待复核升格的回归测试。
 *
 * 真机事故：
 *  - 导出件里出现一张名为 `oa`（系统名）的工作表 ⇒ sheetGroup 回退链不该落到「系统名称」；
 *    且金标准是「少数表、每表多块」，主模块才是天然归组维度。
 *  - 屏④「待复核 1」而真库有 2 行 needsReview ⇒ toCaseView 只取组首行，
 *    组内第 7 步待复核被吞掉，人工复核入口消失。
 */
import { describe, expect, it } from 'vitest';
import { buildExportSheets } from './caseXlsExport';
import { toCaseView } from './pipeline';
import type { CaseGroupView, FeatureRowView, MetaHeader } from '../context';
import type { CaseRow, CaseSheet } from '@test-platform/contracts';

const meta: MetaHeader = {
  system: 'SYS',
  testPointId: 'X_BASE',
  testPoint: '页面甲',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '',
  precondition: '',
};

function group(overrides: Partial<CaseGroupView> = {}): CaseGroupView {
  return {
    groupId: 'group-1',
    caseNo: 'X_A_01',
    content: '列表',
    moduleName: '页面甲',
    precondition: '',
    featureId: 'X_A_01',
    scenarioId: 'X_A_01.list.01',
    coverageKeys: ['list.display'],
    evidenceLevel: 'observed',
    needsReview: false,
    steps: [{
      stepId: 'step-1',
      stepNumber: 'Step1',
      operation: '查看列表',
      expected: '列表显示',
      firstResult: '\\',
      regressionResult: '\\',
      conclusion: '\\',
      featureId: 'X_A_01',
      scenarioId: 'X_A_01.list.01',
      coverageKeys: ['list.display'],
      evidenceLevel: 'observed',
      needsReview: false,
    }],
    ...overrides,
  };
}

function featureRow(overrides: Partial<FeatureRowView> = {}): FeatureRowView {
  return {
    seq: '1',
    type: '功能性测试',
    chapter: '',
    system: 'SYS_NAME_SHOULD_NOT_BE_SHEET',
    mainModule: '业务域甲',
    subModule: '页面甲',
    feature: '页面甲',
    testPoint: '列表',
    testPointId: 'X_A_01',
    ...overrides,
  };
}

function caseRow(overrides: Partial<CaseRow> = {}): CaseRow {
  return {
    id: 'row-1',
    caseNo: 'X_A_01',
    content: '列表',
    step: 'Step1',
    operation: '查看列表',
    expected: '列表显示',
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
    featureId: 'X_A_01',
    targetTestPoint: '列表',
    scenarioId: 'X_A_01.list.01',
    scenarioName: '列表默认展示',
    priority: 'P0',
    coverageKeys: ['list.display'],
    evidenceLevel: 'observed',
    needsReview: false,
    ...overrides,
  };
}

function sheet(rows: CaseRow[]): CaseSheet {
  return {
    sheetName: '页面甲',
    meta: {
      systemName: 'SYS',
      testPointId: 'X_A',
      testPoint: '页面甲',
      testers: '',
      clientStaff: '',
      developerStaff: '',
      firstTestDate: '',
      regressionDate: '',
      conclusionRule: '',
      precondition: '',
    },
    rows,
  };
}

describe('buildExportSheets — 工作表归组（主模块优先，零系统名）', () => {
  it('同一主模块的两个页面块归到同一张工作表（对齐金标准一表多块）', () => {
    const rows = [
      featureRow(),
      featureRow({ seq: '2', testPointId: 'X_B_01', subModule: '页面乙', feature: '页面乙' }),
    ];
    const sheets = buildExportSheets(
      [group(), group({ caseNo: 'X_B_01', featureId: 'X_B_01', moduleName: '页面乙' })],
      meta, [], rows,
    );
    expect(sheets).toHaveLength(2); // 仍是 2 个「块」，但落到同一张「表」
    expect(new Set(sheets.map((s) => s.sheetGroup)).size).toBe(1);
    expect(sheets[0].sheetGroup).toBe('业务域甲');
  });

  it('子模块为空时绝不回退到系统名称（不得把系统名当表名）', () => {
    const rows = [featureRow({ subModule: '' })];
    const sheets = buildExportSheets([group()], meta, [], rows);
    expect(sheets[0].sheetGroup).toBe('业务域甲');
    expect(sheets[0].sheetGroup).not.toBe('SYS_NAME_SHOULD_NOT_BE_SHEET');
  });

  it('主模块与子模块都为空 ⇒ 返回空串由通用回退处理，仍不得是系统名', () => {
    const rows = [featureRow({ mainModule: '', subModule: '' })];
    const sheets = buildExportSheets([group()], meta, [], rows);
    expect(sheets[0].sheetGroup).toBe('');
  });
});

describe('toCaseView — 组级待复核 = 组内任一步待复核', () => {
  it('首行 observed、后续 Step 待复核 ⇒ 组级必须待复核且带上原因', () => {
    const rows = [
      caseRow(),
      caseRow({
        id: 'row-7', step: 'Step7', coverageKeys: ['boundary.range'],
        evidenceLevel: 'needs_review', needsReview: true, reviewReason: '采集超时',
      }),
    ];
    const { groups } = toCaseView([sheet(rows)]);
    expect(groups).toHaveLength(1);
    expect(groups[0].steps).toHaveLength(2);
    expect(groups[0].needsReview).toBe(true);
    expect(groups[0].reviewReason).toBe('采集超时');
  });

  it('全部 Step 正常 ⇒ 不误标待复核（宁可留噪声也不误杀真菜单）', () => {
    const { groups } = toCaseView([sheet([caseRow(), caseRow({ id: 'row-2', step: 'Step2' })])]);
    expect(groups).toHaveLength(1);
    expect(groups[0].needsReview).not.toBe(true);
  });

  it('首行待复核、后续正常 ⇒ 不被反向清成正常', () => {
    const rows = [
      caseRow({ evidenceLevel: 'needs_review', needsReview: true, reviewReason: '缺少删除安全样例' }),
      caseRow({ id: 'row-2', step: 'Step2' }),
    ];
    const { groups } = toCaseView([sheet(rows)]);
    expect(groups[0].needsReview).toBe(true);
    expect(groups[0].reviewReason).toBe('缺少删除安全样例');
  });
});
