/**
 * @file coverageDecisionConsistency.test.ts
 * @description R65 真库复核：PRD §4.7「not_applicable 必须有明确、可审核的依据
 *   证明当前功能点不适用」——R64 真机批次里 31 条 reason **自相矛盾**：
 *
 *   `[exception] 不适用（依据=required_field）：存在必填字段（1 个）⇒ 必填校验分支成立`
 *   `[boundary] 不适用（依据=field_constraint）：存在字段级约束证据 ⇒ 边界维度适用`
 *   `[normal] 不适用（依据=always）：正向主流程对任何功能点都适用`
 *
 * 根因：R63 只给 `not_applicable` 补了「依据」文案，却没校验该依据是否**支持不适用结论**。
 * 结构判据说「适用」，决策却说「不适用」⇒ 结论不可审核，且把「业务适用但没产出场景」
 * 伪装成「不适用」，掩盖了采集侧证据缺口。
 *
 * ✅ 正解（PRD FR-08 三选一语义）：
 *   · 结构上适用但本维度没有覆盖点 ⇒ `needs_review` + 具体原因（诚实标注证据缺口）；
 *   · 结构上确实不适用 ⇒ `not_applicable` + 不适用依据。
 *
 * ⛔ 不改 status 语义：stage-case 的 generated / needs_review 由证据门决定，
 *    coverageDecisions 只是五类覆盖的审计结论（index.ts 硬编码 'generated'）。
 */
import { describe, expect, it } from 'vitest';
import type { CoverageCategory, FeatureEvidence } from '@test-platform/contracts';
import { planCoverage } from './coveragePlanner';

const ALL: CoverageCategory[] = ['normal', 'boundary', 'exception', 'process', 'permission'];

function evidence(fields: any[], coverageKeys: string[] = []): FeatureEvidence {
  return {
    featureId: 'FP_R65_DECISION', actionKind: 'create', states: ['base', 'create'],
    fields, tables: [], actionEntries: [], containers: [],
    evidenceLevel: 'observed', coverageKeys, needsReview: false, uncovered: [],
  } as unknown as FeatureEvidence;
}

/** 生产端清单形态：只声明正向键，反向维度没有覆盖点（真机 31 条矛盾即此形态）。 */
const normalOnlyManifest = {
  actionKind: 'list' as const,
  requiredKeys: ['list.display'],
  observedKeys: ['list.display'],
  needsReviewKeys: [],
  missingKeys: [],
};

const NON_APPLICABLE_BASES = new Set(['none', 'gold_standard_zero']);

describe('R65 五类覆盖决策：结论与依据必须一致（PRD §4.7）', () => {
  it('有必填字段但没产出 exception 覆盖点 ⇒ 不得写「不适用（存在必填字段）」', () => {
    const ev = evidence([{ name: '项目名称', required: true }]);
    const plan = planCoverage('create', ev, normalOnlyManifest);
    const line = plan.reasons.find((r) => r.startsWith('[exception]')) ?? '';
    expect(line).not.toContain('不适用（');
    expect(line).toContain('未产出覆盖点');
    // 结构上适用 ⇒ 只能是 covered 或 needs_review
    expect(plan.decisions.exception).not.toBe('not_applicable');
  });

  it('normal 永远适用 ⇒ 无 normal 覆盖点时也不得判 not_applicable', () => {
    const plan = planCoverage('create', evidence([]));
    expect(plan.decisions.normal).not.toBe('not_applicable');
  });

  it('逐维：凡 not_applicable，其依据必须来自「不适用」类 basis', () => {
    const plans = [
      planCoverage('create', evidence([{ name: '项目名称', required: true }]), normalOnlyManifest),
      planCoverage('list', evidence([{ name: '名称', options: ['甲', '乙'] }]), normalOnlyManifest),
      planCoverage('list', evidence([])),
    ];
    for (const plan of plans) {
      for (const category of ALL) {
        if (plan.decisions[category] !== 'not_applicable') continue;
        const line = plan.reasons.find((r) => r.startsWith(`[${category}]`)) ?? '';
        const basis = /依据=(\w+)/.exec(line)?.[1] ?? '';
        expect(NON_APPLICABLE_BASES.has(basis), `${category} 依据=${basis} 不能证明不适用：${line}`).toBe(true);
      }
    }
  });

  it('needs_review 结论同样必须有具体、非泛化的原因', () => {
    const plan = planCoverage('create', evidence([{ name: '项目名称', required: true }]));
    for (const category of ALL) {
      if (plan.decisions[category] !== 'needs_review') continue;
      const line = plan.reasons.find((r) => r.startsWith(`[${category}]`)) ?? '';
      expect(line.length).toBeGreaterThan(20);
      expect(line).toMatch(/依据=/);
    }
  });

  it('防回归：process / permission 仍为 not_applicable 且依据可追溯到金标准', () => {
    const plan = planCoverage('list', evidence([]));
    expect(plan.decisions.process).toBe('not_applicable');
    expect(plan.decisions.permission).toBe('not_applicable');
    expect(plan.reasons.find((r) => r.startsWith('[process]'))).toMatch(/依据=gold_standard_zero/);
    expect(plan.reasons.find((r) => r.startsWith('[permission]'))).toMatch(/依据=gold_standard_zero/);
  });
});
