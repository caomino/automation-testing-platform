/**
 * 持久化层根因回归（2026-11-15 真机取证）。
 *
 * 事故：R27 之后 `feature_tables` 当前行一度被写成 **477 字节空壳**
 * （table 只剩 1 行、featureEvidence=0、featurePaths=0）。写用例阶段再从库读，
 * 自然一条证据都拿不到 —— 这是「二次探索可以探索，写用例采集不到」的持久化层根因。
 *
 * 触发形态：前端在空/未加载状态下经「保存草稿」把一张**没有任何有效功能点 ID**
 * 的表写回；旧策略把它当成「一次权威输入」整代替换 ⇒ 上一代产物被一次误写清空。
 *
 * 判据是纯结构事实（ID 集合 + 派生元数据是否为空），零系统名、零中文清单。
 */
import { describe, expect, it } from 'vitest';
import { planFeatureWriteBack } from './featureWriteBack.js';
import type { FeatureArtifactV2, FeatureEvidence, FeatureRow } from '@test-platform/contracts';

function row(id: string): FeatureRow {
  return ['1', '功能', '3.1', '系统', '主模块', '子模块', '页面', '测试点', id];
}

function profile(id: string) {
  return { featureId: id, testPoint: '列表', actionKind: 'list' as const };
}

function observed(id: string): FeatureEvidence {
  return {
    featureId: id,
    actionKind: 'list',
    states: ['base'],
    fields: [{ ref: 'f', selector: '#f', name: '关键词' }],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['list.display'],
    needsReview: false,
    uncovered: [],
  };
}

describe('空壳写回不得清空当前代产物', () => {
  it('库里有一代有效功能点、本轮写回无有效 ID 且无派生元数据 ⇒ 原样保留', () => {
    const existing: FeatureArtifactV2 = {
      version: 2,
      table: [[row('GOOD_01'), row('GOOD_02')]],
      featurePaths: { GOOD_01: 'https://example.invalid/a', GOOD_02: 'https://example.invalid/b' },
      featureEvidence: { GOOD_01: observed('GOOD_01'), GOOD_02: observed('GOOD_02') },
      featureProfiles: [profile('GOOD_01'), profile('GOOD_02')],
      provenance: [],
      designSources: ['design.md'],
    };
    // 前端空状态写回：只有一行表头，没有 ID，也没有任何派生元数据。
    const incoming: FeatureArtifactV2 = {
      version: 2,
      table: [[['序号', '测试类型', '需求章节', '系统名称', '主模块', '子模块', '功能点', '测试点', '测试点标识'] as unknown as FeatureRow]],
      featurePaths: {},
      featureEvidence: {},
      featureProfiles: [],
      provenance: [],
      designSources: [],
    };

    const plan = planFeatureWriteBack(existing, incoming);

    expect(plan.artifact.table.flat()).toHaveLength(2);
    expect(Object.keys(plan.artifact.featureEvidence ?? {})).toHaveLength(2);
    expect(Object.keys(plan.artifact.featurePaths ?? {})).toHaveLength(2);
  });

  it('防误杀：本轮确实带来新的功能点 ID ⇒ 仍按换代语义整体替换', () => {
    const existing: FeatureArtifactV2 = {
      version: 2,
      table: [[row('OLD_01')]],
      featureEvidence: { OLD_01: observed('OLD_01') },
      featurePaths: { OLD_01: 'https://example.invalid/a' },
      featureProfiles: [profile('OLD_01')],
      provenance: [],
    };
    const incoming: FeatureArtifactV2 = {
      version: 2,
      table: [[row('NEW_01')]],
      featureEvidence: {},
      featurePaths: {},
      // 真实换代一定带新功能点档案（探索产出）⇒ 不会被空壳保护误拦。
      featureProfiles: [profile('NEW_01')],
      provenance: [],
    };

    const plan = planFeatureWriteBack(existing, incoming);

    expect(plan.artifact.table.flat()).toHaveLength(1);
    expect(plan.artifact.table.flat()[0][8]).toBe('NEW_01');
  });

  it('防误杀：首次落库（库里本来就没有功能点）⇒ 空表照常写入', () => {
    const incoming: FeatureArtifactV2 = {
      version: 2,
      table: [[['序号'] as unknown as FeatureRow]],
      featureEvidence: {},
      featurePaths: {},
      featureProfiles: [],
      provenance: [],
    };

    const plan = planFeatureWriteBack(undefined, incoming);

    expect(plan.artifact.table.flat()).toHaveLength(1);
  });
});
