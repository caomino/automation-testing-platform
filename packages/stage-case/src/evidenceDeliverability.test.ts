import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { hasDeliverableCandidates } from './evidenceDeliverability.js';
import { generateActionScenarios } from './actionScenarioEngine.js';
import { partitionCandidates } from './deliveryPolicy.js';

const profile = (actionKind: FeatureProfile['actionKind']): FeatureProfile => ({
  featureId: 'FEATURE_01',
  testPoint: '动作',
  actionKind,
});

/**
 * 真机 ruoyi「有壳无实」证据形态（batch_bf7a4619… 剩余 30 条的公共形态）：
 * 身份齐全、tables/actionEntries 非空，但 coverageKeys 为空、动作入口 observed=false、
 * states 只有 base ⇒ gate 判可复用，生成侧却零可交付候选。
 */
function hollowEvidence(actionKind: FeatureProfile['actionKind']): FeatureEvidence {
  return {
    featureId: 'FEATURE_01',
    actionKind,
    states: ['base'],
    fields: [],
    tables: [{ ref: 't', selector: '#t', columns: ['列甲'], rowCount: 0, hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false }],
    actionEntries: [{
      actionKind,
      ref: '#act',
      selector: '#act',
      text: '动作',
      triggerable: false,
      observed: false,
    }],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  };
}

describe('hasDeliverableCandidates（二次探索重采判据，与生成内核同源）', () => {
  it('真机旧脏证据：无任何实测覆盖 ⇒ 判需重采', () => {
    expect(hasDeliverableCandidates(profile('delete'), hollowEvidence('delete'))).toBe(false);
    expect(hasDeliverableCandidates(profile('export'), hollowEvidence('export'))).toBe(false);
    expect(hasDeliverableCandidates(profile('import'), hollowEvidence('import'))).toBe(false);
  });

  it('重采后动作入口变为 observed=true ⇒ 判可复用（不再重采）', () => {
    const fresh: FeatureEvidence = {
      ...hollowEvidence('delete'),
      actionEntries: [{ ...hollowEvidence('delete').actionEntries[0], observed: true }],
    };
    expect(hasDeliverableCandidates(profile('delete'), fresh)).toBe(true);
  });

  it('证据自带实测覆盖键（observed 槽位）⇒ 判可复用', () => {
    const withKey: FeatureEvidence = {
      ...hollowEvidence('export'),
      coverageKeys: ['export.entry'],
      coverageManifest: {
        actionKind: 'export',
        requiredKeys: ['export.entry'],
        observedKeys: ['export.entry'],
        needsReviewKeys: [],
        missingKeys: [],
      },
    };
    expect(hasDeliverableCandidates(profile('export'), withKey)).toBe(true);
  });

  it('只声明 coverageKeys 而无观测背书 ⇒ 仍需重采（生成内核不认空头声明）', () => {
    const declaredOnly: FeatureEvidence = { ...hollowEvidence('export'), coverageKeys: ['export.entry'] };
    expect(hasDeliverableCandidates(profile('export'), declaredOnly)).toBe(false);
  });

  it('无证据 ⇒ 判需重采且不抛错', () => {
    expect(hasDeliverableCandidates(profile('list'), undefined)).toBe(false);
  });

  it('防误杀：coverageKeys 为空但具名字段可派生查询场景 ⇒ 仍判可复用', () => {
    const queryEvidence: FeatureEvidence = {
      ...hollowEvidence('query'),
      fields: [{ ref: 'kw', selector: '#kw', name: '关键词' }],
    };
    expect(hasDeliverableCandidates(profile('query'), queryEvidence)).toBe(true);
  });

  it('防误杀：coverageKeys 为空但真实表格列可派生列表场景 ⇒ 仍判可复用', () => {
    expect(hasDeliverableCandidates(profile('list'), hollowEvidence('list'))).toBe(true);
  });

  it('与生成内核逐形态同源：任意 ctx 下结论一致', () => {
    const cases: Array<[FeatureProfile, FeatureEvidence | undefined]> = [
      [profile('delete'), hollowEvidence('delete')],
      [profile('export'), { ...hollowEvidence('export'), coverageKeys: ['export.entry'] }],
      [profile('query'), { ...hollowEvidence('query'), fields: [{ ref: 'kw', selector: '#kw', name: '关键词' }] }],
      [profile('list'), hollowEvidence('list')],
      [profile('create'), undefined],
    ];
    for (const [p, e] of cases) {
      const expected = e ? partitionCandidates(generateActionScenarios(p, e, {
        featureName: '某功能', subModule: '某模块', testPoint: '某测试点', pageName: '某页面',
      })).deliverable.length > 0 : false;
      expect(hasDeliverableCandidates(p, e)).toBe(expected);
    }
  });
});
