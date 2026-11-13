/**
 * @file caseXlsExport.test.ts
 * @description 用例导出件（金标准 .xls）结构回归（2026-11-10）
 *
 * 锁定的交付结构（每个用例块 = 一个工作表）：
 *   meta 头（10 个标签 + 值） → 空行 → 八列表头 → 数据区 → 末尾 2 行截图位
 *
 * 旧实现（CSV 全局拍平）在这三点上全部不合规：无 meta 头、多块混一个文件、
 * 截图位只追加 1 次到文件末尾。
 */
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import {
  CASE_EXPORT_HEADERS,
  DELIVERY_EXPORT_PLACEHOLDER,
  META_HEADER_FIELDS,
  META_HEADER_LABELS,
  buildCaseWorkbook,
  buildExportSheets,
  normalizeStepLabel,
} from './caseXlsExport';
import type { CaseGroupView, MetaHeader } from '../context';
import type { CaseSheet } from '@test-platform/contracts';

const meta: MetaHeader = {
  system: '配置中的系统名',
  testPointId: 'CFG_BASE_01',
  testPoint: '配置中的测试点',
  testers: '配置中的测试人员',
  clientStaff: '配置中的委托单位人员',
  developerStaff: '配置中的开发单位人员',
  firstTestDate: '配置中的初次测试时间',
  regressionDate: '配置中的回归测试时间',
  conclusionRule: '配置中的判定规则',
  precondition: '配置中的预置条件',
};

function makeGroup(overrides: Partial<CaseGroupView> = {}): CaseGroupView {
  return {
    groupId: 'group-1',
    caseNo: 'CFG_BASE_01',
    content: '列表',
    moduleName: '用户',
    precondition: '',
    featureId: 'CFG_BASE_01',
    scenarioId: 'CFG_BASE_01.list.01',
    coverageKeys: ['list.display'],
    evidenceLevel: 'observed',
    steps: [
      {
        stepId: 'step-1',
        stepNumber: 'Step1',
        operation: '查看列表',
        expected: '列表显示',
        firstResult: '\\',
        regressionResult: '\\',
        conclusion: '\\',
      },
      {
        stepId: 'step-2',
        stepNumber: 'Step 2',
        operation: '翻页',
        expected: '列表翻页',
        firstResult: '\\',
        regressionResult: '\\',
        conclusion: '\\',
      },
    ],
    ...overrides,
  };
}

/** 把工作表读回二维数组（便于逐行断言结构）。 */
function sheetRows(workbook: XLSX.WorkBook, sheetName: string): unknown[][] {
  const worksheet = workbook.Sheets[sheetName];
  return XLSX.utils.sheet_to_json(worksheet, { header: 1 }) as unknown[][];
}

