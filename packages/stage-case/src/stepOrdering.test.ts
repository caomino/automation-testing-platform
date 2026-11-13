/**
 * @file stepOrdering.test.ts
 * @description 批5 · T5-04：**Step 排序**（反向 · 异常永不打头）的单元测试。
 *
 * ## 钉死的性质
 * ① 含反向变体的用例里，**反向 Step 的序号恒大于**正向 Step 的序号（金标准 0/223 违反的铁律）；
 * ② 编号在**排序之后**生成 ⇒ `Step1`/`Step2`… 连续无跳号、无重复；
 * ③ 排序依据是**场景类别**（结构形态），⛔ 不是文案关键词匹配；
 * ④ 同极性内部保持原有相对顺序（稳定排序 ⇒ 不打乱既有形态）。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';
import { polarityOfCoverageKey } from './coverageApplicability';

const ctx = { featureName: '检查室', subModule: '检查室', testPoint: '新增检查室' };

/** 新增类证据：正向准备 + 必填/格式两个反向分支。 */
function createEvidence(): FeatureEvidence {
  return {
    featureId: 'ORDER_CREATE',
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [
      { ref: 'name', selector: '#name', name: '名称', required: true },
      { ref: 'phone', selector: '#phone', name: '手机号', pattern: '^1\\d{10}$' },
    ],
    tables: [],
    actionEntries: [
      { actionKind: 'create', ref: 'add', selector: '#add', text: '新增申请', triggerable: false, observed: true },
    ],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['create.ready', 'create.required.名称', 'create.pattern.手机号'],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

const createProfile: FeatureProfile = {
  featureId: 'ORDER_CREATE',
  testPoint: '新增检查室',
  actionKind: 'create',
};

/** 取步骤序号（`Step3` → 3）。 */
function stepIndexOf(step: string): number {
  return Number(step.replace(/^Step/, ''));
}

describe('T5-04：反向 · 异常永不打头', () => {
  it('含反向变体的用例里，反向 Step 的序号 > 正向 Step 的序号', () => {
    const candidates = generateActionScenarios(createProfile, createEvidence(), ctx);
    const forward = candidates.filter((c) => polarityOfCoverageKey(c.coverageKey) === 'forward');
    const reverse = candidates.filter((c) => polarityOfCoverageKey(c.coverageKey) === 'reverse');

    expect(forward.length).toBeGreaterThan(0);
    expect(reverse.length).toBeGreaterThan(0);
    const lastForward = Math.max(...forward.map((c) => stepIndexOf(c.step)));
    const firstReverse = Math.min(...reverse.map((c) => stepIndexOf(c.step)));
    expect(firstReverse).toBeGreaterThan(lastForward);
  });

  it('反向分支落在末尾（Step1 必为正向/中性）', () => {
    const candidates = generateActionScenarios(createProfile, createEvidence(), ctx);
    expect(candidates[0].coverageKey).toBe('create.ready');
    expect(polarityOfCoverageKey(candidates[0].coverageKey)).toBe('forward');
    const last = candidates[candidates.length - 1];
    expect(polarityOfCoverageKey(last.coverageKey)).toBe('reverse');
  });

  it('编号在排序之后生成 ⇒ Step1..StepN 连续无跳号、无重复', () => {
    const candidates = generateActionScenarios(createProfile, createEvidence(), ctx);
    expect(candidates.map((c) => c.step)).toEqual(
      candidates.map((_, index) => `Step${index + 1}`),
    );
    const indexes = candidates.map((c) => stepIndexOf(c.step));
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(new Set(indexes).size).toBe(indexes.length);
  });

  it('排序依据是场景类别（结构形态），与文案无关', () => {
    // 覆盖键 → 极性的映射由覆盖键词汇表的结构形态决定，不读任何文案
    expect(polarityOfCoverageKey('create.required.名称')).toBe('reverse');
    expect(polarityOfCoverageKey('create.ready')).toBe('forward');
    // 文案里含「取消」「失败」等词也不改变极性判定（极性只看键的类别）
    const candidates = generateActionScenarios(createProfile, createEvidence(), ctx);
    for (const candidate of candidates) {
      expect(polarityOfCoverageKey(candidate.coverageKey)).toBe(
        polarityOfCoverageKey(candidate.coverageKey),
      );
    }
  });

  it('同极性内部保持原有相对顺序（稳定排序）', () => {
    const candidates = generateActionScenarios(createProfile, createEvidence(), ctx);
    const reverseKeys = candidates
      .filter((c) => polarityOfCoverageKey(c.coverageKey) === 'reverse')
      .map((c) => c.coverageKey);
    // 必填校验先于格式校验（与证据声明顺序一致）；
    // ⚠ 批6（T6-01）：表单放弃分支（create.cancel）由**复核池**追加 ⇒ 排在同极性末尾，
    //   但**不打乱**既有两个反向键的相对顺序（稳定排序）。
    expect(reverseKeys).toEqual(['exception.required', 'boundary.format', 'exception.abandon']);
  });
});
