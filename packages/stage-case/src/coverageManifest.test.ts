/**
 * @file coverageManifest.test.ts
 * @description 批5 · T5-02：覆盖清单（coverageManifest）**生产端**的单元测试。
 *
 * ## 钉死的性质
 * ① 清单四槽位齐全：requiredKeys / observedKeys / needsReviewKeys / missingKeys；
 * ② **required ⇔ 实际产出完全相等**（清单要但没产出的静默失败 = S-01 / S-03 的根因）；
 * ③ 维度判定不再恒为 not_applicable：exception / boundary 在有结构证据时判为 covered；
 * ④ permission / process 保持 not_applicable（金标准 0 覆盖，决策 Q-D）。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { buildCoverageManifest, generateActionScenarios } from './actionScenarioEngine';
import { planCoverage } from './coveragePlanner';

const ctx = { featureName: '检查室', subModule: '检查室', testPoint: '新增检查室' };

function createProfile(): FeatureProfile {
  return { featureId: 'CREATE_MANIFEST', testPoint: '新增检查室', actionKind: 'create' };
}

function createEvidence(): FeatureEvidence {
  return {
    featureId: 'CREATE_MANIFEST',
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

function listEvidence(): FeatureEvidence {
  return {
    featureId: 'LIST_MANIFEST',
    actionKind: 'list',
    states: ['base'],
    fields: [],
    tables: [
      {
        ref: 't1',
        selector: '#t1',
        columns: ['编号', '名称'],
        rowCount: 2,
        hasPagination: true,
        hasSorting: false,
        hasFilter: false,
        hasEmptyState: false,
      },
    ],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['list.display', 'list.column.编号', 'list.column.名称', 'list.pagination'],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

describe('T5-02：覆盖清单四槽位齐全', () => {
  it('required / observed / needsReview / missing 四槽位内容自洽', () => {
    const profile = createProfile();
    const evidence = createEvidence();
    const manifest = buildCoverageManifest(profile, evidence, ctx);
    const candidates = generateActionScenarios(profile, evidence, ctx);

    // 槽位齐全（非空数组，四槽位都存在）
    expect(Array.isArray(manifest.requiredKeys)).toBe(true);
    expect(Array.isArray(manifest.observedKeys)).toBe(true);
    expect(Array.isArray(manifest.needsReviewKeys)).toBe(true);
    expect(Array.isArray(manifest.missingKeys)).toBe(true);

    // required = observed ∪ derived ∪ needsReview（互斥且完备）
    const derivedKeys = manifest.requiredKeys.filter(
      (key) => !manifest.observedKeys.includes(key) && !manifest.needsReviewKeys.includes(key),
    );
    expect(new Set([...manifest.observedKeys, ...derivedKeys, ...manifest.needsReviewKeys])).toEqual(
      new Set(manifest.requiredKeys),
    );
    expect(manifest.observedKeys.filter((key) => manifest.needsReviewKeys.includes(key))).toEqual([]);
    // missing = required 中尚未被 observed 覆盖的键（含结构推导的 derived 键）
    expect(new Set(manifest.missingKeys)).toEqual(
      new Set(manifest.requiredKeys.filter((key) => !manifest.observedKeys.includes(key))),
    );
    // 候选的证据级别与清单槽位一一对应
    expect(new Set(manifest.observedKeys)).toEqual(
      new Set(candidates.filter((c) => c.evidenceLevel === 'observed').map((c) => c.coverageKey)),
    );
    expect(new Set(manifest.needsReviewKeys)).toEqual(
      new Set(candidates.filter((c) => c.needsReview).map((c) => c.coverageKey)),
    );
  });

  it('**required ⇔ 实际产出完全相等**（清单要但没产出的静默失败被钉死）', () => {
    const cases: Array<{ profile: FeatureProfile; evidence: FeatureEvidence }> = [
      { profile: createProfile(), evidence: createEvidence() },
      { profile: { featureId: 'LIST_MANIFEST', testPoint: '检查室列表', actionKind: 'list' }, evidence: listEvidence() },
    ];
    for (const item of cases) {
      const manifest = buildCoverageManifest(item.profile, item.evidence, ctx);
      const candidates = generateActionScenarios(item.profile, item.evidence, ctx);
      expect(new Set(manifest.requiredKeys)).toEqual(new Set(candidates.map((c) => c.coverageKey)));
    }
  });
});

describe('T5-02：覆盖维度判定不再恒为 not_applicable', () => {
  it('新增功能点（有必填字段证据）⇒ exception / boundary 判为 covered', () => {
    const profile = createProfile();
    const evidence = createEvidence();
    const manifest = buildCoverageManifest(profile, evidence, ctx);
    const plan = planCoverage('create', evidence, manifest);

    expect(plan.decisions.normal).toBe('covered');
    // ⭐ 旧实现把逐字段必填键归入 boundary ⇒ exception 维度实测恒为 0 覆盖。
    expect(plan.decisions.exception).toBe('covered');
    expect(plan.decisions.boundary).toBe('covered');
    // 金标准 0 覆盖的两维保持 not_applicable（决策 Q-D）
    expect(plan.decisions.permission).toBe('not_applicable');
    expect(plan.decisions.process).toBe('not_applicable');
    expect(plan.reasons.some((reason) => reason.startsWith('[exception]'))).toBe(true);
  });

  it('列表功能点（无约束 / 无必填）⇒ 异常与边界维度不适用，不硬凑', () => {
    const profile: FeatureProfile = { featureId: 'LIST_MANIFEST', testPoint: '检查室列表', actionKind: 'list' };
    const evidence = listEvidence();
    const manifest = buildCoverageManifest(profile, evidence, ctx);
    const plan = planCoverage('list', evidence, manifest);

    expect(plan.decisions.normal).toBe('covered');
    expect(plan.decisions.exception).toBe('not_applicable');
    expect(plan.decisions.boundary).toBe('not_applicable');
    expect(plan.decisions.permission).toBe('not_applicable');
    expect(plan.decisions.process).toBe('not_applicable');
  });

  it('清单口径与维度归类同源（同一份键集合，分类由结构形态决定）', () => {
    const profile = createProfile();
    const evidence = createEvidence();
    const manifest = buildCoverageManifest(profile, evidence, ctx);
    const exceptionKeys = manifest.requiredKeys.filter((key) => key.startsWith('create.required'));
    expect(exceptionKeys.length).toBeGreaterThan(0);
    // 逐字段必填键与族键必须落在**同一维度**（旧实现分裂在 exception / boundary 两处）
    const plan = planCoverage('create', evidence, manifest);
    expect(plan.decisions.exception).toBe('covered');
  });
});
