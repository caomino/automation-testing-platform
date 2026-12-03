/**
 * TDD 红测试（2026-11-17）：T1「块」真正落库 + 块级 meta 不再全表一份。
 *
 * 真机 R33 事实：27 个 sheet 的 `sheet.meta` 逐字相同 =
 * `{testPointId:'OA_LXR_X', testPoint:'联系人', systemName:''}`，
 * 且没有 `blocks` 字段。导出 / 屏④ 靠 `mergeExportMeta` 按 groups 重新推导才看着正确
 * ⇒ 数据层仍是「全表一份 meta」，交付件的「系统名称」行空白。
 *
 * 判据只用结构事实（功能点 ID 的 3 段 base 是否跨块不同），零系统名 / 零文案清单。
 */
import { describe, expect, it } from 'vitest';
import { groupIntoWorkbook } from './merge';
import type { CaseRow, MetaHeader } from '@test-platform/contracts';

const meta: MetaHeader = {
  systemName: '',
  testPointId: 'LAST_PAGE_X',
  testPoint: '联系人',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '',
  precondition: '',
};

function row(caseNo: string, page: string): CaseRow {
  return {
    caseNo,
    content: page,
    step: 'Step1',
    operation: `在【${page}】页面，查看当前页面的列表数据内容`,
    expected: '列表正常展示字段信息',
    featureId: caseNo,
    targetTestPoint: page,
    coverageKeys: ['list.display'],
  } as unknown as CaseRow;
}

const rows = [
  row('PAGE_A_LST_01', '页面甲'),
  row('PAGE_A_LST_02', '页面甲'),
  row('PAGE_B_LST_01', '页面乙'),
];
const map = {
  PAGE_A_LST_01: '页面甲',
  PAGE_A_LST_02: '页面甲',
  PAGE_B_LST_01: '页面乙',
};

describe('groupIntoWorkbook：多块时按块回填 meta 与 blocks', () => {
  it('全局残留 meta 不得扩散到每个 sheet；每块 testPointId 用自己的 3 段 base', () => {
    const out = groupIntoWorkbook(rows, map, meta, undefined, { systemNameFallback: 'oa' });
    expect(out.map((s) => s.sheetName)).toEqual(['页面甲', '页面乙']);
    expect(out[0].meta.testPointId).toBe('PAGE_A_LST');
    expect(out[1].meta.testPointId).toBe('PAGE_B_LST');
    expect(out[0].meta.testPoint).toBe('页面甲');
    expect(out[1].meta.testPoint).toBe('页面乙');
    expect(out.every((s) => s.meta.systemName === 'oa')).toBe(true);
  });

  it('每个 sheet 落库 blocks：一块一页面，块内 groups 覆盖该功能点全部 caseNo', () => {
    const out = groupIntoWorkbook(rows, map, meta, undefined, { systemNameFallback: 'oa' });
    expect(out[0].blocks).toHaveLength(1);
    expect(out[0].blocks?.[0].blockKey).toBe('页面甲');
    expect(out[0].blocks?.[0].meta.testPointId).toBe('PAGE_A_LST');
    expect(out[0].blocks?.[0].groups.map((g) => g.caseNo)).toEqual([
      'PAGE_A_LST_01',
      'PAGE_A_LST_02',
    ]);
    expect(out[0].blocks?.[0].groups[0].rows).toHaveLength(1);
    expect(out[0].blocks?.[0].screenshotRows).toEqual(['软件截图']);
    expect(out[1].blocks?.[0].blockKey).toBe('页面乙');
  });

  it('单块且 meta 已填 ⇒ 尊重人工填写，不覆盖（兼容冻结契约）', () => {
    const single = [row('PAGE_A_LST_01', '页面甲')];
    const filled = { ...meta, testPointId: 'MANUAL_BASE', testPoint: '人工填写的页面', systemName: '人工系统' };
    const out = groupIntoWorkbook(single, { PAGE_A_LST_01: '页面甲' }, filled);
    expect(out[0].meta.testPointId).toBe('MANUAL_BASE');
    expect(out[0].meta.testPoint).toBe('人工填写的页面');
    expect(out[0].meta.systemName).toBe('人工系统');
  });

  it('rows / sheetName / screenshotRef / colWidths 逐字不变', () => {
    const out = groupIntoWorkbook(rows, map, meta, undefined, { systemNameFallback: 'oa' });
    expect(out.flatMap((s) => s.rows)).toEqual(rows);
    expect(out.every((s) => s.screenshotRef === '软件截图')).toBe(true);
    expect(out.every((s) => Array.isArray(s.colWidths))).toBe(true);
  });
});
