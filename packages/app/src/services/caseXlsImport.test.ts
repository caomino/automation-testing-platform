import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { parseCaseWorkbook, CASE_IMPORT_HEADERS } from './caseXlsImport';
import { buildGoldenCaseWorkbook, buildExportSheets } from './caseXlsExport';
import { CaseSheetSchema } from '@test-platform/contracts';
import type { CaseGroupView, MetaHeader } from '../context';

const meta: MetaHeader = {
  system: '被测系统', testPointId: 'SYS_MOD', testPoint: '用户管理',
  testers: '张三', clientStaff: '', developerStaff: '',
  firstTestDate: '2026-11-14', regressionDate: '',
  conclusionRule: '', precondition: '已登录',
};

const groups: CaseGroupView[] = [
  {
    groupId: 'g1', caseNo: 'SYS_MOD_01', content: '查询',
    firstResult: '\\', regressionResult: '\\', conclusion: '\\',
    steps: [
      { stepId: 's1', stepNumber: 'Step1', operation: '在【名称】输入条件', expected: '列表匹配', firstResult: '\\', regressionResult: '\\', conclusion: '\\' },
      { stepId: 's2', stepNumber: 'Step2', operation: '点击【查询】', expected: '结果刷新', firstResult: '\\', regressionResult: '\\', conclusion: '\\' },
    ],
  },
  {
    groupId: 'g2', caseNo: 'SYS_MOD_02', content: '列表展示',
    firstResult: '\\', regressionResult: '\\', conclusion: '\\',
    steps: [
      { stepId: 's3', stepNumber: 'Step1', operation: '进入列表页', expected: '列表可见', firstResult: '\\', regressionResult: '\\', conclusion: '\\' },
    ],
  },
] as unknown as CaseGroupView[];

function toBuffer(book: XLSX.WorkBook): ArrayBuffer {
  return XLSX.write(book, { type: 'array', bookType: 'biff8' }) as ArrayBuffer;
}

function aoaBook(rows: string[][], sheetName = 'X'): ArrayBuffer {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, ws, sheetName);
  return toBuffer(book);
}

const HEAD = [...CASE_IMPORT_HEADERS];
const META_B = [
  ['系统名称', '被测系统', '', '测试点标识', 'SYS_MOD'],
  ['测试点', '用户管理'], ['测试人员', '张三'], ['委托单位人员', ''], ['开发单位人员', ''],
  ['初次测试时间', '2026-11-14', '', '回归测试时间', ''],
  ['测试结论判定规则', '初次测试结果与预期一致'], ['', '否则不通过'],
  ['预置条件', '已登录'],
];

describe('parseCaseWorkbook — 导出 → 导入 round-trip', () => {
  it('真实导出件读回：块数 / 组数 / Step1 / 八列 / blocks 显式产出', () => {
    const book = buildGoldenCaseWorkbook(buildExportSheets(groups, meta));
    const result = parseCaseWorkbook(toBuffer(book));
    expect(result.failures).toEqual([]);
    expect(result.sheets).toHaveLength(1);
    const sheet = result.sheets[0];
    expect(sheet.blocks).toHaveLength(1);
    expect(sheet.blocks![0].groups.map((g) => g.caseNo)).toEqual(['SYS_MOD_01', 'SYS_MOD_02']);
    expect(sheet.rows.map((r) => r.step)).toEqual(['Step1', 'Step2', 'Step1']);
    expect(sheet.meta.testPointId).toBe('SYS_MOD');
    expect(sheet.meta.testPoint).toBe('用户管理');
  });
});