describe('导出件结构 —— 金标准 .xls（2026-11-10）', () => {
  const groups = [
    makeGroup({ groupId: 'g1', caseNo: 'CFG_BASE_01', moduleName: '用户' }),
    makeGroup({
      groupId: 'g2',
      caseNo: 'CFG_BASE_02',
      moduleName: '排班',
      steps: [
        {
          stepId: 'step-1',
          stepNumber: 'Step1',
          operation: '打开排班',
          expected: '排班可读',
          firstResult: '\\',
          regressionResult: '\\',
          conclusion: '\\',
        },
      ],
    }),
  ];

  it('每个用例块一个工作表（不再全局拍平成一个文件）', () => {
    const sheets = buildExportSheets(groups, meta, []);
    expect(sheets).toHaveLength(2);
    expect(sheets.map((sheet) => sheet.sheetName)).toEqual(['用户', '排班']);

    const workbook = buildCaseWorkbook(sheets);
    expect(workbook.SheetNames).toHaveLength(2);
    expect(workbook.SheetNames).toEqual(['用户', '排班']);
  });

  it('每块开头是 meta 头 10 个标签（值取自配置，不写死）', () => {
    const sheets = buildExportSheets(groups, meta, []);
    const rows = sheetRows(buildCaseWorkbook(sheets), '用户');

    expect(META_HEADER_LABELS).toEqual([
      '系统名称',
      '测试点标识',
      '测试点',
      '测试人员',
      '委托单位人员',
      '开发单位人员',
      '初次测试时间',
      '回归测试时间',
      '测试结论判定规则',
      '预置条件',
    ]);
    expect(rows.slice(0, 10).map((row) => row[0])).toEqual([...META_HEADER_LABELS]);
    expect(rows[0][1]).toBe('配置中的系统名');
    expect(rows[3][1]).toBe('配置中的测试人员');
    expect(rows[9][1]).toBe('配置中的预置条件');
  });

  it('meta 头缺值时留空（不写死任何具体人名/单位名/日期）', () => {
    const emptyMeta: MetaHeader = {
      system: '',
      testPointId: '',
      testPoint: '',
      testers: '',
      clientStaff: '',
      developerStaff: '',
      firstTestDate: '',
      regressionDate: '',
      conclusionRule: '',
      precondition: '',
    };
    const sheets = buildExportSheets([makeGroup()], emptyMeta, []);
    const rows = sheetRows(buildCaseWorkbook(sheets), '用户');

    for (let index = 0; index < META_HEADER_FIELDS.length; index += 1) {
      const value = rows[index][1];
      const key = META_HEADER_FIELDS[index].key;
      if (key === 'conclusionRule') {
        // 判定规则缺省时用默认规则（屏幕展示的也是同一份文案）
        expect(value).toContain('结论');
      } else if (key === 'testPoint' || key === 'testPointId') {
        // ⚠ 2026-11-13：「测试点标识/测试点」**不是配置值**，而是**块级结构事实**：
        //   「测试点标识」= 该块 featureId 去行级 _NN 后的 3 段 base；
        //   「测试点」= 该块所属页面名（= sheetName）。
        //   真机事故：此前取全局一份 ⇒ 19 个 sheet 全显示第一个功能点的「付款申请」。
        //   ⇒ 这里断言它们取**块级**值，而不是空。
        //   ⚠ 其余 8 项（人员/时间/规则/预置条件/系统名）仍是「不写死」⇒ 必须留空。
        expect(value).not.toBe('');
      } else {
        expect(value).toBe('');
      }
    }
  });

  it('meta 头之后是八列表头（逐字对齐）', () => {
    const sheets = buildExportSheets(groups, meta, []);
    const rows = sheetRows(buildCaseWorkbook(sheets), '用户');

    const headerRow = rows[META_HEADER_FIELDS.length + 1];
    expect(headerRow).toEqual([
      '用例编号',
      '测试内容',
      '步骤',
      '输入及操作说明',
      '预期结果',
      '初次测试结果',
      '回归测试结果',
      '测试结论',
    ]);
    expect([...CASE_EXPORT_HEADERS]).toEqual(headerRow);
  });

  it('数据区按块落位，交付三列一律占位单反斜杠', () => {
    const sheets = buildExportSheets(groups, meta, []);
    const rows = sheetRows(buildCaseWorkbook(sheets), '用户');
    const headerIndex = META_HEADER_FIELDS.length + 1;

    const dataRows = rows.slice(headerIndex + 1, headerIndex + 3);
    expect(dataRows).toHaveLength(2);
    expect(dataRows[0][0]).toBe('CFG_BASE_01');
    expect(dataRows[0][1]).toBe('列表');
    expect(dataRows[0][2]).toBe('Step1');
    expect(dataRows[1][2]).toBe('Step2');
    for (const row of dataRows) {
      expect(row[5]).toBe(DELIVERY_EXPORT_PLACEHOLDER);
      expect(row[6]).toBe(DELIVERY_EXPORT_PLACEHOLDER);
      expect(row[7]).toBe(DELIVERY_EXPORT_PLACEHOLDER);
      expect(row[5]).toBe('\\');
    }
  });

  it('每块末尾各有 2 行截图位（不再是全局只追加 1 次）', () => {
    const sheets = buildExportSheets(groups, meta, []);
    const workbook = buildCaseWorkbook(sheets);

    for (const sheetName of workbook.SheetNames) {
      const rows = sheetRows(workbook, sheetName);
      const lastTwo = rows.slice(-2);
      expect(lastTwo[0][0]).toBe('软件截图');
      expect(lastTwo[1][0]).toBe('[请在此处粘贴截图]');
    }
  });

  it('截图位内容取自该块的 screenshotRef', () => {
    const workbook: CaseSheet[] = [
      {
        sheetName: '用户',
        meta: {
          systemName: '库里的系统名',
          testPointId: '库里的标识',
          testPoint: '库里的测试点',
          testers: '库里的人员',
          clientStaff: '',
          developerStaff: '',
          firstTestDate: '',
          regressionDate: '',
          conclusionRule: '',
          precondition: '',
        },
        rows: [],
        screenshotRef: '软件截图\n[贴图位置]',
      },
    ];
    const sheets = buildExportSheets([makeGroup()], meta, workbook);
    const rows = sheetRows(buildCaseWorkbook(sheets), '用户');
    expect(rows[rows.length - 2][0]).toBe('软件截图');
    expect(rows[rows.length - 1][0]).toBe('[贴图位置]');
  });

  it('导出的确是 xls（BIFF8/OLE 复合文档），Excel 可直接打开', () => {
    const sheets = buildExportSheets(groups, meta, []);
    const data = XLSX.write(buildCaseWorkbook(sheets), { bookType: 'biff8', type: 'array' });
    const bytes = new Uint8Array(data as ArrayBuffer);
    // OLE2 复合文档魔数 d0 cf 11 e0 a1 b1 1a e1
    expect(Array.from(bytes.slice(0, 8))).toEqual([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

    // 回读校验：结构没丢
    const reread = XLSX.read(data, { type: 'array' });
    expect(reread.SheetNames).toEqual(['用户', '排班']);
  });
});

describe('normalizeStepLabel —— 步骤标签归一为 StepN（无空格）', () => {
  it('带空格/下划线/中文前缀的步骤标签统一为 StepN', () => {
    expect(normalizeStepLabel('Step1', 0)).toBe('Step1');
    expect(normalizeStepLabel('Step 1', 0)).toBe('Step1');
    expect(normalizeStepLabel('Step_1', 0)).toBe('Step1');
    expect(normalizeStepLabel('步骤1', 0)).toBe('Step1');
  });

  it('缺省时按位置补 StepN', () => {
    expect(normalizeStepLabel('', 0)).toBe('Step1');
    expect(normalizeStepLabel(undefined, 2)).toBe('Step3');
  });

  it('用户自定义文案原样保留（不臆造）', () => {
    expect(normalizeStepLabel('自定义步骤', 0)).toBe('自定义步骤');
  });
});

describe('buildExportSheets —— 每块一个 sheet 的元数据装配', () => {
  it('屏幕上的实时 meta 配置优先，缺项才用该块落库的 meta 补齐', () => {
    const workbook: CaseSheet[] = [
      {
        sheetName: '用户',
        meta: {
          systemName: '库里的系统名',
          testPointId: '库里的标识',
          testPoint: '库里的测试点',
          testers: '库里的人员',
          clientStaff: '库里的委托人员',
          developerStaff: '库里的开发人员',
          firstTestDate: '库里的日期',
          regressionDate: '',
          conclusionRule: '库里的规则',
          precondition: '库里的预置条件',
        },
        rows: [],
      },
    ];
    const sheets = buildExportSheets([makeGroup()], meta, workbook);
    expect(sheets[0].meta.system).toBe('配置中的系统名');
    expect(sheets[0].meta.testers).toBe('配置中的测试人员');
    // 屏幕配置里没填的，用该块落库的值补齐
    expect(sheets[0].meta.clientStaff).toBe('配置中的委托单位人员');
  });

  it('没有落库工作簿时也能导出（用屏幕配置 + 分组自带信息）', () => {
    const sheets = buildExportSheets([makeGroup()], meta, []);
    expect(sheets).toHaveLength(1);
    expect(sheets[0].rows).toHaveLength(2);
    expect(sheets[0].rows[0].caseNo).toBe('CFG_BASE_01');
  });
});
