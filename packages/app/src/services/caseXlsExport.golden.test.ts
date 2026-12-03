/**
 * T2/T3/T4（红→绿）：按金标准四级结构导出。
 * @see docs/superpowers/plans/2026-11-14-生成测试用例对齐金标准-修复计划.md
 */
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import type { CaseExportRow, CaseExportSheet } from './caseXlsExport';
import { buildExportSheets, buildGoldenCaseWorkbook, CASE_EXPORT_HEADERS } from './caseXlsExport';
import type { CaseGroupView, FeatureRowView } from '../context';

const baseMeta = {
  system: '配置中的系统名',
  testPointId: 'AA_BB_CC',
  testPoint: '页面一',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '规则一\n规则二',
  precondition: '',
};

function row(caseNo: string, content: string, step: string): CaseExportRow {
  return {
    caseNo,
    content,
    step,
    operation: '操作说明',
    expected: '预期结果',
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
  };
}

function page(prefix: string, pageName: string): CaseExportSheet {
  return {
    sheetName: pageName,
    meta: { ...baseMeta, testPoint: pageName, testPointId: prefix },
    rows: [
      row(`${prefix}_01`, '查询', 'Step1'),
      row(`${prefix}_01`, '查询', 'Step2'),
      row(`${prefix}_02`, '列表展示', 'Step1'),
    ],
    screenshotRows: ['软件截图'],
  };
}

function readBack(workbook: XLSX.WorkBook, name: string): unknown[][] {
  return XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1 }) as unknown[][];
}

describe('金标准导出结构', () => {
  it('同一编号首段的多个页面放进一张工作表，每块自带 meta；不同首段分成多张表', () => {
    const workbook = buildGoldenCaseWorkbook([page('AA_BB_CC', '页面一'), page('AA_BB_DD', '页面二')]);
    expect(workbook.SheetNames).toHaveLength(1);
    const rows = readBack(workbook, workbook.SheetNames[0]);
    expect(rows.filter((r) => r[3] === '测试点标识')).toHaveLength(2);

    const workbook2 = buildGoldenCaseWorkbook([page('AA_BB_CC', '页面一'), page('BB_CC_DD', '页面二')]);
    expect(workbook2.SheetNames).toHaveLength(2);
  });

  it('每块 9 行 meta（布局 B）、meta 与列头之间不插空行', () => {
    const workbook = buildGoldenCaseWorkbook([page('AA_BB_CC', '页面一')]);
    const rows = readBack(workbook, workbook.SheetNames[0]);
    const headerIndex = rows.findIndex((r) => r[0] === '用例编号');
    expect(headerIndex).toBe(9);
    expect(rows[0]).toEqual(['系统名称', '配置中的系统名', '', '测试点标识', 'AA_BB_CC']);
    expect(rows[1][0]).toBe('测试点');
    expect(rows[1][1]).toBe('页面一');
    expect(rows[5][3]).toBe('回归测试时间');
    expect(rows[6][0]).toBe('测试结论判定规则');
    expect(rows[7][1]).toBe('规则二');
    expect(rows[8][0]).toBe('预置条件');
    expect(rows[9]).toEqual([...CASE_EXPORT_HEADERS]);
  });

  it('步骤从 Step1 起、列 0/1 按组合并、截图行 1 行且跨 8 列', () => {
    const workbook = buildGoldenCaseWorkbook([page('AA_BB_CC', '页面一')]);
    const name = workbook.SheetNames[0];
    const rows = readBack(workbook, name);
    expect(rows[10][2]).toBe('Step1');
    expect(rows[11][2]).toBe('Step2');
    expect(rows[11][0]).toBeFalsy();
    expect(rows.filter((r) => r[0] === '软件截图')).toHaveLength(1);

    const merges = (workbook.Sheets[name]['!merges'] ?? []) as { s: { r: number; c: number }; e: { r: number; c: number } }[];
    expect(merges.some((m) => m.s.c === 0 && m.e.c === 0 && m.e.r > m.s.r)).toBe(true);
    expect(merges.some((m) => m.s.c === 0 && m.e.c === 7)).toBe(true);
  });
});

