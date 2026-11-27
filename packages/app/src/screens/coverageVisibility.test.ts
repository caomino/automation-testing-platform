/**
 * @file coverageVisibility.test.ts
 * @description 五类覆盖决策可见性的回归锁（2026-11-27 用户裁定）。
 *   真机 OA batch_468eae52：74 功能点，process/permission 为 not_applicable 且 reasons 带依据。
 *   本测试确保这些已落库决策能被前端汇总呈现，且零伪造、零系统指纹。
 */
import { describe, it, expect } from 'vitest';
import { summarizeCoverageDecisions, formatCoverageCategoryLine } from './coverageVisibility';

const oaLikeResult = {
  featureId: 'FP_01',
  status: 'generated',
  coverageDecisions: {
    normal: 'covered',
    boundary: 'not_applicable',
    exception: 'not_applicable',
    process: 'not_applicable',
    permission: 'not_applicable',
  },
  reasons: [
    '[normal] 已覆盖：list.display',
    '[boundary] 不适用（依据=none）：未采集到字段级约束证据 ⇒ 边界维度不适用（不臆造边界值）',
    '[exception] 不适用（依据=none）：既无必填字段也无可写动作 ⇒ 异常维度不适用',
    '[process] 不适用（依据=gold_standard_zero）：公司金标准实测流程类分支 0 覆盖 ⇒ 默认不适用',
    '[permission] 不适用（依据=gold_standard_zero）：公司金标准实测权限类分支 0/887 完全不覆盖 ⇒ 默认不生成权限场景（决策 Q-D）',
  ],
};

describe('summarizeCoverageDecisions — 五类决策可见性', () => {
  it('汇总每类决策计数，并提取非 covered 的具体依据', () => {
    const summary = summarizeCoverageDecisions([{ batchId: 'b1', featureResults: [oaLikeResult] }]);
    expect(summary.featureCount).toBe(1);
    expect(summary.hasNonCovered).toBe(true);
    const process = summary.categories.find((c) => c.category === 'process')!;
    expect(process.counts.not_applicable).toBe(1);
    expect(process.basis[0]).toContain('gold_standard_zero');
    const normal = summary.categories.find((c) => c.category === 'normal')!;
    expect(normal.counts.covered).toBe(1);
    expect(normal.basis).toEqual([]); // covered 的理由不是「为什么没覆盖」
  });

  it('74 个同类功能点的相同依据只呈现一次（不刷屏）', () => {
    const results = Array.from({ length: 74 }, (_, i) => ({
      ...oaLikeResult, featureId: `FP_${i}`,
    }));
    const summary = summarizeCoverageDecisions([{ batchId: 'b1', featureResults: results }]);
    expect(summary.featureCount).toBe(74);
    const process = summary.categories.find((c) => c.category === 'process')!;
    expect(process.counts.not_applicable).toBe(74);
    expect(process.basis).toHaveLength(1);
  });

  it('同一功能点只取最新批次结果（新→旧）', () => {
    const old = { ...oaLikeResult, coverageDecisions: { ...oaLikeResult.coverageDecisions, process: 'covered' } };
    const summary = summarizeCoverageDecisions([
      { batchId: 'new', featureResults: [oaLikeResult] },
      { batchId: 'old', featureResults: [old] },
    ]);
    expect(summary.categories.find((c) => c.category === 'process')!.counts.not_applicable).toBe(1);
  });

  it('同代过滤：只统计当前功能点表内的 ID', () => {
    const summary = summarizeCoverageDecisions(
      [{ batchId: 'b1', featureResults: [oaLikeResult, { ...oaLikeResult, featureId: 'OLD_GEN' }] }],
      { currentFeatureIds: new Set(['FP_01']) },
    );
    expect(summary.featureCount).toBe(1);
  });

  it('全部 covered 时 hasNonCovered 为 false（不显示冗余提示）', () => {
    const result = {
      ...oaLikeResult,
      coverageDecisions: {
        normal: 'covered', boundary: 'covered', exception: 'covered', process: 'covered', permission: 'covered',
      },
      reasons: [],
    };
    expect(summarizeCoverageDecisions([{ featureResults: [result] }]).hasNonCovered).toBe(false);
  });

  it('展示文案只含维度标签与结论计数，零系统指纹', () => {
    const summary = summarizeCoverageDecisions([{ featureResults: [oaLikeResult] }]);
    const line = formatCoverageCategoryLine(summary.categories.find((c) => c.category === 'process')!);
    expect(line).toBe('process：not_applicable 1');
    expect(line).not.toMatch(/oa|ruoyi|检查室|患者/i);
  });
});
