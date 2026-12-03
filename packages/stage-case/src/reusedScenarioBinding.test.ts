import { describe, expect, it } from 'vitest';
import { bindReusedScenariosToTestPoint } from './reusedScenarioBinding';
import type { CaseRow } from '@test-platform/contracts';

/** 只填本判据消费的字段，其余用断言绕过（CaseRow 的完整字段与本判据无关） */
function row(featureId: string, targetTestPoint: string, operation: string, coverageKeys: string[]): CaseRow {
  return {
    caseNo: featureId,
    content: targetTestPoint,
    step: 'Step1',
    operation,
    expected: '列表正常展示字段信息',
    featureId,
    targetTestPoint,
    coverageKeys,
  } as unknown as CaseRow;
}

const OP = '在【申请页】页面，查看当前页面的列表数据内容';
const SAME_PAGE = {
  F1: 'https://example.test/apply',
  F2: 'https://example.test/apply',
  F3: 'https://example.test/apply',
};

describe('同页跨功能点复用场景绑定自身测试点（根因 B 保守修）', () => {
  it('先红：同页三个功能点复用同一覆盖键 ⇒ 后两组必须携带自身测试点名且三组文案互不相同', () => {
    const rows = [
      row('F1', '列表', OP, ['list.display']),
      row('F2', '更多', OP, ['list.display']),
      row('F3', '申请', OP, ['list.display']),
    ];
    const out = bindReusedScenariosToTestPoint(rows, SAME_PAGE);
    expect(out).toHaveLength(3); // 步数不变 ⇒ 覆盖率不变
    expect(out[0].operation).toBe(OP); // 首次出现保持金标准原句
    expect(out[1].operation).toContain('【更多】');
    expect(out[2].operation).toContain('【申请】');
    expect(new Set(out.map((r) => r.operation)).size).toBe(3);
    expect(out.every((r) => !r.operation.endsWith('。'))).toBe(true);
  });

  it('不同页面的相同场景 ⇒ 不得改写（防跨页误伤）', () => {
    const rows = [row('F1', '列表', OP, ['list.display']), row('F2', '列表', OP, ['list.display'])];
    const out = bindReusedScenariosToTestPoint(rows, {
      F1: 'https://example.test/apply',
      F2: 'https://example.test/other',
    });
    expect(out.map((r) => r.operation)).toEqual([OP, OP]);
  });

  it('页面 URL 缺失 ⇒ 不处理（宁可留噪声，不误杀未知系统）', () => {
    const rows = [row('F1', '列表', OP, ['list.display']), row('F2', '更多', OP, ['list.display'])];
    const out = bindReusedScenariosToTestPoint(rows, {});
    expect(out.map((r) => r.operation)).toEqual([OP, OP]);
  });

  it('同一功能点内的多个 Step ⇒ 不改写（AC-42 范畴，另行处理）', () => {
    const rows = [
      row('F1', '列表', OP, ['list.display']),
      row('F1', '列表', '在【申请页】页面，查看分页按钮并切换到相邻页（不修改数据）', ['list.pagination']),
    ];
    const out = bindReusedScenariosToTestPoint(rows, SAME_PAGE);
    expect(out.map((r) => r.operation)).toEqual(rows.map((r) => r.operation));
  });

  it('AI 润色等非平台句式 ⇒ 原样保留，不破坏文案', () => {
    const aiOp = '切换至申请页并检查列表区域';
    const rows = [row('F1', '列表', OP, ['list.display']), row('F2', '更多', aiOp, ['list.display'])];
    const out = bindReusedScenariosToTestPoint(rows, SAME_PAGE);
    expect(out[1].operation).toBe(aiOp);
  });
});
