/**
 * TDD 红测试（2026-11-17）：expected 复用泛化的生成侧保守修。
 *
 * 真机 R33 审计：245 步只有 110 种 expected，重复率 55.1%（金标准 9.7%）。
 * 最大簇「新增表单结构可读取，字段状态符合页面定义」被 16 个不同页面复用，
 * 因为 expected 是纯场景模板句，没有携带功能点自身的页面 / 测试点身份。
 * operation 已由 bindReusedScenariosToTestPoint 绑定 ⇒ 两边不对称。
 *
 * 约束：只改 expected 文案，**不删场景、不改步数、不改覆盖键、不改 operation**。
 */
import { describe, expect, it } from 'vitest';
import { bindReusedExpectedToTestPoint } from './reusedScenarioBinding';
import type { CaseRow } from '@test-platform/contracts';

function row(
  featureId: string,
  targetTestPoint: string,
  operation: string,
  expected: string,
  coverageKeys: string[] = ['list.display'],
): CaseRow {
  return {
    caseNo: featureId,
    content: targetTestPoint,
    step: 'Step1',
    operation,
    expected,
    featureId,
    targetTestPoint,
    coverageKeys,
  } as unknown as CaseRow;
}

const OP = '在【申请页】页面，查看当前页面的列表数据内容';
const PAGES = {
  F1: 'https://example.test/apply',
  F2: 'https://example.test/apply',
  F3: 'https://example.test/other',
};
const EXP = '新增表单结构可读取，字段状态符合页面定义';

describe('跨功能点复用的 expected 绑定自身页面 / 测试点身份', () => {
  it('同一 expected 被多个功能点复用 ⇒ 每行带自身页面名与测试点名且互不相同', () => {
    const rows = [
      row('F1', '列表', OP, EXP),
      row('F2', '更多', OP, EXP),
      row('F3', '申请', '在【报销页】页面，查看当前页面的列表数据内容', EXP),
    ];
    const out = bindReusedExpectedToTestPoint(rows, PAGES);
    expect(out).toHaveLength(3);
    expect(new Set(out.map((r) => r.expected)).size).toBe(3);
    expect(out[0].expected).toContain('申请页');
    expect(out[0].expected).toContain('列表');
    expect(out[1].expected).toContain('更多');
    expect(out[2].expected).toContain('报销页');
    expect(out.every((r) => !r.expected.endsWith('。'))).toBe(true);
  });

  it('唯一 expected 不得改写（保守修：只动复用簇）', () => {
    const rows = [row('F1', '列表', OP, EXP), row('F2', '更多', OP, '列表显示为空')];
    const out = bindReusedExpectedToTestPoint(rows, PAGES);
    expect(out[1].expected).toBe('列表显示为空');
  });

  it('同一功能点内的重复 expected ⇒ 不改写（组内重复不属跨组重复）', () => {
    const rows = [
      row('F1', '列表', OP, EXP),
      { ...row('F1', '列表', OP, EXP), step: 'Step2' },
    ];
    const out = bindReusedExpectedToTestPoint(rows, PAGES);
    expect(out.map((r) => r.expected)).toEqual([EXP, EXP]);
  });

  it('页面 URL 缺失 / 测试点为空 / 页面名不可解析 ⇒ 不改写（宁可留噪声）', () => {
    const rows = [
      row('F1', '列表', OP, EXP),
      row('F2', '更多', '无法解析页面名的操作', EXP),
      row('F3', '', OP, EXP),
    ];
    const out = bindReusedExpectedToTestPoint(rows, { F1: PAGES.F1, F3: PAGES.F3 });
    expect(out[0].expected).toBe(EXP);
    expect(out[1].expected).toBe(EXP);
    expect(out[2].expected).toBe(EXP);
  });

  it('只改 expected：step / caseNo / operation / coverageKeys 逐字不变', () => {
    const rows = [row('F1', '列表', OP, EXP), row('F2', '更多', OP, EXP)];
    const out = bindReusedExpectedToTestPoint(rows, PAGES);
    for (let i = 0; i < rows.length; i++) {
      expect(out[i].step).toBe(rows[i].step);
      expect(out[i].caseNo).toBe(rows[i].caseNo);
      expect(out[i].operation).toBe(rows[i].operation);
      expect(out[i].coverageKeys).toEqual(rows[i].coverageKeys);
      expect(out[i].featureId).toBe(rows[i].featureId);
    }
  });

  it('测试点名含括号等结构字符 ⇒ 不改写，避免破坏文案结构', () => {
    const rows = [
      row('F1', '列表】', OP, EXP),
      row('F2', '更多', OP, EXP),
    ];
    const out = bindReusedExpectedToTestPoint(rows, PAGES);
    expect(out[0].expected).toBe(EXP);
    expect(out[1].expected).toBe(EXP);
  });
});
