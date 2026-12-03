/**
 * 换代即失效：功能点 ID 集合变化 ⇒ 旧代派生元数据（paths/profiles/evidence）整体失效。
 *
 * ⛔ 2026-11-14 真机取证（ruoyi 重建）：
 *   真实事故：ruoyi 功能点表换代（25 行旧 ID → 26 行新 ID）后，
 *   `featurePaths` / `featureEvidence` 仍保留上一代的 4 条旧记录，
 *   新表 22 行没有 path ⇒ 屏④ 生成时 22/26 功能点「未定位到入口」⇒ 全量 needs_review。
 *
 * 判据只看功能点 ID 集合（行为层），零系统名、零中文清单，符合 HARD RULE #0。
 */
import { describe, it, expect } from 'vitest';
import type { FeatureArtifactV2, FeatureRow } from '@test-platform/contracts';
import { DEFAULT_FEATURE_COLUMNS } from '@test-platform/contracts';
import { mergeFeatureArtifact, isFeatureGenerationChanged, featureIdSet } from './featureArtifactMerge.js';

function row(testPointId: string, name = '页面'): FeatureRow {
  const r = new Array<string>(9).fill('') as FeatureRow;
  r[DEFAULT_FEATURE_COLUMNS.sequence] = '1';
  r[DEFAULT_FEATURE_COLUMNS.testPointId] = testPointId;
  r[DEFAULT_FEATURE_COLUMNS.testPoint] = name;
  return r;
}

const emptyArtifact = (): FeatureArtifactV2 => ({
  version: 2,
  table: [],
  featurePaths: {},
  featureProfiles: [],
  featureEvidence: {},
  provenance: [],
  designSources: [],
});

describe('featureArtifactMerge · 换代即失效', () => {
  it('ID 集合换代 ⇒ 旧代 featurePaths 不得残留（真机事故回归防线）', () => {
    const existing: FeatureArtifactV2 = {
      ...emptyArtifact(),
      table: [[row('OLD_01'), row('OLD_02')]],
      featurePaths: { OLD_01: 'https://old/1', OLD_02: 'https://old/2' },
      featureEvidence: { OLD_01: { fields: ['旧字段'] } as any },
      featureProfiles: [
        { featureId: 'OLD_01', name: '旧页面' } as any,
        { featureId: 'OLD_02', name: '旧页面2' } as any,
      ],
    };
    const incoming = {
      table: [[row('NEW_01'), row('NEW_02'), row('NEW_03')]],
      featurePaths: { NEW_01: 'https://new/1', NEW_02: 'https://new/2', NEW_03: 'https://new/3' },
      featureEvidence: { NEW_01: { fields: ['新字段'] } as any },
      featureProfiles: [
        { featureId: 'NEW_01', name: '新页面' } as any,
        { featureId: 'NEW_02', name: '新页面2' } as any,
        { featureId: 'NEW_03', name: '新页面3' } as any,
      ],
      provenance: [],
      designSources: [],
    };

    const merged = mergeFeatureArtifact(existing, incoming);

    expect(Object.keys(merged.featurePaths ?? {})).toEqual(['NEW_01', 'NEW_02', 'NEW_03']);
    expect(Object.keys(merged.featurePaths ?? {})).not.toContain('OLD_01');
    expect(Object.keys(merged.featureEvidence ?? {})).not.toContain('OLD_01');
    expect((merged.featureProfiles ?? []).map((p) => p.featureId)).not.toContain('OLD_01');
  });

  it('ID 集合未变 ⇒ 同代更新仍保留已采证据（不得白丢）', () => {
    const existing: FeatureArtifactV2 = {
      ...emptyArtifact(),
      table: [[row('KEEP_01'), row('KEEP_02')]],
      featurePaths: { KEEP_01: 'https://keep/1', KEEP_02: 'https://keep/2' },
      featureEvidence: { KEEP_01: { fields: ['证据'] } as any },
    };
    // 同代：表行 ID 集合不变（本轮仍含 KEEP_01 + KEEP_02），只是 KEEP_01 的 path 更新
    const incoming = {
      table: [[row('KEEP_01'), row('KEEP_02')]],
      featurePaths: { KEEP_01: 'https://keep/1-new', KEEP_02: 'https://keep/2' },
      featureEvidence: {},
      featureProfiles: [],
      provenance: [],
      designSources: [],
    };

    const merged = mergeFeatureArtifact(existing, incoming);

    // 同代：旧的 path 仍在（本轮未换掉的 KEEP_02 保留）
    expect(merged.featurePaths?.KEEP_02).toBe('https://keep/2');
    // 本轮覆盖的以 incoming 为准
    expect(merged.featurePaths?.KEEP_01).toBe('https://keep/1-new');
    // 同代证据保留（不得白丢已采证据）
    expect(merged.featureEvidence?.KEEP_01).toBeDefined();
  });

  it('表行内容变化但 ID 集合不变 ⇒ 不算换代（不得误清证据）', () => {
    const existing: FeatureArtifactV2 = {
      ...emptyArtifact(),
      table: [[row('SAME_01', '旧名')]],
      featurePaths: { SAME_01: 'https://same/1' },
      featureEvidence: { SAME_01: { fields: ['证据'] } as any },
    };
    const incoming = {
      table: [[row('SAME_01', '新名')]],
      featurePaths: { SAME_01: 'https://same/1' },
      featureEvidence: {},
      featureProfiles: [],
      provenance: [],
      designSources: [],
    };

    const merged = mergeFeatureArtifact(existing, incoming);
    expect(merged.featurePaths?.SAME_01).toBe('https://same/1');
    expect(merged.featureEvidence?.SAME_01).toBeDefined();
  });

  it('incoming 表为空 ⇒ 不算换代（不得因空表误清旧产物）', () => {
    const existing: FeatureArtifactV2 = {
      ...emptyArtifact(),
      table: [[row('E_01')]],
      featurePaths: { E_01: 'https://e/1' },
    };
    const merged = mergeFeatureArtifact(existing, {
      table: [], featurePaths: {}, featureEvidence: {}, featureProfiles: [], provenance: [], designSources: [],
    });
    expect(merged.featurePaths?.E_01).toBe('https://e/1');
  });

  it('isFeatureGenerationChanged：仅 ID 集合参与判定', () => {
    expect(isFeatureGenerationChanged([[row('A')]], [[row('A')]])).toBe(false);
    expect(isFeatureGenerationChanged([[row('A')]], [[row('B')]])).toBe(true);
    expect(isFeatureGenerationChanged([[row('A')]], [[row('A'), row('B')]])).toBe(true);
    expect(featureIdSet([[row('A'), row('B')]]).size).toBe(2);
  });
});
