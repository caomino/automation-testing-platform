import { describe, expect, it } from 'vitest';
import { normalizeStepLabel } from './caseStepLabel';

describe('normalizeStepLabel — 屏④ 与导出共用的唯一真源', () => {
  it('Step / 步骤 + 数字（含空格、下划线、连字符）归一为无空格 StepN', () => {
    expect(normalizeStepLabel('Step 1', 0)).toBe('Step1');
    expect(normalizeStepLabel('step_2', 0)).toBe('Step2');
    expect(normalizeStepLabel('步骤 3', 0)).toBe('Step3');
    expect(normalizeStepLabel('Step-12', 0)).toBe('Step12');
    expect(normalizeStepLabel('Step1', 0)).toBe('Step1');
  });

  it('空标签按组内位置补 StepN', () => {
    expect(normalizeStepLabel('', 0)).toBe('Step1');
    expect(normalizeStepLabel(undefined, 2)).toBe('Step3');
    expect(normalizeStepLabel('   ', 4)).toBe('Step5');
  });

  it('用户自定义文案原样保留，不臆造编号', () => {
    expect(normalizeStepLabel('自定义步骤说明', 0)).toBe('自定义步骤说明');
    expect(normalizeStepLabel('Step 一', 0)).toBe('Step 一');
  });
});
