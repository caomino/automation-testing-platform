/**
 * @file goldStandardAlignment.test.ts
 * @description 对齐公司金标准的结构回归（2026-11-06）
 *
 * 判据来源：`C:\Users\caomi\Desktop\医改项目资料\区域影像测试用例.xls` 实解析（xlrd）。
 *   ① 每块末尾有「软件截图」占位行；58 块里 57 块只有 **1 行**，仅 Sheet1 首块是 2 行
 *      ⇒ 新导出件统一 1 行，旧库里已有的 2 行原样保留；
 *   ② 「输入及操作说明」是**连贯单句**，不是「1. 进入…页面\n2. …」两段拼接；
 *   ③ meta 头仍按 3 段 base 填充（截图行不得破坏既有口径）。
 */
import { describe, it, expect } from 'vitest';
import { groupIntoWorkbook, SCREENSHOT_PLACEHOLDER } from './merge';
import { composeOperation } from './actionScenarioEngine';
import { DEFAULT_CASE_COLUMNS, type CaseRow, type MetaHeader } from '@test-platform/contracts';

const meta: MetaHeader = {
  systemName: '', testPointId: '', testPoint: '', testers: '', clientStaff: '',
  developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
};

function row(featureId: string, testPoint: string, operation: string, expected: string): CaseRow {
  return {
    caseNo: featureId, content: testPoint, step: 'Step 1', operation, expected,
    firstResult: '\\', regressionResult: '\\', conclusion: '\\',
    id: `${featureId}__x`, featureId, targetTestPoint: testPoint,
  };
}

describe('对齐公司金标准：截图占位行与连贯句式（2026-11-06）', () => {
  it('① 每块末尾写入 1 行「软件截图」占位行（原件 57/58 块形态）', () => {
    const sheets = groupIntoWorkbook(
      [row('F_01', '列表', '查看列表', '列表正常展示')],
      { F_01: '页面A' },
      meta,
    );
    expect(sheets).toHaveLength(1);
    expect(sheets[0].screenshotRef).toBe(SCREENSHOT_PLACEHOLDER);
    expect(SCREENSHOT_PLACEHOLDER).toBe('软件截图');
  });

  it('① 多个块各自都有截图占位行', () => {
    const sheets = groupIntoWorkbook(
      [row('F_01', '列表', 'a', 'b'), row('F_02', '查询', 'c', 'd')],
      { F_01: '页面A', F_02: '页面B' },
      meta,
    );
    expect(sheets).toHaveLength(2);
    for (const sheet of sheets) {
      expect(sheet.screenshotRef).toBe(SCREENSHOT_PLACEHOLDER);
    }
  });

  it('① meta 头仍按 3 段 base 填充（未被截图改动破坏）', () => {
    const sheets = groupIntoWorkbook(
      [row('OA_XMGL_XMZL_01', '列表', 'a', 'b')],
      { OA_XMGL_XMZL_01: '项目总览' },
      meta,
    );
    expect(sheets[0].meta.testPointId).toBe('OA_XMGL_XMZL');
    expect(sheets[0].meta.testPoint).toBe('项目总览');
  });

  it('② operation 为连贯单句，无机械编号与换行', () => {
    const sheets = groupIntoWorkbook(
      [row('F_01', '列表', composeOperation('检查室的列表', '查看表格列 [合同编号] 的列标题'), '列表正常展示')],
      { F_01: '页面A' },
      meta,
    );
    const operation = sheets[0].rows[0].operation;
    // 括号标记统一为中文【】；原文空格保留（不改动既有文案语义）
    expect(operation).toBe('在【检查室的列表】页面，查看表格列 【合同编号】 的列标题');
    expect(operation).not.toMatch(/^1\./);
    expect(operation).not.toContain('\n');
  });

  it('用例列数仍为 8 列（未因截图行改变契约）', () => {
    expect(Object.keys(DEFAULT_CASE_COLUMNS)).toHaveLength(8);
  });
});