describe('parseCaseWorkbook — AC-68 六项兼容', () => {
  it('① 布局 A（测试点标识标签在第 3 列、无空列）也能读回', () => {
    const buf = aoaBook([
      ['系统名称', '被测系统', '测试点标识', 'SYS_MOD'],
      ['测试点', '用户管理'], ['测试人员', ''], ['委托单位人员', ''], ['开发单位人员', ''],
      ['初次测试时间', ''], ['回归测试时间', ''], ['测试结论判定规则', ''], ['预置条件', ''],
      HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作', '预期', '\\', '\\', '\\'],
      ['软件截图'],
    ]);
    const r = parseCaseWorkbook(buf);
    expect(r.failures).toEqual([]);
    expect(r.sheets[0].meta.testPointId).toBe('SYS_MOD');
    expect(r.sheets[0].meta.systemName).toBe('被测系统');
  });

  it('② R0 备注行跳过，不进 meta 也不进用例', () => {
    const buf = aoaBook([['本表为备注行'], ...META_B, HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作', '预期', '\\', '\\', '\\'], ['软件截图']]);
    const r = parseCaseWorkbook(buf);
    expect(r.failures).toEqual([]);
    expect(r.sheets[0].remarkRow).toBe('本表为备注行');
    expect(r.sheets[0].rows).toHaveLength(1);
  });

  it('③ 判定规则跨 2 行合并', () => {
    const buf = aoaBook([...META_B, HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作', '预期', '\\', '\\', '\\'], ['软件截图']]);
    const r = parseCaseWorkbook(buf);
    expect(r.sheets[0].meta.conclusionRule).toContain('否则不通过');
  });

  it('④ 截图行 1 行 / 2 行原样保留', () => {
    const one = aoaBook([...META_B, HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作', '预期', '\\', '\\', '\\'], ['软件截图']]);
    const two = aoaBook([...META_B, HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作', '预期', '\\', '\\', '\\'],
      ['软件截图'], ['[请在此处粘贴截图]']]);
    expect(parseCaseWorkbook(one).sheets[0].blocks![0].screenshotRows).toEqual(['软件截图']);
    expect(parseCaseWorkbook(two).sheets[0].blocks![0].screenshotRows).toEqual(['软件截图', '[请在此处粘贴截图]']);
  });

  it('⑤ 交付三列已填值原样保留，空值补占位', () => {
    const buf = aoaBook([...META_B, HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作', '预期', '通过', '复测通过', '不通过'],
      ['SYS_MOD_02', '列表', 'Step1', '操作2', '预期2', '', '', ''],
      ['软件截图']]);
    const r = parseCaseWorkbook(buf);
    expect(r.sheets[0].rows.map((x) => [x.firstResult, x.regressionResult, x.conclusion])).toEqual([
      ['通过', '复测通过', '不通过'], ['\\', '\\', '\\'],
    ]);
  });

  it('⑥ 重复编号不丢行（两个块 / 同块内重复）', () => {
    const buf = aoaBook([...META_B, HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作A', '预期', '\\', '\\', '\\'], ['软件截图'],
      ...META_B, HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作B', '预期', '\\', '\\', '\\'], ['软件截图'],
    ]);
    const r = parseCaseWorkbook(buf);
    expect(r.failures).toEqual([]);
    expect(r.sheets[0].blocks).toHaveLength(2);
    expect(r.sheets[0].rows.map((x) => x.operation)).toEqual(['操作A', '操作B']);
  });

  it('不兼容布局 ⇒ 明确列出失败块与原因，不影响其他 sheet', () => {
    const buf = aoaBook([['随便一行']], '坏表');
    const r = parseCaseWorkbook(buf);
    expect(r.sheets).toEqual([]);
    expect(r.failures[0].sheetName).toBe('坏表');
    expect(r.failures[0].reason).toContain('八列表头');
  });
});

/**
 * 2026-11-14 R11 真机取证：屏④「导入 Excel」产出的 `import-<block>-<n>` 行
 * 只有八列可见字段 + featureId/id，缺 `CaseRowSchema` 的必填项 `targetTestPoint`，
 * 也没有来源标记 ⇒ 一旦产物经过冻结契约校验就抛错，且无法与「系统生成行」区分。
 * 修复口径：导入件只有可见八列，取「测试内容」列作为 targetTestPoint；
 * origin 如实标为 `imported`，**不编造** scenarioId / coverageKeys / 证据级别。
 */
describe('parseCaseWorkbook — 导入行满足冻结契约', () => {
  it('导出件读回后每一行都能通过 CaseSheetSchema.parse', () => {
    const book = buildGoldenCaseWorkbook(buildExportSheets(groups, meta));
    const { sheets } = parseCaseWorkbook(toBuffer(book));
    expect(() => sheets.map((s) => CaseSheetSchema.parse(s))).not.toThrow();
    const first = sheets[0].rows[0];
    expect(first.targetTestPoint).toBe(first.content);
    expect(first.origin).toBe('imported');
  });

  it('手工拼的单块导入件同样满足契约，且导入来源不被误标成系统生成', () => {
    const buf = aoaBook([
      ...META_B, HEAD,
      ['SYS_MOD_01', '查询', 'Step1', '操作A', '预期', '\\', '\\', '\\'],
      ['软件截图'],
    ]);
    const r = parseCaseWorkbook(buf);
    expect(r.failures).toEqual([]);
    expect(() => r.sheets.map((s) => CaseSheetSchema.parse(s))).not.toThrow();
    expect(r.sheets[0].rows[0].origin).toBe('imported');
    expect(r.sheets[0].rows[0].targetTestPoint).toBe('查询');
  });
});
