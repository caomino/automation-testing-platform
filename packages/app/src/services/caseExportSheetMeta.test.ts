/**
 * @file caseExportSheetMeta.test.ts
 * @description 锁住「导出件 meta 头按块回填」——2026-11-13 真机事故的回归测试。
 *
 * ⭐ 真机事故（实测，非推测）：
 *   库里 oa 系统 19 个 sheet 的 meta 头 **逐字相同**：
 *     meta.testPointId = 'OA_WDBG_FKSQ'（**4 段功能点 ID**，应 3 段 base）
 *     meta.testPoint   = '付款申请'（所有块都显示第一个功能点的页面名）
 *   而各 sheet 自己的 featureId 完全不同（OA_XMGL_XMZL_* / OA_XMGL_HKMX_* / …）
 *   ⇒ 用户看到「测试点全部显示付款申请，与功能点审核表不对应」。
 *
 * ⭐ 权威依据：`docs/自动化测试平台-主规格.md` §5.3（:128-131）+ §6（:192-195「口径裁决」）
 *   - meta 头「测试点标识」= **base 3 段**（系统缩写_父目录缩写_子系统缩写，如 QYYX_PZ_JCX）
 *   - meta 头「测试点」= **页面/功能点名**（如"检查室"）
 *   - 功能点表第 9 列 = base_NN（4 段，行级唯一主键）；用例编号 = 该 4 段值
 */
import { describe, it, expect } from 'vitest';
import { buildExportSheets } from './caseXlsExport';
import { toCaseView, deriveSheetMeta } from './pipeline';
import type { CaseGroupView, MetaHeader } from '../context';
import type { CaseSheet } from '@test-platform/contracts';

const meta: MetaHeader = {
  system: 'oa',
  testPointId: '',
  testPoint: '',
  testers: '陈新',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '',
  precondition: '',
};

function makeGroup(over: Partial<CaseGroupView> & { moduleName: string; featureId: string }): CaseGroupView {
  return {
    id: `id-${over.featureId}`,
    groupId: `grp-${over.featureId}`,
    caseNo: over.featureId,
    content: '查询',
    precondition: '',
    targetTestPoint: '查询',
    scenarioId: `${over.featureId}.normal`,
    scenarioName: '正常',
    steps: [
      {
        stepId: `step-${over.featureId}`,
        stepNumber: 'Step1',
        operation: '在【某页面】页面，执行查询',
        expected: '查询成功',
        firstResult: '\\',
        regressionResult: '\\',
        conclusion: '\\',
      },
    ],
    ...over,
  } as CaseGroupView;
}

const groups: CaseGroupView[] = [
  makeGroup({ moduleName: '项目总览', featureId: 'OA_XMGL_XMZL_01' }),
  makeGroup({ moduleName: '回款明细', featureId: 'OA_XMGL_HKMX_02' }),
  makeGroup({ moduleName: '工时填报', featureId: 'OA_GSGL_GSTB_01' }),
];

describe('导出件 meta 头按块回填（2026-11-13 回归）', () => {
  it('每个 sheet 的「测试点标识」= 自己 featureId 的 3 段 base（去掉行级 _NN）', () => {
    const sheets = buildExportSheets(groups, meta, []);
    expect(sheets.map((s) => s.meta.testPointId)).toEqual([
      'OA_XMGL_XMZL',
      'OA_XMGL_HKMX',
      'OA_GSGL_GSTB',
    ]);
  });

  it('每个 sheet 的「测试点」= 自己的页面名（不串块）', () => {
    const sheets = buildExportSheets(groups, meta, []);
    expect(sheets.map((s) => s.meta.testPoint)).toEqual(['项目总览', '回款明细', '工时填报']);
  });

  it('各 sheet 的 meta 不再逐字相同（真机事故的直接症状）', () => {
    const sheets = buildExportSheets(groups, meta, []);
    const ids = new Set(sheets.map((s) => s.meta.testPointId));
    const points = new Set(sheets.map((s) => s.meta.testPoint));
    expect(ids.size).toBe(sheets.length);
    expect(points.size).toBe(sheets.length);
  });

  it('全局配置字段（人员/时间/规则）仍取全局值，不被块级覆盖', () => {
    const sheets = buildExportSheets(groups, meta, []);
    for (const sheet of sheets) {
      expect(sheet.meta.system).toBe('oa');
      expect(sheet.meta.testers).toBe('陈新');
    }
  });

  it('库里的历史错位 meta（全局一份）不得污染导出件', () => {
    // 复刻真机库里那批 sheet：meta 全部是第一个功能点的值
    const staleMeta = { ...meta, testPointId: 'OA_WDBG_FKSQ', testPoint: '付款申请' };
    const workbook: CaseSheet[] = groups.map((g) => ({
      sheetName: g.moduleName,
      meta: {
        systemName: 'oa',
        testPointId: 'OA_WDBG_FKSQ',
        testPoint: '付款申请',
        testers: '',
        clientStaff: '',
        developerStaff: '',
        firstTestDate: '',
        regressionDate: '',
        conclusionRule: '',
        precondition: '',
      },
      rows: [],
    }));
    const sheets = buildExportSheets(groups, staleMeta, workbook);
    expect(sheets.map((s) => s.meta.testPointId)).not.toContain('OA_WDBG_FKSQ');
    expect(sheets.map((s) => s.meta.testPoint)).not.toContain('付款申请');
    expect(sheets.map((s) => s.meta.testPoint)).toEqual(['项目总览', '回款明细', '工时填报']);
  });
});

describe('deriveSheetMeta（块级 meta 推导）', () => {
  it('从 featureId 推 3 段 base，从 sheetName 推页面名', () => {
    const sheet = {
      sheetName: '回款明细',
      rows: [{ featureId: 'OA_XMGL_HKMX_02' } as never],
    };
    const derived = deriveSheetMeta(sheet, meta);
    expect(derived.testPointId).toBe('OA_XMGL_HKMX');
    expect(derived.testPoint).toBe('回款明细');
  });

  it('取不到 featureId 时诚实留空，不拿别的块的值顶替', () => {
    const sheet = { sheetName: '空块', rows: [] as never[] };
    const derived = deriveSheetMeta(sheet, meta);
    expect(derived.testPointId).toBe('');
    expect(derived.testPoint).toBe('空块');
  });
});

describe('toCaseView（界面侧 meta）', () => {
  it('界面 meta 的「测试点标识」是 3 段 base，不是 4 段功能点 ID', () => {
    const sheets: CaseSheet[] = [
      {
        sheetName: '回款明细',
        meta: {
          systemName: 'oa',
          testPointId: 'OA_WDBG_FKSQ', // 历史错位值
          testPoint: '付款申请',        // 历史错位值
          testers: '',
          clientStaff: '',
          developerStaff: '',
          firstTestDate: '',
          regressionDate: '',
          conclusionRule: '',
          precondition: '',
        },
        rows: [
          {
            caseNo: 'OA_XMGL_HKMX_02',
            content: '查询',
            step: 'Step1',
            operation: 'x',
            expected: 'y',
            firstResult: '\\',
            regressionResult: '\\',
            conclusion: '\\',
            featureId: 'OA_XMGL_HKMX_02',
          } as never,
        ],
      },
    ];
    const view = toCaseView(sheets);
    expect(view.meta.testPointId).toBe('OA_XMGL_HKMX');
    expect(view.meta.testPoint).toBe('回款明细');
  });
});
