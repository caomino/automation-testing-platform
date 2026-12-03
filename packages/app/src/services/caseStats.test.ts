import { describe, expect, it } from 'vitest';
import { currentCaseStats } from './caseStats';
import type { CaseGroupView } from '../context';

const group = (id: string, stepCount: number): CaseGroupView => ({
  groupId: id,
  caseNo: `SYS_MOD_${id}`,
  content: '查询',
  steps: Array.from({ length: stepCount }, (_, i) => ({
    stepId: `s-${i}`,
    stepNumber: `Step${i + 1}`,
    operation: '操作',
    expected: '预期',
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
  })),
  firstResult: '\\',
  regressionResult: '\\',
  conclusion: '\\',
}) as unknown as CaseGroupView;

describe('currentCaseStats — 工作台「用例数（本系统）」唯一真源', () => {
  it('空产物返回 0 组 0 步', () => {
    expect(currentCaseStats([])).toEqual({ groups: 0, steps: 0 });
  });

  it('从当前系统当前代产物统计组数与步骤数，不依赖执行模块', () => {
    expect(currentCaseStats([group('01', 3), group('02', 5)])).toEqual({ groups: 2, steps: 8 });
  });

  it('步骤数组缺失的行按 0 步计，不抛异常', () => {
    const broken = { groupId: 'x', caseNo: 'X' } as unknown as CaseGroupView;
    expect(currentCaseStats([broken, group('01', 2)])).toEqual({ groups: 2, steps: 2 });
  });
});
