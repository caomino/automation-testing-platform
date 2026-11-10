/**
 * @file strongValidation.stepFormat.test.ts
 * @description T1-02 回归：强校验必须拦下「Step 文本格式错」。
 *
 * 盲区根因：原有连续性校验用 `replace(/[^0-9]/g,'')` 剥掉所有非数字再比对，
 * 于是 `Step 1`（带空格）与 `Step1` 都被剥成 `1` ⇒ 连续性校验**永远发现不了格式错**，
 * 格式错的产物会一路通过强校验进入导出的用例表。
 *
 * 正解：在文本层面单独设一道形态断言 —— Step 文本必须严格是 `Step` + 纯数字、无空格。
 *
 * ⚠ 判据只依赖**文本形态**（正则），对任意系统成立，不含任何系统名/步数上限（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { CaseOutput, CaseRow } from '@test-platform/contracts';
import { strongValidate } from './strongValidation';

function row(featureId: string, step: string, index: number): CaseRow {
  return {
    caseNo: featureId,
    content: '查询',
    step,
    operation: '在【列表】页面，查看列表区域显示的审核名称列和内容',
    expected: '列表区域正常展示，列显示完整',
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
    id: `${featureId}__${index}`,
    featureId,
    targetTestPoint: '查询',
  };
}

function output(rows: CaseRow[]): CaseOutput {
  return {
    caseWorkbook: [],
    caseRows: [rows],
    metaHeader: {
      systemName: '', testPointId: '', testPoint: '', testers: '', clientStaff: '',
      developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
    },
    qualityGateIssues: [],
    complexLogicDetected: false,
    featureResults: [],
    generation: undefined,
  } as unknown as CaseOutput;
}

describe('T1-02：强校验拦下 Step 文本格式错', () => {
  it('step 为 `Step 1`（带空格）时被强校验拦下（连续性校验发现不了的那类错）', () => {
    const issues = strongValidate(output([
      row('F_01', 'Step 1', 1),
      row('F_01', 'Step 2', 2),
    ]));
    const formatIssues = issues.filter((issue) => issue.code === 'STEP_FORMAT_INVALID');
    expect(formatIssues.length).toBeGreaterThan(0);
    expect(formatIssues[0].blocking).toBe(true);
    expect(formatIssues[0].message).toContain('Step 1');
  });

  it('带空格的 Step 即使编号连续也会被判格式非法（证明不是靠连续性兜底）', () => {
    const issues = strongValidate(output([row('F_01', 'Step 1', 1)]));
    expect(issues.some((issue) => issue.code === 'STEP_NOT_CONTINUOUS')).toBe(false);
    expect(issues.some((issue) => issue.code === 'STEP_FORMAT_INVALID')).toBe(true);
  });

  it('无空格形态 Step1…Step10 通过格式校验（含两位数编号）', () => {
    const rows = Array.from({ length: 10 }, (_, index) => row('F_01', `Step${index + 1}`, index));
    const issues = strongValidate(output(rows));
    expect(issues.some((issue) => issue.code === 'STEP_FORMAT_INVALID')).toBe(false);
    expect(issues.some((issue) => issue.code === 'STEP_NOT_CONTINUOUS')).toBe(false);
  });

  it('其它形态错（StepA / 步骤1 / step1 / Step 1）同样被拦下', () => {
    for (const step of ['StepA', '步骤1', 'step1', 'Step 1', 'Step1.']) {
      const issues = strongValidate(output([row('F_01', step, 1)]));
      expect(issues.some((issue) => issue.code === 'STEP_FORMAT_INVALID')).toBe(true);
    }
  });

  it('空 step 文本不由本规则重复报错（交由 Step 不连续规则兜底）', () => {
    const issues = strongValidate(output([row('F_01', '', 1)]));
    expect(issues.some((issue) => issue.code === 'STEP_FORMAT_INVALID')).toBe(false);
    expect(issues.some((issue) => issue.code === 'STEP_NOT_CONTINUOUS')).toBe(true);
  });
});