/** 功能点表行（九列视图），只填 T2 分组要用的列 3/4/5/9。 */
function featureRow(id: string, sub: string, main = '主模块', system = '系统名'): FeatureRowView {
  return {
    seq: '1', type: '功能性测试', chapter: '', system, mainModule: main,
    subModule: sub, feature: '页面', testPoint: '查询', testPointId: id,
  };
}

function viewGroup(caseNo: string, moduleName: string): CaseGroupView {
  return {
    groupId: `grp-${caseNo}`, caseNo, content: '查询', moduleName, precondition: '',
    featureId: caseNo,
    steps: [{
      stepId: 'step-0', stepNumber: 'Step1', operation: '执行查询', expected: '查询成功',
      firstResult: '\\', regressionResult: '\\', conclusion: '\\',
    }],
  } as CaseGroupView;
}

describe('T2 工作表分组键 = 功能点表列 4「主模块」（结构回退，不用编号首段）', () => {
  const twoPages = [
    viewGroup('AA_BB_CC_01', '页面一'),
    viewGroup('BB_CC_DD_01', '页面二'),
  ];

  it('编号首段不同但同属一个主模块 ⇒ 仍合并成一张工作表、两个块', () => {
    const rows = [
      featureRow('AA_BB_CC_01', '页面一', '影像配置'),
      featureRow('BB_CC_DD_01', '页面二', '影像配置'),
    ];
    const sheets = buildExportSheets(twoPages, baseMeta, [], rows);
    const workbook = buildGoldenCaseWorkbook(sheets);
    expect(workbook.SheetNames).toEqual(['影像配置']);
    expect(readBack(workbook, '影像配置').filter((r) => r[3] === '测试点标识')).toHaveLength(2);
  });

  it('分属两个主模块 ⇒ 拆成两张工作表', () => {
    const pages = [viewGroup('AA_BB_CC_01', '页面一'), viewGroup('AA_BB_DD_01', '页面二')];
    const rows = [
      featureRow('AA_BB_CC_01', '影像配置', '影像配置'),
      featureRow('AA_BB_DD_01', '妇幼业务', '妇幼业务'),
    ];
    const workbook = buildGoldenCaseWorkbook(buildExportSheets(pages, baseMeta, [], rows));
    expect(workbook.SheetNames).toEqual(['影像配置', '妇幼业务']);
  });

  it('主模块为空回退子模块；两者都空 ⇒ 回退编号首段，绝不回退系统名称', () => {
    const rows = [
      featureRow('AA_BB_CC_01', '', '配置管理', '区域影像'),
      featureRow('BB_CC_DD_01', '', '配置管理', '区域影像'),
    ];
    expect(buildGoldenCaseWorkbook(buildExportSheets(twoPages, baseMeta, [], rows)).SheetNames).toEqual(['配置管理']);
    const rows2 = [
      featureRow('AA_BB_CC_01', '影像配置', '', '区域影像'),
      featureRow('BB_CC_DD_01', '影像配置', '', '区域影像'),
    ];
    expect(buildGoldenCaseWorkbook(buildExportSheets(twoPages, baseMeta, [], rows2)).SheetNames).toEqual(['影像配置']);
    const rows3 = [featureRow('AA_BB_CC_01', '', '', '区域影像'), featureRow('BB_CC_DD_01', '', '', '区域影像')];
    expect(buildGoldenCaseWorkbook(buildExportSheets(twoPages, baseMeta, [], rows3)).SheetNames).toEqual(['AA', 'BB']);
  });

  it('查不到功能点行时回落编号首段，不写死任何系统名', () => {
    const workbook = buildGoldenCaseWorkbook(buildExportSheets(twoPages, baseMeta, [], []));
    expect(workbook.SheetNames).toEqual(['AA', 'BB']);
  });
});
