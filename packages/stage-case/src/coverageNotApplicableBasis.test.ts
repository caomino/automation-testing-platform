import { describe, expect, it } from 'vitest';
import type { CoverageCategory, FeatureEvidence } from '@test-platform/contracts';
import { planCoverage } from './coveragePlanner';

/**
 * PRD §4.7 / FR-08 r3：`not_applicable` 必须有「明确、可审核的依据」。
 * R62 真机批次 74 点里 process/permission 100% 是 not_applicable，
 * 但 case_generation_results.reasons 里没有任何一条说明为什么不适用 ⇒ 违规。
 */
const emptyEvidence: FeatureEvidence = {
  featureId: 'F_NA',
  actionKind: 'list',
  states: ['base'],
  fields: [],
  tables: [],
  actionEntries: [],
  containers: [],
  evidenceLevel: 'observed',
  coverageKeys: [],
  needsReview: false,
  uncovered: [],
};

const ALL: CoverageCategory[] = ['normal', 'boundary', 'exception', 'process', 'permission'];

describe('coveragePlanner：not_applicable 必须带可审核依据（PRD FR-08 r3）', () => {
  it('每个 not_applicable 维度都产出一条带依据的 reason', () => {
    const plan = planCoverage('list', emptyEvidence);
    for (const category of ALL) {
      if (plan.decisions[category] !== 'not_applicable') continue;
      const line = plan.reasons.find((r) => r.startsWith(`[${category}]`));
      expect(line, `${category} 缺少依据`).toBeDefined();
      expect(line).toMatch(/依据=/);
      expect(line!.length).toBeGreaterThan(20);
    }
  });

  it('process / permission 的依据必须可追溯到金标准实解析口径', () => {
    const plan = planCoverage('list', emptyEvidence);
    expect(plan.decisions.process).toBe('not_applicable');
    expect(plan.decisions.permission).toBe('not_applicable');
    expect(plan.reasons.find((r) => r.startsWith('[process]'))).toMatch(/依据=gold_standard_zero/);
    expect(plan.reasons.find((r) => r.startsWith('[permission]'))).toMatch(/依据=gold_standard_zero/);
  });

  it('有覆盖键的维度仍为 covered，依据文案不得改写其决策', () => {
    const manifest = {
      actionKind: 'list' as const,
      requiredKeys: ['list.display'],
      observedKeys: ['list.display'],
      needsReviewKeys: [],
      missingKeys: [],
    };
    const plan = planCoverage('list', emptyEvidence, manifest);
    expect(plan.decisions.normal).toBe('covered');
    expect(plan.reasons.find((r) => r.startsWith('[normal]'))).toContain('已覆盖');
  });

  it('五类决策齐全且无空值（AC-19）', () => {
    const plan = planCoverage('list', emptyEvidence);
    for (const category of ALL) expect(plan.decisions[category]).toMatch(/^(covered|not_applicable|needs_review)$/);
  });
});
